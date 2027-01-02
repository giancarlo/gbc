import {
	Flags,
	ReferenceSymbolTable,
	type OwnershipMode,
	type Symbol as SdkSymbol,
} from '@cxl/gbc.sdk';
import type { Node } from './node.js';

export { Flags };

export type { OwnershipMode } from '@cxl/gbc.sdk';

type BaseSymbol = SdkSymbol<Node, Type> & {
	typeParams?: Type[];
	components?: Type[];
	application?: { fn: TypeSymbol; argNodes: Node[] };
	ownership?: OwnershipMode;
};
export type TypeFamily =
	| 'int'
	| 'uint'
	| 'float'
	| 'char'
	| 'bool'
	| 'string'
	| 'void'
	| 'fn'
	| 'data'
	| 'buffer'
	| 'vector'
	| 'literal'
	| 'union'
	| 'emission'
	| 'invalid'
	| 'unknown';

type TypeShape =
	| {
			name: string;
			size: number;
			family: Exclude<
				TypeFamily,
				'data' | 'buffer' | 'vector' | 'literal' | 'union' | 'emission'
			>;
	  }
	| {
			name: string;
			size: number;
			family: 'data';
			generic?: { declaration: TypeSymbol; args: Type[] };
			members: Record<string, Symbol>;
			moduleTypes?: Record<string, TypeSymbol>;
	  }
	| {
			name: string;
			size: number;
			family: 'buffer';
			storage?: 'sparse' | 'either';
			elem: Type;
	  }
	| {
			name: string;
			size: 16;
			family: 'vector';
			elem: Type;
			lanes: number;
	  }
	| {
			name: string;
			size: number;
			family: 'literal';
			value: unknown;
	  }
	| {
			name: string;
			size: number;
			family: 'union';
			members: Type[];
	  }
	| {
			name: string;
			size: 0;
			family: 'emission';
			elements: Type[];
			ownerships: OwnershipMode[];
			rest?: Type;
			restOwnership?: OwnershipMode;
	  };

type SymbolProp = {
	type: { type: Type };
	literal: { value: unknown };
	function: {
		constructorBindings?: Map<string, Type>;
		parameters?: SymbolMap['parameter' | 'variable'][];
		emissionType?: ResolvedType;
		returnType?: Type;
		returnTypes?: Type[];
		returnVariants?: Type[][];
		returnOwnership?: OwnershipMode;
		returnOwnerships?: OwnershipMode[];
		returnVariantOwnerships?: OwnershipMode[][];
		returnBorrowOrigins?: number[];
		forwardsPipe?: boolean;
		overloads?: SymbolMap['function'][];
	};
	parameter: unknown;
	variable: { name: string };
	data: { members: Record<string, Symbol> };
};
export type SymbolMap = {
	[K in keyof SymbolProp]: BaseSymbol & { kind: K } & SymbolProp[K];
};
export type Symbol = SymbolMap[keyof SymbolProp];
export type TypeSymbol = SymbolMap['type'];
export type Scope = Map<string | symbol, Symbol>;

export type SymbolTable = ReturnType<typeof ProgramSymbolTable>;
export type TypesSymbolTable = ReturnType<typeof TypesSymbolTable>;
export type ResolvedType = BaseSymbol & { kind: 'type' } & TypeShape;
export type Type = ResolvedType | SymbolMap['function'];

export function fixedEmissionType(
	elements: Type[],
	ownerships: OwnershipMode[] = elements.map(() => 'borrow'),
	name = '',
): ResolvedType {
	return {
		kind: 'type',
		flags: 0,
		family: 'emission',
		name,
		size: 0,
		elements,
		ownerships,
	};
}

export function restEmissionType(
	elements: Type[],
	ownerships: OwnershipMode[],
	rest: Type,
	restOwnership: OwnershipMode = 'borrow',
	name = '',
): ResolvedType {
	return {
		kind: 'type',
		flags: 0,
		family: 'emission',
		name,
		size: 0,
		elements,
		ownerships,
		rest,
		restOwnership,
	};
}

