import { astDispatchArms, CompilerError, createSpecializations, isResourceHost, text } from '@cxl/gbc.sdk';
import type { CheckedCall, CheckedProgram, CheckedStage, NumericOperationFacts } from '@cxl/gbc.sdk';
import { checkHostVectorSignature } from './checker.js';
import { decodeEscapes } from './literals.js';
import { createCtorLookup, createOwnershipAnalysis } from './ownership.js';
import { childNodes } from './node.js';
import type { CompilerAstContext, Node, NodeMap } from './node.js';
import { movedPipeBuffer, argumentNodes, bindCallArguments, carriedPipeArguments, conditionalType, positionalTuple, numericConversion, numericOperands, numericOperation, createSemanticContext, dataItems, dataMemberValue, dispatchArgType, isUnaryCatchAll, itemValue, lengthEffects, literalType, mergeValueTypes, staticLength, streamInlineCandidate } from './semantic.js';
import { createSpecializationEnvironment, createSpecializationKey, specializeType } from './specialization.js';
import type { SpecializationEnvironment } from './specialization.js';
import { BaseTypes, Flags, hasHandle, OriginIntrinsic, StackIntrinsic, bitwiseResultType, classifyEmission, fixedEmissionType, isFloatType, isHeapType, isInt64Type, isIntType, isNumericType, isVectorType, restEmissionType } from './symbol-table.js';
import type { ResolvedType, Symbol, SymbolMap, Type } from './symbol-table.js';

function isFileHost(name: string | undefined): name is NonNullable<CheckedCall<Node>['file']> {
	return name === 'readFileHost' || name === 'writeFileHost';
}

function isClockHost(name: string | undefined): name is NonNullable<CheckedCall<Node>['clock']> {
	return name === 'monotonicHost' || name === 'wallHost';
}

function isProcessHost(name: string | undefined): name is NonNullable<CheckedCall<Node>['process']> {
	return name === 'argumentCountHost' || name === 'argumentHost' || name === 'environmentHost' || name === 'processString';
}

function isByteHost(name: string | undefined): name is NonNullable<CheckedCall<Node>['stream']> {
	return name === 'randomHost' || name === 'stdinHost' || name === 'stdoutHost' || name === 'stderrHost';
}

export type BackendNodeMap = {
	[K in keyof NodeMap]: NodeMap[K] extends { symbol: infer S } ? Omit<Readonly<NodeMap[K]>, 'symbol'> & { readonly symbol: Readonly<S> } : Readonly<NodeMap[K]>;
};
export type BackendNode = BackendNodeMap[keyof BackendNodeMap];

type ResolutionContext = Pick<ReturnType<typeof createSemanticContext>,
	| 'reduceType' | 'selectOverload' | 'sameType' | 'canAssign' | 'sameElementStorage'
	| 'scalarCtorType' | 'bufferCtorType' | 'resolveMemberType'
	| 'numericValueType' | 'resolveCallReturn' | 'callArgumentTypes'
	| 'pipeOwnerSources' | 'pipeArgumentTypes' | 'selectPipeOverload' | 'threadCall' | 'fallbackResultType'
	| 'callTypeBindings' | 'functionTypeParameters' | 'resolver' | 'selectCallFunction' | 'selectBoundOverload' | 'returnedArguments' | 'borrowOrigins' | 'borrowBindingOrigins' | 'borrowLastUses'
>;

export interface ExpressionContext {
	readonly environment: SpecializationEnvironment;
	readonly inputType?: Type;
	readonly symbols?: ReadonlyMap<Symbol, Type>;
	readonly templates?: ReadonlyMap<Symbol, NodeMap['fn']>;
}

export interface PreparedProgram {
	readonly root: Readonly<Node>;
	readonly linkedRoot: Readonly<Node>;
	readonly createContext: () => ReturnType<typeof createPreparationContext>;
}

export type ProgramInput = { root: Node; prepared?: never } | { root?: never; prepared: PreparedProgram };

export function preparedInput(input: ProgramInput): PreparedProgram {
	return input.prepared ?? prepareProgram(input.root);
}

export type ThreadResolution = {
	readonly target?: Readonly<SymbolMap['function']>;
	readonly output: Type;
	readonly classification: ReturnType<typeof classifyEmission>;
};

type ThreadOperation =
	| { readonly kind: 'bind'; readonly expression: Node; readonly reference: NodeMap['ident']; readonly type: Type }
	| { readonly kind: 'call'; readonly call: NodeMap['call'] };

export interface ThreadPlan {
	readonly operations: readonly ThreadOperation[];
	readonly result: Node;
	readonly type: Type;
}

export function prepareProgram(root: Node, definitions: readonly Node[] = []): PreparedProgram {
	const linkedRoot = root.kind === 'root' && definitions.length ? { ...root, children: [...definitions, ...root.children] } : root;
	return { root, linkedRoot, createContext: () => createPreparationContext(linkedRoot) };
}

