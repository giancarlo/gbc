import { text } from '@cxl/gbc.sdk';
import { childNodes } from './node.js';
import type { Node, NodeMap } from './node.js';
import type { ExpressionContext, ThreadResolution } from './preparation.js';
import { specializeType, type SpecializationEnvironment } from './specialization.js';
import { argumentNodes as argListFromCall, bindCallArguments, canAssign, sameType, type createSemanticContext, composes, dataItems, dispatchArms, itemValue, numericConversion, resolveArgNodes } from './semantic.js';
import { BaseTypes, BufferSymbol, Flags, unifyTypeParam, StackIntrinsic, hasHandle, isCollection, isHeapType, isIntType, isNumericType } from './symbol-table.js';
import type { OwnershipMode, ResolvedType, Symbol, SymbolMap, Type } from './symbol-table.js';

type EmissionType = Extract<ResolvedType, { family: 'emission' }>;

type ConstructorResolution = Pick<ReturnType<typeof createSemanticContext>, 'selectOverload' | 'callArgumentTypes' | 'sameType' | 'reduceType' | 'functionTypeParameters'>;

interface OwnershipResolution {
	constructors: ReturnType<typeof createCtorLookup>;
	semantic: ConstructorResolution;
	ownsStageResult(node: NodeMap['>>'], context: ExpressionContext): boolean;
	returnedArguments(target: SymbolMap['function'], args: Node | undefined, context: ExpressionContext): readonly Node[] | undefined;
	typeOf(symbol: Symbol, environment: SpecializationEnvironment): Type;
	expressionType(node: Node, context: ExpressionContext): Type;
	emissionType(symbol: SymbolMap['function'], bindings: Map<string, Type>): EmissionType | undefined;
	nominalOf(node: NodeMap['data'], environment: SpecializationEnvironment): ResolvedType | undefined;
	threadCall(stage: NodeMap['call'], carrier: Node, first: boolean): NodeMap['call'];
	threadResolution(call: NodeMap['call'], context: ExpressionContext): ThreadResolution | undefined;
	staticMemberFunction(node: Node, environment: SpecializationEnvironment): SymbolMap['function'] | undefined;
	resolveOverload(arms: SymbolMap['function'][], args: Type[], templates?: ExpressionContext['templates']): SymbolMap['function'] | undefined;
}