export function emissionElements(type: Type): Type[] {
	if (type.kind === 'type' && type.family === 'emission')
		return type.rest ? [...type.elements, type.rest] : type.elements;
	if (type.kind === 'type' && type.family === 'void') return [];
	return [type];
}

export type EmissionCardinality = 'zero' | 'one' | 'many';

export type EmissionClassification = {
	cardinality: EmissionCardinality;
	mayEmitVoid: boolean;
};

function typeMayBeVoid(type: Type): boolean {
	return (
		type.kind === 'type' &&
		(type.family === 'void' ||
			(type.family === 'union' && type.members.some(typeMayBeVoid)))
	);
}

/** Classify an already-specialized emission once for */
export function classifyEmission(type: Type): EmissionClassification {
	if (type.kind === 'type' && type.family === 'void')
		return { cardinality: 'zero', mayEmitVoid: true };
	if (type.kind !== 'type' || type.family !== 'emission')
		return { cardinality: 'one', mayEmitVoid: typeMayBeVoid(type) };
	if (type.rest || type.elements.length > 1)
		return { cardinality: 'many', mayEmitVoid: false };
	const element = type.elements[0];
	if (!element || (element.kind === 'type' && element.family === 'void'))
		return { cardinality: 'zero', mayEmitVoid: true };
	return { cardinality: 'one', mayEmitVoid: typeMayBeVoid(element) };
}

// Shared numeric type predicates (used by both the checker and the WASM
// backend — single source of truth so the two never disagree on what `Int`,
// `Int64` or `Float` is).
export function isIntType(t?: Type): boolean {
	return t?.kind === 'type' && (t.family === 'int' || t.family === 'uint');
}
export function isInt64Type(t?: Type): boolean {
	return isIntType(t) && t?.kind === 'type' && t.size === 8;
}
export function isUintType(t?: Type): boolean {
	return t?.kind === 'type' && t.family === 'uint';
}
export function numberLiteralType(value: number | bigint): ResolvedType {
	if (typeof value === 'number')
		return value >= -0x80000000 && value <= 0x7fffffff
			? BaseTypes.Int32
			: BaseTypes.Int64;
	if (value >= -0x80000000n && value <= 0x7fffffffn) return BaseTypes.Int32;
	if (value >= -(1n << 63n) && value <= (1n << 63n) - 1n)
		return BaseTypes.Int64;
	return BaseTypes.Uint64;
}
export function isFloatType(t?: Type): boolean {
	return t?.kind === 'type' && t.family === 'float';
}
export function isNumericType(t?: Type): boolean {
	return isIntType(t) || isFloatType(t);
}

export function typeOwnsHeap(t: Type | undefined): boolean {
	if (t?.kind !== 'type') return false;
	if (t.family === 'string') return true;
	if (t.family === 'buffer') return true;
	if (t.family === 'union') return t.members.some(isHeapType);
	if (t.family === 'data') {
		return Object.keys(t.members).some(
			k => isOpaqueSlot(k) || typeOwnsHeap(t.members[k]?.type),
		);
	}
	return false;
}

export function isHeapType(t?: Type): boolean {
	return (
		t?.kind === 'type' &&
		(t.family === 'string' || t.family === 'data' || t.family === 'buffer')
	);
}

export function bitwiseResultType(kind: string, left: Type, right: Type): Type {
	if (kind !== ':>') return numericResultType(left, right) ?? BaseTypes.Int32;
	if (isInt64Type(left) || isInt64Type(right))
		return isUintType(left) ? BaseTypes.Uint64 : BaseTypes.Int64;
	return isUintType(left) ? BaseTypes.Uint32 : BaseTypes.Int32;
}

export function numericResultType(lt: Type, rt: Type): Type | undefined {
	if (isFloatType(lt) || isFloatType(rt))
		return (lt.kind === 'type' && lt.family === 'float' && lt.size === 8) ||
			(rt.kind === 'type' && rt.family === 'float' && rt.size === 8)
			? BaseTypes.Float64
			: BaseTypes.Float32;
	if (isIntType(lt) && isIntType(rt)) {
		const l64 = isInt64Type(lt);
		const r64 = isInt64Type(rt);
		const wide = l64 || r64;
		const unsigned =
			l64 === r64
				? isUintType(lt) || isUintType(rt)
				: isUintType(l64 ? lt : rt);
		return wide
			? unsigned
				? BaseTypes.Uint64
				: BaseTypes.Int64
			: unsigned
				? BaseTypes.Uint32
				: BaseTypes.Int32;
	}
	return undefined;
}

