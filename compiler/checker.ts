import { CompilerError, slotCapacityLimit, inlinePipeOrder, type Position, text } from '@cxl/gbc.sdk';

import { createCtorLookup } from './ownership.js';
import { createSpecializationKey } from './specialization.js';
import { childNodes, expressionEmitsSequence, hasStageCompletion } from './node.js';
import type { InfixNode, Node, NodeMap } from './node.js';
import {
	BaseTypes as BT,
	BufferSymbol, SlotsSymbol,
	Flags,
	classifyEmission,
	emissionElements,
	isFloatType,
	isHeapType,
	typeOwnsHeap,
	hasHandle,
	isOpaqueSlot,
	isNativeHandle,
	isIntType,
	isNumericType,
	isStringRead,
	isVectorType,
} from './symbol-table.js';
import type {
	OwnershipMode,
	ResolvedType,
	Symbol,
	SymbolMap,
	Type,
} from './symbol-table.js';

import { decodeEscapes } from './literals.js';
import { integerArmFits, moduleMember, movedPipeBuffer, collapsedValue, staticLength, isCopyType, argumentNodes, dataItems, dataMemberKeys, itemValue, bindCallArguments, carriedPipeArguments, createSemanticContext, mergeValueTypes, usesTupleDefaults, type BorrowOrigin } from './semantic.js';
export { setDivByZero, reduceType, isKnownNonZeroNumber } from './semantic.js';

function requiresOwner(type: Type) {
	return isHeapType(type) || typeOwnsHeap(type);
}

export function checkHostVectorSignature(definition: Readonly<NodeMap['def']>): void {
	const value = definition.value;
	if (definition.symbol.name && value.kind === 'fn' && (isVectorType(value.symbol.returnType) ||
		value.parameters?.some(parameter => isVectorType(parameter.symbol.type))))
		throw new CompilerError(
			`"${definition.symbol.name}" cannot expose Vector values through the host ABI`,
			definition,
		);
}

export class LinkedBorrows {
	readonly conflicts: { input: Type; diagnostic: CompilerError }[] = [];
	readonly mutableStageInputs = new Map<Node, Node>();
	readonly stages = new WeakSet<Node>();
	readonly stageSources = new WeakMap<Symbol, Symbol>();
	readonly stageInputs = new WeakMap<Node, SymbolMap['variable']>();
}

export function interpolationErrors(root: Node, { conflicts }: LinkedBorrows): CompilerError[] {
	if (!conflicts.length) return [];
	let findCtorArm: ReturnType<typeof createCtorLookup>['findCtorArm'] | undefined;
	const errors: CompilerError[] = [];
	for (const { input, diagnostic } of conflicts) {
		if (input.kind === 'type' && input.family === 'string') {
			errors.push(diagnostic);
			continue;
		}
		findCtorArm ??= createCtorLookup(root).findCtorArm;
		const target = findCtorArm('String', input, symbol => symbol.type ?? BT.Unknown)?.symbol;
		if (target && target.returnOwnership !== 'own' && (target.returnBorrowOrigins?.includes(0) ?? true))
			errors.push(diagnostic);
	}
	return errors;
}

/**
 * Perform semantic analysis
 */
