import { typeKey } from './specialization.js';
import { astDispatchArms, inlinePipeOrder, text, type NumericOperationFacts } from '@cxl/gbc.sdk';

import { childNodes } from './node.js';
import type { CompilerAstContext, InfixNode, Node, NodeMap } from './node.js';
import {
	BaseTypes as BT,
	hasHandle,
	isNativeHandle,
	isOpaqueSlot,
	BufferSymbol,
	Flags,
	bufferTypeOf,
	classifyEmission,
	vectorTypeOf,
	emissionElements,
	fixedEmissionType,
	restEmissionType,
	isHeapType,
	isFloatType,
	isIntType,
	isInt64Type,
	isUintType,
	isCollection,
	isNumericType,
	isVectorType,
	numberLiteralType,
	bitwiseResultType,
	numericResultType,
	unifyTypeParam,
} from './symbol-table.js';
import { runtimeErrorType, runtimeResultType } from './runtime-errors.js';
import type {
	OwnershipMode,
	ResolvedType,
	Symbol,
	SymbolMap,
	Type,
} from './symbol-table.js';

// The stdlib `DivByZero` type, injected at program init so the free
// type-resolution layer can build `Int32 | DivByZero` for runtime division.
let divByZero: Type | undefined;
export function setDivByZero(t: Type | undefined): void {
	divByZero = t;
}

export function composes(m: Type, target: Type): boolean {
	return m === target || !!m.components?.some(c => composes(c, target));
}

export function argumentNodes(args: Node | undefined): Node[] {
	return args?.kind === ',' ? args.children : args ? [args] : [];
}

export function itemValue(node: Node): Node {
	return node.kind === 'propdef' && node.value ? node.value : node;
}

export function collapsedValue(node: Node): Node {
	while (node.kind === 'data' && !node.nominal) {
		const [first, second] = dataItems(node);
		if (!first || second || first.kind === 'propdef') break;
		node = first;
	}
	return node;
}

export function dataItems(node: Node): Node[] {
	return node.kind === 'data' ? argumentNodes(node.children[0]) : [];
}

export function dataMemberKeys(members: Record<string, Symbol>): string[] {
	const keys = Object.keys(members);
	const firstLabel = keys.findIndex(key => Number.isNaN(Number(key)));
	if (firstLabel > 0) {
		const labels = keys.slice(firstLabel);
		let label = 0;
		for (let i = 0; i < keys.length; i++)
			keys[i] = Object.hasOwn(members, i) ? String(i) : labels[label++] ?? String(i);
	}
	return keys;
}

export function moduleMember(receiver: Node, field: Node) {
	return receiver.kind === 'ident' && receiver.symbol.flags & Flags.Module && field.kind === 'ident' ? field : undefined;
}

export function dataMemberValue(receiver: Node, field: Node): Node | undefined {
	if (receiver.kind !== 'data') return undefined;
	const items = dataItems(receiver);
	const item = field.kind === 'number' ? items[Number(field.value)]
		: field.kind === 'ident' ? items.find(candidate =>
			candidate.kind === 'propdef' && candidate.symbol.name === field.symbol.name) : undefined;
	return item && itemValue(item);
}

function isVoidLiteralNode(node: Node | undefined): boolean {
	return node?.kind === 'ident' && node.symbol.kind === 'literal' &&
		node.symbol.type?.kind === 'type' && node.symbol.type.family === 'void';
}

function hasSparseField(record: RecordShape) {
	return Object.values(record.members).some(({ type }) =>
		type?.kind === 'type' && type.family === 'buffer' && type.storage === 'sparse');
}

function storedBlock(node: Node | undefined) {
	const type = storedRecord(node);
	if (node?.kind !== '.' || type && hasSparseField(type)) return type;
}

function storedRecord(node: Node | undefined): RecordShape | undefined {
	let type = node?.kind === 'ident' ? node.symbol.type : undefined;
	if (node?.kind === '.') {
		const [receiver, field] = node.children;
		const owner = storedRecord(receiver);
		if (!owner) return;
		const key = field.kind === 'number' ? dataMemberKeys(owner.members)[Number(field.value)] :
			field.kind === 'ident' ? field.symbol.name : undefined;
		if (key !== undefined && !isOpaqueSlot(key)) type = owner.members[key]?.type;
	}
	return type?.kind === 'type' && type.family === 'data' ? type : undefined;
}

function acceptsStoredRecord(first: Type | undefined, block: RecordShape) {
	if (!first || canAssign(first, block)) return true;
	if (first.kind !== 'type' || first.family !== 'data') return false;
	const bindings = new Map<string, Type>();
	unifyTypeParam(first, block, { has: name => name !== 'Unknown' }, bindings);
	return bindings.size > 0 && canAssign(reduceType(first, bindings), block);
}

function storedFields(node: Node, block: RecordShape, keys: string[]) {
	return keys.map((key, index): Node => {
		const field: NodeMap['ident' | 'number'] = Number.isNaN(Number(key))
			? { ...node, kind: 'ident', symbol: { kind: 'variable', name: key, flags: 0 } }
			: { ...node, kind: 'number', value: index };
		return pipeSlot({ ...node, kind: '.', children: [node, field] }, block.members[key]?.type);
	});
}

function storedArguments(node: Node, params: readonly Symbol[], block = storedBlock(node)) {
	if (!block) return;
	if (params.slice(1).every(p => p.definition?.kind === 'parameter' && p.definition.value) &&
		acceptsStoredRecord(params[0]?.type, block)) return;
	const keys = dataMemberKeys(block.members);
	if (keys.some(isOpaqueSlot)) return;
	const fields = storedFields(node, block, keys);
	const names = keys.length === params.length && params.every(p => p.name && keys.includes(p.name))
		? keys : namedPipeFields(keys, params);
	return pipeArgumentNodes(fields, names);
}

export function bindCallArguments(params: readonly Symbol[], args: readonly Node[], block?: RecordShape) {
	if (args.length === params.length && args.every(arg =>
		arg.kind !== 'propdef' && !isVoidLiteralNode(arg) && (arg.kind !== 'data' || params.length === 1)))
		return { arguments: [...args], evaluationOrder: args.map((_, index) => index), defaulted: [], errors: [] };

	const first = args[0];
	const list = args.length === 1 && first?.kind === 'data' && params.length !== 1
		? dataItems(first)
		: args.length === 1 && first && params.length > 1 ? storedArguments(first, params, block) ?? args : args;
	const named = list.some(arg => arg.kind === 'propdef' && !!arg.label);
	const errors: { message: string; position?: Node }[] = [];
	const supplied = new Map<number, Node>();
	const evaluationOrder: number[] = [];
	const defaulted: number[] = [];
	const references = (node: Node, symbol: Symbol): boolean =>
		node.kind === 'ident' && node.symbol === symbol ||
		childNodes(node).some(child => !!child && references(child, symbol));
	if (named && list.some(arg => arg.kind !== 'propdef'))
		errors.push({ message: 'cannot mix positional and named arguments', position: first });
	list.forEach((arg, index) => {
		const slot = named && arg.kind === 'propdef'
			? params.findIndex(param => param.name === arg.symbol.name) : index;
		if (slot < 0) {
			errors.push({ message: `no match: unknown argument "${arg.kind === 'propdef' ? arg.symbol.name : ''}"`, position: arg });
			return;
		}
		if (params.length && slot >= params.length) {
			errors.push({ message: 'too many arguments', position: arg });
			return;
		}
		if (supplied.has(slot))
			errors.push({ message: `duplicate argument "${params[slot]?.name ?? ''}"`, position: arg });
		else if (!isVoidLiteralNode(itemValue(arg))) evaluationOrder.push(slot);
		if (arg.kind === 'propdef' && arg.value && references(arg.value, arg.symbol))
			errors.push({ message: `self-shadowing argument "${arg.symbol.name}"`, position: arg });
		supplied.set(slot, itemValue(arg));
	});
	if (!args.length && params.length)
		errors.push({ message: `No matching overload — expected ${params.length} argument(s)`, position: params[0]?.definition });
	const bound = params.map((param, index) => {
		const arg = supplied.get(index);
		const def = param.definition;
		const fallback = def?.kind === 'parameter' ? def.value : undefined;
		const value = arg && !isVoidLiteralNode(arg) ? arg : fallback ?? arg;
		if (fallback && value === fallback) defaulted.push(index);
		if (!value) errors.push({ message: `no match: missing argument for parameter "${param.name ?? '?'}"`, position: first ?? def });
		if ((!supplied.has(index) || isVoidLiteralNode(arg)) && value) evaluationOrder.push(index);
		return value;
	});
	return { arguments: bound, evaluationOrder, defaulted, errors };
}

export function resolveArgNodes(params: readonly Symbol[], args: readonly Node[]): (Node | undefined)[] {
	return bindCallArguments(params, args).arguments;
}

const staticBorrowOrigin = { kind: 'static' } as const;
export type BorrowOrigin = Symbol | NodeMap['interp' | 'data' | 'call'] | typeof staticBorrowOrigin;
type BorrowScope = ReadonlyMap<Node, () => BorrowOrigin[]>;
type BorrowCallResolver = (call: NodeMap['call']) => SymbolMap['function'] | undefined;

export function literalType(node: Node): Type | undefined {
	switch (node.kind) {
		case 'number':
			return node.float ? BT.Float64 : numberLiteralType(node.value);
		case 'string': {
			const v = (node.value ?? text(node)).slice(1, -1);
			return {
				kind: 'type',
				flags: 0,
				family: 'literal',
				name: `'${v}'`,
				size: 0,
				value: v,
			};
		}
		case 'interp':
			return BT.String;
		default:
			return undefined;
	}
}

export function floatFitsInteger(value: number, target: ResolvedType): boolean {
	if (!Number.isFinite(value)) return false;
	const { minimum, maximum } = integerConversionRange(target);
	return value >= minimum && value < maximum;
}

function integerConversionRange(target: ResolvedType) {
	const bits = target.size * 8;
	const unsigned = target.family === 'uint';
	const minimum = unsigned ? 0 : -(2 ** (bits - 1));
	const maximum = unsigned ? 2 ** bits : 2 ** (bits - 1);
	return { minimum, maximum };
}

export function numericConversion(target: ResolvedType, argument: Node, source: Type, hasArm?: (call: NodeMap['call']) => boolean) {
	if (!isIntType(target) || !isFloatType(source)) return;
	const constant = constantNumericValue(argument, hasArm);
	const checked = constant === undefined || !floatFitsInteger(constant, target);
	return {
		...integerConversionRange(target), checked,
		resultType: checked ? runtimeResultType(target, 'NumericOverflow') : target,
	};
}

export function isUnaryCatchAll(arm: SymbolMap['function'], template?: NodeMap['fn']) {
	if (arm.parameters?.length !== 1) return false;
	if (template) return !template.parameters?.[0]?.type;
	const parameter = arm.parameters[0]?.type;
	return !parameter || (parameter.kind === 'type' && parameter.family === 'unknown');
}

export function dispatchArgType(t: Type): Type {
	if (t.kind === 'type' && t.family === 'union') {
		const m = t.members.find(
			x => !(x.kind === 'type' && x.family === 'data' && x.name !== '__data'),
		);
		if (m) return dispatchArgType(m);
	}
	if (t.kind === 'type' && t.family === 'literal') {
		const v = t.value;
		if (typeof v === 'string') return BT.String;
		if (typeof v === 'boolean') return BT.Bool;
		if (typeof v === 'number')
			return Number.isInteger(v) ? BT.Int32 : BT.Float64;
	}
	return t;
}

const invalidType: ResolvedType = {
	kind: 'type',
	name: 'Invalid',
	flags: Flags.None,
	family: 'invalid',
	size: 0,
};

function isInvalidType(type: Type): boolean {
	return type === invalidType;
}

const intRange: Record<string, [bigint, bigint]> = {
	int1: [-0x80n, 0x7fn],
	int2: [-0x8000n, 0x7fffn],
	int4: [-0x80000000n, 0x7fffffffn],
	int8: [-(1n << 63n), (1n << 63n) - 1n],
	uint1: [0n, 0xffn],
	uint2: [0n, 0xffffn],
	uint4: [0n, 0xffffffffn],
	uint8: [0n, (1n << 64n) - 1n],
};

/** An int literal adopts any integer type whose range holds its value. */
function literalFits(
	node: Node | undefined,
	target: Type | undefined,
): boolean {
	if (!node || node.kind !== 'number' || node.float) return false;
	if (target?.kind !== 'type') return false;
	const r = intRange[target.family + target.size];
	return !!r && node.value >= r[0] && node.value <= r[1];
}

function typeToStr(type?: Type): string {
	if (type?.kind === 'type' && type.family === 'emission') {
		if (type.name) return type.name;
		const elements = type.elements.map((element, index) => {
			const ownership = type.ownerships[index];
			return `${ownership && ownership !== 'borrow' ? `${ownership} ` : ''}${typeToStr(element)}`;
		});
		if (type.rest) {
			const ownership = type.restOwnership;
			elements.push(
				`...${ownership && ownership !== 'borrow' ? `${ownership} ` : ''}${typeToStr(type.rest)}`,
			);
		}
		return `{ ${elements.join(', ')} }`;
	}
	if (type?.kind === 'type' && type.family === 'union')
		return type.members.map(memberName).join(' | ');
	if (type?.kind === 'type' && type.family === 'buffer')
		return `${type.name}<${typeToStr(type.elem)}>`;
	if (type?.kind === 'type' && type.family === 'vector')
		return `${type.name}<${typeToStr(type.elem)}>`;
	return type?.name || 'unknown';
}