type TypeParameterNames = Pick<ReadonlySet<string>, 'has'>;

// Unify a (possibly generic) parameter type against a concrete argument type,
// recording type-param → concrete-type bindings in `out`. Used by both the
// checker (constraint checking) and the WASM backend (monomorphization), so the
// two stay in lockstep. Only `names` (the fn's declared type params) are bound.
function unifyFunctionTypeParam(
	paramType: Type | undefined,
	argType: Type | undefined,
	names: TypeParameterNames,
	out: Map<string, Type>,
): boolean {
	if (paramType?.kind !== 'function' || argType?.kind !== 'function')
		return false;
	const pp = paramType.parameters ?? [];
	const ap = argType.parameters ?? [];
	for (let i = 0; i < pp.length; i++)
		unifyTypeParam(pp[i]?.type, ap[i]?.type, names, out);
	unifyTypeParam(paramType.returnType, argType.returnType, names, out);
	const pr = paramType.returnTypes ?? [];
	const ar = argType.returnTypes ?? [];
	for (let i = 0; i < pr.length; i++)
		unifyTypeParam(pr[i], ar[i], names, out);
	const pv = paramType.returnVariants ?? [];
	const av = argType.returnVariants ?? [];
	for (let i = 0; i < pv.length; i++)
		for (let j = 0; j < (pv[i]?.length ?? 0); j++)
			unifyTypeParam(pv[i]?.[j], av[i]?.[j], names, out);
	unifyTypeParam(paramType.emissionType, argType.emissionType, names, out);
	return true;
}

function bindNamedTypeParam(
	paramType: Type,
	argType: Type,
	names: TypeParameterNames,
	out: Map<string, Type>,
): boolean {
	if (!(
		paramType.kind === 'type' &&
		paramType.family === 'unknown' &&
		paramType.name &&
		names.has(paramType.name)
	))
		return false;
	if (argType.kind === 'type' && !out.has(paramType.name))
		out.set(paramType.name, argType);
	return true;
}

function unifyElementTypeParam(
	paramType: Type,
	argType: Type,
	names: TypeParameterNames,
	out: Map<string, Type>,
): boolean {
	if (!(
		paramType.kind === 'type' &&
		argType.kind === 'type' &&
		((paramType.family === 'buffer' && argType.family === 'buffer') ||
			(paramType.family === 'vector' && argType.family === 'vector'))
	))
		return false;
	unifyTypeParam(paramType.elem, argType.elem, names, out);
	return true;
}

export function unifyTypeParam(
	paramType: Type | undefined,
	argType: Type | undefined,
	names: TypeParameterNames,
	out: Map<string, Type>,
): void {
	if (!paramType || !argType) return;
	if (unifyFunctionTypeParam(paramType, argType, names, out)) return;
	if (bindNamedTypeParam(paramType, argType, names, out)) return;
	if (unifyElementTypeParam(paramType, argType, names, out)) return;
	if (
		paramType.kind === 'type' &&
		paramType.family === 'emission' &&
		argType.kind === 'type' &&
		argType.family === 'emission'
	) {
		for (let i = 0; i < paramType.elements.length; i++)
			unifyTypeParam(paramType.elements[i], argType.elements[i], names, out);
		if (paramType.rest) {
			for (let i = paramType.elements.length; i < argType.elements.length; i++)
				unifyTypeParam(paramType.rest, argType.elements[i], names, out);
			unifyTypeParam(paramType.rest, argType.rest, names, out);
		}
		return;
	}
	if (
		paramType.kind === 'type' &&
		paramType.family === 'data' &&
		argType.kind === 'type' &&
		argType.family === 'data'
	) {
		unifyRecordTypeParam(paramType, argType, names, out);
	}
}