export function createOwnershipAnalysis(root: Node, resolution: OwnershipResolution, externalExports: boolean) {
	const { typeOf, expressionType, emissionType, nominalOf, threadCall, threadResolution, staticMemberFunction, resolveOverload } = resolution;
	function resolvedEmissionType(symbol: SymbolMap['function'], context: ExpressionContext) {
		return emissionType(symbol, context.environment.typeArguments);
	}
	function directEmissionOwnership(
		sym: SymbolMap['function'],
		context: ExpressionContext,
	): OwnershipMode | undefined {
		const emission = resolvedEmissionType(sym, context);
		if (!emission || emission.rest || emission.elements.length !== 1)
			return undefined;
		return emission.ownerships[0];
	}

	function computeDeclaredOwnedInParams(rootNode: Node, context: ExpressionContext) {
		const ownedInParams = context.environment.ownedInputs;
		if (rootNode.kind !== 'root') return;
		ownedInParams.clear();
		context.environment.returnsOwned.clear();
		const definitions: {
			definition: NodeMap['def'];
			fn: NodeMap['fn'];
		}[] = [];
		for (const child of rootNode.children)
			if (child.kind === 'def' && child.value.kind === 'fn')
				definitions.push({ definition: child, fn: child.value });
		if (
			definitions.some(({ fn }) =>
				(fn.parameters ?? []).some(
					p => p.symbol.ownership === undefined,
				),
			)
		)
			computeInferredOwnedInParams(rootNode, context);
		for (const { definition, fn } of definitions) {
			const explicit = (fn.parameters ?? []).every(
				p => p.symbol.ownership !== undefined,
			);
			if (!explicit) continue;
			const flags = (fn.parameters ?? []).map(
				p => p.symbol.ownership === 'own',
			);
			ownedInParams.set(definition.symbol, flags);
			ownedInParams.set(fn.symbol, flags);
		}
	}

	function computeInferredOwnedInParams(rootNode: Node, context: ExpressionContext) {
		const ownedInParams = context.environment.ownedInputs;
		if (rootNode.kind !== 'root') return;
		interface Info {
			defSym: Symbol;
			fnNode: NodeMap['fn'];
			sites: NodeMap['call'][];
			nonCall: boolean;
			selfSites: Set<NodeMap['call']>;
		}
		const infos = new Map<Symbol, Info>();
		for (const child of rootNode.children) {
			if (child.kind !== 'def' || child.value.kind !== 'fn') continue;
			const fnNode = child.value;
			const params = fnNode.parameters ?? [];
			if (!params.length) continue;

			const hasUnionParam = params.some(p => {
				const t = typeOf(p.symbol, context.environment);
				return t.kind === 'type' && t.family === 'union';
			});
			if (hasUnionParam || params.some(p => hasHandle(typeOf(p.symbol, context.environment)))) continue;
			if (externalExports && child.symbol.flags & Flags.Export) continue;
			infos.set(child.symbol, {
				defSym: child.symbol,
				fnNode,
				sites: [],
				nonCall: false,
				selfSites: new Set(),
			});
		}
		if (!infos.size) return;
		const calleeIdents = new Set<Node>();
		const fnStack: NodeMap['fn'][] = [];
		const visit = (n: Node | undefined): void => {
			if (!n) return;
			const isFn = n.kind === 'fn';
			if (isFn) fnStack.push(n);
			if (n.kind === 'call') {
				const callee = n.children[0];
				if (callee.kind === 'ident') {
					calleeIdents.add(callee);
					const info = infos.get(callee.symbol);
					if (info) {
						info.sites.push(n);
						if (fnStack.includes(info.fnNode))
							info.selfSites.add(n);
					}
				}
			} else if (n.kind === 'ident') {
				const info = infos.get(n.symbol);
				if (info && !calleeIdents.has(n)) info.nonCall = true;
			}
			for (const child of childNodes(n)) visit(child);
			if (n.kind === 'def' || n.kind === 'propdef') visit(n.value);
			if (isFn) fnStack.pop();
		};
		visit(rootNode);
		const tailCallsOf = (fnNode: NodeMap['fn']): Set<Node> => {
			const tails = new Set<Node>();
			const visitTail = (n: Node | undefined): void => {
				if (!n) return;
				if (n.kind === 'next') return visitTail(n.children?.[0]);
				if (n.kind === '?') {
					visitTail(n.children[1]);
					visitTail(n.children[2]);
					return;
				}
				if (n.kind === 'call') tails.add(n);
			};
			const stmts = fnNode.statements ?? [];
			visitTail(stmts[stmts.length - 1]);
			return tails;
		};

		const paramOwner = new Map<Symbol, { info: Info; idx: number }>();
		for (const info of infos.values())
			(info.fnNode.parameters ?? []).forEach((p, i) =>
				paramOwner.set(p.symbol, { info, idx: i }),
			);

		const paramFlowsInto = (
			fnNode: NodeMap['fn'],
			sym: Symbol,
		): boolean => {
			const flowsAtCall = (n: NodeMap['call']): boolean => {
				const callee = n.children[0];
				if (callee.kind !== 'ident') return false;
				const fn =
					callee.symbol.kind === 'function'
						? callee.symbol
						: callee.symbol.type?.kind === 'function'
							? callee.symbol.type
							: undefined;
				if (!fn) return false;
				const a = n.children[1];
				const args = a?.kind === ',' ? a.children : a ? [a] : [];
				for (let k = 0; k < args.length; k++) {
					const ak = args[k];
					if (
						ak?.kind === 'ident' &&
						ak.symbol === sym &&
						fn.parameters?.[k]?.ownership === 'own'
					)
						return true;
				}
				return false;
			};
			let hit = false;
			const walk = (n: Node | undefined): void => {
				if (!n || hit) return;
				if (n.kind === 'call' && flowsAtCall(n)) hit = true;
				for (const child of childNodes(n)) walk(child);
				if (n.kind === 'def' || n.kind === 'propdef') walk(n.value);
			};
			(fnNode.statements ?? []).forEach(walk);
			return hit;
		};
		const flagsOf = new Map<Info, boolean[]>();
		const meta = new Map<Info, { paramSyms: Symbol[]; tails: Set<Node> }>();
		const isOwnedInParam = (sym: Symbol): boolean => {
			const o = paramOwner.get(sym);
			return !!o && !!flagsOf.get(o.info)?.[o.idx];
		};

		const argMovableIn = (a: Node): boolean => {
			if (a.kind === 'string') return true;
			if (ownableExpr(a, context)) return true;
			if (a.kind === 'ident') {
				if (isOwnedInParam(a.symbol)) return true;
				const def = a.symbol.definition;
				if (def?.kind === 'def' && ownableExpr(def.value, context)) return true;
			}

			if (a.kind === 'call') {
				const callee = a.children[0];
				if (callee.kind === 'ident' && callee.symbol.type?.kind === 'function')
					return true;
			}
			return false;
		};
		const typedHeap = (sym: Symbol): boolean => {
			return isHeapType(sym.type);
		};

		const okSites = (
			info: Info,
			i: number,
			paramSyms: Symbol[],
			tails: Set<Node>,
			accum: boolean,
		): boolean =>
			info.sites.every(site => {
				const a = resolveArgNodes(
					paramSyms,
					argListFromCall(site.children[1]),
				)[i];
				if (!a) return false;
				if (accum && a.kind === 'string') return true;
				if (
					a.kind === 'ident' &&
					a.symbol === paramSyms[i] &&
					info.selfSites.has(site) &&
					tails.has(site)
				)
					return true;
				return accum ? ownableExpr(a, context) : argMovableIn(a);
			});
		const qualifies = (
			info: Info,
			i: number,
			paramSyms: Symbol[],
			tails: Set<Node>,
		): boolean => {
			const sym = paramSyms[i];
			if (!sym) return false;
			const heap = typedHeap(sym);

			const embed = paramFlowsInto(info.fnNode, sym);
			if (!heap && !embed) return false;
			if (
				heap &&
				info.selfSites.size > 0 &&
				okSites(info, i, paramSyms, tails, true)
			)
				return true;
			return embed && okSites(info, i, paramSyms, tails, false);
		};

		for (const info of infos.values()) {
			if (info.nonCall || !info.sites.length) continue;
			const paramSyms = (info.fnNode.parameters ?? []).map(p => p.symbol);
			const tails = tailCallsOf(info.fnNode);
			meta.set(info, { paramSyms, tails });
			flagsOf.set(
				info,
				paramSyms.map(
					sym =>
						(typedHeap(sym) && info.selfSites.size > 0) ||
						paramFlowsInto(info.fnNode, sym),
				),
			);
		}

		const publish = () => {
			ownedInParams.clear();
			context.environment.returnsOwned.clear();
			for (const [info, flags] of flagsOf)
				if (flags.some(Boolean)) {
					ownedInParams.set(info.defSym, flags);
					ownedInParams.set(info.fnNode.symbol, flags);
				}
		};
		let changed = true;
		while (changed) {
			changed = false;
			publish();
			for (const [info, { paramSyms, tails }] of meta) {
				const cur = flagsOf.get(info);
				if (!cur) continue;
				const next = cur.map(
					(on, i) => on && qualifies(info, i, paramSyms, tails),
				);
				if (next.some((v, i) => v !== cur[i])) {
					changed = true;
					flagsOf.set(info, next);
				}
			}
		}
		publish();
	}

	function ctorAllocsFresh(t: Type, context: ExpressionContext): boolean {
		if (t.kind !== 'type') return false;
		if (
			t.family !== 'int' &&
			t.family !== 'uint' &&
			t.family !== 'float' &&
			t.family !== 'bool' &&
			t.family !== 'char' &&
			t.family !== 'buffer'
		)
			return false;
		const arm = findCtorArm('String', t, context);
		if (arm) return fnReturnsOwned(arm, context);
		return true;
	}

	function isScalarValue(vt: Type): boolean {
		return (
			vt.kind === 'type' &&
			(vt.family === 'int' ||
				vt.family === 'uint' ||
				vt.family === 'float' ||
				vt.family === 'vector' ||
				vt.family === 'bool' ||
				vt.family === 'char' ||
				vt.family === 'void')
		);
	}

	function typeidentOwnable(
		callee: NodeMap['typeident'],
		args: Node | undefined,
		context: ExpressionContext,
	): boolean {
		if (
			callee.symbol === BufferSymbol ||
			isCollection(typeOf(callee.symbol, context.environment))
		)
			return true;
		const type = typeOf(callee.symbol, context.environment);
		if (type.kind === 'type' && (type.family === 'data' || isNumericType(type))) {
			const arm = findCallArm(type, args, resolution.semantic, arg => expressionType(arg, context));
			if (arm) return fnReturnsOwned(arm.node, context);
			if (type.family === 'data') return hasHandle(type);
		}
		if (args && type.kind === 'type' && isIntType(type)) {
			const resolve = (arg: Node) => expressionType(arg, context);
			return !!numericConversion(type, args, resolve(args), resolution.constructors.hasNumericArm(resolution.semantic, resolve))?.checked;
		}
		if (type.kind !== 'type' || type.family !== 'string') return false;
		if (!args || args.kind === ',') return false;
		return ctorAllocsFresh(expressionType(args, context), context);
	}

	function callableOwnable(
		def: NodeMap['def'],
		args: Node | undefined,
		context: ExpressionContext,
	): boolean {
		if (def.value.kind === 'fn') return fnReturnsOwned(def.value, context);
		const armNodes = dispatchArms(def.value);
		if (!armNodes) return false;
		const overloads: SymbolMap['function'][] = [];
		for (const a of armNodes) {
			if (a.kind !== 'fn') return false;
			overloads.push(a.symbol);
		}
		const argList = args ? (args.kind === ',' ? args.children : [args]) : [];
		const arm = resolveOverload(
			overloads,
			argList.map(a => expressionType(a, context)),
			context.templates,
		);
		const armNode = armNodes.find(a => a.kind === 'fn' && a.symbol === arm);
		return armNode?.kind === 'fn' ? fnReturnsOwned(armNode, context) : false;
	}

	function ownableCall(node: NodeMap['call'], context: ExpressionContext): boolean {
		const callee = node.children[0];
		const args = node.children[1];
		if (callee.kind === '.') {
			const sfn = staticMemberFunction(callee, context.environment);
			if (sfn === StackIntrinsic) return true;
			const target = threadResolution(node, context)?.target;
			return !!target &&
				(directEmissionOwnership(target, context) === 'own' ||
					target.returnOwnership === 'own');
		}
		if (callee.kind === 'typeident')
			return typeidentOwnable(callee, args, context);
		if (callee.kind !== 'ident') return false;
		if (
			callee.symbol.kind === 'function' &&
			(directEmissionOwnership(callee.symbol, context) === 'own' ||
				callee.symbol.returnOwnership === 'own')
		)
			return true;
		if (
			callee.symbol.kind === 'function' &&
			callee.symbol.flags & Flags.Intrinsic
		)
			return false;
		const def = callee.symbol.definition;
		return def?.kind === 'def' ? callableOwnable(def, args, context) : false;
	}

	function singletonItem(node: NodeMap['data'], context: ExpressionContext) {
		const items = dataItems(node);
		const first = items[0];
		if (items.length === 1 && first && !(first.kind === 'propdef' && first.label) &&
			!nominalOf(node, context.environment))
			return itemValue(first);
	}

	function unwrapSingleton(node: Node | undefined, context: ExpressionContext) {
		while (node?.kind === 'data') {
			const item = singletonItem(node, context);
			if (!item) break;
			node = item;
		}
		return node;
	}

	function ownableExpr(node: Node, context: ExpressionContext): boolean {
		if (node.kind === 'interp') return true;
		const vt = expressionType(node, context);
		if (isScalarValue(vt)) return true;
		if (node.kind === 'data') {
			const item = singletonItem(node, context);
			return !item || ownableExpr(item, context);
		}
		if (node.kind === '?')
			return (
				!!node.children[2] &&
				ownableExpr(node.children[1], context) &&
				ownableExpr(node.children[2], context)
			);
		if (node.kind === '->') {
			let carrier: Node = node.children[0];
			for (let i = 1; i < node.children.length; i++) {
				const stage = node.children[i];
				if (!stage || stage.kind !== 'call') continue;
				const call = threadCall(stage, carrier, i === 1);
				const resolved = threadResolution(call, context);
				if (!resolved) return false;
				if (resolved.classification.cardinality === 'zero') continue;
				if (
					resolved.classification.mayEmitVoid &&
					(!ownableExpr(carrier, context) || !ownableCall(call, context))
				)
					return false;
				carrier = call;
			}
			return ownableExpr(carrier, context);
		}
		if (node.kind === '>>') return resolution.ownsStageResult(node, context) || conversionOrigin(node, undefined, context);
		if (node.kind === 'call') return ownableCall(node, context);
		return false;
	}

	const definitionOwners = new Map<NodeMap['def'], NodeMap['fn']>();
	{
		const seen = new Set<Node>();
		const visit = (node: Node | undefined, owner?: NodeMap['fn']): void => {
			if (!node || seen.has(node)) return;
			seen.add(node);
			const nextOwner = node.kind === 'fn' ? node : owner;
			if (node.kind === 'def' && owner) definitionOwners.set(node, owner);
			for (const child of childNodes(node)) visit(child, nextOwner);
		};
		visit(root);
	}

	function returnedValue(fn: NodeMap['fn']): Node | undefined {
		const stmts = fn.statements;
		const last = stmts?.at(-1);
		if (!last || stmts?.some((s, i) => s.kind === 'next' && i < stmts.length - 1)) return;
		return last.kind === 'next' ? last.children?.[0] : last;
	}

	function forwardsConversion(node: NodeMap['>>'], context: ExpressionContext): boolean {
		const stage = node.children[1];
		const arms = stage && dispatchArms(stage);
		return node.children.length === 2 && !!arms && arms.every(arm => {
			const result = arm.kind === 'fn' && returnedValue(arm);
			return !!result && (result.kind === '$' || isScalarValue(expressionType(result, context)));
		});
	}

	function conversionOrigin(node: Node | undefined, owner: NodeMap['fn'] | undefined, context: ExpressionContext, seen = new Set<Node>()): boolean {
		if (!node || seen.has(node)) return false;
		seen.add(node);
		if (node.kind === '?')
			return [node.children[1], node.children[2]].every(branch =>
				!!branch && (isScalarValue(expressionType(branch, context)) ||
					conversionOrigin(branch, owner, context, new Set(seen))));
		if (node.kind === 'ident') {
			const def = node.symbol.definition;
			return !!owner && def?.kind === 'def' && definitionOwners.get(def) === owner &&
				conversionOrigin(def.value, owner, context, seen);
		}
		if (node.kind === '>>')
			return forwardsConversion(node, context) && conversionOrigin(node.children[0], owner, context, seen);
		if (node.kind !== 'call') return false;
		const [callee, args] = node.children;
		if (callee.kind === 'typeident')
			return isIntType(typeOf(callee.symbol, context.environment)) && typeidentOwnable(callee, args, context);
		if (callee.kind !== 'ident') return false;
		const def = callee.symbol.definition;
		const fn = def?.kind === 'def' ? def.value : def;
		return fn?.kind === 'fn' && conversionOrigin(returnedValue(fn), fn, context, seen);
	}

	function localBinding(node: NodeMap['ident'], owner: NodeMap['fn'], context: ExpressionContext) {
		const seen = new Set<Node>();
		while (!seen.has(node)) {
			seen.add(node);
			const def = node.symbol.definition;
			if (def?.kind !== 'def' || definitionOwners.get(def) !== owner) return;
			const value = unwrapSingleton(def.value, context);
			if (value?.kind !== 'ident') return { node, value };
			node = value;
		}
	}

	function returnedRecordSource(owner: NodeMap['fn'], context: ExpressionContext, constructor?: NodeMap['call']) {
		const last = unwrapSingleton(returnedValue(owner), context);
		const call = last?.kind === 'ident' ? localBinding(last, owner, context)?.value : last;
		if (call?.kind !== 'call' || (constructor && constructor !== call)) return;
		const [callee, argument] = call.children;
		const args = unwrapSingleton(argument, context);
		if (callee.kind !== 'typeident' || args?.kind !== 'ident') return;
		const target = typeOf(callee.symbol, context.environment);
		if (target.kind !== 'type' || target.family !== 'data' || hasHandle(target)) return;
		const source = localBinding(args, owner, context);
		if (source?.value && ownableExpr(source.value, context)) return source.node;
	}

	function movedRecordSource(call: NodeMap['call'], context: ExpressionContext) {
		const args = unwrapSingleton(call.children[1], context);
		const def = args?.kind === 'ident' && args.symbol.definition;
		const owner = def && def.kind === 'def' && definitionOwners.get(def);
		if (owner) return returnedRecordSource(owner, context, call);
	}

	function fnReturnsOwned(fnNode: NodeMap['fn'], context: ExpressionContext): boolean {
		const mode = directEmissionOwnership(fnNode.symbol, context) ?? fnNode.symbol.returnOwnership;
		if (mode === 'own') return true;
		if (mode === 'var') return false;
		const memo = context.environment.returnsOwned.get(fnNode);
		if (memo !== undefined) return memo;
		context.environment.returnsOwned.set(fnNode, mode !== 'borrow');
		const last = returnedValue(fnNode);
		const type = fnNode.symbol.returnType;
		const result = mode === 'borrow'
			? !!returnedRecordSource(fnNode, context) ||
				type?.kind === 'type' && type.family === 'union' && conversionOrigin(last, fnNode, context)
			: !!last && returnPathOwned(last, fnNode, context);
		context.environment.returnsOwned.set(fnNode, result);
		return result;
	}

	function returnIdentOwned(
		node: NodeMap['ident'],
		fnNode: NodeMap['fn'],
		context: ExpressionContext,
	): boolean {
		if (node.symbol.ownership === 'own') return true;
		const def = node.symbol.definition;
		return (
			def?.kind === 'def' &&
			definitionOwners.get(def) === fnNode &&
			ownableExpr(def.value, context)
		);
	}

	function returnPathOwned(node: Node, fnNode: NodeMap['fn'], context: ExpressionContext): boolean {
		if (node.kind === 'next')
			return node.children?.[0]
				? returnPathOwned(node.children[0], fnNode, context)
				: false;
		if (node.kind === 'string') return true;
		if (isScalarValue(expressionType(node, context))) return true;
		if (node.kind === '?')
			return node.children[2]
				? returnPathOwned(node.children[1], fnNode, context) &&
						returnPathOwned(node.children[2], fnNode, context)
				: false;
		if (node.kind === 'ident') return returnIdentOwned(node, fnNode, context);
		if (node.kind === 'call') {
			const returned = returnedBorrowArguments(node, context);
			if (returned?.length) return returned.every(value => returnPathOwned(value, fnNode, context));
		}
		return ownableExpr(node, context);
	}

	const { findCtorArm: lookupCtor, findCallArm } = resolution.constructors;
	function findCtorArm(typeName: string, at: Type, context: ExpressionContext): NodeMap['fn'] | undefined {
		return lookupCtor(typeName, at, symbol => typeOf(symbol, context.environment));
	}

	function returnedBorrowArguments(call: NodeMap['call'], context: ExpressionContext): readonly Node[] | undefined {
		const target = threadResolution(call, context)?.target;
		return target ? resolution.returnedArguments(target, call.children[1], context) : undefined;
	}

	function ownedParameters(symbol: Symbol, environment: SpecializationEnvironment): readonly boolean[] | undefined {
		for (let scope: SpecializationEnvironment | undefined = environment; scope; scope = scope.parent) {
			const flags = scope.ownedInputs.get(symbol);
			if (flags) return flags;
		}
	}
	return { initialize: (context: ExpressionContext) => computeDeclaredOwnedInParams(root, context), ownedParameters, ownableExpr, fnReturnsOwned, movedRecordSource, returnedBorrowArguments, ctorAllocsFresh, findCtorArm, findCallArm };
}