// `Buffer<T>(cap)` constructs a buffer; its element type comes from the applied
// type argument on the callee (`Buffer<Int32>`). A bare `Buffer` with no type
// arg is reported by `checkBufferCtorArg`.
function bufferCtorType(node: NodeMap['call']): Type | undefined {
	const callee = node.children[0];
	if (callee.kind !== 'typeident') return undefined;
	const sym = callee.symbol;
	if (sym === BufferSymbol) return bufferTypeOf(BT.Unknown);
	return isCollection(sym.type) ? sym.type : undefined;
}

export function lengthEffects(node: Node): Node[] {
	switch (node.kind) {
		case 'ident': case 'number': case 'string': case 'fn': case '$':
			return [];
		case '(':
			return lengthEffects(node.children[0]);
		case 'data':
			return dataItems(node).flatMap(item => lengthEffects(itemValue(item)));
		default:
			return [node];
	}
}

export function staticLength(type: Type): number | undefined {
	if (type.kind !== 'type' || type.family === 'buffer' || type.family === 'string' ||
		(type.family === 'literal' && typeof type.value === 'string')) return;
	if (type.family === 'void') return 0;
	return type.family === 'data' ? Object.keys(type.members).length : 1;
}

function constantNumericValue(node: Node, hasArm?: (call: NodeMap['call']) => boolean): number | undefined {
	if (node.kind === 'number' && typeof node.value === 'number') return node.value;
	if (node.kind !== 'call') return;
	const callee = node.children[0];
	const argument = node.children[1];
	if (
		callee.kind !== 'typeident' ||
		!argument ||
		argument.kind === ',' ||
		!isNumericType(callee.symbol.type)
	)
		return;
	return hasArm?.(node) ? undefined : constantNumericValue(argument, hasArm);
}

function functionElementReturn(
	fn: SymbolMap['function'] | undefined,
): Type | undefined {
	if (fn?.returnType) return fn.returnType;
	if (!fn?.emissionType) return undefined;
	const emitted = emissionElements(fn.emissionType);
	return emitted.length === 1
		? emitted[0]
		: emitted.length
			? unionOf(emitted)
			: undefined;
}

function functionTypeParameters(fn: SymbolMap['function']): Type[] {
	const definition = fn.definition;
	return fn.typeParams ?? (definition?.kind === 'fn'
		? definition.typeParameters?.map(param => param.symbol.type).filter((type): type is Type => !!type)
		: undefined) ?? [];
}

function callTypeBindings(fn: SymbolMap['function'], args: Type[]): Map<string, Type> {
	const parameters = functionTypeParameters(fn);
	const names = new Set(parameters.map(type => type.name).filter((name): name is string => !!name));
	const bindings = new Map(fn.constructorBindings);
	(fn.parameters ?? []).forEach((param, index) => unifyTypeParam(param.type, args[index], names, bindings));
	return bindings;
}

export function namedPipeFields(keys: string[], params: readonly Symbol[]) {
	if (keys.length === params.length) {
		const matches = (param: Symbol) => !!param.name && keys.includes(param.name);
		return params.some(matches) && !params.every(matches) ? keys : undefined;
	}
	return keys.length < params.length && keys.some(key => Number.isNaN(Number(key))) ? keys : undefined;
}

export function isCopyType(type: Type): boolean {
	if (type.kind !== 'type') return false;
	if (type.family === 'union') return type.members.every(isCopyType);
	return (
		type.family === 'int' ||
		type.family === 'uint' ||
		type.family === 'float' ||
		type.family === 'char' ||
		type.family === 'bool' ||
		type.family === 'void' ||
		type.family === 'literal'
	);
}

export function isVoidType(type: Type | undefined) {
	return type?.kind === 'type' && type.family === 'void';
}

function usesPipeDefault(param: Symbol | undefined, type: Type | undefined) {
	return isVoidType(type) && param?.definition?.kind === 'parameter' && !!param.definition.value;
}

export function usesTupleDefaults(input: ResolvedType, params: readonly Symbol[] = []) {
	return input.family === 'data' && params.length > 1 && positionalTuple(input) &&
		(params.length > Object.keys(input.members).length ||
			params.some((param, i) => usesPipeDefault(param, input.members[i]?.type)));
}

export function pipeSlot(node: Node, type: Type | undefined): Node {
	return isVoidType(type)
		? { ...node, kind: 'ident', symbol: { kind: 'literal', value: undefined, flags: 0, type } }
		: node;
}

export function carriedPipeArguments(stage: Node, input: Type, target: SymbolMap['function']) {
	if (input.kind !== 'type' || input.family !== 'data') return [stage];
	const keys = Object.keys(input.members);
	const names = namedPipeFields(keys, target.parameters ?? []);
	const types = names ? keys.map(key => input.members[key]?.type) : pipeArgumentTypes(input, target);
	return pipeArgumentNodes(types.map(type => pipeSlot(stage, type)), names);
}

export function pipeArgumentNodes(args: Node[], names?: string[]): Node[] {
	if (!names) return args;
	return args.map((value, index): NodeMap['propdef'] => {
		const label: NodeMap['label'] = { ...value, kind: 'label' };
		return {
			...value, kind: 'propdef', label, value, children: [label, undefined, value],
			symbol: { kind: 'variable', name: names[index] ?? '', flags: 0 },
		};
	});
}

export function positionalTuple(input: Type) {
	if (input.kind !== 'type' || input.family !== 'data') return false;
	const keys = Object.keys(input.members);
	return keys.length >= 2 && keys.every((key, i) => key === String(i));
}

export function movedPipeBuffer(input: Type, target: SymbolMap['function']) {
	const params = target.parameters;
	if (!params || params.length < 2 || !params.some(p => p.ownership === 'own') || input.kind !== 'type' || input.family !== 'data') return -1;
	const names = namedPipeFields(dataMemberKeys(input.members), params);
	return pipeArgumentTypes(input, target).findIndex((type, i) => {
		const param = params[i];
		return param?.ownership === 'own' && (!names || names.includes(param.name ?? '')) &&
			type.kind === 'type' && type.family === 'buffer';
	});
}

function pipeArgumentTypes(
	input: Type,
	fnSym: SymbolMap['function'],
): Type[] {
	const params = fnSym.parameters ?? [];
	if (params.length <= 1) return params.length === 0 ? [] : [input];
	if (input.kind !== 'type' || input.family !== 'data')
		return [input];
	const keys = dataMemberKeys(input.members);
	if (namedPipeFields(keys, params))
		return params.map(param => (param.name && Object.hasOwn(input.members, param.name)
			? input.members[param.name]?.type : param.type) ?? BT.Unknown);
	return params.slice(0, keys.length).map((p, i) => {
		const named = p.name ? keys.indexOf(p.name) : -1;
		const key = keys[named >= 0 ? named : i];
		return key === undefined
			? BT.Unknown
			: (input.members[key]?.type ?? BT.Unknown);
	});
}

export function isKnownNonZeroNumber(
	node: Node,
	seen?: Set<Symbol>,
): boolean {
	if (node.kind === 'number') return node.value !== 0;
	if (node.kind !== 'ident') return false;
	const sym = node.symbol;
	if (seen?.has(sym)) return false;
	const definition = sym.definition;
	if (definition?.kind !== 'def') return false;
	const visited = seen ?? new Set<Symbol>();
	visited.add(sym);
	return isKnownNonZeroNumber(definition.value, visited);
}

type NumericValue = number | bigint | undefined;
type ArithmeticNode = NodeMap['+' | '-' | '*' | '/' | '%'];
const noNumericErrors: readonly Type[] = [];
const uncheckedNumeric = { errors: noNumericErrors, zeroError: undefined, overflowError: undefined };

function knownNumberValue(
	node: Node,
	seen?: Set<Symbol>,
): NumericValue {
	if (node.kind === 'number') return node.value;
	if (node.kind !== 'ident') return;
	const sym = node.symbol;
	if (seen?.has(sym)) return;
	const definition = sym.definition;
	if (definition?.kind !== 'def') return;
	const visited = seen ?? new Set<Symbol>();
	visited.add(sym);
	return knownNumberValue(definition.value, visited);
}

function numericLiteralValue(type: Type): NumericValue {
	return type.kind === 'type' &&
		type.family === 'literal' &&
		(typeof type.value === 'number' || typeof type.value === 'bigint')
		? type.value
		: undefined;
}

function numericSafety(
	node: ArithmeticNode,
	base: Type,
	right: Type,
	knownDivisor?: { readonly value: NumericValue },
) {
	if ((node.kind !== '/' && node.kind !== '%') || isFloatType(base) || isVectorType(base)) return uncheckedNumeric;
	const errors: Type[] = [];
	const literal = numericLiteralValue(right);
	let zeroError: Type | undefined;
	let overflowError: Type | undefined;
	if (divByZero) {
		const rhs = node.children[1];
		if (literal === undefined ? !isKnownNonZeroNumber(rhs) : literal === 0) {
			zeroError = divByZero;
			errors.push(divByZero);
		}
	}
	const overflow = runtimeErrorType('NumericOverflow');
	if (node.kind === '/' && base.kind === 'type' && base.family === 'int' && overflow) {
		const divisor = literal ?? (knownDivisor ? knownDivisor.value : knownNumberValue(node.children[1]));
		if (divisor === undefined || divisor === -1 || divisor === -1n) {
			overflowError = overflow;
			errors.push(overflow);
		}
	}
	return { errors, zeroError, overflowError };
}

export function numericOperation(
	node: ArithmeticNode,
	left: Type,
	right: Type,
	knownDivisor?: { readonly value: NumericValue },
) {
	const operands = numericOperands(left, right);
	const { errors, zeroError, overflowError } = numericSafety(node, operands.valueType, right, knownDivisor);
	let resultType = zeroError ? mergeValueTypes(operands.valueType, zeroError) : operands.valueType;
	if (overflowError) resultType = runtimeResultType(resultType, 'NumericOverflow');
	return {
		valueType: operands.valueType, floatType: operands.floatType, wide: operands.wide, unsigned: operands.unsigned,
		resultType, errors, zeroError, overflowError,
		signedMinimum: operands.wide ? -0x8000000000000000n : -0x80000000n,
	} satisfies NumericOperationFacts<Type>;
}

export function numericOperands(left: Type, right: Type) {
	const valueType = numericValueType(left, right);
	const floatType = isFloatType(valueType) ? valueType : undefined;
	return {
		valueType, floatType,
		wide: !floatType && (isInt64Type(left) || isInt64Type(right)),
		unsigned: isUintType(left) || isUintType(right),
	};
}

function numericValueType(left: Type, right: Type): Type {
	if (isVectorType(left) && isVectorType(right)) return left;
	return numericResultType(left, right) ?? BT.Unknown;
}

type EmissionShape = Extract<ResolvedType, { family: 'emission' }>;

function fixedEmissionShape(
	elements: Type[],
	ownerships?: OwnershipMode[],
): EmissionShape {
	const emission = fixedEmissionType(elements, ownerships);
	if (emission.family !== 'emission') throw new Error('Invalid emission type');
	return emission;
}

function restEmissionShape(
	elements: Type[],
	ownerships: OwnershipMode[],
	rest: Type,
	restOwnership?: OwnershipMode,
): EmissionShape {
	const emission = restEmissionType(
		elements,
		ownerships,
		rest,
		restOwnership,
	);
	if (emission.family !== 'emission') throw new Error('Invalid emission type');
	return emission;
}

function knownEmissionType(type: Type | undefined): type is Type {
	return !!type && !(type.kind === 'type' && type.family === 'unknown');
}

function knownEmission(emission: EmissionShape): boolean {
	return (
		emission.elements.every(knownEmissionType) &&
		(emission.rest === undefined || knownEmissionType(emission.rest))
	);
}

function concatEmissionList(
	emissions: EmissionShape[],
): EmissionShape | undefined {
	const elements: Type[] = [];
	const ownerships: OwnershipMode[] = [];
	let tail: EmissionShape | undefined;
	for (let i = 0; i < emissions.length; i++) {
		const emission = emissions[i];
		if (!emission) continue;
		if (tail) return undefined;
		elements.push(...emission.elements);
		ownerships.push(...emission.ownerships);
		if (emission.rest) tail = emission;
	}
	return tail?.rest
		? restEmissionShape(
				elements,
				ownerships,
				tail.rest,
				tail.restOwnership,
			)
		: fixedEmissionShape(elements, ownerships);
}

function mergeAlternativeEmissions(
	left: EmissionShape,
	right: EmissionShape,
): EmissionShape | undefined {
	if (
		left.elements.length !== right.elements.length ||
		!!left.rest !== !!right.rest
	)
		return undefined;
	const ownerships: OwnershipMode[] = [];
	const elements: Type[] = [];
	for (let i = 0; i < left.elements.length; i++) {
		const l = left.elements[i];
		const r = right.elements[i];
		const lo = left.ownerships[i];
		const ro = right.ownerships[i];
		if (!l || !r || lo !== ro) return undefined;
		elements.push(unionOf([l, r]));
		ownerships.push(lo ?? 'borrow');
	}
	if (!left.rest || !right.rest)
		return fixedEmissionShape(elements, ownerships);
	if (left.restOwnership !== right.restOwnership) return undefined;
	return restEmissionShape(
		elements,
		ownerships,
		unionOf([left.rest, right.rest]),
		left.restOwnership,
	);
}