function unifyRecordTypeParam(
	paramType: Extract<ResolvedType, { family: 'data' }>,
	argType: Extract<ResolvedType, { family: 'data' }>,
	names: TypeParameterNames,
	out: Map<string, Type>,
) {
	const pattern = paramType.generic;
	const actual = argType.generic;
	if (pattern && pattern.declaration === actual?.declaration) {
		pattern.args.forEach((arg, i) => unifyTypeParam(arg, actual.args[i], names, out));
		return;
	}
	const positions = Object.keys(argType.members);
	for (const [i, key] of Object.keys(paramType.members).entries()) {
		const actual = Number.isNaN(Number(key)) ? key : positions[i];
		unifyTypeParam(paramType.members[key]?.type,
			actual === undefined ? undefined : argType.members[actual]?.type, names, out);
	}
}

export const ScopeOwner = Symbol('ScopeOwner');
export const EmptyFunction: SymbolMap['function'] = {
	name: '__empty',
	kind: 'function',
	flags: Flags.None,
};

export function SymbolTable<T extends Symbol>(
	globals?: Record<string, T>,
	ignoreReferences = false,
) {
	return ReferenceSymbolTable<T>(globals, ignoreReferences);
}

function literal(value: number | boolean | undefined, type: ResolvedType) {
	return { kind: 'literal', value, flags: 0, type } as const;
}

/**
 * Build a parameter symbol for stdlib declarations.
 */
function param(
	name: string,
	type: Type,
	ownership: OwnershipMode = 'borrow',
): SymbolMap['variable'] {
	return { kind: 'variable', name, flags: 0, type, ownership };
}

export const AnyData: ResolvedType = {
	name: '[]',
	kind: 'type',
	flags: 0,
	family: 'data',
	size: 4,
	members: {},
};

const BufferElementType: ResolvedType = {
	name: 'T',
	kind: 'type',
	flags: 0,
	family: 'unknown',
	size: 4,
};

const VectorElementType: ResolvedType = {
	name: 'T',
	kind: 'type',
	flags: 0,
	family: 'unknown',
	size: 4,
};

export const BufferSymbol: TypeSymbol = {
	name: 'Buffer',
	kind: 'type',
	flags: 0,
	type: bufferTypeOf(BufferElementType),
	typeParams: [BufferElementType],
};

export const SlotsSymbol: TypeSymbol = {
	...BufferSymbol,
	name: 'Slots',
	type: bufferTypeOf(BufferElementType, 'sparse'),
};

export const VectorSymbol: TypeSymbol = {
	name: 'Vector',
	kind: 'type',
	flags: 0,
	type: vectorTypeOf(VectorElementType),
	typeParams: [VectorElementType],
};

export function bufferTypeOf(elem: Type, storage?: 'sparse' | 'either'): ResolvedType {
	return {
		kind: 'type',
		flags: 0,
		name: storage === 'sparse' ? 'Slots' : 'Buffer',
		storage,
		family: 'buffer',
		size: 4,
		elem,
	};
}

export function vectorTypeOf(elem: Type): ResolvedType {
	const lanes = elem.kind === 'type' && elem.size > 0 ? 16 / elem.size : 0;
	return {
		kind: 'type',
		flags: 0,
		name: 'Vector',
		family: 'vector',
		size: 16,
		elem,
		lanes,
	};
}

export function isVectorType(
	t: Type | undefined,
): t is ResolvedType & { family: 'vector' } {
	return t?.kind === 'type' && t.family === 'vector';
}

export function isCollection(
	t: Type,
): t is ResolvedType & { family: 'buffer' } {
	return t.kind === 'type' && t.family === 'buffer';
}

