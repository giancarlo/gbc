import { createSpecializationKey as createKey } from '@cxl/gbc.sdk';
import type { Node, NodeMap } from './node.js';
import { BaseTypes, unifyTypeParam } from './symbol-table.js';
import type { ResolvedType, Symbol as GbcSymbol, SymbolMap, Type } from './symbol-table.js';

export interface SpecializationEnvironment {
	parent?: SpecializationEnvironment;
	types: Map<GbcSymbol, Type>;
	bindings: Map<GbcSymbol, SymbolMap['function']>;
	typeArguments: Map<string, Type>;
	returnsOwned: Map<NodeMap['fn'], boolean>;
	ownedInputs: Map<GbcSymbol, boolean[]>;
	annotations?: WeakMap<Node, { nominal?: ResolvedType; originFn?: string }>;
}

export function createSpecializationEnvironment(
	parent?: SpecializationEnvironment,
	typeArguments = parent?.typeArguments ?? new Map<string, Type>(),
): SpecializationEnvironment {
	return {
		parent,
		types: new Map(),
		bindings: new Map(parent?.bindings),
		typeArguments,
		returnsOwned: new Map(),
		ownedInputs: new Map(),
	};
}

export function createSpecializationKey() {
	function typeKey(t: Type): string {
		if (t.kind !== 'type') return 'fn';
		if (t.family === 'data' && t.generic)
			return t.name + '<' + t.generic.args.map(typeKey).join(',') + '>';
		if (t.family === 'data')
			return (
				t.name + '[' +
				Object.keys(t.members)
					.map(k => `${k}:${typeKey(t.members[k]?.type ?? BaseTypes.Unknown)}`)
					.join(',') +
				']'
			);
		if (t.family === 'union')
			return '(' + t.members.map(typeKey).join('|') + ')';
		if (t.family === 'buffer' || t.family === 'vector')
			return `${t.name}<${typeKey(t.elem)}>`;
		return t.name;
	}

	const key = createKey<GbcSymbol, Type>(typeKey);
	return (template: NodeMap['fn'], argTypes: Type[], bindings: Map<GbcSymbol, SymbolMap['function']>, constructorBindings?: Map<string, Type>) =>
		key(template.symbol, constructorBindings ? [...constructorBindings.values(), ...argTypes] : argTypes, bindings);
}

export function bindTypeArguments(
	template: NodeMap['fn'],
	params: NodeMap['parameter'][],
	argTypes: Type[],
	subst: Map<string, Type>,
	bindings: Map<GbcSymbol, SymbolMap['function']>,
): void {
	const tparams = template.typeParameters ?? [];
	if (!tparams.length) return;
	const names = new Set(
		tparams.map(tp => tp.symbol.name).filter((n): n is string => !!n),
	);
	params.forEach((p, i) =>
		unifyTypeParam(p.symbol.type, bindings.get(p.symbol) ?? argTypes[i], names, subst),
	);
}

export function specializeType(type: Type, bindings: Map<string, Type>, reduce: (type: Type, bindings: Map<string, Type>) => Type): Type {
	if (type.kind !== 'type' || !bindings.size) return type;
	if (type.application) return reduce(type, bindings);
	if (type.family === 'unknown') return bindings.get(type.name) ?? type;
	if (type.family === 'buffer' || type.family === 'vector') {
		const elem = specializeType(type.elem, bindings, reduce);
		return elem === type.elem ? type : { ...type, elem };
	}
	if (type.family === 'data') {
		const members = Object.fromEntries(Object.entries(type.members).map(([key, member]) => {
			const concrete = member.type ? specializeType(member.type, bindings, reduce) : undefined;
			return [key, !concrete || concrete === member.type ? member : { ...member, type: concrete }];
		}));
		const app = type.generic;
		const args = app?.args.map(arg => specializeType(arg, bindings, reduce));
		if (Object.entries(type.members).every(([key, member]) => members[key] === member) &&
			!args?.some((arg, i) => arg !== app?.args[i])) return type;
		return { ...type, members, generic: app && args && { ...app, args } };
	}
	if (type.family === 'union') {
		const members = type.members.map(member => specializeType(member, bindings, reduce));
		return members.every((member, index) => member === type.members[index]) ? type : { ...type, members };
	}
	return type;
}