function threadCall(
	call: NodeMap['call'],
	carrier: Node,
	spreadCarrier: boolean,
): NodeMap['call'] {
	const raw = call.children[1];
	const existing = raw?.kind === ',' ? raw.children : raw ? [raw] : [];
	const leading =
		spreadCarrier && carrier.kind === ',' ? carrier.children : [carrier];
	const children = [...leading, ...existing];
	const first = children[0];
	const last = children[children.length - 1];
	const args: Node | undefined =
		children.length === 1
			? first
			: first
				? {
						...call,
						kind: ',',
						start: first.start,
						end: last?.end ?? first.end,
						children,
					}
				: undefined;
	return { ...call, children: [call.children[0], args] };
}

function homogeneousEmission(
	emission: EmissionShape,
): { type: Type; ownership: OwnershipMode } | undefined {
	const types = [
		...emission.elements,
		...(emission.rest ? [emission.rest] : []),
	];
	if (!types.length || types.some(type => !knownEmissionType(type))) return;
	const ownerships = [
		...emission.ownerships,
		...(emission.rest ? [emission.restOwnership ?? 'borrow'] : []),
	];
	const type = types[0];
	const ownership = ownerships[0] ?? 'borrow';
	if (
		!type ||
		types.some(candidate =>
			candidate !== type &&
			!(canAssign(type, candidate) && canAssign(candidate, type)),
		) ||
		ownerships.some(candidate => candidate !== ownership)
	)
		return;
	return { type, ownership };
}

function applyRepeatedEmission(
	input: EmissionShape,
	stage: EmissionShape,
): EmissionShape | undefined {
	const prefix = concatEmissionList(input.elements.map(() => stage));
	if (!prefix) return undefined;
	if (!input.rest) return prefix;
	if (stage.rest && input.elements.length) return undefined;
	const repeated = homogeneousEmission(stage);
	if (!repeated) return stage.elements.length || stage.rest ? undefined : prefix;
	if (prefix.rest) return undefined;
	return restEmissionShape(
		prefix.elements,
		prefix.ownerships,
		repeated.type,
		repeated.ownership,
	);
}

function setFnElementReturn(node: NodeMap['fn']): void {
	const sym = node.symbol;
	if (
		sym.emissionType?.family === 'emission' &&
		sym.emissionType.rest &&
		!node.returnType &&
		!node.returnRestType
	)
		return;
	const emittedTypes = sym.emissionType
		? emissionElements(sym.emissionType)
		: sym.returnVariants?.flat() ?? sym.returnTypes;
	if (!sym.emissionType && sym.returnTypes && !sym.returnVariants)
		sym.emissionType = fixedEmissionType(
			sym.returnTypes,
			sym.returnOwnerships,
		);
	if (emittedTypes?.length) {
		sym.returnType =
			emittedTypes.length === 1 ? emittedTypes[0] : unionOf(emittedTypes);
		return;
	}
	const hasValueStatement = node.statements?.some(
		statement => statement.kind !== 'break' && statement.kind !== 'done',
	);
	if (node.returnType || (sym.returnTypes && hasValueStatement))
		sym.returnType = BT.Void;
}

function setFnForwarding(node: NodeMap['fn']): void {
	const only = node.statements?.length === 1 ? node.statements[0] : undefined;
	const value = only?.kind === 'next' ? only.children?.[0] : only;
	if (value?.kind !== 'call' || value.children[0].kind !== 'ident') return;
	const definition = value.children[0].symbol.definition;
	const target =
		definition?.kind === 'fn'
			? definition
			: definition?.kind === 'def' && definition.value.kind === 'fn'
				? definition.value
				: undefined;
	const targetOnly =
		target?.statements?.length === 1 ? target.statements[0] : undefined;
	const targetValue =
		targetOnly?.kind === 'next' ? targetOnly.children?.[0] : targetOnly;
	if (targetValue?.kind === '>>') node.symbol.forwardsPipe = true;
}

export function dispatchArms(node: Node): Node[] | undefined {
	return astDispatchArms<CompilerAstContext>(node, ({ symbol }) =>
		symbol.kind === 'function' ||
		(symbol.definition?.kind === 'def' && symbol.definition.value.kind === 'fn'));
}

function isConstValue(node: Node): boolean {
	return (
		node.kind === 'number' ||
		(node.kind === 'ident' && node.symbol.kind === 'literal')
	);
}

function isConstCondition(node: Node): boolean {
	if (isConstValue(node)) return true;
	switch (node.kind) {
		case '==':
		case '!=':
		case '<':
		case '>':
		case '<=':
		case '>=':
			return (
				isConstValue(node.children[0]) && isConstValue(node.children[1])
			);
		default:
			return false;
	}
}

/**
 * Determines the type of a node based on its kind and associated type declarations.
 */
function hasUnresolvedType(type: Type): boolean {
	if (type.kind !== 'type') return false;
	if (type.family === 'unknown') return true;
	if (type.family === 'data' && type.name === '__data')
		return Object.values(type.members).some(
			member => member.kind === 'variable' && (!member.type || hasUnresolvedType(member.type)),
		);
	if (type.family === 'union') return type.members.some(hasUnresolvedType);
	if (type.family === 'emission') {
		return (
			type.elements.some(hasUnresolvedType) ||
			(!!type.rest && hasUnresolvedType(type.rest))
		);
	}
	return false;
}

function isTypeParam(t: Type | undefined): boolean {
	return (
		t?.kind === 'type' &&
		t.family === 'unknown' &&
		!!t.name &&
		t.name !== 'Unknown'
	);
}

function refsAny(node: Node, outer: Set<Symbol>): boolean {
	if (node.kind === 'ident') return outer.has(node.symbol);
	for (const k of childNodes(node)) {
			if (k && refsAny(k, outer)) return true;
	}
	if (node.kind === 'fn' || node.kind === 'main')
		for (const s of node.statements ?? [])
			if (refsAny(s, outer)) return true;
	return false;
}

function sameScalarType(left: Type, right: Type): boolean {
	return left.kind === 'type' && right.kind === 'type' &&
		(isNumericType(left) || left.family === 'bool' || left.family === 'string' || left.family === 'char') &&
		left.family === right.family && left.name === right.name && left.size === right.size;
}

export function integerArmFits(want: Type, got: Type) {
	return want.kind === 'type' && got.kind === 'type' &&
		isIntType(want) && isIntType(got) && want.size >= got.size;
}

function paramsMatch(
	params: Symbol[] | undefined,
	argTypes: (Type | undefined)[],
	widen = false,
	scalarCopies = false,
): boolean {
	const arity = params?.length ?? 0;
	if (arity !== argTypes.length) return false;
	for (let i = 0; i < arity; i++) {
		const want = params?.[i]?.type;
		const got = argTypes[i];
		if (!want || !got) continue;
		if (canAssign(want, got) || (scalarCopies && sameScalarType(want, got))) continue;
		// A narrower int arg adopts a wider int arm (`5` picks an `Int64` arm)
		// — mirrors codegen's dispatch widen, tried only after exact matches.
		if (widen && integerArmFits(want, got)) continue;
		return false;
	}
	return true;
}

function canAssignEmission(
	to: Extract<ResolvedType, { family: 'emission' }>,
	a: Extract<ResolvedType, { family: 'emission' }>,
): boolean {
	if (a.rest && !to.rest) return false;
	if (a.elements.length < to.elements.length) return false;
	if (!to.rest && a.elements.length !== to.elements.length) return false;
	for (let i = 0; i < a.elements.length; i++) {
		const actual = a.elements[i];
		const expected = to.elements[i] ?? to.rest;
		const actualOwnership = a.ownerships[i];
		const expectedOwnership = to.ownerships[i] ?? to.restOwnership;
		if (
			!actual ||
			!expected ||
			actualOwnership !== expectedOwnership ||
			!canAssign(expected, actual)
		)
			return false;
	}
	return (
		!a.rest ||
		(!!to.rest &&
			a.restOwnership === to.restOwnership &&
			canAssign(to.rest, a.rest))
	);
}

function sameElementStorage(to: Type, from: Type): boolean {
	if (to === from || isTypeParam(to)) return true;
	if (to.kind !== 'type' || from.kind !== 'type' || to.family !== from.family) return false;
	if (to.family === 'data' && from.family === 'data') {
		const keys = Object.keys(to.members);
		const source = Object.keys(from.members);
		return keys.length === source.length && keys.every((key, index) => {
			const a = to.members[key]?.type, b = from.members[key]?.type;
			return key === source[index] && (a === b || !!a && !!b && sameElementStorage(a, b));
		});
	}
	if (to.family === 'union' && from.family === 'union')
		return to.members.length === from.members.length &&
			to.members.every(a => from.members.some(b => a.name === b.name && sameElementStorage(a, b)));
	if (to.family === 'buffer' && from.family === 'buffer')
		return to.storage === from.storage && to.name === from.name && sameElementStorage(to.elem, from.elem);
	return sameScalarType(to, from) || sameType(to, from);
}

function compatibleElements(to: Type, from: Type) {
	return canAssign(to, from) && (to === from || !hasHandle(to) && !hasHandle(from) || sameElementStorage(to, from));
}

function compatibleStorage(to: ResolvedType & { family: 'buffer' }, from: ResolvedType & { family: 'buffer' }) {
	return (to.storage === 'either' || to.storage === from.storage) &&
		(!to.components || to.name === from.name) &&
		(from.storage !== 'sparse' || sameElementStorage(to.elem, from.elem)) &&
		compatibleElements(to.elem, from.elem);
}

export function canAssign(to: Type, a: Type): boolean {
	if (to === a) return true;
	if (a.components?.some(c => !hasHandle(a) && canAssign(to, c))) return true;
	if (to.kind === 'function' && a.kind === 'function')
		return canAssignFunction(to, a);
	if (to.kind !== 'type' || a.kind !== 'type') return false;
	if (to.family === 'unknown') return true;
	if (to.family === 'emission' || a.family === 'emission') {
		if (to.family !== 'emission' || a.family !== 'emission') return false;
		return canAssignEmission(to, a);
	}
	if (a.family === 'union') return a.members.every(m => canAssign(to, m));
	if (to.family === 'union') return to.members.some(m => canAssign(m, a));
	if (canAssignCoercion(to, a)) return true;
	if (to.family === 'buffer' && a.family === 'buffer')
		return compatibleStorage(to, a);
	if (to.family === 'vector' && a.family === 'vector')
		return sameType(to.elem, a.elem);
	return canAssignData(to, a);
}

export function sameType(a: Type, b: Type): boolean {
	if (a === b) return true;
	if (a.kind === 'type' && a.family === 'data' && b.kind === 'type' && b.family === 'data')
		return sameRecordApplication(a, b);
	return (
		a.kind === 'type' &&
		b.kind === 'type' &&
		(a.family === 'buffer' || a.family === 'vector') &&
		b.family === a.family &&
		a.name === b.name &&
		(a.family !== 'buffer' || b.family !== 'buffer' || a.storage === b.storage) &&
		sameType(a.elem, b.elem)
	);
}

function isVectorArithmetic(
	kind: InfixNode['kind'],
	left: Type,
	right: Type,
): boolean {
	return (
		isVectorType(left) &&
		isVectorType(right) &&
		sameType(left.elem, BT.Float32) &&
		sameType(left, right) &&
		(kind === '+' || kind === '-' || kind === '*' || kind === '/')
	);
}

function canAssignFunction(
	to: SymbolMap['function'],
	a: SymbolMap['function'],
): boolean {
	if (
		to.returnOwnership &&
		a.returnOwnership &&
		to.returnOwnership !== a.returnOwnership
	)
		return false;
	const tp = to.parameters ?? [];
	const ap = a.parameters ?? [];
	if (tp.length !== ap.length) return false;
	for (let i = 0; i < tp.length; i++) {
		if (
			tp[i]?.ownership &&
			ap[i]?.ownership &&
			tp[i]?.ownership !== ap[i]?.ownership
		)
			return false;
		const tt = tp[i]?.type;
		const at = ap[i]?.type;
		if (tt && at && !canAssign(tt, at)) return false;
	}
	return canAssignFunctionReturns(to, a);
}