export function ProgramSymbolTable() {
	const floatTypes = [BaseTypes.Float32, BaseTypes.Float64];
	const integerTypes = [
		BaseTypes.Int8,
		BaseTypes.Int16,
		BaseTypes.Int32,
		BaseTypes.Int64,
		BaseTypes.Uint8,
		BaseTypes.Uint16,
		BaseTypes.Uint32,
		BaseTypes.Uint64,
	];
	const directScalar = (
		name: string,
		arity: 1 | 2,
		types: ResolvedType[],
	): SymbolMap['function'] => {
		const arm = (type: ResolvedType): SymbolMap['function'] => ({
			kind: 'function',
			name: `${name}${type.name}`,
			flags: Flags.Intrinsic,
			parameters: Array.from({ length: arity }, (_, index) =>
				param(index === 0 ? 'x' : 'y', type),
			),
			returnType: type,
		});
		return {
			kind: 'function',
			name,
			flags: Flags.None,
			overloads: types.map(arm),
		};
	};
	const typeParam = (): ResolvedType => ({
		kind: 'type',
		name: 'T',
		flags: 0,
		family: 'unknown',
		size: 4,
	});
	function sparseAccess(name: 'occupied' | 'extract'): SymbolMap['function'] {
		const elem = typeParam();
		const move = name === 'extract';
		return {
			kind: 'function', name, flags: Flags.Intrinsic,
			typeParams: [elem],
			parameters: [param('b', bufferTypeOf(elem, 'sparse'), move ? 'var' : 'borrow'), param('i', BaseTypes.Int32)],
			returnType: move ? elem : BaseTypes.Bool,
			returnOwnership: move ? 'own' : undefined,
		};
	}
	const getType = typeParam();
	const windowType = typeParam();
	const setType = typeParam();
	const unsetType = typeParam();
	const capacityType = typeParam();
	const transferType = typeParam();
	const simdType = typeParam();
	const simdVector = vectorTypeOf(simdType);
	const bytes = vectorTypeOf(BaseTypes.Uint8);
	const simdSum: SymbolMap['function'] = {
		kind: 'function',
		name: 'simd.sum',
		flags: Flags.Intrinsic,
		parameters: [param('value', vectorTypeOf(BaseTypes.Float32))],
		returnType: BaseTypes.Float32,
	};
	const simdStore: SymbolMap['function'] = {
		kind: 'function',
		name: 'simd.store',
		flags: Flags.Intrinsic,
		typeParams: [simdType],
		parameters: [
			param('buffer', bufferTypeOf(simdType), 'var'),
			param('index', BaseTypes.Int32),
			param('value', simdVector),
		],
		returnType: BaseTypes.Void,
	};
	return SymbolTable<Symbol>({
		true: literal(true, BaseTypes.Bool),
		false: literal(false, BaseTypes.Bool),
		nan: literal(NaN, BaseTypes.Float64),
		infinity: literal(Infinity, BaseTypes.Float64),
		void: literal(undefined, BaseTypes.Void),
		sqrt: directScalar('sqrt', 1, floatTypes),
		abs: directScalar('abs', 1, floatTypes),
		floor: directScalar('floor', 1, floatTypes),
		ceil: directScalar('ceil', 1, floatTypes),
		trunc: directScalar('trunc', 1, floatTypes),
		nearest: directScalar('nearest', 1, floatTypes),
		copysign: directScalar('copysign', 2, floatTypes),
		bits: {
			kind: 'function',
			name: 'bits',
			flags: Flags.None,
			overloads: [
				{
					kind: 'function',
					name: 'bitsFloat32',
					flags: Flags.Intrinsic,
					parameters: [param('x', BaseTypes.Float32)],
					returnType: BaseTypes.Uint32,
				},
				{
					kind: 'function',
					name: 'bitsFloat64',
					flags: Flags.Intrinsic,
					parameters: [param('x', BaseTypes.Float64)],
					returnType: BaseTypes.Uint64,
				},
				{
					kind: 'function',
					name: 'bitsUint64',
					flags: Flags.Intrinsic,
					parameters: [param('x', BaseTypes.Uint64)],
					returnType: BaseTypes.Float64,
				},
			],
		},
		min: directScalar('min', 2, [...integerTypes, ...floatTypes]),
		max: directScalar('max', 2, [...integerTypes, ...floatTypes]),
		length: {
			kind: 'function',
			name: 'length',
			flags: Flags.Intrinsic,
			parameters: [param('s', BaseTypes.Unknown)],
			returnType: BaseTypes.Int32,
		},
		origin: OriginIntrinsic,
		frames: FramesIntrinsic,
		frameAt: FrameAtIntrinsic,
		stack: StackIntrinsic,
		window: {
			kind: 'function',
			name: 'window',
			flags: Flags.Intrinsic,
			returnOwnership: 'borrow',
			returnBorrowOrigins: [0],
			typeParams: [windowType],
			parameters: [
				param('b', bufferTypeOf(windowType, 'either')),
				param('start', BaseTypes.Int32),
				param('end', BaseTypes.Int32),
			],
			returnType: bufferTypeOf(windowType),
		},
		get: {
			kind: 'function',
			name: 'get',
			flags: Flags.None,
			overloads: [
				{
					kind: 'function',
					name: 'get',
					flags: Flags.Intrinsic,
					returnOwnership: 'borrow',
					returnBorrowOrigins: [0],
					typeParams: [getType],
					parameters: [
						param('b', bufferTypeOf(getType, 'either')),
						param('i', BaseTypes.Int32),
					],
					returnType: getType,
				},
				{
					kind: 'function',
					name: 'get',
					flags: Flags.Intrinsic,
					parameters: [param('s', BaseTypes.String), param('i', BaseTypes.Int32)],
					returnType: BaseTypes.Uint8,
				},
			],
		},
		set: {
			kind: 'function',
			name: 'set',
			flags: Flags.Intrinsic,
			typeParams: [setType],
			parameters: [
				param('b', bufferTypeOf(setType, 'either'), 'var'),
				param('i', BaseTypes.Int32),
				param('x', setType, 'own'),
			],
			returnType: BaseTypes.Void,
		},
		unset: {
			kind: 'function',
			name: 'unset',
			flags: Flags.Intrinsic,
			typeParams: [unsetType],
			parameters: [
				param('b', bufferTypeOf(unsetType, 'either'), 'var'),
				param('i', BaseTypes.Int32),
			],
			returnType: BaseTypes.Void,
		},
		capacity: {
			kind: 'function',
			name: 'capacity',
			flags: Flags.Intrinsic,
			typeParams: [capacityType],
			parameters: [param('b', bufferTypeOf(capacityType, 'either'))],
			returnType: BaseTypes.Int32,
		},
		occupied: sparseAccess('occupied'),
		extract: sparseAccess('extract'),
		transfer: {
			kind: 'function',
			name: 'transfer',
			flags: Flags.Intrinsic,
			typeParams: [transferType],
			parameters: [
				param('source', bufferTypeOf(transferType), 'own'),
				param('destination', bufferTypeOf(transferType), 'own'),
			],
			returnType: bufferTypeOf(transferType),
			returnOwnership: 'own',
			returnBorrowOrigins: [1],
		},
		equalMask: {
			kind: 'function',
			name: 'equalMask',
			flags: Flags.Intrinsic,
			parameters: [param('left', bytes), param('right', bytes)],
			returnType: BaseTypes.Uint32,
		},
		simd: {
			kind: 'variable',
			name: 'simd',
			flags: 0,
			type: {
				kind: 'type',
				name: 'simd',
				flags: 0,
				family: 'data',
				size: 4,
				members: {
					sum: param('sum', simdSum),
					store: param('store', simdStore),
				},
			},
		},
		out_buffer: {
			kind: 'function',
			name: 'out_buffer',
			flags: Flags.Intrinsic,
			parameters: [param('s', BaseTypes.String)],
			returnType: BaseTypes.Void,
		},
		// `@` is the external-module operator (`@module.name`). The standard
		// library is a global prelude (bare `out`/`each`/…), not under `@`.
		'@': {
			kind: 'data',
			flags: 0,
			members: {},
		},
	});
}