export function checker({
	linkedBorrows,
	checkedConstructor,
	sliceSymbol,
	outputSymbol,
	root,
	linkedRoot = root,
	errors,
}: {
	linkedBorrows?: LinkedBorrows;
	checkedConstructor?: (target: Symbol) => { input: Type; members: Type[] } | undefined;
	sliceSymbol?: Symbol;
	outputSymbol?: Symbol;
	root: Node;
	linkedRoot?: Node;
	errors: CompilerError[];
}) {
	const { findCallArm, findCtorArm, hasNumericCandidate } = createCtorLookup(linkedRoot);
	const borrows = linkedBorrows ?? new LinkedBorrows();
	const { conflicts, stages, stageSources, stageInputs } = borrows;
	const nestedStageInputs = new Map<NodeMap['fn'], NodeMap['$']>();
	function resolveConstructor(call: NodeMap['call'], resolve: (node: Node) => Type): SymbolMap['function'] | undefined {
		const [callee, args] = call.children;
		if (callee.kind === 'typeident') return findCallArm(resolve(callee), args, semantic, resolve)?.symbol;
	}
	const semantic = createSemanticContext(false, undefined, stageInputs, resolveConstructor);
	const {
		borrowOrigins,
		setNodeType,
		isInvalidType,
		hasUnresolvedType,
		pipeInput,
		fieldKey,
		initializer,
		literalFits,
		branchesFit,
		typeToStr,
		effectiveCallFunction,
		resolveFunctionStageReturn,
		callEmissionType,
		specializedCallEmission,
		threadCall,
		inferFnEmission,
		inferFnElementReturn,
		setFnForwarding,
		resolveFnType,
		dispatchArms,
		isConstCondition,
		resolveType,
		resolveMemberType,
		resolver,
		annotateDollar,
		isTypeParam,
		refsAny,
		canAssign,
		incompatibleField,
		sameType,
		isVectorArithmetic,
		valueType,
		isUnusedValue,
		unusedValueMessage,
		unionOf,
		fallbackResultType,
		reduceType,
		callArgumentTypes,
		selectCallFunction,
		callTypeBindings,
	} = semantic;
	const outputOwnershipChecked = new Set<SymbolMap['function']>();
	const selectedStageOwnership = new WeakMap<Node, OwnershipMode | undefined>();
	const deferredPipeStages = new WeakSet<Node>();
	const borrowedInputs = new WeakSet<Node>();
	const embeddedMembers = new Map<Symbol, Symbol[]>();
	type Block = NodeMap['fn' | 'main' | 'test'];
	const ownershipBlocks = new Set<Block>();
	const testBlocks = new Set<NodeMap['test']>();

	const inferredBindings = new WeakSet<Node>();

	function markInferredBinding(node: Node) {
		if (node.kind === 'def' && !node.type && !(node.symbol.flags & Flags.Variable))
			inferredBindings.add(node);
	}

	type TruthMemo = Map<Node, boolean | undefined>;

	function knownTruth(node: Node, memo: TruthMemo = new Map(), assume?: (probe: SlotProbe) => boolean | undefined, bindings?: WindowBindings): boolean | undefined {
		const input = boundWindowInput(node, bindings);
		const value = initializer(input) ?? input;
		if (memo.has(value)) return memo.get(value);
		memo.set(value, undefined);
		const result = evaluateTruth(value, memo, assume, bindings);
		memo.set(value, result);
		return result;
	}

	function evaluateTruth(value: Node, memo: TruthMemo, assume?: (probe: SlotProbe) => boolean | undefined, bindings?: WindowBindings): boolean | undefined {
		const probe = occupancy.get(value.kind === '>>' ? value.children.at(-1) ?? value : value);
		if (probe) return probeState(probe, assume);
		if (value.kind === 'ident' && value.symbol.kind === 'literal' && typeof value.symbol.value === 'boolean')
			return value.symbol.value;
		if (value.kind === '!') {
			const operand = knownTruth(value.children[0], memo, assume, bindings);
			return operand === undefined ? undefined : !operand;
		}
		if (value.kind === '&&' || value.kind === '||') {
			const left = knownTruth(value.children[0], memo, assume, bindings);
			const stop = value.kind === '||';
			if (left === stop) return stop;
			const right = knownTruth(value.children[1], memo, assume, bindings);
			return left !== undefined || right === stop ? right : undefined;
		}
		if (value.kind === '?') {
			const test = knownTruth(value.children[0], memo, assume, bindings);
			const branch = test === undefined ? undefined : value.children[test ? 1 : 2];
			return branch && knownTruth(branch, memo, assume, bindings);
		}
		return knownComparison(value, memo, assume, bindings);
	}

	function knownComparison(value: Node, memo: TruthMemo, assume?: (probe: SlotProbe) => boolean | undefined, bindings?: WindowBindings): boolean | undefined {
		if (value.kind !== '==' && value.kind !== '!=' && value.kind !== '<' && value.kind !== '<=' &&
			value.kind !== '>' && value.kind !== '>=') return;
		const [left, right] = value.children.map(child =>
			constantInteger(child, new Set(), bindings) ?? knownTruth(child, memo, assume, bindings));
		if (left === undefined || right === undefined) return;
		switch (value.kind) {
			case '==': return left === right;
			case '!=': return left !== right;
			case '<': return left < right;
			case '<=': return left <= right;
			case '>': return left > right;
			case '>=': return left >= right;
		}
	}

	type Guard = { taken?: boolean; condition: Node; expected: boolean; parent?: Guard };
	const guards = new WeakMap<Node, Guard>();

	function markEager(input: Node, until: number, guard?: Guard) {
		if (input.kind === 'fn' || input.kind === 'parameter' || input.kind === 'type') return;
		if (input.kind === 'call' || input.kind === '->' || input.kind === '>>') {
			unconditional.set(input, until);
			if (guard) guards.set(input, guard);
		}
		if (input.kind === '>>' || input.kind === '??') return markEager(input.children[0], until, guard);
		if (input.kind === '?' || input.kind === '&&' || input.kind === '||') {
			const [condition, yes, no] = input.children;
			markEager(condition, until, guard);
			markEager(yes, until, { condition, expected: input.kind !== '||', parent: guard });
			if (no) markEager(no, until, { condition, expected: false, parent: guard });
			return;
		}
		for (const child of childNodes(input)) if (child) markEager(child, until, guard);
	}

	function propagateEager(source: Node, target: Node, until: number) {
		unconditional.set(target, until);
		const guard = guards.get(source);
		if (guard) guards.set(target, guard);
	}

	function guardOutcome(guard: Guard): boolean | undefined {
		const outer = guard.parent ? guardOutcome(guard.parent) : true;
		if (outer === false) return false;
		const truth = knownTruth(guard.condition);
		if (truth !== undefined) {
			guard.taken = truth === guard.expected;
			return guard.taken ? outer : false;
		}
	}

	function checkEach(node: Node[]) {
		node.forEach(check);
	}

	function error(message: string, position: Position) {
		errors.push({ message, position });
	}

	function checkOperatorOperands(node: Node, resolve = resolver) {
		if (node.kind === '!' || node.kind === '&&' || node.kind === '||')
			checkLogicalOperands(node, resolve);
		else if (node.kind === '==' || node.kind === '!=')
			checkEquality(node, resolve);
		else if (node.kind === '~' || node.kind === 'negate') {
			const operand = node.children[0];
			const type = resolve(operand);
			if (isInvalidType(type) || isTypeParam(type) || hasUnresolvedType(type)) return;
			if (node.kind === '~') {
				if (!isIntType(type))
					error('Operator "~" requires an integer operand', operand);
			} else if (!isNumericType(type))
				error('Operator "-" requires a numeric operand', operand);
		}
	}

	function checkLogicalOperands(node: NodeMap['!' | '&&' | '||'], resolve = resolver) {
		for (const operand of node.children) {
			const type = resolve(operand);
			if (isInvalidType(type)) continue;
			if (
				type.kind !== 'type' ||
				(type.family !== 'bool' && type.family !== 'unknown')
			)
				error(`Operator "${node.kind}" requires a Bool operand`, operand);
		}
	}

	function equalityType(t: Type) {
		return t.kind === 'type' && t.family === 'literal' && typeof t.value === 'string'
			? BT.String
			: t;
	}

	function rejectsNumericEquality(t: Type) {
		return t.kind === 'type' && (t.family === 'string' || t.family === 'data' || t.family === 'buffer');
	}

	function equalityTypeName(t: Type) {
		return t.kind === 'function' ? 'function' : typeToStr(t);
	}

	function checkEquality(node: NodeMap['==' | '!='], resolve = resolver) {
		const lt = equalityType(resolve(node.children[0]));
		const rt = equalityType(resolve(node.children[1]));
		const lf = lt.kind === 'type' ? lt.family : undefined;
		const rf = rt.kind === 'type' ? rt.family : undefined;
		if (lf === 'void' || rf === 'void')
			error(
				`void is not comparable; use length(x) == 0 to test for the empty terminal`,
				node,
			);
		if (isTypeParam(lt) || isTypeParam(rt)) return;
		if ([lf, rf].includes('union'))
			return error(
				`Operator "${node.kind}" cannot compare union values. Dispatch on the alternatives first.`,
				node,
			);
		if (
			isVectorType(lt) || isVectorType(rt) ||
			(lt.kind === 'function' && rf !== 'bool' && rf !== 'void') ||
			(rt.kind === 'function' && lf !== 'bool' && lf !== 'void') ||
			(rejectsNumericEquality(lt) && isNumericType(rt)) ||
			(rejectsNumericEquality(rt) && isNumericType(lt))
		)
			error(
				`Operator "${node.kind}" cannot be applied to types "${equalityTypeName(lt)}" and "${equalityTypeName(rt)}".`,
				node,
			);
		else if ((lf === 'bool') !== (rf === 'bool'))
			error(
				'`==`/`!=` cannot compare `Bool` with a non-`Bool` type',
				node,
			);
	}

	function checkNumericBinary(node: Node, resolve = resolver) {
		switch (node.kind) {
			case '<':
			case '<=':
			case '>':
			case '>=':
			case '+':
			case '-':
			case '*':
			case '/':
			case '%':
				return numberBinaryOperator(node, resolve);
			case '|':
			case '&':
			case '^':
			case '<:':
			case ':>':
				return bitwiseOperator(node, resolve);
			default:
				return;
		}
	}

	function numberBinaryOperator(node: InfixNode, resolve = resolver) {
		const [left, right] = node.children;
		const lt = resolve(left);
		const rt = resolve(right);
		if (isInvalidType(lt) || isInvalidType(rt)) return;
		if (isTypeParam(lt) || isTypeParam(rt)) return;
		if (isVectorType(lt) || isVectorType(rt)) {
			if (isVectorArithmetic(node.kind, lt, rt)) return;
			error(
				`Operator "${node.kind}" cannot be applied to types "${typeToStr(lt)}" and "${typeToStr(rt)}".`,
				left,
			);
			return;
		}
		if (!(isNumericType(lt) && isNumericType(rt))) {
			errors.push({
				message: `Operator "${
					node.kind
				}" cannot be applied to types "${typeToStr(
					lt,
				)}" and "${typeToStr(rt)}".`,
				position: left,
			});
		}
		if (node.kind === '%' && (isFloatType(lt) || isFloatType(rt)))
			error('modulo requires integer operands', left);
		if (
			(node.kind === '/' || node.kind === '%') &&
			right.kind === 'number' &&
			right.value === 0
		)
			error(
				`${node.kind === '%' ? 'modulo' : 'division'} by zero`,
				right,
			);
	}

	function bitwiseOperator(node: InfixNode, resolve = resolver) {
		const [left, right] = node.children;
		const lt = resolve(left);
		const rt = resolve(right);
		if (isTypeParam(lt) || isTypeParam(rt)) return;
		if (node.kind === '|' && !(isNumericType(lt) && isNumericType(rt))) {
			if (hasUnresolvedType(lt) || hasUnresolvedType(rt)) return;
			if (isInvalidType(lt) || isInvalidType(rt) || dispatchArms(node)) return;
			error('Operator "|" requires integer operands', node);
			return;
		}
		const bad = (t: Type) =>
			t.kind === 'function' || (t.family !== 'unknown' && !isIntType(t));
		if (bad(lt) || bad(rt))
			error(`Operator "${node.kind}" requires integer operands`, left);
	}

	/**
	 * The `check` function performs semantic analysis on a node by exploring its structure and applying various checks
	 * based on its kind. Each case handles a specific node kind, ensuring that the proper validation and type-resolution
	 * operations are performed. Depending on the node kind, it might resolve types, validate parameters, and enforce
	 * correct usage of operations and calls.
	 */
	function checkNext(node: NodeMap['next']) {
		const val = node.children?.[0];
		if (val) {
			if (val.kind === ',') for (const c of val.children) check(c);
			else check(val);
		}
	}

	function resourceArmsFit(value: Node | undefined, target: Type) {
		return value?.kind !== '?' || !hasHandle(target) || branchesFit(value, target);
	}

	function isUnset(fn: SymbolMap['function']) {
		return !!(fn.flags & Flags.Intrinsic) && fn.name === 'unset';
	}

	function slotMeasure(index: Node) {
		const expr = semantic.explicitThread(index);
		if (expr.kind === 'call') {
			const fn = effectiveCallFunction(expr);
			if (fn && (fn.flags & Flags.Intrinsic))
				return { op: fn.name, buffer: argumentNodes(expr.children[1])[0] };
		}
		if (expr.kind === '>>' && expr.children.length === 2) {
			const [buffer, stage] = expr.children;
			const fn = stage && pipeStageFn(stage);
			if (fn && (fn.flags & Flags.Intrinsic)) return { op: fn.name, buffer };
		}
	}

	function bufferPath(node: Node): { root: Node | Symbol; path: string; start: number } {
		const fields: string[] = [];
		let receiver = collapsedValue(node);
		while (receiver.kind === '.') {
			const [owner, field] = receiver.children;
			fields.unshift(fieldKey(owner, field));
			receiver = collapsedValue(owner);
		}
		const input = pipeInput(receiver);
		if (input) {
			const origin = bufferPath(semantic.explicitThread(input));
			return { root: origin.root, path: [origin.path, ...fields].filter(Boolean).join('.'), start: receiver.start };
		}
		const binding = receiver.kind === 'ident' ? bindingRoot(receiver.symbol) : undefined;
		return { root: binding ?? receiver, path: fields.join('.'), start: receiver.start };
	}

	function samePath(left: Node, right: Node) {
		const a = bufferPath(initializer(left) ?? left), b = bufferPath(initializer(right) ?? right);
		return a.root === b.root && a.path === b.path;
	}

	function literalBytes(value: Node, source: Node | undefined) {
		const type = resolver(value);
		const raw = source?.kind === 'string' ? (source.value ?? text(source)).slice(1, -1)
			: type.kind === 'type' && type.family === 'literal' && typeof type.value === 'string' ? type.value : undefined;
		if (raw !== undefined) return new TextEncoder().encode(decodeEscapes(raw, source ?? value));
	}

	function constantLength(value: Node, source: Node | undefined) {
		const bytes = literalBytes(value, source);
		if (bytes) return bytes.length;
		const type = resolver(value);
		if (!isTypeParam(type) && !hasUnresolvedType(type)) return staticLength(type);
	}

	const maxInt32 = 2147483647;

	function measureBounds(node: Node, seen: Set<Node>, bindings?: WindowBindings): Bounds | undefined {
		const measure = slotMeasure(node);
		if (!measure?.buffer || (measure.op !== 'length' && measure.op !== 'capacity')) return;
		const original = semantic.explicitThread(itemValue(measure.buffer));
		const buffer = boundWindowInput(original, bindings);
		const ctor = initializer(buffer);
		const window = windowBounds(buffer, new Set(seen), bindings);
		if (window) return window;
		if (measure.op === 'length') {
			const size = constantLength(buffer, ctor);
			if (size !== undefined) return { minimum: size, limit: size };
		}
		return bufferBounds(buffer, ctor, buffer === original ? node.end : buffer.end, measure.op === 'capacity', seen);
	}

	function bufferBounds(buffer: Node, ctor: Node | undefined, at: number, capacity: boolean, seen = new Set<Node>()) {
		const dynamic = { minimum: 0, limit: maxInt32 };
		if (ctor?.kind !== 'call' || ctor.children[0].kind !== 'typeident') return dynamic;
		const target = resolveType(ctor.children[0]);
		if (target?.kind !== 'type' || target.family !== 'buffer') return dynamic;
		const size: Bounds = indexBounds(ctor.children[1], new Set(seen)) ?? dynamic;
		if (size.choices && (capacity || !target.components?.length)) return size;
		const bounds = capacity || !target.components?.length ? size : arrayBounds(buffer, at);
		return { minimum: Math.max(0, bounds.minimum), limit: Math.min(bounds.limit, size.limit, dynamic.limit) };
	}

	type Decisions = readonly { scope?: WindowBindings; condition: Node; branch: number }[];
	const unknownExtent: Bounds = { minimum: 0, limit: maxInt32 };

	function selectedBounds(value: Bounds, decisions: Decisions): Bounds {
		while (value.condition && value.choices) {
			const condition = value.condition;
			const choice = decisions.find(entry => entry.scope === value.scope && samePath(entry.condition, condition))?.branch;
			if (choice === undefined) break;
			const selected = value.choices[choice];
			if (!selected) break;
			value = value.owners && !selected.owners ? { ...selected, owners: value.owners } : selected;
		}
		return value;
	}

	function combineBounds(left: Bounds, right: Bounds,
		evaluate: (a: Bounds, b: Bounds, size: Bounds, decisions: Decisions) => Bounds | undefined,
		size: Bounds = unknownExtent, decisions: Decisions = []): Bounds | undefined {
		left = selectedBounds(left, decisions);
		right = selectedBounds(right, decisions);
		size = selectedBounds(size, decisions);
		const { condition, scope } = left.condition ? left : right.condition ? right : size;
		if (!condition) return evaluate(left, right, size, decisions);
		const branch = (i: number) => combineBounds(left, right, evaluate, size, [...decisions, { condition, scope, branch: i }]);
		const a = branch(0), b = branch(1);
		if (a && b) return mergeBounds(a, b, condition, scope);
	}

	function mapBounds(bounds: Bounds, evaluate: (value: Bounds) => Bounds | undefined) {
		return combineBounds(bounds, bounds, evaluate);
	}

	function unaryBounds(node: NodeMap['negate'] | NodeMap['~'], seen: Set<Node>, bindings?: WindowBindings): Bounds | undefined {
		const type = resolver(node);
		if (type.kind !== 'type' || type.family !== 'int' || type.size !== 4) return;
		const bounds = indexBounds(node.children[0], seen, bindings);
		if (!bounds || bounds.minimum < ~maxInt32 || bounds.limit > maxInt32) return;
		const base = node.kind === '~' ? -1 : 0;
		if (base - bounds.minimum > maxInt32) return;
		return mapBounds(bounds, value => ({ minimum: base - value.limit, limit: base - value.minimum }));
	}

	type IndexOp = Parameters<typeof semantic.fold>[0];

	function indexOperator(kind: Node['kind']): kind is IndexOp {
		return ['+', '-', '*', '/', '%', '&', '|', '^', '<:', ':>'].includes(kind);
	}

	function arithmeticBounds(node: Node, seen: Set<Node>, bindings?: WindowBindings): Bounds | undefined {
		const op = node.kind;
		if (!indexOperator(op) || !('children' in node) || !node.children) return;
		const type = resolver(node);
		if (type.kind !== 'type' || type.family !== 'int' || type.size !== 4) return;
		const [x, y] = node.children;
		if (!x || !y) return;
		const left = indexBounds(x, new Set(seen), bindings);
		if (!left) return;
		if (sameIndex(x, y, bindings)) return mapBounds(left, a => foldBounds(op, a, a));
		const right = indexBounds(y, new Set(seen), bindings);
		if (right) return combineBounds(left, right, (a, b) => foldBounds(op, a, b));
	}

	function foldBounds(op: IndexOp, left: Bounds, right: Bounds): Bounds | undefined {
		if (op === '/' && right.minimum <= 0 && right.limit >= 0) return;
		if (!['+', '-', '*', '/'].includes(op) && (left.minimum !== left.limit || right.minimum !== right.limit)) return;
		const values: number[] = [];
		for (const a of [left.minimum, left.limit])
			for (const b of [right.minimum, right.limit]) {
				if (!Number.isFinite(a) || !Number.isFinite(b)) return;
				const result = semantic.fold(op, BigInt(a), BigInt(b), 31n);
				if (result === undefined || BigInt.asIntN(32, result) !== result) return;
				values.push(Number(result));
			}
		return { minimum: Math.min(...values), limit: Math.max(...values) };
	}

	function constantInteger(index: Node, seen: Set<Node>, bindings?: WindowBindings) {
		return semantic.knownInt(index, node => {
			const owner = inputCaller(node, bindings);
			const bounds = owner ? indexBounds(node, new Set(owner.seen), owner.bindings) : measureBounds(node, seen, bindings);
			if (bounds && bounds.limit === bounds.minimum && Number.isFinite(bounds.limit)) return bounds.limit;
		}, bindings);
	}

	const scopedBounds = new WeakMap<WindowBindings, Map<Node, Bounds | undefined>>();
	const localBounds = new Map<Node, Bounds | undefined>();

	function conditionalIndex(source: NodeMap['?'], seen: Set<Node>, bindings?: WindowBindings) {
		const [condition, left, right] = source.children;
		if (!right) return;
		const input = boundWindowInput(condition, bindings);
		const truth = knownTruth(input, new Map(), undefined, bindings);
		if (truth !== undefined) return indexBounds(truth ? left : right, seen, bindings);
		const a = indexBounds(left, new Set(seen), bindings);
		const b = samePath(left, right) ? a : indexBounds(right, seen, bindings);
		return a && b && mergeBounds(a, b, input, input === condition ? bindings : undefined);
	}

	function indexBounds(index: Node | undefined, seen = new Set<Node>(), bindings?: WindowBindings): Bounds | undefined {
		if (!index || seen.has(index)) return;
		const input = boundWindowInput(index, bindings);
		const caller = inputCaller(input, bindings);
		if (caller) return indexBounds(input, new Set(caller.seen), caller.bindings);
		seen.add(index);
		const source = initializer(index) ?? index;
		let cache = bindings ? scopedBounds.get(bindings) : localBounds;
		if (!cache && bindings) {
			cache = new Map<Node, Bounds | undefined>();
			scopedBounds.set(bindings, cache);
		}
		if (cache?.has(source)) return cache.get(source);
		const result = evaluateIndex(source, seen, bindings);
		cache?.set(source, result);
		return result;
	}

	function evaluateIndex(source: Node, seen: Set<Node>, bindings?: WindowBindings): Bounds | undefined {
		const emitted = emittedSource(source);
		if (emitted) return indexBounds(emitted, seen, bindings);
		if (source.kind === '?' && source.children[2])
			return conditionalIndex(source, seen, bindings);
		const measured = measureBounds(source, seen, bindings);
		if (measured) return measured;
		const constant = constantInteger(source, seen, bindings);
		if (constant !== undefined) return { minimum: Number(constant), limit: Number(constant) };
		if (source.kind === 'negate' || source.kind === '~') return unaryBounds(source, seen, bindings);
		return arithmeticBounds(source, seen, bindings);
	}

	function isSlotLimit(buffer: Node, index: Node, at: number) {
		const source = initializer(index) ?? index;
		const measure = slotMeasure(source);
		if (!measure?.buffer) return false;
		const measured = semantic.explicitThread(itemValue(measure.buffer));
		if (!samePath(buffer, measured)) return false;
		if (measure.op === 'capacity') return true;
		return measure.op === 'length' && (source === index || arrayBounds(buffer, at, source.end).limit <= arrayBounds(measured, source.end).minimum);
	}

	const sliceType = sliceSymbol?.kind === 'function' ? sliceSymbol : sliceSymbol?.type;
	const stringSlice = sliceType?.kind === 'function' ?
		sliceType.overloads?.find(arm => arm.parameters?.[0]?.type === BT.String) : undefined;

	function checksByteOffsets(fn: SymbolMap['function']) {
		return fn === stringSlice || isStringRead(fn);
	}

	function windowTarget(source: Node, context = semantic) {
		if (source.kind === 'call') return context.effectiveCallFunction(source);
		if (source.kind === '>>' && source.children.length === 2 && source.children[1])
			return pipeStageFn(source.children[1]);
	}

	function windowInputs(source: Node, fn: SymbolMap['function'], context = semantic) {
		const params = fn.parameters ?? [];
		const input = source.kind === '>>' ? source.children[0] : source.kind === 'call' ? source.children[1] : undefined;
		return input && (source.kind === '>>' || input.kind === 'data')
			? context.stageArguments(input, context.resolver(input), params)
			: bindCallArguments(params, argumentNodes(input)).arguments;
	}

	function windowArguments(source: Node, context = semantic) {
		const fn = windowTarget(source, context);
		if (fn && fn.flags & Flags.Intrinsic && fn.name === 'window') return windowInputs(source, fn, context);
	}

	function indexIdentity(value: Node, bindings?: WindowBindings): Node {
		const input = boundWindowInput(value, bindings);
		const source = initializer(input) ?? input;
		if (!['+', '-', '|', '^', '<:', ':>', '*', '/'].includes(source.kind)) return input;
		const [x, y] = childNodes(source);
		if (!x || !y) return input;
		const neutral = source.kind === '*' || source.kind === '/' ? 1n : 0n;
		if (constantInteger(y, new Set(), bindings) === neutral) return indexIdentity(x, bindings);
		if (['+', '|', '^', '*'].includes(source.kind) && constantInteger(x, new Set(), bindings) === neutral)
			return indexIdentity(y, bindings);
		return input;
	}

	function sameIndex(left: Node, right: Node, bindings?: WindowBindings, pairs = new Map<Node, Map<Node, boolean>>()): boolean {
		left = indexIdentity(left, bindings);
		right = indexIdentity(right, bindings);
		if (samePath(left, right)) return true;
		const a = initializer(left) ?? left, b = initializer(right) ?? right;
		const previous = pairs.get(a)?.get(b);
		if (previous !== undefined) return previous;
		const matches = compareIndex(a, b, bindings, pairs);
		const row = pairs.get(a) ?? new Map<Node, boolean>();
		row.set(b, matches);
		pairs.set(a, row);
		return matches;
	}

	function compareIndex(a: Node, b: Node, bindings: WindowBindings | undefined, pairs: Map<Node, Map<Node, boolean>>) {
		if (a.kind === 'number' && b.kind === 'number') return a.value === b.value;
		if (a.kind !== b.kind || !['+', '-', '*', '/', '%', '&', '|', '^', '<:', ':>', 'negate', '~'].includes(a.kind)) return false;
		const x = childNodes(a), y = childNodes(b);
		if (!x.length || x.length !== y.length) return false;
		const equal = (i: number, j: number) => !!x[i] && !!y[j] && sameIndex(x[i], y[j], bindings, pairs);
		return x.every((_, i) => equal(i, i)) ||
			(['+', '*', '&', '|', '^'].includes(a.kind) && equal(0, 1) && equal(1, 0));
	}

	function mergeBounds(left: Bounds, right: Bounds, condition?: Node, scope?: WindowBindings): Bounds {
		if (left === right) return left;
		const minimum = Math.min(left.minimum, right.minimum), limit = Math.max(left.limit, right.limit);
		const owners = left.owners && right.owners ? [...new Set([...left.owners, ...right.owners])] : undefined;
		if (minimum === limit && !owners) return { minimum, limit };
		const count = (left.count ?? 1) + (right.count ?? 1);
		if (count > 256) return { minimum, limit, owners };
		return { condition, scope, count, choices: [left, right], owners, minimum, limit };
	}

	type WindowBindings = Map<Symbol, Node>;
	const callers = new WeakMap<WindowBindings, { bindings?: WindowBindings; seen: Set<Node> }>();

	function inputCaller(input: Node, bindings?: WindowBindings) {
		if (bindings && [...bindings.values()].includes(input)) return callers.get(bindings);
	}

	function boundWindowInput(value: Node, bindings?: WindowBindings) {
		if (!bindings) return value;
		const input = initializer(value) ?? value;
		return input.kind === 'ident' ? bindings.get(input.symbol) ?? value : value;
	}

	function returnedWindowBounds(source: Node, seen: Set<Node>, bindings?: WindowBindings, at?: number): Bounds | undefined {
		const emitted = emittedSource(source);
		if (emitted) return windowBounds(emitted, seen, bindings, at);
		if (source.kind === '?' && source.children[2]) {
			const truth = knownTruth(source.children[0], new Map(), undefined, bindings);
			if (truth !== undefined) return windowBounds(truth ? source.children[1] : source.children[2], seen, bindings, at);
			const left = windowBounds(source.children[1], new Set(seen), bindings, at);
			if (samePath(source.children[1], source.children[2])) return left;
			const right = windowBounds(source.children[2], new Set(seen), bindings, at);
			const condition = boundWindowInput(source.children[0], bindings);
			if (left || right) {
				const a = left ?? windowBounds(source.children[1], new Set(seen), bindings, source.end);
				const b = right ?? windowBounds(source.children[2], seen, bindings, source.end);
				if (a && b) return mergeBounds(a, b, condition, condition === source.children[0] ? bindings : undefined);
			}
			return;
		}
		const next = returnedInput(source, seen, bindings);
		if (next) return windowBounds(next.value, seen, next.bindings, at);
	}

	function returnedInput(source: Node, seen: Set<Node>, bindings?: WindowBindings) {
		const target = windowTarget(source);
		const fn = target?.definition;
		if (!target || fn?.kind !== 'fn' || !fn.statements || seen.has(fn)) return;
		const results = fn.statements.filter(statement => statement.kind === 'next');
		const result = results[0]?.children?.[0];
		if (results.length !== 1 || !result) return;
		const args = windowInputs(source, target);
		const scope = new Map(bindings);
		fn.parameters?.forEach(({ symbol }, i) => {
			const arg = args[i];
			if (arg) scope.set(symbol, boundWindowInput(arg, bindings));
		});
		const forwarded = boundWindowInput(result, scope);
		if (forwarded !== result) return { value: forwarded, bindings };
		callers.set(scope, { bindings, seen: new Set(seen) });
		seen.add(fn);
		return { value: result, bindings: scope };
	}

	type WindowCache = Map<number | undefined, Map<Node, Bounds | undefined>>;
	let checkedWindows: WindowCache | undefined;
	const boundWindows = new WeakMap<WindowBindings, WindowCache>();

	function windowCache(bindings: WindowBindings | undefined, at: number | undefined) {
		let caches = bindings ? boundWindows.get(bindings) : checkedWindows;
		if (!caches) {
			if (!bindings) return;
			caches = new Map();
			boundWindows.set(bindings, caches);
		}
		let cache = caches.get(at);
		if (!cache) {
			cache = new Map();
			caches.set(at, cache);
		}
		return cache;
	}

	function windowBounds(value: Node, seen = new Set<Node>(), bindings?: WindowBindings, at?: number): Bounds | undefined {
		const input = boundWindowInput(value, bindings);
		const caller = inputCaller(input, bindings);
		if (caller)
			return windowBounds(input, new Set(caller.seen), caller.bindings, at === undefined ? undefined : input.end);
		const source = initializer(input);
		if (!source || seen.has(source)) return;
		if (at !== undefined && source.kind === 'call' && source.children[0].kind === 'typeident')
			return { ...bufferBounds(input, source, bindings ? input.end : at, false, seen), endpoint: source.children[1], bindings, owners: [input] };
		const args = windowArguments(source);
		const cache = windowCache(bindings, args ? undefined : at);
		if (cache?.has(source)) return cache.get(source);
		seen.add(source);
		const bounds = args
			? rangeBounds(args.map(arg => arg && boundWindowInput(arg, bindings)), source.end, seen, bindings)
			: returnedWindowBounds(source, seen, bindings, at);
		cache?.set(source, bounds);
		return bounds;
	}

	function rangeBounds(args: readonly (Node | undefined)[], at: number, seen: Set<Node>, bindings?: WindowBindings): Bounds {
		const backing = args[0] && windowBounds(args[0], new Set(seen), bindings, bindings ? args[0].end : at);
		const left = indexBounds(args[1], new Set(seen), bindings);
		const right = indexBounds(args[2], new Set(seen), bindings);
		const width = args[1] && args[2] && rangeWidth(args[1], args[2], bindings);
		const dynamic = { minimum: 0, limit: maxInt32 };
		return combineBounds(left ?? dynamic, right ?? dynamic, (a, b, size) => ({
			origin: args[1], endpoint: args[2], bindings,
			minimum: Math.max(0, b.minimum - a.limit, width?.minimum ?? 0),
			limit: Math.min(width?.limit ?? maxInt32, Math.min(size.limit, b.limit) - Math.max(0, a.minimum)),
		}), backing) ?? dynamic;
	}

	function rangeStatus(left: Bounds, right: Bounds, size: Bounds, at: number, origin: Node, endpoint: Node) {
		const width = rangeWidth(origin, endpoint) ?? unknownExtent;
		return combineBounds(left, right, (a, b, owner, decisions) => {
			const first = Math.max(0, a.minimum), last = Math.min(b.limit, owner.limit);
			const count = Math.max(0, width.minimum, b.minimum - a.limit);
			if (first + count > last || count > width.limit || a.limit < 0 || b.minimum > owner.limit)
				return { minimum: 0, limit: 0 };
			const start = Math.min(a.limit, last - count), end = Math.max(b.minimum, first + count);
			const vacant = count > 0 && owner.owners?.every(buffer =>
				windowVacancy(buffer, { start, end, count, first, last, origin, endpoint }, at, owner.limit, decisions));
			const status = vacant ? 1 : 2;
			return { minimum: status, limit: status };
		}, size)?.limit;
	}

	function windowSizeBounds(buffer: Node, type: Type, at: number): Bounds {
		const size = windowBounds(buffer, new Set(), undefined, at) ?? unknownExtent;
		if (!sparseType(type)) return size;
		const maximum = maximumSlots(type.elem);
		function bounded(value: Bounds): Bounds {
			if (value.limit <= maximum) return value;
			return { ...value, limit: maximum, choices: value.choices?.map(bounded) };
		}
		return bounded(size);
	}

	function vacantWindowSlot(buffer: Node, start: Node, end: Node, node: Node) {
		const writes = sparseWrites(buffer, node.end);
		const covered = (index: Node) => (rangeWidth(start, index)?.minimum ?? -1) >= 0 &&
			(rangeWidth(index, end)?.minimum ?? 0) > 0;
		const assumeLive = (probe: SlotProbe) => {
			if (!samePath(probe.buffer, buffer) || !covered(probe.index)) return;
			const bounds = indexBounds(probe.index);
			for (const [write] of writes) {
				if (write.start <= probe.node.end) continue;
				const other = indexBounds(write.index);
				if (!bounds || !other || intersectsSlots(bounds, other)) return;
			}
			return true;
		};
		const memo: TruthMemo = new Map();
		for (let guard = guards.get(node); guard; guard = guard.parent) {
			const outcome = knownTruth(guard.condition, memo, assumeLive);
			if (outcome !== undefined && outcome !== guard.expected && knownTruth(guard.condition) === undefined) return true;
		}
		if (covered(start) && slotState(buffer, start, node) === false) return true;
		for (const [{ clear, index }] of writes)
			if (clear && index && covered(index) && slotState(buffer, index, node) === false) return true;
		return false;
	}

	function checkWindow(buffer: Node, start: Node, end: Node, node: Node) {
		const at = node.end;
		const type = resolver(buffer);
		const sparse = sparseType(type);
		const extent = sparse ? 'slot capacity' : 'buffer length';
		const left = indexBounds(start), right = indexBounds(end);
		if (left && left.limit < 0) return error('window start must be non-negative', start);
		if (right && right.limit < 0) return error('window end must be non-negative', end);
		if (left && right && left.minimum > right.limit) return error('window start must not exceed end', start);
		const size = windowSizeBounds(buffer, type, at);
		if (Math.max(left?.minimum ?? 0, right?.minimum ?? 0) > size.limit)
			return error(`window range exceeds ${extent} (at most ${size.limit})`, end);
		const status = rangeStatus(left ?? unknownExtent, right ?? unknownExtent, size, at, start, end);
		if (status === 0)
			return error('window range must satisfy 0 <= start <= end <= ' + extent, end);
		if ([start, end].some(bound => exceedsExtent(buffer, bound, size, at)))
			return error('window range exceeds ' + extent, end);
		if (status === 1 || sparse && vacantWindowSlot(buffer, start, end, node))
			error('window includes a vacant slot; initialize every element with set first', buffer);
	}

	type RequiredSlots = { origin: Node; endpoint: Node; start: number; end: number; count: number; first: number; last: number };

	function windowVacancy(buffer: Node, required: RequiredSlots, at: number, limit: number, decisions: Decisions) {
		const type = resolver(buffer);
		if (type.kind !== 'type' || type.family !== 'buffer' || !(sparseType(type) || hasHandle(type.elem))) return false;
		const writes: Growth[] = [];
		visitStorageWrites(buffer, at, write => writes.push(write));
		const merged = mergeWrites(writes).map(write =>
			write.index && !write.span ? { ...write, span: slotBounds(write.index) } : write);
		let budget = 256;
		function vacant(path: Decisions): boolean {
			if (hasVacancy(merged, required, at, limit, path)) return true;
			if (relativeVacancy(merged, required, at, path)) return true;
			if (--budget <= 0) return false;
			const seen: Bounds[] = [];
			for (const write of merged) {
				const bounds = selectedBounds(write.span ?? unknownExtent, path);
				const { condition, scope } = bounds;
				if (!condition) continue;
				if (seen.some(b => b.scope === scope && b.condition && samePath(b.condition, condition)))
					return [0, 1].every(branch => vacant([...path, { condition, scope, branch }]));
				seen.push(bounds);
			}
			return false;
		}
		return vacant(decisions);
	}

	function slotBounds(value: Node, memo = new Map<Node, Bounds>()): Bounds {
		const slot = indexIdentity(value);
		const source = initializer(slot) ?? slot;
		const cached = memo.get(source);
		if (cached) return cached;
		let bounds = indexBounds(slot) ?? unknownExtent;
		if (source.kind === '?' && source.children[2]) {
			const [condition, left, right] = source.children;
			const truth = knownTruth(condition);
			if (truth !== undefined || sameIndex(left, right))
				return slotBounds(truth === false ? right : left, memo);
			bounds = mergeBounds(slotBounds(left, memo), slotBounds(right, memo), condition);
		}
		const result = { ...bounds, slot };
		memo.set(source, result);
		return result;
	}

	function mergeWritePair(write: Growth, other: Growth, guard: Guard, index: Node, alternate: Node): Growth {
		if (!write.span && !other.span && sameIndex(index, alternate)) return { ...write, branch: guard.parent };
		const previous = other.span ?? slotBounds(alternate);
		const current = write.span ?? slotBounds(index);
		const span = guard.expected ? mergeBounds(current, previous, guard.condition) : mergeBounds(previous, current, guard.condition);
		return { ...write, branch: guard.parent, span, index: guard.condition };
	}

	function mergeWrites(writes: Growth[]) {
		const result: Growth[] = [];
		const pending = new Map<Node, Growth>();
		for (let write of writes) {
			while (write.branch) {
				const guard = write.branch;
				if (guard.taken) {
					write = { ...write, branch: guard.parent };
					continue;
				}
				const other = pending.get(guard.condition);
				if (!other) {
					pending.set(guard.condition, write);
					break;
				}
				if (other.branch?.expected === guard.expected || !write.single || !other.single ||
					!write.index || !other.index || write.clear !== other.clear) {
					if (!write.clear) result.push(write);
					break;
				}
				pending.delete(guard.condition);
				write = mergeWritePair(write, other, guard, write.index, other.index);
			}
			if (!write.branch) result.push(write);
		}
		for (const write of pending.values()) if (!write.clear) result.push(write);
		return result;
	}

	function relativeVacancy(writes: Growth[], required: RequiredSlots, at: number, path: Decisions) {
		const { origin, endpoint, count } = required;
		if (required.first === required.start && required.last === required.end) return false;
		const relative = writes.map(write => {
			const { slot } = selectedBounds(write.span ?? unknownExtent, path);
			if (!slot) return { ...write, span: write.clear ? { minimum: count, limit: count } : unknownExtent };
			const beforeEnd = rangeWidth(slot, endpoint);
			const offset = rangeWidth(origin, slot);
			if (write.clear && (!offset || offset.minimum < 0 || offset.limit >= count))
				return { ...write, span: { minimum: count, limit: count } };
			const span = beforeEnd && beforeEnd.limit <= 0 ? { minimum: count, limit: count } : offset ?? unknownExtent;
			return { ...write, span: { ...span, slot } };
		});
		return hasVacancy(relative, { ...required, first: 0, start: 0, end: count, last: count }, at, count, path);
	}

	function hasVacancy(writes: Growth[], required: RequiredSlots, at: number, limit: number, decisions: Decisions) {
		const { start, end, first, last, count } = required;
		const final = new Set<number | Node>();
		const refills: Bounds[] = [];
		const assigned = new Map<Bounds, Bounds[]>();
		const cleared: Bounds[] = [];
		for (const write of writes.toSorted((a, b) => b.start - a.start)) {
			const slot = write.index;
			if (!write.single || !slot) return false;
			if (write.clear && write.until < at) continue;
			const bounds = selectedBounds(write.span ?? unknownExtent, decisions);
			const low = Math.max(0, bounds.minimum);
			const high = Math.min(limit - 1, bounds.limit);
			if (!intersectsSlots(bounds, { minimum: first, limit: last - 1 })) continue;
			if (duplicateSlot(final, bounds.slot, low, high)) continue;
			const range = { minimum: low, limit: high, choices: bounds.choices };
			if (!write.clear) refills.push(range);
			else if (low >= start && high < end) {
				const candidates = refills.filter(fill => intersectsSlots(fill, range));
				if (!candidates.length) return true;
				if (!cleared.some(other => intersectsSlots(other, range))) {
					if (!assignRefill(candidates, assigned)) return true;
					cleared.push(range);
				}
			}
		}
		if (refills.length < count) return true;
		if (start >= end) return false;
		if (refills.filter(fill => intersectsSlots(fill, { minimum: start, limit: end - 1 })).length < end - start) return true;
		if (!refills.some(range => range.choices)) return false;
		return !coversWindow(refills, start, end);
	}

	function coversWindow(refills: Bounds[], start: number, end: number) {
		const assigned = new Map<Bounds, Bounds[]>();
		for (let i = start; i < end; i++) {
			const slot = { minimum: i, limit: i };
			const candidates = refills.filter(fill => intersectsSlots(fill, slot));
			if (!assignRefill(candidates, assigned)) return false;
		}
		return true;
	}

	function assignRefill(candidates: Bounds[], assigned: Map<Bounds, Bounds[]>, seen = new Set<Bounds>()): boolean {
		for (const fill of candidates) {
			if (seen.has(fill)) continue;
			seen.add(fill);
			const previous = assigned.get(fill);
			if (!previous || assignRefill(previous, assigned, seen)) {
				assigned.set(fill, candidates);
				return true;
			}
		}
		return false;
	}

	function intersectsSlots(left: Bounds, right: Bounds): boolean {
		if (left.limit < right.minimum || right.limit < left.minimum) return false;
		if (left.choices) return left.choices.some(choice => intersectsSlots(choice, right));
		if (right.choices) return right.choices.some(choice => intersectsSlots(left, choice));
		return true;
	}

	function identicalSlot(left: Node, right: Node) {
		if (sameIndex(left, right)) return true;
		const distance = rangeWidth(left, right);
		return distance?.minimum === 0 && distance.limit === 0;
	}

	function duplicateSlot(slots: Set<number | Node>, slot: Node | undefined, low: number, high: number) {
		if (low === high) {
			if (slots.has(low)) return true;
			slots.add(low);
		} else if (slot) {
			for (const index of slots)
				if (typeof index !== 'number' && identicalSlot(index, slot)) return true;
			slots.add(slot);
		}
		return false;
	}

	function offsetBounds(index: Node, matches: (value: Node) => boolean, bindings?: WindowBindings) {
		const memo = new Map<Node, Bounds | undefined>();
		function offset(value: Node): Bounds | undefined {
			const input = indexIdentity(value, bindings);
			const source = initializer(input) ?? input;
			if (memo.has(source)) return memo.get(source);
			memo.set(source, undefined);
			const result = displacement(input, source);
			memo.set(source, result);
			return result;
		}
		function displacement(input: Node, source: Node): Bounds | undefined {
			if (matches(input)) return { minimum: 0, limit: 0 };
			if (source.kind !== '+' && source.kind !== '-') return;
			const [left, right] = source.children;
			const base = offset(left), delta = indexBounds(right, new Set(), bindings);
			if (base && delta) return source.kind === '+'
				? { minimum: base.minimum + delta.minimum, limit: base.limit + delta.limit }
				: { minimum: base.minimum - delta.limit, limit: base.limit - delta.minimum };
			if (source.kind === '-') return;
			const other = offset(right), add = indexBounds(left, new Set(), bindings);
			if (other && add) return { minimum: other.minimum + add.minimum, limit: other.limit + add.limit };
		}
		const distance = offset(index);
		if (distance && distance.minimum >= -maxInt32 && distance.limit <= maxInt32) return distance;
	}

	type Terms = Map<Node, number>;

	function addTerms(target: Terms, source: Terms, factor: number) {
		for (const [term, count] of source) {
			const sum = ((target.get(term) ?? 0) + Math.imul(count, factor)) | 0;
			if (sum) target.set(term, sum);
			else target.delete(term);
		}
		return target;
	}

	function rangeWidth(start: Node, end: Node, bindings?: WindowBindings, origin?: Node) {
		const memo = new Map<Node, Terms>();
		const atoms: Node[] = [];
		function terms(value: Node): Terms {
			const input = indexIdentity(value, bindings);
			const source = initializer(input) ?? input;
			const cached = memo.get(source);
			if (cached) return cached;
			const result = expand(source);
			memo.set(source, result);
			return result;
		}
		function expand(source: Node): Terms {
			if (source.kind === '+' || source.kind === '-') {
				const [left, right] = source.children;
				return addTerms(new Map(terms(left)), terms(right), source.kind === '+' ? 1 : -1);
			}
			if (source.kind === 'negate') return addTerms(new Map(), terms(source.children[0]), -1);
			if (source.kind === '*') {
				const [left, right] = source.children;
				const x = constantInteger(left, new Set(), bindings), y = constantInteger(right, new Set(), bindings);
				if (x !== undefined) return addTerms(new Map(), terms(right), Number(x));
				if (y !== undefined) return addTerms(new Map(), terms(left), Number(y));
			}
			const atom = atoms.find(node => sameIndex(node, source, bindings));
			if (!atom) atoms.push(source);
			return new Map([[atom ?? source, 1]]);
		}
		const difference = addTerms(new Map(terms(end)), terms(start), -1);
		if (origin) addTerms(difference, terms(origin), 1);
		let minimum = 0, limit = 0;
		for (const [node, count] of difference) {
			const bounds = indexBounds(node, new Set(), bindings);
			if (!bounds) return;
			const a = bounds.minimum * count, b = bounds.limit * count;
			minimum += Math.min(a, b);
			limit += Math.max(a, b);
			if (!Number.isSafeInteger(minimum) || !Number.isSafeInteger(limit)) return;
		}
		if (minimum === limit) return { minimum: minimum | 0, limit: limit | 0 };
		if (minimum >= -maxInt32 && limit <= maxInt32) return { minimum, limit };
	}

	function exceedsExtent(buffer: Node, bound: Node, size: Bounds, at: number) {
		const distance = offsetBounds(bound, value => isSlotLimit(buffer, value, at));
		if (distance && distance.minimum > 0) return true;
		return pastEndpoint(size, bound, 1);
	}

	function pastEndpoint(size: Bounds, index: Node, threshold: number): boolean {
		if (!size.endpoint) return !!size.choices?.every(choice => pastEndpoint(choice, index, threshold));
		const distance = rangeWidth(size.endpoint, index, size.bindings, size.origin);
		if (distance) return distance.minimum >= threshold;
		const upper = rangeWidth(size.endpoint, index, size.bindings);
		return !!upper && upper.minimum >= threshold;
	}

	function outsideWindow(size: Bounds, index: Node, bounds?: Bounds): boolean {
		if (!size.limit || (bounds && (bounds.limit < 0 || bounds.minimum >= size.limit))) return true;
		if (bounds?.condition && size.condition && bounds.scope === size.scope && samePath(bounds.condition, size.condition))
			return !!bounds.choices?.every((choice, i) => outsideWindow(size.choices?.[i] ?? size, index, choice));
		if (bounds?.choices) return bounds.choices.every(choice => outsideWindow(size, index, choice));
		if (size.choices) return size.choices.every(choice => outsideWindow(choice, index, bounds));
		return pastEndpoint(size, index, 0);
	}

	function checkWindowRead(buffer: Node, index: Node, at: number) {
		const size = windowBounds(buffer);
		if (!size) return;
		const bounds = indexBounds(index);
		if (bounds && bounds.limit < 0) return error('get index must be non-negative', index);
		const distance = offsetBounds(index, value => isSlotLimit(buffer, value, at));
		if (outsideWindow(size, index, bounds) || distance && distance.minimum >= 0)
			error('get index must be less than window length', index);
	}

	function checkStringSlice(value?: Node, start?: Node, end?: Node) {
		if (!value || !start || !end) return;
		const bytes = literalBytes(value, initializer(value));
		const left = indexBounds(start), right = indexBounds(end);
		for (const [label, node, bounds] of [['start', start, left], ['end', end, right]] as const) {
			if (!bounds) continue;
			if (bounds.limit < 0) return error(`slice ${label} must be non-negative`, node);
			if (!bytes) continue;
			if (bounds.minimum > bytes.length)
				return error(`slice ${label} exceeds String byte length ${bytes.length}`, node);
			const byte = bytes[bounds.minimum];
			if (bounds.minimum === bounds.limit && byte !== undefined && (byte & 192) === 128)
				return error(`slice ${label} must be a UTF-8 scalar boundary`, node);
		}
		if (left && right && left.minimum > right.limit)
			error('slice start must not exceed end', start);
	}

	function checkStringIndex(value?: Node, index?: Node) {
		if (!value || !index) return;
		const bounds = indexBounds(index);
		if (bounds && bounds.limit < 0) return error('get index must be non-negative', index);
		const size = constantLength(value, initializer(value));
		const measure = slotMeasure(initializer(index) ?? index);
		if (size === 0 || (bounds && bounds.minimum >= (size ?? maxInt32)) ||
			(measure?.op === 'length' && measure.buffer && samePath(value, itemValue(measure.buffer))))
			error('get index must be less than String byte length' + (size === undefined ? '' : ' ' + size), index);
	}

	function sparseType(type: Type | undefined): type is ResolvedType & { family: 'buffer'; storage: 'sparse' } {
		return type?.kind === 'type' && type.family === 'buffer' && type.storage === 'sparse';
	}

	function sameSlotIndex(written: Node | undefined, other: Bounds | undefined, index: Node, bounds: Bounds | undefined) {
		return written && samePath(written, index) ||
			bounds && bounds.minimum === other?.limit && bounds.limit === other.minimum;
	}

	function sparseWrites(buffer: Node, at: number) {
		const writes = new Map<Growth, string>();
		initializer(buffer, (owner, suffix) => {
			const { root, path } = bufferPath(owner);
			const field = path ? path + suffix : suffix.slice(1);
			for (const write of slotGrowth.get(root) ?? []) {
				if (write.path && write.path !== field && !field.startsWith(write.path + '.')) continue;
				if (write.skipped || write.start >= at && !repeated.has(buffer)) continue;
				writes.set(write, field);
			}
		});
		return [...writes].sort(([a], [b]) => a.start - b.start);
	}

	type SlotProbe = { buffer: Node; index: Node; node: Node };
	const occupancy = new WeakMap<Node, SlotProbe>();

	const probeStates = new WeakMap<SlotProbe, boolean | undefined>();

	function probeState(probe: SlotProbe, assume?: (probe: SlotProbe) => boolean | undefined) {
		const assumed = assume?.(probe);
		if (assumed !== undefined) return assumed;
		if (probeStates.has(probe)) return probeStates.get(probe);
		probeStates.set(probe, undefined);
		const state = slotState(probe.buffer, probe.index, probe.node);
		probeStates.set(probe, state);
		return state;
	}

	function slotSize(buffer: Node) {
		const ctor = initializer(buffer);
		return ctor?.kind === 'call' && ctor.children[0].kind === 'typeident' ? ctor.children[1] : undefined;
	}

	function testedSlot(condition: Node, buffer: Node, index: Node, since: number) {
		const evaluate = (live: boolean) => knownTruth(condition, new Map(), probe => {
			if (probe.node.end < since || !samePath(probe.buffer, buffer)) return;
			if (sameSlotIndex(probe.index, indexBounds(probe.index), index, indexBounds(index))) return live;
		});
		const vacant = evaluate(false), occupied = evaluate(true);
		if (vacant !== undefined && vacant !== occupied) return occupied;
	}

	function slotState(buffer: Node, index: Node, node: Node): boolean | undefined {
		const bounds = indexBounds(index);
		let live: boolean | undefined = slotSize(buffer) ? false : undefined;
		let last = 0;
		const branches: { guard: Guard; alternate: boolean | undefined }[] = [];
		function enter(guard?: Guard) {
			const path: Guard[] = [];
			for (let g = guard; g; g = g.parent) if (g.taken === undefined) path.unshift(g);
			let depth = 0;
			while (depth < path.length && branches[depth]?.guard === path[depth]) depth++;
			while (branches.length > depth) {
				const frame = branches.pop();
				if (!frame) break;
				const sibling = path[depth];
				if (branches.length === depth && sibling?.condition === frame.guard.condition) {
					branches.push({ guard: sibling, alternate: live });
					live = frame.alternate;
					depth++;
					break;
				}
				if (live !== frame.alternate) live = undefined;
			}
			for (const branch of path.slice(depth)) {
				const test = testedSlot(branch.condition, buffer, index, last);
				const selected = test === undefined ? live : test === branch.expected;
				branches.push({ guard: branch, alternate: test === undefined ? live : !selected });
				live = selected;
			}
		}
		for (const [write, path] of sparseWrites(buffer, node.end)) {
			const other = indexBounds(write.index);
			if (bounds && other && (other.limit < bounds.minimum || other.minimum > bounds.limit)) continue;
			enter(write.branch);
			last = write.start;
			const next = write.clear ? false : write.index ? true : undefined;
			if (write.start < node.end && node.end <= write.until && write.path === path &&
				sameSlotIndex(write.index, other, index, bounds)) live = next;
			else if (live !== next) live = undefined;
		}
		enter(guards.get(node));
		return live;
	}

	function sparseLength(fn: SymbolMap['function'], type: Type | undefined) {
		if (fn.flags & Flags.Intrinsic && fn.name === 'length' && sparseType(type))
			return 'Slots have no dense length; use capacity or occupied';
	}

	function maximumSlots(element: Type) {
		return hasUnresolvedType(element) ? maxInt32 : slotCapacityLimit(element);
	}

	function checkSparse(element: Type, op: string | undefined, buffer: Node | undefined, index: Node | undefined, node: Node) {
		if (!buffer || !index || !op || op === 'window') return;
		if (op === 'occupied') occupancy.set(node, { buffer, index, node });
		pendingBounds.push(() => {
			const bounds = indexBounds(index);
			const size = slotSize(buffer);
			const cap = Math.min(indexBounds(size)?.limit ?? maxInt32, maximumSlots(element));
			if (bounds && bounds.limit < 0) return error(op + ' index must be non-negative', index);
			if (cap === 0 || bounds && bounds.minimum >= cap ||
				isSlotLimit(buffer, index, node.end) || size && samePath(size, index))
				return error(op + ' index must be less than slot capacity', index);
			if (op !== 'get' && op !== 'extract') return;
			if (slotState(buffer, index, node) === false)
				error(op + ' requires a live slot; initialize it with set first', index);
		});
	}

	function checkUnset(type: Type | undefined, buffer: Node | undefined, index: Node | undefined, node: Node) {
		if (type?.kind !== 'type' || type.family !== 'buffer' || semantic.someType(type.elem, isTypeParam)) return;
		if (!hasHandle(type.elem)) {
			error(`unset requires a buffer element containing NativeHandle, got ${typeToStr(type.elem)}`, buffer ?? node);
			return;
		}
		if (!index) return;
		pendingBounds.push(() => {
			const bounds = indexBounds(index);
			if (bounds && bounds.limit < 0) return error('unset index must be non-negative', index);
			if (bounds && bounds.minimum >= maxInt32) return error('unset index must be less than buffer length', index);
			if (buffer) checkUnsetLength(buffer, index, bounds?.minimum, node.end);
		});
	}

	type Bounds = { slot?: Node; count?: number; scope?: WindowBindings; condition?: Node; choices?: Bounds[]; limit: number; minimum: number; owners?: Node[]; bindings?: WindowBindings; origin?: Node; endpoint?: Node };
	type Growth = { branch?: Guard; span?: Bounds; skipped?: boolean; clear?: boolean; single: boolean; path: string; start: number; until: number; index?: Node; bounds?: Bounds };
	const pendingBounds: (() => void)[] = [];
	const guardedWrites: { write: Growth; guard: Guard; until: number }[] = [];
	const unconditional = new WeakMap<Node, number>();
	const slotGrowth = new Map<Symbol | Node, Growth[]>();

	function resolveGuards() {
		guardedWrites.sort((a, b) => a.write.start - b.write.start);
		for (const { write, guard, until } of guardedWrites) {
			const taken = guardOutcome(guard);
			if (taken) write.until = until;
			else if (taken === false) write.skipped = true;
			else {
				write.branch = guard;
				write.until = until;
			}
		}
	}

	function setWriteInterval(write: Growth, call: Node) {
		const guard = guards.get(call);
		const until = unconditional.get(call) ?? 0;
		if (guard) guardedWrites.push({ write, guard, until });
		else write.until = until;
	}

	function recordGrowth(fn: SymbolMap['function'], buffer: Node | undefined, position: number, index?: Node, call?: Node) {
		if (!buffer || fn.parameters?.[position]?.ownership !== 'var') return;
		const clear = isUnset(fn) || !!(fn.flags & Flags.Intrinsic) && fn.name === 'extract';
		const { root, path, start } = bufferPath(semantic.explicitThread(buffer));
		const writes = slotGrowth.get(root) ?? [];
		const set = fn.flags & Flags.Intrinsic && fn.name === 'set';
		const write: Growth = {
			clear, path, start: call?.end ?? start, until: 0,
			single: (clear || !!set) && !repeated.has(buffer) && !(call && repeated.has(call)),
			index: set || clear ? index : undefined,
		};
		if (call) setWriteInterval(write, call);
		writes.push(write);
		slotGrowth.set(root, writes);
	}

	function growthBounds(write: Growth): Bounds {
		if (write.bounds) return write.bounds;
		write.bounds = { limit: Infinity, minimum: write.index ? 1 : 0 };
		const index = indexBounds(write.index);
		if (index) write.bounds = { limit: index.limit + 1, minimum: Math.max(1, index.minimum + 1) };
		return write.bounds;
	}

	function visitStorageWrites(buffer: Node, at: number, visit: (write: Growth, start: number) => void) {
		initializer(buffer, (owner, suffix) => {
			const { root, path, start: origin } = bufferPath(owner);
			const start = owner === buffer ? at : origin;
			const definition = 'definition' in root ? root.definition : undefined;
			const scope = definition && repeated.get(owner)?.find(pipe => definition.start < pipe.start);
			const end = scope?.end ?? start;
			const full = path ? path + suffix : suffix.slice(1);
			for (const write of slotGrowth.get(root) ?? []) {
				if (!write.skipped && write.start <= end && (!write.path || write.path === full || full.startsWith(write.path + '.')))
					visit(write, start);
			}
		});
	}

	function arrayBounds(buffer: Node, at: number, since = 0) {
		let minimum = 0;
		const writes = new Map<number, Growth>();
		visitStorageWrites(buffer, at, (write, start) => {
			if (write.clear || write.start < since) return;
			const bounds = growthBounds(write);
			writes.set(write.start, write);
			if (!write.branch && write.start <= start && start <= write.until) minimum = Math.max(minimum, bounds.minimum);
		});
		let limit = 0;
		for (const write of [...writes.values()].sort((a, b) => a.start - b.start)) {
			const upper = growthBounds(write).limit;
			limit = Math.max(limit, write.single && !since ? Math.min(upper, limit + 1) : upper);
		}
		return { limit, minimum };
	}

	function checkUnsetLength(buffer: Node, index: Node, i: number | undefined, at: number) {
		if (isSlotLimit(buffer, index, at)) return error('unset index must be less than buffer length', index);
		const ctor = initializer(buffer);
		if (ctor?.kind !== 'call' || ctor.children[0].kind !== 'typeident') return;
		const target = resolveType(ctor.children[0]);
		if (target?.kind !== 'type' || target.family !== 'buffer') return;
		const size = ctor.children[1];
		if (size && samePath(size, index)) return error('unset index must be less than buffer length', index);
		if (target.components?.length) {
			const limit = arrayBounds(buffer, at).limit;
			if (!limit) return error('cannot unset an empty buffer; initialize an element with set first', index);
			if (i !== undefined && i >= limit) return error(`unset index must be less than buffer length (at most ${limit})`, index);
		} else if (isSlotLimit(buffer, initializer(index) ?? index, at))
			return error('unset index must be less than buffer length', index);
		const capacity = indexBounds(size)?.limit;
		if (capacity === 0 || capacity !== undefined && i !== undefined && i >= capacity)
			error(`unset index must be less than buffer capacity ${capacity}`, index);
	}

	function recordConditional(arg: Node | undefined, target: Type) {
		if (target.kind !== 'type' || target.family !== 'data') return;
		let seen: Set<Node> | undefined;
		while (arg?.kind === 'ident' || arg?.kind === '.') {
			const ident = arg.kind === '.' ? moduleMember(arg.children[0], arg.children[1]) : arg;
			const def = ident?.symbol.definition;
			if (def?.kind !== 'def' || !inferredBindings.has(def) || seen?.has(def)) return;
			(seen ??= new Set()).add(def);
			arg = collapsedValue(def.value);
		}
		return arg?.kind === '?' ? arg : undefined;
	}

	function argumentFits(arg: Node | undefined, actual: Type, target: Type, resolve: typeof resolver) {
		if (literalFits(arg, target)) return true;
		const conditional = recordConditional(arg, target);
		return conditional ? conditionalFits(conditional, actual, target, resolve)
			: canAssign(target, actual) && resourceArmsFit(arg, target);
	}

	function conditionalFits(arg: NodeMap['?'], actual: Type, target: Type, resolve: typeof resolver) {
		function recordType(type: Type): Type {
			if (!hasUnresolvedType(type)) return type;
			if (resolve === resolver) return BT.Unknown;
			return semantic.specializeRecordFields(type, resolveField) ?? type;
		}

		function resolveField(node: Node): Type {
			return recordType(resolve(node));
		}

		const checked = new Set<Node>();
		function checkBranches(node: Node): boolean {
			const conditional = recordConditional(node, target);
			if (!conditional || checked.has(conditional)) return true;
			checked.add(conditional);
			return branchesFit(conditional, target, resolveField, checkBranches);
		}

		const value = recordType(actual);
		return (value === BT.Unknown || canAssign(target, value)) && checkBranches(arg);
	}

	function strictOverloadArguments(fn: SymbolMap['function']) {
		return fn === stringSlice || (fn.flags & Flags.Intrinsic && fn.name === 'get');
	}

	function isOverloadedField(node: Node, arg: Node | undefined, chosen: SymbolMap['function']) {
		return node.kind === 'call' && arg?.kind === '.' && arg.children[0] === node.children[1] &&
			!!semantic.resolveFunctionType(node.children[0])?.overloads && !strictOverloadArguments(chosen);
	}

	function checkSlotAccess(chosen: SymbolMap['function'], first: Type | undefined, argNodes: readonly (Node | undefined)[], node: Node) {
		const invalidLength = sparseLength(chosen, first);
		if (invalidLength) return error(invalidLength, node);
		if (sparseType(first) && chosen.flags & Flags.Intrinsic)
			checkSparse(first.elem, chosen.name, argNodes[0], argNodes[1], node);
		else if (isUnset(chosen))
			checkUnset(first, argNodes[0], argNodes[1], node);
	}

	function checkStorageArguments(chosen: SymbolMap['function'], argTypes: Type[], argNodes: readonly (Node | undefined)[], node: Node) {
		if (chosen.flags & Flags.Intrinsic) {
			const [buffer, start, end] = argNodes;
			if (buffer && start && end && chosen.name === 'window')
				pendingBounds.push(() => checkWindow(buffer, start, end, node));
			if (buffer && start && chosen.name === 'get' && !isStringRead(chosen))
				pendingBounds.push(() => checkWindowRead(buffer, start, node.end));
		}
		if (chosen === stringSlice) checkStringSlice(argNodes[0], argNodes[1], argNodes[2]);
		if (isStringRead(chosen)) checkStringIndex(argNodes[0], argNodes[1]);
		checkSlotAccess(chosen, argTypes[0], argNodes, node);
	}

	function checkCallArgs(
		chosen: SymbolMap['function'],
		argTypes: Type[],
		node: Node,
		argNodes: readonly (Node | undefined)[],
		resolve = resolver,
		slots?: readonly number[],
	) {
		const params = chosen.parameters;
		if (!params?.length) {
			if (chosen.constructorBindings) checkTypeArgConstraints(chosen, chosen.constructorBindings, node);
			return;
		}
		argTypes.forEach((_, i) => recordGrowth(chosen, argNodes[i], i, argNodes[1], node));
		if (chosen.flags & Flags.Intrinsic && chosen.name === 'simd.store')
			checkVectorRange(argNodes[0], argNodes[1], argTypes[2], node.end, resolve);
		checkStorageArguments(chosen, argTypes, argNodes, node);
		const bindings = callTypeBindings(chosen, argTypes);
		checkTypeArgConstraints(chosen, bindings, node);

		for (let i = 0; i < argTypes.length; i++) {
			if (slots && !slots.includes(i)) continue;
			const typeA = argTypes[i];
			const parameterType = params[i]?.type;
			if (!typeA || !parameterType) continue;
			const typeB = reduceType(parameterType, bindings);
			const arg = argNodes[i];
			if (argumentFits(arg, typeA, typeB, resolve)) continue;
			if (integerArmFits(typeB, typeA) && isOverloadedField(node, arg, chosen)) continue;
			error(
				`Argument of type "${typeToStr(
					typeA,
				)}" is not assignable to parameter of type "${typeToStr(
					typeB,
				)}".`,
				resolve !== resolver ? arg ?? node : node,
			);
		}
	}

	function contextualFunctionType(
		type: SymbolMap['function'],
		bindings: Map<string, Type>,
	): SymbolMap['function'] {
		const emissionType = type.emissionType
			? reduceType(type.emissionType, bindings)
			: undefined;
		return {
			...type,
			parameters: type.parameters?.map(parameter => ({
				...parameter,
				type: parameter.type
					? reduceType(parameter.type, bindings)
					: undefined,
			})),
			returnType: type.returnType
				? reduceType(type.returnType, bindings)
				: undefined,
			emissionType:
				emissionType?.kind === 'type' ? emissionType : undefined,
			returnTypes: type.returnTypes?.map(returnType =>
				reduceType(returnType, bindings),
			),
			returnVariants: type.returnVariants?.map(variant =>
				variant.map(returnType => reduceType(returnType, bindings)),
			),
		};
	}

	function contextualizeCallBlocks(
		fn: SymbolMap['function'],
		args: readonly (Node | undefined)[],
	): void {
		if (fn.overloads) return;
		const provisional = args.map(arg =>
			!arg || arg.kind === 'fn' ? BT.Unknown : resolver(arg),
		);
		const bindings = callTypeBindings(fn, provisional);
		args.forEach((arg, index) => {
			if (!arg || arg.kind !== 'fn' || arg.parameters?.length) return;
			const expected = fn.parameters?.[index]?.type;
			if (expected?.kind !== 'function') return;
			const context = contextualFunctionType(expected, bindings);
			if (context.parameters?.length !== 1) return;
			const expectedParameter = context.parameters[0];
			if (!expectedParameter?.type) return;
			const symbol: SymbolMap['variable'] = {
				kind: 'variable',
				name: '',
				flags: 0,
				type: expectedParameter.type,
				ownership: expectedParameter.ownership,
			};
			const parameter: NodeMap['parameter'] = {
				...arg,
				kind: 'parameter',
				children: [undefined, undefined, undefined],
				symbol,
			};
			arg.parameters = [parameter];
			arg.children.unshift(parameter);
			arg.symbol.parameters = [symbol];
			arg.symbol.returnOwnership = context.returnOwnership;
			for (const statement of arg.statements ?? [])
				annotateDollar(statement, expectedParameter.type);
			if (
				!arg.returnType &&
				!arg.returnTypes &&
				!arg.returnRestType &&
				!arg.returnVariants
			) {
				arg.symbol.returnType = undefined;
				arg.symbol.returnTypes = undefined;
				arg.symbol.returnOwnerships = undefined;
				arg.symbol.emissionType = undefined;
			}
			resolver(arg);
		});
	}

	/** Default ctor: `T(x)` where `x` is T's own structural value; field-less
	 * errors take Void (`T()`), field-less plain types have no value at all. */
	function checkDataCtorArg(
		target: ResolvedType & { family: 'data' },
		node: NodeMap['call'],
		resolve: typeof resolver,
	) {
		const visible = Object.keys(target.members).filter(
			k => !isOpaqueSlot(k),
		);
		const args = node.children[1];
		if (visible.length === 0) {
			if (args)
				error(
					`"${target.name}" has no fields — its constructor takes no value`,
					node,
				);
			return;
		}
		if (!args) {
			error(
				`"${target.name}(…)" requires its structural value: [ ${visible[0]} = … ]`,
				node,
			);
			return;
		}
		const value = resolve(args);
		const at = target.generic && args.kind === 'data' ? semantic.specializeRecordFields(value, resolve) ?? value : value;
		if (
			at.kind === 'type' &&
			at.family !== 'unknown' &&
			!argumentFits(args, at, target, resolve)
		)
			error(
				`Type "${typeToStr(at)}" is not assignable to "${target.name}"`,
				node,
			);
	}

	function checkTextConversion(node: Node, resolve: typeof resolver) {
		if (node.kind === 'interp') {
			for (const hole of node.children) {
				const input = resolve(hole);
				if (input.kind !== 'type' || input.family !== 'buffer') continue;
				const result = findCtorArm(BT.String.name, input, symbol => symbol.type ?? BT.Unknown)?.symbol.returnType;
				if (result?.kind === 'type' && result.family === 'union')
					error('Use String(bytes) and handle InvalidUtf8 before interpolation', hole);
			}
		}
		if (node.kind !== 'call') return;
		const [callee, args] = node.children;
		if (callee.kind !== 'typeident' || callee.symbol.type !== BT.String || !args) return;
		const first = argumentNodes(args)[0];
		const input = first && resolve(itemValue(first));
		if (input?.kind !== 'type' || input.family !== 'buffer' || isTypeParam(input.elem)) return;
		const arm = resolveConstructor(node, resolve);
		if (!arm) return error('String requires a single Buffer<Uint8> for UTF-8 decoding', args);
		for (const diagnostic of bindCallArguments(arm.parameters ?? [], [args]).errors)
			error(diagnostic.message, diagnostic.position ?? node);
	}

	function checkSlotCapacity(type: Type, args: Node) {
		if (type.kind !== 'type' || type.family !== 'buffer') return;
		const element = type.elem;
		pendingBounds.push(() => {
			const bounds = indexBounds(args);
			const maximum = maximumSlots(element);
			if (bounds && (bounds.limit < 0 || bounds.minimum > maximum))
				error('Slots capacity must be between 0 and ' + maximum, args);
		});
	}

	function checkCtorOperands(node: Node, resolve: typeof resolver, threadStage: boolean, template = false) {
		if (!threadStage) checkTextConversion(node, resolve);
		if (node.kind !== 'call') return;
		const [callee, args] = node.children;
		if (callee.kind !== 'typeident' || callee.symbol === BufferSymbol) return;
		const type = callee.symbol.type;
		if (type.kind !== 'type') return;
		if (type.family === 'data' && !threadStage && !checkedConstructors.has(node)) {
			if (args?.kind === ',' || resolveConstructor(node, resolve)) checkCall(node);
		} else if (type.family === 'buffer') {
			if (!args || args.kind === ',') {
				error(`${type.storage === 'sparse' ? 'Slots' : 'Buffer'}<T>(capacity) takes a single Int32 capacity`, node);
				return;
			}
			const sparse = type.storage === 'sparse';
			requireInt32(resolve(args), sparse ? 'Slots capacity' : 'Buffer capacity', node);
			if (sparse) checkSlotCapacity(resolve(callee), args);
		} else if (type.family === 'vector') checkVectorCtorArg(type, node, resolve, template);
		else if (!threadStage && isNumericType(type)) checkNumericConstructor(type, node, resolve);
	}

	function checkNumericConstructor(type: ResolvedType, node: NodeMap['call'], resolve: typeof resolver) {
		if (resolve === resolver && checkedConstructors.has(node)) return;
		if (!resolveConstructor(node, resolve)) return checkScalarCtorArg(type, node, resolve);
		if (resolve === resolver) checkCall(node);
	}

	function requireInt32(type: Type, label: string, node: Node) {
		if (type.kind === 'type' && type.family === 'unknown') return;
		if (type.kind !== 'type' || type.family !== 'int' || type.size !== 4)
			error(`${label} must be an Int32`, node);
	}

	function validateVectorType(type: Type, node: Node): void {
		if (type.kind === 'function') {
			for (const parameter of type.parameters ?? [])
				if (parameter.type) validateVectorType(parameter.type, node);
			if (type.returnType) validateVectorType(type.returnType, node);
			return;
		}
		if (type.family === 'buffer') {
			validateVectorType(type.elem, node);
			return;
		}
		if (type.family === 'data') {
			for (const member of Object.values(type.members))
				if (member.type) validateVectorType(member.type, node);
			return;
		}
		if (type.family === 'union') {
			for (const member of type.members) validateVectorType(member, node);
			return;
		}
		if (!isVectorType(type)) return;
		if (!sameType(type.elem, BT.Float32) && !sameType(type.elem, BT.Uint8))
			error(
				`Type argument "${typeToStr(type.elem)}" does not satisfy Vector element constraint "Float32 | Uint8"`,
				node,
			);
	}

	function checkVectorRange(buffer: Node | undefined, index: Node | undefined, vector: Type | undefined, at: number, resolve: typeof resolver) {
		if (!buffer || !index || !isVectorType(vector) || !sameType(vector.elem, BT.Uint8)) return;
		if (!vectorBranchesFit(buffer, resolve(buffer), resolve))
			error('Vector<Uint8> requires Buffer<Uint8>', buffer);
		if (!vectorBranchesFit(index, BT.Int32, resolve))
			error('Vector index must be an Int32', index);
		pendingBounds.push(() => checkByteRange(buffer, index, vector.lanes, at));
	}

	function vectorBranchesFit(input: Node, target: Type, resolve: typeof resolver) {
		const seen = new Map<Node, Set<string>>();
		function check(value: Node, path: string): boolean {
			let valid = true;
			const source = initializer(value, (owner, suffix) => {
				if (owner.kind !== '?') return;
				const projection = suffix + path;
				const paths = seen.get(owner) ?? new Set<string>();
				if (paths.has(projection)) return;
				seen.set(owner, paths.add(projection));
				valid &&= branchesFit(owner, projection ? BT.Unknown : target, resolve, arm =>
					(!projection || projectedFieldFits(resolve(arm), projection, target)) && check(arm, projection));
			});
			if (!path || source?.kind !== 'data') return valid;
			const [key, ...rest] = path.slice(1).split('.');
			const items = dataItems(source);
			const item = items.find(field => field.kind === 'propdef' && field.symbol.name === key) ?? items[Number(key)];
			if (item && !check(itemValue(item), rest.length ? '.' + rest.join('.') : '')) return false;
			return valid;
		}
		return check(input, '');
	}

	function projectedFieldFits(type: Type, path: string, target: Type) {
		for (const key of path.slice(1).split('.')) {
			if (type.kind !== 'type' || type.family !== 'data') return false;
			type = type.members[key]?.type ?? BT.Unknown;
		}
		return canAssign(target, type);
	}

	function checkByteRange(buffer: Node, index: Node, lanes: number, at: number) {
		const bounds = indexBounds(index);
		if (bounds && bounds.limit < 0) return error('Vector index must be non-negative', index);
		const ctor = initializer(buffer);
		const { limit } = windowBounds(buffer) ?? bufferBounds(buffer, ctor, at, false);
		if (Math.max(0, bounds?.minimum ?? 0) > limit - lanes ||
			shortVectorTail(buffer, ctor, index, lanes, at))
			error(`Vector<Uint8> requires ${lanes} bytes starting at the index`, index);
	}

	function shortVectorTail(buffer: Node, ctor: Node | undefined, index: Node, lanes: number, at: number) {
		const source = initializer(index) ?? index;
		const size = ctor?.kind === 'call' && ctor.children[0].kind === 'typeident' ? ctor.children[1] : undefined;
		const end = (value: Node) => isSlotLimit(buffer, value, at) || (size && samePath(size, value));
		if (end(index)) return true;
		if (source.kind !== '-' && source.kind !== '+') return false;
		const [left, right] = source.children;
		const offset = end(left) ? right : source.kind === '+' && end(right) ? left : undefined;
		const bounds = indexBounds(offset);
		return bounds && (source.kind === '+' ? bounds.minimum > -lanes : bounds.limit < lanes);
	}

	function checkVectorSplat(elem: Type, actual: Type, argument: Node, resolve: typeof resolver) {
		if (isTypeParam(actual)) return;
		if (sameType(elem, BT.Uint8)) {
			if ((!sameType(actual, BT.Uint8) && !literalFits(argument, BT.Uint8)) || !vectorBranchesFit(argument, BT.Uint8, resolve))
				error('Vector<Uint8> splat requires a Uint8 scalar', argument);
		} else if (!isNumericType(actual))
			error(`Vector<${typeToStr(elem)}> splat requires a numeric scalar`, argument);
	}

	function checkVectorCtorArg(
		target: Extract<ResolvedType, { family: 'vector' }>,
		node: NodeMap['call'],
		resolve: typeof resolver,
		template: boolean,
	): void {
		validateVectorType(target, node.children[0]);
		const args = argumentNodes(node.children[1]);
		if (args.length === 1) {
			const argument = args[0];
			const actual = argument ? resolve(argument) : BT.Unknown;
			if (template && hasUnresolvedType(actual)) return;
			checkVectorSplat(target.elem, actual, argument ?? node, resolve);
			return;
		}
		if (args.length === 2) {
			const [buffer, index] = args;
			if (index) requireInt32(resolve(index), 'Vector load index', index);
			const bufferType = buffer ? resolve(buffer) : BT.Unknown;
			if (isTypeParam(bufferType) || (template && hasUnresolvedType(bufferType))) return;
			if (
				bufferType.kind !== 'type' ||
				bufferType.family !== 'buffer' || bufferType.storage === 'sparse' ||
				(!isTypeParam(bufferType.elem) && !sameType(bufferType.elem, target.elem))
			)
				error(
					`Vector<${typeToStr(target.elem)}> load requires Buffer<${typeToStr(target.elem)}>`,
					buffer ?? node,
				);
			else checkVectorRange(buffer, index, target, node.end, resolve);
			return;
		}
		error(
			`Vector<${typeToStr(target.elem)}>(…) requires one scalar or a buffer and index`,
			node,
		);
	}

	function deferredNumericArm(target: ResolvedType, args: Node | undefined, resolve: typeof resolver) {
		return hasNumericCandidate(target, args) && argumentNodes(args).some(arg => semantic.someType(resolve(itemValue(arg)), isTypeParam));
	}

	function checkScalarCtorArg(target: ResolvedType, node: NodeMap['call'], resolve: typeof resolver) {
		const args = node.children[1];
		if (deferredNumericArm(target, args, resolve)) return;
		if (!args) {
			error(`"${target.name}" requires a numeric argument`, node);
			return;
		}
		if (args.kind === ',') {
			error(`"${target.name}" takes a single numeric value`, node);
			return;
		}
		const at = resolve(args);
		if (at.kind === 'type' && at.family !== 'unknown' && !isNumericType(at))
			error(
				`Cannot convert "${typeToStr(at)}" to "${target.name}"`,
				node,
			);
	}

	function checkRedundantCtor(
		target: ResolvedType,
		node: NodeMap['call'],
		resolve = resolver,
	): void {
		if (target.family === 'buffer') return;
		const args = node.children[1];
		if (!args || args.kind === ',') return;
		const argument = resolve(args);
		if (argument !== target) return;
		error(
			`Redundant type constructor \`${target.name}\`; the argument is already \`${target.name}\`.`,
			node,
		);
	}

	type CheckedCall = {
		deferredOverload: boolean;
		chosen: SymbolMap['function'];
		argTypes: Type[];
	};

	const specializationKey = createSpecializationKey();
	const inlineCalls = new WeakSet<NodeMap['call']>();
	const checkedSpecializations = new Set<string>();
	function isThreadStage(parent: Node, child: Node) {
		return parent.kind === '->' && parent.children[0] !== child;
	}

	function isOrderedInterpolation(node: Node): node is NodeMap['interp'] {
		return node.kind === 'interp' && node.children.length > 1;
	}

	const interpolationResolvers = new Set<typeof resolver>();

	function specialize(fn: SymbolMap['function'], args: Type[]) {
		const template = fn.definition;
		if (template?.kind !== 'fn' || !template.typeParameters?.length || args.some(isTypeParam)) return;
		const functions = new Map<Symbol, SymbolMap['function']>();
		fn.parameters?.forEach((parameter, index) => {
			const arg = args[index];
			if (arg?.kind === 'function') functions.set(parameter, arg);
		});
		const id = specializationKey(template, args, functions, fn.constructorBindings);
		if (checkedSpecializations.has(id)) return;
		checkedSpecializations.add(id);
		const bindings = callTypeBindings(fn, args);
		const concrete = createSemanticContext(true, bindings, stageInputs, resolveConstructor);
		const { resolver: resolve, setNodeType: setConcreteType } = concrete;
		const contexts = elementContexts.get(template) ?? [];
		contexts.push(concrete);
		elementContexts.set(template, contexts);

		function visit(node: Node, stage = false, dollar?: Type, inline = false) {
			markInferredBinding(node);
			if (node.kind === '$')
				return setConcreteType(node, dollar ?? reduceType(resolver(node), bindings));
			if (node.kind === 'fn' && node.typeParameters?.length) return;
			if (node.kind === '>>') {
				const source = node.children[0];
				if (source) visit(source, false, dollar, inline || source.kind === 'fn');
				return checkSpecializedCalls(node, concrete, (stage, input) =>
					visit(stage, false, stage.kind === 'fn' && !stageAcceptType(stage) ? input : undefined, inline || stage.kind === 'fn'));
			}
			const interpolation = isOrderedInterpolation(node) && !interpolationResolvers.has(resolve);
			if (interpolation) interpolationResolvers.add(resolve);
			for (const child of childNodes(node))
				if (child) visit(child, isThreadStage(node, child), child.kind === 'fn' ? undefined : dollar, inline || child.kind === 'fn');
			if (interpolation) interpolationResolvers.delete(resolve);
			if (inline && node.kind === 'call') inlineCalls.add(node);
			checkCtorOperands(node, resolve, stage);
			if (!stage) checkSpecializedCalls(node, concrete);
			recordSpecialization(node, concrete);
			checkOperatorOperands(node, resolve);
			if (node.kind === '?') return requireBoolCond(node.children[0], resolve);
			checkNumericBinary(node, resolve);
		}
		for (const statement of template.statements ?? []) visit(statement);
		if (template.returnType && template.symbol.returnType)
			checkReturnTypeAssignable(template, reduceType(template.symbol.returnType, bindings), concrete);
	}

	function genericFunction(fn: Type | undefined) {
		return fn?.kind === 'function' && fn.definition?.kind === 'fn' && !!fn.definition.typeParameters?.length;
	}

	function genericStage(stage: Node | undefined) {
		if (stage?.kind !== 'call') return false;
		const fn = resolveType(stage.children[0]);
		if (fn?.kind === 'type' && fn.family === 'data') return !!fn.generic;
		return genericFunction(fn) || (fn?.kind === 'function' && fn.overloads?.some(genericFunction));
	}

	function requiresSpecialization(fn: SymbolMap['function']) {
		return genericFunction(fn) || isUnset(fn) || !!fn.parameters?.some(param => isVectorType(param.type));
	}

	function skipSpecializedArguments(fn: SymbolMap['function'], chosen: SymbolMap['function']) {
		const first = chosen.parameters?.[0]?.type;
		if (first?.kind === 'type' && first.family === 'buffer' && first.storage) return false;
		return !fn.overloads && chosen.definition?.kind !== 'fn' && chosen.name !== 'length';
	}

	function skipOrdinaryCall(fn: SymbolMap['function'], intrinsic: boolean, resolve: typeof resolver) {
		return resolve === resolver || (intrinsic && !fn.parameters?.some(parameter => parameter.ownership === 'var'));
	}

	function checkConstructor(node: NodeMap['call'], resolve: typeof resolver, threadArgCount = 0) {
		const [callee, args] = node.children;
		if (callee.kind !== 'typeident') return;
		const type = resolve(callee);
		if (type.kind === 'type' && isNumericType(type)) {
			if (deferredNumericArm(type, args, resolve)) return;
			const arm = resolveConstructor(node, resolve);
			if (!arm && threadArgCount) checkScalarCtorArg(type, node, resolve);
			if (arm && resolve === resolver) checkedConstructors.add(node);
			return arm;
		}
		if (type.kind !== 'type' || type.family !== 'data') return;
		if (resolve === resolver) {
			if (checkedConstructors.has(node)) return resolveConstructor(node, resolve);
			checkedConstructors.add(node);
		}
		if (argumentNodes(args).some(arg => isTypeParam(resolve(itemValue(arg))))) return;
		checkRedundantCtor(type, node, resolve);
		const arm = resolveConstructor(node, resolve);
		if (arm) return arm;
		if (args?.kind === ',') error(`No matching overload for ${type.name}`, node);
		else checkDataCtorArg(type, node, resolve);
	}

	function specializeCall(
		node: NodeMap['call'],
		resolve: typeof resolver,
		resolveThreadArg?: typeof resolver,
		threadArgCount = 0,
	) {
		const [callee, actual] = node.children;
		const resolveArg = resolveThreadArg ?? resolve;
		const fn = callee.kind === 'typeident' ? checkConstructor(node, resolveArg, threadArgCount) : resolveType(callee);
		if (fn?.kind !== 'function') return;
		const chosen = checkedOverload(fn, node, resolveArg);
		if (!chosen) return;
		if (resolveThreadArg && rejectZeroArityArguments(chosen, actual)) return 'rejected' as const;
		const ordinaryCall = !resolveThreadArg && !requiresSpecialization(chosen);
		const intrinsic = ordinaryCall && skipSpecializedArguments(fn, chosen);
		if (ordinaryCall && skipOrdinaryCall(chosen, intrinsic, resolve)) return;
		let argTypes: Type[];
		if (resolve !== resolver) {
			const bound = bindCallArguments(chosen.parameters ?? [], argumentNodes(actual));
			if (bound.errors.length) return;
			argTypes = bound.arguments.map(arg => arg ? resolveArg(arg) : BT.Unknown);
			if (!argTypes.some(isTypeParam)) {
				if (!intrinsic) checkCallArgs(chosen, argTypes, node, bound.arguments, resolveArg);
				checkDeferredMutableArgs(fn, chosen, node, bound.arguments, threadArgCount, resolve);
			}
			if (ordinaryCall) return;
		} else argTypes = callArgumentTypes(chosen, actual, resolveArg);
		specialize(chosen, argTypes);
		return { chosen, argTypes, deferredOverload: !!fn.overloads && argTypes.some(isTypeParam) };
	}

	function checkSpecializedCalls(
		node: Node,
		context: typeof semantic,
		visitStage?: (stage: Node, input: Type) => void,
	) {
		const resolve = context.resolver;
		if (node.kind === 'call') {
			specializeCall(node, resolve);
		} else if (node.kind === '->') {
			if (resolve !== resolver || node.children.some(genericStage)) checkThreadStages(node, resolve);
		} else if (node.kind === '>>') {
			const [source, ...stages] = node.children;
			if (!source) return;
			let inputs = context.streamInputs(source);
			const checkOwnership = specializedPipeOwnership(source, context);
			for (const stage of stages) {
				const input = inputs.length === 1 && inputs[0] ? inputs[0] : unionOf(inputs);
				visitStage?.(stage, input);
				if (context !== semantic) checkOwnership(stage, input);
				const target = pipeStageFn(stage);
				if (resolve !== resolver && (stage.kind === 'ident' || stage.kind === '.' || stage.kind === 'fn'))
					checkPipeInput(stage, stage === stages[0] ? pipeSourceType(source, input) : input, stage === stages[0] ? source : undefined, resolve);
				inputs = specializedStageOutputs(stage, target, inputs, input, context);
				if (context !== semantic) inputs = inputs.map(type => context.reduceType(type));
			}
		}
	}

	function specializedStageOutputs(stage: Node, target: SymbolMap['function'] | undefined,
		inputs: Type[], input: Type, context: typeof semantic) {
		if (target?.overloads || genericFunction(target)) {
			return [...new Set(target?.overloads ? inputs.flatMap(pipeMembers) : inputs)].flatMap(value => {
				const chosen = selectedPipeStage(stage, value);
				if (!chosen) return [stageEmitType(stage, value, context)];
				const args = semantic.pipeArgumentTypes(value, chosen);
				if (!args.some(hasUnresolvedType))
					checkTypeArgConstraints(chosen, callTypeBindings(chosen, args), stage);
				specialize(chosen, args);
				const emission = context.specializedCallEmission(chosen, args);
				return emission ? emissionElements(emission) : [stageEmitType(stage, value, context)];
			});
		} else {
			const emission = context.stageEmissionType(stage, true);
			return emission ? emissionElements(emission) : [stageEmitType(stage, input, context)];
		}
	}

	const checkedRecords = new WeakSet<Node>();
	const checkedConstructors = new WeakSet<Node>();
	const moveSpecializations = new Set<typeof resolver>();

	function checkArgumentOperands(node: Node): void {
		if (node.kind === 'data') {
			if (checkedRecords.has(node)) return;
			checkedRecords.add(node);
		}
		if (node.kind === '->') return checkThread(node);
		if (node.kind === 'call' && (node.children[0].kind !== 'typeident' || resolveConstructor(node, resolver))) {
			checkCall(node);
			return;
		}
		if (node.kind === 'fn' || node.kind === '~' || node.kind === 'negate') return;
		for (const child of childNodes(node))
			if (child) checkArgumentOperands(child);
		checkNumericBinary(node);
	}

	function opaqueConstructor(type: Type) {
		return type === BT.Trace || isNativeHandle(type);
	}

	function checkCall(
		node: NodeMap['call'],
		threadArgCount = 0,
	): CheckedCall | 'rejected' | undefined {
		stageCalls.delete(node);
		const calleeNode = node.children[0];
		const fn = resolveType(calleeNode);
		if (calleeNode.kind === 'typeident') {
			if (fn?.kind === 'type' && fn.family !== 'fn') {
				if (opaqueConstructor(fn)) {
					error('cannot construct an opaque value', node);
					return;
				}
				if (fn.family === 'data' || isNumericType(fn)) {
					const arm = checkConstructor(node, resolver);
					if (arm) return checkFunctionCall(node, arm, threadArgCount);
					if (fn.family === 'data') return;
				}
				checkRedundantCtor(fn, node);
				if (calleeNode.symbol === BufferSymbol || calleeNode.symbol === SlotsSymbol) {
					error(
						`${calleeNode.symbol.name} requires a type argument: ${calleeNode.symbol.name}<T>(capacity)`,
						node,
					);
				} else if (fn.family === 'buffer') return;
				else if (fn.family === 'vector') checkEach(argumentNodes(node.children[1]));
				else if (isNumericType(fn)) {
					const args = node.children[1];
					if (args && args.kind !== ',') checkArgumentOperands(args);
					if (threadArgCount) checkScalarCtorArg(fn, node, resolver);
				}
				return;
			}
			error(`This expression is not callable`, node);
			return;
		}
		if (fn?.kind !== 'function') {
			error(`This expression is not callable`, node);
			return;
		}
		return checkFunctionCall(node, fn, threadArgCount);
	}

	function stringIndexMismatch(fn: SymbolMap['function'], types: Type[], bindingError?: string) {
		if (!types[0] || !canAssign(BT.String, types[0])) return;
		if (bindingError) return bindingError;
		if (fn === stringSlice && types.slice(1).some(type => !canAssign(BT.Int32, type)))
			return 'String slice requires Int32 start and end byte offsets';
		if (types[1] && !canAssign(BT.Int32, types[1]))
			return 'String get requires an Int32 byte index';
	}

	function checkedOverload(fn: SymbolMap['function'], node: NodeMap['call'], resolve = resolver) {
		const args = node.children[1];
		const chosen = selectCallFunction(fn, args, resolve);
		if (chosen && chosen !== fn) return chosen;
		const read = fn.overloads?.find(checksByteOffsets);
		if (chosen && !read) return chosen;
		const raw = argumentNodes(args);
		if (fn.overloads?.some(arm => arm.typeParams?.length || arm.returnOwnership !== fn.returnOwnership) && fn.overloads.some(arm => {
			const bound = bindCallArguments(arm.parameters ?? [], raw);
			return !bound.errors.length && bound.arguments.some(arg => arg && hasUnresolvedType(resolve(arg)));
		})) return;
		const mismatch = read && stringIndexMismatch(read, callArgumentTypes(read, args, resolve),
			bindCallArguments(read.parameters ?? [], raw).errors[0]?.message);
		error(mismatch ?? `No matching overload for ${fn.name ?? '?'}(${raw.map(arg => typeToStr(resolve(itemValue(arg)))).join(', ')})`, node);
	}

	function checkFunctionCall(
		node: NodeMap['call'],
		fn: SymbolMap['function'],
		threadArgCount: number,
	): CheckedCall | 'rejected' | undefined {
		const args = node.children[1];
		const chosen = checkedOverload(fn, node);
		if (!chosen) return;
		if (threadArgCount && rejectZeroArityArguments(chosen, args)) return 'rejected' as const;
		const bound = bindCallArguments(chosen.parameters ?? [], argumentNodes(args));
		for (const diagnostic of bound.errors) error(diagnostic.message, diagnostic.position ?? node);
		if (bound.errors.length) return;
		if (bound.evaluationOrder.length > 1)
			orderedValues.set(node.children[0], bound);
		contextualizeCallBlocks(chosen, bound.arguments);
		for (const arg of bound.arguments.slice(threadArgCount))
			if (arg) checkArgumentOperands(arg);
		const argTypes = callArgumentTypes(chosen, args);
		const deferred = argTypes.some(isTypeParam);
		if (!deferred) checkCallArgs(chosen, argTypes, node, bound.arguments);
		const deferredOverload = deferred && !!fn.overloads;
		if (!deferredOverload)
			checkMutableCallArgs(chosen, node, bound.arguments, threadArgCount, deferred);
		return { chosen, argTypes, deferredOverload };
	}

	const deferredCarriers = new Set<Node>();
	const checkedThreads = new Set<NodeMap['->']>();

	function checkThread(node: NodeMap['->']): void {
		if (checkedThreads.has(node)) return;
		checkedThreads.add(node);
		check(node.children[0]);
		checkThreadStages(node);
	}

	function checkRetainedCarrier(fn: SymbolMap['function'], count: number, stage: Node): void {
		if (fn.parameters?.slice(0, count).some(parameter => parameter.ownership === 'own'))
			error('an `own` thread stage cannot retain a consumed carrier', stage);
	}

	function threadResultOwnership(
		input: OwnershipMode | undefined,
		output: OwnershipMode | undefined,
		mayEmitVoid: boolean,
	) {
		return mayEmitVoid && input !== output ? 'borrow' : output;
	}

	function threadInputs(carrier: Node, specialized?: typeof resolver) {
		const resolve = specialized ?? resolver;
		let deferred = specialized === resolver;
		function resolveCall(call: NodeMap['call']) {
			if (call.children[0].kind === 'typeident') return resolveConstructor(call, resolve);
			const fn = semantic.resolveFunctionType(call.children[0]);
			if (!fn) return;
			const chosen = selectCallFunction(fn, call.children[1], resolve) ?? fn;
			if (fn.overloads && callArgumentTypes(chosen, call.children[1], resolve).some(isTypeParam))
				deferred = true;
			return chosen;
		}
		const inputs = carrier.kind === ',' ? carrier.children : [carrier];
		const modes = inputs.map(arg => expressionOwnership(arg, resolveCall));
		return { modes, deferred };
	}

	function needsSpecializedBorrowCheck(fn: SymbolMap['function'], callee: Node) {
		return !!fn.overloads || deferredCarriers.has(callee);
	}

	function checkedThreadCall(node: NodeMap['->'], stage: NodeMap['call'], carrier: Node, spread: boolean, resolve: typeof resolver | undefined, deferred: boolean) {
		if (!resolve && deferred)
			deferredCarriers.add(stage.children[0]);
		const call = threadCall(stage, carrier, spread);
		const until = unconditional.get(node);
		if (until) propagateEager(node, call, until);
		return call;
	}

	function threadCastType(call: NodeMap['call'], resolve: typeof resolver) {
		const callee = call.children[0];
		if (callee.kind === 'typeident' && isNumericType(callee.symbol.type)) return resolve(call);
	}

	function checkThreadStages(node: NodeMap['->'], resolve?: typeof resolver): void {
		const resolveType = resolve ?? resolver;
		let carrier: Node = node.children[0];
		const input = threadInputs(carrier, resolve);
		let modes = input.modes;
		let deferredOwnership = input.deferred;
		let carrierType: Type | undefined =
			carrier.kind === ',' ? undefined : resolveType(carrier);
		for (let i = 1; i < node.children.length; i++) {
			const stage = node.children[i];
			if (!stage || stage.kind !== 'call') continue;
			const spreadCarrier = i === 1;
			const call = checkedThreadCall(node, stage, carrier, spreadCarrier, resolve, deferredOwnership);
			checkTextConversion(call, resolveType);
			const threadArgCount = spreadCarrier ? input.modes.length : 1;
			const resolved = resolve
				? specializeCall(call, resolve, arg => arg === carrier && carrierType ? carrierType : resolve(arg), threadArgCount)
				: checkCall(call, threadArgCount);
			if (resolved === 'rejected') return;
			if (!resolved) {
				const output = threadCastType(call, resolveType);
				if (output) {
					carrier = call;
					carrierType = output;
					modes = ['own'];
				}
				continue;
			}
			deferredOwnership ||= resolved.deferredOverload;
			if (!deferredOwnership)
				checkThreadMutableArgs(resolved.chosen, carrier, modes);
			const emission = specializedCallEmission(
				resolved.chosen,
				resolved.argTypes,
			);
			if (!emission) {
				const output = resolveType(call);
				if (isTypeParam(output)) {
					carrierType = output;
					modes = [resolved.chosen.returnOwnership];
					carrier = call;
				}
				continue;
			}
			const classification = classifyEmission(emission);
			if (classification.cardinality === 'many') {
				error('`->` stage emits many values; use `>>` for a stream', stage);
				continue;
			}
			if (classification.cardinality === 'zero') {
				if (!carrierType) {
					error('`->` cannot retain a comma-separated argument pack', stage);
					continue;
				}
				checkRetainedCarrier(resolved.chosen, threadArgCount, stage);
				continue;
			}
			const output = emission.elements[0] ?? BT.Unknown;
			carrierType =
				classification.mayEmitVoid && carrierType
					? fallbackResultType(output, carrierType)
					: output;
			modes = [threadResultOwnership(modes[0], resolved.chosen.returnOwnership, classification.mayEmitVoid)];
			carrier = call;
			if (!resolve) setNodeType(carrier, carrierType);
		}
	}

	function referencesSymbol(node: Node, symbol: Symbol): boolean {
		if (node.kind === 'ident') return bindingRoot(node.symbol) === symbol;
		return childNodes(node).some(
			child => !!child && referencesSymbol(child, symbol),
		);
	}

	function bindingRoot(symbol: Symbol): Symbol {
		const definition = symbol.definition;
		return definition?.kind === 'def' && definition.value.kind === 'ident'
			? bindingRoot(definition.value.symbol)
			: symbol;
	}

	function checkDeferredMutableArgs(
		target: SymbolMap['function'],
		fn: SymbolMap['function'],
		node: NodeMap['call'],
		args: readonly (Node | undefined)[],
		threadArgCount: number,
		resolve: typeof resolver,
	) {
		if (node.children[0].kind === 'typeident') {
			moveSpecializations.add(resolve);
			return checkMutableCallArgs(fn, node, args, threadArgCount, false, resolve);
		}
		if ((fn.returnOwnership === 'own' || fn.parameters?.some(param => param.ownership === 'own')) && deferredCallResult(node))
			moveSpecializations.add(resolve);
		const stage = deferredStageCalls.get(node);
		const checkOverlap = stage || (!threadArgCount && !inlineCalls.has(node) && fn.parameters?.some(param => param.ownership === 'var') &&
			args.some(arg => arg && isTypeParam(resolver(arg))));
		if (checkOverlap || needsSpecializedBorrowCheck(target, node.children[0]) || interpolationResolvers.has(resolve))
			return checkMutableCallArgs(fn, node, args, threadArgCount, !checkOverlap, resolve, stage);
		for (let i = threadArgCount; i < args.length; i++) {
			if (fn.parameters?.[i]?.ownership !== 'var') continue;
			const initializer = deferredInitializer(args[i]);
			if (initializer) mutableArgRoot(args[i], node, false, resolve, initializer);
		}
	}

	function fieldRoot(arg: Node | undefined) {
		while (arg?.kind === '.') arg = arg.children[0];
		return arg;
	}

	function deferredInitializer(arg: Node | undefined) {
		arg = fieldRoot(arg);
		if (arg?.kind !== 'ident' || arg.symbol.definition?.kind !== 'def') return;
		return deferredCallResult(collapsedValue(arg.symbol.definition.value));
	}

	function deferredCallResult(value: Node) {
		if (value.kind !== 'call') return;
		const fn = semantic.resolveFunctionType(value.children[0]);
		if (!fn?.overloads?.some(arm => arm.returnOwnership !== fn.returnOwnership)) return;
		const args = value.children[1];
		const chosen = selectCallFunction(fn, args) ?? fn;
		if (callArgumentTypes(chosen, args).some(type => semantic.someType(type, isTypeParam)))
			return { fn, args };
	}

	function mutableArgRoot(
		arg: Node | undefined,
		node: Node,
		threaded: boolean,
		resolve: typeof resolver,
		initializer = threaded ? undefined : deferredInitializer(arg),
	): Symbol | undefined {
		const position = arg;
		arg = fieldRoot(arg);
		if (arg?.kind === '$' && stageInputs.has(arg)) return stageInputs.get(arg);
		if (!arg || arg.kind !== 'ident' || arg.symbol.kind !== 'variable') {
			if (threaded) return;
			error('a `var` parameter requires a mutable binding', position ?? node);
			return;
		}
		const symbol = arg.symbol;
		if (threaded || symbol.ownership === 'var' || symbol.ownership === 'own') return symbol;
		if (symbol.definition?.kind === 'def') {
			if (initializer && resolve === resolver) return symbol;
			const resolveCall = initializer
				? () => selectCallFunction(initializer.fn, initializer.args, resolve) ?? initializer.fn
				: effectiveCallFunction;
			if (ownedHere(symbol.definition, resolveCall)) return symbol;
		}
		error(`cannot mutably borrow shared binding "${arg.symbol.name}"`, arg);
	}

	function mutableArgRoots(arg: Node | undefined, node: Node, threaded: boolean, resolve: typeof resolver, paths: BufferLocation[]): Symbol[] {
		if (threaded && node.kind === 'call' && arg?.kind === 'call') {
			if (resolve === resolver && deferredCarriers.has(node.children[0])) return [];
			const fn = semantic.resolveFunctionType(arg.children[0]);
			if (!fn) return [];
			const target = selectCallFunction(fn, arg.children[1], resolve) ?? fn;
			if (target.returnOwnership !== 'var') return [];
			const origins = semantic.returnedArguments(target, arg.children[1], resolve) ?? [];
			return [...new Set(origins.flatMap(origin => mutableArgRoots(origin, node, true, resolve, paths)))];
		}
		const root = mutableArgRoot(arg, node, threaded, resolve);
		if (root) paths.push({ root, path: fieldPath(arg) });
		return root ? [root] : [];
	}

	function checkThreadMutableArgs(
		fn: SymbolMap['function'],
		carrier: Node,
		modes: (OwnershipMode | undefined)[],
	): void {
		const inputs = carrier.kind === ',' ? carrier.children : [carrier];
		inputs.forEach((arg, i) => {
			if (fn.parameters?.[i]?.ownership !== 'var') return;
			const access = modes[i];
			if (access !== 'own' && access !== 'var')
				error('a `var` thread stage requires a mutable carrier', arg);
		});
	}

	type Evaluation = Pick<ReturnType<typeof bindCallArguments>, 'arguments' | 'evaluationOrder'>;
	const orderedValues = new Map<Node, Evaluation>();
	const specializedValues = new Map<Node, (typeof semantic)[]>();
	const mutableCallRoots = new Map<Node, Map<typeof resolver, BufferLocation[]>>();

	function recordSpecialization(node: Node, context: typeof semantic) {
		if (node.kind === 'interp' && !orderedValues.has(node)) registerOrderedValues(node);
		if (node.kind !== 'call' && node.kind !== 'data' && node.kind !== 'interp' && node.kind !== '==' && node.kind !== '!=') return;
		const key = node.kind === 'call' ? node.children[0] : node;
		if (!orderedValues.has(key)) return;
		const contexts = specializedValues.get(key) ?? [];
		contexts.push(context);
		specializedValues.set(key, contexts);
	}

	function registerOrderedValues(node: Node) {
		if (node.kind === '==' || node.kind === '!=')
			orderedValues.set(node, { arguments: node.children, evaluationOrder: [0, 1] });
		else if (isOrderedInterpolation(node))
			orderedValues.set(node, { arguments: node.children, evaluationOrder: node.children.map((_, i) => i) });
		else if (node.kind === 'data') {
			const fields = dataItems(node);
			if (fields.length > 1)
				orderedValues.set(node, { arguments: fields.map(itemValue), evaluationOrder: fields.map((_, i) => i) });
		}
		if (node.kind !== 'call') return;
		const [callee, args] = node.children;
		const bound = orderedValues.get(callee);
		if (args?.kind === 'data' && bound && !bound.arguments.includes(args))
			orderedValues.delete(args);
	}

	function recordMutableRoots(node: Node, resolve: typeof resolver, roots: BufferLocation[]) {
		if (!roots.length) return;
		const calls = mutableCallRoots.get(node) ?? new Map<typeof resolver, BufferLocation[]>();
		calls.set(resolve, roots);
		mutableCallRoots.set(node, calls);
	}

	const stagePaths = new WeakMap<Symbol, string>();

	type UsedLater = (alias: Symbol) => boolean;

	function walkMutations(
		value: Node,
		context: typeof semantic,
		visit: (access: BufferLocation, node: Node, usedLater?: UsedLater) => void,
		visitStage?: (statements: Node[], usedLater?: UsedLater) => void,
	) {
		function stageAccess(root: Symbol, path: string, node: Node, usedLater?: UsedLater) {
			visit(stageLocation({ root, path }), node, usedLater);
		}
		function mutationSequence(node: Node) {
			if (!visitStage) return;
			switch (node.kind) {
				case '>>':
				case '&&':
				case '||':
				case '+':
				case '-':
				case '*':
				case '/':
				case '%':
				case '|':
				case '&':
				case '^':
				case '<:':
				case ':>':
				case '<':
				case '>':
				case '<=':
				case '>=':
				case '==':
				case '!=':
					return node.children;
				case 'call':
				case 'data':
				case 'interp':
					break;
				default:
					return;
			}
			const bound = orderedValues.get(node.kind === 'call' ? node.children[0] : node);
			return bound?.evaluationOrder.map(i => bound.arguments[i]).filter((arg): arg is Node => !!arg);
		}
		function collectTernary(node: NodeMap['?'], input?: Symbol, usedLater?: UsedLater) {
			const [condition, truthy, falsy] = node.children;
			let uses: ReadonlyMap<BorrowOrigin, number> | undefined;
			collect(condition, input, alias => {
				uses ??= context.borrowLastUses(falsy ? [truthy, falsy] : [truthy]);
				return uses.has(alias) || !!usedLater?.(alias);
			});
			collect(truthy, input, usedLater);
			if (falsy) collect(falsy, input, usedLater);
		}
		function collect(node: Node, input?: Symbol, usedLater?: UsedLater): void {
			const source = borrows.mutableStageInputs.get(node);
			if (source)
				for (const origin of context.borrowOrigins(source))
					if (origin.kind === 'variable') stageAccess(origin, fieldPath(source), node, usedLater);
			const roots = mutableCallRoots.get(node);
			for (const access of roots?.get(context.resolver) ?? roots?.get(resolver) ?? [])
				if (access.root === input) stageAccess(input, access.path, node, usedLater);
				else visit(access, node, usedLater);
			if (node.kind === 'fn') {
				if (stages.has(node) && node.statements) {
					if (visitStage) visitStage(node.statements, usedLater);
					else for (const statement of node.statements) collect(statement, stageInputs.get(node));
				}
				return;
			}
			if (visitStage && node.kind === '?') return collectTernary(node, input, usedLater);
			const sequence = mutationSequence(node);
			if (sequence) {
				if (node.kind === 'call') collect(node.children[0], input, usedLater);
				let uses: ReadonlyMap<BorrowOrigin, number> | undefined;
				for (const [index, item] of sequence.entries()) {
					collect(item, input, alias => {
						uses ??= context.borrowLastUses(sequence);
						return (uses.get(alias) ?? -1) > index || !!usedLater?.(alias);
					});
				}
			} else for (const child of childNodes(node)) if (child) collect(child, input, usedLater);
		}
		collect(value);
	}

	function checkNestedMutations(node: Node, bound: Evaluation, context: typeof semantic) {
		const resolve = context.resolver;
		const later = new Map<Symbol, Node>();
		for (let i = bound.evaluationOrder.length - 1; i >= 0; i--) {
			const index = bound.evaluationOrder[i];
			if (index === undefined) continue;
			const arg = bound.arguments[index];
			if (!arg) continue;
			if (later.size && !isTypeParam(resolve(arg)) && !isCopyArgument(arg, resolve)) {
				const earlier = node.kind === '==' || node.kind === '!='
					? `the left operand of ${node.kind}`
					: node.kind === 'interp' ? `interpolation hole ${index + 1}`
					: node.kind === 'data' ? `record field ${index + 1}` : `argument ${index + 1} of the outer call`;
				for (const [root, access] of later) {
					if (!borrowsFrom(arg, root, resolve, context.borrowOrigins)) continue;
					const message = `mutable borrow of "${root.name ?? ''}" overlaps ${earlier}`;
					if (node.kind === 'interp')
						conflicts.push({ input: resolve(arg), diagnostic: { message, position: access } });
					else error(message, access);
				}
			}
			if (i) walkMutations(arg, context, ({ root }, access) => later.set(root, access));
		}
	}

	type BufferLocation = { root: Symbol; path: string };
	const embeddedLocations = new Map<Symbol, { root: Symbol; paths: Set<string> }>();
	const elementContexts = new WeakMap<Node, (typeof semantic)[]>();

	function fieldPath(arg: Node | undefined): string {
		return arg?.kind === '.' ? fieldPath(arg.children[0]) + '.' + fieldKey(...arg.children) : '';
	}
	const pendingMutableBorrows: (() => void)[] = [];

	function checkMutableCallArgs(
		fn: SymbolMap['function'],
		node: Node,
		args: readonly (Node | undefined)[],
		threadArgCount = 0,
		deferOverlap = false,
		resolve = resolver,
		stage?: NodeMap['fn'],
	): void {
		if (fn.parameters?.some(param => param.ownership === 'var') && args.some(arg => arg && (arg.kind === '?' || isCallSite(arg)))) {
			pendingMutableBorrows.push(() => checkMutableRoots(fn, node, args, threadArgCount, deferOverlap, resolve, stage));
		} else checkMutableRoots(fn, node, args, threadArgCount, deferOverlap, resolve, stage);
	}

	function isStageMutableRoot(arg: Node | undefined, stage: NodeMap['fn']) {
		const root = fieldRoot(arg);
		if (root?.kind === '$') return stageInputs.has(root);
		return root?.kind === 'ident' && !stage.parameters?.some(p => p.symbol === root.symbol);
	}

	function distinctSlotFields(left: Node | undefined, right: Node | undefined, resolve: typeof resolver) {
		if (left?.kind !== '.' || right?.kind !== '.' || !sparseType(resolve(left))) return false;
		const a = bufferPath(left), b = bufferPath(right);
		return a.root === b.root && a.path !== b.path &&
			!a.path.startsWith(b.path + '.') && !b.path.startsWith(a.path + '.');
	}

	function checkMutableRoots(
		fn: SymbolMap['function'],
		node: Node,
		args: readonly (Node | undefined)[],
		threadArgCount: number,
		deferOverlap: boolean,
		resolve: typeof resolver,
		stage?: NodeMap['fn'],
	): void {
		const paths: BufferLocation[] = [];
		const roots: [Symbol, number][] = [];
		for (let i = 0; i < args.length; i++) {
			if (fn.parameters?.[i]?.ownership !== 'var') continue;
			const arg = args[i];
			if (stage && !isStageMutableRoot(arg, stage)) continue;
			for (const root of mutableArgRoots(arg, node, i < threadArgCount, resolve, paths)) {
				if (roots.some(([symbol, index]) => symbol === root && !distinctSlotFields(args[index], arg, resolve)))
					error(
						`mutable borrow of "${root.name ?? ''}" overlaps another argument`,
						arg ?? node,
					);
				else roots.push([root, i]);
			}
		}
		recordMutableRoots(threadArgCount && node.kind === 'call' ? node.children[0] : node, resolve, paths);
		for (const [symbol, mutableIndex] of roots) {
			const specializedCarrier = resolve !== resolver && mutableIndex < threadArgCount && args[mutableIndex]?.kind === 'call';
			if (deferOverlap && !specializedCarrier) continue;
			checkArgumentOverlap(args, symbol, mutableIndex, resolve);
		}
	}

	function isCopyArgument(arg: Node, resolve: typeof resolver): boolean {
		if (arg.kind === '?')
			return arg.children.slice(1).every(branch => !branch || isCopyArgument(branch, resolve));
		return isCopyType(resolve(arg));
	}

	function borrowsFrom(arg: Node, symbol: Symbol, resolve: typeof resolver, origins = borrowOrigins): boolean {
		if (arg.kind === 'data')
			return dataItems(arg).some(item => {
				const value = itemValue(item);
				return !isCopyArgument(value, resolve) && borrowsFrom(value, symbol, resolve, origins);
			});
		return (arg.kind === '$' || arg.kind === 'ident' || arg.kind === '.' || arg.kind === '?' || isCallSite(arg)) &&
			origins(arg).some(origin => origin === symbol || (origin.kind === 'variable' &&
				(stageSources.get(origin) ?? origin) === (stageSources.get(symbol) ?? symbol)));
	}

	function checkArgumentOverlap(args: readonly (Node | undefined)[], symbol: Symbol, mutableIndex: number, resolve: typeof resolver) {
		for (let i = 0; i < args.length; i++) {
			const arg = args[i];
			if (
				i !== mutableIndex &&
				arg &&
				!distinctSlotFields(args[mutableIndex], arg, resolve) &&
				!isCopyArgument(arg, resolve) &&
				(referencesSymbol(arg, symbol) || borrowsFrom(arg, symbol, resolve))
			)
				error(
					`mutable borrow of "${symbol.name ?? ''}" overlaps argument ${i + 1}`,
					arg,
				);
		}
	}

	function checkTypeArgConstraints(
		chosen: SymbolMap['function'],
		subst: Map<string, Type>,
		node: Node,
	) {
		const fnNode =
			chosen.definition?.kind === 'fn' ? chosen.definition : undefined;
		const tparams = fnNode?.typeParameters;
		if (!tparams?.length) return;
		for (const tp of tparams) {
			if (!tp.type) continue;
			const constraint = resolveType(tp.type);
			const bound = tp.symbol.name ? subst.get(tp.symbol.name) : undefined;
			if (constraint && bound && !canAssign(constraint, bound))
				error(
					`Type argument "${typeToStr(
						bound,
					)}" does not satisfy constraint "${typeToStr(
						constraint,
					)}" for type parameter "${tp.symbol.name}"`,
					node,
				);
		}
	}

	function checkDispatch(
		dt: SymbolMap['function'] | undefined,
		node: Node,
	): void {
		if (!dt?.overloads) return;
		const ovs = dt.overloads;
		const rts = ovs.map(o => o.returnType ?? BT.Void);
		const first = rts[0];
		const isVoidMutator = (arm: (typeof ovs)[number], result: Type) =>
			arm.parameters?.[0]?.ownership === 'var' &&
			result.kind === 'type' &&
			result.family === 'void';
		const uniformOrVoidMutator =
			first &&
			ovs.every((arm, i) => {
				const result = rts[i];
				return !!result && (
					isVoidMutator(arm, result) ||
					isTypeParam(first) ||
					isTypeParam(result) ||
					(canAssign(first, result) && canAssign(result, first))
				);
			});
		const widthPreserving = ovs.every(arm => {
			if (isVoidMutator(arm, arm.returnType ?? BT.Void)) return true;
			const input = arm.parameters?.[0]?.type;
			const output = arm.returnType;
			return (
				input &&
				output &&
				canAssign(input, output) &&
				canAssign(output, input)
			);
		});
		if (!uniformOrVoidMutator && !widthPreserving) {
			error('overload arms must return the same type', node);
			return;
		}
		const ins = ovs.map(o => o.parameters?.[0]?.type);
		for (let i = 0; i < ins.length; i++)
			for (let j = 0; j < i; j++) {
				const a = ins[j];
				const b = ins[i];
				if (a && b && canAssign(a, b)) {
					error(
						'ambiguous overload: two arms accept the same input type',
						node,
					);
					return;
				}
			}
	}

	function checkDispatchDef(node: Node): void {
		const dt = resolveType(node);
		checkDispatch(dt?.kind === 'function' ? dt : undefined, node);
	}

	function checkInitializer(position: Node, declared: Type, actual: Type | undefined) {
		const value = position.kind === 'def' ? position.value : position;
		if (
			value.kind === '?' && value.children[2] &&
			declared.kind === 'type' && declared.family === 'data' &&
			!(position.kind === 'def' && root.kind === 'root' && root.children.includes(position))
		) {
			for (const arm of [value.children[1], value.children[2]])
				if (arm.kind !== 'done' && arm.kind !== 'break')
					checkInitializer(arm, declared, valueType(arm));
			return;
		}
		if (actual && !canAssign(declared, actual) && !literalFits(value, declared))
			error(
				`Type "${typeToStr(actual)}" is not assignable to declared type "${typeToStr(declared)}"`,
				position,
			);
	}

	function checkDef(node: NodeMap['def']) {
		const sym = node.symbol;
		resolver(node);
		if (node.value.kind === '|') checkDispatchDef(node.value);
		if (node.type) {
			const declared = resolveType(node.type);
			const vt = valueType(node.value);
			if (
				!(sym.flags & Flags.Variable) &&
				declared &&
				vt &&
				sameType(declared, vt)
			)
				error(
					`Redundant type annotation \`${typeToStr(declared)}\`; the initializer is already \`${typeToStr(vt)}\`.`,
					node.type,
				);
			if (declared) checkInitializer(node, declared, vt);
		}
		const usedExternally = sym.references?.some(
			r => r.start < node.start || r.start >= node.end,
		);
		if (!usedExternally && !(sym.flags & Flags.Export))
			error(
				`"${sym.name}" is declared but never used`,
				node.label,
			);
		check(node.value);
	}

	function checkAssign(node: NodeMap['=']) {
		const left = node.children[0];
		if (left.kind === 'ident')
			error(`Cannot reassign binding "${left.symbol.name ?? ''}"`, left);
		check(node.children[1]);
	}

	function returnTypeError(value: Node, ret: Type, type: Type) {
		error(
			`Type "${typeToStr(type)}" is not assignable to return type "${typeToStr(ret)}"`,
			value,
		);
	}

	function checkLocalRecordReturn(value: Node, ret: Type, type: Type | undefined) {
		if (
			ret.kind !== 'type' || ret.family !== 'data' ||
			type?.kind !== 'type' || type.family !== 'data' ||
			canAssign(ret, type)
		) return;
		const mismatch = incompatibleField(ret, type);
		if (!mismatch) return returnTypeError(value, ret, type);
		const { key, expected, actual } = mismatch;
		if (!actual) return error(`Missing record field: ${key}`, value);
		const name = actual.kind === 'type' && actual.family === 'literal' &&
			typeof actual.value === 'string' ? 'String' : typeToStr(actual);
		error(
			`Return field ${key} of type "${name}" is not assignable to "${typeToStr(expected)}"`,
			value,
		);
	}

	function checkReturnTypeAssignable(
		node: NodeMap['fn'],
		ret: Type,
		concrete?: typeof semantic,
	) {
		const resolve = concrete?.resolver ?? resolveType;
		const record = ret.kind === 'type' && ret.family === 'data' ? ret : undefined;
		const specializeLiteral = record?.generic || record?.name === '__data';
		const localRecordOnly = node.statements?.length !== 1 && !hasHandle(ret);
		if (localRecordOnly && (!node.returnType || ret.kind !== 'type' || ret.family !== 'data')) return;
		function expectedRecord(value: Node) {
			if (record?.generic && value.kind === 'call') return ret;
			return concrete?.specializeRecordFields(node.symbol.returnType) ?? ret;
		}
		function checkValue(value: Node | undefined) {
			if (!value || value.kind === 'done' || value.kind === 'break') return;
			if (localRecordOnly) value = collapsedValue(value);
			if (value.kind === '?' && (localRecordOnly || hasHandle(ret))) {
				checkValue(value.children[1]);
				checkValue(value.children[2]);
				return;
			}
			if (localRecordOnly) {
				if (value.kind !== 'ident' && value.kind !== 'data' && value.kind !== 'call') return;
				const actual = concrete
					? concrete.specializeRecordFields(concrete.resolveType(value))
					: resolve(value);
				return checkLocalRecordReturn(value, expectedRecord(value), actual);
			}
			const type = concrete && value.kind === 'data' && specializeLiteral
				? concrete.specializeRecordFields(concrete.resolveType(value)) : resolve(value);
			if (type && !isTypeParam(type) && !canAssign(ret, type) && !branchesFit(value, ret, resolve))
				returnTypeError(value, ret, type);
		}
		for (const statement of node.statements ?? []) {
			if (statement.kind === 'next') checkValue(statement.children?.[0]);
			else if (node.statements?.length === 1) checkValue(statement);
		}
	}

	function checkRestEmissions(
		node: NodeMap['fn'],
		actual: Type[],
		emission: ResolvedType | undefined,
	): boolean {
		if (emission?.family !== 'emission') return false;
		const rest = emission.rest;
		if (!rest) return false;
		if (actual.length < emission.elements.length) {
			error(
				`function declares at least ${emission.elements.length} emissions but produces ${actual.length}`,
				node,
			);
			return true;
		}
		for (let i = 0; i < actual.length; i++) {
			const expected = emission.elements[i] ?? rest;
			const found = actual[i];
			if (found && !canAssign(expected, found))
				error(
					`emission ${i + 1} has type "${typeToStr(found)}", expected "${typeToStr(expected)}"`,
					node,
				);
		}
		return true;
	}

	function hasDeclaredEmissions(node: NodeMap['fn']): boolean {
		return !!(
			node.returnType ||
			node.returnTypes ||
			node.returnRestType ||
			node.returnVariants
		);
	}

	function checkDeclaredEmissions(node: NodeMap['fn']) {
		if (!hasDeclaredEmissions(node)) return;
		if (node.typeParameters?.length) return;
		if (node.statements?.some(statement => statement.kind === 'break')) return;
		const declared = node.symbol.returnTypes ?? [];
		const actualEmission = inferFnEmission(node);
		if (!actualEmission) return;
		const emission = node.symbol.emissionType;
		if (actualEmission.rest) {
			if (emission && !canAssign(emission, actualEmission))
				error(
					`function output type "${typeToStr(actualEmission)}" is not assignable to declared type "${typeToStr(emission)}"`,
					node,
				);
			return;
		}
		const actual = actualEmission.elements;
		if (checkRestEmissions(node, actual, emission)) return;
		if (node.returnVariants) {
			const matches = node.symbol.returnVariants?.some(
				variant =>
					variant.length === actual.length &&
					variant.every((type, index) => {
						const emitted = actual[index];
						return !!emitted && canAssign(type, emitted);
					}),
			);
			if (!matches)
				error('function output does not match any declared emission signature', node);
			return;
		}
		if (declared.length !== actual.length) {
			error(
				declared.length === 0
					? `function declares no emissions but produces ${actual.length}`
					: `function declares ${declared.length} emissions but produces ${actual.length}`,
				node,
			);
			return;
		}
		if (!node.returnTypes) return;
		for (let i = 0; i < declared.length; i++) {
			const expected = declared[i];
			const found = actual[i];
			if (expected && found && !canAssign(expected, found))
				error(
					`emission ${i + 1} has type "${typeToStr(found)}", expected "${typeToStr(expected)}"`,
					node,
				);
		}
	}

	function checkNoClosureCapture(node: NodeMap['fn']) {
		const bindings = new Set<Symbol>();
		node.parameters?.forEach(p => bindings.add(p.symbol));
		node.statements?.forEach(s => {
			if (s.kind === 'def') bindings.add(s.symbol);
		});
		if (!bindings.size) return;
		node.statements?.forEach(s => {
			const emitted =
				s.kind === 'fn'
					? s
					: s.kind === 'next' && s.children?.[0]?.kind === 'fn'
						? s.children[0]
						: undefined;
			if (emitted && refsAny(emitted, bindings))
				error(
					'function captures an enclosing binding; closures are not allowed',
					emitted,
				);
		});
	}

	function checkUnusedStatements(statements: Node[]) {
		for (const s of statements) {
			if (
				s.kind === 'next' ||
				s.kind === 'done' ||
				s.kind === 'break' ||
				s.kind === 'def' ||
				s.kind === '=' ||
				s.kind === 'import' ||
				s.kind === 'comment'
			)
				continue;
			const t = resolver(s);
			if (isUnusedValue(t)) error(unusedValueMessage(t), s);
		}
	}

	function nestedFunctionReferences(node: Node, symbol: Symbol): boolean {
		if (node.kind === 'fn') return referencesSymbol(node, symbol);
		return childNodes(node).some(
			child => !!child && nestedFunctionReferences(child, symbol),
		);
	}

	function referencesNonCopyBinding(node: Node, ignored: Symbol): boolean {
		if (node.kind === '$') return !isCopyType(resolver(node));
		if (
			node.kind === 'ident' &&
			node.symbol !== ignored &&
			node.symbol.kind === 'variable' &&
			(node.symbol.definition?.kind === 'def' ||
				node.symbol.definition?.kind === 'parameter')
		)
			return !isCopyType(resolver(node));
		return childNodes(node).some(
			child => !!child && referencesNonCopyBinding(child, ignored),
		);
	}

	function checkRedundantIntermediates(statements: Node[]): void {
		for (let i = 0; i < statements.length - 1; i++) {
			const statement = statements[i];
			const next = statements[i + 1];
			if (
				statement?.kind !== 'def' ||
				!next ||
				statement.symbol.flags & Flags.Variable ||
				!isCopyType(resolver(statement))
			)
				continue;
			const references = statement.symbol.references ?? [];
			if (
				references.length === 0 ||
				!references.every(
					reference =>
						reference.source === next.source &&
						reference.start >= next.start &&
						reference.end <= next.end,
				) ||
				nestedFunctionReferences(next, statement.symbol) ||
				referencesNonCopyBinding(next, statement.symbol)
			)
				continue;
			error(
				`Redundant intermediate binding "${statement.symbol.name}"; pipe its initializer into the following statement.`,
				statement,
			);
		}
	}

	function checkUnusedValues(node: NodeMap['fn']) {
		if (!node.statements) return;
		for (const s of node.statements) {
			if (
				s.kind === 'next' ||
				s.kind === 'done' ||
				s.kind === 'break' ||
				s.kind === 'def' ||
				s.kind === '=' ||
				s.kind === 'comment'
			)
				continue;
			const t = resolver(s);
			if (isUnusedValue(t)) error(unusedValueMessage(t), s);
		}
	}

	// Ownership: `next` of a value created here (owned heap value) moves it;
	// use after is an error. `next` of a param/borrow emits a reference and
	// `b = a` borrows — neither moves. Scalars/interned literals are Copy.
	// Embedding an owned local in a labeled data literal moves it into the
	// record — the name stays readable as a borrow of the record until the
	// record itself moves. Records own their members, so a member may be an
	// owned local, a fresh value, or a static literal — never a borrow, and
	// never the same value twice.
	function ownedHere(def: NodeMap['def'], resolveCall = effectiveCallFunction): boolean {
		const v = collapsedValue(def.value);
		if (v.kind === 'ident') return false;
		const mode = expressionOwnership(v, resolveCall);
		return mode !== 'borrow' && mode !== 'var' && requiresOwner(resolver(v));
	}
	type Move = {
		position: Position;
		context: string;
	};

	function moveLocation(position: Position): string {
		const lineStart = position.source.lastIndexOf('\n', position.start - 1);
		return `line ${position.line + 1}, column ${position.start - lineStart}`;
	}

	function flagMovedUse(
		symbol: Symbol,
		position: Position,
		moved: Map<Symbol, Move>,
		borrowed: Map<BorrowOrigin, ReadonlySet<Symbol>>,
	): void {
		const move = moved.get(symbol);
		if (move)
			error(
				`"${symbol.name ?? ''}" used after move ${move.context} at ${moveLocation(move.position)}`,
				position,
			);
		else {
			const owner = [...(borrowed.get(symbol) ?? [])].find(root => moved.has(root));
			const ownerMove = owner && moved.get(owner);
			if (owner && ownerMove)
				error(
					`"${symbol.name ?? ''}" used after its value moved with "${owner.name ?? ''}" ${ownerMove.context} at ${moveLocation(ownerMove.position)}`,
					position,
				);
		}
	}

	function markPipeMove(n: NodeMap['>>'], owned: Set<Symbol>, moved: Map<Symbol, Move>, context: typeof semantic) {
		const [source, stage] = n.children;
		if (!source || !stage) return;
		const type = context.resolver(source);
		const target = selectedPipeStage(stage, type);
		if (!target) return;
		const index = movedPipeBuffer(type, target);
		if (index < 0) return;
		const mark = (symbol: Symbol, position: Position) =>
			moved.set(symbol, consumingMove(stage, target, index, position));
		for (const value of context.pipeOwnerSources(source)) {
			if (value.kind === 'ident') mark(value.symbol, value);
			else walkEmbeds(value, owned, context, mark);
		}
	}

	function walkEmbeds(
		value: Node,
		owned: ReadonlySet<Symbol> | undefined,
		context: typeof semantic,
		onMove: (sym: Symbol, position: Position, paths: Set<string>) => void,
	): void {
		if (value.kind !== 'data' && value.kind !== '?' && value.kind !== '??' && value.kind !== 'call') return;
		const moves = new Map<Symbol, { position: Position; paths: Set<string> }>();

		function recordArgument(node: Node) {
			if (node.kind !== 'call' || node.children[0].kind !== 'typeident' || context.effectiveCallFunction(node)) return;
			const type = context.resolver(node);
			if (type.kind === 'type' && type.family === 'data') return node.children[1];
		}

		function visit(input: Node, seen: Set<Symbol>, field: string): void {
			const node = collapsedValue(input);
			if (node.kind === '?' || node.kind === '??') {
				const alternatives = node.kind === '?' ? node.children.slice(1) : node.children;
				const joined = new Set<Symbol>();
				for (const branch of alternatives) {
					if (!branch) continue;
					const path = new Set(seen);
					visit(branch, path, field);
					for (const symbol of path) joined.add(symbol);
				}
				for (const symbol of joined) seen.add(symbol);
				return;
			}
			const arg = recordArgument(node);
			if (arg) return visit(arg, seen, field);
			if (node.kind === 'data') {
				dataItems(node).forEach((item, index) => {
					const key = item.kind === 'propdef' && item.label ? item.symbol.name : index;
					visit(itemValue(item), seen, field + '.' + key);
				});
				return;
			}
			if (!field) return;
			if (node.kind !== 'ident') return owned && checkEmbeddedBorrow(node, context);
			recordMember(node, seen, field);
		}

		function recordMember(node: NodeMap['ident'], seen: Set<Symbol>, field: string) {
			const type = context.resolver(node);
			if (!requiresOwner(type)) return;
			const symbol = node.symbol;
			const outerOwner = hasHandle(type) && bindingOwnership(symbol, context.effectiveCallFunction) === 'own';
			const name = symbol.name ?? '';
			if (owned && seen.has(symbol))
				error(`"${name}" is embedded twice — a record member owns its value`, node);
			else if (owned && !owned.has(symbol) && !outerOwner)
				error(`cannot embed borrowed "${name}" — record members own their values`, node);
			else {
				const paths = moves.get(symbol)?.paths ?? new Set<string>();
				moves.set(symbol, { position: node, paths: paths.add(field) });
			}
			seen.add(symbol);
		}

		visit(value, new Set(), '');
		for (const [symbol, { position, paths }] of moves) onMove(symbol, position, paths);
	}

	function consumingMove(
		callee: Node,
		fn: SymbolMap['function'],
		index: number,
		position: Position,
	): Move {
		const parameter = fn.parameters?.[index];
		const parameterName = parameter?.name
			? `"${parameter.name}"`
			: `${index + 1}`;
		const name =
			fn.name ?? (callee.kind === 'ident' ? callee.symbol.name : undefined);
		const functionName = name ? ` of "${name}"` : '';
		return {
			position,
			context: `into \`own\` parameter ${parameterName}${functionName}`,
		};
	}

	function checkPendingArguments(args: Node[], moved: Map<Symbol, Move>, context: typeof semantic, borrowed: Map<BorrowOrigin, ReadonlySet<Symbol>>) {
		for (const input of args) {
			const arg = collapsedValue(input);
			if (isCopyType(context.resolver(arg))) continue;
			context.borrowOrigins(arg, context.effectiveCallFunction, value => {
				if (value.kind === 'ident') flagMovedUse(value.symbol, value, moved, borrowed);
				else walkEmbeds(value, undefined, context, (symbol, position) =>
					flagMovedUse(symbol, position, moved, borrowed));
			});
		}
	}

	function markCallMoves(
		node: NodeMap['call'],
		owned: Set<Symbol>,
		moved: Map<Symbol, Move>,
		context: typeof semantic,
		fn: SymbolMap['function'],
		bound: ReturnType<typeof bindCallArguments>,
	): void {
		const seenExclusive = new Set<Symbol>();
		for (const i of bound.evaluationOrder) {
			const input = bound.arguments[i];
			const arg = input && collapsedValue(input);
			const mode = fn.parameters?.[i]?.ownership;
			if (!arg || (arg.kind !== 'ident' && mode !== 'own')) continue;
			if (mode === 'own')
				walkEmbeds(arg, owned, context, (symbol, position) => moved.set(symbol, consumingMove(node.children[0], fn, i, position)));
			const type = context.resolver(arg);
			const heap = requiresOwner(type);
			if (!heap || hasHandle(type)) continue;
			if (arg.kind !== 'ident') {
				const ownership = expressionOwnership(arg, context.effectiveCallFunction);
				if (ownership === 'borrow' || ownership === 'var')
					error('cannot move borrowed result into an `own` parameter', arg);
				continue;
			}
			if (mode === 'own') {
				if (seenExclusive.has(arg.symbol))
					error(
						`"${arg.symbol.name ?? ''}" is passed to conflicting ownership slots`,
						arg,
					);
				seenExclusive.add(arg.symbol);
			}
			if (mode !== 'own') continue;
			if (!owned.has(arg.symbol))
				error(
					`cannot move borrowed "${arg.symbol.name ?? ''}" into an \`own\` parameter`,
					arg,
				);
			else moved.set(arg.symbol, consumingMove(node.children[0], fn, i, arg));
		}
	}

	function checkCallMoves(
		source: NodeMap['call'],
		call: NodeMap['call'],
		owned: Set<Symbol>,
		moved: Map<Symbol, Move>,
		borrowed: Map<BorrowOrigin, ReadonlySet<Symbol>>,
		context: typeof semantic,
	) {
		markConsumingMoves(source.children[0], owned, moved, borrowed, context);
		const fn = context.effectiveCallFunction(call);
		const raw = source.children[1];
		if (!fn) {
			if (raw) markConsumingMoves(raw, owned, moved, borrowed, context);
			return;
		}
		const args = argumentNodes(call.children[1]);
		const bound = bindCallArguments(fn.parameters ?? [], args);
		const carried = source === call ? 0 : args.length - argumentNodes(raw).length;
		const pending: Node[] = [];
		for (const i of bound.evaluationOrder) {
			const arg = bound.arguments[i];
			if (!arg || bound.defaulted.includes(i)) continue;
			if (pending.length >= carried)
				checkArgumentMoves(arg, pending, owned, moved, borrowed, context);
			pending.push(arg);
		}
		markCallMoves(call, owned, moved, context, fn, bound);
	}

	function checkArgumentMoves(
		arg: Node,
		pending: Node[],
		owned: Set<Symbol>,
		moved: Map<Symbol, Move>,
		borrowed: Map<BorrowOrigin, ReadonlySet<Symbol>>,
		context: typeof semantic,
	) {
		const before = moved.size;
		markConsumingMoves(arg, owned, moved, borrowed, context);
		if (pending.length && before !== moved.size)
			checkPendingArguments(pending, new Map([...moved].slice(before)), context, borrowed);
	}

	function markConsumingMoves(
		n: Node,
		owned: Set<Symbol>,
		moved: Map<Symbol, Move>,
		borrowed: Map<BorrowOrigin, ReadonlySet<Symbol>>,
		context: typeof semantic,
	): void {
		if (n.kind === 'fn' || n.kind === 'main' || n.kind === 'test') return;
		if (n.kind === 'ident') return flagMovedUse(n.symbol, n, moved, borrowed);
		if (n.kind === '->') {
			let carrier: Node = n.children[0];
			markConsumingMoves(carrier, owned, moved, borrowed, context);
			for (let i = 1; i < n.children.length; i++) {
				const stage = n.children[i];
				if (!stage || stage.kind !== 'call') continue;
				const call = threadCall(stage, carrier, i === 1);
				checkCallMoves(stage, call, owned, moved, borrowed, context);
				const emission = context.callEmissionType(call);
				if (!emission || classifyEmission(emission).cardinality !== 'zero')
					carrier = call;
			}
			return;
		}
		if (n.kind === '?' && n.children[2]) {
			markConsumingMoves(n.children[0], owned, moved, borrowed, context);
			const yes = new Map(moved);
			markConsumingMoves(n.children[1], owned, yes, borrowed, context);
			markConsumingMoves(n.children[2], owned, moved, borrowed, context);
			for (const [symbol, move] of yes) moved.set(symbol, move);
			return;
		}
		if (n.kind === 'call') return checkCallMoves(n, n, owned, moved, borrowed, context);
		if (n.kind === 'data') {
			const pending: Node[] = [];
			for (const member of dataItems(n)) {
				const value = itemValue(member);
				checkArgumentMoves(value, pending, owned, moved, borrowed, context);
				pending.push(value);
			}
			return;
		}
		for (const k of childNodes(n)) {
			if (k) markConsumingMoves(k, owned, moved, borrowed, context);
		}
		if (n.kind === '>>') markPipeMove(n, owned, moved, context);
	}

	function escapingBorrow(value: Node, owned: ReadonlySet<Symbol>, context: typeof semantic): boolean {
		if (value.kind === '?') return value.children.slice(1).some(branch => !!branch && escapingBorrow(branch, owned, context));
		if (isCopyType(context.resolver(value))) return false;
		const mode = expressionOwnership(value, context.effectiveCallFunction);
		return (mode === 'borrow' || mode === 'var') && context.borrowOrigins(value).some(root =>
			root.kind === 'call' || root.kind === 'interp' || root.kind === 'data' || root.kind !== 'static' && owned.has(root));
	}

	function checkHandleOwnership() {
		type Root = Symbol | Node;
		type Value = { roots: Root[]; type: Type; own?: boolean; fresh?: boolean };
		type State = { ordinary: Set<Symbol>; moved: Set<Root>; live: boolean };
		const key = createSpecializationKey();
		const checked = new Set<string>();
		const fork = (s: State): State => ({ ordinary: new Set(s.ordinary), moved: new Set(s.moved), live: s.live });
		function join(state: State, paths: State[]) {
			const live = paths.filter(path => path.live);
			state.live = !!live.length;
			state.ordinary = new Set(live.flatMap(path => [...path.ordinary]));
			state.moved = new Set(live.flatMap(path => [...path.moved]));
		}

		function armCarrierType(accepted: Type | undefined, source: Type): Type | undefined {
			if (!accepted || isTypeParam(accepted)) return source;
			const members = source.kind === 'type' && source.family === 'union' ? source.members : [source];
			const alternatives = accepted.kind === 'type' && accepted.family === 'union' ? accepted.members : [accepted];
			const matches: Type[] = [];
			for (const member of members) {
				if (member.kind !== 'type' || member.family === 'unknown') return accepted;
				if (covers(accepted, member)) matches.push(member);
				else for (const arm of alternatives) if (covers(member, arm)) matches.push(arm);
			}
			if (matches.length) return unionOf(matches);
		}

		function ownResult(target: SymbolMap['function']) {
			return target.returnOwnership === 'own' || target.emissionType?.family === 'emission' &&
				target.emissionType.ownerships[0] === 'own';
		}

		function body(block: Block, types: Type[] = [], target?: SymbolMap['function']) {
			const fn = block.kind === 'fn' ? block : undefined;
			const locals = new Map<Symbol, Value>();
			let defaults: Map<Symbol, Value> | undefined;
			const bindings = target ? callTypeBindings(target, types) : new Map<string, Type>();
			const concrete = (type: Type) => bindings.size ? reduceType(type, bindings) : type;
			const typeOf = (node: Node): Type =>
				forwardedType(node) ?? (node.kind === 'ident' ? locals.get(node.symbol)?.type : undefined) ?? concrete(resolver(node));
			fn?.parameters?.forEach(({ symbol }, i) => {
				const type = types[i] ?? symbol.type;
				if (type && hasHandle(type))
					locals.set(symbol, { roots: [symbol], type, own: symbol.ownership === 'own' });
			});
			let exits: State[] | undefined;
			let continues: State[] | undefined;
			let input: Value | undefined;
			let inputType: Type | undefined;
			const pathTypes = new Map<Symbol, Type>();
			const borrows = new Map<Node, Root[]>();

			function forwardedType(node: Node) {
				if (node.kind === '$') return inputType;
				if (node.kind === 'ident') return pathTypes.get(node.symbol);
			}

			function carrierType(node: Node) {
				return forwardedType(node) ?? pipeSourceType(node, concrete(resolver(node)));
			}

			type Continuation = (state: State, carrier: Node, value?: Value) => Value | undefined;
			let forward: Continuation | undefined;
			let currentOwner = fn;

			function move(value: Value, node: Node, state: State) {
				if (!value.own) return error('cannot move borrowed NativeHandle value', node);
				for (const root of value.roots) state.moved.add(root);
			}

			function checkHandleBindings(target: SymbolMap['function'], actual: Type[], output: Type) {
				if (usesHandle(output) || actual.some(usesHandle)) checkSpecialization(target, actual);
			}

			function checkSpecialization(target: SymbolMap['function'], actual: Type[]) {
				const definition = target.definition;
				if (definition?.kind !== 'fn' || !definition.statements) return;
				if (!definition.typeParameters?.length && ownershipBlocks.has(definition)) return;
				const id = key(definition, actual, new Map(), target.constructorBindings);
				if (checked.has(id)) return;
				checked.add(id);
				body(definition, actual, target);
			}

			const embeddedOwners = new Map<Symbol, Symbol>();

			function variableOrigins(node: Node) {
				return borrowOrigins(node).filter(root => root.kind === 'variable' || root.kind === 'parameter')
					.map(root => {
						let owner: Symbol = root;
						while (embeddedOwners.has(owner)) owner = embeddedOwners.get(owner) ?? owner;
						return owner;
					});
			}

			function ordinaryUse(arg: Node, state: State, loans?: Set<Root>) {
				if (isCopyType(typeOf(arg))) return;
				if (loans) {
					for (const root of variableOrigins(arg)) loans.add(root);
				} else if (arg.kind === '?') {
					const paths = arg.children.slice(1).map(branch => {
						const path = fork(state);
						if (branch) ordinaryUse(branch, path);
						return path;
					});
					join(state, paths);
				} else if (arg.kind === 'ident' && expressionOwnership(arg) === 'own') {
					if (state.moved.has(arg.symbol) || state.ordinary.has(arg.symbol)) error(`"${arg.symbol.name}" used after move`, arg);
					state.ordinary.add(arg.symbol);
				}
			}

			function invalidateLoans(writes: Set<Root>, state: State) {
				if (writes.size) {
					for (const [loan, origins] of borrows)
						if (!writes.has(loan) && origins.some(root => writes.has(root)))
							state.moved.add(loan);
				}
			}

			function argumentsInOrder(target: SymbolMap['function'], args: Node[], state: State, carrier?: Node, initial?: Value) {
				const params = target.parameters ?? [];
				const bound = bindCallArguments(params, args);
				const values = new Map<Node, Value>();
				const loans = new Set<Root>();
				const writes = new Set<Root>();
				const supplied = new Map<Symbol, Value>();
				const transfers: Node[] = [];
				for (const index of bound.evaluationOrder) {
					const arg = bound.arguments[index];
					const param = params[index];
					if (!arg || !param) continue;
					const previous = defaults;
					if (bound.defaulted.includes(index)) defaults = supplied;
					const value = arg === carrier ? initial : visit(arg, state);
					defaults = previous;
					if (!value) {
						if (param.ownership === 'own') transfers.push(arg);
						else ordinaryUse(arg, state, loans);
						continue;
					}
					if (target.flags & Flags.Intrinsic && target.name === 'length' && isNativeHandle(value.type))
						error('cannot inspect an opaque NativeHandle', arg);
					values.set(arg, value);
					supplied.set(param, { roots: value.roots, type: value.type });
					if (param.ownership === 'own') move(value, arg, state);
					else for (const root of value.roots) {
						if (state.moved.has(root)) continue;
						if (writes.has(root) || param.ownership === 'var' && loans.has(root))
							error('mutable borrow of NativeHandle overlaps another argument', arg);
						if (param.ownership === 'var') writes.add(root);
						loans.add(root);
					}
				}
				for (const arg of transfers) ordinaryUse(arg, state);
				invalidateLoans(writes, state);
				return { values, loans, bound };
			}

			function construct(call: NodeMap['call'], state: State): Value | undefined {
				const [callee, args] = call.children;
				const type = typeOf(call);
				const container = callee.kind === 'typeident' && type.kind === 'type' && hasHandle(type) &&
					(type.family === 'buffer' || type.family === 'data' && !opaqueConstructor(type));
				for (const arg of argumentNodes(args)) {
					const value = visit(arg, state);
					if (!value) continue;
					if (container && type.family === 'data') move(value, arg, state);
					else if (opaque(value)) error('cannot cast or inspect an opaque NativeHandle value', arg);
				}
				if (container) return { roots: [call], type, own: true, fresh: true };
				if (hasHandle(type)) error('cannot construct an opaque NativeHandle value', call);
			}

			function invoke(call: NodeMap['call'], state: State, carrier?: Node, initial?: Value): Value | undefined {
				const [callee, args] = call.children;
				const target = callee.kind === 'typeident' ? resolveConstructor(call, typeOf) : effectiveCallFunction(call);
				const raw = argumentNodes(args);
				if (!target) return construct(call, state);
				if (callee.kind === 'ident' && callee.symbol === outputSymbol &&
					raw.some(arg => isNativeHandle(arg === carrier && initial ? initial.type : typeOf(arg))))
					error('cannot inspect an opaque NativeHandle', call);
				const { values, loans, bound } = argumentsInOrder(target, raw, state, carrier, initial);
				for (const root of loans)
					if (state.moved.has(root) || (root.kind === 'variable' && state.ordinary.has(root)))
						error('conflicting move and borrow of NativeHandle', call);
				const output = typeOf(call);
				const resource = hasHandle(output);
				const actual = bound.arguments.map(arg => arg ? values.get(arg)?.type ?? typeOf(arg) : BT.Unknown);
				if (!values.size && !resource) {
					checkHandleBindings(target, actual, output);
					return;
				}
				const roles = target.parameters?.flatMap((param, i) => param.type && isNativeHandle(param.type) ? [i] : []);
				if (roles?.length && !errors.length)
					checkCallArgs(target, actual, call, bound.arguments, typeOf, roles);
				checkSpecialization(target, actual);
				if (isCopyType(output)) return;
				if (ownResult(target))
					return resource ? { roots: [call], type: output, own: true, fresh: true } : undefined;
				const origins = semantic.returnedArguments(target, args, typeOf) ?? [];
				const roots = origins.flatMap(arg => values.get(arg)?.roots ?? []);
				if (!roots.length) {
					if (resource) error('unknown NativeHandle borrow origin', call);
					return;
				}
				borrows.set(call, roots);
				state.moved.delete(call);
				return { roots: [...roots, call], type: output };
			}

			function spreadResult(stage: Node, target: SymbolMap['function'], carrier: Value): Value | undefined {
				const type = target.returnType;
				if (!type || isCopyType(type)) return;
				if (ownResult(target))
					return hasHandle(type) ? { roots: [stage], type, own: true, fresh: true } : undefined;
				const types = semantic.pipeArgumentTypes(carrier.type, target);
				const indices = semantic.returnedArgumentIndices(target, types.length, index => types[index]);
				if (hasHandle(type) && !indices?.some(i => hasHandle(types[i])))
					error('unknown NativeHandle borrow origin', stage);
				return { roots: carrier.roots, type };
			}

			function bindStage(stage: Node, target: SymbolMap['function'], value: Value, state: State) {
				const types = semantic.pipeArgumentTypes(value.type, target);
				const spread = types.length > 1;
				types.forEach((type, index) => {
					const param = target.parameters?.[index];
					if (!param || isCopyType(type)) return;
					const slot = spread ? { roots: value.roots, type } : value;
					if (param.ownership === 'own') move(slot, stage, state);
					if (stage.kind !== 'fn') return;
					state.moved.delete(param);
					locals.set(param, param.ownership === 'own'
						? { roots: [param], type, own: true }
						: { roots: slot.roots, type });
				});
				if (stage.kind !== 'fn') checkSpecialization(target, types);
			}

			function inlineStage(stage: NodeMap['fn'], value: Value | undefined, state: State, consume: Continuation, type?: Type) {
				const previousType = inputType;
				const previous = input, outer = forward, outerContinues = continues;
				const outputs: Value[] = [];
				continues = [];
				forward = (path, carrier, output) => {
					const result = consume(path, carrier, output);
					if (result) outputs.push(result);
					return result;
				};
				const param = stage.parameters?.[0]?.symbol;
				inputType = type;
				if (param && stage.parameters?.length === 1 && type) {
					pathTypes.set(param, type);
					locals.delete(param);
				}
				if (value) bindStage(stage, stage.symbol, value, state);
				input = param?.ownership === 'own' ? locals.get(param) : value;
				const previousOwner = currentOwner;
				currentOwner = stage;
				for (const statement of stage.statements ?? []) visit(statement, state);
				currentOwner = previousOwner;
				if (continues.length) join(state, [state, ...continues]);
				continues = outerContinues;
				forward = outer;
				input = previous;
				inputType = previousType;
				const first = outputs[0];
				if (!first) return;
				if (outputs.every(output => output.fresh)) return first;
				return { type: first.type, roots: [...new Set(outputs.flatMap(output => output.roots))] };
			}

			function pipeline(node: NodeMap['>>' | '->'], state: State) {
				function stagesFrom(index: number, state: State, carrier: Node, value?: Value): Value | undefined {
					const stage = node.children[index];
					if (!stage || !state.live) return value;
					if (node.kind === '>>' && multiple(carrier))
						return repeat(stage, carrier, index, state, value);
					return advance(stage, carrier, index, state, value);
				}
				function advance(stage: Node, carrier: Node, index: number, state: State, value?: Value, acceptedType?: Type): Value | undefined {
					const arms = dispatchArms(stage);
					if (arms) {
						const source = carrierType(carrier);
						const paths: State[] = [];
						let result: Value | undefined;
						for (const arm of arms) {
							const accepted = stageAcceptType(arm);
							const type = armCarrierType(accepted && concrete(accepted), source);
							if (!type) continue;
							const path = fork(state);
							paths.push(path);
							const narrowed = value && !isCopyType(type) ? { ...value, type } : undefined;
							result = mergeValues(arm, result, advance(arm, carrier, index, path, narrowed, type));
						}
						join(state, paths);
						return result;
					}
					if (stage.kind === 'fn')
						return inlineStage(stage, value, state, stagesFrom.bind(null, index + 1), acceptedType ?? carrierType(carrier));
					const target = pipeStageFn(stage);
					if (value && target && (target.parameters?.length ?? 0) > 1) {
						bindStage(stage, target, value, state);
						return stagesFrom(index + 1, state, stage, spreadResult(stage, target, value));
					}
					if (stage.kind === 'call' || target) {
						const call: NodeMap['call'] = stage.kind === 'call'
							? threadCall(stage, carrier, index === 1)
							: { ...stage, kind: 'call', children: [stage, carrier] };
						const result = invoke(call, state, carrier, value);
						if (node.kind === '->' && callEmissionType(call)?.elements.length === 0)
							return stagesFrom(index + 1, state, carrier, value);
						return stagesFrom(index + 1, state, call, result);
					}
					return stagesFrom(index + 1, state, stage, visit(stage, state));
				}
				function repeat(stage: Node, source: Node, index: number, state: State, value?: Value) {
					const entry = fork(state);
					const outerRoots = new Set<Root>();
					for (const local of locals.values()) for (const root of local.roots) outerRoots.add(root);
					const breaks: State[] = [];
					const outerExits = exits, outerContinues = continues;
					let result: Value | undefined;
					for (;;) {
						const before = state.moved.size;
						exits = breaks;
						continues = [];
						result = advance(stage, source, index, state, value);
						join(state, [entry, state, ...continues]);
						for (const root of state.moved) if (!outerRoots.has(root)) state.moved.delete(root);
						if (state.moved.size === before) break;
					}
					if (source.kind !== 'loop') breaks.push(fork(state));
					join(state, breaks);
					exits = outerExits;
					continues = outerContinues;
					return result;
				}
				const source = node.children[0];
				const outerExits = exits, outerContinues = continues;
				exits = [];
				continues = [];
				const consume = stagesFrom.bind(null, 1);
				const result = source.kind === 'fn'
					? inlineStage(source, undefined, state, consume)
					: node.kind === '>>'
						? emissions(source, state, consume)
						: consume(state, source, source.kind === ',' ? undefined : visit(source, state));
				join(state, [state, ...exits, ...continues]);
				exits = outerExits;
				continues = outerContinues;
				return result;
			}

			function visit(node: Node, state: State): Value | undefined {
				if (!state.live) return;
				switch (node.kind) {
					case 'done':
					case 'break':
						(node.kind === 'break' ? exits : continues)?.push(fork(state));
						state.live = false;
						return;
					case 'fn':
						if (refsAny(node, new Set(locals.keys()))) error('cannot capture a NativeHandle', node);
						return;
					case 'def': {
						const value = visit(node.value, state);
						const type = forwardedType(node.value);
						if (type) pathTypes.set(node.symbol, type);
						else pathTypes.delete(node.symbol);
						locals.delete(node.symbol);
						state.moved.delete(node.symbol);
						state.ordinary.delete(node.symbol);
						embeddedOwners.delete(node.symbol);
						for (const member of embeddedMembers.get(node.symbol) ?? [])
							if (state.ordinary.has(member)) embeddedOwners.set(member, node.symbol);
						if (value) locals.set(node.symbol, value.fresh
							? { roots: [node.symbol], type: value.type, own: true }
							: { roots: value.roots, type: value.type });
						return;
					}
					case 'call':
						return invoke(node, state);
					case '>>':
					case '->':
						return pipeline(node, state);
					default:
						return expression(node, state);
				}
			}

			function opaque(value?: Value) {
				return hasHandle(value?.type);
			}

			function read(roots: Root[] | undefined, state: State, node: Node) {
				if (roots?.some(root => state.moved.has(root))) error('NativeHandle used after move', node);
			}

			function readIdent(node: NodeMap['ident'], state: State) {
				const value = defaults?.get(node.symbol) ?? locals.get(node.symbol);
				read(value?.roots ?? [node.symbol], state, node);
				if (!value && (state.moved.size || state.ordinary.size) && !isCopyType(typeOf(node))) {
					const origins = variableOrigins(node);
					read(origins, state, node);
					if (state.ordinary.has(node.symbol) && !embeddedOwners.has(node.symbol) || origins.some(root => state.ordinary.has(root)))
						error(`"${node.symbol.name}" used after move`, node);
				}
				if (!value && hasHandle(typeOf(node))) error('cannot capture a NativeHandle', node);
				return value;
			}

			function expression(node: Node, state: State): Value | undefined {
				switch (node.kind) {
					case 'ident': return readIdent(node, state);
					case '$':
						read(input?.roots, state, node);
						return input && { roots: input.roots, type: input.type };
					case 'data': {
						const collapsed = collapsedValue(node);
						if (collapsed !== node) return visit(collapsed, state);
						const type = typeOf(node);
						for (const item of dataItems(node)) {
							const field = itemValue(item);
							const value = visit(field, state);
							if (!value) {
								ordinaryUse(field, state);
								if (hasHandle(type)) checkEmbeddedBorrow(field, semantic, typeOf(field));
								continue;
							}
							if (!value.own) error('cannot store a borrowed NativeHandle value', field);
							else move(value, field, state);
						}
						if (hasHandle(type)) return { roots: [node], type, own: true, fresh: true };
						return;
					}
					case '.': {
						const owner = visit(node.children[0], state);
						if (!owner) return;
						if (isNativeHandle(owner.type))
							error('cannot inspect an opaque NativeHandle', node);
						const type = concrete(resolveMemberType(node, typeOf));
						if (!isCopyType(type)) return { roots: owner.roots, type };
						return;
					}
					case '?':
						return branches(node, state);
					case 'next':
						return emit(node, state);
					default:
						for (const child of childNodes(node))
							if (child && opaque(visit(child, state)))
								error('cannot store or inspect an opaque NativeHandle value', child);
				}
			}

			function alternative(node: Node, state: State): Value | undefined {
				if (node.kind === '?') return branches(node, state, alternative);
				const value = visit(node, state);
				if (value || !state.live) return value;
				const type = typeOf(node);
				if (isCopyType(type)) return;
				const own = expressionOwnership(node) === 'own';
				if (node.kind === 'ident' && state.ordinary.has(node.symbol)) error('NativeHandle used after move', node);
				const roots = node.kind === 'ident' ? [node.symbol] : [node];
				return { roots, type, own, fresh: own && node.kind !== 'ident' };
			}

			function branches(node: NodeMap['?'], state: State, evaluate = visit): Value | undefined {
				const [condition, yes, no] = node.children;
				if (opaque(visit(condition, state))) error('cannot inspect an opaque NativeHandle', condition);
				const left = fork(state), right = fork(state);
				const arm = evaluate === visit && hasHandle(typeOf(node)) ? alternative : evaluate;
				const a = arm(yes, left);
				const b = no && arm(no, right);
				join(state, [left, right]);
				return mergeValues(node, a, b);
			}

			function mergeValues(node: Node, a?: Value, b?: Value): Value | undefined {
				if (!a) return b;
				if (!b) return a;
				const type = mergeValueTypes(a.type, b.type);
				if (hasHandle(type) && (!canAssign(type, a.type) || !canAssign(type, b.type)))
					error('resource alternatives are not assignable to the same type', node);
				return {
					roots: [...a.roots, ...b.roots],
					type,
					own: a.own && b.own,
					fresh: a.fresh && b.fresh,
				};
			}

			function emissions(node: Node, state: State, consume: Continuation): Value | undefined {
				if (node.kind === '?')
					return branches(node, state, (arm, path) => emissions(arm, path, consume));
				if (node.kind === ',') {
					let output: Value | undefined;
					for (const item of node.children) {
						if (!state.live) break;
						output = emissions(item, state, consume);
					}
					return output;
				}
				const value = visit(node, state);
				if (state.live && (value || node.kind === 'loop' || typeOf(node) !== BT.Void))
					return consume(state, node, value);
			}

			function emit(node: NodeMap['next'], state: State): undefined {
				const owner = currentOwner;
				const result = node.children?.[0];
				if (!result) return;
				emissions(result, state, (path, item, value) => {
					if (!value) return forward?.(path, item);
					if (!opaque(value))
						return forward?.(path, item, { type: value.type, roots: value.roots });
					if (owner?.returnOwnership !== 'own') {
						error('cannot return a borrowed NativeHandle; explicit own result required', item);
						return;
					}
					move(value, item, path);
					return forward?.(path, item, { type: value.type, roots: [item], own: true, fresh: true });
				});
			}
			const state: State = { ordinary: new Set(), moved: new Set(), live: true };
			for (const statement of block.statements ?? []) {
				if (opaque(visit(statement, state)) && block.kind === 'test')
					error('unused NativeHandle value', statement);
			}
		}
		for (const block of ownershipBlocks)
			if (!stages.has(block)) body(block);
		if (root.kind === 'root')
			for (const node of root.children) {
				if (node.kind === 'def' && node.value.kind !== 'fn' && hasHandle(resolver(node.value)))
					error('cannot store a global NativeHandle', node);
				if (node.kind === 'test') body(node);
			}
	}

	function stageLocation({ root, path }: BufferLocation): BufferLocation {
		return { root: stageSources.get(root) ?? root, path: (stagePaths.get(root) ?? '') + path };
	}

	function bufferLocations(source: Node, context: typeof semantic, suffix: string, active: Set<Node>): BufferLocation[] {
		const base = fieldRoot(source);
		if (!base) return [];
		const path = fieldPath(source) + suffix;
		const locations: BufferLocation[] = [];
		context.borrowOrigins(base, context.effectiveCallFunction, origin => {
			if (origin.kind === 'call')
				locations.push(...returnedBufferFields(origin, path, context, active));
			if (origin.kind !== 'ident' && origin.kind !== '$' && origin.kind !== '.') return;
			if (!canAssign(context.resolver(base), context.resolver(origin))) return;
			if (origin.kind === '.') locations.push(...bufferLocations(origin, context, path, active));
			else {
				const root = origin.kind === '$' ? stageInputs.get(origin) : origin.symbol;
				if (root) locations.push(stageLocation({ root, path }));
			}
		});
		return locations;
	}

	function pathsAt(location: BufferLocation, root: Symbol): string[] {
		if (location.root === root) return [location.path];
		const owner = embeddedLocations.get(location.root);
		if (!owner) return [];
		const prefixes = pathsAt({ root: owner.root, path: '' }, root);
		return prefixes.flatMap(prefix => [...owner.paths].map(path => prefix + path + location.path));
	}

	function overlapsBuffer(access: BufferLocation, loan: BufferLocation): boolean {
		const overlaps = (path: string, field: string) => field === path || field.startsWith(path + '.');
		return pathsAt(loan, access.root).some(field => overlaps(access.path, field)) ||
			pathsAt(access, loan.root).some(path => overlaps(path, loan.path));
	}

	function hasRecordInput(parameters: NodeMap['parameter'][]) {
		return parameters.some(({ symbol: { type } }) => type?.kind === 'type' && type.family === 'data');
	}

	function isBufferResult(result: Type | string) {
		return typeof result !== 'string' && result.kind === 'type' && result.family === 'buffer';
	}

	function returnedBufferFields(call: NodeMap['call'], result: Type | string, context: typeof semantic, active: Set<Node>): BufferLocation[] {
		const target = context.effectiveCallFunction(call);
		const fn = target?.definition;
		if (!target || target.returnOwnership === 'own' || fn?.kind !== 'fn' || active.has(fn)) return [];
		const parameters = fn.parameters ?? [];
		const bufferResult = isBufferResult(result);
		if (!bufferResult && !hasRecordInput(parameters)) return [];
		const args = bindCallArguments(target.parameters ?? [], argumentNodes(call.children[1])).arguments;
		const locations: BufferLocation[] = [];
		active.add(fn);
		for (const statement of fn.statements ?? []) {
			if (statement.kind !== 'next' || !statement.children?.[0]) continue;
			const fields = typeof result === 'string'
				? bufferLocations(statement.children[0], semantic, result, active)
				: borrowedBuffers(statement, result, semantic, active);
			for (const field of fields) {
				const index = parameters.findIndex(parameter => parameter.symbol === field.root);
				const arg = args[index];
				if (arg && (field.path || bufferResult)) locations.push(...bufferLocations(arg, context, field.path, active));
			}
		}
		active.delete(fn);
		return locations;
	}

	function borrowedBuffers(value: Node, result: Type, context: typeof semantic, active = new Set<Node>()) {
		const locations: BufferLocation[] = [];
		context.borrowOrigins(value, context.effectiveCallFunction, source => {
			if (source.kind === 'call') {
				const buffer = windowArguments(source, context)?.[0];
				if (buffer) locations.push(...bufferLocations(buffer, context, '', active));
				else locations.push(...returnedBufferFields(source, result, context, active));
				return;
			}
			if (source.kind !== 'ident' && source.kind !== '.' && source.kind !== '$') return;
			const type = context.resolver(source);
			if (type.kind === 'type' && type.family === 'buffer' && context.someType(type.elem, member => sameType(member, result)))
				locations.push(...bufferLocations(source, context, '', active));
		});
		return locations;
	}

	function checkElementBorrows(statements: Node[], context: typeof semantic) {
		const loans: { location: BufferLocation; alias: Symbol; last: number }[] = [];
		let uses: ReadonlyMap<BorrowOrigin, number> | undefined;
		function checkMutation(value: Node, index: number, active: typeof loans): void {
			if (!active.length) return;
			walkMutations(value, context, (mutation, position, usedLater) => {
				const access = stageLocation(mutation);
				const loan = active.find(l => (l.last > index || l.last === index && usedLater?.(l.alias)) &&
					overlapsBuffer(access, l.location));
				if (loan)
					error(`mutable borrow of "${access.root.name}${access.path}" overlaps live element borrow "${loan.alias.name}"`, position);
			}, (body, usedLater) => {
				let localUses: ReadonlyMap<BorrowOrigin, number> | undefined;
				const captured: typeof loans = [];
				for (const loan of active) {
					if (loan.last < index) continue;
					if (loan.last > index || usedLater?.(loan.alias)) captured.push({ ...loan, last: body.length });
					else {
						localUses ??= context.borrowLastUses(body);
						const last = localUses.get(loan.alias);
						if (last !== undefined) captured.push({ ...loan, last });
					}
				}
				for (const [i, statement] of body.entries()) checkMutation(statement, i, captured);
			});
		}
		function record(s: NodeMap['def'], index: number): void {
			const result = context.resolver(s.value);
			if (isCopyType(result)) return;
			const locations = borrowedBuffers(s.value, result, context);
			if (!locations.length) return;
			uses ??= context.borrowLastUses(statements);
			const last = uses.get(s.symbol) ?? index;
			if (last > index)
				for (const location of locations) loans.push({ location, alias: s.symbol, last });
		}
		for (const [index, statement] of statements.entries()) {
			checkMutation(statement, index, loans);
			if (statement.kind === 'def' && !ownedHere(statement, context.effectiveCallFunction)) record(statement, index);
		}
	}

	function checkBlockLoans() {
		if (mutableCallRoots.size || borrows.mutableStageInputs.size) {
			for (const block of [...ownershipBlocks, ...testBlocks]) {
				if (!block.statements) continue;
				if (block.kind === 'test')
					for (const s of block.statements)
						if (s.kind === 'def') walkEmbeds(s.value, undefined, semantic, (m, _, paths) =>
							embeddedLocations.set(m, { root: s.symbol, paths }));
				for (const context of elementContexts.get(block) ?? [semantic])
					checkElementBorrows(block.statements, context);
			}
		}
	}

	function checkMoves(node: Block, context: typeof semantic): void {
		if (!node.statements) return;
		const owned = new Set<Symbol>(
			(node.kind === 'fn' ? node.parameters : undefined)
				?.filter(p => p.symbol.ownership === 'own')
				.map(p => p.symbol) ?? [],
		);
		const moved = new Map<Symbol, Move>();
		const borrowed = new Map<BorrowOrigin, ReadonlySet<Symbol>>();
		for (const s of node.statements) {
			markConsumingMoves(s, owned, moved, borrowed, context);
			if (s.kind === 'def') {
				walkEmbeds(s.value, owned, context, (m, _, paths) => {
					embeddedLocations.set(m, { root: s.symbol, paths });
					owned.delete(m);
					borrowed.set(m, new Set([s.symbol]));
					const members = embeddedMembers.get(s.symbol) ?? [];
					members.push(m);
					embeddedMembers.set(s.symbol, members);
				});
				const roots = context.borrowOrigins(s.value);
				if (ownedHere(s, context.effectiveCallFunction)) {
					owned.add(s.symbol);
					for (const root of roots)
						if (root.kind !== 'variable' && root.kind !== 'static') borrowed.set(root, new Set([s.symbol]));
				} else if (!isCopyType(context.resolver(s.value))) {
					borrowed.set(s.symbol, new Set(roots.flatMap(root => [...(borrowed.get(root) ?? (root.kind === 'variable' ? [root] : []))])));
				}
			} else if (s.kind === 'next') {
				const v = s.children?.[0];
				if (!v) continue;
				if (v.kind === 'ident' && [...(borrowed.get(v.symbol) ?? [])].some(root => owned.has(root)))
					error(
						`cannot emit "${v.symbol.name ?? ''}" — it borrows a value that dies with this block`,
						v,
					);
				else if (v.kind === 'ident' && owned.has(v.symbol))
					moved.set(v.symbol, {
						position: v,
						context: 'with `next`',
					});
				else if (escapingBorrow(v, owned, context))
					error('cannot emit borrowed result — it borrows a value that dies with this block', v);
				else
					walkEmbeds(v, owned, context, (m, position) => {
						owned.delete(m);
						moved.set(m, {
							position,
							context: 'into an emitted record',
						});
				});
			}
		}
		checkDeclaredOwnedReturn(node, owned, context);
	}

	function checkDeclaredOwnedReturn(
		node: {
			statements?: Node[];
			symbol?: SymbolMap['function'];
		},
		owned: Set<Symbol>,
		context: typeof semantic,
	): void {
		const fn = node.symbol;
		if (fn?.returnOwnerships) {
			const values = (node.statements ?? []).flatMap(statement => {
				if (statement.kind !== 'next' || !statement.children?.[0]) return [];
				const value = statement.children[0];
				return value.kind === ',' ? value.children : [value];
			});
			fn.returnOwnerships.forEach((ownership, index) => {
				const value = values[index];
				if (ownership === 'own' && value)
					checkOwnedReturn(value, owned, fn, context);
			});
			return;
		}
		if (fn?.returnOwnership !== 'own') return;
		const statements = node.statements;
		const tail = statements?.[statements.length - 1];
		if (tail) checkOwnedReturn(tail, owned, fn, context);
	}

	function usesHandle(type: Type | undefined): boolean {
		return !!type && semantic.someType(type, isNativeHandle);
	}

	let handles = false;
	function forwardedParameters(fn: NodeMap['fn'], resolve = effectiveCallFunction) {
		const roots = new Set((fn.statements ?? []).flatMap(statement =>
			statement.kind === 'next' ? borrowOrigins(statement, resolve) : []));
		return (fn.parameters ?? []).flatMap((parameter, index) => roots.has(parameter.symbol) ? [index] : []);
	}

	function inferBorrowReturns(): void {
		const seen = new Set<Node>();
		const collect = (node: Node): void => {
			if (seen.has(node)) return;
			seen.add(node);
			if (node.kind === '>>') {
				for (const [index, stage] of node.children.entries()) {
					if (stage.kind === 'fn') stages.add(stage);
					else if (index)
						for (const arm of dispatchArms(stage) ?? []) if (arm.kind === 'fn') stages.add(arm);
				}
			}
			if (!handles && (node.kind === 'ident' || node.kind === 'typeident' || node.kind === 'parameter')) {
				const type = node.symbol.type;
				handles = usesHandle(type) || (type?.kind === 'function' && hasHandle(type.returnType)) ||
					(node.symbol.kind === 'function' && hasHandle(node.symbol.returnType));
			}
			if (node.kind === 'fn' && node.statements) {
				functionOutputOwnership(node);
				ownershipBlocks.add(node);
			}
			for (const child of childNodes(node)) if (child) collect(child);
		};
		collect(root);
		const functions = [...ownershipBlocks].filter((node): node is NodeMap['fn'] =>
			node.kind === 'fn' && !!node.statements &&
			(node.symbol.returnOwnership === 'borrow' || node.symbol.returnOwnership === 'var'));
		for (const fn of functions)
			fn.symbol.returnBorrowOrigins = [];
		let changed = true;
		while (changed) {
			changed = false;
			for (const fn of functions) {
				const origins = forwardedParameters(fn);
				const previous = fn.symbol.returnBorrowOrigins;
				if (origins.length === previous?.length && origins.every((origin, index) => origin === previous[index])) continue;
				fn.symbol.returnBorrowOrigins = origins;
				changed = true;
			}
		}
		for (const fn of functions) {
			if (fn.symbol.returnOwnership !== 'var') continue;
			const roots = (fn.statements ?? []).flatMap(statement => statement.kind === 'next' ? borrowOrigins(statement) : []);
			if (!roots.length || roots.some(root => !fn.parameters?.some(parameter =>
				parameter.symbol === root && parameter.symbol.ownership === 'var')))
				error('`var` result must originate from a `var` parameter', fn);
		}
	}

	function checkOwnedThreadReturn(
		node: NodeMap['->'],
		owned: Set<Symbol>,
		fn: SymbolMap['function'],
		context: typeof semantic,
	): void {
		let carrier: Node = node.children[0];
		for (let i = 1; i < node.children.length; i++) {
			const stage = node.children[i];
			if (!stage || stage.kind !== 'call') continue;
			const call = threadCall(stage, carrier, i === 1);
			const emission = context.callEmissionType(call);
			if (!emission) continue;
			const classification = classifyEmission(emission);
			if (classification.cardinality === 'zero') continue;
			if (classification.mayEmitVoid)
				checkOwnedReturn(carrier, owned, fn, context);
			carrier = call;
		}
		checkOwnedReturn(carrier, owned, fn, context);
	}

	function ownedUnionStage(stage: Node): boolean {
		if (stage.kind === '|') return stage.children.every(ownedUnionStage);
		if (pipeOutputOwnership(stage) === 'own') return true;
		const output = pipeFunctionNode(stage)?.symbol.returnType;
		return !!output && isCopyType(output);
	}

	function checkOwnedReturn(
		input: Node,
		owned: Set<Symbol>,
		fn: SymbolMap['function'],
		context: typeof semantic,
	): void {
		const node = collapsedValue(input);
		if (node.kind === 'next') {
			const value = node.children?.[0];
			if (value) checkOwnedReturn(value, owned, fn, context);
			return;
		}
		if (node.kind === '?') {
			checkOwnedReturn(node.children[1], owned, fn, context);
			const alternate = node.children[2];
			if (alternate) checkOwnedReturn(alternate, owned, fn, context);
			return;
		}
		if (node.kind === '->') {
			checkOwnedThreadReturn(node, owned, fn, context);
			return;
		}
		const type = context.resolver(node);
		if (!requiresOwner(type) || hasHandle(type)) return;
		if (type.kind === 'type' && type.family === 'union' && node.kind === '>>') {
			const last = node.children.at(-1);
			if (last && ownedUnionStage(last)) return;
		}
		if (node.kind === 'ident' && owned.has(node.symbol)) return;
		if (['string', 'interp', 'data', '/', '%'].includes(node.kind))
			return;
		if (node.kind === 'call') {
			const target = context.effectiveCallFunction(node);
			if (target ? target.returnOwnership === 'own' : node.children[0].kind === 'typeident') return;
		}
		error(
			`function "${fn.name ?? ''}" declares an \`own\` result but emits a borrowed value`,
			node,
		);
	}

	function checkPipeDone(node: Node, result: Type, valueMode: boolean, source: boolean) {
		if (node.kind === 'fn') {
			if (!source && hasStageCompletion(node, valueMode)) return;
			for (const statement of node.statements ?? []) checkDoneReturn(statement, result, valueMode, true);
		} else if (node.kind === '>>') {
			for (const child of node.children) {
				checkPipeDone(child, result, valueMode, source);
				source = false;
			}
		} else if (source && node.kind === '?' && !node.children[2]) {
			checkDoneReturn(node.children[0], result, valueMode);
			checkPipeDone(node.children[1], result, valueMode, true);
		} else if (!source && node.kind === '|') {
			for (const arm of node.children) checkPipeDone(arm, result, valueMode, false);
		} else checkDoneReturn(node, result, valueMode);
	}

	function checkDoneReturn(node: Node, result: Type, valueMode: boolean, fused = false) {
		if (node.kind === 'fn') return;
		if (node.kind === 'done')
			return error(
				`\`done\` returns no value. Return a value of type "${typeToStr(result)}" on every path.`,
				node,
			);
		if (node.kind === '>>') return checkPipeDone(node, result, valueMode, true);
		const sequence = fused && node.kind === '?' && node.children[2] && expressionEmitsSequence(node, multiple);
		for (const child of childNodes(node)) {
			if (!child) continue;
			const forwardsMode = sequence || node.kind === 'next' || node.kind === ',' ||
				(node.kind === '?' && !node.children[2] && child !== node.children[0]);
			checkDoneReturn(child, result, valueMode || !forwardsMode, fused);
		}
	}

	function checkDoneReturns(node: NodeMap['fn']) {
		const { returnType, emissionType } = node.symbol;
		if (returnType && emissionType && classifyEmission(emissionType).cardinality === 'one')
			for (const statement of node.statements ?? []) {
				checkDoneReturn(statement, returnType, statement.kind === 'next');
				if (statement.kind === 'next' && statement.children?.[0] &&
					classifyEmission(resolver(statement.children[0])).cardinality === 'one') break;
			}
	}

	function checkFnDef(node: NodeMap['fn']) {
		resolver(node);
		for (const parameter of node.parameters ?? []) {
			const type = parameter.symbol.type;
			if (type) validateVectorType(type, parameter);
		}
		if (node.symbol.returnType)
			validateVectorType(node.symbol.returnType, node.returnType ?? node);
		checkOnlyStmt(node);
		if (!node.typeParameters?.length && node.symbol.returnType)
			checkReturnTypeAssignable(node, node.symbol.returnType);
		checkNoClosureCapture(node);
		checkUnusedValues(node);
		if (node.statements) {
			checkRedundantIntermediates(node.statements);
			checkEach(node.statements);
		}
		checkDeclaredEmissions(node);
		ownershipBlocks.add(node);
		functionOutputOwnership(node);
	}

	function checkOnlyStmt(c: NodeMap['fn'], i?: number) {
		const stmts = c.statements;
		if (stmts?.length !== 1) return;
		const only = stmts[0];
		if (only?.kind === 'next' && !only.implicit)
			error(
				'`next` is not allowed in a single-statement function. Use `{ X }` to emit X directly.',
				only,
			);
		else if (
			only?.kind === 'done' &&
			i === 0 &&
			!c.parameters
		)
			error(
				'`done` alone in a block is a no-op and not allowed.',
				only,
			);
		else if (
			only?.kind === 'break' &&
			i === 0 &&
			!c.parameters
		)
			error(
				'`break` alone in a source block is not allowed.',
				only,
			);
	}

	/** A multi-statement stage body must end in `next`/`done`/`break`, an
	 * assignment, or a Void expression — a dangling value would corrupt the
	 * pipe's stack (there is no implicit tail emission in stages). */
	function checkStageTail(c: NodeMap['fn']) {
		const stmts = c.statements;
		if (!stmts || stmts.length < 2) return;
		const last = stmts[stmts.length - 1];
		if (
			!last ||
			last.kind === 'next' ||
			last.kind === 'done' ||
			last.kind === 'break' ||
			last.kind === '=' ||
			last.kind === 'def' ||
			last.kind === 'comment'
		)
			return;
		const t = resolver(last);
		if (isUnusedValue(t)) error(unusedValueMessage(t), last);
	}

	function checkStageReturnType(c: NodeMap['fn']) {
		if (!c.returnType || c.statements?.length !== 1) return;
		const statement = c.statements[0];
		const stmt =
			statement?.kind === 'next' ? statement.children?.[0] : statement;
		if (
			!stmt ||
			stmt.kind === 'done' ||
			stmt.kind === 'break'
		)
			return;
		resolver(c);
		const t = resolver(stmt);
		const known = !(t.kind === 'type' && t.family === 'unknown');
		if (c.symbol.returnType && branchesFit(stmt, c.symbol.returnType))
			return;
		if (known && c.symbol.returnType && (!canAssign(c.symbol.returnType, t) || !resourceArmsFit(stmt, c.symbol.returnType)))
			error(
				`Type "${typeToStr(t)}" is not assignable to return type "${typeToStr(c.symbol.returnType)}"`,
				stmt,
			);
	}

	function checkTypedStageBody(c: NodeMap['fn']) {
		if (!c.parameters?.length) return;
		const stmts = c.statements;
		if (!stmts?.length) {
			error('empty body in a typed block is invalid', c);
			return;
		}
		if (!c.returnType && stmts.length === 1 && stmts[0]?.kind === 'done')
			error('done-only body in a typed block is invalid', c);
	}

	function checkPipeStageFn(c: NodeMap['fn'], i: number) {
		const stmts = c.statements;
		const hasStmts = !!stmts?.length;
		if (c.parameters?.length === 0 && !hasStmts)
			error(
				'Empty `() { }` is not allowed; use `{ }` for a no-op function.',
				c,
			);
		checkTypedStageBody(c);
		checkOnlyStmt(c, i);
		if (hasStmts && !c.parameters?.length) {
			const emits = stmts.some(
				s =>
					s.kind === 'next' ||
					s.kind === 'break' ||
					s.kind === 'done',
			);
			if (!emits)
				error(
					'Statement body produces no emission; use `,` for auto-emit or add `next`.',
					c,
				);
		}
		if (
			stmts &&
			stmts.length > 1 &&
			c.parameters?.length &&
			!c.returnType &&
			stmts.every(
				s =>
					s.kind === 'next' &&
					s.children?.[0]?.kind !== ',',
			)
		)
			error(
				'Statement body is reducible to comma form `{ X1, X2 }`',
				c,
			);
		if (stmts)
			for (const s of stmts) {
				checkStageConditions(s);
				checkStageEffects(s);
			}
		checkStageReturnType(c);
		checkStageTail(c);
	}

	function checkStageEffects(node: Node, threadStage = false): void {
		if (node.kind === '=')
			error(`Cannot reassign binding "${text(node.children[0])}"`, node.children[0]);
		for (const child of childNodes(node)) {
			if (child) checkStageEffects(child, isThreadStage(node, child));
		}
		if (node.kind === 'fn' && node.statements)
			for (const statement of node.statements) checkStageEffects(statement);
		if (node.kind === '->') checkThread(node);
		if (node.kind === '>>') {
			const [source, stage] = node.children;
			if (source && stage) {
				const input = pipeSourceType(source, resolver(source));
				const arm = selectedPipeStage(stage, input);
				if (pipeStageFn(stage)?.overloads?.some(checksByteOffsets) || checksWindow(arm) || sparsePipe(input, arm))
					checkPipeInput(stage, input, source);
				else checkPipeEffects(stage, input, source);
			}
		}
		if (node.kind === 'call' && !threadStage) checkStageSlot(node);
	}

	function checksWindow(fn?: SymbolMap['function']) {
		return fn && !!(fn.flags & Flags.Intrinsic) && (fn.name === 'window' || fn.name === 'get');
	}

	function checkStageSlot(node: NodeMap['call']) {
		const fn = effectiveCallFunction(node);
		if (!fn?.parameters) return;
		const checked = isUnset(fn) || checksWindow(fn) || checksByteOffsets(fn) || sparseType(callArgumentTypes(fn, node.children[1])[0]);
		if (!checked && !fn.parameters.some(param => param.ownership === 'var')) return;
		const args = node.children[1];
		const bound = bindCallArguments(fn.parameters, argumentNodes(args));
		if (checked) {
			for (const diagnostic of bound.errors) error(diagnostic.message, diagnostic.position ?? node);
			if (!bound.errors.length) checkCallArgs(fn, callArgumentTypes(fn, args), node, bound.arguments);
		} else if (!bound.errors.length)
			bound.arguments.forEach((arg, i) => recordGrowth(fn, arg, i, bound.arguments[1], node));
	}

	function stageAcceptType(stage: Node): Type | undefined {
		if (stage.kind === 'fn') {
			if ((stage.parameters?.length ?? 0) > 1) return undefined;
			return paramDeclaredType(stage, 0);
		}
		if (stage.kind === '|') {
			const arms: Node[] = [];
			const collect = (n: Node): void => {
				if (n.kind === '|') {
					collect(n.children[0]);
					collect(n.children[1]);
					return;
				}
				arms.push(n);
			};
			collect(stage);
			const accepts = arms.map(stageAcceptType);
			// An arm that accepts "any" (undefined) makes the group unbounded.
			if (accepts.some(a => a === undefined)) return undefined;
			return unionOf(accepts.filter((a): a is Type => a !== undefined));
		}
		if (stage.kind === 'ident' || stage.kind === '.') {
			const fsym = pipeStageFn(stage);
			if (!fsym) return undefined;
			const cands = fsym.overloads ? [fsym, ...fsym.overloads] : [fsym];
			const parts: Type[] = [];
			for (const c of cands) {
				if ((c.parameters?.length ?? 0) !== 1) return undefined;
				const p = c.parameters?.[0]?.type;
				if (!p) return undefined;
				parts.push(p);
			}
			return unionOf(parts);
		}
		return undefined;
	}

	function stageEmitType(stage: Node, input: Type | undefined, context = semantic): Type {
		if (stage.kind === 'fn') {
			if (context !== semantic && input && !stageAcceptType(stage) &&
				!stage.returnType && !stage.returnTypes && !stage.returnVariants) {
				const emission = context.inferFnEmission(stage, true);
				if (emission && !emission.rest && emission.elements.length)
					return unionOf(emission.elements);
			}
			const ft = context.resolveFnType(stage);
			return ft.kind === 'function' && ft.returnType
				? ft.returnType
				: BT.Unknown;
		}
		if (stage.kind === '|') {
			const parts: Type[] = [];
			const walk = (n: Node): void => {
				if (n.kind === '|') {
					walk(n.children[0]);
					walk(n.children[1]);
					return;
				}
				parts.push(stageEmitType(n, input));
			};
			walk(stage);
			return unionOf(parts);
		}
		if (input) {
			const specialized = resolveFunctionStageReturn(stage, input);
			if (specialized) return specialized;
		}
		const fsym = pipeStageFn(stage);
		if (fsym) return fsym.returnType ?? BT.Void;
		return BT.Unknown;
	}

	function stagedLoop(children: Node[]): Node | undefined {
		for (let i = 1; i < children.length; i++)
			if (children[i]?.kind === 'loop') return children[i];
	}

	function checkPipe(node: NodeMap['>>']) {
		const kids = node.children;
		const invalidLoop = stagedLoop(kids);
		if (invalidLoop) {
			error(
				'`loop` is valid only as a pipe source; use tail recursion for loop-carried state',
				invalidLoop,
			);
			return;
		}
		inferPipeStageParams(kids);
		for (let i = 0; i < kids.length; i++) {
			const c = kids[i];
			if (!c) continue;
			if (c.kind === 'fn') checkPipeStageFn(c, i);
			else if (c.kind === '|' && i > 0) {
				const checkArms = (n: Node): void => {
					if (n.kind === '|') {
						checkArms(n.children[0]);
						checkArms(n.children[1]);
					} else if (n.kind === 'fn') checkPipeStageFn(n, i);
					else check(n);
				};
				checkArms(c);
			} else check(c);
		}
		let emit = kids[0] ? pipeSourceType(kids[0], resolver(kids[0])) : undefined;
		for (let i = 1; i < kids.length; i++) {
			const stage = kids[i];
			if (!stage) continue;
			checkPipeInput(stage, emit, i === 1 || checksWindow(pipeStageFn(stage)) ? stageInput(kids, i) : undefined);
			emit = stageEmitType(stage, emit);
		}
		const terminal = kids[kids.length - 1];
		if (emit?.kind === 'function' && terminal)
			error(unusedValueMessage(emit), terminal);
	}

	const litType = (v: string | number | boolean | bigint): Type => ({
		kind: 'type',
		flags: 0,
		family: 'literal',
		name: typeof v === 'string' ? `'${v}'` : String(v),
		size:
			typeof v === 'string'
				? 0
				: typeof v === 'boolean'
					? 1
					: typeof v === 'bigint'
						? 8
						: Number.isInteger(v)
							? 4
							: 8,
		value: v,
	});
	// A literal value (`5`, `'x'`, `true`) carries its literal type here, so a
	// single matching arm exhausts it; a base-typed value (`Int32`, `Bool`)
	// needs arms covering its domain.
	function pipeSourceType(n: Node, resolved: Type): Type {
		if (n.kind === 'number') return litType(n.value);
		if (n.kind === 'string')
			return litType((n.value ?? text(n)).slice(1, -1));
		if (n.kind === 'ident' && n.symbol.kind === 'literal') {
			const v = n.symbol.value;
			if (
				typeof v === 'string' ||
				typeof v === 'number' ||
				typeof v === 'boolean'
			)
				return litType(v);
		}
		return resolved;
	}

	const covers = (accept: Type, m: Type): boolean => {
		if (canAssign(accept, m)) return true;
		if (m.kind === 'type' && m.family === 'bool')
			return (
				canAssign(accept, litType(true)) &&
				canAssign(accept, litType(false))
			);
		return false;
	};

	function bindPipeArguments(fn: SymbolMap['function'], stage: Node, input: ResolvedType, source?: Node) {
		const params = fn.parameters;
		if (!params?.length) {
			const def = fn.definition;
			if (def?.kind === 'fn' && def.parameters?.length === 0) return { message: 'too many arguments' };
			return {};
		}
		if (params.length === 1) return {};
		let args: Node[];
		if (source && (source.kind === 'data' || sparsePipe(input, fn))) args = [source];
		else {
			const keys = input.family === 'data' ? Object.keys(input.members) : undefined;
			const count = keys?.length ?? 1;
			if (count > params.length) return { message: 'too many arguments' };
			args = carriedPipeArguments(stage, input, fn);
			if (count === params.length && args.every(arg => arg === stage)) return {};
		}
		const bound = bindCallArguments(params, args, args[0] === source && input.family === 'data' ? input : undefined);
		return { bound, message: bound.errors[0]?.message };
	}

	function pipeOverloadError(arms: SymbolMap['function'][], stage: Node, input: ResolvedType, source?: Node) {
		const read = arms.find(checksByteOffsets);
		const indexError = read && stringIndexMismatch(read, semantic.pipeArgumentTypes(input, read),
			bindPipeArguments(read, stage, input, source).message);
		if (indexError) return indexError;
		let mismatch: string | undefined;
		for (const candidate of arms) {
			const { message, bound } = bindPipeArguments(candidate, stage, input);
			if (message) return message;
			if (bound) return `No matching overload — expected ${bound.arguments.length} argument(s)`;
			if ((candidate.parameters?.length ?? 0) > 1)
				mismatch = 'No matching overload for this pipeline stage';
		}
		return mismatch;
	}

	function genericRecordParameter(fn: SymbolMap['function']) {
		const param = fn.parameters?.[0]?.type;
		return fn.parameters?.length === 1 && genericFunction(fn) &&
			param?.kind === 'type' && param.family === 'data';
	}

	function checkPipeBinding(fn: SymbolMap['function'], stage: Node, input: ResolvedType, source: Node | undefined, resolve: typeof resolver) {
		const overloads = fn.overloads;
		if (!overloads) return checkPipeArguments(fn, stage, input, source, resolve);
		const match = semantic.selectPipeOverload(overloads, input);
		if (!match) {
			if (hasUnresolvedType(input) && overloads.some(arm => arm.typeParams?.length)) return;
			return pipeOverloadError(overloads, stage, input, source) ??
				(overloads.some(genericRecordParameter) ? 'No matching overload for this pipeline stage' : undefined);
		}
		if (strictOverloadArguments(match) || sparsePipe(input, match))
			return checkPipeArguments(match, stage, input, source, resolve);
		if (usesTupleDefaults(input, match.parameters))
			return checkPipeArguments(match, stage, input, source, resolve, true);
	}

	function checkPipeArguments(fn: SymbolMap['function'], stage: Node, input: ResolvedType, source: Node | undefined, resolve: typeof resolver, defaultsOnly = false) {
		const invalidLength = sparseLength(fn, input);
		if (invalidLength) return invalidLength;
		const { bound, message } = bindPipeArguments(fn, stage, input, source);
		if (message || !fn.parameters || fn.parameters.length <= 1) return message;
		if (bound) {
			for (const index of bound.defaulted) {
				const arg = bound.arguments[index];
				if (arg) checkArgumentOperands(arg);
			}
		}
		const supplied = source?.kind === 'data' ? [] : semantic.pipeArgumentTypes(input, fn);
		const types = bound
			? bound.arguments.map((arg, i) => arg && (bound.defaulted.includes(i) || !supplied[i]) ? resolve(arg) : supplied[i] ?? BT.Unknown)
			: supplied;
		if (types.some(isTypeParam)) return;
		const args = bound?.arguments ?? (source && (checksByteOffsets(fn) || !!(fn.flags & Flags.Intrinsic))
			? semantic.stageArguments(source, input, fn.parameters) : []);
		if (source && types.some(sparseType)) checkMutableCallArgs(fn, stage, args, 0, false, resolve);
		checkCallArgs(fn, types, stage, args, resolve, defaultsOnly ? bound?.defaulted : undefined);
	}

	function pipeMembers(type: Type) {
		return type.kind === 'type' && type.family === 'union' ? type.members : [type];
	}

	function selectedPipeStage(stage: Node, input: Type) {
		const target = pipeStageFn(stage);
		return target?.overloads ? semantic.selectPipeOverload(target.overloads, input) : target;
	}

	function sparsePipe(input: Type, arm: SymbolMap['function'] | undefined) {
		return arm && input.kind === 'type' && input.family === 'data' && semantic.pipeArgumentTypes(input, arm).some(sparseType);
	}

	function checkPipeEffects(stage: Node, emit: Type, source: Node, resolve = resolver) {
		if (emit.kind !== 'type' || (emit.family !== 'buffer' && emit.family !== 'data')) return;
		const arm = selectedPipeStage(stage, emit);
		if (!arm) return;
		const params = arm.parameters;
		const sparse = sparsePipe(emit, arm);
		const tuple = source.kind === 'data' && params && params.length > 1 && params.some(p => p.ownership === 'var');
		if (params && (sparse ? stage.kind === 'fn' : tuple)) {
			const bound = stage.kind !== 'fn' && bindCallArguments(params, [source]);
			const args = bound && !bound.errors.length ? bound.arguments : semantic.stageArguments(source, emit, params);
			checkMutableCallArgs(arm, stage, args, 0, false, resolve);
		}
		if (sparse) return;
		recordGrowth(arm, source, 0);
	}

	function checkPipeInput(stage: Node, emit: Type | undefined, source?: Node, resolve = resolver) {
		if (emit?.kind !== 'type' || emit.family === 'unknown' || emit.family === 'void') return;
		if (source) checkPipeEffects(stage, emit, source, resolve);
		const fn = stage.kind === 'ident' || stage.kind === '.' ? pipeStageFn(stage) : undefined;
		const members = emit.family === 'union' ? emit.members : [emit];
		if (fn) {
			for (const input of members) {
				if (input.kind !== 'type' || input.family === 'void') continue;
				const message = checkPipeBinding(fn, stage, input, source, resolve);
				if (message) {
					error(message, stage);
					return;
				}
			}
		}
		const accept = stageAcceptType(stage);
		if (!accept || isTypeParam(accept)) return;
		const uncovered = members.find(m => {
			if (m.kind === 'type' && m.family === 'void') return false;
			const expected = fn && genericRecordParameter(fn)
				? reduceType(accept, callTypeBindings(fn, [m])) : accept;
			const conditional = recordConditional(source, expected);
			return conditional ? !conditionalFits(conditional, m, expected, resolve) : !covers(expected, m);
		});
		if (uncovered)
			error(
				`pipe stage does not consume "${typeToStr(uncovered)}" of "${typeToStr(emit)}"`,
				stage,
			);
	}

	function pipeFunctionNode(stage: Node): NodeMap['fn'] | undefined {
		if (stage.kind === 'fn') return stage;
		const symbol = stage.kind === 'ident' ? stage.symbol : undefined;
		const definition = symbol?.definition;
		if (definition?.kind === 'fn') return definition;
		if (definition?.kind === 'def' && definition.value.kind === 'fn')
			return definition.value;
		const fnDefinition = pipeStageFn(stage)?.definition;
		if (fnDefinition?.kind === 'fn') return fnDefinition;
		if (fnDefinition?.kind === 'def' && fnDefinition.value.kind === 'fn')
			return fnDefinition.value;
	}

	function threadOwnership(node: NodeMap['->'], resolveCall = effectiveCallFunction): OwnershipMode | undefined {
		let carrier: Node = node.children[0];
		let mode = expressionOwnership(carrier, resolveCall);
		for (let i = 1; i < node.children.length; i++) {
			const stage = node.children[i];
			if (!stage || stage.kind !== 'call') continue;
			const call = threadCall(stage, carrier, i === 1);
			const emission = callEmissionType(call);
			if (!emission) return mode;
			const classification = classifyEmission(emission);
			if (classification.cardinality === 'zero') continue;
			const output = expressionOwnership(call, resolveCall);
			mode = threadResultOwnership(mode, output, classification.mayEmitVoid);
			carrier = call;
		}
		return mode;
	}

	function bindingOwnership(symbol: Symbol, resolveCall = effectiveCallFunction): OwnershipMode | undefined {
		if (symbol.kind !== 'variable') return;
		if (symbol.ownership) return symbol.ownership;
		const definition = symbol.definition;
		return definition?.kind === 'def' && ownedHere(definition, resolveCall) ? 'own' : 'borrow';
	}

	function fallbackOwnership(node: NodeMap['??'], resolveCall = effectiveCallFunction): OwnershipMode | undefined {
		const [left, right] = node.children;
		const result = classifyEmission(resolver(left));
		if (result.cardinality === 'zero') return expressionOwnership(right, resolveCall);
		const mode = expressionOwnership(left, resolveCall);
		return result.mayEmitVoid && mode !== expressionOwnership(right, resolveCall) ? 'borrow' : mode;
	}

	function conditionalOwnership(node: NodeMap['?'], resolveCall: typeof effectiveCallFunction): OwnershipMode | undefined {
		const branches = node.children.slice(1).filter(branch => !branch || !isCopyType(resolver(branch)));
		const [left, right] = branches;
		if (left?.kind === 'ident' && right?.kind === 'ident' && left.symbol === right.symbol)
			return bindingOwnership(left.symbol, resolveCall);
		const modes = branches.map(branch => branch ? expressionOwnership(branch, resolveCall) : undefined);
		return modes.every(mode => mode === modes[0]) ? modes[0] : 'borrow';
	}

	function expressionOwnership(node: Node, resolveCall = effectiveCallFunction): OwnershipMode | undefined {
		if (node.kind === '.' || borrowedInputs.has(node)) return 'borrow';
		if (node.kind === '??') return fallbackOwnership(node, resolveCall);
		if (node.kind === 'data') {
			const value = collapsedValue(node);
			return value === node ? 'own' : expressionOwnership(value, resolveCall);
		}
		if (node.kind === '>>') {
			const last = node.children[node.children.length - 1];
			return last ? pipeOutputOwnership(last) : undefined;
		}
		if (node.kind === '?') return conditionalOwnership(node, resolveCall);
		if (node.kind === 'next')
			return node.children?.[0]
				? expressionOwnership(node.children[0], resolveCall)
				: undefined;
		if (node.kind === 'ident') return bindingOwnership(node.symbol, resolveCall);
		if (node.kind === 'call') {
			const callee = resolveCall(node);
			if (callee?.returnOwnership) return callee.returnOwnership;
			if (node.children[0].kind === 'typeident') return 'own';
		}
		if (node.kind === '->') return threadOwnership(node, resolveCall);
		if (node.kind === 'string' || node.kind === 'interp')
			return 'own';
	}

	function functionOutputOwnership(
		fn: NodeMap['fn'],
	): OwnershipMode | undefined {
		if (outputOwnershipChecked.has(fn.symbol))
			return fn.symbol.returnOwnership;
		outputOwnershipChecked.add(fn.symbol);
		if (fn.symbol.returnOwnership) return fn.symbol.returnOwnership;
		const statements = fn.statements ?? [];
		const emissions = statements.filter(
			(statement): statement is NodeMap['next'] => statement.kind === 'next',
		);
		let mode: OwnershipMode | undefined;
		for (const emission of emissions) {
			const current = expressionOwnership(emission);
			if (!current) continue;
			if (mode && mode !== current) {
				fn.symbol.returnOwnership = 'borrow';
				return 'borrow';
			}
			mode = current;
		}
		if (mode) fn.symbol.returnOwnership = mode;
		return mode;
	}

	function pipeOutputOwnership(node: Node): OwnershipMode | undefined {
		if (selectedStageOwnership.has(node)) return selectedStageOwnership.get(node);
		if (node.kind === '|') {
			const left = pipeOutputOwnership(node.children[0]);
			const right = pipeOutputOwnership(node.children[1]);
			return left === right ? left : 'borrow';
		}
		if (node.kind === 'call') {
			const emission = effectiveCallFunction(node)?.emissionType;
			if (emission?.family === 'emission' && emission.rest && !emission.elements.length)
				return emission.restOwnership;
		}
		if (node.kind === 'ident' && node.symbol.kind === 'function' && node.symbol.flags & Flags.Intrinsic) return node.symbol.returnOwnership;
		const fn = pipeFunctionNode(node);
		if (fn) return functionOutputOwnership(fn);
		return expressionOwnership(node);
	}

	function checkPipeStageOwnership(children: Node[]): void {
		const source = children[0];
		if (!source) return;
		if (source.kind === 'fn')
			for (const statement of source.statements ?? []) checkStageBodyOwnership(statement, source, false);
		if (deferredCallResult(source)) deferredPipeStages.add(source);
		let type: Type | undefined;
		let next = 1;
		for (let i = 1; i < children.length; i++) {
			const stage = children[i];
			const input = children[i - 1];
			if (!stage || !input) continue;
			if (deferredPipeStages.has(input)) {
				if (pipeStageFn(stage)?.overloads) deferredPipeStages.add(stage);
				continue;
			}
			checkStageInput(stage, pipeOutputOwnership(input), i === 1 ? source : undefined, () => {
				type ??= pipeSourceType(source, resolver(source));
				while (next < i) {
					const prior = children[next++];
					if (prior) type = stageEmitType(prior, type);
				}
				return type;
			});
		}
	}

	function specializedPipeOwnership(source: Node, context: typeof semantic) {
		let previous = source;
		const outputs = new WeakMap<Node, OwnershipMode | undefined>();
		return (stage: Node, input: Type) => {
			if (deferredPipeStages.has(stage) || deferredPipeStages.has(previous)) {
				const mode = previous === source && source.kind === 'call'
					? expressionOwnership(source, context.effectiveCallFunction)
					: outputs.has(previous) ? outputs.get(previous) : pipeOutputOwnership(previous);
				checkStageInput(stage, mode, previous === source ? source : undefined, () => input, outputs);
			}
			previous = stage;
		};
	}

	function checkOverloadedStage(stage: Node, arms: SymbolMap['function'][], type: Type,
		mode: OwnershipMode | undefined, source: Node | undefined, outputs: typeof selectedStageOwnership) {
		if (outputs === selectedStageOwnership && hasUnresolvedType(type)) {
			deferredPipeStages.add(stage);
			return;
		}
		for (const member of pipeMembers(type)) {
			const match = semantic.selectPipeOverload(arms, member);
			if (!match) continue;
			checkStageParameter(stage, mode, match, () => member, source);
			if (classifyEmission(match.emissionType ?? match.returnType ?? BT.Void).cardinality === 'zero') continue;
			const mixed = outputs.has(stage) && outputs.get(stage) !== match.returnOwnership;
			outputs.set(stage, mixed ? 'borrow' : match.returnOwnership);
		}
	}

	function checkStageInput(stage: Node, mode: OwnershipMode | undefined, source: Node | undefined, input: () => Type, outputs = selectedStageOwnership): void {
		if (stage.kind === '|') {
			checkStageInput(stage.children[0], mode, source, input, outputs);
			checkStageInput(stage.children[1], mode, source, input, outputs);
			return;
		}
		const fn = pipeStageFn(stage);
		if (fn?.overloads) {
			checkOverloadedStage(stage, fn.overloads, input(), mode, source, outputs);
		} else if (fn) checkStageParameter(stage, mode, fn, input, source);
		if (stage.kind === 'fn') {
			for (const statement of stage.statements ?? []) checkStageBodyOwnership(statement, stage, mode === 'borrow');
			const root = stageInputs.get(stage);
			const base = fieldRoot(source);
			const owner = base?.kind === 'ident' ? base.symbol : base?.kind === '$' ? stageInputs.get(base) : undefined;
			if (root && owner) {
				stageSources.set(root, stageSources.get(owner) ?? owner);
				stagePaths.set(root, (stagePaths.get(owner) ?? '') + fieldPath(source));
			}
		}
	}

	function checkStageParameter(stage: Node, mode: OwnershipMode | undefined, fn: SymbolMap['function'], input: () => Type, source?: Node) {
		const expected = fn.parameters?.[0]?.ownership;
		if (expected === 'var' && (source?.kind !== 'data' || fn.parameters?.length === 1)) {
			if (source) borrows.mutableStageInputs.set(stage, source);
			if (mode !== 'own' && mode !== 'var')
				error('a `var` stage requires mutable access from its input', stage);
		}
		const consumes = expected === 'own' || (fn.parameters?.some(p => p.ownership === 'own') && movedPipeBuffer(input(), fn) >= 0);
		if (consumes && mode === 'var')
			error('cannot move mutable borrow into `own` stage', stage);
		if (consumes && mode === 'borrow')
			error('cannot move shared borrow into `own` stage', stage);
	}

	function checkEmbeddedBorrow(member: Node, context = semantic, type = context.resolver(member)) {
		if (!requiresOwner(type)) return;
		const mode = expressionOwnership(member, context.effectiveCallFunction);
		if (mode === 'borrow' && member.kind === 'call' && type.kind === 'type' && type.family === 'union' &&
			argumentNodes(member.children[1]).every(arg => isCopyType(context.resolver(arg)))) return;
		if (mode === 'borrow' || mode === 'var')
			error('cannot embed borrowed result — record members own their values', member);
	}

	const deferredStageCalls = new Map<NodeMap['call'], NodeMap['fn']>();
	const stageCalls = new Map<NodeMap['call'], NodeMap['fn'] | undefined>();

	function checkStageBodyOwnership(node: Node, stage: NodeMap['fn'], borrowed: boolean, threadStage = false): void {
		if (node.kind === 'fn') return;
		if (node.kind === '$') {
			if (borrowed) borrowedInputs.add(node);
			else {
				let input = stageInputs.get(stage);
				if (!input) {
					input = { kind: 'variable', name: '$', flags: 0, type: resolver(node) };
					stageInputs.set(stage, input);
				}
				stageInputs.set(node, input);
			}
		}
		if (borrowed && node.kind === 'ident' && node.symbol.definition?.kind === 'def' && resolver(node) === BT.Unknown)
			setNodeType(node, resolver(collapsedValue(node.symbol.definition.value)));
		for (const child of childNodes(node)) if (child) checkStageBodyOwnership(child, stage, borrowed, isThreadStage(node, child));
		if (node.kind === 'data') checkedRecords.add(node);
		if (borrowed && node.kind === 'data' && collapsedValue(node) === node) {
			for (const item of dataItems(node)) {
				const member = collapsedValue(itemValue(item));
				checkEmbeddedBorrow(member);
			}
		}
		if (!threadStage && node.kind === 'call') stageCalls.set(node, borrowed ? undefined : stage);
	}

	function checkStageCall(node: NodeMap['call'], stage: NodeMap['fn'] | undefined) {
		const [callee, actual] = node.children;
		const target = semantic.resolveFunctionType(callee);
		if (!target) return;
		const fn = selectCallFunction(target, actual);
		if (!fn?.parameters) return;
		const args = bindCallArguments(fn.parameters, argumentNodes(actual));
		if (!args.errors.length && args.evaluationOrder.length > 1) {
			orderedValues.set(callee, args);
			registerOrderedValues(node);
		}
		if (!fn.parameters.some(p => p.ownership === 'var')) return;
		if ((stage || target.overloads) && callArgumentTypes(fn, actual).some(isTypeParam)) {
			if (stage) deferredStageCalls.set(node, stage);
			if (!target.overloads) checkMutableRoots(fn, node, args.arguments, 0, true, resolver, stage);
			return;
		}
		checkMutableCallArgs(fn, node, args.arguments, 0, false, resolver, stage);
	}

	function requireBoolCond(cond: Node, resolve = resolver) {
		if (isConstCondition(cond)) {
			error(
				'`?:` condition is a compile-time constant; one branch is dead code',
				cond,
			);
			return;
		}
		const ct = resolve(cond);
		if (ct.kind === 'type' && ct.family !== 'bool' && ct.family !== 'unknown')
			error('`?:` condition must be `Bool`', cond);
	}

	function checkStageConditions(node: Node) {
		if (node.kind === 'fn') return;
		if (node.kind === '?') requireBoolCond(node.children[0]);
		for (const c of childNodes(node)) {
				if (c) checkStageConditions(c);
		}
	}

	function checkTernary(node: NodeMap['?']) {
		const [cond, truthy, falsy] = node.children;
		check(cond);
		check(truthy);
		if (falsy) check(falsy);
		if (
			!falsy &&
			truthy.kind !== 'break' &&
			truthy.kind !== 'done'
		)
			error(
				'`?:` requires both branches for value-only forms; use `break`/`done` for control flow.',
				node,
			);
		requireBoolCond(cond);
	}

	function checkRoot(node: NodeMap['root']): void {
		let seenMain = false;
		for (const c of node.children) {
			if (c.kind !== 'main') continue;
			if (seenMain) error('multiple `main` blocks are not allowed', c);
			seenMain = true;
		}
		checkEach(node.children);
	}

	function checkExtension(node: NodeMap['extend']) {
		check(node.children[1]);
		const target = node.children[0].symbol;
		if (target.kind === 'function') {
			checkDispatch(target, node);
			return;
		}
		const armSym = resolver(node.children[1]);
		const targetName = text(node.children[0]);
		if (armSym.kind !== 'function') return;
		const rt = armSym.returnType;
		const input = armSym.parameters?.[0];
		const contract = checkedConstructor?.(target);
		const checked = contract && input?.type && sameType(input.type, contract.input) &&
			armSym.parameters?.length === 1 && input.ownership === 'borrow' &&
			armSym.returnOwnership === 'own' && rt?.kind === 'type' && rt.family === 'union' &&
			rt.members.length === contract.members.length && contract.members.every(member => rt.members.includes(member));
		if (rt?.kind === 'type' && rt.name !== targetName && !checked)
			error(
				`constructor arm must return ${targetName}`,
				node,
			);
	}

	function check(node: Node): void {
		switch (node.kind) {
			case 'root':
				return checkRoot(node);
			case 'fn':
				return checkFnDef(node);
			case 'main':
				checkRedundantIntermediates(node.statements);
				checkEach(node.statements);
				checkUnusedStatements(node.statements);
				ownershipBlocks.add(node);
				return;
			case 'test':
				testBlocks.add(node);
				checkRedundantIntermediates(node.statements);
				return checkEach(node.statements);
			case 'import':
				return;
			case 'data': {
				checkedRecords.add(node);
				const items = dataItems(node);
				if (items.length === 0)
					error(
						'empty data block `[]` is not a value (type-level `[]` is Void)',
						node,
					);
				for (const item of items) {
					if (item.kind === 'propdef') checkArgumentOperands(itemValue(item));
					else check(item);
				}
				return;
			}
			case 'extend':
				return checkExtension(node);
			case 'next':
				return checkNext(node);
			case 'call':
				checkCall(node);
				return;
			case 'def':
				return checkDef(node);
			case '=':
				return checkAssign(node);
			case '<=':
			case '>=':
			case '<':
			case '>':
			case '-':
			case '+':
			case '/':
			case '*':
			case '%':
				checkEach(node.children);
				return numberBinaryOperator(node);
			case '|':
			case '&':
			case '^':
			case '<:':
			case ':>':
				checkEach(node.children);
				return bitwiseOperator(node);
			case '!':
			case '&&':
			case '||':
			case '==':
			case '!=':
				return checkEach(node.children);
			case '>>':
				return checkPipe(node);
			case '->':
				return checkThread(node);
			case '?':
				return checkTernary(node);
			case '??':
			case ',':
			case 'interp':
				for (const c of node.children) check(c);
				return;
			default:
				return;
		}
	}

	function paramDeclaredType(
		stage: Node,
		idx: number,
	): Type | undefined {
		if (stage.kind !== 'fn') return undefined;
		const pNode = stage.parameters?.[idx];
		if (!pNode?.type) return undefined;
		if (pNode.type.kind !== 'typeident') return undefined;
		const s = pNode.type.symbol;
		return s.type;
	}

	function checkStageReachable(stage: Node, input: Node) {
		const prevFn = pipeStageFn(input);
		if (!prevFn) return;
		resolver(input);
		if (
			prevFn.returnType?.kind !== 'type' ||
			prevFn.returnType.family !== 'void'
		)
			return;
		const blocked =
			stage.kind === 'fn' ||
			(stage.kind === 'ident' &&
				stage.symbol.kind !== 'function' &&
				pipeStageFn(stage));
		if (blocked)
			error('stage is unreachable: previous stage returns Void', stage);
	}

	function inferSingleParamStage(
		stage: Node,
		p: Symbol,
		inputType: ResolvedType,
	) {
		// A single slot binds the whole upstream value.
		const declared = paramDeclaredType(stage, 0) ?? p.type;
		if (
			declared?.kind === 'type' &&
			inputType.family === 'data' &&
			declared.family !== 'data' &&
			declared.family !== 'union' &&
			declared.family !== 'unknown'
		) {
			error(
				`stage parameter of type "${typeToStr(declared)}" is not assignable from data-block input`,
				stage,
			);
			return;
		}
		if (!p.type) p.type = declared ?? inputType;
	}

	// Rest slot: [] → Void; one → that type; many → data.
	function restSlotType(
		members: Record<string, Symbol>,
		keys: string[],
		start: number,
	): Type {
		const rest = keys.slice(start);
		if (rest.length === 0) return BT.Void;
		if (rest.length === 1)
			return members[rest[0] ?? '']?.type ?? BT.Unknown;
		const out: Record<string, Symbol> = {};
		rest.forEach((k, i) => {
			out[String(i)] = {
				kind: 'variable',
				name: String(i),
				flags: 0,
				type: members[k]?.type ?? BT.Unknown,
			};
		});
		return {
			kind: 'type',
			flags: 0,
			name: '__data',
			family: 'data',
			size: 0,
			members: out,
		};
	}

	function inferMultiParamStage(
		stage: Node,
		params: Symbol[],
		inputType: ResolvedType,
	) {
		// The last slot binds rest; scalar input lifts to [scalar].
		const members: Record<string, Symbol> =
			inputType.family === 'data'
				? inputType.members
				: {
						'0': {
							kind: 'variable',
							name: '0',
							flags: 0,
							type: inputType,
						},
					};
		const fields = stage.kind === 'fn' ? dataMemberKeys(members) : Object.keys(members);
		const order = stage.kind === 'fn' ? inlinePipeOrder(fields, params.map(p => p.name)) : undefined;
		const keys = order?.map(index => fields[index] ?? '') ?? fields;
		if (keys.length === 0) return; // unknown arity — leave slots uninferred
		const headCount = params.length - 1;
		if (keys.length < headCount) {
			if (stage.kind === 'ident' && params.slice(keys.length).every(p =>
				p.definition?.kind === 'parameter' && p.definition.value)) return;
			error(
				`no match: stage with ${params.length} slots needs at least ${headCount} input element(s), got ${keys.length}`,
				stage,
			);
			return;
		}
		params.forEach((p, idx) => {
			const bound =
				idx < headCount
					? (members[keys[idx] ?? '']?.type ?? BT.Unknown)
					: restSlotType(members, keys, headCount);
			const declared = paramDeclaredType(stage, idx);
			if (
				declared?.kind === 'type' &&
				declared.family !== 'unknown' &&
				!canAssign(declared, bound)
			)
				error(
					`stage parameter of type "${typeToStr(
						declared,
					)}" is not assignable from "${typeToStr(bound)}"`,
					stage,
				);
			if (!p.type) p.type = bound;
		});
	}

	function pipeStageParams(
		stage: Node,
		fnSym: SymbolMap['function'],
	): Symbol[] | undefined {
		if (fnSym.parameters) return fnSym.parameters;
		return stage.kind === 'fn'
			? stage.parameters?.map(parameter => parameter.symbol)
			: undefined;
	}

	function pipeStageInputType(input: Node, stageIndex: number) {
		return stageIndex > 1 && input.kind === 'fn'
			? stageEmitType(input, undefined)
			: resolver(input);
	}

	function inferPipeStage(stage: Node, input: Node, stageIndex = 1, emitted = input) {
		checkStageReachable(stage, input);
		const fnSym = pipeStageFn(stage);
		if (!fnSym) return;
		const inputType = pipeStageInputType(input, stageIndex);
		const params = pipeStageParams(stage, fnSym);
		if (
			stage.kind === 'fn' &&
			stage.statements &&
			inputType.kind === 'type' &&
			(inputType.family !== 'unknown' || isTypeParam(inputType))
		) {
			const p0 = params?.[0];
			const single = params?.length === 1 && !!p0 && !p0.name;
			const dollarT = single
				? (paramDeclaredType(stage, 0) ?? p0.type ?? inputType)
				: inputType;
			semantic.annotateStage(stage.statements, dollarT, emitted, params);
		}
		if (!params?.length) return;
		if (inputType.kind !== 'type' || inputType.family === 'unknown')
			return;
		if (params.length === 1) {
			const p = params[0];
			if (p) inferSingleParamStage(stage, p, inputType);
			return;
		}
		inferMultiParamStage(stage, params, inputType);
	}

	function emittedSource(source: Node) {
		if (source.kind !== '>>' || source.children.length < 3) return;
		return stageInput(source.children, source.children.length);
	}

	function stageInput(children: Node[], position: number): Node | undefined {
		const stage = children[position - 1];
		if (!stage || position < 2) return stage;
		if (stage.kind === 'fn') {
			const results = stage.statements?.filter(statement => statement.kind === 'next');
			return results?.length === 1 ? results[0]?.children?.[0] ?? stage : stage;
		}
		const fn = pipeStageFn(stage);
		const output = fn?.returnType;
		if (fn && ((fn.flags & Flags.Intrinsic) && (fn.name === 'length' || fn.name === 'capacity' || fn.name === 'window') ||
			output?.kind === 'type' && output.family === 'buffer')) {
			const buffer = stageInput(children, position - 1);
			if (buffer) return { ...stage, kind: '>>', start: buffer.start, children: [buffer, stage] };
		}
		return stage;
	}

	function inferPipeStageParams(children: Node[]) {
		if (stagedLoop(children)) return;
		for (let i = 1; i < children.length; i++) {
			const stage = children[i];
			const emitted = stageInput(children, i);
			const prior = children[i - 1];
			const input = prior?.kind === 'fn' ? prior : emitted;
			if (!stage || !input) continue;
			if (stage.kind === '|') {
				// Each dispatch arm infers `$` from its own declared type.
				const collect = (n: Node): void => {
					if (n.kind === '|') {
						collect(n.children[0]);
						collect(n.children[1]);
					} else inferPipeStage(n, input, i, emitted);
				};
				collect(stage);
			} else if (stage.kind === 'fn' && input.kind === '$' && !stage.parameters?.length && resolver(input) === BT.Unknown)
				nestedStageInputs.set(stage, input);
			else inferPipeStage(stage, input, i, emitted);
		}
	}

	function pipeStageFn(stage: Node): SymbolMap['function'] | undefined {
		if (stage.kind === 'fn') return stage.symbol;
		if (stage.kind === '.') {
			const t = resolveMemberType(stage);
			return t.kind === 'function' ? t : undefined;
		}
		if (stage.kind === 'ident') {
			const sym = stage.symbol;
			if (sym.kind === 'function') return sym;
			if (sym.kind === 'variable') {
				if (sym.type?.kind === 'function') return sym.type;
				const def = sym.definition;
				if (def?.kind === 'def' && def.value.kind === 'fn')
					return def.value.symbol;
			}
		}
	}

	function multiple(source: Node) {
		if (source.kind === 'loop') return true;
		const emission = source.kind === 'call' ? callEmissionType(source)
			: source.kind === 'fn' ? inferFnEmission(source) : pipeStageFn(source)?.emissionType;
		return !!emission && classifyEmission(emission).cardinality === 'many';
	}

	function exitsStage(node: Node): boolean {
		if (node.kind === 'fn') return false;
		if (node.kind === 'break' || node.kind === 'done') return true;
		return childNodes(node).some(child => child && exitsStage(child));
	}

	function walkStatements(block: NodeMap['fn' | 'main' | 'test'], repeating?: readonly Node[]) {
		let until = unconditional.get(block) ?? block.end;
		for (const statement of block.statements ?? []) {
			markInferredBinding(statement);
			markEager(statement.kind === 'def' ? statement.value : statement, until, guards.get(block));
			walkPipes(statement, repeating);
			if (until !== block.end && exitsStage(statement)) until = block.end;
		}
	}

	const repeated = new WeakMap<Node, readonly Node[]>();

	function exitsBeforeEmission(stage: Node) {
		if (stage.kind !== 'fn') return false;
		for (const statement of stage.statements ?? []) {
			if (exitsStage(statement)) return true;
			if (statement.kind === 'next') break;
		}
		return false;
	}

	function stageFlow(child: Node, first: boolean) {
		const emission = first ? semantic.valueEmissionType(child, true) : semantic.stageEmissionType(child, true);
		const shape = emission && classifyEmission(emission);
		return {
			guaranteed: emission?.elements.length && !shape?.mayEmitVoid && !exitsBeforeEmission(child),
			many: child.kind === 'loop' || child.kind === ',' || (shape ? shape.cardinality === 'many' : multiple(child)),
		};
	}

	function walkPipeChildren(node: Node, repeating: readonly Node[] | undefined, pipeSource: boolean) {
		if (!('children' in node)) return;
		const children = node.children;
		if (!children) return;
		let until = unconditional.get(node);
		for (let i = 0; i < children.length; i++) {
			const child = children[i];
			if (!child) continue;
			if (node.kind === '>>' && i && until) propagateEager(node, child, until);
			const inline = node.kind === '>>' || node.kind === '|' || isThreadStage(node, child) ||
				(node.kind === '?' && !node.children[2] && i === 1 && pipeSource);
			walkPipes(child, repeating, inline, node.kind === '>>' && !i);
			if (node.kind !== '>>' || i + 1 === children.length) continue;
			const flow = stageFlow(child, i === 0);
			if (!flow.guaranteed) until = undefined;
			if (flow.many && repeating?.at(-1) !== node)
				repeating = [...(repeating ?? []), node];
		}
	}

	function walkPipes(node: Node, repeating?: readonly Node[], inline = false, pipeSource = false) {
		if (node.kind === 'fn')
			for (const parameter of node.parameters ?? [])
				if (parameter.type) resolver(parameter);
		if (repeating) repeated.set(node, repeating);
		if (node.kind === '>>') {
			inferPipeStageParams(node.children);
			checkPipeStageOwnership(node.children);
		}
		switch (node.kind) {
			case 'string':
			case 'number':
			case 'literal':
			case 'loop':
			case 'done':
			case 'break':
			case 'comment':
			case '$':
			case '@':
			case 'ident':
			case 'label':
			case 'typeident':
				return;
			default: {
				walkPipeChildren(node, repeating, pipeSource);
				if (node.kind === 'fn' || node.kind === 'main' || node.kind === 'test') walkStatements(node, repeating);
			}
		}
		if (node.kind === 'fn') {
			resolveFnType(node);
			if (!inline) checkDoneReturns(node);
		}
	}

	function checkZeroArityCall(node: Node, stage: boolean) {
		if (stage || node.kind !== 'call') return;
		const [callee, args] = node.children;
		if (!args || callee.kind === 'typeident') return;
		const fn = resolveType(callee);
		if (fn?.kind !== 'function') return;
		rejectZeroArityArguments(selectCallFunction(fn, args), args);
	}

	function rejectZeroArityArguments(fn: SymbolMap['function'] | undefined, args: Node | undefined) {
		const definition = fn?.definition;
		if (definition?.kind !== 'fn' || definition.parameters?.length !== 0) return;
		const first = argumentNodes(args)[0];
		if (!first || first.kind === 'propdef') return;
		error('too many arguments', first);
		return true;
	}

	const callSites: Node[] = [];

	function isCallSite(node: Node) {
		return node.kind === 'call' || node.kind === '->' || node.kind === '>>';
	}

	function finalizeSemantics(node: Node, seen = new Set<Node>(), template = false, stage = false): void {
		if (seen.has(node)) return;
		seen.add(node);
		if (node.kind === 'fn' && node.typeParameters?.length) template = true;
		checkCtorOperands(node, resolver, stage, template);
		if (node.kind === '->') checkThread(node);
		else checkZeroArityCall(node, stage);
		if (!template && !stage && isCallSite(node))
			callSites.push(node);
		for (const child of childNodes(node))
			if (child) finalizeSemantics(child, seen, template, isThreadStage(node, child));
		registerOrderedValues(node);
		if (node.kind === '~' || node.kind === 'negate')
			checkArgumentOperands(node.children[0]);
		checkOperatorOperands(node);
		if (node.kind === 'fn' && node.statements) {
			for (const statement of node.statements)
				finalizeSemantics(statement, seen, template);
			inferFnElementReturn(node);
			setFnForwarding(node);
		}
		if (node.kind === 'main' || node.kind === 'test')
			for (const statement of node.statements)
				finalizeSemantics(statement, seen, template);
	}

	function checkHostWindow(def: NodeMap['def']) {
		const fn = def.value;
		if (fn.kind !== 'fn' || fn.symbol.returnType?.kind !== 'type' || fn.symbol.returnType.family !== 'buffer') return;
		const forwarding = new Map<NodeMap['fn'], number[]>([[fn, []]]);
		const exposed = new Set<Node>();
		function descriptorCall(call: NodeMap['call']) {
			const target = effectiveCallFunction(call);
			if (!target) return;
			if (target.flags & Flags.Intrinsic) {
				if (target.name === 'window') exposed.add(call);
				if (target.name === 'get') return { ...target, returnBorrowOrigins: [] };
			}
			const body = target.definition;
			if (body?.kind !== 'fn' || !body.statements) return target;
			if (!forwarding.has(body)) forwarding.set(body, []);
			return { ...target, returnBorrowOrigins: forwarding.get(body) };
		}
		let changed = true;
		while (changed && !exposed.size) {
			changed = false;
			for (const [body, previous] of forwarding) {
				const origins = forwardedParameters(body, descriptorCall);
				if (origins.length === previous.length) continue;
				forwarding.set(body, origins);
				changed = true;
			}
		}
		if (exposed.size) error('cannot expose a borrowed Buffer window through the host ABI', def);
	}

	return {
		checkHostWindows(defs?: NodeMap['def'][]) {
			if (!errors.length) defs?.forEach(checkHostWindow);
		},
		run: () => {
			if (linkedRoot.kind === 'root') linkedRoot.children.forEach(markInferredBinding);
			walkPipes(root);
			check(root);
			for (const [stage, source] of nestedStageInputs) inferPipeStage(stage, source);
			finalizeSemantics(root);
			for (const node of orderedValues.keys())
				if (node.kind === 'data') checkArgumentOperands(node);
			for (const [call, stage] of stageCalls) checkStageCall(call, stage);
			if (!errors.length)
				for (const site of callSites) checkSpecializedCalls(site, semantic);
			inferBorrowReturns();
			for (const checkBorrows of pendingMutableBorrows) checkBorrows();
			if (mutableCallRoots.size || borrows.mutableStageInputs.size)
				for (const [node, bound] of orderedValues)
					for (const context of specializedValues.get(node) ?? [semantic])
						checkNestedMutations(node, bound, context);
			if (!linkedBorrows) errors.push(...interpolationErrors(root, borrows));
			for (const block of ownershipBlocks) {
				const contexts = elementContexts.get(block);
				if (contexts?.some(context => moveSpecializations.has(context.resolver)))
					for (const context of contexts) checkMoves(block, context);
				else checkMoves(block, semantic);
			}
			checkBlockLoans();
			if (handles) checkHandleOwnership();
			resolveGuards();
			localBounds.clear();
			checkedWindows = new Map();
			for (const validate of pendingBounds) validate();
		},
		resolver,
		semantic,
	};
}