function canAssignFunctionReturns(
	to: SymbolMap['function'],
	a: SymbolMap['function'],
): boolean {
	if (to.emissionType && a.emissionType)
		return canAssign(to.emissionType, a.emissionType);
	if (to.returnOwnerships && a.returnOwnerships) {
		if (to.returnOwnerships.length !== a.returnOwnerships.length) return false;
		for (let i = 0; i < to.returnOwnerships.length; i++)
			if (to.returnOwnerships[i] !== a.returnOwnerships[i]) return false;
	}
	if (
		to.returnType &&
		a.returnType &&
		!canAssign(to.returnType, a.returnType)
	)
		return false;
	const targetVariants = to.returnVariants ??
		(to.returnTypes ? [to.returnTypes] : undefined);
	const actualVariants = a.returnVariants ??
		(a.returnTypes ? [a.returnTypes] : undefined);
	if (targetVariants && actualVariants) {
		const targetOwnerships = to.returnVariantOwnerships ??
			(to.returnOwnerships ? [to.returnOwnerships] : undefined);
		const actualOwnerships = a.returnVariantOwnerships ??
			(a.returnOwnerships ? [a.returnOwnerships] : undefined);
		return actualVariants.every((actual, actualIndex) =>
			targetVariants.some(
				(target, targetIndex) =>
					target.length === actual.length &&
					target.every((type, index) => {
						const emitted = actual[index];
						if (!emitted || !canAssign(type, emitted)) return false;
						const expectedOwnership = targetOwnerships?.[targetIndex]?.[index];
						const actualOwnership = actualOwnerships?.[actualIndex]?.[index];
						return (
							!expectedOwnership ||
							!actualOwnership ||
							expectedOwnership === actualOwnership
						);
					}),
			),
		);
	}
	return true;
}

/** Literal/scalar widening coercions; false means "no coercion, keep checking". */
function canAssignCoercion(to: ResolvedType, a: ResolvedType): boolean {
	if (to.family === 'literal' && a.family === 'literal')
		return to.value === a.value;
	if (to.family === 'string')
		return (
			a.family === 'string' ||
			(a.family === 'literal' && typeof a.value === 'string')
		);
	if (
		(to.family === 'int' || to.family === 'uint' || to.family === 'float') &&
		a.family === 'literal' &&
		typeof a.value === 'number'
	)
		return true;
	return (
		to.family === 'bool' &&
		a.family === 'literal' &&
		typeof a.value === 'boolean'
	);
}

function sameRecordApplication(a: RecordShape, b: RecordShape): boolean {
	const left = a.generic, right = b.generic;
	return a.name === b.name && !!left && left.declaration === right?.declaration &&
		left.args.length === right.args.length && left.args.every((arg, i) => {
			const other = right.args[i];
			return !!other && sameType(arg, other);
		});
}

function canAssignData(to: ResolvedType, a: ResolvedType): boolean {
	if (to.family !== 'data' || a.family !== 'data') return false;
	if (isNativeHandle(to) || isNativeHandle(a)) return false;
	if (to.name !== '__data' && a.name !== '__data' && !sameRecordApplication(to, a)) return false;
	return !incompatibleField(to, a);
}

type RecordShape = Extract<ResolvedType, { family: 'data' }>;

function adoptsRecordType(declared: Type, value: Type | undefined): boolean {
	return (
		declared.kind === 'type' && declared.family === 'data' && declared.name !== '__data' &&
		value?.kind === 'type' && value.family === 'data' && value.name === '__data' &&
		(Object.keys(declared.members).length > 0 || !Object.keys(value.members).length) &&
		canAssign(declared, value)
	);
}

function incompatibleField(to: RecordShape, a: RecordShape) {
	for (const key of Object.keys(to.members)) {
		// The hidden trace slot is compiler-filled at construction,
		// never written in a literal.
		if (key === '__trace') continue;
		const toType = to.members[key]?.type;
		const aType = a.members[key]?.type;
		if (!toType || !aType || !canAssign(toType, aType))
			return { key, expected: toType, actual: aType };
	}
}

function isUnusedValue(type: Type): boolean {
	return (
		type.kind === 'function' ||
		(type.family !== 'void' && type.family !== 'unknown')
	);
}

function unusedValueMessage(type: Type): string {
	return type.kind === 'function'
		? 'Anonymous function value is not consumed. `{ ... }` creates a function but does not call it; move these statements into a function and call it here.'
		: 'value is not consumed: emit it with `next`, bind it, or pipe it to a consumer';
}

export function memberName(type: Type) {
	if (type.kind === 'type' && (type.family === 'buffer' || type.family === 'data' && type.generic) &&
		containsVector(type)) return typeKey(type);
	return isVectorType(type) ? typeToStr(type) : type.name ?? '';
}

/**
 * Collapse a list of types into a single type. Identical types reduce to
 * one; otherwise builds a `union` type whose `size` is the largest member.
 * Only data-typed members (kind: 'type') participate; function-kind types
 * are skipped because they aren't valid union arms.
 */
function unionOf(types: Type[], preferFirst = false): Type {
	const seen = new Map<string, ResolvedType>();
	const add = (type: Type): void => {
		if (type.kind !== 'type') return;
		if (type.family === 'union') {
			for (const member of type.members) add(member);
			return;
		}
		const key = memberName(type);
		if (!preferFirst || !seen.has(key)) seen.set(key, type);
	};
	for (const type of types) add(type);
	const members = Array.from(seen.values());
	if (members.length === 0) return BT.Void;
	const first = members[0];
	if (members.length === 1 && first) return first;
	let maxSize = 0;
	const names: string[] = [];
	for (const m of members) {
		if (m.size > maxSize) maxSize = m.size;
		names.push(memberName(m));
	}
	return {
		kind: 'type',
		flags: 0,
		name: names.join(' | '),
		family: 'union',
		size: maxSize,
		members,
	};
}

function containsVector(type: Type) {
	return isVectorType(type) || (type.kind === 'type' &&
		(type.family === 'data' || type.family === 'union' || type.family === 'buffer') &&
		someType(type, isVectorType));
}

function needsValueMerge(left: Type, right: Type) {
	return hasHandle(left) || hasHandle(right) || containsVector(left) || containsVector(right);
}

export function conditionalType(node: NodeMap['?'], resolve: (node: Node) => Type): Type {
	const [, yes, no] = node.children;
	if (yes.kind === 'break' || yes.kind === 'done') return no ? resolve(no) : BT.Void;
	const left = resolve(yes);
	if (!no || no.kind === 'break' || no.kind === 'done') return left;
	const right = resolve(no);
	if (right === BT.Unknown) return BT.Unknown;
	return needsValueMerge(left, right) ? mergeValueTypes(left, right) : left;
}

export function mergeValueTypes(left: Type, right: Type): Type {
	if (left.kind !== 'type' || right.kind !== 'type') return left;
	if (left === right) return left;
	if (memberName(left) !== memberName(right) || left.family !== right.family) return unionOf([left, right], true);
	if (left.family !== 'data' || right.family !== 'data' || left.name !== '__data' ||
		!needsValueMerge(left, right) || canAssign(left, right)) return left;
	const members = { ...left.members };
	for (const [key, field] of Object.entries(members)) {
		const other = right.members[key]?.type;
		if (!other && field.type && containsVector(field.type)) delete members[key];
		else if (field.kind === 'variable' && field.type && other)
			members[key] = { ...field, type: mergeValueTypes(field.type, other) };
	}
	return { ...left, members };
}

function fallbackResultType(left: Type, right: Type, rightFirst = false): Type {
	const types: Type[] = [];
	if (left.kind === 'type' && left.family === 'union')
		types.push(
			...left.members.filter(
				member => member.kind !== 'type' || member.family !== 'void',
			),
		);
	else if (!(left.kind === 'type' && left.family === 'void')) types.push(left);
	return unionOf(rightFirst ? [right, ...types] : [...types, right], rightFirst);
}

// --- Type-level reduction engine ---

const EMPTY_BINDINGS: Map<string, Type> = new Map();

const MAX_REDUCE = 256;

function dataTypeOf(members: Type[]): Type {
	const m: Record<string, Symbol> = {};
	members.forEach((t, i) => {
		m[String(i)] = { kind: 'variable', name: String(i), flags: 0, type: t };
	});
	return { kind: 'type', flags: 0, name: '__data', family: 'data', size: 0, members: m };
}

// Head-rest split of a type: scalar lifts to head + Void rest; data peels its
// first member as head and its remainder as a collapsing rest.
function headRestOf(t: Type): { head: Type; rest: Type } | undefined {
	if (t.kind !== 'type' || t.family === 'void' || t.family === 'unknown')
		return undefined;
	if (t.family !== 'data') return { head: t, rest: BT.Void };
	const keys = Object.keys(t.members);
	if (keys.length === 0) return undefined;
	const head = t.members[keys[0] ?? '']?.type ?? BT.Unknown;
	const rest = keys.slice(1);
	if (rest.length === 0) return { head, rest: BT.Void };
	if (rest.length === 1)
		return { head, rest: t.members[rest[0] ?? '']?.type ?? BT.Unknown };
	return { head, rest: dataTypeOf(rest.map(k => t.members[k]?.type ?? BT.Unknown)) };
}

function someType(t: Type, matches: (type: Type) => boolean, seen = new Set<Type>()): boolean {
	if (t.kind !== 'type' || seen.has(t)) return false;
	seen.add(t);
	if (matches(t)) return true;
	if (t.family === 'union') return t.members.some(m => someType(m, matches, seen));
	if (t.family === 'emission')
		return (
			t.elements.some(element => someType(element, matches, seen)) ||
			(t.rest !== undefined && someType(t.rest, matches, seen))
		);
	if (t.family === 'data')
		return !!t.generic?.args.some(arg => someType(arg, matches, seen)) || Object.values(t.members).some(
			m => m.type !== undefined && someType(m.type, matches, seen),
		);
	if (t.family === 'buffer' || t.family === 'vector')
		return someType(t.elem, matches, seen);
	return false;
}