function createPreparationContext(linkedRoot: Node, semantic: ResolutionContext = createSemanticContext(true)) {
	const constructors = createCtorLookup(linkedRoot);
	const hasNumericArm = (resolve: (node: Node) => Type) => constructors.hasNumericArm(semantic, resolve);
	const { threadCall, fallbackResultType, reduceType, callTypeBindings, resolveCallReturn } = semantic;

	function typeOf(symbol: Readonly<Symbol>, environment: SpecializationEnvironment): Type {
		if (!environment.parent) return environment.types.get(symbol) ?? symbol.type ?? BaseTypes.Unknown;
		for (let scope: SpecializationEnvironment | undefined = environment; scope; scope = scope.parent) {
			const type = scope.types.get(symbol);
			if (type) return type;
		}
		return specializeType(symbol.type ?? BaseTypes.Unknown, environment.typeArguments, reduceType);
	}

	function emissionType(fn: Readonly<SymbolMap['function']>, bindings: Map<string, Type>) {
		const emission = fn.emissionType;
		if (emission?.family !== 'emission') return;
		if (!bindings.size) return emission;
		return {
			...emission,
			elements: emission.elements.map(type => specializeType(type, bindings, reduceType)),
			rest: emission.rest ? specializeType(emission.rest, bindings, reduceType) : undefined,
		};
	}

	function concreteType(value: Type, bindings: Map<string, Type>): Type {
		let type = specializeType(value, bindings, reduceType);
		if (type.kind === 'type' && (type.application || type.family === 'unknown')) {
			const reduced = reduceType(type, bindings);
			if (reduced.kind === 'type' && reduced.family !== 'unknown') type = reduced;
		}
		return type;
	}

	function functionResult(fn: Readonly<SymbolMap['function']>, bindings: Map<string, Type>, fallback: Type = BaseTypes.Unknown) {
		return { type: concreteType(fn.returnType ?? fallback, bindings), emission: emissionType(fn, bindings) };
	}

	function resolveThreadCall(
		call: NodeMap['call'],
		resolveFunction: (node: Node) => SymbolMap['function'] | undefined,
		resolveType: (node: Node) => Type,
		select: ResolutionContext['selectOverload'],
		environment: SpecializationEnvironment,
	): ThreadResolution | undefined {
		const callee = call.children[0];
		const declared = callee.kind === 'typeident'
			? constructors.findCallArm(typeOf(callee.symbol, environment), call.children[1], semantic, resolveType)?.symbol
			: resolveFunction(callee);
		if (!declared && callee.kind === 'typeident' && isNumericType(typeOf(callee.symbol, environment))) {
			const output = resolveType(call);
			return { output, classification: classifyEmission(fixedEmissionType([output])) };
		}
		if (!declared) return;
		const target = semantic.selectCallFunction(declared, call.children[1], resolveType, select) ?? declared;
		const argTypes = semantic.callArgumentTypes(target, call.children[1], resolveType);
		const specialized = emissionType(target, callTypeBindings(target, argTypes));
		const inferred = resolveCallReturn(target, argTypes, select, target.typeParams) ?? target.returnType ?? BaseTypes.Void;
		const output = inferred.kind === 'type' && inferred.family === 'unknown' ? reduceType(inferred, environment.typeArguments) : inferred;
		const emission = specialized ?? (output.kind === 'type' && output.family === 'void' ? fixedEmissionType([]) : fixedEmissionType([output]));
		return { target, classification: classifyEmission(emission), output: specialized?.elements[0] ?? output };
	}

	function needsCarrierBinding(stage: NodeMap['call'], resolved: ThreadResolution, type: Type) {
		const { cardinality, mayEmitVoid } = resolved.classification;
		return cardinality === 'zero' || mayEmitVoid ||
			(!!stage.children[1] && !resolved.target?.parameters && type.kind === 'type' && type.family === 'unknown');
	}

	function prepareThread(
		node: NodeMap['->'],
		resolveType: (node: Node) => Type,
		resolveCall: (call: NodeMap['call']) => ThreadResolution | undefined,
	): ThreadPlan {
		const operations: ThreadOperation[] = [];
		let carrier: Node = node.children[0];
		let type = carrier.kind === ',' ? undefined : resolveType(carrier);
		let materialized = false;
		for (let i = 1; i < node.children.length; i++) {
			const stage = node.children[i];
			if (!stage || stage.kind !== 'call') continue;
			let call = threadCall(stage, carrier, i === 1);
			const resolved = resolveCall(call);
			if (!resolved) throw new CompilerError('Unable to resolve `->` stage', stage);
			const { cardinality, mayEmitVoid } = resolved.classification;
			if (cardinality === 'many') throw new CompilerError('`->` stage emits many values; use `>>` for a stream', stage);
			if (cardinality === 'zero' && !type) throw new CompilerError('`->` cannot retain an argument pack', stage);
			if (type && !materialized && needsCarrierBinding(stage, resolved, type)) {
				const reference: NodeMap['ident'] = {
					...carrier, kind: 'ident',
					symbol: { kind: 'variable', name: '__thread_carrier', flags: 0, type, ownership: 'own' },
				};
				operations.push({ kind: 'bind', expression: carrier, reference, type });
				carrier = reference;
				materialized = true;
				call = threadCall(stage, carrier, false);
			}
			if (cardinality === 'zero') {
				operations.push({ kind: 'call', call });
				continue;
			}
			carrier = mayEmitVoid && type ? { ...stage, kind: '??', children: [call, carrier] } : call;
			type = mayEmitVoid && type ? fallbackResultType(resolved.output, type) : resolved.output;
			materialized = false;
		}
		return { operations, result: carrier, type: type ?? BaseTypes.Unknown };
	}

	function functionTypeOf(symbol: Readonly<Symbol>, environment: SpecializationEnvironment): SymbolMap['function'] | undefined {
		if (symbol.kind === 'function') return symbol;
		const type = typeOf(symbol, environment);
		return type.kind === 'function' ? type : undefined;
	}

	function functionArgument(node: Node, environment: SpecializationEnvironment): SymbolMap['function'] | undefined {
		if (node.kind !== 'ident') return;
		const symbol = node.symbol;
		if (symbol.kind === 'function') return symbol;
		const bound = environment.bindings.get(symbol);
		if (bound) return bound;
		const type = functionTypeOf(symbol, environment);
		if (type) return type;
		const definition = symbol.definition;
		if (definition?.kind === 'def' && definition.value.kind === 'fn') return definition.value.symbol;
	}

	function staticMemberFunction(callee: Node, environment: SpecializationEnvironment): SymbolMap['function'] | undefined {
		if (callee.kind !== '.') return;
		const [receiver, field] = callee.children;
		if (receiver.kind !== 'ident' || field.kind !== 'ident') return;
		const type = typeOf(receiver.symbol, environment);
		if (type.kind !== 'type' || type.family !== 'data') return;
		const member = type.members[field.symbol.name ?? '']?.type;
		return member?.kind === 'function' ? member : undefined;
	}

	function resolveOverload(arms: SymbolMap['function'][], args: Type[], templates?: ExpressionContext['templates'], argumentsFor?: (fn: SymbolMap['function']) => Type[]) {
		return semantic.selectOverload(arms, args.map(dispatchArgType), arm => isUnaryCatchAll(arm, templates?.get(arm)), argumentsFor ? candidate => argumentsFor(candidate).map(dispatchArgType) : undefined);
	}

	function resolvePipeOverload(arms: SymbolMap['function'][], input: Type, templates?: ExpressionContext['templates']) {
		return semantic.selectPipeOverload(arms, input, arm => isUnaryCatchAll(arm, templates?.get(arm)));
	}

	function stageInputType(stage: Node, environment: SpecializationEnvironment): ResolvedType | undefined {
		if (stage.kind !== 'fn' || stage.parameters?.length !== 1) return;
		const parameter = stage.parameters[0];
		if (!parameter) return;
		let type = typeOf(parameter.symbol, environment);
		if (type.kind !== 'type' && parameter.type?.kind === 'typeident') type = typeOf(parameter.type.symbol, environment);
		if (type.kind !== 'type') return;
		if (type.family === 'union' || type.family === 'literal' || (type.family === 'data' && type.name !== '__data') ||
			type.family === 'int' || type.family === 'uint' || type.family === 'float' ||
			type.family === 'bool' || type.family === 'string' || type.family === 'buffer' || type.family === 'vector') return type;
	}

	function flattenPipe(children: Node[]): Node[] {
		return children.flatMap(child => child.kind === '>>' ? flattenPipe(child.children) : [child]);
	}

	function valueFallbackType(left: Type, right: Type): Type {
		return semantic.fallbackResultType(left, right, true);
	}

	function threadResolution(call: NodeMap['call'], context: ExpressionContext) {
		return resolveThreadCall(call, callee => callee.kind === '.' ? staticMemberFunction(callee, context.environment) :
			functionArgument(callee, context.environment),
			child => expressionType(child, context), (arms, args, _catchAll, argumentsFor) => resolveOverload(arms, args, context.templates, argumentsFor), context.environment);
	}

	function inferIdentType(node: NodeMap['ident'], context: ExpressionContext): Type {
		const sym = node.symbol;
		if (sym.kind === 'literal') return typeOf(sym, context.environment);
		if (sym.kind === 'variable' || sym.kind === 'function')
			return context.symbols?.get(sym) ?? typeOf(sym, context.environment);
		return BaseTypes.Unknown;
	}

	function inferTypeConstructorCall(node: NodeMap['call'], context: ExpressionContext): Type {
		const callee = node.children[0];
		if (callee.kind !== 'typeident') return BaseTypes.Unknown;
		const resolve = (child: Node) => expressionType(child, context);
		const arm = callee.symbol.type === BaseTypes.String
			? constructors.findCallArm(callee.symbol.type, node.children[1], semantic, resolve)
			: undefined;
		const buffer = semantic.bufferCtorType(node);
		if (buffer) return concreteType(buffer, context.environment.typeArguments);
		return arm?.symbol.returnType ?? semantic.scalarCtorType(node, resolve, hasNumericArm(resolve)) ?? typeOf(callee.symbol, context.environment);
	}

	function inferCallType(node: NodeMap['call'], context: ExpressionContext): Type {
		const callee = node.children[0];
		if (callee.kind === '.') {
			const sfn = staticMemberFunction(callee, context.environment);
			return sfn
				? inferFunctionReturn(
						sfn,
						semantic.callArgumentTypes(sfn, node.children[1], child => expressionType(child, context)),
						context,
					)
				: BaseTypes.Unknown;
		}
		if (callee.kind === 'typeident') return inferTypeConstructorCall(node, context);
		if (callee.kind !== 'ident') return BaseTypes.Unknown;
		const sym = callee.symbol;
		const bound = context.environment.bindings.get(sym);
		if (bound) return bound.returnType ?? BaseTypes.Void;
		const fnSym = functionTypeOf(sym, context.environment);
		if (!fnSym) return BaseTypes.Unknown;
		const template = context.templates?.get(sym);
		if (!template && !semantic.functionTypeParameters(fnSym).length && !fnSym.overloads?.length && fnSym.returnType)
			return inferFunctionReturn(fnSym, [], context);
		return inferFunctionReturn(
			fnSym,
			semantic.callArgumentTypes(fnSym, node.children[1], child => expressionType(child, context)),
			context,
			template?.typeParameters
				?.map(p => p.symbol.type)
				.filter((t): t is Type => !!t),
		);
	}

	function inferFunctionReturn(
		fnSym: SymbolMap['function'],
		args: Type[],
		context: ExpressionContext,
		templateTypeParams?: Type[],
	): Type {
		const result = resolveCallReturn(fnSym, args, (arms, types) => resolveOverload(arms, types, context.templates), templateTypeParams) ?? BaseTypes.Void;
		return result.kind === 'type' && result.family === 'unknown' ? reduceType(result, context.environment.typeArguments) : result;
	}

	function resolvedStage(stage: Node | undefined, input: Type, context: ExpressionContext) {
		if (!stage) return;
		const fn = stage.kind === 'fn' ? stage.symbol : stage.kind === '.' ? staticMemberFunction(stage, context.environment)
			: functionArgument(stage, context.environment);
		return fn?.overloads ? resolvePipeOverload(fn.overloads, input, context.templates) : fn;
	}

	function stageReturn(stage: Node, input: Type, context: ExpressionContext): Type {
		if (stage.kind === '|') return inferDispatchReturn(stage, input, context);
		if (stage.kind === '.' || stage.kind === 'ident') {
			const fnSym = stage.kind === '.' ? staticMemberFunction(stage, context.environment)
				: functionTypeOf(stage.symbol, context.environment);
			if (fnSym) {
				const target = fnSym.overloads ? resolvePipeOverload(fnSym.overloads, input, context.templates) ?? fnSym : fnSym;
				const template = stage.kind === 'ident' ? context.templates?.get(stage.symbol) : undefined;
				return inferFunctionReturn(target, semantic.pipeArgumentTypes(input, target), context,
					template?.typeParameters?.map(p => p.symbol.type).filter((t): t is Type => !!t));
			}
		}
		if (stage.kind === 'fn') return stage.symbol.returnType ?? BaseTypes.Unknown;
		return BaseTypes.Unknown;
	}

	function inferDispatchReturn(stage: NodeMap['|'], input: Type, context: ExpressionContext): Type {
		let result: Type | undefined;
		const walk = (arm: Node): void => {
			if (arm.kind === '|') {
				walk(arm.children[0]);
				walk(arm.children[1]);
				return;
			}
			const armInput = stageInputType(arm, context.environment) ?? input;
			const armResult = stageReturn(arm, armInput, context);
			result = result ? mergeValueTypes(result, armResult) : armResult;
		};
		walk(stage);
		return result ?? BaseTypes.Unknown;
	}

	function ownsStageResult(node: NodeMap['>>'], context: ExpressionContext) {
		const flat = flattenPipe(node.children);
		const stage = flat.pop();
		if (!stage || !flat.length) return false;
		const input = pipeType(flat, context);
		if (input.kind !== 'type' || input.family !== 'data') return false;
		const target = resolvedStage(stage, input, context);
		return target?.returnOwnership === 'own' && movedPipeBuffer(input, target) >= 0;
	}

	function pipeType(flat: Node[], context: ExpressionContext): Type {
		const first = flat[0];
		if (!first) return BaseTypes.Unknown;
		let output = expressionType(first, context);
		for (let i = 1; i < flat.length; i++) {
			const stage = flat[i];
			if (stage) output = stageReturn(stage, output, context);
		}
		return output;
	}

	function expressionType(node: Node, context: ExpressionContext): Type {
		const literal = literalType(node);
		if (literal) return dispatchArgType(literal);
		switch (node.kind) {
			case '$':
				return context.inputType ?? BaseTypes.Int32;
			case 'ident':
				return inferIdentType(node, context);
			case '+':
			case '-':
			case '*':
			case '/':
			case '%':
				return semantic.numericValueType(expressionType(node.children[0], context), expressionType(node.children[1], context));
			case '|':
			case '&':
			case '^':
			case '<:':
			case ':>': {
				const left = expressionType(node.children[0], context);
				const right = expressionType(node.children[1], context);
				return bitwiseResultType(node.kind, left, right);
			}
			case '~': {
				const operand = expressionType(node.children[0], context);
				return isIntType(operand) ? operand : BaseTypes.Int32;
			}
			case '!':
				return BaseTypes.Bool;
			case 'negate': {
				const t = expressionType(node.children[0], context);
				if (isFloatType(t)) return t;
				return isInt64Type(t) ? BaseTypes.Int64 : BaseTypes.Int32;
			}
			case '==':
			case '!=':
			case '<':
			case '>':
			case '<=':
			case '>=':
				return BaseTypes.Bool;
			case '||':
			case '&&':
				return expressionType(node.children[0], context);
			case '?':
				return conditionalType(node, child => expressionType(child, context));
			case '??':
				return valueFallbackType(
					expressionType(node.children[0], context),
					expressionType(node.children[1], context),
				);
			case '>>':
				return pipeType(flattenPipe(node.children), context);
			case '->':
				return prepareThread(node, child => expressionType(child, context), call => threadResolution(call, context)).type;
			case 'call':
				return inferCallType(node, context);
			case '.': {
				const type = semantic.resolveMemberType(node, child => expressionType(child, context), false);
				return type === BaseTypes.Unknown ? BaseTypes.Int32 : type;
			}
			case 'data': {
				const nominal = nominalOf(node, context.environment);
				if (isTraceComposed(nominal)) return nominal;
				const items = dataItems(node).filter(it => {
					const value = itemValue(it);
					return !(value.kind === 'ident' && value.symbol.kind === 'function');
				});
				const first = items[0];
				if (
					items.length === 1 &&
					first &&
					!(first.kind === 'propdef' && first.label)
				)
					return expressionType(itemValue(first), context);
				const members: Record<string, Symbol> = {};
				items.forEach((it, i) => {
					const key =
						it.kind === 'propdef' && it.label ? text(it.label) : String(i);
					members[key] = {
						kind: 'variable',
						name: key,
						flags: 0,
						type: expressionType(itemValue(it), context),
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
			case 'next': {
				const v = node.children?.[0];
				return v ? expressionType(v, context) : BaseTypes.Void;
			}
			case 'break':
				return BaseTypes.Void;
			default:
				return BaseTypes.Unknown;
		}
	}

	function stampErrorData(node: Node | undefined, expected: Type | undefined, environment: SpecializationEnvironment, originFn?: string): void {
		if (!node || expected?.kind !== 'type') return;
		if (expected.family === 'union') {
			const member = expected.members.find(isTraceComposed);
			if (member) stampErrorData(node, member, environment, originFn);
		} else if (node.kind === 'data' && isTraceComposed(expected)) {
			(environment.annotations ??= new WeakMap()).set(node, { nominal: expected, originFn: originFn ?? originOf(node, environment) });
		} else if (node.kind === 'call') {
			const callee = node.children[0];
			if (callee.kind === 'typeident' && isTraceComposed(typeOf(callee.symbol, environment)) && originFn)
				(environment.annotations ??= new WeakMap()).set(node, { originFn });
		} else if (node.kind === 'next' || node.kind === '?') {
			for (const child of node.kind === '?' ? node.children.slice(1) : childNodes(node))
				stampErrorData(child, expected, environment, originFn);
		}
	}

	function composesTrace(type: Type): boolean {
		return type === BaseTypes.Trace || !!type.components?.some(composesTrace);
	}

	function isTraceComposed(type: Type | undefined): type is Extract<ResolvedType, { family: 'data' }> {
		return type?.kind === 'type' && type.family === 'data' && composesTrace(type);
	}

	function annotation(node: Node, environment: SpecializationEnvironment) {
		for (let scope: SpecializationEnvironment | undefined = environment; scope; scope = scope.parent) {
			const value = scope.annotations?.get(node);
			if (value) return value;
		}
		return undefined;
	}

	function nominalOf(node: NodeMap['data'], environment: SpecializationEnvironment): ResolvedType | undefined {
		return annotation(node, environment)?.nominal ?? node.nominal;
	}

	function originOf(node: NodeMap['call' | 'data'], environment: SpecializationEnvironment): string | undefined {
		return annotation(node, environment)?.originFn ?? node.originFn;
	}

	return {
		createOwnership: (externalExports = false) => createOwnershipAnalysis(linkedRoot, {
			constructors, semantic, typeOf, expressionType, emissionType, nominalOf, threadCall, ownsStageResult,
			threadResolution, staticMemberFunction, resolveOverload,
			returnedArguments: (target, args, context) => semantic.returnedArguments(target, args, node => expressionType(node, context)),
		}, externalExports),
		semantic, hasNumericArm, createEnvironment: createSpecializationEnvironment, typeOf,
		functionResult, concreteType, expressionType, resolvedStage, stageReturn, stageInputType, functionTypeOf, functionArgument, staticMemberFunction, resolveOverload, resolvePipeOverload, threadResolution, valueFallbackType,
		emissionType, threadCall, resolveThreadCall, prepareThread,
		borrowOrigins: (node: Node, context: ExpressionContext) => semantic.borrowOrigins(node, call => threadResolution(call, context)?.target),
		borrowLastUses: (statements: readonly Node[], context: ExpressionContext) => semantic.borrowLastUses(statements, call => threadResolution(call, context)?.target),
		stampErrorData, nominalOf, originOf,
	};
}

function runtimeGlobals(declarations: readonly Node[]) {
	return declarations.flatMap(definition => {
		if (definition.kind !== 'def' || definition.symbol.flags & Flags.Module || definition.value.kind === 'fn' ||
			astDispatchArms<CompilerAstContext>(definition.value)) return [];
		const { value, symbol } = definition;
		const type = symbol.type;
		if ((value.kind === 'data' || value.kind === 'ident') &&
			type?.kind === 'type' && type.family === 'data') {
			const members = Object.values(type.members);
			if (members.length && members.every(member => member.type?.kind === 'function')) return [];
		}
		return [{
			definition,
			initial: value.kind === 'number' || value.kind === 'string' ||
				(value.kind === 'ident' && value.symbol.kind === 'literal' && (typeof value.symbol.value === 'boolean' ||
					(typeof value.symbol.value === 'number' && isFloatType(value.symbol.type ?? BaseTypes.Unknown)))),
		}];
	});
}

type RuntimeGlobal = ReturnType<typeof runtimeGlobals>[number] & { once?: boolean };
const standardGlobalCache = new WeakMap<readonly Node[], {
	runtime: readonly RuntimeGlobal[];
	initial: ReadonlyMap<Symbol, RuntimeGlobal>;
}>();

function standardGlobals(definitions: readonly Node[]) {
	const cached = standardGlobalCache.get(definitions);
	if (cached) return cached;
	const runtime: RuntimeGlobal[] = [];
	const initial = new Map<Symbol, RuntimeGlobal>();
	for (const global of runtimeGlobals(definitions)) {
		const symbol = global.definition.symbol;
		if (global.initial) initial.set(symbol, global);
		else if (isHeapType(symbol.type)) initial.set(symbol, { ...global, once: true });
		else runtime.push(global);
	}
	const result = { runtime, initial };
	standardGlobalCache.set(definitions, result);
	return result;
}

function containsTrace(type: Type): boolean {
	if (type.kind !== 'type') return false;
	return type.family === 'data' ? !!type.members['__trace']
		: type.family === 'union' && type.members.some(containsTrace);
}

function hostEntry(node: NodeMap['def'], semantic: ResolutionContext) {
	checkHostVectorSignature(node);
	const name = node.symbol.name;
	const fn = node.value;
	if (!name || fn.kind !== 'fn' || fn.symbol.overloads?.length ||
		semantic.functionTypeParameters(fn.symbol).length ||
		fn.parameters?.some(parameter => !parameter.type || parameter.symbol.type?.kind === 'function' ||
			parameter.symbol.type?.family === 'union'))
		throw new CompilerError(`"${name}" cannot be exported to the host — generic and dispatch functions have no single wasm signature`, node);
	return { name, node, fn };
}

export function prepareCheckedProgram(
	root: NodeMap['root'],
	output: Symbol | undefined,
	checkedSemantic: ResolutionContext,
	definitions: readonly Node[],
	standardDefinitions: readonly Node[],
	options: {
		readonly standardExternals?: ReadonlySet<Symbol>;
		readonly testMode: boolean;
		readonly debug: boolean;
		readonly hostExports?: readonly NodeMap['def'][];
		readonly sourcePaths?: ReadonlyMap<string, string>;
	},
): CheckedProgram<CompilerAstContext> {
	type Program = CheckedProgram<CompilerAstContext>;
	type Signature = Program['instances'][number]['signature'];
	type Body = Program['main'];
	type InstanceScope = {
		readonly requested: Set<Node>;
		visit?: (node: Node) => Type;
		streamOutput?: Node;
		stream?: readonly Type[];
	};
	const linkedRoot = prepareProgram(root, [...standardDefinitions, ...definitions]).linkedRoot;
	const preparation = createPreparationContext(linkedRoot, checkedSemantic);
	const { semantic } = preparation;
	const resolveCheckedType = semantic.resolver;
	const templates = new Map<Symbol, NodeMap['fn']>();
	const names = new Map<NodeMap['fn'], string>();
	const specializations = createSpecializations<Signature, Body>();
	const noTypeArguments = new Map<string, Type>();
	const noFunctionArguments = new Map<Symbol, SymbolMap['function']>();
	const specializationKey = createSpecializationKey();
	const mainEnvironment = preparation.createEnvironment();
	let analysis: ReturnType<typeof preparation.createOwnership> | undefined;
	const ownership = () => analysis ??= preparation.createOwnership();
	let ownershipInitialized = false;
	const instanceScopes = new Map<string, InstanceScope>();
	const pendingDefaults: { scope: InstanceScope; expression: Node }[] = [];
	const standard = standardGlobals(standardDefinitions);
	const globals = [...standard.runtime, ...runtimeGlobals([...definitions, ...root.children])];
	const usedInitial = new Set<RuntimeGlobal>();
	const entryStatements = root.children.flatMap((node): Node[][] =>
		options.testMode ? node.kind === 'test' ? [node.statements] : []
			: node.kind === 'main' ? [node.statements]
				: node.kind === '=' || node.kind === '>>' ? [[node]] : []);
	const hostExports = options.hostExports?.map(node => hostEntry(node, semantic));
	const exports: { name: string; target: number; node: NodeMap['def'] }[] = [];
	let errorText: number | undefined;
	let float64Text: CheckedCall<Node> | undefined;

	for (const declaration of [...standardDefinitions, ...definitions, ...root.children]) {
		if (declaration.kind !== 'def' && declaration.kind !== 'extend') continue;
		const value = declaration.kind === 'def' ? declaration.value : declaration.children[1];
		const arms = value.kind === 'fn' ? [value] : astDispatchArms<CompilerAstContext>(value);
		for (const arm of arms ?? []) if (arm.kind === 'fn') templates.set(arm.symbol, arm);
		if (declaration.kind === 'def' && value.kind === 'fn') {
			templates.set(declaration.symbol, value);
			if (declaration.symbol.name) names.set(value, declaration.symbol.name);
		}
	}

	function emissionTypes(result: ReturnType<typeof preparation.functionResult>): readonly Type[] {
		const { emission, type } = result;
		const types = emission ? [...emission.elements, ...(emission.rest ? [emission.rest] : [])] : [type];
		return types.flatMap(type => {
			if (type.kind !== 'type') return [type];
			if (type.family === 'void') return [];
			if (type.family === 'union' && type.members.some(member => member.kind === 'type' && member.family === 'void'))
				return type.members.filter(member => member.kind !== 'type' || member.family !== 'void');
			return [type];
		});
	}

	function firstResult(result: ReturnType<typeof preparation.functionResult>): Type {
		return result.emission?.elements[0] ?? result.type;
	}

	function inferredOutput(node: NodeMap['fn']): Node | undefined {
		if (node.returnType || node.returnTypes || node.returnRestType || node.returnVariants) return;
		const outputs = node.statements?.filter(statement => statement.kind === 'next');
		let value = outputs?.length === 1 ? outputs[0]?.children?.[0] : undefined;
		while (value?.kind === '(') value = value.children[0];
		return value;
	}

	function prepareBody(
		statements: readonly Node[],
		environment: SpecializationEnvironment,
		instance?: InstanceScope,
		inputType?: Type,
		entry = false,
		returnType?: Type,
	): Body {
		let inlinePipelines: Set<Node> | undefined;
		let interpolation: Map<Node, CheckedCall<Node>> | undefined;
		let literals: Map<Node, readonly string[]> | undefined;
		let projections: Map<Node, { selected: Node; initializers?: Node[] }> | undefined;
		let lastUses: Map<Node, object[]> | undefined;
		const calls = new Map<Node, CheckedCall<Node>>();
		const stages = new Map<Node, CheckedStage<Node>[]>();
		const emissions = new Map<Node, readonly Type[]>();
		const threads = new Map<Node, ThreadPlan>();
		const types = new Map<Node | Symbol, Type>();
		const numeric = new Map<Node, NumericOperationFacts<Type>>();
		const comparisons = new Map<Node, ReturnType<typeof numericOperands>>();
		const conversions = new Map<Node, { target: Type; range: ReturnType<typeof numericConversion> }>();
		let context: ExpressionContext = { environment, templates, inputType };

		function retainedBinding(statement: Node): statement is NodeMap['def'] {
			if (statement.kind !== 'def') return false;
			const type = types.get(statement.symbol);
			return isHeapType(type) || hasHandle(type);
		}

		function visitStatements(body: readonly Node[]): void {
			for (const statement of body) resolve(statement);
			if (!body.some(retainedBinding)) return;
			const uses = preparation.borrowLastUses(body, context);
			body.forEach((statement, index) => {
				if (!retainedBinding(statement)) return;
				const origins = hasHandle(types.get(statement.symbol)) ? [statement.symbol]
					: semantic.borrowBindingOrigins(statement.symbol, call => preparation.threadResolution(call, context)?.target);
				const end = origins.reduce((last, origin) => Math.max(last, uses.get(origin) ?? -1), uses.get(statement.symbol) ?? index);
				const last = body[end];
				if (!last) return;
				const entries = (lastUses ??= new Map<Node, object[]>()).get(last);
				if (entries) entries.push(statement.symbol);
				else lastUses.set(last, [statement.symbol]);
			});
		}

		function visitBlock(fn: NodeMap['fn'], inputType?: Type): void {
			const previous = context;
			context = { ...context, inputType };
			visitStatements(fn.statements ?? []);
			context = previous;
		}

		function boundFunction(node: Node): SymbolMap['function'] | undefined {
			if (node.kind === '.') return preparation.staticMemberFunction(node, environment);
			if (node.kind !== 'fn') return preparation.functionArgument(node, environment);
			templates.set(node.symbol, node);
			return node.symbol;
		}

		const select: ResolutionContext['selectOverload'] = (arms, types, _catchAll, argumentsFor) =>
			preparation.resolveOverload(arms, types, templates, argumentsFor);

		function requestDefaults(bound: CheckedCall<Node>, instanceScope: InstanceScope): void {
			for (const slot of bound.defaulted) {
				const expression = bound.arguments[slot];
				if (!expression || instanceScope.requested.has(expression)) continue;
				instanceScope.requested.add(expression);
				pendingDefaults.push({ scope: instanceScope, expression });
			}
		}

		function implicitInput(node: NodeMap['fn'], raw: readonly Node[], carrier: Type | undefined): Type | undefined {
			if (node.parameters?.length || node.statements?.length !== 1) return;
			const statement = node.statements[0];
			const argument = raw.length === 1 ? raw[0] : undefined;
			if (argument && statement?.kind === 'next' && statement.children?.[0]?.kind === '$')
				return carrier ?? resolve(argument);
		}

		function functionBindings(parameters: readonly Symbol[], args: readonly (Node | undefined)[]) {
			let fnArguments: Map<Symbol, SymbolMap['function']> | undefined;
			for (const [index, arg] of args.entries()) {
				const parameter = parameters[index];
				if (!arg || parameter?.type?.kind !== 'function') continue;
				const fn = boundFunction(arg);
				if (fn) (fnArguments ??= new Map()).set(parameter, fn);
			}
			return fnArguments ?? noFunctionArguments;
		}

		function bind(
			target: SymbolMap['function'],
			raw: readonly Node[],
			position: Node,
			carrier?: Type,
			spread?: readonly Type[],
		): { call: CheckedCall<Node>; result: Type; emitted: readonly Type[]; stream?: readonly Type[] } {
			const parameters = target.parameters ?? [];
			const { errors, ...bound } = bindCallArguments(parameters, raw);
			const error = errors[0];
			if (error) throw new CompilerError(error.message, error.position ?? position);
			const argTypes = spread ? [...spread] : carrier ? [carrier] : bound.arguments.map((arg, index) => {
				const type = parameters[index]?.type;
				if (!arg || bound.defaulted.includes(index)) return type ?? BaseTypes.Unknown;
				if (type?.kind === 'function' && arg.kind === 'fn') return arg.symbol;
				return resolve(arg);
			});
			const typeArguments = semantic.functionTypeParameters(target).length
				? semantic.callTypeBindings(target, argTypes) : noTypeArguments;
			const fnArguments = functionBindings(parameters, bound.arguments);
			const result = preparation.functionResult(target, typeArguments, BaseTypes.Void);
			const emitted = emissionTypes(result);
			if (options.standardExternals?.has(target)) {
				if (isClockHost(target.name))
					return { call: { ...bound, clock: target.name }, result: BaseTypes.Float64, emitted: [BaseTypes.Float64] };
				if (isProcessHost(target.name))
					return { call: { ...bound, process: target.name }, result: result.type, emitted };
				if (isResourceHost(target.name))
					return { call: { ...bound, resource: target.name }, result: result.type, emitted };
				if (isFileHost(target.name))
					return { call: { ...bound, file: target.name }, result: BaseTypes.Int32, emitted: [BaseTypes.Int32] };
				if (isByteHost(target.name))
					return { call: { ...bound, stream: target.name }, result: BaseTypes.Int32, emitted: [BaseTypes.Int32] };
			}
			if (target.flags & Flags.Intrinsic)
				return { call: { ...bound, intrinsic: target, inputs: argTypes }, result: result.type, emitted };
			const node = templates.get(target) ?? (target.definition?.kind === 'fn' ? target.definition : undefined);
			if (!node) return { call: bound, result: result.type, emitted };
			const input = implicitInput(node, raw, carrier);
			const resultType = input ?? firstResult(result);
			const { id, instanceScope } = instantiate(target, node, argTypes, typeArguments, fnArguments, result, resultType, input);
			requestDefaults(bound, instanceScope);
			const call = { ...bound, target: id };
			return input
				? { call: { ...call, arguments: raw, evaluationOrder: [0] }, result: input, emitted: [input] }
				: { call, result: resultType, emitted: instanceScope.stream ?? emitted, stream: instanceScope.stream };
		}

		function instantiate(
			target: SymbolMap['function'],
			node: NodeMap['fn'],
			argTypes: Type[],
			typeArguments: Map<string, Type>,
			fnArguments: Map<Symbol, SymbolMap['function']>,
			result: ReturnType<typeof preparation.functionResult>,
			resultType: Type,
			input?: Type,
		) {
			const parameters = target.parameters ?? [];
			const keyTypes = input ? [input] : typeArguments.size ? argTypes
				: argTypes.filter((_, index) => (node.parameters?.[index]?.symbol.type ?? BaseTypes.Unknown) === BaseTypes.Unknown);
			const key = specializationKey(node, keyTypes, fnArguments, target.constructorBindings);
			const instanceScope: InstanceScope = instanceScopes.get(key) ?? { requested: new Set<Node>() };
			instanceScopes.set(key, instanceScope);
			const id = specializations.instantiate(key, () => {
				const scope = preparation.createEnvironment(mainEnvironment, typeArguments);
				const concrete = (node.parameters ?? []).map((parameter, index) => {
					const parameterType = parameter.symbol.type ?? BaseTypes.Unknown;
					const type = typeArguments.size && positionalTuple(parameterType)
						? semantic.reduceType(parameterType, typeArguments)
						: preparation.concreteType(parameterType, typeArguments);
					const resolved = type === BaseTypes.Unknown ? argTypes[index] ?? type : type;
					const declared = parameters[index];
					const fn = declared && fnArguments.get(declared);
					if (fn) scope.bindings.set(parameter.symbol, fn);
					scope.types.set(parameter.symbol, resolved);
					return resolved;
				});
				if (!ownershipInitialized && concrete.some(type => isHeapType(type))) {
					ownership().initialize({ environment: mainEnvironment, templates });
					ownershipInitialized = true;
				}
				const inferred = analysis?.ownedParameters(target, mainEnvironment);
				const ownedParameters = node.parameters?.map((parameter, index) =>
					parameter.symbol.ownership === 'own' || !!inferred?.[index]);
				const statements = node.statements ?? [];
				if (result.type === BaseTypes.Void) {
					const output = inferredOutput(node);
					if (output?.kind === 'call' || (!result.emission && typeArguments.size &&
						output?.kind === '>>' && output.children[0]?.kind === 'loop'))
						instanceScope.streamOutput = output;
				}
				const body = prepareBody(statements, scope, instanceScope, input, false, resultType);
				const element = instanceScope.stream?.[0];
				const classification = classifyEmission(element ? restEmissionType([], [], element) : result.emission ?? result.type);
				const signature: Signature = { node, name: names.get(node) ?? target.name, parameters: concrete, ownedParameters, result: resultType, input, ...classification };
				return { signature, body };
			});
			return { id, instanceScope };
		}

		function constructorType(node: NodeMap['call'], callee: NodeMap['typeident'], args: Node | undefined): Type {
			const target = preparation.typeOf(callee.symbol, environment);
			if (target.kind === 'type') {
				const arm = ownership().findCallArm(target, args, semantic, resolve);
				if (arm) {
					const { call, result } = bind(arm.symbol, argumentNodes(args), node);
					calls.set(node, call);
					return result;
				}
			}
			if (isVectorType(target)) {
				for (const argument of argumentNodes(args)) resolve(argument);
			} else if (target.kind === 'type' && args && args.kind !== ',') {
				const argument = resolve(args);
				if (target.family === 'string') {
					const arm = ownership().findCtorArm('String', argument, context);
					if (arm) calls.set(node, bind(arm.symbol, [args], node).call);
				} else {
					if (target.family === 'data') preparation.stampErrorData(args, target, environment);
					const range = numericConversion(target, args, argument, preparation.hasNumericArm(resolve));
					conversions.set(node, { target, range });
					if (range) return range.resultType;
				}
			}
			return preparation.concreteType(preparation.expressionType(node, context), environment.typeArguments);
		}

		function prepareOutput(type: Type, node: Node): void {
			if (type.kind !== 'type') return;
			if (type.family === 'union') {
				for (const member of type.members) prepareOutput(member, node);
			} else if (type.family === 'float' && type.size === 8 && float64Text === undefined) {
				const arm = ownership().findCtorArm('String', BaseTypes.Float64, context);
				if (arm) float64Text = bind(arm.symbol, [node], node, BaseTypes.Float64).call;
			} else if (errorText === undefined && containsTrace(type)) {
				const error = OriginIntrinsic.parameters?.[0]?.type;
				if (!error) return;
				const arm = ownership().findCtorArm('String', error, context);
				if (arm) errorText = bind(arm.symbol, [node], node, error).call.target;
			}
		}

		function callType(node: NodeMap['call']): Type {
			const [callee, args] = node.children;
			if (callee.kind === 'typeident') return constructorType(node, callee, args);
			if (callee.kind === 'ident' && callee.symbol === output) {
				const argumentsList = argumentNodes(args);
				for (const arg of argumentsList) prepareOutput(resolve(arg), arg);
				calls.set(node, {
					arguments: argumentsList, evaluationOrder: argumentsList.map((_, index) => index),
					defaulted: [], output: true,
				});
				return BaseTypes.Void;
			}
			const declared = boundFunction(callee);
			if (!declared) return BaseTypes.Unknown;
			const chosen = semantic.selectCallFunction(declared, args, resolve, select);
			if (!chosen) throw new CompilerError('No matching overload for this call', node);
			if (chosen.flags & Flags.External && chosen.name === 'exitHost') {
				const argumentsList = argumentNodes(args);
				for (const arg of argumentsList) resolve(arg);
				calls.set(node, { arguments: argumentsList, evaluationOrder: [0], defaulted: [], exit: true });
				return BaseTypes.Void;
			}
			if (chosen.flags & Flags.Intrinsic && chosen.name === 'length' && args && args.kind !== ',') {
				const argument = itemValue(args);
				const count = staticLength(preparation.expressionType(argument, context));
				if (count !== undefined) {
					const effects = lengthEffects(argument);
					for (const effect of effects) resolve(effect);
					calls.set(node, { arguments: effects, evaluationOrder: effects.map((_, index) => index), defaulted: [], constant: count });
					return BaseTypes.Int32;
				}
			}
			const { call, result, emitted, stream } = bind(chosen, argumentNodes(args), node);
			if (instance?.streamOutput === node) instance.stream = stream;
			calls.set(node, call);
			emissions.set(node, emitted);
			return result;
		}

		function streamTypes(node: Node): readonly Type[] {
			const type = resolve(node);
			const emitted = emissions.get(node);
			if (emitted) return emitted;
			switch (node.kind) {
				case 'loop': return [BaseTypes.Int32];
				case ',': return node.children.flatMap(streamTypes);
				case '(': return streamTypes(node.children[0]);
				case 'fn': return emissionTypes(preparation.functionResult(node.symbol, environment.typeArguments));
				case '->': {
					const result = threads.get(node)?.result;
					return result ? streamTypes(result) : [type];
				}
				case '??': return [...streamTypes(node.children[0]), ...streamTypes(node.children[1])];
				case '?': return [
					...streamTypes(node.children[1]), ...(node.children[2] ? streamTypes(node.children[2]) : []),
				];
				case 'break': case 'done': return [];
				default: return type === BaseTypes.Void ? [] : [type];
			}
		}

		function bindStage(
			declared: SymbolMap['function'],
			packTarget: SymbolMap['function'] | undefined,
			input: Type,
			stage: Node,
			source: Node | undefined,
		): { call: CheckedStage<Node>; emitted: readonly Type[] } {
			if (source && packTarget && (packTarget.parameters?.length ?? 0) > 1) {
				const { call, emitted } = bind(packTarget, [source], stage);
				return { call: { ...call, input, packed: true }, emitted };
			}
			const record = input.kind === 'type' && input.family === 'data';
			let target: SymbolMap['function'] | undefined = declared;
			if (declared.overloads) {
				const arms = [declared, ...declared.overloads];
				target = record ? preparation.resolvePipeOverload(arms, input, templates)
					: preparation.resolveOverload(arms, [input], templates);
			}
			if (!target) throw new CompilerError('No matching overload for this pipeline stage', stage);
			const spread = record && (target.parameters?.length ?? 0) > 1 ? semantic.pipeArgumentTypes(input, target) : undefined;
			const raw = spread ? carriedPipeArguments(stage, input, target) : [stage];
			const { call, emitted } = bind(target, raw, stage, input, spread);
			return { call: { ...call, input, spread: spread ? true : undefined }, emitted };
		}

		function namedStage(stage: Node, source: Node | undefined, inputs: readonly Type[]): readonly Type[] {
			const declared = boundFunction(stage);
			if (!declared) return [BaseTypes.Unknown];
			const alternatives: CheckedStage<Node>[] = [];
			const results: Type[] = [];
			const candidates = inputs.flatMap(input => input.kind === 'type' && input.family === 'union' &&
				(declared.overloads || input.members.every(member => member === BaseTypes.Bool || isNumericType(member))) ? input.members.filter(member => member !== BaseTypes.Void) : [input]);
			for (const input of new Set(candidates)) {
				const packTarget = source?.kind !== 'data' ? undefined
					: declared.overloads && positionalTuple(input)
						? preparation.resolvePipeOverload(declared.overloads, input, templates)
						: semantic.selectCallFunction(declared, source, resolve, select);
				const { call, emitted } = bindStage(declared, packTarget, input, stage, source);
				alternatives.push(call);
				results.push(...emitted);
			}
			stages.set(stage, alternatives);
			return results;
		}

		function prepareInlinePipeline(source: Node, inputs: readonly Type[]): void {
			if ((options.debug || inputs.some(containsTrace)) && source.kind === 'call' && source.children[0].kind === 'ident') {
				const target = boundFunction(source.children[0]);
				const template = target && templates.get(target);
				if (template && !semantic.functionTypeParameters(target).length && streamInlineCandidate(template))
					(inlinePipelines ??= new Set()).add(source);
			}
		}

		function visitArm(arm: Node, fallback?: Type): void {
			if (arm.kind !== 'fn') return;
			const armType = preparation.stageInputType(arm, environment);
			const parameter = arm.parameters?.[0];
			if (parameter && armType && armType !== parameter.symbol.type)
				types.set(parameter.symbol, armType);
			visitBlock(arm, armType ?? fallback);
		}

		function pipelineType(node: NodeMap['>>']): Type {
			const [source, ...pipeline] = node.children;
			if (!source) return BaseTypes.Unknown;
			let inputs = streamTypes(source);
			prepareInlinePipeline(source, inputs);
			for (const [index, stage] of pipeline.entries()) {
				if (stage.kind === 'ident' && stage.symbol === output) {
					for (const input of inputs) prepareOutput(input, stage);
					inputs = [];
				} else if (stage.kind === 'ident' || stage.kind === '.') {
					inputs = namedStage(stage, index === 0 ? source : undefined, inputs);
				} else if (stage.kind === 'fn' || stage.kind === '|') {
					const input = inputs.reduce(mergeValueTypes, BaseTypes.Void);
					const fallback = inputs.length === 1 ? inputs[0] : input;
					for (const arm of stage.kind === 'fn' ? [stage] : astDispatchArms<CompilerAstContext>(stage) ?? [])
						visitArm(arm, fallback);
					inputs = stage.kind === 'fn' ? emissionTypes(preparation.functionResult(stage.symbol, environment.typeArguments))
						: [preparation.stageReturn(stage, input, context)];
				}
			}
			emissions.set(node, inputs);
			return inputs[0] ?? BaseTypes.Void;
		}

		function resolve(node: Node): Type {
			const cached = types.get(node);
			if (cached) return cached;
			const type = infer(node);
			types.set(node, type);
			return type;
		}

		function literalFacts(node: NodeMap['string' | 'interp']): Type {
			const chunks = node.kind === 'string' ? [(node.value ?? text(node)).slice(1, -1)] : node.strings;
			const decoded = chunks.map(chunk => decodeEscapes(chunk, node));
			(literals ??= new Map<Node, readonly string[]>()).set(node, decoded);
			if (node.kind === 'interp') for (const child of node.children) {
				const type = resolve(child);
				if (type.kind === 'type' && (type.family === 'string' || (type.family === 'literal' && typeof type.value === 'string'))) continue;
				const arm = ownership().findCtorArm('String', type, context);
				if (arm) (interpolation ??= new Map<Node, CheckedCall<Node>>()).set(child, bind(arm.symbol, [child], child).call);
			}
			return literalType(node) ?? BaseTypes.String;
		}

		function memberType(node: NodeMap['.']): Type {
			const [receiver, field] = node.children;
			const selected = receiver.kind === 'data' ? dataMemberValue(receiver, field)
				: receiver.kind === 'ident' && receiver.symbol.flags & Flags.Module && field.kind === 'ident' ? field : undefined;
			if (selected) {
				const items = dataItems(receiver);
				const initializers = items.some(item => item.kind === 'propdef') ? items.map(itemValue) : undefined;
				if (initializers) for (const value of initializers) resolve(value);
				(projections ??= new Map()).set(node, { selected, initializers });
				return resolve(selected);
			}
			resolve(receiver);
			return preparation.expressionType(node, context);
		}

		function recordLiteralType(node: NodeMap['data']): Type {
			for (const child of node.children) resolve(child);
			const nominal = preparation.nominalOf(node, environment);
			if (nominal) return nominal;
			if (returnType?.kind === 'type' && returnType.family === 'data' && returnType.generic)
				return preparation.expressionType(node, context);
			return preparation.concreteType(resolveCheckedType(node), environment.typeArguments);
		}

		function infer(node: Node): Type {
			switch (node.kind) {
				case 'ident': {
					const global = standard.initial.get(node.symbol);
					if (global) usedInitial.add(global);
					return environment.typeArguments.size || context.inputType
						? preparation.expressionType(node, context) : resolveCheckedType(node);
				}
				case 'string': case 'interp': return literalFacts(node);
				case 'data': return recordLiteralType(node);
				case '.': return memberType(node);
				case 'call': return callType(node);
				case '>>': return pipelineType(node);
				case '->': {
					const plan = preparation.prepareThread(node, resolve, call =>
						preparation.resolveThreadCall(call, boundFunction, resolve, select, environment));
					for (const operation of plan.operations)
						resolve(operation.kind === 'bind' ? operation.expression : operation.call);
					resolve(plan.result);
					threads.set(node, plan);
					return plan.type;
				}
				case 'fn':
					visitBlock(node);
					return preparation.functionResult(node.symbol, environment.typeArguments).type;
				case 'next':
					return node.children?.[0] ? resolve(node.children[0]) : BaseTypes.Void;
				case 'def': {
					const declared = preparation.typeOf(node.symbol, environment);
					preparation.stampErrorData(node.value, declared, environment);
					const value = resolve(node.value);
					const type = node.type || (!environment.typeArguments.size && declared !== BaseTypes.Unknown) ? declared : value;
					environment.types.set(node.symbol, type);
					types.set(node.symbol, type);
					return BaseTypes.Void;
				}
				case '$':
					return context.inputType ?? resolveCheckedType(node);
				case '(':
					return resolve(node.children[0]);
				case '?': {
					const [condition, yes, no] = node.children;
					resolve(condition);
					const left = resolve(yes);
					return no ? mergeValueTypes(left, resolve(no)) : left;
				}
				case '??':
					return preparation.valueFallbackType(resolve(node.children[0]), resolve(node.children[1]));
				case '+': case '-': case '*': case '/': case '%': {
					const facts = numericOperation(node, resolve(node.children[0]), resolve(node.children[1]));
					numeric.set(node, facts);
					return facts.resultType;
				}
				case '==': case '!=': case '<': case '>': case '<=': case '>=':
					comparisons.set(node, numericOperands(resolve(node.children[0]), resolve(node.children[1])));
					return BaseTypes.Bool;
				default:
					for (const child of childNodes(node)) if (child) resolve(child);
					return environment.typeArguments.size || context.inputType
						? preparation.expressionType(node, context) : resolveCheckedType(node);
			}
		}

		if (instance) instance.visit = resolve;
		for (const statement of statements)
			if (statement.kind === 'next') preparation.stampErrorData(statement, returnType, environment);
		visitStatements(statements);
		if (instance?.streamOutput?.kind === '>>') {
			const elements = emissions.get(instance.streamOutput);
			if (elements?.length && !elements.includes(BaseTypes.Unknown)) instance.stream = elements;
		}
		if (entry) {
			for (const { definition } of globals) resolve(definition);
			for (const list of entryStatements) visitStatements(list);
			for (const { name, node, fn } of hostExports ?? []) {
				const result = preparation.functionResult(fn.symbol, noTypeArguments, BaseTypes.Void);
				const { id } = instantiate(fn.symbol, fn, [], noTypeArguments, noFunctionArguments,
					result, firstResult(result));
				exports.push({ name, node, target: id });
			}
			for (const { scope, expression } of pendingDefaults) scope.visit?.(expression);
			for (const { definition } of usedInitial) resolve(definition);
		}
		return { inlinePipelines, interpolation, literals, projections, lastUses, calls, stages, threads, types, numeric, comparisons, conversions };
	}

	const body = prepareBody([], mainEnvironment, undefined, undefined, true);
	return {
		main: body, output, canAssign: semantic.canAssign, instances: specializations.finish(),
		entry: { globals: [...usedInitial, ...globals], statements: entryStatements, exports: hostExports && exports,
			debug: options.debug, testMode: options.testMode, sourcePaths: options.sourcePaths,
			traceType: StackIntrinsic.returnType, errorText, float64Text },
	};
}