function opaqueType(name: string, slot: string) {
	return {
		name, kind: 'type', flags: 0, family: 'data', size: 4,
		members: { [slot]: { kind: 'variable', name: slot, flags: 0 } },
	} as const satisfies ResolvedType;
}

export function isStringRead(fn: SymbolMap['function']) {
	return !!(fn.flags & Flags.Intrinsic) && fn.name === 'get' && fn.parameters?.[0]?.type === BaseTypes.String;
}

export function isOpaqueSlot(key: string): boolean {
	return key === '__trace' || key === '__handle';
}

export { hasHandle, isNativeHandle } from '@cxl/gbc.sdk';

export const BaseTypes = {
	Int8: { name: 'Int8', kind: 'type', flags: 0, family: 'int', size: 1 },
	Int16: { name: 'Int16', kind: 'type', flags: 0, family: 'int', size: 2 },
	Int32: { name: 'Int32', kind: 'type', flags: 0, family: 'int', size: 4 },
	Int64: { name: 'Int64', kind: 'type', flags: 0, family: 'int', size: 8 },
	Uint8: { name: 'Uint8', kind: 'type', flags: 0, family: 'uint', size: 1 },
	Uint16: { name: 'Uint16', kind: 'type', flags: 0, family: 'uint', size: 2 },
	Uint32: { name: 'Uint32', kind: 'type', flags: 0, family: 'uint', size: 4 },
	Uint64: { name: 'Uint64', kind: 'type', flags: 0, family: 'uint', size: 8 },
	Float32: { name: 'Float32', kind: 'type', flags: 0, family: 'float', size: 4 },
	Float64: { name: 'Float64', kind: 'type', flags: 0, family: 'float', size: 8 },
	String: { name: 'String', kind: 'type', flags: 0, family: 'string', size: 4 },
	Char: { name: 'Char', kind: 'type', flags: 0, family: 'char', size: 4 },
	Bool: { name: 'Bool', kind: 'type', flags: 0, family: 'bool', size: 1 },
	Void: { name: 'Void', kind: 'type', flags: 0, family: 'void', size: 0 },
	Fn: { name: 'Fn', kind: 'type', flags: 0, family: 'fn', size: 4 },
	Unknown: { name: 'Unknown', kind: 'type', flags: 0, family: 'unknown', size: 0 },
	Trace: opaqueType('Trace', '__trace'),
	NativeHandle: opaqueType('NativeHandle', '__handle'),
	Listener: opaqueType('Listener', '__handle'),
	Pending: opaqueType('Pending', '__handle'),
	Child: opaqueType('Child', '__handle'),
} as const satisfies Record<string, ResolvedType>;