export function createSemanticContext(
	readOnly = false,
	typeArguments = EMPTY_BINDINGS,
	stageInputs?: WeakMap<Node, SymbolMap['variable']>,
	resolveConstructor?: (call: NodeMap['call'], resolve: (node: Node) => Type) => SymbolMap['function'] | undefined,
) {
	const nodeTypes = new WeakMap<Node, Type>();
	const pipeInputs = new WeakMap<Node | Symbol, Node>();

	function pipeInput(node: Node) {
		let input = pipeInputs.get(node.kind === 'ident' ? node.symbol : node);
		if (!input) return;
		const seen = new Set<Node>([node]);
		while (!seen.has(input)) {
			seen.add(input);
			const next = pipeInputs.get(input.kind === 'ident' ? input.symbol : input);
			if (!next) return input;
			input = next;
		}
	}

	function stageArguments(input: Node, type: Type, parameters: Symbol[]) {
		const source = recordInitializer(initializer(input));
		const values = source?.kind === 'data' ? dataItems(source) : [input];
		const labels = values.map((item, i) => item.kind === 'propdef' ? item.symbol.name : String(i));
		const keys = type.kind === 'type' && type.family === 'data' ? dataMemberKeys(type.members) : labels;
		const layout = inlinePipeOrder(labels, keys);
		const items = input.kind !== 'data' && type.kind === 'type' && type.family === 'data' && hasSparseField(type)
			? storedFields(input, type, dataMemberKeys(type.members))
			: layout?.flatMap(index => values[index] ?? []) ?? values;
		const order = inlinePipeOrder(keys, parameters.map(parameter => parameter.name));
		return parameters.map((_, i): Node | undefined => {
			if (i === parameters.length - 1 && items.length > parameters.length && source?.kind === 'data') {
				const list = source.children[0];
				if (list?.kind === ',')
					return { ...source, children: [{ ...list, children: items.slice(i).map(itemValue) }] };
				return;
			}
			const item = items[order?.[i] ?? i];
			return item && itemValue(item);
		});
	}

	function stageBindings(input: Node, type: Type, parameters: Symbol[]) {
		const args = stageArguments(input, type, parameters);
		parameters.forEach((parameter, i) => {
			const arg = args[i];
			if (arg) pipeInputs.set(parameter, arg);
		});
	}

	function annotateStage(statements: Node[], type: Type, input: Node, parameters: Symbol[] = []) {
		if (parameters.length > 1) stageBindings(input, type, parameters);
		else if (parameters[0]) pipeInputs.set(parameters[0], input);
		for (const statement of statements) annotateDollar(statement, type, input);
	}

	function setNodeType(node: Node, type: Type): void {
		nodeTypes.set(node, type);
	}

	const resolving = new Set<Symbol>();

	/** literalFits through two-armed ternaries — each branch may adopt or assign. */
	function branchesFit(node: Node | undefined, target: Type, resolve = resolveType, checkArm?: (node: Node) => boolean): boolean {
		if (!node) return false;
		if (node.kind === '?' && node.children[2])
			return (
				branchesFit(node.children[1], target, resolve, checkArm) &&
				branchesFit(node.children[2], target, resolve, checkArm)
			);
		if (checkArm && !checkArm(node)) return false;
		if (literalFits(node, target)) return true;
		const t = resolve(node);
		if (!t || (t.kind === 'type' && t.family === 'unknown')) return true;
		return canAssign(target, t);
	}

	function scalarCtorType(node: NodeMap['call'], resolve: (node: Node) => Type = resolver, hasArm = (call: NodeMap['call']) => !!resolveConstructor?.(call, resolve)): Type | undefined {
		const callee = node.children[0];
		const argument = node.children[1];
		if (
			callee.kind !== 'typeident' ||
			!argument ||
			argument.kind === ',' ||
			callee.symbol.type.kind !== 'type' ||
			(callee.symbol.type.family !== 'int' && callee.symbol.type.family !== 'uint')
		)
			return;
		if (hasArm(node)) return callee.symbol.type;
		const source = resolve(argument);
		return numericConversion(callee.symbol.type, argument, source, hasArm)?.resultType;
	}

	function returnedArgumentIndices(target: SymbolMap['function'], count: number, typeAt: (index: number) => Type | undefined) {
		const origins = target.returnBorrowOrigins;
		const output = functionElementReturn(target);
		if (target.returnOwnership !== 'var' && output?.kind === 'type' && output.family !== 'unknown' && !isHeapType(output)) return [];
		if (!origins && target.returnOwnership === 'own') return;
		if (origins?.every(index => Number.isInteger(index) && index >= 0 && index < count)) return origins;
		const indices: number[] = [];
		for (let index = 0; index < count; index++) {
			const type = typeAt(index);
			if (type?.kind !== 'type' || type.family === 'unknown' || isHeapType(type)) indices.push(index);
		}
		return indices;
	}

	function returnedArguments(target: SymbolMap['function'], args: Node | undefined, resolve: (node: Node) => Type = resolver, resolveCall: BorrowCallResolver = effectiveCallFunction): Node[] | undefined {
		const params = target.parameters ?? [];
		const facts = bindCallArguments(params, argumentNodes(args));
		const bound = params.length ? facts.arguments : argumentNodes(args);
		const indices = returnedArgumentIndices(target, bound.length, index => {
			const arg = bound[index];
			return arg && resolve(arg);
		});
		if (!indices) return;
		const expand = (index: number, seen = new Set<number>()): Node[] => {
			const value = bound[index];
			if (!value || seen.has(index)) return [];
			if (!facts.defaulted.includes(index)) return [value];
			seen.add(index);
			return borrowOrigins(value, resolveCall).flatMap(origin => {
				const parameter = params.findIndex(parameter => parameter === origin);
				return parameter < 0 ? [value] : expand(parameter, new Set(seen));
			});
		};
		return [...new Set(indices.flatMap(index => expand(index)))];
	}

	function freshCall(node: NodeMap['call'], target: SymbolMap['function'] | undefined) {
		return target ? target.returnOwnership === 'own' : node.children[0].kind === 'typeident';
	}

	function borrowBindingOrigins(symbol: Symbol, resolveCall: BorrowCallResolver = effectiveCallFunction, visit?: (node: Node) => void, seen = new Set<Symbol>(), scope?: BorrowScope): BorrowOrigin[] {
		if (symbol.kind !== 'variable') return [staticBorrowOrigin];
		if (seen.has(symbol)) return [];
		seen.add(symbol);
		const definition = symbol.definition;
		if (definition?.kind !== 'def') return [symbol];
		const value = definition.value;
		if (value.kind === 'interp' || value.kind === 'data' ||
			value.kind === 'call' && freshCall(value, resolveCall(value)))
			return [symbol];
		return borrowOrigins(value, resolveCall, visit, seen, scope);
	}

	function borrowCallOrigins(node: NodeMap['call'], resolveCall: BorrowCallResolver, visit: ((node: Node) => void) | undefined, seen: Set<Symbol>, scope?: BorrowScope): BorrowOrigin[] {
		const emitted = scope?.get(node);
		if (emitted) return emitted();
		const target = resolveCall(node);
		if (freshCall(node, target)) return [node];
		const type = resolver(node);
		if (target?.returnOwnership !== 'var' && type.kind === 'type' && type.family !== 'unknown' && !isHeapType(type)) return [staticBorrowOrigin];
		const values = target ? returnedArguments(target, node.children[1], resolver, resolveCall) ?? [] : argumentNodes(node.children[1]);
		const origins = [...new Set(values.flatMap(value => borrowOrigins(value, resolveCall, visit, new Set(seen), scope)))];
		if (target?.returnOwnership !== 'var') origins.push(target ?? staticBorrowOrigin);
		return origins.length ? origins : [staticBorrowOrigin];
	}

	function bindStageInput(node: Node, input: () => BorrowOrigin[], body: Map<Node, () => BorrowOrigin[]>) {
		if (node.kind === 'fn') return;
		if (node.kind === '$') body.set(node, input);
		for (const child of childNodes(node)) if (child) bindStageInput(child, input, body);
	}

	function borrowThreadOrigins(node: NodeMap['>>' | '->'], resolveCall: BorrowCallResolver, visit: ((node: Node) => void) | undefined, seen: Set<Symbol>, outer?: BorrowScope): BorrowOrigin[] {
		let scope = outer;
		let carrier = node.children[0];
		for (let index = 1; index < node.children.length; index++) {
			const stage = node.children[index];
			if (!stage) continue;
			const call: NodeMap['call'] = stage.kind === 'call'
				? threadCall(stage, carrier, index === 1)
				: { ...stage, kind: 'call', children: [stage, carrier] };
			const target = stage.kind === 'ident' && (carrier.kind === 'data' || storedBlock(carrier)) ? resolveCall(call) : undefined;
			const emission = target?.parameters ? specializedCallEmission(target, callArgumentTypes(target, carrier)) : callEmissionType(call);
			if (emission && classifyEmission(emission).cardinality === 'zero') continue;
			const callee = call.children[0];
			if (stage.kind === 'call' && callee.kind === 'typeident' &&
				callee.symbol.type.kind === 'type' && callee.symbol.type.family === 'data' && freshCall(call, resolveCall(call)))
				scope = new Map(outer).set(call, () => [stage]);
			if (stage.kind === 'fn' && !stage.parameters?.length) {
				const source = carrier, prior = scope;
				let origins: BorrowOrigin[] | undefined;
				const input = () => origins ??= borrowOrigins(source, resolveCall, visit, new Set(seen), prior);
				scope = new Map(outer).set(call, () => {
					const body = new Map(outer);
					const emitted = new Set<BorrowOrigin>();
					for (const statement of stage.statements ?? []) {
						if (statement.kind === 'done' || statement.kind === 'break') break;
						bindStageInput(statement, input, body);
						if (statement.kind !== 'next') continue;
						for (const origin of borrowOrigins(statement, resolveCall, visit, new Set(seen), body)) emitted.add(origin);
					}
					return [...emitted];
				});
			}
			carrier = call;
		}
		return borrowOrigins(carrier, resolveCall, visit, seen, scope);
	}

	function borrowInputOrigins(node: Node, scope?: BorrowScope): BorrowOrigin[] {
		return scope?.get(node)?.() ?? [stageInputs?.get(node) ?? staticBorrowOrigin];
	}

	function borrowOrigins(node: Node, resolveCall: BorrowCallResolver = effectiveCallFunction, visit?: (node: Node) => void, seen = new Set<Symbol>(), scope?: BorrowScope): BorrowOrigin[] {
		visit?.(node);
		const roots = (value: Node) => borrowOrigins(value, resolveCall, visit, new Set(seen), scope);
		const merge = (values: readonly (Node | undefined)[]) => [...new Set(values.flatMap(value => value ? roots(value) : []))];
		function conditional(value: NodeMap['?']) {
			const [, left, right] = value.children;
			if (left.kind === 'ident' && right?.kind === 'ident' && left.symbol === right.symbol) {
				const origins = roots(left);
				visit?.(right);
				return [...new Set(origins)];
			}
			return merge(value.children.slice(1));
		}
		if (node.kind === 'next') return node.children?.[0] ? roots(node.children[0]) : [];
		if (node.kind === '?') return conditional(node);
		if (node.kind === '??') return merge(pipeOwnerSources(node));
		if (node.kind === '.') {
			const [receiver, field] = node.children;
			return roots(dataMemberValue(receiver, field) ?? receiver);
		}
		if (node.kind === 'interp') return [node];
		if (node.kind === 'data') {
			const items = dataItems(node);
			return items.length === 1 && items[0]?.kind !== 'propdef' && !node.nominal
				? merge(items) : [node];
		}
		if (node.kind === '$') return borrowInputOrigins(node, scope);
		if (node.kind === 'ident') return borrowBindingOrigins(node.symbol, resolveCall, visit, seen, scope);
		if (node.kind === 'call') return borrowCallOrigins(node, resolveCall, visit, seen, scope);
		if (node.kind === '>>' || node.kind === '->') return borrowThreadOrigins(node, resolveCall, visit, seen, scope);
		return [staticBorrowOrigin];
	}

	function borrowLastUses(statements: readonly Node[], resolveCall: (call: NodeMap['call']) => SymbolMap['function'] | undefined = effectiveCallFunction): ReadonlyMap<BorrowOrigin, number> {
		const uses = new Map<BorrowOrigin, number>();
		statements.forEach((statement, index) => {
			const seen = new Set<Node>();
			const visit = (node: Node): void => {
				if (seen.has(node)) return;
				seen.add(node);
				if (node.kind === 'ident') {
					uses.set(node.symbol, index);
					for (const origin of borrowOrigins(node, resolveCall)) uses.set(origin, index);
				}
				for (const child of childNodes(node)) if (child) visit(child);
			};
			visit(statement);
		});
		return uses;
	}

	function callReturnType(node: NodeMap['call']): Type | undefined {
		const constructor = bufferCtorType(node) ?? scalarCtorType(node);
		if (constructor) return constructor;
		if (node.children[0].kind === 'typeident') {
			const result = resolveConstructor?.(node, resolver)?.returnType;
			if (result?.kind === 'type' && result.family === 'union') return result;
		}
		const fn = resolveFunctionType(node.children[0]);
		const target = fn ? selectCallFunction(fn, node.children[1]) ?? fn : undefined;
		return target ? resolveCallReturn(target, callArgumentTypes(target, node.children[1])) : resolveReturnType(node.children[0]);
	}

	function effectiveCallFunction(node: NodeMap['call']): SymbolMap['function'] | undefined {
		if (node.children[0].kind === 'typeident') return resolveConstructor?.(node, resolver);
		const fn = resolveFunctionType(node.children[0]);
		if (!fn) return undefined;
		return selectCallFunction(fn, node.children[1]) ?? fn;
	}

	function callArgumentTypes(fn: SymbolMap['function'], args: Node | undefined, resolve: (node: Node) => Type = resolver): Type[] {
		const raw = argumentNodes(args);
		if (!fn.parameters?.length) return raw.map(arg => resolve(itemValue(arg)));
		return resolveArgNodes(fn.parameters, raw).map(arg => arg ? resolve(arg) : BT.Unknown);
	}

	function selectCallFunction(fn: SymbolMap['function'], args: Node | undefined, resolve: (node: Node) => Type = resolver, select: typeof selectOverload = selectOverload): SymbolMap['function'] | undefined {
		if (!fn.overloads) return fn;
		const raw = argumentNodes(args);
		const arms = [fn, ...fn.overloads];
		if (raw.every(arg => arg.kind !== 'propdef' && arg.kind !== 'data' && !isVoidLiteralNode(arg))) {
			const direct = select(arms, raw.map(resolve));
			if (direct || raw.length !== 1 || !storedBlock(raw[0])) return direct;
		}
		return selectBoundOverload(arms, args, resolve, select);
	}

	function selectBoundOverload(arms: SymbolMap['function'][], args: Node | undefined, resolve: (node: Node) => Type, select: typeof selectOverload = selectOverload) {
		const raw = argumentNodes(args);
		const block = raw.length === 1 && storedBlock(raw[0]);
		const intact: SymbolMap['function'][] = [];
		const candidates = arms.filter(candidate => {
			const bound = bindCallArguments(candidate.parameters ?? [], raw);
			if (bound.errors.length) return false;
			if (block && bound.arguments[0] === raw[0]) intact.push(candidate);
			return true;
		});
		const typesFor = (candidate: SymbolMap['function']) => callArgumentTypes(candidate, args, resolve);
		if (block) {
			const match = select(intact, [], undefined, typesFor) ??
				selectPipeOverload(candidates, block);
			if (match) return match;
		}
		return select(candidates, [], undefined, typesFor);
	}

	function resolveCallReturn(fn: SymbolMap['function'], argTypes: Type[], select = selectOverload, typeParams?: Type[]) {
		const target = fn.overloads?.length ? select(fn.overloads, argTypes) ?? fn : fn;
		const signature = typeParams && !target.typeParams ? { ...target, typeParams } : target;
		const result = functionElementReturn(target) ?? functionElementReturn(fn);
		return result ? substituteFunctionReturn(result, signature, argTypes) : undefined;
	}

	function resolveFunctionType(node: Node): SymbolMap['function'] | undefined {
		const ft = resolver(node);
		const resolved = ft.kind === 'function'
			? ft
			: ft.type?.kind === 'function'
				? ft.type
				: undefined;
		if (resolved || node.kind !== 'ident') return resolved;
		const definition = node.symbol.definition;
		if (definition?.kind !== 'parameter' || !definition.type) return;
		const declared = resolver(definition.type);
		if (declared.kind === 'function') {
			if (!readOnly) definition.symbol.type = declared;
			return declared;
		}
	}

	function substituteFunctionReturn(
		rt: Type,
		fnSym: SymbolMap['function'],
		args: Type[],
	): Type {
		const origin = fnSym.returnBorrowOrigins?.[0];
		if (fnSym.flags & Flags.Intrinsic && fnSym.returnOwnership === 'own' && origin !== undefined) {
			const destination = args[origin];
			if (destination?.kind === 'type' && destination.family === 'buffer') return destination;
		}
		return functionTypeParameters(fnSym).length ? reduceType(rt, callTypeBindings(fnSym, args)) : rt;
	}

	function selectOverload(candidates: SymbolMap['function'][], args: Type[], catchAll?: (fn: SymbolMap['function']) => boolean, argumentsFor?: (fn: SymbolMap['function']) => Type[]): SymbolMap['function'] | undefined {
		if (!candidates.length) return undefined;
		const matches = (candidate: SymbolMap['function'], widen: boolean) => {
			const actualArgs = argumentsFor?.(candidate) ?? args;
			if (catchAll?.(candidate)) return false;
			let params = candidate.parameters;
			if (functionTypeParameters(candidate).length) {
				const bindings = callTypeBindings(candidate, actualArgs);
				params = params?.map(param => ({
					...param,
					type: param.type ? reduceType(param.type, bindings) : undefined,
				}));
			}
			return paramsMatch(params, actualArgs, widen, !!catchAll) && (params ?? []).every((param, index) => {
				const expected = param.type;
				const actual = actualArgs[index];
				return !catchAll || candidate.flags & Flags.Intrinsic ||
					expected?.kind !== 'type' || expected.family !== 'data' || expected.name === '__data' ||
					actual?.kind !== 'type' || actual.family !== 'data' || actual.name !== '__data' ||
					!!actual.components?.some(component => canAssign(expected, component));
			});
		};
		return candidates.find(candidate => matches(candidate, false)) ??
			candidates.find(candidate => matches(candidate, true)) ??
			(catchAll ? candidates.find(catchAll) : undefined);
	}

	function selectPipeOverload(arms: SymbolMap['function'][], input: Type, catchAll = (arm: SymbolMap['function']) => isUnaryCatchAll(arm)) {
		const unary = arms.filter(arm => arm.parameters?.length === 1);
		const direct = selectOverload(unary, [dispatchArgType(input)], catchAll);
		if (direct || input.kind !== 'type' || input.family !== 'data') return direct;
		const keys = Object.keys(input.members);
		if (keys.length < 2) return;
		const spread = arms.filter(({ parameters }) =>
			parameters?.length === keys.length && !namedPipeFields(keys, parameters));
		const positional = positionalTuple(input);
		const supplied = (arm: SymbolMap['function']) => pipeArgumentTypes(input, arm).map((type, index) => {
			const param = arm.parameters?.[index];
			if (positional && usesPipeDefault(param, type)) return param?.type ?? BT.Unknown;
			return dispatchArgType(type);
		});
		const exact = selectOverload(spread, [], catchAll, supplied);
		if (exact || !positional) return exact;
		const defaulted = arms.filter(({ parameters }) =>
			parameters && parameters.length > keys.length && parameters.slice(keys.length).every(
				param => param.definition?.kind === 'parameter' && param.definition.value));
		return selectOverload(defaulted, [], catchAll, arm => [
			...supplied(arm),
			...(arm.parameters ?? []).slice(keys.length).map(param => param.type ?? BT.Unknown),
		]);
	}

	function resolveFunctionStageReturn(stage: Node, input: Type): Type | undefined {
		const fnSym = resolveFunctionType(stage);
		if (!fnSym) return undefined;
		if (fnSym.overloads && input.kind === 'type' && input.family === 'union') {
			const results = input.members.flatMap(member => {
				const result = resolveFunctionStageReturn(stage, member);
				return result && classifyEmission(result).cardinality !== 'zero' ? [result] : [];
			});
			return unionOf(results);
		}
		const effective = fnSym.overloads && selectPipeOverload(fnSym.overloads, input) || fnSym;
		const rt = functionElementReturn(effective);
		if (!rt) return undefined;
		const args = pipeArgumentTypes(input, effective);
		return substituteFunctionReturn(rt, effective, args);
	}

	function resolveReturnType(node: Node) {
		const type = resolver(node);
		if (type.kind === 'function' && type.returnType) return type.returnType;
		if (type.kind === 'type' && type.family !== 'fn') return type;
	}

	function specializeRecordFields(type: Type | undefined, resolve = resolver) {
		if (type?.kind === 'type' && type.family === 'unknown') type = reduceType(type);
		if (type?.kind !== 'type' || type.family !== 'data') return type;
		const members: Record<string, Symbol> = {};
		for (const [key, member] of Object.entries(type.members)) {
			const field = member.definition;
			const concrete = field?.kind === 'propdef' && field.value
				? resolve(field.value)
				: member.type && reduceType(member.type);
			members[key] = member.kind === 'variable' && concrete ? { ...member, type: concrete } : member;
		}
		return { ...type, members };
	}

	function resolveDataType(node: NodeMap['data']): Type {
		const items = dataItems(node);
		const only = items[0];
		if (
			items.length === 1 &&
			only &&
			!(only.kind === 'propdef' && only.label)
		)
			return resolveType(only) ?? BT.Unknown;
		const members: Record<string, Symbol> = {};
		items.forEach((item, idx) => {
			if (item.kind === 'propdef' && item.label) {
				resolveType(item);
				const name = item.symbol.name;
				if (name) members[name] = item.symbol;
				return;
			}
			const t = resolveType(item) ?? BT.Unknown;
			members[String(idx)] = {
				kind: 'variable',
				name: String(idx),
				flags: 0,
				type: t,
			};
		});
		return {
			kind: 'type',
			flags: 0,
			name: '__data',
			family: 'data',
			size: 0,
			members,
		};
	}

	function explicitThread(node: Node): Node {
		return node.kind === '->' ? resolveThread(node)?.carrier ?? node : node;
	}

	function fieldKey(owner: Node, field: Node) {
		const type = resolver(owner);
		const key = field.kind === 'number' && type.kind === 'type' && type.family === 'data'
			? dataMemberKeys(type.members)[Number(field.value)] : undefined;
		return key ?? (field.kind === 'ident' ? field.symbol.name : undefined) ?? text(field);
	}

	function recordInitializer(source: Node | undefined, visit?: (owner: Node, suffix: string) => void, seen = new Set<Node>(), suffix = ''): Node | undefined {
		while (source?.kind === 'call' && source.children[0].kind === 'typeident') {
			const type = resolver(source);
			if (type.kind !== 'type' || type.family !== 'data') break;
			const value: Node | undefined = source.children[1];
			source = value && initializer(value, visit, seen, suffix);
		}
		return source;
	}

	function initializer(node: Node, visit?: (owner: Node, suffix: string) => void, seen = new Set<Node>(), suffix = ''): Node | undefined {
		if (seen.has(node)) return;
		seen.add(node);
		visit?.(node, suffix);
		const value = collapsedValue(pipeInput(node) ?? (node.kind === 'ident' && node.symbol.definition?.kind === 'def' ? node.symbol.definition.value : node));
		if (value !== node) return initializer(explicitThread(value), visit, seen, suffix);
		if (node.kind !== '.') return node;
		const [owner, field] = node.children;
		const record = initializer(owner, visit, seen, '.' + fieldKey(owner, field) + suffix);
		const data = recordInitializer(record, visit, seen, suffix);
		const member = data?.kind === 'data' && dataMemberValue(data, field);
		if (member) return initializer(member, visit, seen, suffix);
	}

	function knownInt(node: Node | undefined, measureSize: (node: Node) => Node | number | undefined, bindings?: ReadonlyMap<Symbol, Node>): bigint | undefined {
		if (!node) return;
		const values = new Map<Symbol, bigint | undefined>();

		function constantSource(input: Node): Node | undefined {
			const seen = new Set<Node>();
			let expr: Node | undefined = input;
			while (expr && !seen.has(expr)) {
				seen.add(expr);
				const source = explicitThread(collapsedValue(pipeInput(expr) ?? expr));
				if (source.kind !== '.') return source;
				expr = initializer(source);
			}
		}

		function integer(input: Node): bigint | undefined {
			const expr = constantSource(input);
			if (!expr) return;
			if (expr.kind === 'ident') {
				const symbol = expr.symbol;
				const source = symbol.definition?.kind === 'def' ? symbol.definition.value : bindings?.get(symbol);
				if (!source) return;
				if (values.has(symbol)) return values.get(symbol);
				values.set(symbol, undefined);
				const value = integer(source);
				values.set(symbol, value);
				return value;
			}
			if (expr.kind === 'call' || expr.kind === '>>') {
				const size = measureSize(expr);
				if (typeof size === 'number') return BigInt(size);
				if (size) return integer(size);
			}
			const type = resolver(expr);
			if (type.kind !== 'type' || !isIntType(type)) return;
			const bits = type.size * 8;
			const narrow = isUintType(type) ? BigInt.asUintN : BigInt.asIntN;
			const value = evaluate(expr, type, input => narrow(bits, input));
			if (value !== undefined) return narrow(bits, value);
		}

		function floating(input: Node): number | undefined {
			const expr = constantSource(input);
			if (!expr) return;
			if (expr.kind === 'number') return Number(expr.value);
			if (expr.kind !== 'call') return;
			const [callee, arg] = expr.children;
			if (callee.kind !== 'typeident' || !arg || effectiveCallFunction(expr)) return;
			const value = isFloatType(resolver(arg)) ? floating(arg) : integer(arg);
			if (value !== undefined) return resolver(expr) === BT.Float32 ? Math.fround(Number(value)) : Number(value);
		}

		function evaluate(expr: Node, type: ResolvedType, narrow: (input: bigint) => bigint): bigint | undefined {
			switch (expr.kind) {
				case 'number': return BigInt(expr.value);
				case 'call': {
					const [callee, arg] = expr.children;
					if (callee.kind !== 'typeident' || !arg || effectiveCallFunction(expr)) return;
					const source = resolver(arg);
					if (!isFloatType(source)) return integer(arg);
					const value = floating(arg);
					if (value !== undefined && floatFitsInteger(value, type)) return BigInt(Math.trunc(value));
					return;
				}
				case 'negate': case '~': {
					const value = integer(expr.children[0]);
					if (value === undefined) return;
					return expr.kind === '~' ? ~value : -value;
				}
				case '+': case '-': case '*': case '/': case '%':
				case '|': case '&': case '^': case '<:': case ':>': {
					const left = integer(expr.children[0]), right = integer(expr.children[1]);
					if (left === undefined || right === undefined) return;
					return fold(expr.kind, narrow(left), narrow(right), BigInt(type.size * 8 - 1));
				}
				default: return;
			}
		}

		return integer(node);
	}

	function fold(op: ArithmeticNode['kind'] | '|' | '&' | '^' | '<:' | ':>', left: bigint, right: bigint, mask: bigint) {
		switch (op) {
			case '+': return left + right;
			case '-': return left - right;
			case '*': return left * right;
			case '/': return right ? left / right : undefined;
			case '%': return right ? left % right : undefined;
			case '|': return left | right;
			case '&': return left & right;
			case '^': return left ^ right;
			case '<:': return left << (right & mask);
			case ':>': return left >> (right & mask);
		}
	}

	function resolveNumericOp(node: ArithmeticNode): Type {
		const lType = resolver(node.children[0]);
		const rType = resolver(node.children[1]);

		if (isInvalidType(lType) || isInvalidType(rType)) return invalidType;
		if (
			(lType.kind === 'type' && lType.family === 'unknown') ||
			(rType.kind === 'type' && rType.family === 'unknown')
		)
			return BT.Unknown;
		if (isVectorType(lType) || isVectorType(rType))
			return isVectorArithmetic(node.kind, lType, rType)
				? lType
				: invalidType;
		if (!isNumericType(lType) || !isNumericType(rType)) return invalidType;
		const base = numericValueType(lType, rType);
		if (isFloatType(base)) return base;
		return unionOf([base, ...numericSafety(node, base, rType).errors]);
	}

	function resolveBitwiseType(node: InfixNode): Type {
		const lType = resolver(node.children[0]);
		const rType = resolver(node.children[1]);
		if (hasUnresolvedType(lType) || hasUnresolvedType(rType))
			return BT.Unknown;
		return bitwiseResultType(node.kind, lType, rType);
	}

	function resolveDefType(node: NodeMap['def']): Type | undefined {
		const sym = node.symbol;
		if (sym.type) return sym.type;
		if (resolving.has(sym)) return undefined;
		resolving.add(sym);
		const declared = node.type ? resolveType(node.type) : undefined;
		const value = resolveType(node.value);
		resolving.delete(sym);
		let t = value ?? declared;
		if (
			declared && t !== declared &&
			(literalFits(node.value, declared) || adoptsRecordType(declared, value))
		)
			t = declared;
		if (!readOnly && t && !hasUnresolvedType(t)) sym.type = t;
		return t;
	}

	const inferringReturn = new Set<Symbol>();

	function pipeOwnerSources(source: Node): Node[] {
		const node = collapsedValue(source);
		if (node.kind === '?') {
			const yes = pipeOwnerSources(node.children[1]);
			return node.children[2] ? yes.concat(pipeOwnerSources(node.children[2])) : yes;
		}
		if (node.kind === '??') {
			const [left, right] = node.children;
			const result = classifyEmission(resolver(left));
			if (result.cardinality === 'zero') return pipeOwnerSources(right);
			const values = pipeOwnerSources(left);
			return result.mayEmitVoid ? values.concat(pipeOwnerSources(right)) : values;
		}
		if (node.kind !== '->') return [node];
		let carrier: Node = node.children[0];
		let values = pipeOwnerSources(carrier);
		for (let i = 1; i < node.children.length; i++) {
			const stage = node.children[i];
			if (stage?.kind !== 'call') continue;
			const call = threadCall(stage, carrier, i === 1);
			const emission = callEmissionType(call);
			if (!emission) continue;
			const result = classifyEmission(emission);
			if (result.cardinality === 'zero') continue;
			values = result.mayEmitVoid ? values.concat(call) : [call];
			carrier = call;
		}
		return values;
	}

	function callEmissionType(node: NodeMap['call']): EmissionShape | undefined {
		const callee = node.children[0];
		if (callee.kind === 'typeident' && callee.symbol.type.kind === 'type' && callee.symbol.type.family === 'data')
			return fixedEmissionShape([callee.symbol.type]);
		if (callee.kind === 'typeident' && isNumericType(callee.symbol.type)) {
			const type = callReturnType(node);
			if (type) return fixedEmissionShape([type]);
		}
		const fn = resolveFunctionType(callee);
		if (!fn) return undefined;
		const args = callArgumentTypes(fn, node.children[1]);
		const target = selectOverload(fn.overloads ?? [], args) ?? fn;
		return specializedCallEmission(target, args);
	}

	function specializedCallEmission(
		fn: SymbolMap['function'],
		argTypes: Type[],
	): EmissionShape | undefined {
		let emission = fn.emissionType;
		if (!emission && fn.returnTypes && !fn.returnVariants)
			emission = fixedEmissionType(fn.returnTypes, fn.returnOwnerships);
		if (emission?.family !== 'emission') {
			if (fn.returnVariants) return undefined;
			const scalar = fn.returnType ?? BT.Void;
			const specialized = substituteFunctionReturn(scalar, fn, argTypes);
			if (!knownEmissionType(specialized)) return undefined;
			return specialized.kind === 'type' && specialized.family === 'void'
				? fixedEmissionShape([])
				: fixedEmissionShape([specialized]);
		}
		const specialized = substituteFunctionReturn(
			emission,
			fn,
			argTypes,
		);
		if (specialized.kind !== 'type' || specialized.family !== 'emission')
			return undefined;
		return knownEmission(specialized) ? specialized : undefined;
	}

	function stageEmissionType(stage: Node, stream = false): EmissionShape | undefined {
		if (stream && stage.kind === 'fn' && !stage.returnType && !stage.returnTypes && !stage.returnVariants)
			return inferFnEmission(stage, true, streamInputs);
		if (stage.kind === '|') {
			const left = stageEmissionType(stage.children[0]);
			const right = stageEmissionType(stage.children[1]);
			return left && right
				? mergeAlternativeEmissions(left, right)
				: undefined;
		}
		const fn = resolveFunctionType(stage);
		if (!fn) return undefined;
		if (fn.emissionType?.family === 'emission') return fn.emissionType;
		if (fn.returnTypes && !fn.returnVariants)
			return fixedEmissionShape(fn.returnTypes, fn.returnOwnerships);
		return stage.kind === 'fn'
			? inferFnEmission(stage, true)
			: undefined;
	}

	function pipeEmissionType(node: NodeMap['>>']): EmissionShape | undefined {
		const source = node.children[0];
		if (!source) return fixedEmissionShape([]);
		let emission =
			source.kind === 'loop'
				? restEmissionShape([], [], BT.Int32)
				: valueEmissionType(source);
		if (!emission) return undefined;
		for (let i = 1; i < node.children.length; i++) {
			const stage = node.children[i];
			if (!stage) continue;
			const output = stageEmissionType(stage);
			if (!output) return undefined;
			const applied = applyRepeatedEmission(emission, output);
			if (!applied) return undefined;
			emission = applied;
		}
		return knownEmission(emission) ? emission : undefined;
	}

	function conditionalEmissionType(
		node: NodeMap['?'],
		contextual: boolean,
	): EmissionShape | undefined {
		const truthy = node.children[1];
		const falsy = node.children[2];
		if (truthy.kind === 'break' || truthy.kind === 'done')
			return falsy
				? valueEmissionType(falsy, contextual)
				: fixedEmissionShape([]);
		if (falsy?.kind === 'break' || falsy?.kind === 'done')
			return valueEmissionType(truthy, contextual);
		if (!falsy) return undefined;
		const left = valueEmissionType(truthy, contextual);
		const right = valueEmissionType(falsy, contextual);
		return left && right
			? mergeAlternativeEmissions(left, right)
			: undefined;
	}

	function fallbackEmissionType(
		node: NodeMap['??'],
		contextual: boolean,
	): EmissionShape | undefined {
		const left = valueEmissionType(node.children[0], contextual);
		const right = valueEmissionType(node.children[1], contextual);
		if (!left || !right) return undefined;
		if (left.elements.length === 0 && !left.rest) return right;
		if (left.elements.length === 1 && !left.rest) {
			const first = left.elements[0];
			if (first?.kind !== 'type' || first.family !== 'union') return left;
			const members = first.members.filter(
				member => member.kind !== 'type' || member.family !== 'void',
			);
			if (members.length === first.members.length) return left;
			return mergeAlternativeEmissions(
				fixedEmissionShape([unionOf(members)]),
				right,
			);
		}
		return mergeAlternativeEmissions(left, right);
	}

	function valueEmissionType(
		node: Node,
		contextual = false,
	): EmissionShape | undefined {
		if (node.kind === '??') return fallbackEmissionType(node, contextual);
		if (node.kind === ',') {
			const parts: EmissionShape[] = [];
			for (const child of node.children) {
				const emissions = valueEmissionType(child, contextual);
				if (!emissions) return undefined;
				parts.push(emissions);
			}
			return concatEmissionList(parts);
		}
		if (node.kind === '?') return conditionalEmissionType(node, contextual);
		if (node.kind === 'call') return callEmissionType(node);
		if (node.kind === '>>') return pipeEmissionType(node);
		if (node.kind === '->') {
			const type = resolveThread(node)?.type ?? BT.Unknown;
			return type.kind === 'type' && type.family === 'void'
				? fixedEmissionShape([])
				: fixedEmissionShape([type]);
		}
		const type = contextual ? resolver(node) : resolveType(node);
		if (!knownEmissionType(type)) return undefined;
		if (type.kind === 'type' && type.family === 'void')
			return fixedEmissionShape([]);
		return fixedEmissionShape([type]);
	}

	function streamInputs(value: Node): Type[] {
		switch (value.kind) {
			case 'break': case 'done': return [];
			case '(': return streamInputs(value.children[0]);
			case ',': case '??': return value.children.flatMap(streamInputs);
			case '?': {
				const [, yes, no] = value.children;
				return no ? [...streamInputs(yes), ...streamInputs(no)] : streamInputs(yes);
			}
			default: break;
		}
		const emission = value.kind === 'fn'
			? stageEmissionType(value, true)
			: valueEmissionType(value, true);
		return emission ? emissionElements(emission) : [resolver(value)];
	}

	function inferFnEmission(
		node: NodeMap['fn'],
		contextual = false,
		inputs?: (value: Node) => Type[],
	): EmissionShape | undefined {
		const stmts = node.statements ?? [];
		if (!stmts.length) return fixedEmissionShape([]);
		const parts: EmissionShape[] = [];
		for (const statement of stmts) {
			if (statement.kind === 'done' || statement.kind === 'break') break;
			if (statement.kind !== 'next') continue;
			const value = statement.children?.[0];
			if (!value) continue;
			const emissions = inputs ? fixedEmissionShape(inputs(value)) : valueEmissionType(value, contextual);
			if (!emissions) return undefined;
			parts.push(emissions);
		}
		return concatEmissionList(parts);
	}

	function resolveDeclaredFnOutputs(node: NodeMap['fn']): void {
		const sym = node.symbol;
		if (!sym.returnVariants && node.returnVariants)
			sym.returnVariants = node.returnVariants.map(variant =>
				variant.map(resolver),
			);
		if (!sym.returnTypes && node.returnTypes) {
			sym.returnTypes = node.returnTypes.map(resolver);
			const rest = node.returnRestType
				? resolver(node.returnRestType)
				: undefined;
			sym.emissionType = rest
				? restEmissionType(
						sym.returnTypes,
						sym.returnOwnerships ?? [],
						rest,
						node.returnRestOwnership,
					)
				: fixedEmissionType(sym.returnTypes, sym.returnOwnerships);
		}
		if (sym.returnTypes || !node.returnType) return;
		const type = resolver(node.returnType);
		if (type.kind === 'type' && type.family === 'emission') {
			sym.emissionType = type;
			sym.returnTypes = type.elements;
			sym.returnOwnerships = type.ownerships;
			sym.returnOwnership = type.ownerships[0] ?? sym.returnOwnership;
			return;
		}
		sym.returnTypes = type.kind === 'type' && type.family === 'void' ? [] : [type];
		sym.emissionType = fixedEmissionType(
			sym.returnTypes,
			sym.returnTypes.map(() => sym.returnOwnership ?? 'borrow'),
		);
	}

	function inferFnElementReturn(node: NodeMap['fn']): void {
		if (node.symbol.returnType) return;
		const statements = node.statements ?? [];
		for (let i = 0; i < statements.length - 1; i++)
			if (statements[i]?.kind === 'next') return;
		const tail = statements[statements.length - 1];
		if (!tail) return;
		const value = tail.kind === 'next' ? tail.children?.[0] : tail;
		if (
			!value ||
			value.kind === 'def' ||
			value.kind === '=' ||
			value.kind === 'break' ||
			value.kind === 'done' ||
			value.kind === '>>'
		)
			return;
		const emission = valueEmissionType(value, true);
		if (emission?.rest || (emission?.elements.length ?? 0) > 1) {
			node.symbol.returnType = BT.Void;
			return;
		}
		const type = resolver(value);
		if (type.kind === 'type') node.symbol.returnType = type;
	}

	function resolveFnType(node: NodeMap['fn']): Type {
		const sym = node.symbol;
		if (readOnly) return sym;
		resolveDeclaredFnOutputs(node);
		if (node.parameters?.length) node.parameters.forEach(resolver);
		if (
			!sym.emissionType &&
			!sym.returnTypes &&
			!sym.returnVariants &&
			!node.returnType &&
			!node.returnTypes &&
			!node.returnVariants &&
			!inferringReturn.has(sym)
		) {
			inferringReturn.add(sym);
			try {
				const inferred = inferFnEmission(node, true);
				if (inferred) {
					sym.emissionType = inferred;
					if (!inferred.rest) {
						sym.returnTypes = inferred.elements;
						sym.returnOwnerships = inferred.ownerships;
					}
				}
			} finally {
				inferringReturn.delete(sym);
			}
		}
		setFnElementReturn(node);
		return sym;
	}

	function resolveParameterType(node: NodeMap['parameter']): Type | undefined {
		if (node.symbol.type) return node.symbol.type;
		if (node.type) {
			const t = resolver(node.type);
			if (!readOnly) node.symbol.type = t;
			return t;
		}
	}

	function resolvePropdefType(node: NodeMap['propdef']): Type {
		if (node.symbol.type) return node.symbol.type;
		const t = node.value ? resolver(node.value) : BT.Unknown;
		if (!readOnly && !hasUnresolvedType(t)) node.symbol.type = t;
		return t;
	}

	function resolveType(node: Node): Type | undefined {
		const literal = literalType(node);
		if (literal) return literal;
		switch (node.kind) {
			case 'def':
				return resolveDefType(node);
			case 'ident': {
				const sym = node.symbol;
				if (sym.kind === 'function') return sym;
				if (!sym.type && sym.definition?.kind === 'def')
					return resolveType(sym.definition);
				return sym.type;
			}
			case 'typeident':
				return node.symbol.type;
			case 'call':
				return callReturnType(node);
			case 'negate': {
				const type = resolver(node.children[0]);
				if (isFloatType(type)) return type;
				if (!isIntType(type)) return BT.Unknown;
				return isInt64Type(type) ? BT.Int64 : BT.Int32;
			}
			case 'loop':
				return BT.Int32;
			case 'parameter':
				return resolveParameterType(node);
			case 'fn':
				return resolveFnType(node);
			case 'data':
				return resolveDataType(node);
			case '.':
				return resolveMemberType(node);
			case '-':
			case '+':
			case '/':
			case '*':
			case '%':
				return resolveNumericOp(node);
			case '<=':
			case '>=':
			case '<':
			case '>':
			case '==':
			case '!=':
			case '!':
			case '&&':
			case '||':
				return BT.Bool;
			case '?':
				return conditionalType(node, resolver);
			case '??':
				return fallbackResultType(
					resolver(node.children[0]),
					resolver(node.children[1]),
				);
			case '>>':
				return resolvePipeType(node);
			case '->':
				return resolveThread(node)?.type ?? BT.Unknown;
			case '~': {
				const operand = resolver(node.children[0]);
				return isIntType(operand) ? operand : BT.Unknown;
			}
			case '&':
			case '^':
			case '<:':
			case ':>':
				return resolveBitwiseType(node);
			case '|': {
				const lt = resolver(node.children[0]);
				const rt = resolver(node.children[1]);
				if (isNumericType(lt) && isNumericType(rt))
					return numericResultType(lt, rt) ?? BT.Int32;
				return resolveDispatchType(node);
			}
			case 'propdef':
				return resolvePropdefType(node);
			default:
				return BT.Unknown;
		}
	}

	function resolveMemberType(node: NodeMap['.'], resolve: (node: Node) => Type = resolver, declared = true): Type {
		const left = node.children[0];
		const right = node.children[1];
		if (declared && right.kind === 'ident') {
			const sym = right.symbol;
			if (sym.kind === 'function') return sym;
			if (sym.kind === 'variable' && sym.type) return sym.type;
		}
		const lt = resolve(left);
		if (lt.kind === 'type' && lt.family === 'data') {
			let key: string | undefined;
			if (right.kind === 'number') key = dataMemberKeys(lt.members)[Number(right.value)];
			else if (right.kind === 'ident') key = right.symbol.name;
			const m = key !== undefined && !isOpaqueSlot(key) ? lt.members[key] : undefined;
			if (m?.kind === 'variable' && m.type) return m.type;
		}
		return BT.Unknown;
	}

	function pipeStageInput(kids: readonly Node[]) {
		const source = kids[0];
		let input = source && resolver(source);
		for (let i = 1; i < kids.length - 1; i++) {
			const stage = kids[i];
			if (!stage) continue;
			input = input && (stage.kind === 'ident' || stage.kind === '.')
				? resolveFunctionStageReturn(stage, input) ?? resolver(stage)
				: resolver(stage);
		}
		return input;
	}

	function resolvePipeType(node: NodeMap['>>']): Type {
		const kids = node.children;
		const last = kids[kids.length - 1];
		if (!last) return BT.Unknown;
		if (last.kind === 'fn') {
			const ft = resolveFnType(last);
			if (ft.kind === 'function' && ft.returnType) return ft.returnType;
			const tail = last.statements?.[last.statements.length - 1];
			return tail ? resolver(tail) : BT.Unknown;
		}
		if (last.kind === 'ident' || last.kind === '.') {
			const input = pipeStageInput(kids);
			const specialized = input && resolveFunctionStageReturn(last, input);
			if (specialized) return specialized;
			if (last.kind === 'ident') return resolveReturnType(last) ?? resolver(last);
			const t = resolveMemberType(last);
			return t.kind === 'function' ? (t.returnType ?? BT.Void) : t;
		}
		if (last.kind === '|') {
			// A `|`-dispatch stage emits the union of its arms' returns; each
			// arm's `$` is its declared (matched) variant type.
			const rets: Type[] = [];
			const walk = (n: Node): void => {
				if (n.kind === '|') {
					walk(n.children[0]);
					walk(n.children[1]);
					return;
				}
				if (n.kind !== 'fn') {
					rets.push(resolver(n));
					return;
				}
				const body = n.statements?.find(item => item.kind === 'next')?.children?.[0];
				if (!body) {
					rets.push(BT.Void);
					return;
				}
				const ptype = n.parameters?.[0]?.type;
				if (ptype?.kind === 'typeident')
					annotateDollar(body, ptype.symbol.type);
				rets.push(resolver(body));
			};
			walk(last);
			return unionOf(rets);
		}
		return resolver(last);
	}

	function resolveThread(node: NodeMap['->']): { type: Type; carrier: Node } | undefined {
		let carrier: Node = node.children[0];
		let carrierType: Type | undefined =
			carrier.kind === ',' ? undefined : resolver(carrier);
		for (let i = 1; i < node.children.length; i++) {
			const stage = node.children[i];
			if (!stage || stage.kind !== 'call') continue;
			const call = threadCall(stage, carrier, i === 1);
			const emission = callEmissionType(call);
			if (!emission) return;
			const classification = classifyEmission(emission);
			if (classification.cardinality === 'many') return;
			if (classification.cardinality === 'zero') {
				if (!carrierType) return;
				continue;
			}
			const output = callReturnType(call) ?? BT.Unknown;
			carrierType =
				classification.mayEmitVoid && carrierType
					? fallbackResultType(output, carrierType)
					: output;
			carrier = call;
			setNodeType(carrier, carrierType);
		}
		return { type: carrierType ?? BT.Unknown, carrier };
	}

	function resolveDispatchType(node: NodeMap['|']): Type {
		const arms = dispatchArms(node);
		if (!arms) return BT.Unknown;
		const overloads: SymbolMap['function'][] = [];
		for (const a of arms) {
			if (a.kind === 'ident') {
				const d = a.symbol.definition;
				const fs =
					a.symbol.kind === 'function'
						? a.symbol
						: d?.kind === 'def' && d.value.kind === 'fn'
							? resolveFnType(d.value)
							: undefined;
				if (fs?.kind === 'function') overloads.push(fs);
				continue;
			}
			if (a.kind !== 'fn') continue;
			const t = resolveFnType(a);
			if (t.kind === 'function') overloads.push(t);
		}
		if (overloads.length !== arms.length) return BT.Unknown;
		return {
			kind: 'function',
			flags: 0,
			name: '__dispatch',
			returnType: unionOf(overloads.map(o => o.returnType ?? BT.Void)),
			returnTypes: overloads[0]?.returnTypes,
			overloads,
		};
	}

	function resolver(node: Node): Type {
		const cached = nodeTypes.get(node);
		if (cached) return cached;
		const t = reduceType(resolveType(node) ?? BT.Unknown, typeArguments);
		// Don't cache an unresolved result: the walkPipes pre-pass may resolve an
		// expression whose referenced defs aren't typed yet; caching Unknown would
		// poison the later check pass. Re-resolving Unknown is idempotent.
		if (!hasUnresolvedType(t)) nodeTypes.set(node, t);
		return t;
	}

	function annotateDollar(node: Node, type: Type, input?: Node): void {
		if (node.kind === '$') {
			if (input) pipeInputs.set(node, input);
			nodeTypes.set(node, type);
			return;
		}
		if (node.kind === 'fn') return;
		const kids = childNodes(node);
		for (let i = 0; i < kids.length; i++) {
			const k = kids[i];
			if (k) annotateDollar(k, type, input);
		}
	}

	function valueType(node: Node): Type | undefined {
		if (node.kind === 'string') {
			const v = text(node).slice(1, -1);
			return {
				kind: 'type',
				flags: 0,
				family: 'literal',
				name: `'${v}'`,
				size: 0,
				value: v,
			};
		}
		return resolveType(node);
	}

	function getListTypes(node: NodeMap[',']) {
		return node.children.map(resolver);
	}

	function reduceDataMembers(
		data: Extract<ResolvedType, { family: 'data' }>,
		bindings: Map<string, Type>,
		depth: number,
	): Type {
		let changed = false;
		const generic = data.generic && {
			declaration: data.generic.declaration,
			args: data.generic.args.map(arg => {
				const type = reduceType(arg, bindings, depth + 1);
				if (type !== arg) changed = true;
				return type;
			}),
		};
		const members: Record<string, Symbol> = {};
		const reduced: Type[] = [];
		let labeled = false;
		for (const key of Object.keys(data.members)) {
			const field = data.members[key];
			if (!field?.type) continue;
			const type = reduceType(field.type, bindings, depth + 1);
			if (isVoidType(type)) {
				changed = true;
				continue;
			}
			if (type !== field.type) changed = true;
			labeled ||= Number.isNaN(Number(key));
			members[key] = field.kind === 'variable' && type !== field.type
				? { ...field, type } : field;
			reduced.push(type);
		}
		if (!changed) return data;
		if (!reduced.length) return BT.Void;
		if (labeled) return { ...data, members, generic };
		const first = reduced[0];
		if (reduced.length === 1 && first) return first;
		return dataTypeOf(reduced);
	}

	// Reduce a type under type-variable bindings: substitute bound vars, evaluate
	// applications. Identity for ordinary types when there is nothing to do.
	function reduceType(t: Type, bindings = typeArguments, depth = 0): Type {
		if (t.kind !== 'type') return t;
		if (depth > MAX_REDUCE) return BT.Unknown;
		if (t.application) return reduceApply(t, bindings, depth);
		if (t.family === 'unknown' && t.name) {
			const bound = bindings.get(t.name);
			if (bound) return bound;
		}
		if (!bindings.size && !someType(t, type => !!type.application)) return t;
		if (t.family === 'union')
			return unionOf(t.members.map(m => reduceType(m, bindings, depth + 1)));
		if (t.family === 'emission')
			return {
				...t,
				elements: t.elements.map(element =>
					reduceType(element, bindings, depth + 1),
				),
				rest: t.rest ? reduceType(t.rest, bindings, depth + 1) : undefined,
			};
		if (t.family === 'buffer') {
			const e = reduceType(t.elem, bindings, depth + 1);
			return e === t.elem ? t : { ...t, elem: e };
		}
		if (t.family === 'vector') {
			const e = reduceType(t.elem, bindings, depth + 1);
			return e === t.elem ? t : vectorTypeOf(e);
		}
		if (t.family === 'data') return reduceDataMembers(t, bindings, depth);
		return t;
	}

	function reduceApply(
		appSym: Type,
		bindings: Map<string, Type>,
		depth: number,
	): Type {
		const app = appSym.application;
		if (!app || depth > MAX_REDUCE) return BT.Unknown;
		const fn = app.fn;
		const chain = fn.definition;
		const argTypes = app.argNodes.map(n =>
			reduceType(resolveType(n) ?? BT.Unknown, bindings, depth + 1),
		);
		if (!chain || chain.kind !== '>>') return BT.Unknown;
		const inner = new Map<string, Type>();
		(fn.typeParams ?? []).forEach((p, i) => {
			if (p.name && argTypes[i]) inner.set(p.name, argTypes[i]);
		});
		return reduceChain(chain, inner, depth + 1);
	}

	function reduceChain(
		chain: NodeMap['>>'],
		bindings: Map<string, Type>,
		depth: number,
	): Type {
		const kids = chain.children;
		const head = kids[0];
		let input = reduceType(
			(head && resolveType(head)) || BT.Unknown,
			bindings,
			depth + 1,
		);
		for (let i = 1; i < kids.length; i++) {
			const stage = kids[i];
			if (!stage || stage.kind !== 'fn') continue;
			const out = applyStage(stage, input, bindings, depth + 1);
			if (out === undefined)
				// Indeterminate when the input is an unresolved type param (e.g.
				// reducing a generic template's declared return); only a concrete
				// No match collapses to Void.
				return input.kind === 'type' && input.family === 'unknown'
					? BT.Unknown
					: BT.Void;
			input = out;
		}
		return input;
	}

	function applyStage(
		stage: NodeMap['fn'],
		input: Type,
		bindings: Map<string, Type>,
		depth: number,
	): Type | undefined {
		const local = new Map(bindings);
		const pattern = stage.parameters?.[0]?.type;
		if (pattern?.kind === 'data') {
			const inner = pattern.children[0];
			const slots = inner?.kind === ',' ? inner.children : inner ? [inner] : [];
			const names = slots.map(s =>
				s.kind === 'parameter' ? s.symbol.name : undefined,
			);
			let cur = input;
			for (let i = 0; i < names.length; i++) {
				const name = names[i];
				if (i === names.length - 1) {
					if (name) local.set(name, cur);
					break;
				}
				const hr = headRestOf(cur);
				if (!hr) return undefined; // input doesn't match the pattern
				if (name) local.set(name, hr.head);
				cur = hr.rest;
			}
		}
		const body = stage.statements?.[0];
		if (!body) return BT.Void;
		return reduceType(resolveType(body) ?? BT.Unknown, local, depth + 1);
	}

	return {
		setNodeType,
		isInvalidType,
		hasUnresolvedType,
		pipeInput,
		annotateStage,
		valueEmissionType,
		fold,
		knownInt,
		fieldKey,
		initializer,
		explicitThread,
		literalFits,
		branchesFit,
		typeToStr,
		effectiveCallFunction,
		resolveFunctionType,
		resolveFunctionStageReturn,
		stageEmissionType,
		streamInputs,
		callEmissionType,
		specializedCallEmission,
		threadCall, pipeOwnerSources,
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
		someType,
		refsAny,
		canAssign,
		incompatibleField,
		specializeRecordFields,
		sameElementStorage,
		sameType,
		isVectorArithmetic,
		valueType,
		isUnusedValue,
		unusedValueMessage,
		unionOf,
		fallbackResultType,
		getListTypes,
		callTypeBindings,
		functionTypeParameters,
		selectOverload,
		pipeArgumentTypes, selectPipeOverload, stageArguments,
		reduceType,
		isKnownNonZeroNumber,
		scalarCtorType,
		bufferCtorType,
		numericValueType,
		returnedArgumentIndices,
		returnedArguments,
		borrowOrigins,
		borrowBindingOrigins,
		borrowLastUses,
		callArgumentTypes,
		selectCallFunction, selectBoundOverload,
		resolveCallReturn,
	};
}

export function reduceType(type: Type, bindings: Map<string, Type>, depth = 0): Type {
	return createSemanticContext().reduceType(type, bindings, depth);
}

export function streamInlineCandidate(fn: NodeMap['fn']): boolean {
	const statements = fn.statements ?? [];
	const tail = statements[statements.length - 1];
	if (tail?.kind !== 'next' || !tail.children?.[0]) return false;
	for (let i = 0; i < statements.length - 1; i++) {
		const statement = statements[i];
		if (statement?.kind !== 'def' && statement?.kind !== '=') return false;
	}
	return true;
}