export function createCtorLookup(root: Node) {
	function identifierName(node: NodeMap['ident']): string {
		return node.symbol.name ?? text(node);
	}
	const typeCtorArms = new Map<string, NodeMap['fn'][]>();
	if (root.kind === 'root')
		for (const c of root.children)
			if (
				c.kind === 'extend' &&
				c.children[0].symbol.kind !== 'function'
			) {
				const nm = identifierName(c.children[0]);
				const arms = typeCtorArms.get(nm) ?? [];
				arms.push(c.children[1]);
				typeCtorArms.set(nm, arms);
			}

	function returnsTarget(result: Type | undefined, target: ResolvedType) {
		return result === target || (isNumericType(target) && result?.kind === 'type' &&
			result.family === 'union' && result.members.includes(target));
	}

	function findCallArm(
		target: Type,
		args: Node | undefined,
		semantic: ConstructorResolution,
		resolve: (node: Node) => Type,
	): { node: NodeMap['fn']; symbol: SymbolMap['function'] } | undefined {
		if (target === BaseTypes.String && args && args.kind !== ',') {
			const input = resolve(itemValue(args));
			if (input.kind !== 'type' || input.family !== 'buffer') return;
			const node = findCtorArm(target.name, input, symbol => symbol.type ?? BaseTypes.Unknown);
			return node && { node, symbol: node.symbol };
		}
		if (target.kind !== 'type' || (target.family !== 'data' && !isNumericType(target))) return;
		const arms = typeCtorArms.get(target.name)?.flatMap(node => {
			const { symbol } = node;
			const result = symbol.returnType;
			if (returnsTarget(result, target)) return [{ node, symbol }];
			if (target.family !== 'data') return [];
			const app = target.generic;
			const pattern = result?.kind === 'type' && result.family === 'data' && result.generic;
			if (!app || !pattern || pattern.declaration !== app.declaration || pattern.args.length !== app.args.length) return [];
			const names = new Set(semantic.functionTypeParameters(symbol).map(t => t.name ?? ''));
			const bindings = new Map<string, Type>();
			pattern.args.forEach((arg, i) => unifyTypeParam(arg, app.args[i], names, bindings));
			if (!pattern.args.every((arg, i) => {
				const actual = app.args[i];
				return actual && semantic.sameType(specializeType(arg, bindings, semantic.reduceType), actual);
			})) return [];
			return [{ node, symbol: { ...symbol, constructorBindings: bindings, returnType: target } }];
		});
		if (!arms?.length) return;
		const raw = argListFromCall(args);
		const candidates = arms.map(arm => arm.symbol).filter(fn =>
			!bindCallArguments(fn.parameters ?? [], raw).errors.length);
		const chosen = semantic.selectOverload(candidates, [], undefined,
			fn => semantic.callArgumentTypes(fn, args, resolve));
		return arms.find(arm => arm.symbol === chosen);
	}

	function findCtorArm(
		typeName: string,
		at: Type,
		typeOf: (symbol: SymbolMap['variable']) => Type,
	): NodeMap['fn'] | undefined {
		const arms = typeCtorArms.get(typeName);
		if (!arms || at.kind !== 'type') return undefined;
		const paramType = (arm: NodeMap['fn']) => {
			const p = arm.parameters?.[0];
			return p ? typeOf(p.symbol) : BaseTypes.Unknown;
		};
		for (const arm of arms) {
			const pt = paramType(arm);
			if (
				pt.kind === 'type' &&
				pt.family === at.family &&
				(pt.family === 'buffer' ? sameType(pt, at) : pt.name === at.name)
			)
				return arm;
		}
		for (const arm of arms) {
			const pt = paramType(arm);
			if (pt.kind === 'type' && pt.family === 'buffer' && canAssign(pt, at)) return arm;
			if (isIntType(pt) && isIntType(at) && pt.kind === 'type' && pt.size >= at.size)
				return arm;
		}

		for (const arm of arms) {
			const pt = paramType(arm);
			if (pt.kind === 'type' && composes(at, pt)) return arm;
		}
		return undefined;
	}
	function hasNumericArm(semantic: ConstructorResolution, resolve: (node: Node) => Type) {
		return (call: NodeMap['call']) => {
			const [callee, args] = call.children;
			return callee.kind === 'typeident' && !!findCallArm(callee.symbol.type, args, semantic, resolve);
		};
	}

	function hasNumericCandidate(target: ResolvedType, args: Node | undefined) {
		return typeCtorArms.get(target.name)?.some(({ symbol }) => returnsTarget(symbol.returnType, target) &&
			!bindCallArguments(symbol.parameters ?? [], argListFromCall(args)).errors.length);
	}

	return { findCtorArm, findCallArm, hasNumericArm, hasNumericCandidate };
}