export function TypesSymbolTable() {
	const symbols: Record<string, TypeSymbol> = {};
	for (const [name, type] of Object.entries(BaseTypes))
		symbols[name] = { kind: 'type', name, flags: 0, type };
	symbols.Buffer = BufferSymbol;
	symbols.Slots = SlotsSymbol;
	symbols.Vector = VectorSymbol;
	return SymbolTable<TypeSymbol>(symbols);
}

/** `origin(e: Error): Frame` — the trace reader; Error/Frame types are
 * patched in at program init (they are stdlib types). */
export const OriginIntrinsic: SymbolMap['function'] = {
	kind: 'function',
	name: 'origin',
	flags: Flags.Intrinsic,
	parameters: [{ kind: 'variable', name: 'e', flags: 0 }],
};

/** `frames(e: Error): Int32` — trace chain length (1 outside debug builds). */
export const FramesIntrinsic: SymbolMap['function'] = {
	kind: 'function',
	name: 'frames',
	flags: Flags.Intrinsic,
	parameters: [{ kind: 'variable', name: 'e', flags: 0 }],
	returnType: BaseTypes.Int32,
};

/** `frameAt(e: Error, i: Int32): Frame` — 0 = origin, then innermost-first. */
export const FrameAtIntrinsic: SymbolMap['function'] = {
	kind: 'function',
	name: 'frameAt',
	flags: Flags.Intrinsic,
	parameters: [
		{ kind: 'variable', name: 'e', flags: 0 },
		{ kind: 'variable', name: 'i', flags: 0, type: BaseTypes.Int32 },
	],
};

/** `runtime.stack(e: Error): [Frame]` — the whole trace as a
 * runtime-length collection (a single origin frame outside debug builds).
 * Return type is wired at program init once `Frame` exists. */
export const StackIntrinsic: SymbolMap['function'] = {
	kind: 'function',
	name: 'stack',
	flags: Flags.Intrinsic,
	parameters: [{ kind: 'variable', name: 'e', flags: 0 }],
};
