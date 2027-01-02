import { decodeEscapes } from './literals.js';
import { slotCapacityLimit, inlinePipeOrder, isResourceHost, resourceResults, sleb128, sleb128big, text, uleb128 } from '@cxl/gbc.sdk';
import { checkHostVectorSignature } from './checker.js';

import {
	argumentNodes as argListFromCall,
	composes,
	dispatchArms,
	dispatchArgType,
	literalType,
	memberName,
	mergeValueTypes,
	numericOperation,
	numericOperands,
	numericConversion,
	setDivByZero,
	dataItems,
	dataMemberKeys,
	dataMemberValue,
	staticLength,
	lengthEffects,
	itemValue,
	resolveArgNodes,
	bindCallArguments,
	movedPipeBuffer,
	namedPipeFields,
	pipeArgumentNodes,
	pipeSlot,
	isCopyType,
	isVoidType,
	type BorrowOrigin,
} from './semantic.js';
import {
	bufferTypeOf,
	BaseTypes,
	BufferSymbol,
	Flags,
	classifyEmission,
	isFloatType,
	isHeapType,
	isNativeHandle,
	hasHandle,
	typeOwnsHeap,
	isInt64Type,
	isIntType,
	isCollection,
	isNumericType,
	isStringRead,
	isVectorType,
	isUintType,
	numberLiteralType,
	StackIntrinsic,
} from './symbol-table.js';
import { bindTypeArguments, createSpecializationKey } from './specialization.js';
import type { SpecializationEnvironment } from './specialization.js';
import {
	runtimeErrorType,
	runtimeResultType,
	type RuntimeErrorName,
} from './runtime-errors.js';

import { childNodes, expressionEmitsSequence, hasStageCompletion } from './node.js';
import { preparedInput } from './preparation.js';
import type { BackendNode as Node, BackendNodeMap as NodeMap, ProgramInput, ExpressionContext } from './preparation.js';
import type {
	Symbol as FrontendSymbol,
	SymbolMap as FrontendSymbolMap,
	ResolvedType as FrontendResolvedType,
	Type as FrontendType,
	TypeFamily,
} from './symbol-table.js';
import type { SerialObject, SerialRef } from './bundle.js';

type GbcSymbol = Readonly<FrontendSymbol>;
type SymbolMap = { [K in keyof FrontendSymbolMap]: Readonly<FrontendSymbolMap[K]> };
type ResolvedType = Readonly<FrontendResolvedType>;
type Type = Readonly<FrontendType>;

type ArithmeticNode = NodeMap['+' | '-' | '*' | '/' | '%'];

export interface SpliceInput {
	objects: Map<GbcSymbol, SerialObject>;
	resolveRef: (ref: SerialRef) => GbcSymbol | undefined;
}

type ValueType = ResolvedType & {
	family: Exclude<TypeFamily, 'void' | 'invalid' | 'unknown'>;
};

function hasRuntimeValue(t: Type): t is ValueType {
	return (
		t.kind === 'type' &&
		t.family !== 'void' &&
		t.family !== 'invalid' &&
		t.family !== 'unknown'
	);
}

declare class TextEncoder {
	constructor();
	encode(data: string): Uint8Array;
}

// WASM value type codes
const I32 = 0x7f;

// The stdlib `DivByZero` type, injected at program init so integer
// division codegen can build and tag the error value.
export function setDivByZeroType(t: Type | undefined): void {
	setDivByZero(t);
}
// The stdlib `Trace` and `Frame` types, injected at program init.
// Every Error-composed value carries a hidden one-word `__trace` slot filled
// at construction with a static origin-frame pointer; `origin(e)` retypes it.
let traceType: Type | undefined;
let frameType: Type | undefined;
export function setTraceTypes(
	trace: Type | undefined,
	frame: Type | undefined,
): void {
	traceType = trace;
	frameType = frame;
}
function isTraceComposed(
	t: Type | undefined,
): t is Extract<ResolvedType, { family: 'data' }> {
	return (
		!!t &&
		!!traceType &&
		t.kind === 'type' &&
		t.family === 'data' &&
		composes(t, traceType)
	);
}
const I64 = 0x7e;
const F32 = 0x7d;
const F64 = 0x7c;
const V128 = 0x7b;

const SEC_TYPE = 1;
const SEC_IMPORT = 2;
const SEC_FUNCTION = 3;
const SEC_MEMORY = 5;
const SEC_GLOBAL = 6;
const SEC_EXPORT = 7;
const SEC_CODE = 10;
const SEC_DATA = 11;

const EXTERNAL_FUNC = 0;
const EXTERNAL_MEMORY = 2;

const OP_BLOCK = 0x02;
const OP_LOOP = 0x03;
const OP_IF = 0x04;
const OP_ELSE = 0x05;
const OP_END = 0x0b;
const OP_BR = 0x0c;
const OP_BR_IF = 0x0d;
const OP_RETURN = 0x0f;
const OP_CALL = 0x10;
const OP_RETURN_CALL = 0x12;
const OP_DROP = 0x1a;
const OP_LOCAL_GET = 0x20;
const OP_LOCAL_SET = 0x21;
const OP_LOCAL_TEE = 0x22;
const OP_GLOBAL_GET = 0x23;
const OP_GLOBAL_SET = 0x24;

const OP_I32_LOAD = 0x28;
const OP_I64_LOAD = 0x29;
const OP_F32_LOAD = 0x2a;
const OP_F64_LOAD = 0x2b;
const OP_I32_LOAD8_S = 0x2c;
const OP_I32_LOAD8_U = 0x2d;
const OP_I32_LOAD16_S = 0x2e;
const OP_I32_LOAD16_U = 0x2f;
const OP_I32_STORE = 0x36;
const OP_I64_STORE = 0x37;
const OP_F32_STORE = 0x38;
const OP_F64_STORE = 0x39;
const OP_I32_STORE8 = 0x3a;
const OP_I32_STORE16 = 0x3b;

const OP_I32_CONST = 0x41;
const OP_F64_CONST = 0x44;

const OP_I32_EQZ = 0x45;
const OP_I32_EQ = 0x46;
const OP_I32_NE = 0x47;
const OP_I32_LT_S = 0x48;
const OP_I32_LT_U = 0x49;
const OP_I32_GT_S = 0x4a;
const OP_I32_GT_U = 0x4b;
const OP_I32_LE_S = 0x4c;
const OP_I32_LE_U = 0x4d;
const OP_I32_GE_S = 0x4e;
const OP_I32_GE_U = 0x4f;

const OP_F32_EQ = 0x5b;
const OP_F32_NE = 0x5c;
const OP_F32_LT = 0x5d;
const OP_F32_GT = 0x5e;
const OP_F32_LE = 0x5f;
const OP_F32_GE = 0x60;

const OP_F64_EQ = 0x61;
const OP_F64_NE = 0x62;
const OP_F64_LT = 0x63;
const OP_F64_GT = 0x64;
const OP_F64_LE = 0x65;
const OP_F64_GE = 0x66;

const OP_F32_ABS = 0x8b;
const OP_F32_NEG = 0x8c;
const OP_F32_CEIL = 0x8d;
const OP_F32_FLOOR = 0x8e;
const OP_F32_TRUNC = 0x8f;
const OP_F32_NEAREST = 0x90;
const OP_F32_SQRT = 0x91;
const OP_F32_MIN = 0x96;
const OP_F32_MAX = 0x97;
const OP_F32_COPYSIGN = 0x98;
const OP_F32_ADD = 0x92;
const OP_F32_SUB = 0x93;
const OP_F32_MUL = 0x94;
const OP_F32_DIV = 0x95;
const OP_F64_ABS = 0x99;
const OP_F64_CEIL = 0x9b;
const OP_F64_FLOOR = 0x9c;
const OP_F64_TRUNC = 0x9d;
const OP_F64_NEAREST = 0x9e;
const OP_F64_SQRT = 0x9f;

const OP_I32_ADD = 0x6a;
const OP_I32_SUB = 0x6b;
const OP_I32_MUL = 0x6c;
const OP_I32_DIV_S = 0x6d;
const OP_I32_DIV_U = 0x6e;
const OP_I32_REM_S = 0x6f;
const OP_I32_REM_U = 0x70;
const OP_I32_AND = 0x71;

const OP_I32_OR = 0x72;
const OP_I32_XOR = 0x73;
const OP_I32_SHL = 0x74;
const OP_I32_SHR_S = 0x75;
const OP_I32_SHR_U = 0x76;
const OP_SELECT = 0x1b;

const OP_F64_ADD = 0xa0;
const OP_F64_SUB = 0xa1;
const OP_F64_MUL = 0xa2;
const OP_F64_DIV = 0xa3;
const OP_F64_MIN = 0xa4;
const OP_F64_MAX = 0xa5;
const OP_F64_COPYSIGN = 0xa6;
const OP_F64_NEG = 0x9a;

const OP_SIMD_PREFIX = 0xfd;
const SIMD_V128_LOAD = 0x00;
const SIMD_V128_STORE = 0x0b;
const SIMD_I8X16_SPLAT = 0x0f;
const SIMD_I8X16_EQ = 0x23;
const SIMD_I8X16_BITMASK = 0x64;
const SIMD_F32X4_SPLAT = 0x13;
const SIMD_F32X4_EXTRACT_LANE = 0x1f;
const SIMD_F32X4_ADD = 0xe4;
const SIMD_F32X4_SUB = 0xe5;
const SIMD_F32X4_MUL = 0xe6;
const SIMD_F32X4_DIV = 0xe7;

const OP_F32_CONVERT_I32_S = 0xb2;
const OP_F32_CONVERT_I32_U = 0xb3;
const OP_F32_CONVERT_I64_S = 0xb4;
const OP_F32_CONVERT_I64_U = 0xb5;
const OP_F32_DEMOTE_F64 = 0xb6;
const OP_F64_CONVERT_I32_S = 0xb7;
const OP_F64_CONVERT_I32_U = 0xb8;

const OP_I32_WRAP_I64 = 0xa7;
const OP_I32_TRUNC_F32_S = 0xa8;
const OP_I32_TRUNC_F32_U = 0xa9;
const OP_I32_TRUNC_F64_S = 0xaa;
const OP_I32_TRUNC_F64_U = 0xab;
const OP_I64_EXTEND_I32_S = 0xac;
const OP_I64_EXTEND_I32_U = 0xad;
const OP_I64_TRUNC_F32_S = 0xae;
const OP_I64_TRUNC_F32_U = 0xaf;
const OP_I32_REINTERPRET_F32 = 0xbc;
const OP_I64_REINTERPRET_F64 = 0xbd;
const OP_F32_REINTERPRET_I32 = 0xbe;
const OP_F64_REINTERPRET_I64 = 0xbf;
const OP_I64_TRUNC_F64_S = 0xb0;
const OP_I64_TRUNC_F64_U = 0xb1;
const OP_F64_CONVERT_I64_S = 0xb9;
const OP_F64_CONVERT_I64_U = 0xba;
const OP_F64_PROMOTE_F32 = 0xbb;

const OP_I64_CONST = 0x42;
const OP_I64_ADD = 0x7c;
const OP_I64_SUB = 0x7d;
const OP_I64_MUL = 0x7e;
const OP_I64_DIV_S = 0x7f;
const OP_I64_DIV_U = 0x80;
const OP_I64_REM_S = 0x81;
const OP_I64_REM_U = 0x82;
const OP_I64_EQZ = 0x50;
const OP_I64_EQ = 0x51;
const OP_I64_NE = 0x52;
const OP_I64_LT_S = 0x53;
const OP_I64_LT_U = 0x54;
const OP_I64_GT_S = 0x55;
const OP_I64_GT_U = 0x56;
const OP_I64_LE_S = 0x57;
const OP_I64_LE_U = 0x58;
const OP_I64_GE_S = 0x59;
const OP_I64_GE_U = 0x5a;
const OP_I64_AND = 0x83;
const OP_I64_OR = 0x84;
const OP_I64_XOR = 0x85;
const OP_I64_SHL = 0x86;
const OP_I64_SHR_S = 0x87;
const OP_I64_SHR_U = 0x88;

function name(s: string, out: number[]) {
	const bytes = new TextEncoder().encode(s);
	uleb128(bytes.length, out);
	for (const b of bytes) out.push(b);
}

function section(id: number, payload: number[], out: number[]) {
	out.push(id);
	uleb128(payload.length, out);
	for (const b of payload) out.push(b);
}

function u32le(n: number, out: number[]) {
	out.push(n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff);
}

function f64le(n: number, out: number[]) {
	const buf = new ArrayBuffer(8);
	new DataView(buf).setFloat64(0, n, true);
	const bytes = new Uint8Array(buf);
	for (const b of bytes) out.push(b);
}

function writeFixed5(n: number, out: number[]) {
	for (let i = 0; i < 5; i++) {
		const b = n & 0x7f;
		n >>= 7;
		out.push(i < 4 ? b | 0x80 : b);
	}
}

function patchFixed5(body: number[], offset: number, n: number) {
	for (let i = 0; i < 5; i++) {
		body[offset + i] = (i < 4 ? (n & 0x7f) | 0x80 : n & 0x7f) & 0xff;
		n >>= 7;
	}
}

function emitSimdOpcode(opcode: number, out: number[]): void {
	out.push(OP_SIMD_PREFIX);
	uleb128(opcode, out);
}

interface ModuleType {
	params: number[];
	results: number[];
}

interface ModuleImport {
	mod: string;
	field: string;
	typeIdx: number;
}

interface ModuleFunction {
	typeIdx: number;
	body: number[];
	/** Extra locals declared after parameters, listed individually (one entry per local). */
	locals: number[];
	name?: string;
}

interface ModuleData {
	offset: number;
	bytes: number[];
}

interface ModuleExport {
	name: string;
	kind: number;
	idx: number;
}

interface ModuleGlobal {
	type: number;
	mutable: boolean;
	init: number[];
}

interface Module {
	imports: ModuleImport[];
	types: ModuleType[];
	functions: ModuleFunction[];
	globals: ModuleGlobal[];
	datas: ModuleData[];
	exports: ModuleExport[];
	memoryPages: number;
	memoryMaxPages?: number;
	start?: number;
}

function emitTypesSection(m: Module, out: number[]) {
	if (!m.types.length) return;
	const payload: number[] = [];
	uleb128(m.types.length, payload);
	for (const t of m.types) {
		payload.push(0x60);
		uleb128(t.params.length, payload);
		for (const p of t.params) payload.push(p);
		uleb128(t.results.length, payload);
		for (const r of t.results) payload.push(r);
	}
	section(SEC_TYPE, payload, out);
}

function emitImportsSection(m: Module, out: number[]) {
	if (!m.imports.length) return;
	const payload: number[] = [];
	uleb128(m.imports.length, payload);
	for (const im of m.imports) {
		name(im.mod, payload);
		name(im.field, payload);
		payload.push(EXTERNAL_FUNC);
		uleb128(im.typeIdx, payload);
	}
	section(SEC_IMPORT, payload, out);
}

function emitNameSection(m: Module, out: number[]) {
	const entries: [number, string][] = [];
	m.imports.forEach((im, i) => entries.push([i, im.field]));
	m.functions.forEach((fb, i) => {
		if (fb.name) entries.push([m.imports.length + i, fb.name]);
	});
	if (!entries.length) return;
	const sub: number[] = [];
	uleb128(entries.length, sub);
	for (const [idx, nm] of entries) {
		uleb128(idx, sub);
		name(nm, sub);
	}
	const payload: number[] = [];
	name('name', payload);
	payload.push(1);
	uleb128(sub.length, payload);
	for (const b of sub) payload.push(b);
	section(0, payload, out);
}

function emitGlobalsSection(m: Module, out: number[]) {
	if (!m.globals.length) return;
	const payload: number[] = [];
	uleb128(m.globals.length, payload);
	for (const g of m.globals) {
		payload.push(g.type);
		payload.push(g.mutable ? 1 : 0);
		for (const b of g.init) payload.push(b);
		payload.push(OP_END);
	}
	section(SEC_GLOBAL, payload, out);
}

function emitExportsSection(m: Module, out: number[]) {
	if (!m.exports.length) return;
	const payload: number[] = [];
	uleb128(m.exports.length, payload);
	for (const e of m.exports) {
		name(e.name, payload);
		payload.push(e.kind);
		uleb128(e.idx, payload);
	}
	section(SEC_EXPORT, payload, out);
}

function emitCodeSection(m: Module, out: number[]) {
	if (!m.functions.length) return;
	const payload: number[] = [];
	uleb128(m.functions.length, payload);
	for (const f of m.functions) {
		const body: number[] = [];
		const groups: { count: number; type: number }[] = [];
		for (const t of f.locals) {
			const last = groups[groups.length - 1];
			if (last?.type === t) last.count++;
			else groups.push({ count: 1, type: t });
		}
		uleb128(groups.length, body);
		for (const g of groups) {
			uleb128(g.count, body);
			body.push(g.type);
		}
		for (const b of f.body) body.push(b);
		body.push(OP_END);
		uleb128(body.length, payload);
		for (const b of body) payload.push(b);
	}
	section(SEC_CODE, payload, out);
}

function emitDataSection(m: Module, out: number[]) {
	if (!m.datas.length) return;
	const payload: number[] = [];
	uleb128(m.datas.length, payload);
	for (const d of m.datas) {
		payload.push(0x00);
		payload.push(OP_I32_CONST);
		sleb128(d.offset, payload);
		payload.push(OP_END);
		uleb128(d.bytes.length, payload);
		for (const b of d.bytes) payload.push(b);
	}
	section(SEC_DATA, payload, out);
}

function emitModule(m: Module): Uint8Array {
	const out: number[] = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

	emitTypesSection(m, out);
	emitImportsSection(m, out);

	if (m.functions.length) {
		const payload: number[] = [];
		uleb128(m.functions.length, payload);
		for (const f of m.functions) uleb128(f.typeIdx, payload);
		section(SEC_FUNCTION, payload, out);
	}

	if (m.memoryPages > 0) {
		const payload: number[] = [];
		uleb128(1, payload);
		payload.push(m.memoryMaxPages === undefined ? 0x00 : 0x01);
		uleb128(m.memoryPages, payload);
		if (m.memoryMaxPages !== undefined) uleb128(m.memoryMaxPages, payload);
		section(SEC_MEMORY, payload, out);
	}

	emitGlobalsSection(m, out);
	emitExportsSection(m, out);
	if (m.start !== undefined) {
		const payload: number[] = [];
		uleb128(m.start, payload);
		section(8, payload, out);
	}
	emitCodeSection(m, out);
	emitDataSection(m, out);
	emitNameSection(m, out);

	return new Uint8Array(out);
}

function gbcToWasm(type: Type): number {
	if (type.kind !== 'type')
		throw new Error(`Cannot lower ${type.kind} to a WASM value type`);
	switch (type.family) {
		case 'int':
		case 'uint':
			return type.size > 4 ? I64 : I32;
		case 'float':
			return type.size === 4 ? F32 : F64;
		case 'bool':
		case 'char':
		case 'string':
		case 'fn':
		case 'data':
		case 'buffer':
		case 'union':
		case 'literal':
			return I32;
		case 'vector':
			return V128;
		case 'void':
			throw new Error('Void has no WASM value type');
		case 'emission':
			throw new Error('Emission sequence has no WASM value type');
		case 'invalid':
			throw new Error('Cannot lower invalid type');
		case 'unknown':
			throw new Error('Cannot lower unknown type');
	}
}

function unionPayloadWasm(t: Type): number {
	if (t.kind !== 'type' || t.family !== 'union') return I32;
	if (
		t.members.some(
			member => member.kind === 'type' && member.family === 'vector',
		)
	)
		return V128;
	let maxSize = 0;
	for (const m of t.members)
		if (m.kind === 'type' && m.size > maxSize) maxSize = m.size;
	return maxSize > 4 ? I64 : I32;
}

function wasmTypesOf(t: Type): number[] {
	if (isUnionType(t)) return [unionPayloadWasm(t), I32];
	if (t.kind === 'type' && t.family === 'void') return [];
	return [gbcToWasm(t)];
}

function isUnknownType(t: Type): boolean {
	return t.kind === 'type' && t.family === 'unknown';
}

function isUnionType(t: Type): boolean {
	if (t.kind !== 'type' || t.family !== 'union') return false;
	if (
		t.members.length > 0 &&
		t.members.every(m => m.kind === 'type' && m.family === 'literal')
	)
		return false;
	return true;
}

function isInlineData(t: Type): boolean {
	return t.kind === 'type' && t.family === 'data';
}

function fieldBytes(t: Type): number {
	if (isUnionType(t)) {
		const payload = unionPayloadWasm(t);
		return (payload === V128 ? 16 : payload === I64 ? 8 : 4) + 4;
	}
	if (t.kind === 'type') {
		if (t.family === 'vector') return 16;
		if (t.family === 'float') return t.size === 4 ? 4 : 8;
		if (t.family === 'int' || t.family === 'uint') return t.size;
		if (t.family === 'data') return fieldLayout(t.members).total;
	}
	return 4;
}

function fieldAlign(t: Type): number {
	if (isUnionType(t)) {
		const payload = unionPayloadWasm(t);
		return payload === V128 ? 16 : payload === I64 ? 8 : 4;
	}
	if (t.kind === 'type' && t.family === 'data') {
		let a = 1;
		for (const k of Object.keys(t.members)) {
			const fa = fieldAlign(t.members[k]?.type ?? BaseTypes.Int32);
			if (fa > a) a = fa;
		}
		return a;
	}
	return fieldBytes(t);
}

function layoutTypes(types: Type[]): { offs: number[]; total: number } {
	const offs: number[] = [];
	let off = 0;
	let maxAlign = 1;
	for (const ft of types) {
		const a = fieldAlign(ft);
		const b = fieldBytes(ft);
		off = (off + a - 1) & ~(a - 1);
		offs.push(off);
		off += b;
		if (a > maxAlign) maxAlign = a;
	}
	return { offs, total: (off + maxAlign - 1) & ~(maxAlign - 1) };
}

function fieldLayout(members: Record<string, GbcSymbol>): {
	keys: string[];
	offs: number[];
	total: number;
} {
	const keys = dataMemberKeys(members);
	const { offs, total } = layoutTypes(
		keys.map(k => members[k]?.type ?? BaseTypes.Int32),
	);
	return { keys, offs, total };
}

function fnSignature(fn: SymbolMap['function']): {
	params: number[];
	results: number[];
} {
	const params = (fn.parameters ?? []).flatMap(p => {
		if (!p.type)
			throw new Error(
				`Function "${fn.name ?? '?'}" parameter has no type`,
			);
		return wasmTypesOf(p.type);
	});
	const ret = fn.returnType;
	const results: number[] = ret ? wasmTypesOf(ret) : [];
	return { params, results };
}

function supportsArgumentDrops(t: Type | undefined): boolean {
	return !!t && (isInlineData(t) || isStringType(t) || (t.kind === 'type' && t.family === 'buffer'));
}

function isStringType(t: Type): boolean {
	return t.kind === 'type' && t.family === 'string';
}

function namedData(t: Type): boolean {
	return t.kind === 'type' && t.family === 'data' && t.name !== '__data';
}

interface Fusion {
	/** Drive one emitted value through the downstream stages. Returns the
	 * chain's result type when known — a scalar/void result proves no stage
	 * forwarded the pointer, so the emitter may free a fresh heap temp;
	 * `undefined` means the value escapes (kept as the frame result). */
	emit: (valueType: Type, value?: Node) => Type | undefined;
	targetDepth: number;
}

type Reloc =
	| { kind: 'data'; offset: number; str: string }
	| { kind: 'tag'; offset: number; key: string }
	| { kind: 'global'; offset: number; sym: GbcSymbol };

export type ObjReloc =
	| { kind: 'data'; offset: number; str: string }
	| { kind: 'tag'; offset: number; key: string }
	| { kind: 'global'; offset: number; sym: GbcSymbol }
	| { kind: 'call'; offset: number; sym: GbcSymbol }
	| { kind: 'callrt'; offset: number; rt: string };

export interface LibraryObject {
	sym: GbcSymbol;
	params: number[];
	results: number[];
	locals: number[];
	code: number[];
	relocs: ObjReloc[];
}

type OmittedField = { key: string; type: Type | undefined; from: number };

interface FuncBuilder extends ModuleType {
	deferred?: NodeMap['fn'];
	body: number[];
	locals: number[];
	paramCount: number;
	paramMap: Map<GbcSymbol, number>;
	tagMap?: Map<GbcSymbol, number>;
	returnType: Type;
	callFixups: {
		offset: number;
		builderIdx: number;
		size: number;
		host?: { field: string; params: number[]; results: number[] };
	}[];
	blockDepth: number;
	name?: string;
	fusion?: Fusion;
	loop?: { targetDepth: number; ownedBase: number };
	/** Local index holding the current pipe-stage input value (`$`). */
	dollarLocal?: number;
	dollarTagLocal?: number;
	/** Type of `$` in the current pipe-stage scope. */
	dollarType?: Type;
	/** Block depth that `done` should branch to (inside inline-emit). */
	completion?: {
		depth: number;
		priorOwners?: Set<NonNullable<FuncBuilder['owned']>[number]>;
	};
	/**
	 * When set, a pipe whose stages run out leaves its value on the stack for an
	 * enclosing expression (e.g. a ternary branch) instead of emitting it into
	 * the active `fusion`. `fusion` is still kept so `break` can reach its
	 * `targetDepth`.
	 */
	pipeValue?: boolean;
	/** Heap values owned by this body; still-owned entries are freed at
	 * body exit, `next`-moved ones are released. Union entries branch on
	 * the tag; error-composed values also free their trace chain. `temp`
	 * entries are anonymous argument temporaries — no name can reference
	 * one, so a tail call may free them and still `return_call`. */
	owned?: {
		sym: GbcSymbol;
		localIdx: number;
		tagIdx?: number;
		type?: Type;
		temp?: boolean;
		borrowedOrigins?: readonly BorrowOrigin[];
		conditionalProjection?: boolean;
		/** An owned-in param — every call site feeds it a fresh value, so
		 * this body owns it like a temp, but by its real name (moves and
		 * re-passes release it). Tail calls may free these too. */
		paramOwned?: boolean;
		conditionalMove?: boolean;
		transferred?: number;
		omitted?: OmittedField[];
	}[];
	/** Source line of the fn definition — chain-frame attribution (debug). */
	originLine?: number;
	/** The local currently being bound (`r = <expr>`): a borrow-returning
	 * call inside the expr keys its fresh arg temps to this name, so the
	 * binder adopts them — freed at block exit, or released together with
	 * the binder if it escapes. */
	bindingSym?: GbcSymbol;
	windowBytes?: number;
	windowBase?: number;
	windowInputs?: Map<number, number>;
	selfLoopDepth?: number;
	selfLoopUsed?: boolean;
	relocs?: Reloc[];
	relocTainted?: boolean;
}

export type CompileWasmOptions = ProgramInput & {
	standardState?: ReadonlyMap<GbcSymbol, Node>;
	standardExternals?: ReadonlySet<GbcSymbol>;
	testMode?: boolean;
	debugBuild?: boolean;
	hostExports?: NodeMap['def'][];
	sourcePaths?: Map<string, string>;
	objectSink?: LibraryObject[];
	splice?: SpliceInput;
	maxMemoryPages?: number;
}

function validateMemoryMaxPages(maxMemoryPages: number | undefined): void {
	if (
		maxMemoryPages !== undefined &&
		(!Number.isInteger(maxMemoryPages) ||
			maxMemoryPages < 1 ||
			maxMemoryPages > 65536)
	)
		throw new Error('maxMemoryPages must be an integer between 1 and 65536');
}

export function compileWasm(options: CompileWasmOptions): Uint8Array {
	const {
		testMode = false,
		debugBuild = false,
		hostExports,
		sourcePaths,
		objectSink,
		splice,
		maxMemoryPages,
	} = options;
	const prepared = preparedInput(options);
	const root = prepared.linkedRoot;
	const preparation = prepared.createContext();
	const abiReturns = new Map<SymbolMap['function'], Type>();
	function abiReturnType(symbol: SymbolMap['function']): Type | undefined {
		return abiReturns.get(symbol) ?? symbol.returnType;
	}
	const { pipeArgumentTypes: inferStageArgumentTypes } = preparation.semantic;
	validateMemoryMaxPages(maxMemoryPages);
	const recordObjects = !!objectSink;
	const datas: ModuleData[] = [];
	const enc = new TextEncoder();
	function usesWindow(node: Node): boolean {
		if (node.kind === 'ident') return !!(node.symbol.flags & Flags.Intrinsic) && node.symbol.name === 'window';
		if (node.kind === 'fn' && node.parameters?.some(parameter => parameter.value && usesWindow(parameter.value))) return true;
		if (node.kind === 'fn' || node.kind === 'main' || node.kind === 'test')
			return !!node.statements?.some(usesWindow);
		return childNodes(node).some(child => child && usesWindow(child));
	}
	const windowSize = 12;
	const windows = usesWindow(root);
	let windowStorage = 0;
	let heap = 0;
	const internCache = new Map<string, number>();
	// Every `intern` call while recording a fn for `.gbm` storage must be
	// matched by a `data` reloc (via `emitDataConst`/`dataImm`); an unmatched
	// one means a data offset was baked without a relocation, so the fn is
	// tainted rather than stored with a wrong offset. Counted, not per-fn
	// attributed, so it is snapshotted around each recorded body.
	let internCalls = 0;

	function intern(s: string): number {
		internCalls++;
		const cached = internCache.get(s);
		if (cached !== undefined) return cached;
		const utf8 = enc.encode(s);
		const buf: number[] = [];
		u32le(utf8.length, buf);
		u32le(1, buf);
		for (const b of utf8) buf.push(b);
		const offset = heap;
		datas.push({ offset, bytes: buf });
		heap += buf.length;
		// 4-byte align
		heap = (heap + 3) & ~3;
		internCache.set(s, offset);
		return offset;
	}

	function internWords(words: number[]): number {
		const buf: number[] = [];
		for (const w of words) u32le(w, buf);
		const offset = heap;
		datas.push({ offset, bytes: buf });
		heap += buf.length;
		return offset;
	}

	// A static origin frame `[name, fn, file, line]` (the headerless Frame
	// layout), deduped per construction site. `file` comes from the module
	// loader's source→path registry; single-source compiles have none.
	const frameCache = new Map<string, number>();
	function staticFramePtr(
		typeName: string,
		fnName: string,
		line: number,
		file = '',
	): number {
		const key = `${typeName}\0${fnName}\0${line}\0${file}`;
		const cached = frameCache.get(key);
		if (cached !== undefined) return cached;
		const ptr = internWords([
			intern(typeName),
			intern(fnName),
			intern(file),
			line,
		]);
		frameCache.set(key, ptr);
		return ptr;
	}

	const lexicalNames = new WeakMap<Node, string>();
	const inlineOrigins = new WeakMap<Node, string>();
	function inlineOriginKey(node: Node): Node {
		return node.kind === 'call' && node.children[0].kind === 'typeident' ? node.children[0] : node;
	}

	function recordInlineOrigin(source: NodeMap['fn']): string | undefined {
		const name = lexicalNames.get(source) ?? source.symbol.name;
		if (!name || inlineOrigins.has(source)) return name;
		inlineOrigins.set(source, name);
		const visit = (node: Node): void => {
			if (node.kind === '/' || node.kind === '%' || node.kind === 'call')
				inlineOrigins.set(inlineOriginKey(node), name);
			for (const child of childNodes(node)) if (child) visit(child);
		};
		for (const stmt of source.statements ?? []) visit(stmt);
		return name;
	}

	function runtimeFrame(name: string, node: Node, fn: FuncBuilder): number {
		return staticFramePtr(name, inlineOrigins.get(inlineOriginKey(node)) ?? fn.name ?? 'main', node.line + 1, sourceFileOf(node));
	}

	function sourceFileOf(node: Node): string {
		return sourcePaths?.get(node.source) ?? '';
	}

	const hostImportsByField = new Map<string, number>();
	const imports: ModuleImport[] = [];
	const types: ModuleType[] = [];
	const globals: ModuleGlobal[] = [];
	const windowFrame = globals.length;
	const windowLimit = windowFrame + 1;
	const mainWindowFrame = windowFrame + 2;
	if (windows) for (let i = 0; i < 3; i++)
		globals.push({ type: I32, mutable: false, init: [OP_I32_CONST, 0] });

	// Debug builds: a shadow call stack lives between static data and the
	// heap (below heapStart, so `__free`'s static guard ignores it). Three
	// globals — sp, base, limit — whose inits are patched at assembly once
	// the static segment size is known; instrumentation reads only globals,
	// so no immediates need fixups.
	const SHADOW_BYTES = 4096;
	const shadowSpIdx = debugBuild ? globals.length : -1;
	const shadowBaseIdx = debugBuild ? globals.length + 1 : -1;
	const shadowLimitIdx = debugBuild ? globals.length + 2 : -1;
	if (debugBuild)
		for (let i = 0; i < 3; i++)
			globals.push({
				type: I32,
				mutable: i === 0,
				init: [OP_I32_CONST, 0],
			});

	function emitShadowPush(fn: FuncBuilder, framePtr: number) {
		fn.body.push(OP_GLOBAL_GET);
		uleb128(shadowSpIdx, fn.body);
		fn.body.push(OP_GLOBAL_GET);
		uleb128(shadowLimitIdx, fn.body);
		fn.body.push(0x49); // i32.lt_u — saturate when the region is full
		fn.body.push(OP_IF, 0x40);
		fn.body.push(OP_GLOBAL_GET);
		uleb128(shadowSpIdx, fn.body);
		fn.body.push(OP_I32_CONST);
		sleb128(framePtr, fn.body);
		fn.body.push(OP_I32_STORE);
		uleb128(2, fn.body);
		uleb128(0, fn.body);
		fn.body.push(OP_GLOBAL_GET);
		uleb128(shadowSpIdx, fn.body);
		fn.body.push(OP_I32_CONST, 4, OP_I32_ADD);
		fn.body.push(OP_GLOBAL_SET);
		uleb128(shadowSpIdx, fn.body);
		fn.body.push(OP_END);
	}

	function emitShadowPop(fn: FuncBuilder) {
		fn.body.push(OP_GLOBAL_GET);
		uleb128(shadowSpIdx, fn.body);
		fn.body.push(OP_GLOBAL_GET);
		uleb128(shadowBaseIdx, fn.body);
		fn.body.push(0x4b); // i32.gt_u
		fn.body.push(OP_IF, 0x40);
		fn.body.push(OP_GLOBAL_GET);
		uleb128(shadowSpIdx, fn.body);
		fn.body.push(OP_I32_CONST, 4, OP_I32_SUB);
		fn.body.push(OP_GLOBAL_SET);
		uleb128(shadowSpIdx, fn.body);
		fn.body.push(OP_END);
	}

	/** A tail call replaces the physical frame — mirror it: overwrite the
	 * top shadow entry, leaving depth unchanged (TCO chains collapse). */
	function emitShadowReplaceTop(fn: FuncBuilder, framePtr: number) {
		fn.body.push(OP_GLOBAL_GET);
		uleb128(shadowSpIdx, fn.body);
		fn.body.push(OP_GLOBAL_GET);
		uleb128(shadowBaseIdx, fn.body);
		fn.body.push(0x4b); // i32.gt_u
		fn.body.push(OP_IF, 0x40);
		fn.body.push(OP_GLOBAL_GET);
		uleb128(shadowSpIdx, fn.body);
		fn.body.push(OP_I32_CONST, 4, OP_I32_SUB);
		fn.body.push(OP_I32_CONST);
		sleb128(framePtr, fn.body);
		fn.body.push(OP_I32_STORE);
		uleb128(2, fn.body);
		uleb128(0, fn.body);
		fn.body.push(OP_END);
	}

	/** Map a top-level def's name-symbol to its global index. */
	const globalIdx = new Map<GbcSymbol, number>();
	const globalType = new Map<GbcSymbol, Type>();

	function typeIdx(params: number[], results: number[]): number {
		for (let i = 0; i < types.length; i++) {
			const t = types[i];
			if (
				t?.params.length === params.length &&
				t.results.length === results.length &&
				t.params.every((p, j) => p === params[j]) &&
				t.results.every((r, j) => r === results[j])
			)
				return i;
		}
		types.push({ params, results });
		return types.length - 1;
	}

	function emitHostCall(fn: FuncBuilder, field: string, params: number[], results: number[]) {
		fn.relocTainted = true;
		if (windows && (field === 'stdoutHost' || field === 'stderrHost' || field === 'writeFileHost')) {
			const bytes = allocLocal(fn, I32);
			emitStoreLocal(bytes, fn);
			if (field === 'writeFileHost') {
				const path = allocLocal(fn, I32);
				emitStoreLocal(path, fn);
				emitLoadLocal(path, fn);
				emitLoadLocal(bytes, fn);
				emitLoadLocal(path, fn);
				fn.body.push(OP_I32_CONST, 8, OP_I32_ADD);
			} else emitLoadLocal(bytes, fn);
			emitBufferData(bytes, fn);
			params = [...params, ...params];
		}
		fn.body.push(OP_CALL);
		fn.callFixups.push({ offset: fn.body.length, builderIdx: 0, size: 5, host: { field, params, results } });
		fn.body.push(0, 0, 0, 0, 0);
	}

	function importHost(
		field: string,
		params: number[],
		results: number[],
	): number {
		const existing = hostImportsByField.get(field);
		if (existing !== undefined) return existing;
		const idx = imports.length;
		imports.push({
			mod: 'env',
			field,
			typeIdx: typeIdx(params, results),
		});
		hostImportsByField.set(field, idx);
		return idx;
	}

	const funcBuilders: FuncBuilder[] = [];
	const allocBuilderIdx = funcBuilders.length;
	const allocBuilder: FuncBuilder = {
		params: [I32],
		results: [I32],
		body: [],
		locals: [],
		paramCount: 1,
		paramMap: new Map(),
		returnType: BaseTypes.Int32,
		callFixups: [],
		blockDepth: 0,
		name: '__alloc',
	};
	funcBuilders.push(allocBuilder);
	const streqBuilderIdx = funcBuilders.length;
	const streqBuilder: FuncBuilder = {
		params: [I32, I32],
		results: [I32],
		body: [],
		locals: [I32, I32],
		paramCount: 2,
		paramMap: new Map(),
		returnType: BaseTypes.Bool,
		callFixups: [],
		blockDepth: 0,
		name: '__streq',
	};
	funcBuilders.push(streqBuilder);
	const freeBuilderIdx = funcBuilders.length;
	const freeBuilder: FuncBuilder = {
		params: [I32],
		results: [],
		body: [],
		locals: [I32],
		paramCount: 1,
		paramMap: new Map(),
		returnType: BaseTypes.Void,
		callFixups: [],
		blockDepth: 0,
		name: '__free',
	};
	funcBuilders.push(freeBuilder);
	// __capture(origin) -> chain handle: [count][origin][entries...] copied
	// from the shadow region. Debug builds only.
	const captureBuilderIdx = funcBuilders.length;
	const captureBuilder: FuncBuilder = {
		params: [I32],
		results: [I32],
		body: [],
		locals: [I32, I32],
		paramCount: 1,
		paramMap: new Map(),
		returnType: BaseTypes.Int32,
		callFixups: [],
		blockDepth: 0,
		name: '__capture',
	};
	if (debugBuild) funcBuilders.push(captureBuilder);

	const builderFrames = new Map<number, number>();
	function builderFramePtr(builderIdx: number): number {
		const cached = builderFrames.get(builderIdx);
		if (cached !== undefined) return cached;
		const b = funcBuilders[builderIdx];
		const name = b?.name ?? '?';
		const ptr = staticFramePtr(name, name, b?.originLine ?? 0);
		builderFrames.set(builderIdx, ptr);
		return ptr;
	}
	const fnDefBuilderIdx = new Map<GbcSymbol, number>();
	const fnNodeBySym = new Map<GbcSymbol, NodeMap['fn']>();
	const builderSym = new Map<number, GbcSymbol>();
	const spliceByBuilder = new Map<FuncBuilder, SerialObject>();
	const ownership = preparation.createOwnership(!!hostExports);
	type EmissionType = Extract<ResolvedType, { family: 'emission' }>;

	function resolvedEmissionType(sym: SymbolMap['function'], typeArgs = environment.typeArguments): EmissionType | undefined {
		return preparation.emissionType(sym, typeArgs);
	}

	function hasNonScalarEmission(sym: SymbolMap['function']): boolean {
		const emission = resolvedEmissionType(sym);
		if (emission) return classifyEmission(emission).cardinality === 'many';
		if (sym.returnVariants)
			return (
				sym.returnVariants.length !== 1 ||
				sym.returnVariants.some(variant => variant.length !== 1)
			);
		return (sym.returnTypes?.length ?? 0) > 1;
	}

	function templateHasNonScalarEmission(template: NodeMap['fn']): boolean {
		const emission = resolvedEmissionType(template.symbol);
		if (!emission) return true;
		if (classifyEmission(emission).cardinality === 'many') return true;
		return emission.elements.some(
			type =>
				type.kind === 'type' &&
				(type.family === 'unknown' || type.application),
		);
	}

	/**
	 * Fns with at least one union-typed parameter. They are NOT given an
	 * eager FuncBuilder; each call site monomorphizes a per-signature
	 * specialization via `getOrCreateSpec`.
	 */
	const fnTemplates = new Map<GbcSymbol, NodeMap['fn']>();
	const inferredTemplates = new Set<NodeMap['fn']>();
	const specCache = new Map<string, number>();
	// Depth guard for inlining emit-position calls (re-emission). Bounded
	// recursion (e.g. `each` over fixed-arity data) unrolls; unbounded runtime
	// recursion hits the cap and falls back to a plain call.
	let emitInlineDepth = 0;
	const MAX_EMIT_INLINE = 64;
	// >0 while inlining a generic Sequence template body — gates the per-level
	// slot re-derivation / scalar-lift in driveFnStage so non-generic stages
	// keep the checker's slot types.
	let inTemplateInline = 0;
	const inliningStages = new Set<GbcSymbol | NodeMap['ident']>();
	// A spec's actual return type after type-param and return reduction,
	// keyed by builder index — used so a template call reports the concrete
	// result type, not the template's abstract one.
	const specReturn = new Map<number, Type>();
	// Function-typed params are bound to a concrete function at each call
	// site (monomorphized, never a runtime funcref). Active during a spec body.
	let environment = preparation.createEnvironment();
	const specKey = createSpecializationKey();

	function nominalOf(node: NodeMap['data']): ResolvedType | undefined {
		return preparation.nominalOf(node, environment);
	}

	function originOf(node: NodeMap['call' | 'data']): string | undefined {
		return preparation.originOf(node, environment);
	}

	function stampErrorData(node: Node | undefined, expected: Type | undefined, originFn?: string): void {
		preparation.stampErrorData(node, expected, environment, originFn);
	}

	function typeOf(symbol: GbcSymbol): Type {
		return preparation.typeOf(symbol, environment);
	}

	function functionTypeOf(symbol: GbcSymbol): SymbolMap['function'] | undefined {
		return preparation.functionTypeOf(symbol, environment);
	}

	function boundFunction(symbol: GbcSymbol): SymbolMap['function'] | undefined {
		return environment.bindings.get(symbol);
	}

	function inEnvironment<T>(scope: SpecializationEnvironment, run: () => T): T {
		const previous = environment;
		environment = scope;
		try {
			return run();
		} finally {
			environment = previous;
		}
	}

	function inlineEnvironment<T>(fn: FuncBuilder, scope: SpecializationEnvironment, run: () => T): T {
		const params = fn.paramMap;
		const tags = fn.tagMap;
		fn.paramMap = new Map(params);
		fn.tagMap = tags ? new Map(tags) : undefined;
		try {
			return inEnvironment(scope, run);
		} finally {
			fn.paramMap = params;
			fn.tagMap = tags;
		}
	}

	/**
	 * Resolve a type identifier from a `typeident` node or a defined symbol's
	 * declared type. Falls back to Unknown.
	 */
	function resolveTypeFromNode(node: Node | undefined): Type {
		if (!node) return BaseTypes.Unknown;
		if (node.kind === 'typeident') return typeOf(node.symbol);
		return BaseTypes.Unknown;
	}

	function expressionContext(fn?: FuncBuilder): ExpressionContext {
		return { environment, inputType: fn?.dollarType, symbols: globalType, templates: fnTemplates };
	}

	function inferType(node: Node, fn?: FuncBuilder): Type {
		if (node.kind === 'next' && fn?.fusion) return BaseTypes.Void;
		return preparation.expressionType(node, expressionContext(fn));
	}

	function inferStageReturn(stage: Node, input: Type): Type {
		return preparation.stageReturn(stage, input, expressionContext());
	}

	const fallbackResultType = preparation.valueFallbackType;

	function threadCallResolution(call: NodeMap['call'], fn?: FuncBuilder) {
		return preparation.threadResolution(call, expressionContext(fn));
	}


	/** Convert top of stack to the requested float width if needed. */
	function coerceToFloat(
		have: Type,
		fn: FuncBuilder,
		want: Type = BaseTypes.Float64,
	) {
		if (gbcToWasm(want) === F32) {
			if (isInt64Type(have))
				fn.body.push(
					isUintType(have) ? OP_F32_CONVERT_I64_U : OP_F32_CONVERT_I64_S,
				);
			else if (isIntType(have))
				fn.body.push(
					isUintType(have) ? OP_F32_CONVERT_I32_U : OP_F32_CONVERT_I32_S,
				);
			else if (gbcToWasm(have) === F64) fn.body.push(OP_F32_DEMOTE_F64);
			return;
		}
		if (isInt64Type(have))
			fn.body.push(
				isUintType(have) ? OP_F64_CONVERT_I64_U : OP_F64_CONVERT_I64_S,
			);
		else if (isIntType(have))
			fn.body.push(
				isUintType(have) ? OP_F64_CONVERT_I32_U : OP_F64_CONVERT_I32_S,
			);
		else if (gbcToWasm(have) === F32) fn.body.push(OP_F64_PROMOTE_F32);
	}

	function coerceToInt64(have: Type, fn: FuncBuilder) {
		if (gbcToWasm(have) === I32)
			fn.body.push(
				isUintType(have) ? OP_I64_EXTEND_I32_U : OP_I64_EXTEND_I32_S,
			);
	}

	function normalizeNarrowInteger(target: ResolvedType, fn: FuncBuilder): void {
		if (target.size !== 1 && target.size !== 2) return;
		const bits = target.size === 1 ? 24 : 16;
		if (target.family === 'uint') {
			emitConst(target.size === 1 ? 0xff : 0xffff, fn);
			fn.body.push(OP_I32_AND);
			return;
		}
		emitConst(bits, fn);
		fn.body.push(OP_I32_SHL);
		emitConst(bits, fn);
		fn.body.push(OP_I32_SHR_S);
	}

	function truncateFloatToInt(have: Type, want: Type, fn: FuncBuilder) {
		const sourceIsF32 = gbcToWasm(have) === F32;
		const targetIsI64 = isInt64Type(want);
		const targetIsUint = isUintType(want);
		const op = sourceIsF32
			? targetIsI64
				? targetIsUint
					? OP_I64_TRUNC_F32_U
					: OP_I64_TRUNC_F32_S
				: targetIsUint
					? OP_I32_TRUNC_F32_U
					: OP_I32_TRUNC_F32_S
			: targetIsI64
				? targetIsUint
					? OP_I64_TRUNC_F64_U
					: OP_I64_TRUNC_F64_S
				: targetIsUint
					? OP_I32_TRUNC_F64_U
					: OP_I32_TRUNC_F64_S;
		fn.body.push(op);
	}

	/** Widen a 32-bit-or-narrower int on the stack when an Int64 is wanted. */
	function coerceIntWidth(have: Type, want: Type | undefined, fn: FuncBuilder) {
		if (want && isInt64Type(want) && isIntType(have) && !isInt64Type(have)) {
			coerceToInt64(have, fn);
			return want;
		}
		return have;
	}

	const memberTagMap = new Map<string, number>();
	function memberTagByKey(key: string): number {
		let id = memberTagMap.get(key);
		if (id === undefined) {
			id = memberTagMap.size + 1;
			memberTagMap.set(key, id);
		}
		return id;
	}
	function memberTag(t: Type): number {
		if (t.kind !== 'type') return 0;
		return memberTagByKey(memberKey(t));
	}

	function memberKey(t: Type): string {
		return t.kind === 'type' ? t.family + '#' + memberName(t) : '#';
	}
	function resolveUnionMember(union: Type, have: Type): Type {
		if (
			union.kind === 'type' &&
			union.family === 'union' &&
			have.kind === 'type'
		) {
			for (const m of union.members)
				if (
					m.kind === 'type' &&
					m.family === have.family &&
					memberName(m) === memberName(have)
				)
					return m;
			for (const m of union.members)
				if (m.kind === 'type' && composes(have, m)) return m;
		}
		return have;
	}
	function relocTaint(fn: FuncBuilder) {
		if (fn.relocs) fn.relocTainted = true;
	}

	function dispatchMember(source: Type, arm: Type): Type | undefined {
		if (source.kind !== 'type') return;
		const accepted = arm.kind === 'type' && arm.family === 'union' ? arm.members : [arm];
		return accepted.find(target => memberKey(source) === memberKey(target)) ??
			accepted.find(target => composes(source, target) ||
				(source.family === 'literal' && typeof source.value === 'string' && isStringType(target)));
	}

	function matchingTags(union: Type, arm: Type): number[] {
		if (union.kind !== 'type' || union.family !== 'union') return [];
		const tags = new Set<number>();
		for (const source of union.members) {
			const target = dispatchMember(source, arm);
			if (!target) continue;
			tags.add(memberTag(source));
			if (isStringType(target)) tags.add(memberTag(target));
		}
		return [...tags];
	}

	function bitcastVector(from: number, to: number, fn: FuncBuilder): boolean {
		if (to === V128) {
			const opcode =
				from === I64 ? 0x12 : from === F32 ? 0x13 : from === F64 ? 0x14 : 0x11;
			emitSimdOpcode(opcode, fn.body);
			return true;
		}
		if (from === V128) {
			const opcode =
				to === I64 ? 0x1d : to === F32 ? 0x1f : to === F64 ? 0x21 : 0x1b;
			emitSimdOpcode(opcode, fn.body);
			fn.body.push(0);
			return true;
		}
		return false;
	}

	function bitcast(from: number, to: number, fn: FuncBuilder) {
		if (from === to || bitcastVector(from, to, fn)) return;
		if (from === I32 && to === I64) fn.body.push(OP_I64_EXTEND_I32_U);
		else if (from === I64 && to === I32) fn.body.push(OP_I32_WRAP_I64);
		else if (from === F64 && to === I64) fn.body.push(OP_I64_REINTERPRET_F64);
		else if (from === I64 && to === F64) fn.body.push(OP_F64_REINTERPRET_I64);
		else if (from === F32 && to === I32) fn.body.push(OP_I32_REINTERPRET_F32);
		else if (from === I32 && to === F32) fn.body.push(OP_F32_REINTERPRET_I32);
		else if (from === F32 && to === I64) {
			fn.body.push(OP_I32_REINTERPRET_F32);
			fn.body.push(OP_I64_EXTEND_I32_U);
		} else if (from === I64 && to === F32) {
			fn.body.push(OP_I32_WRAP_I64);
			fn.body.push(OP_F32_REINTERPRET_I32);
		} else throw new Error(`Cannot bitcast wasm type ${from} to ${to}`);
	}

	function coerceToUnion(have: Type, union: Type, fn: FuncBuilder) {
		if (hasRuntimeValue(have))
			bitcast(gbcToWasm(have), unionPayloadWasm(union), fn);
		else {
			fn.body.push(OP_I32_CONST, 0);
			bitcast(I32, unionPayloadWasm(union), fn);
		}
		const m = resolveUnionMember(union, have);
		emitTagConst(memberTag(m), memberKey(m), fn);
	}

	function compileString(node: NodeMap['string'], fn: FuncBuilder): Type {
		const raw = node.value ?? text(node);
		const decoded = decodeEscapes(raw.slice(1, -1), node);
		emitDataConst(decoded, fn);
		return BaseTypes.String;
	}

	function compileNumber(node: NodeMap['number'], fn: FuncBuilder): Type {
		const value = node.value;
		if (node.float) {
			fn.body.push(OP_F64_CONST);
			f64le(Number(value), fn.body);
			return BaseTypes.Float64;
		}
		if (typeof value === 'number') {
			if (value >= -0x80000000 && value <= 0x7fffffff) {
				fn.body.push(OP_I32_CONST);
				sleb128(value | 0, fn.body);
				return BaseTypes.Int32;
			}
			fn.body.push(OP_I64_CONST);
			sleb128big(BigInt(value), fn.body);
			return BaseTypes.Int64;
		}
		fn.body.push(OP_I64_CONST);
		sleb128big(value >= 1n << 63n ? value - (1n << 64n) : value, fn.body);
		return numberLiteralType(value);
	}

	function initializeState(sym: GbcSymbol, init: Node, fn: FuncBuilder): number {
		let index = globalIdx.get(sym);
		if (index === undefined) {
			index = globals.length;
			globals.push({ type: I32, mutable: true, init: [OP_I32_CONST, 0] });
			globalIdx.set(sym, index);
		}
		fn.relocTainted = true;
		fn.body.push(OP_GLOBAL_GET);
		uleb128(index, fn.body);
		fn.body.push(OP_I32_EQZ, OP_IF, 0x40);
		compileExpr(init, fn);
		fn.body.push(OP_GLOBAL_SET);
		uleb128(index, fn.body);
		fn.body.push(OP_END);
		return index;
	}

	function compileIdent(node: NodeMap['ident'], fn: FuncBuilder): Type {
		const sym = node.symbol;
		if (sym.kind === 'literal') {
			const t = typeOf(sym);
			if (t.kind === 'type') {
				if (t.family === 'void')
					throw new Error(
						'"void" is not a value and cannot be emitted; a chain stops on void — use "cond ? value" for conditional emission',
					);
				if (t.family === 'bool') {
					fn.body.push(OP_I32_CONST);
					sleb128(sym.value ? 1 : 0, fn.body);
					return t;
				}
				if (t.family === 'float') {
					fn.body.push(OP_F64_CONST);
					f64le(Number(sym.value), fn.body);
					return t;
				}
			}
		}
		if (sym.kind === 'variable') {
			const localIdx = fn.paramMap.get(sym);
			if (localIdx !== undefined) {
				fn.body.push(OP_LOCAL_GET);
				uleb128(localIdx, fn.body);
				const tagIdx = fn.tagMap?.get(sym);
				if (
					tagIdx !== undefined &&
					isUnionType(typeOf(sym))
				) {
					fn.body.push(OP_LOCAL_GET);
					uleb128(tagIdx, fn.body);
				}
				return typeOf(sym);
			}
			const init = options.standardState?.get(sym);
			const gIdx = init ? initializeState(sym, init, fn) : globalIdx.get(sym);
			if (gIdx !== undefined) {
				fn.body.push(OP_GLOBAL_GET);
				emitGlobalIdx(gIdx, sym, fn);
				return globalType.get(sym) ?? typeOf(sym);
			}
		}
		throw new Error(`Unsupported ident reference: "${sym.name ?? '?'}"`);
	}

	function compileDollar(fn: FuncBuilder): Type {
		if (fn.dollarLocal !== undefined) {
			fn.body.push(OP_LOCAL_GET);
			uleb128(fn.dollarLocal, fn.body);
			if (
				fn.dollarTagLocal !== undefined &&
				fn.dollarType &&
				isUnionType(fn.dollarType)
			) {
				fn.body.push(OP_LOCAL_GET);
				uleb128(fn.dollarTagLocal, fn.body);
			}
			return fn.dollarType ?? BaseTypes.Int32;
		}
		fn.body.push(OP_I32_CONST);
		sleb128(0, fn.body);
		return BaseTypes.Int32;
	}

	// Inline a generic Sequence template (e.g. `each`) in emit
	// position — monomorphize the type-params, inline the body driving the
	// current fusion. Recursive calls re-enter here with a shrunk arg type and
	// terminate when it reduces to Void / empty data.
	function pipeTemplateBails(tbody: Node): boolean {
		if (tbody.kind !== '>>') return false;
		const flat = flattenPipe(tbody.children);
		if (flat[0]?.kind === 'loop') return false;
		const last = flat[flat.length - 1];
		const innerStmts = last?.kind === 'fn' ? last.statements ?? [] : [];
		return innerStmts.length === 1 && innerStmts[0]?.kind !== ',';
	}

	function tryInlineEmitTemplate(
		callNode: NodeMap['call'],
		stages: Node[],
		fn: FuncBuilder,
	): boolean {
		const callee = callNode.children[0];
		if (callee.kind !== 'ident') return false;
		const dispatch = functionTypeOf(callee.symbol);
		const arm = dispatch?.overloads && preparation.semantic.selectCallFunction(dispatch, callNode.children[1], node => inferType(node, fn));
		const template = fnTemplates.get(arm ?? callee.symbol);
		if (!template || !templateHasNonScalarEmission(template)) return false;
		const tStmts = template.statements ?? [];
		const tbody = tStmts[0];
		if (tStmts.length === 1 && tbody?.kind === 'call') return false;
		if (tbody && pipeTemplateBails(tbody)) return false;
		const args = callNode.children[1];
		const argTypes = collectArgTypes(args, fn, template.symbol);
		const a0 = argTypes[0];
		if (
			a0?.kind === 'type' &&
			(a0.family === 'void' ||
				(a0.family === 'data' && Object.keys(a0.members).length === 0))
		)
			return true; // base case: nothing to emit
		const valueParams = template.parameters ?? [];
		const scope = preparation.createEnvironment(environment);
		valueParams.forEach((p, i) => {
			const at = argTypes[i];
			// Leave function-typed params alone — they bind by symbol.
			if (at && typeOf(p.symbol).kind !== 'function') scope.types.set(p.symbol, at);
		});
		return inlineEnvironment(fn, scope, () => {
			const ok = bindInlineParams(valueParams, argListFromCall(args), fn);
			if (ok) {
				inTemplateInline++;
				try {
					compileFnSource(template, stages, fn);
				} finally {
					inTemplateInline--;
				}
			}
			return ok;
		});
	}

	// Re-emit a callee's emissions by inlining its body so its `next`s
	// drive the current fusion (empty stages → emit flows to savedFusion).
	function tryInlineEmitCall(val: Node, fn: FuncBuilder): boolean {
		if (val.kind !== 'call' || !fn.fusion) return false;
		if (emitInlineDepth >= MAX_EMIT_INLINE) return false;
		emitInlineDepth++;
		try {
			return tryInlineEmittingCall(val, [], fn) || tryInlineEmitTemplate(val, [], fn);
		} finally {
			emitInlineDepth--;
		}
	}


	function releaseOwned(fn: FuncBuilder, node: Node | undefined) {
		if (!fn.owned) return;
		if (node?.kind === 'ident')
			fn.owned = fn.owned.filter(o => o.sym !== node.symbol);
		if (!fn.loop || !node) return;
		const local = node.kind === '$' ? fn.dollarLocal : node.kind === 'ident' ? fn.paramMap.get(node.symbol) : undefined;
		if (local !== undefined) releaseLoopBuffer(fn, node.kind === 'ident' ? typeOf(node.symbol) : fn.dollarType, local);
	}

	function releaseLoopBuffer(fn: FuncBuilder, type: Type | undefined, local?: number) {
		if (!fn.loop || !fn.owned || type?.kind !== 'type' || type.family !== 'buffer') return;
		if (local === undefined) {
			local = allocLocal(fn, I32);
			fn.body.push(OP_LOCAL_TEE);
			uleb128(local, fn.body);
		}
		for (const owner of fn.owned.slice(fn.loop.ownedBase)) {
			if (owner.type?.kind !== 'type' || owner.type.family !== 'buffer') continue;
			emitLoadLocal(owner.localIdx, fn);
			emitLoadLocal(local, fn);
			fn.body.push(OP_I32_EQ, OP_IF, 0x40);
			emitConst(0, fn);
			emitStoreLocal(owner.localIdx, fn);
			fn.body.push(OP_END);
		}
	}

	function releaseTailOwned(fn: FuncBuilder, node: Node | undefined) {
		if (!node) return;
		if (node.kind === 'ident') return releaseOwned(fn, node);
		if (node.kind === 'data' && !isTraceComposed(nominalOf(node)))
			return releaseTailOwned(fn, singletonValue(dataItems(node)));
		if (node.kind === 'call')
			for (const origin of ownership.returnedBorrowArguments(node, expressionContext(fn)) ?? [])
				releaseTailOwned(fn, origin);
	}

	function ownableExpr(node: Node, fn?: FuncBuilder): boolean {
		return ownership.ownableExpr(node, expressionContext(fn));
	}

	/** Records own their members (embedding moves ownership), so dropping a
	 * record frees its heap members before its block — string pointer words
	 * directly, nested records by recursing at their inline offset (a member
	 * record is embedded by value, never a separate block). The `__trace`
	 * word may point at a captured heap chain; statics no-op in `__free`,
	 * so freeing every candidate word is uniformly safe. */
	// Free the heap elements of a runtime-length collection `[len][cap][elem…]`
	// with a real loop over `[0,len)`. The block itself is freed by the caller.
	// Scalar/all-scalar-record elements own nothing → no loop.
	function emitCollectionElemFrees(
		loadBase: () => void,
		elemType: Type | undefined,
		fn: FuncBuilder,
		sparse: boolean,
	) {
		if (!typeOwnsHeap(elemType) || elemType?.kind !== 'type') return;
		const stride = fieldBytes(elemType);
		const base = allocLocal(fn, I32);
		const len = allocLocal(fn, I32);
		const i = allocLocal(fn, I32);
		loadBase();
		fn.body.push(OP_LOCAL_TEE);
		uleb128(base, fn.body);
		fn.body.push(OP_I32_LOAD);
		uleb128(2, fn.body);
		uleb128(0, fn.body);
		fn.body.push(OP_LOCAL_SET);
		uleb128(len, fn.body);
		fn.body.push(OP_I32_CONST, 0);
		fn.body.push(OP_LOCAL_SET);
		uleb128(i, fn.body);
		fn.body.push(OP_BLOCK, 0x40);
		fn.blockDepth++;
		fn.body.push(OP_LOOP, 0x40);
		fn.blockDepth++;
		fn.body.push(OP_LOCAL_GET);
		uleb128(i, fn.body);
		fn.body.push(OP_LOCAL_GET);
		uleb128(len, fn.body);
		fn.body.push(OP_I32_GE_S);
		fn.body.push(OP_BR_IF, 1);
		const addr = () => {
			fn.body.push(OP_LOCAL_GET);
			uleb128(base, fn.body);
			fn.body.push(OP_I32_CONST, 8, OP_I32_ADD);
			fn.body.push(OP_LOCAL_GET);
			uleb128(i, fn.body);
			fn.body.push(OP_I32_CONST);
			sleb128(stride, fn.body);
			fn.body.push(OP_I32_MUL);
			fn.body.push(OP_I32_ADD);
		};
		if (sparse) {
			slotBit(base, i, stride, fn).read();
			fn.body.push(OP_IF, 0x40);
		}
		freeMemberAt(addr, undefined, elemType, 0, fn);
		if (sparse) fn.body.push(OP_END);
		fn.body.push(OP_LOCAL_GET);
		uleb128(i, fn.body);
		fn.body.push(OP_I32_CONST, 1, OP_I32_ADD);
		fn.body.push(OP_LOCAL_SET);
		uleb128(i, fn.body);
		fn.body.push(OP_BR, 0);
		fn.body.push(OP_END);
		fn.blockDepth--;
		fn.body.push(OP_END);
		fn.blockDepth--;
	}

	// Free one record member at `off`: a string/`__trace` pointer word directly,
	// a collection member by freeing its elements then its block, a nested
	// record by recursing inline. Scalars own nothing.
	function freeMemberAt(
		loadPtr: () => void,
		key: string | undefined,
		mt: Type | undefined,
		off: number,
		fn: FuncBuilder,
		visiting?: Set<Type>,
	): void {
		if (key === '__trace' || (mt?.kind === 'type' && mt.family === 'string')) {
			loadPtr();
			fn.body.push(OP_I32_LOAD);
			uleb128(2, fn.body);
			uleb128(off, fn.body);
			emitFixedCall(fn, freeBuilderIdx);
			return;
		}
		if (mt?.kind !== 'type') return;
		if (mt.family === 'union' && typeOwnsHeap(mt)) {
			const base = allocLocal(fn, I32);
			const payload = allocLocal(fn, unionPayloadWasm(mt));
			const tag = allocLocal(fn, I32);
			loadPtr();
			emitStoreLocal(base, fn);
			emitFieldRead(base, mt, off, fn);
			emitStoreLocal(tag, fn);
			emitStoreLocal(payload, fn);
			return emitUnionFree(mt, payload, tag, fn, undefined, visiting);
		}
		if (mt.family === 'data')
			return emitDataMemberFrees(loadPtr, mt, fn, off, visiting);
		if (mt.family !== 'buffer') return;
		const eptr = allocLocal(fn, I32);
		loadPtr();
		fn.body.push(OP_I32_LOAD);
		uleb128(2, fn.body);
		uleb128(off, fn.body);
		fn.body.push(OP_LOCAL_SET);
		uleb128(eptr, fn.body);
		const loadEptr = () => {
			fn.body.push(OP_LOCAL_GET);
			uleb128(eptr, fn.body);
		};
		loadEptr();
		fn.body.push(OP_IF, 0x40);
		emitCollectionElemFrees(loadEptr, mt.elem, fn, mt.storage === 'sparse');
		loadEptr();
		emitFixedCall(fn, freeBuilderIdx);
		fn.body.push(OP_END);
	}

	function emitDataMemberFrees(
		loadPtr: () => void,
		t: Type | undefined,
		fn: FuncBuilder,
		base = 0,
		visiting: Set<Type> = new Set(),
	) {
		if (t?.kind !== 'type') return;
		if (t.family === 'buffer') {
			emitCollectionElemFrees(loadPtr, t.elem, fn, t.storage === 'sparse');
			return;
		}
		if (t.family !== 'data') return;
		if (visiting.has(t)) return;
		visiting.add(t);
		const layout = fieldLayout(t.members);
		for (let i = 0; i < layout.keys.length; i++) {
			const key = layout.keys[i];
			if (!key) continue;
			const off = base + (layout.offs[i] ?? 0);
			freeMemberAt(loadPtr, key, t.members[key]?.type, off, fn, visiting);
		}
		visiting.delete(t);
	}

	type DispatchAliases = NonNullable<FuncBuilder['owned']>;

	function loadPayload(local: number, type: Type, fn: FuncBuilder) {
		emitLoadLocal(local, fn);
		if (isUnionType(type)) bitcast(unionPayloadWasm(type), I32, fn);
	}

	function matchAlias(type: Type, value: number, tag: number, alias: DispatchAliases[number], fn: FuncBuilder) {
		loadPayload(value, type, fn);
		loadPayload(alias.localIdx, alias.type ?? BaseTypes.Int32, fn);
		fn.body.push(OP_I32_EQ);
		if (alias.tagIdx !== undefined) {
			emitLoadLocal(alias.tagIdx, fn);
			emitLoadLocal(tag, fn);
			fn.body.push(OP_I32_EQ, OP_I32_AND);
		}
	}

	function emitUnionFree(u: Type, localIdx: number, tagIdx: number, fn: FuncBuilder, aliases?: DispatchAliases, visiting?: Set<Type>) {
		if (u.kind !== 'type' || u.family !== 'union') return;
		const loadPay = () => loadPayload(localIdx, u, fn);
		for (const m of u.members) {
			if (!isHeapType(m)) continue;
			emitLoadLocal(tagIdx, fn);
			emitTagConst(memberTag(m), memberKey(m), fn);
			fn.body.push(OP_I32_EQ);
			for (const alias of aliases ?? []) {
				if (alias.tagIdx === undefined && alias.type && memberKey(alias.type) !== memberKey(m)) continue;
				matchAlias(u, localIdx, tagIdx, alias, fn);
				fn.body.push(OP_I32_EQZ, OP_I32_AND);
			}
			fn.body.push(OP_IF, 0x40);
			emitDataMemberFrees(loadPay, m, fn, 0, visiting);
			loadPay();
			emitFixedCall(fn, freeBuilderIdx);
			fn.body.push(OP_END);
		}
	}

	function emitOwnedFrees(fn: FuncBuilder, from = 0, retained?: Set<DispatchAliases[number]>) {
		if (!fn.owned) return;
		for (const o of fn.owned.slice(from)) {
			if (retained?.has(o)) continue;
			if (o.transferred !== undefined) {
				emitLoadLocal(o.transferred, fn);
				fn.body.push(OP_I32_EQZ, OP_IF, 0x40);
			}
			emitOwnedFree(o, fn);
			if (o.transferred !== undefined) {
				fn.body.push(OP_END);
				emitConst(0, fn);
				emitStoreLocal(o.transferred, fn);
			}
		}
	}

	function emitOwnedFree(o: DispatchAliases[number], fn: FuncBuilder) {
		const u = o.type;
		if (
			o.tagIdx !== undefined &&
			u?.kind === 'type' &&
			u.family === 'union'
		) {
			emitUnionFree(u, o.localIdx, o.tagIdx, fn);
			if (o.conditionalMove) {
				emitConst(0, fn);
				emitStoreLocal(o.tagIdx, fn);
			}
			return;
		}
		const loadPay = () => {
			fn.body.push(OP_LOCAL_GET);
			uleb128(o.localIdx, fn.body);
		};
		if (o.conditionalMove) {
			loadPay();
			fn.body.push(OP_IF, 0x40);
		}
		freeOmitted(o.localIdx, o.omitted, fn);
		emitDataMemberFrees(loadPay, o.type, fn);
		loadPay();
		emitFixedCall(fn, freeBuilderIdx);
		if (o.conditionalMove) {
			emitConst(0, fn);
			emitStoreLocal(o.localIdx, fn);
			fn.body.push(OP_END);
		}
	}

	function compileNext(node: NodeMap['next'], fn: FuncBuilder): Type {
		const val = node.children?.[0];
		if (!fn.fusion || !fn.loop) releaseOwned(fn, val);
		if (fn.fusion) {
			if (!val) return BaseTypes.Void;
			emitOne(val, fn);
			return BaseTypes.Void;
		}
		if (val) return compileExpr(val, fn);
		return BaseTypes.Void;
	}

	/** Push one emission through the fusion; a fresh heap value that the
	 * chain fully consumed (scalar/void drive result — no stage forwarded
	 * the pointer) is freed right after, so fused loops run flat. */
	function emitToFusion(val: Node, t: Type, fn: FuncBuilder) {
		const fusion = fn.fusion;
		if (!fusion) return;
		let tmp: number | undefined;
		if (
			isHeapType(t) &&
			ownableExpr(val, fn)
		) {
			tmp = allocLocal(fn, I32);
			fn.body.push(OP_LOCAL_TEE);
			uleb128(tmp, fn.body);
		}
		const rt = fusion.emit(t, val);
		const idx = tmp;
		if (idx === undefined || rt === undefined || !scalarOrVoidReturn(rt))
			return;
		const loadTmp = () => {
			fn.body.push(OP_LOCAL_GET);
			uleb128(idx, fn.body);
		};
		emitDataMemberFrees(loadTmp, t, fn);
		loadTmp();
		emitFixedCall(fn, freeBuilderIdx);
	}

	function compileNegate(
		node: NodeMap['negate'],
		fn: FuncBuilder,
	): Type {
		const child = node.children[0];
		const t = compileValueExpr(child, fn);
		if (isFloatType(t)) {
			fn.body.push(gbcToWasm(t) === F32 ? OP_F32_NEG : OP_F64_NEG);
			return t;
		}
		const wide = isInt64Type(t);
		const tmp = allocLocal(fn, wide ? I64 : I32);
		fn.body.push(OP_LOCAL_SET);
		uleb128(tmp, fn.body);
		fn.body.push(wide ? OP_I64_CONST : OP_I32_CONST);
		sleb128(0, fn.body);
		fn.body.push(OP_LOCAL_GET);
		uleb128(tmp, fn.body);
		fn.body.push(wide ? OP_I64_SUB : OP_I32_SUB);
		return wide ? BaseTypes.Int64 : BaseTypes.Int32;
	}

	function bitwiseOpcode(
		kind: '|' | '&' | '^' | '<:' | ':>',
		type: Type,
	): number {
		if (kind === ':>' && isUintType(type))
			return isInt64Type(type) ? OP_I64_SHR_U : OP_I32_SHR_U;
		if (isInt64Type(type))
			return kind === '|'
				? OP_I64_OR
				: kind === '&'
					? OP_I64_AND
					: kind === '^'
						? OP_I64_XOR
						: kind === '<:'
							? OP_I64_SHL
							: OP_I64_SHR_S;
		return kind === '|'
			? OP_I32_OR
			: kind === '&'
				? OP_I32_AND
				: kind === '^'
					? OP_I32_XOR
					: kind === '<:'
						? OP_I32_SHL
						: OP_I32_SHR_S;
	}

	function compileBitwise(
		node: NodeMap['|' | '&' | '^' | '<:' | ':>'],
		fn: FuncBuilder,
	): Type {
		const lhs = node.children[0];
		const rhs = node.children[1];
		const type = inferType(node, fn);
		const useWide = isInt64Type(type);
		const actualLt = compileValueExpr(lhs, fn);
		if (useWide) coerceToInt64(actualLt, fn);
		const actualRt = compileValueExpr(rhs, fn);
		if (useWide) coerceToInt64(actualRt, fn);
		fn.body.push(bitwiseOpcode(node.kind, type));
		return type;
	}

	function compileLogical(
		node: NodeMap['||' | '&&'],
		fn: FuncBuilder,
	): Type {
		const lhs = node.children[0];
		const rhs = node.children[1];
		const lt = compileValueExpr(lhs, fn);
		const tmp = allocLocal(fn, gbcToWasm(lt));
		fn.body.push(OP_LOCAL_TEE);
		uleb128(tmp, fn.body);
		if (node.kind === '||') fn.body.push(OP_I32_EQZ);
		fn.body.push(OP_IF);
		fn.body.push(gbcToWasm(lt));
		fn.blockDepth++;
		compileValueExpr(rhs, fn);
		fn.body.push(OP_ELSE);
		fn.body.push(OP_LOCAL_GET);
		uleb128(tmp, fn.body);
		fn.body.push(OP_END);
		fn.blockDepth--;
		return lt;
	}

	const unionOfTypes = mergeValueTypes;

	function coerceFallbackValue(have: Type, result: Type, fn: FuncBuilder): void {
		if (!isUnionType(result)) {
			coerceIntWidth(have, result, fn);
			return;
		}
		if (!isUnionType(have)) {
			coerceToUnion(have, result, fn);
			return;
		}
		const havePayload = unionPayloadWasm(have);
		const resultPayload = unionPayloadWasm(result);
		if (havePayload === resultPayload) return;
		const tag = allocLocal(fn, I32);
		const payload = allocLocal(fn, havePayload);
		emitStoreLocal(tag, fn);
		emitStoreLocal(payload, fn);
		emitLoadLocal(payload, fn);
		bitcast(havePayload, resultPayload, fn);
		emitLoadLocal(tag, fn);
	}

	function withPipeValue<T>(fn: FuncBuilder, compile: () => T): T {
		const savedPipeValue = fn.pipeValue;
		fn.pipeValue = true;
		try {
			return compile();
		} finally {
			fn.pipeValue = savedPipeValue;
		}
	}

	function compileValueExpr(node: Node, fn: FuncBuilder, drops?: ComparisonDrops): Type {
		return withPipeValue(fn, () => compileComparisonValue(node, fn, drops));
	}

	function compileFallbackValue(node: NodeMap['??'], fn: FuncBuilder, drops?: ComparisonDrops): Type {
		const rightNode = node.children[1];
		const left = compileValueExpr(node.children[0], fn, drops);
		if (left.kind === 'type' && left.family === 'void')
			return compileValueExpr(rightNode, fn, drops);
		if (left.kind !== 'type' || left.family !== 'union') return left;
		const voidMember = left.members.find(
			member => member.kind === 'type' && member.family === 'void',
		);
		if (!voidMember) return left;
		const result = fallbackResultType(left, inferType(rightNode, fn));
		const leftTag = allocLocal(fn, I32);
		const leftPayload = allocLocal(fn, unionPayloadWasm(left));
		emitStoreLocal(leftTag, fn);
		emitStoreLocal(leftPayload, fn);
		const resultTag = isUnionType(result) ? allocLocal(fn, I32) : undefined;
		const resultValue = allocLocal(
			fn,
			isUnionType(result) ? unionPayloadWasm(result) : gbcToWasm(result),
		);
		const storeResult = (actual: Type): void => {
			coerceFallbackValue(actual, result, fn);
			if (resultTag !== undefined) emitStoreLocal(resultTag, fn);
			emitStoreLocal(resultValue, fn);
		};
		emitLoadLocal(leftTag, fn);
		emitTagConst(memberTag(voidMember), memberKey(voidMember), fn);
		fn.body.push(OP_I32_EQ);
		const branches = comparisonBranches(fn, drops);
		fn.body.push(OP_IF, 0x40);
		fn.blockDepth++;
		storeResult(compileValueExpr(rightNode, fn, branches?.yes));
		fn.body.push(OP_ELSE);
		emitLoadLocal(leftPayload, fn);
		if (resultTag !== undefined) emitLoadLocal(leftTag, fn);
		else bitcast(unionPayloadWasm(left), gbcToWasm(result), fn);
		storeResult(left);
		fn.body.push(OP_END);
		fn.blockDepth--;
		emitLoadLocal(resultValue, fn);
		if (resultTag !== undefined) emitLoadLocal(resultTag, fn);
		return result;
	}

	function constEvalInt(
		node: Node,
		fn: FuncBuilder,
		seen?: Set<GbcSymbol>,
		effects?: Node[],
	): number | undefined {
		if (node.kind === 'number' && !node.float && typeof node.value === 'number')
			return node.value;
		if (node.kind === 'ident') {
			const sym = node.symbol;
			if (sym.flags & Flags.Variable || seen?.has(sym)) return;
			const definition = sym.definition;
			if (definition?.kind !== 'def') return;
			const visited = seen ?? new Set<GbcSymbol>();
			visited.add(sym);
			return constEvalInt(definition.value, fn, visited);
		}
		if (node.kind === 'call') {
			const callee = node.children[0];
			const arg = node.children[1];
			if (
				callee.kind === 'ident' &&
				callee.symbol.kind === 'function' &&
				callee.symbol.flags & Flags.Intrinsic &&
				callee.symbol.name === 'length' &&
				arg
			) {
				const argument = itemValue(arg);
				effects?.push(...lengthEffects(argument));
				return staticLength(inferType(argument, fn));
			}
		}
		return undefined;
	}

	function constEvalBool(node: Node, fn: FuncBuilder, effects?: Node[]): boolean | undefined {
		if (node.kind === '==' || node.kind === '!=') {
			const a = constEvalInt(node.children[0], fn, undefined, effects);
			const b = constEvalInt(node.children[1], fn, undefined, effects);
			if (a === undefined || b === undefined) return undefined;
			return node.kind === '==' ? a === b : a !== b;
		}
		return undefined;
	}

	function compileKnownCondition(node: Node, fn: FuncBuilder) {
		const effects: Node[] = [];
		const known = constEvalBool(node, fn, effects);
		if (known !== undefined) compileLengthEffects(effects, fn);
		return known;
	}

	function isBottom(n: Node) {
		return n.kind === 'break' || n.kind === 'done';
	}

	function ternaryType(yes: Node, no: Node, fn: FuncBuilder) {
		if (isBottom(yes)) return comparisonValueType(no, fn);
		if (isBottom(no)) return comparisonValueType(yes, fn);
		return unionOfTypes(comparisonValueType(yes, fn), comparisonValueType(no, fn));
	}

	function restoreConditionalOwners(before: NonNullable<FuncBuilder['owned']>, fn: FuncBuilder) {
		const retained = new Set(fn.owned);
		for (const owner of before) {
			if (retained.has(owner)) continue;
			if (fn.paramMap.get(owner.sym) === owner.localIdx && !hasHandle(owner.type)) {
				owner.transferred ??= allocLocal(fn, I32);
				emitConst(1, fn);
				emitStoreLocal(owner.transferred, fn);
			} else {
				owner.conditionalMove = true;
				emitConst(0, fn);
				emitStoreLocal(owner.tagIdx ?? owner.localIdx, fn);
			}
			(fn.owned ??= []).push(owner);
		}
	}

	function compileTernaryBranch(branch: Node, fn: FuncBuilder, target?: ResolvedType, drops?: ComparisonDrops, stored = false, initializer?: RecordType): Type {
		if (drops) return target?.family === 'data'
			? compileInlineView(branch, target, fn, drops)
			: compileComparisonValue(branch, fn, drops);
		const before = fn.owned;
		const type = initializer ? compileRecordInitializer(branch, initializer, fn, true) : compileExpr(branch, fn, target, stored);
		const move = stored || target && hasHandle(target);
		if (move) releaseOwned(fn, branch);
		if (before && fn.owned !== before) restoreConditionalOwners(before, fn);
		if (move && target) return projectOwnedValue(branch, type, target, fn, stored);
		if (branch.kind === 'string' && target?.family === 'union') {
			const literal = literalType(branch);
			if (literal && target.members.some(m => memberKey(m) === memberKey(literal)))
				return literal;
		}
		return type;
	}

	function compileTernary(node: NodeMap['?'], fn: FuncBuilder, target?: ResolvedType, drops?: ComparisonDrops, stored = false, initializer?: RecordType): Type {
		const cond = node.children[0];
		const thenBranch = node.children[1];
		const elseBranch = node.children[2];
		const compileArm = (branch: Node, cleanup?: ComparisonDrops) => {
			const actual = compileTernaryBranch(branch, fn, target, cleanup, stored, initializer);
			const other = branch === thenBranch ? elseBranch : thenBranch;
			if (!target && !cleanup && other && hasHandle(inferType(node, fn)) &&
				ownableExpr(branch, fn) && !ownableExpr(other, fn)) trackConditionalTemp(actual, fn);
			return actual;
		};
		const known = compileKnownCondition(cond, fn);
		if (known !== undefined) {
			const taken = known ? thenBranch : elseBranch;
			if (!taken) return BaseTypes.Void;
			return compileArm(taken, drops);
		}
		compileValueExpr(cond, fn);
		const branches = comparisonBranches(fn, drops);
		fn.body.push(OP_IF);
		if (!elseBranch) {
			fn.body.push(0x40);
			fn.blockDepth++;
			const t = compileTernaryBranch(thenBranch, fn);
			if (fn.fusion && hasRuntimeValue(t)) fn.fusion.emit(t, thenBranch);
			else if (hasRuntimeValue(t)) fn.body.push(OP_DROP);
			fn.body.push(OP_END);
			fn.blockDepth--;
			return BaseTypes.Void;
		}
		const inferred = initializer ?? ternaryType(thenBranch, elseBranch, fn);
		const effective = target && (stored || drops || hasHandle(target)) ? target : isStringType(inferred) && target?.family === 'union' &&
			target.members.some(m => m.kind === 'type' && m.family === 'literal' && typeof m.value === 'string')
			? target : inferred;
		const savedPipeValue = fn.pipeValue;
		fn.pipeValue = true;
		try {
			return compileTernaryValue(
				thenBranch,
				elseBranch,
				effective,
				fn,
				target,
				compileArm,
				branches?.yes,
				branches?.no,
			);
		} finally {
			fn.pipeValue = savedPipeValue;
		}
	}

	function trackConditionalTemp(type: Type, fn: FuncBuilder) {
		if (!typeOwnsHeap(type)) return;
		const tagIdx = isUnionType(type) ? allocLocal(fn, I32) : undefined;
		const localIdx = allocLocal(fn, tagIdx === undefined ? I32 : unionPayloadWasm(type));
		if (tagIdx !== undefined) emitStoreLocal(tagIdx, fn);
		fn.body.push(OP_LOCAL_TEE);
		uleb128(localIdx, fn.body);
		if (tagIdx !== undefined) emitLoadLocal(tagIdx, fn);
		const sym = fn.bindingSym ?? { kind: 'variable' as const, name: '', flags: 0 };
		(fn.owned ??= []).push({ sym, localIdx, tagIdx, type, conditionalMove: true });
	}

	function compileTernaryValue(
		thenBranch: Node,
		elseBranch: Node,
		effective: Type,
		fn: FuncBuilder,
		target: ResolvedType | undefined,
		compileArm: (branch: Node, drops?: ComparisonDrops) => Type,
		yes?: ComparisonDrops,
		no?: ComparisonDrops,
	): Type {
		if (isUnionType(effective)) {
			const payloadLocal = allocLocal(fn, unionPayloadWasm(effective));
			const tagLocal = allocLocal(fn, I32);
			const emitBranch = (branch: Node, drops?: ComparisonDrops) => {
				const t = compileArm(branch, drops);
				if (isBottom(branch)) return;
				coerceFallbackValue(t, effective, fn);
				fn.body.push(OP_LOCAL_SET);
				uleb128(tagLocal, fn.body);
				fn.body.push(OP_LOCAL_SET);
				uleb128(payloadLocal, fn.body);
			};
			fn.body.push(0x40);
			fn.blockDepth++;
			emitBranch(thenBranch, yes);
			fn.body.push(OP_ELSE);
			emitBranch(elseBranch, no);
			fn.body.push(OP_END);
			fn.blockDepth--;
			fn.body.push(OP_LOCAL_GET);
			uleb128(payloadLocal, fn.body);
			fn.body.push(OP_LOCAL_GET);
			uleb128(tagLocal, fn.body);
			return effective;
		}
		const blockType =
			hasRuntimeValue(effective)
				? gbcToWasm(effective)
				: 0x40;
		fn.body.push(blockType);
		fn.blockDepth++;
		const emitValue = (branch: Node, drops?: ComparisonDrops) => {
			const actual = compileArm(branch, drops);
			if (!target) projectBorrowedValue(branch, actual, effective, fn, drops);
		};
		emitValue(thenBranch, yes);
		fn.body.push(OP_ELSE);
		emitValue(elseBranch, no);
		fn.body.push(OP_END);
		fn.blockDepth--;
		return effective;
	}

	function compileComma(node: NodeMap[','], fn: FuncBuilder): Type {
		if (fn.fusion) {
			for (const c of node.children) {
				const t = compileExpr(c, fn);
				if (
					c.kind !== 'next' &&
					c.kind !== 'break' &&
					c.kind !== 'done' &&
					hasRuntimeValue(t)
				)
					fn.fusion.emit(t, c);
			}
			return BaseTypes.Void;
		}
		let last: Type = BaseTypes.Void;
		const children = node.children;
		for (let i = 0; i < children.length; i++) {
			const c = children[i];
			if (!c) continue;
			const t = compileExpr(c, fn);
			last = t;
			if (
				i < children.length - 1 &&
				hasRuntimeValue(t)
			)
				fn.body.push(OP_DROP);
		}
		return last;
	}

	function compileAssign(node: NodeMap['='], fn: FuncBuilder): Type {
		const left = node.children[0];
		const right = node.children[1];
		if (left.kind !== 'ident')
			throw new Error('Only ident assignment supported');
		const sym = left.symbol;
		const rt = compileExpr(right, fn);
		if (sym.kind === 'variable') {
			const localIdx = fn.paramMap.get(sym);
			if (localIdx !== undefined) {
				coerceIntWidth(rt, typeOf(sym), fn);
				fn.body.push(OP_LOCAL_SET);
				uleb128(localIdx, fn.body);
				return BaseTypes.Void;
			}
			const gIdx = globalIdx.get(sym);
			if (gIdx !== undefined) {
				const gt = globalType.get(sym) ?? rt;
				if (isFloatType(gt) && !isFloatType(rt))
					coerceToFloat(rt, fn);
				else coerceIntWidth(rt, gt, fn);
				fn.body.push(OP_GLOBAL_SET);
				emitGlobalIdx(gIdx, sym, fn);
				return BaseTypes.Void;
			}
		}
		throw new Error(`Cannot assign to "${sym.name ?? '?'}" (not bound)`);
	}

	const evaluatedArguments = new Map<FuncBuilder, Map<Node, { type: Type; locals: number[] }>>();

	function needsConditionalProjection(arg: Node, target: Type | undefined, fn: FuncBuilder): target is RecordType {
		return arg.kind === '?' && target?.kind === 'type' && target.family === 'data' &&
			!hasHandle(target) && !evaluatedArguments.get(fn)?.has(arg) &&
			!hasHandle(inferType(arg, fn)) && argumentNeedsProjection(arg, target, fn);
	}

	function compileArgument(arg: Node, fn: FuncBuilder, drops: ComparisonDrops | undefined, param?: GbcSymbol, projection?: RecordType): Type {
		const target = projection ?? param?.type;
		const own = param?.ownership === 'own';
		if ((own || drops) && !projection && needsConditionalProjection(arg, target, fn)) {
			if (own) return compileExpr(arg, fn, target, true);
			if (drops) return withPipeValue(fn, () => compileInlineView(arg, target, fn, drops));
		}
		if (!own && !projection && arg.kind === 'data' && matchesUnionLiteral(arg, target, fn) && !hasHandle(target))
			return withPipeValue(fn, () => compileData(arg, fn, drops, target, true));
		if (!own) return compileValueExpr(arg, fn, drops);
		const inferred = inferType(arg, fn);
		if (target?.kind !== 'type' || !hasHandle(target)) return compileStored(arg, inferred, fn, drops);
		const expected = target.family === 'union' && !isUnionType(inferred)
			? projectedMember(target, inferred) : target;
		return compileStored(arg, expected, fn);
	}

	function withBoundArguments<T>(
		params: readonly GbcSymbol[],
		facts: ReturnType<typeof bindCallArguments>,
		fn: FuncBuilder,
		emit: (bound: Node[]) => T,
		argumentDrops?: (slot: number) => ComparisonDrops | undefined,
		projections?: ReadonlyMap<number, RecordType>,
	): T {
		const diagnostic = facts.errors[0];
		if (diagnostic) throw new Error(diagnostic.message);
		const bound = facts.arguments.filter((arg): arg is Node => !!arg);
		if (!facts.defaulted.length && facts.evaluationOrder.every((slot, index) => slot === index))
			return emit(bound);
		const saved = evaluatedArguments.get(fn);
		const values = new Map(saved);
		const slots = new Map<number, { type: Type; locals: number[] }>();
		evaluatedArguments.set(fn, values);
		try {
			for (const slot of facts.evaluationOrder) {
				const arg = facts.arguments[slot];
				if (!arg || inferType(arg, fn).kind === 'function') continue;
				const compile = () => {
					if (!projections?.has(slot)) stampErrorData(arg, params[slot]?.type);
					return compileArgument(arg, fn, argumentDrops?.(slot), params[slot], projections?.get(slot));
				};
				const type = facts.defaulted.includes(slot)
					? inlineEnvironment(fn, preparation.createEnvironment(environment), () => {
						for (const [index, value] of slots) {
							const parameter = params[index];
							const local = value.locals[0];
							if (!parameter || local === undefined) continue;
							fn.paramMap.set(parameter, local);
							const tag = value.locals[1];
							if (tag !== undefined) (fn.tagMap ??= new Map()).set(parameter, tag);
							environment.types.set(parameter, value.type);
						}
						return compile();
					}) : compile();
				const locals = wasmTypesOf(type).map(wasm => allocLocal(fn, wasm));
				for (const local of [...locals].reverse()) emitStoreLocal(local, fn);
				const value = { type, locals };
				values.set(arg, value);
				slots.set(slot, value);
			}
			return emit(bound);
		} finally {
			if (saved) evaluatedArguments.set(fn, saved);
			else evaluatedArguments.delete(fn);
		}
	}

	function compileExpr(node: Node, fn: FuncBuilder, target?: ResolvedType, stored = false): Type {
		const evaluated = evaluatedArguments.get(fn)?.get(node);
		if (evaluated) {
			for (const local of evaluated.locals) emitLoadLocal(local, fn);
			return evaluated.type;
		}
		switch (node.kind) {
			case 'import':
				return BaseTypes.Void;
			case 'string':
				return compileString(node, fn);
			case 'interp':
				return compileInterp(node, fn);
			case 'number':
				return compileNumber(node, fn);
			case 'ident':
				return compileIdent(node, fn);
			case '@':
				throw new Error('Bare @ cannot be lowered to a value');
			case '$':
				return compileDollar(fn);
			case 'call':
				return compileCall(node, fn);
			case 'next':
				return compileNext(node, fn);
			case 'break': {
				if (!fn.fusion) throw new Error('`break` outside pipe stage');
				if (fn.loop?.targetDepth === fn.fusion.targetDepth) emitOwnedFrees(fn, fn.loop.ownedBase);
				fn.body.push(OP_BR);
				uleb128(fn.blockDepth - fn.fusion.targetDepth, fn.body);
				return BaseTypes.Void;
			}
			case 'done': {
				if (fn.completion) {
					if (fn.completion.priorOwners) emitOwnedFrees(fn, 0, fn.completion.priorOwners);
					fn.body.push(OP_BR);
					uleb128(fn.blockDepth - fn.completion.depth, fn.body);
				} else {
					// Frees for owned locals registered so far; later defs'
					// locals are still zero, and __free(0) no-ops (static
					// guard), so the early return leaks nothing.
					emitOwnedFrees(fn);
					fn.body.push(OP_RETURN);
				}
				return BaseTypes.Void;
			}
			case '+':
			case '-':
			case '*':
			case '/':
			case '%':
				return compileArith(node, fn);
			case 'negate':
				return compileNegate(node, fn);
			case '!': {
				compileValueExpr(node.children[0], fn);
				fn.body.push(OP_I32_EQZ);
				return BaseTypes.Bool;
			}
			case '~': {
				const at = compileValueExpr(node.children[0], fn);
				const wide = isInt64Type(at);
				fn.body.push(wide ? OP_I64_CONST : OP_I32_CONST);
				sleb128(-1, fn.body);
				fn.body.push(wide ? OP_I64_XOR : OP_I32_XOR);
				if (at.kind !== 'type' || !isIntType(at)) return BaseTypes.Int32;
				normalizeNarrowInteger(at, fn);
				return at;
			}
			case '|':
			case '&':
			case '^':
			case '<:':
			case ':>':
				return compileBitwise(node, fn);
			case '||':
			case '&&':
				return compileLogical(node, fn);
			case '==':
			case '!=':
			case '<':
			case '>':
			case '<=':
			case '>=':
				return compileCompare(
					node.kind,
					node.children[0],
					node.children[1],
					fn,
				);
			case '?':
				return compileTernary(node, fn, target, undefined, stored);
			case '??':
				return compileFallbackValue(node, fn);
			case '>>':
				return compilePipe(node.children, fn);
			case '->':
				return compileThread(node, fn);
			case 'data':
				return compileData(node, fn, undefined, target);
			case '.':
				return compileMember(node, fn);
			case 'fn':
				return compileInlineFn(node, fn);
			case ',':
				return compileComma(node, fn);
			case 'propdef': {
				const v = node.value;
				if (v) return compileExpr(v, fn);
				return BaseTypes.Void;
			}
			case '=':
				return compileAssign(node, fn);
			case 'def':
				return compileLocalDef(node, fn);
			case 'loop':
				throw new Error('`loop` outside pipe source not supported');
			default:
				throw new Error(`Unsupported node kind: ${node.kind}`);
		}
	}

	function arithOpcode(
		kind: '+' | '-' | '*' | '/' | '%',
		useFloat: boolean,
		useWide: boolean,
		unsigned = false,
		useFloat32 = false,
	): number {
		if (useFloat) return floatArithOpcode(kind, useFloat32);
		if (useWide)
			return kind === '+'
				? OP_I64_ADD
				: kind === '-'
					? OP_I64_SUB
					: kind === '*'
						? OP_I64_MUL
						: kind === '%'
							? unsigned
								? OP_I64_REM_U
								: OP_I64_REM_S
							: unsigned
								? OP_I64_DIV_U
								: OP_I64_DIV_S;
		return kind === '+'
			? OP_I32_ADD
			: kind === '-'
				? OP_I32_SUB
				: kind === '*'
					? OP_I32_MUL
					: kind === '%'
						? unsigned
							? OP_I32_REM_U
							: OP_I32_REM_S
						: unsigned
							? OP_I32_DIV_U
							: OP_I32_DIV_S;
	}

	function floatArithOpcode(
		kind: '+' | '-' | '*' | '/' | '%',
		useFloat32: boolean,
	): number {
		if (useFloat32)
			return kind === '+'
				? OP_F32_ADD
				: kind === '-'
					? OP_F32_SUB
					: kind === '*'
						? OP_F32_MUL
						: OP_F32_DIV;
		return kind === '+'
			? OP_F64_ADD
			: kind === '-'
				? OP_F64_SUB
				: kind === '*'
					? OP_F64_MUL
					: OP_F64_DIV;
	}

	// Integer `/`/`%` by a divisor not known non-zero returns
	// `Int | DivByZero` — emit a zero-check that builds the tagged error value
	// instead of letting `div_s`/`rem_s` trap. Returns undefined (caller falls
	// through to a plain op) when the checked form doesn't apply.
	function compileCheckedDivMod(
		node: NodeMap['/'] | NodeMap['%'],
		fn: FuncBuilder,
		facts: ReturnType<typeof numericOperation>,
	): Type | undefined {
		const { zeroError, overflowError, wide: useWide, valueType: intType, resultType: result } = facts;
		const payWasm = useWide ? I64 : I32;
		const rhs = node.children[1];
		if (!zeroError && !overflowError) return undefined;
		const lhs = node.children[0];
		const at = compileValueExpr(lhs, fn);
		if (useWide) coerceToInt64(at, fn);
		const dividendLocal = allocLocal(fn, payWasm);
		emitStoreLocal(dividendLocal, fn);
		const bt = compileValueExpr(rhs, fn);
		if (useWide) coerceToInt64(bt, fn);
		const divLocal = allocLocal(fn, payWasm);
		emitStoreLocal(divLocal, fn);
		const payloadLocal = allocLocal(fn, unionPayloadWasm(result));
		const tagLocal = allocLocal(fn, I32);
		const store = (actual: Type): void => {
			coerceFallbackValue(actual, result, fn);
			emitStoreLocal(tagLocal, fn);
			emitStoreLocal(payloadLocal, fn);
		};
		const emitSuccess = (): void => {
			emitLoadLocal(dividendLocal, fn);
			emitLoadLocal(divLocal, fn);
			fn.body.push(
				arithOpcode(
					node.kind,
					false,
					useWide,
					facts.unsigned,
				),
			);
			store(intType);
		};
		const emitOverflowCheck = (): void => {
			if (!overflowError) {
				emitSuccess();
				return;
			}
			emitLoadLocal(dividendLocal, fn);
			if (useWide) {
				fn.body.push(OP_I64_CONST);
				sleb128big(facts.signedMinimum, fn.body);
				fn.body.push(OP_I64_EQ);
			} else {
				emitConst(Number(facts.signedMinimum), fn);
				fn.body.push(OP_I32_EQ);
			}
			emitLoadLocal(divLocal, fn);
			if (useWide) {
				fn.body.push(OP_I64_CONST);
				sleb128big(-1n, fn.body);
				fn.body.push(OP_I64_EQ);
			} else {
				emitConst(-1, fn);
				fn.body.push(OP_I32_EQ);
			}
			fn.body.push(OP_I32_AND, OP_IF, 0x40);
			fn.blockDepth++;
			store(
				emitErrorValue(overflowError, node, fn, [
					{
						name: 'operation',
						emit: () => emitDataConst(`${intType.name} division`, fn),
					},
				]),
			);
			fn.body.push(OP_ELSE);
			emitSuccess();
			fn.body.push(OP_END);
			fn.blockDepth--;
		};
		if (zeroError) {
			emitLoadLocal(divLocal, fn);
			fn.body.push(useWide ? OP_I64_EQZ : OP_I32_EQZ, OP_IF, 0x40);
			fn.blockDepth++;
			store(emitErrorValue(zeroError, node, fn));
			fn.body.push(OP_ELSE);
			emitOverflowCheck();
			fn.body.push(OP_END);
			fn.blockDepth--;
		} else emitOverflowCheck();
		emitLoadLocal(payloadLocal, fn);
		emitLoadLocal(tagLocal, fn);
		return result;
	}

	function compileArith(
		node:
			| NodeMap['+']
			| NodeMap['-']
			| NodeMap['*']
			| NodeMap['/']
			| NodeMap['%'],
		fn: FuncBuilder,
	): Type {
		const lhs = node.children[0];
		const rhs = node.children[1];
		const lt = inferType(lhs, fn);
		const rt = inferType(rhs, fn);
		const vectorResult = compileVectorArith(node, lt, rt, fn);
		if (vectorResult) return vectorResult;
		const divisor = node.kind === '/' || node.kind === '%' ? { value: constEvalInt(rhs, fn) } : undefined;
		const facts = numericOperation(node, lt, rt, divisor);
		const { floatType, wide: useWide, valueType: intType } = facts;
		if (node.kind === '/' || node.kind === '%') {
			const checked = compileCheckedDivMod(node, fn, facts);
			if (checked) return checked;
		}

		const actualLt = compileValueExpr(lhs, fn);
		if (floatType) coerceToFloat(actualLt, fn, floatType);
		else if (useWide) coerceToInt64(actualLt, fn);
		const actualRt = compileValueExpr(rhs, fn);
		if (floatType) coerceToFloat(actualRt, fn, floatType);
		else if (useWide) coerceToInt64(actualRt, fn);

		if (floatType) {
			fn.body.push(
				arithOpcode(
					node.kind,
					true,
					false,
					false,
					gbcToWasm(floatType) === F32,
				),
			);
			return floatType;
		}
		if (!isIntType(actualLt) || !isIntType(actualRt))
			throw new Error(
				`Operator "${node.kind}" requires numeric operands`,
			);
		fn.body.push(arithOpcode(node.kind, false, useWide, facts.unsigned));
		return intType;
	}

	function compileVectorArith(
		node: ArithmeticNode,
		left: Type,
		right: Type,
		fn: FuncBuilder,
	): Type | undefined {
		if (!isVectorType(left) || !isVectorType(right)) return;
		compileExpr(node.children[0], fn);
		compileExpr(node.children[1], fn);
		const opcode = node.kind === '+'
			? SIMD_F32X4_ADD
			: node.kind === '-'
				? SIMD_F32X4_SUB
				: node.kind === '*'
					? SIMD_F32X4_MUL
					: SIMD_F32X4_DIV;
		emitSimdOpcode(opcode, fn.body);
		return left;
	}

	type CompareKind = '==' | '!=' | '<' | '>' | '<=' | '>=';
	function floatCompareOp(kind: CompareKind, f32: boolean): number {
		switch (kind) {
			case '==': return f32 ? OP_F32_EQ : OP_F64_EQ;
			case '!=': return f32 ? OP_F32_NE : OP_F64_NE;
			case '<': return f32 ? OP_F32_LT : OP_F64_LT;
			case '>': return f32 ? OP_F32_GT : OP_F64_GT;
			case '<=': return f32 ? OP_F32_LE : OP_F64_LE;
			case '>=': return f32 ? OP_F32_GE : OP_F64_GE;
		}
	}
	function wideCompareOp(kind: CompareKind, unsigned: boolean): number {
		return kind === '=='
			? OP_I64_EQ
			: kind === '!='
				? OP_I64_NE
				: kind === '<'
					? unsigned ? OP_I64_LT_U : OP_I64_LT_S
					: kind === '>'
						? unsigned ? OP_I64_GT_U : OP_I64_GT_S
						: kind === '<='
							? unsigned ? OP_I64_LE_U : OP_I64_LE_S
							: unsigned ? OP_I64_GE_U : OP_I64_GE_S;
	}
	function intCompareOp(kind: CompareKind, unsigned: boolean): number {
		return kind === '=='
			? OP_I32_EQ
			: kind === '!='
				? OP_I32_NE
				: kind === '<'
					? unsigned ? OP_I32_LT_U : OP_I32_LT_S
					: kind === '>'
						? unsigned ? OP_I32_GT_U : OP_I32_GT_S
						: kind === '<='
							? unsigned ? OP_I32_LE_U : OP_I32_LE_S
							: unsigned ? OP_I32_GE_U : OP_I32_GE_S;
	}
	function compareOpcode(
		kind: CompareKind,
		wasmType: number,
		unsigned = false,
	): number {
		if (wasmType === F32 || wasmType === F64) return floatCompareOp(kind, wasmType === F32);
		if (wasmType === I64) return wideCompareOp(kind, unsigned);
		return intCompareOp(kind, unsigned);
	}

	type ComparisonDrops = (() => void)[];

	function comparisonBranches(fn: FuncBuilder, drops?: ComparisonDrops) {
		if (!drops) return;
		const condition = allocLocal(fn, I32);
		fn.body.push(OP_LOCAL_TEE);
		uleb128(condition, fn.body);
		const yes: ComparisonDrops = [];
		const no: ComparisonDrops = [];
		drops.push(() => {
			if (!yes.length && !no.length) return;
			emitLoadLocal(condition, fn);
			fn.body.push(OP_IF, 0x40);
			for (const drop of yes) drop();
			fn.body.push(OP_ELSE);
			for (const drop of no) drop();
			fn.body.push(OP_END);
		});
		return { yes, no };
	}

	function compileComparisonValue(node: Node, fn: FuncBuilder, drops?: ComparisonDrops): Type {
		if (!drops || evaluatedArguments.get(fn)?.has(node)) return compileExpr(node, fn);
		if (node.kind === '.') return compileMember(node, fn, drops);
		if (node.kind === 'data') return compileData(node, fn, drops);
		if (node.kind === '?') return compileTernary(node, fn, undefined, drops);
		if (node.kind === '??') return compileFallbackValue(node, fn, drops);
		const type = compileExpr(node, fn);
		if (isUnionType(type) && typeOwnsHeap(type) && ownableExpr(node, fn)) {
			const tag = allocLocal(fn, I32);
			const payload = allocLocal(fn, unionPayloadWasm(type));
			emitStoreLocal(tag, fn);
			fn.body.push(OP_LOCAL_TEE);
			uleb128(payload, fn.body);
			emitLoadLocal(tag, fn);
			drops.push(() => emitUnionFree(type, payload, tag, fn));
		} else if (isHeapType(type) && ownableExpr(node, fn)) {
			const local = allocLocal(fn, I32);
			fn.body.push(OP_LOCAL_TEE);
			uleb128(local, fn.body);
			drops.push(() => {
				const load = () => emitLoadLocal(local, fn);
				emitDataMemberFrees(load, type, fn);
				load();
				emitFixedCall(fn, freeBuilderIdx);
			});
		}
		return type;
	}

	function compileCompare(
		kind: CompareKind,
		lhs: Node,
		rhs: Node,
		fn: FuncBuilder,
	): Type {
		const lt = inferType(lhs, fn);
		const rt = inferType(rhs, fn);
		const facts = numericOperands(lt, rt);
		const { floatType } = facts;
		const useWide = facts.wide;

		const equality = kind === '==' || kind === '!=';
		const drops: ComparisonDrops | undefined = equality ? [] : undefined;
		const actualLt = compileValueExpr(lhs, fn, drops);
		if (floatType) coerceToFloat(actualLt, fn, floatType);
		else if (useWide) coerceToInt64(actualLt, fn);
		const actualRt = compileValueExpr(rhs, fn, drops);
		if (floatType) coerceToFloat(actualRt, fn, floatType);
		else if (useWide) coerceToInt64(actualRt, fn);
		if (equality && isStringType(actualLt) && isStringType(actualRt)) {
			emitFixedCall(fn, streqBuilderIdx);
			if (kind === '!=') fn.body.push(OP_I32_EQZ);
		} else {
			const wasmType = floatType ? gbcToWasm(floatType) : useWide ? I64 : I32;
			fn.body.push(compareOpcode(kind, wasmType, facts.unsigned));
		}
		if (drops) for (const drop of drops) drop();
		return BaseTypes.Bool;
	}

	function literalFieldValue(value: Node): Node {
		while (value.kind === '.' && value.children[0].kind === 'data')
			value = memberDataTarget(value.children[0], value.children[1]);
		return value;
	}

	function emitCollectionHeader(args: Node, offset: number, fn: FuncBuilder): Type {
		const drops: ComparisonDrops = [];
		compileComparisonValue(args, fn, drops);
		fn.body.push(OP_I32_LOAD);
		uleb128(2, fn.body);
		uleb128(offset, fn.body);
		for (const drop of drops) drop();
		return BaseTypes.Int32;
	}

	function compileLengthEffects(effects: Node[], fn: FuncBuilder) {
		const drops: ComparisonDrops = [];
		for (const effect of effects) {
			const type = compileComparisonValue(effect, fn, drops);
			if (hasRuntimeValue(type)) {
				fn.body.push(OP_DROP);
				if (isUnionType(type)) fn.body.push(OP_DROP);
			}
		}
		for (const drop of drops) drop();
	}

	function compileLength(args: Node | undefined, fn: FuncBuilder): Type {
		if (!args) throw new Error('length() requires an argument');
		const argument = itemValue(args);
		const size = staticLength(inferType(argument, fn));
		if (size === undefined) return emitCollectionHeader(argument, 0, fn);
		compileLengthEffects(lengthEffects(argument), fn);
		emitConst(size, fn);
		return BaseTypes.Int32;
	}

	function compileTraceIntrinsic(
		name: string,
		args: Node | undefined,
		fn: FuncBuilder,
	): Type {
		const argList = args
			? args.kind === ','
				? args.children
				: [args]
			: [];
		const errArg = argList[0];
		if (!errArg) throw new Error(`${name}() requires an argument`);
		const at = inferType(errArg, fn);
		let off = 0;
		if (at.kind === 'type' && at.family === 'data' && at.members['__trace']) {
			const l = fieldLayout(at.members);
			const idx = l.keys.indexOf('__trace');
			off = idx >= 0 ? (l.offs[idx] ?? 0) : 0;
		}
		compileExpr(errArg, fn);
		fn.body.push(OP_I32_LOAD);
		uleb128(2, fn.body);
		uleb128(off, fn.body);
		if (name === 'frameAt') {
			const iArg = argList[1];
			if (!iArg) throw new Error('frameAt() requires an index');
			const h = allocLocal(fn, I32);
			const iL = allocLocal(fn, I32);
			emitStoreLocal(h, fn);
			compileExpr(iArg, fn);
			emitStoreLocal(iL, fn);
			const count = allocLocal(fn, I32);
			if (!debugBuild) emitConst(1, fn);
			else {
				emitLoadLocal(h, fn);
				fn.body.push(OP_GLOBAL_GET);
				uleb128(shadowLimitIdx, fn.body);
				fn.body.push(0x49, OP_IF, I32);
				emitConst(1, fn);
				fn.body.push(OP_ELSE);
				emitLoadLocal(h, fn);
				fn.body.push(OP_I32_LOAD);
				uleb128(2, fn.body);
				uleb128(0, fn.body);
				fn.body.push(OP_END);
			}
			emitStoreLocal(count, fn);
			emitLoadLocal(iL, fn);
			emitLoadLocal(count, fn);
			fn.body.push(OP_I32_GE_U);
			emitTrapIf(fn);
					if (!debugBuild) {
						emitLoadLocal(h, fn);
						return frameType ?? BaseTypes.Unknown;
					}
					emitLoadLocal(h, fn);
					fn.body.push(OP_GLOBAL_GET);
					uleb128(shadowLimitIdx, fn.body);
					fn.body.push(0x49, OP_IF, I32);
					emitLoadLocal(h, fn);
					fn.body.push(OP_ELSE);
					emitLoadLocal(iL, fn);
					fn.body.push(OP_I32_EQZ, OP_IF, I32);
					emitLoadLocal(h, fn);
					fn.body.push(OP_I32_LOAD);
					uleb128(2, fn.body);
					uleb128(4, fn.body);
					fn.body.push(OP_ELSE);
					emitLoadLocal(h, fn);
					emitLoadLocal(count, fn);
					emitConst(1, fn);
					fn.body.push(OP_I32_SUB);
					emitLoadLocal(iL, fn);
					fn.body.push(OP_I32_SUB);
					emitConst(2, fn);
					fn.body.push(OP_I32_SHL, OP_I32_ADD, OP_I32_LOAD);
					uleb128(2, fn.body);
					uleb128(8, fn.body);
					fn.body.push(OP_END, OP_END);
			return frameType ?? BaseTypes.Unknown;
		}
		// Handle on the stack: below heapStart it IS the (static) origin
		// frame; above, it points at a captured chain [count][origin][…].
		if (!debugBuild) {
			if (name === 'frames') {
				fn.body.push(OP_DROP);
				fn.body.push(OP_I32_CONST, 1);
				return BaseTypes.Int32;
			}
			return frameType ?? BaseTypes.Unknown;
		}
		const h = allocLocal(fn, I32);
		fn.body.push(OP_LOCAL_SET);
		uleb128(h, fn.body);
		if (name === 'frames') {
			fn.body.push(OP_LOCAL_GET);
			uleb128(h, fn.body);
			fn.body.push(OP_GLOBAL_GET);
			uleb128(shadowLimitIdx, fn.body);
			fn.body.push(0x49, OP_IF, I32); // i32.lt_u
			fn.body.push(OP_I32_CONST, 1);
			fn.body.push(OP_ELSE);
			fn.body.push(OP_LOCAL_GET);
			uleb128(h, fn.body);
			fn.body.push(OP_I32_LOAD);
			uleb128(2, fn.body);
			uleb128(0, fn.body);
			fn.body.push(OP_END);
			return BaseTypes.Int32;
		}
		// origin
		fn.body.push(OP_LOCAL_GET);
		uleb128(h, fn.body);
		fn.body.push(OP_GLOBAL_GET);
		uleb128(shadowLimitIdx, fn.body);
		fn.body.push(0x49, OP_IF, I32);
		fn.body.push(OP_LOCAL_GET);
		uleb128(h, fn.body);
		fn.body.push(OP_ELSE);
		fn.body.push(OP_LOCAL_GET);
		uleb128(h, fn.body);
		fn.body.push(OP_I32_LOAD);
		uleb128(2, fn.body);
		uleb128(4, fn.body);
		fn.body.push(OP_END);
		return frameType ?? BaseTypes.Unknown;
	}

	function compileStackIntrinsic(
		args: Node | undefined,
		fn: FuncBuilder,
	): Type {
		// runtime.stack(e): materialize the trace as [len][cap][frame…] —
		// each frame's 16 bytes copied inline, so the result is an
		// ordinary record collection (each/length/member access work).
		if (!args) throw new Error('stack() requires an argument');
		const at = inferType(args, fn);
		let off = 0;
		if (at.kind === 'type' && at.family === 'data' && at.members['__trace']) {
			const l = fieldLayout(at.members);
			const idx = l.keys.indexOf('__trace');
			off = idx >= 0 ? (l.offs[idx] ?? 0) : 0;
		}
		const fSize =
			frameType?.kind === 'type' && frameType.family === 'data'
				? fieldLayout(frameType.members).total
				: 16;
		compileExpr(args, fn);
		fn.body.push(OP_I32_LOAD);
		uleb128(2, fn.body);
		uleb128(off, fn.body);
		const h = allocLocal(fn, I32);
		const b = allocLocal(fn, I32);
		fn.body.push(OP_LOCAL_SET);
		uleb128(h, fn.body);
		const emitSingle = () => {
				fn.body.push(OP_I32_CONST);
				sleb128(8 + fSize, fn.body);
				emitFixedCall(fn, allocBuilderIdx);
				fn.body.push(OP_LOCAL_SET);
				uleb128(b, fn.body);
				fn.body.push(OP_LOCAL_GET);
				uleb128(b, fn.body);
				fn.body.push(OP_I32_CONST, 1);
				fn.body.push(OP_I32_STORE);
				uleb128(2, fn.body);
				uleb128(0, fn.body);
				fn.body.push(OP_LOCAL_GET);
				uleb128(b, fn.body);
				fn.body.push(OP_I32_CONST, 1);
				fn.body.push(OP_I32_STORE);
				uleb128(2, fn.body);
				uleb128(4, fn.body);
				fn.body.push(OP_LOCAL_GET);
				uleb128(b, fn.body);
				fn.body.push(OP_I32_CONST, 8, OP_I32_ADD);
				fn.body.push(OP_LOCAL_GET);
				uleb128(h, fn.body);
				fn.body.push(OP_I32_CONST);
				sleb128(fSize, fn.body);
				fn.body.push(0xfc, 0x0a, 0x00, 0x00);
			};
			if (!debugBuild) {
				emitSingle();
			} else {
				const t = allocLocal(fn, I32);
				const i = allocLocal(fn, I32);
				fn.body.push(OP_LOCAL_GET);
				uleb128(h, fn.body);
				fn.body.push(OP_GLOBAL_GET);
				uleb128(shadowLimitIdx, fn.body);
				fn.body.push(0x49, OP_IF, 0x40); // i32.lt_u: static handle
				emitSingle();
				fn.body.push(OP_ELSE);
				fn.body.push(OP_LOCAL_GET);
				uleb128(h, fn.body);
				fn.body.push(OP_I32_LOAD);
				uleb128(2, fn.body);
				uleb128(0, fn.body);
				fn.body.push(OP_LOCAL_SET);
				uleb128(t, fn.body);
				fn.body.push(OP_LOCAL_GET);
				uleb128(t, fn.body);
				fn.body.push(OP_I32_CONST);
				sleb128(fSize, fn.body);
				fn.body.push(OP_I32_MUL);
				fn.body.push(OP_I32_CONST, 8, OP_I32_ADD);
				emitFixedCall(fn, allocBuilderIdx);
				fn.body.push(OP_LOCAL_SET);
				uleb128(b, fn.body);
				fn.body.push(OP_LOCAL_GET);
				uleb128(b, fn.body);
				fn.body.push(OP_LOCAL_GET);
				uleb128(t, fn.body);
				fn.body.push(OP_I32_STORE);
				uleb128(2, fn.body);
				uleb128(0, fn.body);
				fn.body.push(OP_LOCAL_GET);
				uleb128(b, fn.body);
				fn.body.push(OP_LOCAL_GET);
				uleb128(t, fn.body);
				fn.body.push(OP_I32_STORE);
				uleb128(2, fn.body);
				uleb128(4, fn.body);
				// frame 0 = origin (pointer at h+4)
				fn.body.push(OP_LOCAL_GET);
				uleb128(b, fn.body);
				fn.body.push(OP_I32_CONST, 8, OP_I32_ADD);
				fn.body.push(OP_LOCAL_GET);
				uleb128(h, fn.body);
				fn.body.push(OP_I32_LOAD);
				uleb128(2, fn.body);
				uleb128(4, fn.body);
				fn.body.push(OP_I32_CONST);
				sleb128(fSize, fn.body);
				fn.body.push(0xfc, 0x0a, 0x00, 0x00);
				// frames 1..t-1: entries at h+8, outermost-first — logical i
				// (innermost-first) reads physical t-1-i.
				fn.body.push(OP_I32_CONST, 1);
				fn.body.push(OP_LOCAL_SET);
				uleb128(i, fn.body);
				fn.body.push(OP_BLOCK, 0x40);
				fn.body.push(OP_LOOP, 0x40);
				fn.body.push(OP_LOCAL_GET);
				uleb128(i, fn.body);
				fn.body.push(OP_LOCAL_GET);
				uleb128(t, fn.body);
				fn.body.push(OP_I32_GE_S);
				fn.body.push(OP_BR_IF, 1);
				fn.body.push(OP_LOCAL_GET);
				uleb128(b, fn.body);
				fn.body.push(OP_I32_CONST, 8, OP_I32_ADD);
				fn.body.push(OP_LOCAL_GET);
				uleb128(i, fn.body);
				fn.body.push(OP_I32_CONST);
				sleb128(fSize, fn.body);
				fn.body.push(OP_I32_MUL);
				fn.body.push(OP_I32_ADD);
				fn.body.push(OP_LOCAL_GET);
				uleb128(h, fn.body);
				fn.body.push(OP_LOCAL_GET);
				uleb128(t, fn.body);
				fn.body.push(OP_I32_CONST, 1, OP_I32_SUB);
				fn.body.push(OP_LOCAL_GET);
				uleb128(i, fn.body);
				fn.body.push(OP_I32_SUB);
				fn.body.push(OP_I32_CONST, 2, OP_I32_SHL);
				fn.body.push(OP_I32_ADD);
				fn.body.push(OP_I32_LOAD);
				uleb128(2, fn.body);
				uleb128(8, fn.body);
				fn.body.push(OP_I32_CONST);
				sleb128(fSize, fn.body);
				fn.body.push(0xfc, 0x0a, 0x00, 0x00);
				fn.body.push(OP_LOCAL_GET);
				uleb128(i, fn.body);
				fn.body.push(OP_I32_CONST, 1, OP_I32_ADD);
				fn.body.push(OP_LOCAL_SET);
				uleb128(i, fn.body);
				fn.body.push(OP_BR, 0);
				fn.body.push(OP_END);
				fn.body.push(OP_END);
				fn.body.push(OP_END);
			}
		fn.body.push(OP_LOCAL_GET);
		uleb128(b, fn.body);
		return StackIntrinsic.returnType ?? BaseTypes.Unknown;
	}

	function compileBoundIntrinsic(target: SymbolMap['function'], args: Node | undefined, fn: FuncBuilder): Type {
		const drops: ComparisonDrops | undefined = isStringRead(target) ? [] : undefined;
		const params = target.parameters ?? [];
		const result = withBoundArguments(params, bindCallArguments(params, argListFromCall(args)), fn, bound => {
			const first = bound[0];
			const normalized: Node | undefined = bound.length > 1 && first
				? { ...first, kind: ',', children: bound } : first;
			if (target.name === 'get' || target.name === 'unset' || target.name === 'occupied' || target.name === 'extract')
				return compileBufferSlot(target.name, normalized, fn, drops);
			return compileIntrinsic(target.name ?? '', normalized, fn);
		}, slot => slot === 0 ? drops : undefined);
		if (drops) for (const drop of drops) drop();
		return result;
	}

	function compileIntrinsic(
		name: string,
		args: Node | undefined,
		fn: FuncBuilder,
	): Type {
		const foundation = compileFloatFoundation(name, args, fn);
		if (foundation) return foundation;
		if (name === 'equalMask') {
			for (const arg of bufArgList(args)) compileExpr(arg, fn);
			emitSimdOpcode(SIMD_I8X16_EQ, fn.body);
			emitSimdOpcode(SIMD_I8X16_BITMASK, fn.body);
			return BaseTypes.Uint32;
		}
		if (name === 'simd.sum') return compileVectorSum(args, fn);
		if (name === 'simd.store') return compileVectorStore(args, fn);
		switch (name) {
			case 'sqrtFloat32':
				return compileFloatIntrinsic(
					args,
					fn,
					BaseTypes.Float32,
					OP_F32_SQRT,
					1,
				);
			case 'sqrtFloat64':
				return compileFloatIntrinsic(
					args,
					fn,
					BaseTypes.Float64,
					OP_F64_SQRT,
					1,
				);
			case 'absFloat32':
				return compileFloatIntrinsic(
					args,
					fn,
					BaseTypes.Float32,
					OP_F32_ABS,
					1,
				);
			case 'absFloat64':
				return compileFloatIntrinsic(
					args,
					fn,
					BaseTypes.Float64,
					OP_F64_ABS,
					1,
				);
			case 'floorFloat32':
				return compileFloatIntrinsic(
					args,
					fn,
					BaseTypes.Float32,
					OP_F32_FLOOR,
					1,
				);
			case 'floorFloat64':
				return compileFloatIntrinsic(
					args,
					fn,
					BaseTypes.Float64,
					OP_F64_FLOOR,
					1,
				);
			case 'ceilFloat32':
				return compileFloatIntrinsic(
					args,
					fn,
					BaseTypes.Float32,
					OP_F32_CEIL,
					1,
				);
			case 'ceilFloat64':
				return compileFloatIntrinsic(
					args,
					fn,
					BaseTypes.Float64,
					OP_F64_CEIL,
					1,
				);
			case 'truncFloat32':
				return compileFloatIntrinsic(
					args,
					fn,
					BaseTypes.Float32,
					OP_F32_TRUNC,
					1,
				);
			case 'truncFloat64':
				return compileFloatIntrinsic(
					args,
					fn,
					BaseTypes.Float64,
					OP_F64_TRUNC,
					1,
				);
			case 'minFloat32':
				return compileFloatIntrinsic(
					args,
					fn,
					BaseTypes.Float32,
					OP_F32_MIN,
					2,
				);
			case 'minFloat64':
				return compileFloatIntrinsic(
					args,
					fn,
					BaseTypes.Float64,
					OP_F64_MIN,
					2,
				);
			case 'maxFloat32':
				return compileFloatIntrinsic(
					args,
					fn,
					BaseTypes.Float32,
					OP_F32_MAX,
					2,
				);
			case 'maxFloat64':
				return compileFloatIntrinsic(
					args,
					fn,
					BaseTypes.Float64,
					OP_F64_MAX,
					2,
				);
			case 'minInt8':
				return compileIntMinMax(args, fn, BaseTypes.Int8, 'min');
			case 'minInt16':
				return compileIntMinMax(args, fn, BaseTypes.Int16, 'min');
			case 'minInt32':
				return compileIntMinMax(args, fn, BaseTypes.Int32, 'min');
			case 'minInt64':
				return compileIntMinMax(args, fn, BaseTypes.Int64, 'min');
			case 'minUint8':
				return compileIntMinMax(args, fn, BaseTypes.Uint8, 'min');
			case 'minUint16':
				return compileIntMinMax(args, fn, BaseTypes.Uint16, 'min');
			case 'minUint32':
				return compileIntMinMax(args, fn, BaseTypes.Uint32, 'min');
			case 'minUint64':
				return compileIntMinMax(args, fn, BaseTypes.Uint64, 'min');
			case 'maxInt8':
				return compileIntMinMax(args, fn, BaseTypes.Int8, 'max');
			case 'maxInt16':
				return compileIntMinMax(args, fn, BaseTypes.Int16, 'max');
			case 'maxInt32':
				return compileIntMinMax(args, fn, BaseTypes.Int32, 'max');
			case 'maxInt64':
				return compileIntMinMax(args, fn, BaseTypes.Int64, 'max');
			case 'maxUint8':
				return compileIntMinMax(args, fn, BaseTypes.Uint8, 'max');
			case 'maxUint16':
				return compileIntMinMax(args, fn, BaseTypes.Uint16, 'max');
			case 'maxUint32':
				return compileIntMinMax(args, fn, BaseTypes.Uint32, 'max');
			case 'maxUint64':
				return compileIntMinMax(args, fn, BaseTypes.Uint64, 'max');
		}
		if (name === 'window') return compileWindow(args, fn);
		if (name === 'length') return compileLength(args, fn);
		if (name === 'set') return compileBufferSet(args, fn);
		if (name === 'capacity') return compileBufferCap(args, fn);
		if (name === 'transfer') return compileBufferTransfer(args, fn);
		if (name === 'origin' || name === 'frames' || name === 'frameAt')
			return compileTraceIntrinsic(name, args, fn);
		if (name === 'stack') return compileStackIntrinsic(args, fn);
		if (name === 'out_buffer') {
			if (!args) throw new Error('out_buffer() requires an argument');
			compileExpr(args, fn);
			const buf = allocLocal(fn, I32);
			emitStoreLocal(buf, fn);
			emitBufferData(buf, fn);
			emitLoadLocal(buf, fn);
			fn.body.push(OP_I32_LOAD);
			uleb128(2, fn.body);
			uleb128(0, fn.body);
			emitHostCall(fn, 'out_buffer', [I32, I32], []);
			if (ownableExpr(args, fn)) {
				emitLoadLocal(buf, fn);
				emitFixedCall(fn, freeBuilderIdx);
			}
			return BaseTypes.Void;
		}
		throw new Error(`Unknown intrinsic: "${name}"`);
	}

	function compileFloatFoundation(
		name: string,
		args: Node | undefined,
		fn: FuncBuilder,
	): ResolvedType | undefined {
		switch (name) {
			case 'nearestFloat32':
				return compileFloatIntrinsic(
					args,
					fn,
					BaseTypes.Float32,
					OP_F32_NEAREST,
					1,
				);
			case 'nearestFloat64':
				return compileFloatIntrinsic(
					args,
					fn,
					BaseTypes.Float64,
					OP_F64_NEAREST,
					1,
				);
			case 'copysignFloat32':
				return compileFloatIntrinsic(
					args,
					fn,
					BaseTypes.Float32,
					OP_F32_COPYSIGN,
					2,
				);
			case 'copysignFloat64':
				return compileFloatIntrinsic(
					args,
					fn,
					BaseTypes.Float64,
					OP_F64_COPYSIGN,
					2,
				);
			case 'bitsFloat32':
			case 'bitsFloat64':
			case 'bitsUint64': {
				const values = bufArgList(args);
				const value = values[0];
				if (!value || values.length !== 1)
					throw new Error('bits requires 1 argument');
				compileExpr(value, fn);
				if (name === 'bitsFloat32') {
					bitcast(F32, I32, fn);
					return BaseTypes.Uint32;
				}
				if (name === 'bitsUint64') {
					bitcast(I64, F64, fn);
					return BaseTypes.Float64;
				}
				bitcast(F64, I64, fn);
				return BaseTypes.Uint64;
			}
		}
	}

	function compileFloatIntrinsic(
		args: Node | undefined,
		fn: FuncBuilder,
		type: ResolvedType,
		opcode: number,
		arity: 1 | 2,
	): ResolvedType {
		const values = bufArgList(args);
		if (values.length !== arity)
			throw new Error(`Float intrinsic requires ${arity} argument(s)`);
		for (const value of values) {
			const actual = compileExpr(value, fn);
			if (actual !== type) coerceToFloat(actual, fn, type);
		}
		fn.body.push(opcode);
		return type;
	}

	function compileIntMinMax(
		args: Node | undefined,
		fn: FuncBuilder,
		type: ResolvedType,
		operation: 'min' | 'max',
	): ResolvedType {
		const values = bufArgList(args);
		const left = values[0];
		const right = values[1];
		if (!left || !right || values.length !== 2)
			throw new Error(`Integer ${operation} requires 2 arguments`);
		const wasmType = gbcToWasm(type);
		const leftLocal = allocLocal(fn, wasmType);
		coerceIntWidth(compileExpr(left, fn), type, fn);
		emitStoreLocal(leftLocal, fn);
		const rightLocal = allocLocal(fn, wasmType);
		coerceIntWidth(compileExpr(right, fn), type, fn);
		emitStoreLocal(rightLocal, fn);
		emitLoadLocal(leftLocal, fn);
		emitLoadLocal(rightLocal, fn);
		emitLoadLocal(leftLocal, fn);
		emitLoadLocal(rightLocal, fn);
		fn.body.push(
			compareOpcode(
				operation === 'min' ? '<' : '>',
				wasmType,
				isUintType(type),
			),
			OP_SELECT,
		);
		return type;
	}

	function compileCheckedFloatToInt(
		target: ResolvedType,
		node: NodeMap['call'],
		argument: Node,
		fn: FuncBuilder,
		facts: NonNullable<ReturnType<typeof numericConversion>>,
	): Type {
		const have = compileExpr(argument, fn);
		const sourceLocal = allocLocal(fn, gbcToWasm(have));
		emitStoreLocal(sourceLocal, fn);
		const emitAsFloat64 = (): void => {
			emitLoadLocal(sourceLocal, fn);
			if (gbcToWasm(have) === F32) fn.body.push(OP_F64_PROMOTE_F32);
		};
		const { minimum, maximum } = facts;
		emitAsFloat64();
		emitAsFloat64();
		fn.body.push(OP_F64_NE);
		emitAsFloat64();
		fn.body.push(OP_F64_CONST);
		f64le(minimum, fn.body);
		fn.body.push(OP_F64_LT, OP_I32_OR);
		emitAsFloat64();
		fn.body.push(OP_F64_CONST);
		f64le(maximum, fn.body);
		fn.body.push(OP_F64_GE, OP_I32_OR);
		return emitCheckedRuntimeResult(
			'NumericOverflow',
			target,
			node,
			fn,
			() => {
				emitLoadLocal(sourceLocal, fn);
				truncateFloatToInt(have, target, fn);
				normalizeNarrowInteger(target, fn);
			},
			[
				{
					name: 'operation',
					emit: () => emitDataConst(`${target.name} conversion`, fn),
				},
			],
			facts.resultType,
		);
	}

	function compileScalarCtor(
		target: ResolvedType,
		node: NodeMap['call'],
		fn: FuncBuilder,
	): Type {
		const args = node.children[1];
		if (!args) throw new Error(`${target.name}() requires an argument`);
		const inferred = inferType(args, fn);
		const facts = numericConversion(target, args, inferred, preparation.hasNumericArm(arg => inferType(arg, fn)));
		if (facts?.checked) return compileCheckedFloatToInt(target, node, args, fn, facts);
		const t = compileExpr(args, fn);
		if (target.family === 'float') {
			if (!isFloatType(t) || gbcToWasm(t) !== gbcToWasm(target))
				coerceToFloat(t, fn, target);
			return target;
		}
		if (target.size === 8) {
			if (isFloatType(t)) truncateFloatToInt(t, target, fn);
			else if (target.family === 'uint' && gbcToWasm(t) === I32)
				fn.body.push(OP_I64_EXTEND_I32_U);
			else coerceToInt64(t, fn);
			return target;
		}
		if (isFloatType(t)) truncateFloatToInt(t, target, fn);
		else if (gbcToWasm(t) === I64) fn.body.push(OP_I32_WRAP_I64);
		normalizeNarrowInteger(target, fn);
		return target;
	}

	function emitLoadLocal(local: number, fn: FuncBuilder) {
		fn.body.push(OP_LOCAL_GET);
		uleb128(local, fn.body);
	}

	function emitStoreLocal(local: number, fn: FuncBuilder) {
		fn.body.push(OP_LOCAL_SET);
		uleb128(local, fn.body);
	}

	function emitConst(value: number, fn: FuncBuilder) {
		fn.body.push(OP_I32_CONST);
		sleb128(value, fn.body);
	}

	function dataImm(str: string, fn: FuncBuilder) {
		const offset = intern(str);
		if (fn.relocs) {
			fn.relocs.push({ kind: 'data', offset: fn.body.length, str });
			writeFixed5(offset, fn.body);
		} else sleb128(offset, fn.body);
	}
	function emitDataConst(str: string, fn: FuncBuilder) {
		fn.body.push(OP_I32_CONST);
		dataImm(str, fn);
	}
	function tagImm(tagValue: number, key: string, fn: FuncBuilder) {
		if (fn.relocs) {
			fn.relocs.push({ kind: 'tag', offset: fn.body.length, key });
			writeFixed5(tagValue, fn.body);
		} else sleb128(tagValue, fn.body);
	}
	function emitTagConst(tagValue: number, key: string, fn: FuncBuilder) {
		fn.body.push(OP_I32_CONST);
		tagImm(tagValue, key, fn);
	}
	function emitGlobalIdx(gIdx: number, sym: GbcSymbol, fn: FuncBuilder) {
		if (fn.relocs) {
			fn.relocs.push({ kind: 'global', offset: fn.body.length, sym });
			writeFixed5(gIdx, fn.body);
		} else uleb128(gIdx, fn.body);
	}

	function tryUserCtorArm(
		typeName: string,
		args: Node | undefined,
		fn: FuncBuilder,
	): Type | undefined {
		if (!args) return undefined;
		const arm = ownership.findCtorArm(typeName, inferType(itemValue(args), fn), expressionContext());
		return arm ? compileTemplateCall(arm, args, fn) : undefined;
	}

	function compileInterp(node: NodeMap['interp'], fn: FuncBuilder): Type {
		const { strings, children } = node;
		const parts: number[] = [];
		const drops: ComparisonDrops = [];
		for (let i = 0; i < strings.length; i++) {
			const chunk = strings[i];
			if (chunk) {
				emitDataConst(decodeEscapes(chunk, node), fn);
				const local = allocLocal(fn, I32);
				emitStoreLocal(local, fn);
				parts.push(local);
			}
			const hole = children[i];
			if (hole) {
				const t = inferType(hole, fn);
				const local = allocLocal(fn, I32);
				if (t.kind === 'type' && t.family === 'string') {
					compileComparisonValue(hole, fn, drops);
				} else {
					compileStringCtor(hole, fn);
					if (ownership.ctorAllocsFresh(t, expressionContext()))
						drops.push(() => {
							emitLoadLocal(local, fn);
							emitFixedCall(fn, freeBuilderIdx);
						});
				}
				emitStoreLocal(local, fn);
				parts.push(local);
			}
		}
		const result = emitConcat(parts, fn);
		for (const drop of drops) drop();
		return result;
	}

	function emitConcat(parts: number[], fn: FuncBuilder): Type {
		const total = allocLocal(fn, I32);
		emitConst(0, fn);
		emitStoreLocal(total, fn);
		for (const p of parts) {
			emitLoadLocal(total, fn);
			emitLoadLocal(p, fn);
			emitElemLoad(4, 0, fn);
			fn.body.push(OP_I32_ADD);
			emitStoreLocal(total, fn);
		}
		emitLoadLocal(total, fn);
		emitConst(8, fn);
		fn.body.push(OP_I32_ADD);
		emitFixedCall(fn, allocBuilderIdx);
		const buf = allocLocal(fn, I32);
		emitStoreLocal(buf, fn);
		emitLoadLocal(buf, fn);
		emitLoadLocal(total, fn);
		fn.body.push(OP_I32_STORE);
		uleb128(2, fn.body);
		uleb128(0, fn.body);
		emitLoadLocal(buf, fn);
		emitConst(1, fn);
		fn.body.push(OP_I32_STORE);
		uleb128(2, fn.body);
		uleb128(4, fn.body);
		const cur = allocLocal(fn, I32);
		emitLoadLocal(buf, fn);
		emitConst(8, fn);
		fn.body.push(OP_I32_ADD);
		emitStoreLocal(cur, fn);
		for (const p of parts) {
			emitLoadLocal(cur, fn);
			emitLoadLocal(p, fn);
			emitConst(8, fn);
			fn.body.push(OP_I32_ADD);
			emitLoadLocal(p, fn);
			fn.body.push(OP_I32_LOAD);
			uleb128(2, fn.body);
			uleb128(0, fn.body);
			fn.body.push(0xfc, 0x0a, 0x00, 0x00);
			emitLoadLocal(cur, fn);
			emitLoadLocal(p, fn);
			fn.body.push(OP_I32_LOAD);
			uleb128(2, fn.body);
			uleb128(0, fn.body);
			fn.body.push(OP_I32_ADD);
			emitStoreLocal(cur, fn);
		}
		emitLoadLocal(buf, fn);
		return BaseTypes.String;
	}

	// UTF-8-encode a code point (assumed valid — Char(x) substitutes invalid
	// input with U+FFFD) into a fresh String of 1-4 bytes.
	function emitCharToString(fn: FuncBuilder): Type {
		const cp = allocLocal(fn, I32);
		emitStoreLocal(cp, fn);
		const geAdd = (v: number) => {
			emitLoadLocal(cp, fn);
			emitConst(v, fn);
			fn.body.push(OP_I32_GE_S);
			fn.body.push(OP_I32_ADD);
		};
		const len = allocLocal(fn, I32);
		emitConst(1, fn);
		geAdd(0x80);
		geAdd(0x800);
		geAdd(0x10000);
		emitStoreLocal(len, fn);
		emitLoadLocal(len, fn);
		emitConst(8, fn);
		fn.body.push(OP_I32_ADD);
		emitFixedCall(fn, allocBuilderIdx);
		const buf = allocLocal(fn, I32);
		emitStoreLocal(buf, fn);
		emitLoadLocal(buf, fn);
		emitLoadLocal(len, fn);
		fn.body.push(OP_I32_STORE);
		uleb128(2, fn.body);
		uleb128(0, fn.body);
		emitLoadLocal(buf, fn);
		emitConst(1, fn);
		fn.body.push(OP_I32_STORE);
		uleb128(2, fn.body);
		uleb128(4, fn.body);
		const shifted = (sh: number) => {
			emitLoadLocal(cp, fn);
			if (sh) {
				emitConst(sh, fn);
				fn.body.push(OP_I32_SHR_S);
			}
		};
		const lead = (sh: number, prefix: number) => {
			shifted(sh);
			emitConst(prefix, fn);
			fn.body.push(OP_I32_OR);
		};
		const cont = (sh: number) => {
			shifted(sh);
			emitConst(0x3f, fn);
			fn.body.push(OP_I32_AND);
			emitConst(0x80, fn);
			fn.body.push(OP_I32_OR);
		};
		const store8 = (off: number, emitVal: () => void) => {
			emitLoadLocal(buf, fn);
			emitVal();
			fn.body.push(OP_I32_STORE8);
			uleb128(0, fn.body);
			uleb128(off, fn.body);
		};
		const beginIf = (bound: number) => {
			emitLoadLocal(cp, fn);
			emitConst(bound, fn);
			fn.body.push(OP_I32_LT_S);
			fn.body.push(OP_IF);
			fn.body.push(0x40);
			fn.blockDepth++;
		};
		const endIf = () => {
			fn.body.push(OP_END);
			fn.blockDepth--;
		};
		beginIf(0x80);
		store8(8, () => shifted(0));
		fn.body.push(OP_ELSE);
		beginIf(0x800);
		store8(8, () => lead(6, 0xc0));
		store8(9, () => cont(0));
		fn.body.push(OP_ELSE);
		beginIf(0x10000);
		store8(8, () => lead(12, 0xe0));
		store8(9, () => cont(6));
		store8(10, () => cont(0));
		fn.body.push(OP_ELSE);
		store8(8, () => lead(18, 0xf0));
		store8(9, () => cont(12));
		store8(10, () => cont(6));
		store8(11, () => cont(0));
		endIf();
		endIf();
		endIf();
		emitLoadLocal(buf, fn);
		return BaseTypes.String;
	}

	function compileCharCtor(args: Node | undefined, fn: FuncBuilder): Type {
		if (!args) throw new Error('Char() requires a codepoint argument');
		const t = compileExpr(args, fn);
		if (!(t.kind === 'type' && (t.family === 'int' || t.family === 'uint')))
			throw new Error(
				`Char(...) expects an integer codepoint, got ${t.name}`,
			);
		if (t.size === 8) fn.body.push(OP_I32_WRAP_I64);
		if (t.family === 'uint' && t.size === 1) return BaseTypes.Char;
		const cp = allocLocal(fn, I32);
		emitStoreLocal(cp, fn);
		emitConst(0xfffd, fn);
		emitLoadLocal(cp, fn);
		emitLoadLocal(cp, fn);
		emitConst(0, fn);
		fn.body.push(OP_I32_LT_S);
		emitLoadLocal(cp, fn);
		emitConst(0x110000, fn);
		fn.body.push(OP_I32_GE_S);
		fn.body.push(OP_I32_OR);
		emitLoadLocal(cp, fn);
		emitConst(0xd800, fn);
		fn.body.push(OP_I32_GE_S);
		emitLoadLocal(cp, fn);
		emitConst(0xe000, fn);
		fn.body.push(OP_I32_LT_S);
		fn.body.push(OP_I32_AND);
		fn.body.push(OP_I32_OR);
		fn.body.push(OP_SELECT);
		return BaseTypes.Char;
	}

	// String(Float64): allocate a header + digit buffer, let the host `ftoa`
	// format the value into it (host writes UTF-8 at buf+8, returns byte count),
	// then stamp the [len][itemSize] header. Value is on the stack (f64).
	function emitFloatToString(fn: FuncBuilder): Type {
		const f = allocLocal(fn, F64);
		emitStoreLocal(f, fn);
		emitConst(8 + 32, fn);
		emitFixedCall(fn, allocBuilderIdx);
		const buf = allocLocal(fn, I32);
		emitStoreLocal(buf, fn);
		emitLoadLocal(f, fn);
		emitLoadLocal(buf, fn);
		emitConst(8, fn);
		fn.body.push(OP_I32_ADD);
		emitConst(32, fn);
		emitHostCall(fn, 'ftoa', [F64, I32, I32], [I32]);
		const len = allocLocal(fn, I32);
		emitStoreLocal(len, fn);
		emitLoadLocal(buf, fn);
		emitLoadLocal(len, fn);
		fn.body.push(OP_I32_STORE);
		uleb128(2, fn.body);
		uleb128(0, fn.body);
		emitLoadLocal(buf, fn);
		emitConst(1, fn);
		fn.body.push(OP_I32_STORE);
		uleb128(2, fn.body);
		uleb128(4, fn.body);
		emitLoadLocal(buf, fn);
		return BaseTypes.String;
	}

	/** A type's default constructor takes its own structural value: a data
	 * block re-brands (zero-op for matching layouts, trace-injected for errors),
	 * and a field-less error's structure is `[]` = Void, so `T()` constructs
	 * it (the hidden trace is what gives the value runtime existence). */
	function compileStructuralInput(args: Node, target: RecordType, fn: FuncBuilder, node: NodeMap['call']) {
		if (!isTraceComposed(target) && !hasHandle(target) && compileConditionalRecord(args, target, fn))
			return true;
		if (args.kind !== 'data') return false;
		stampErrorData(args, target, originOf(node));
		compileData(args, fn, undefined, target, true);
		return true;
	}

	function compileDataCtor(
		target: Extract<ResolvedType, { family: 'data' }>,
		args: Node | undefined,
		fn: FuncBuilder,
		node: NodeMap['call'],
	): Type {
		const visible = Object.keys(target.members).filter(
			k => k !== '__trace',
		);
		if (!args) {
			if (visible.length || !isTraceComposed(target))
				throw new Error(
					visible.length
						? `${target.name}(…) requires its structural value: [ ${visible[0]} = … ]`
						: `${target.name} has no fields — its structure is void, and there is no value to construct`,
				);
			return compileErrorCtor(target, fn, node);
		}
		const moveLocal = ownership.movedRecordSource(node, expressionContext(fn));
		if (!moveLocal && compileStructuralInput(args, target, fn, node)) return target;
		if (isTraceComposed(target))
			throw new Error(
				`${target.name}(…) constructs from a literal block — an existing value has no trace slot`,
			);
		const actual = compileExpr(args, fn, target);
		if (moveLocal) releaseOwned(fn, moveLocal);
		if (moveLocal || hasHandle(target) || ownableExpr(args, fn))
			projectOwnedValue(moveLocal ?? args, actual, target, fn, true);
		else if (actual !== target && actual.kind === 'type' && actual.family === 'data' && !isNativeHandle(actual) && !isNativeHandle(target))
			projectRecordArgument(node, actual, target, fn, false, undefined, undefined, fn.bindingSym);
		if (hasHandle(target)) releaseOwned(fn, args);
		return target;
	}

	// `Buffer<T>(size)` constructs fixed-length zeroed storage. A GB-defined
	// buffer alias constructs empty storage with reserved capacity.
	function compileBufferCtor(
		target: ResolvedType,
		args: Node | undefined,
		fn: FuncBuilder,
	): Type {
		const elem = target.family === 'buffer' ? target.elem : undefined;
		if (!elem)
			throw new Error('Buffer requires a type argument: Buffer<T>(capacity)');
		if (!args)
			throw new Error('Buffer<T>(capacity) requires a capacity');
		const stride = fieldBytes(elem);
		const sparse = target.family === 'buffer' && target.storage === 'sparse';
		const fixed = sparse || !target.components?.length;
		function bitmapSize() {
			emitLoadLocal(cap, fn);
			fn.body.push(OP_I32_CONST, 7, OP_I32_ADD, OP_I32_CONST, 3, OP_I32_SHR_U);
		}
		const cap = allocLocal(fn, I32);
		const buf = allocLocal(fn, I32);
		compileExpr(args, fn);
		fn.body.push(OP_LOCAL_SET);
		uleb128(cap, fn.body);
		fn.body.push(OP_LOCAL_GET);
		uleb128(cap, fn.body);
		fn.body.push(OP_I32_CONST, 0, OP_I32_LT_S);
		fn.body.push(OP_LOCAL_GET);
		uleb128(cap, fn.body);
		fn.body.push(OP_I32_CONST);
		const maximum = sparse ? slotCapacityLimit(elem) : Math.floor((0x7fffffff - 8) / stride);
		sleb128(maximum, fn.body);
		fn.body.push(OP_I32_GT_S, OP_I32_OR);
		emitTrapIf(fn);
		fn.body.push(OP_I32_CONST);
		sleb128(8, fn.body);
		fn.body.push(OP_LOCAL_GET);
		uleb128(cap, fn.body);
		fn.body.push(OP_I32_CONST);
		sleb128(stride, fn.body);
		fn.body.push(OP_I32_MUL);
		fn.body.push(OP_I32_ADD);
		if (sparse) {
			bitmapSize();
			fn.body.push(OP_I32_ADD);
		}
		emitFixedCall(fn, allocBuilderIdx);
		fn.body.push(OP_LOCAL_SET);
		uleb128(buf, fn.body);
		if (sparse) {
			emitLoadLocal(buf, fn);
			fn.body.push(OP_I32_EQZ);
			emitTrapIf(fn);
			emitSlotAddr(buf, cap, stride, fn);
			fn.body.push(OP_I32_CONST, 0);
			bitmapSize();
			fn.body.push(0xfc, 0x0b, 0);
		} else if (fixed) {
			const ptr = allocLocal(fn, I32);
			const remaining = allocLocal(fn, I32);
			fn.body.push(OP_LOCAL_GET);
			uleb128(buf, fn.body);
			fn.body.push(OP_I32_CONST, 8, OP_I32_ADD, OP_LOCAL_SET);
			uleb128(ptr, fn.body);
			fn.body.push(OP_LOCAL_GET);
			uleb128(cap, fn.body);
			fn.body.push(OP_I32_CONST);
			sleb128(stride, fn.body);
			fn.body.push(
				OP_I32_MUL,
				OP_I32_CONST,
				3,
				OP_I32_ADD,
				OP_I32_CONST,
				2,
				0x76,
				OP_LOCAL_SET,
			);
			uleb128(remaining, fn.body);
			fn.body.push(OP_BLOCK, 0x40, OP_LOOP, 0x40);
			fn.body.push(OP_LOCAL_GET);
			uleb128(remaining, fn.body);
			fn.body.push(OP_I32_EQZ, OP_BR_IF, 1);
			fn.body.push(OP_LOCAL_GET);
			uleb128(ptr, fn.body);
			fn.body.push(OP_I32_CONST, 0, OP_I32_STORE);
			uleb128(2, fn.body);
			uleb128(0, fn.body);
			fn.body.push(OP_LOCAL_GET);
			uleb128(ptr, fn.body);
			fn.body.push(OP_I32_CONST, 4, OP_I32_ADD, OP_LOCAL_SET);
			uleb128(ptr, fn.body);
			fn.body.push(OP_LOCAL_GET);
			uleb128(remaining, fn.body);
			fn.body.push(OP_I32_CONST, 1, OP_I32_SUB, OP_LOCAL_SET);
			uleb128(remaining, fn.body);
			fn.body.push(OP_BR, 0, OP_END, OP_END);
		}
		fn.body.push(OP_LOCAL_GET);
		uleb128(buf, fn.body);
		if (fixed) {
			fn.body.push(OP_LOCAL_GET);
			uleb128(cap, fn.body);
		} else fn.body.push(OP_I32_CONST, 0);
		fn.body.push(OP_I32_STORE);
		uleb128(2, fn.body);
		uleb128(0, fn.body);
		fn.body.push(OP_LOCAL_GET);
		uleb128(buf, fn.body);
		fn.body.push(OP_LOCAL_GET);
		uleb128(cap, fn.body);
		fn.body.push(OP_I32_STORE);
		uleb128(2, fn.body);
		uleb128(4, fn.body);
		fn.body.push(OP_LOCAL_GET);
		uleb128(buf, fn.body);
		return target;
	}

	function bufArgList(args: Node | undefined): Node[] {
		if (!args) return [];
		return args.kind === ',' ? args.children : [args];
	}

	function emitVectorBounds(
		base: number,
		idx: number,
		lanes: number,
		fn: FuncBuilder,
	): void {
		fn.body.push(OP_LOCAL_GET);
		uleb128(idx, fn.body);
		emitHeaderRead(base, 0, fn);
		fn.body.push(OP_I32_GT_U);
		emitTrapIf(fn);
		emitHeaderRead(base, 0, fn);
		fn.body.push(OP_LOCAL_GET);
		uleb128(idx, fn.body);
		fn.body.push(OP_I32_SUB);
		fn.body.push(OP_I32_CONST);
		sleb128(lanes, fn.body);
		fn.body.push(OP_I32_LT_U);
		emitTrapIf(fn);
	}

	function compileVectorAddress(
		buffer: Node,
		index: Node,
		vector: Extract<ResolvedType, { family: 'vector' }>,
		fn: FuncBuilder,
	): void {
		const base = allocLocal(fn, I32);
		const idx = allocLocal(fn, I32);
		compileExpr(buffer, fn);
		emitStoreLocal(base, fn);
		compileExpr(index, fn);
		emitStoreLocal(idx, fn);
		emitVectorBounds(base, idx, vector.lanes, fn);
		emitSlotAddr(base, idx, fieldBytes(vector.elem), fn);
	}

	function compileVectorCtor(
		target: Extract<ResolvedType, { family: 'vector' }>,
		args: Node | undefined,
		fn: FuncBuilder,
	): Type {
		const values = bufArgList(args);
		if (values.length === 1) {
			const value = values[0];
			if (!value) throw new Error('Vector splat requires a scalar');
			const actual = compileExpr(value, fn);
			if (target.lanes === 16) emitSimdOpcode(SIMD_I8X16_SPLAT, fn.body);
			else {
				coerceToFloat(actual, fn, BaseTypes.Float32);
				emitSimdOpcode(SIMD_F32X4_SPLAT, fn.body);
			}
			return target;
		}
		const buffer = values[0];
		const index = values[1];
		if (!buffer || !index || values.length !== 2)
			throw new Error('Vector load requires a buffer and index');
		compileVectorAddress(buffer, index, target, fn);
		emitSimdOpcode(SIMD_V128_LOAD, fn.body);
		uleb128(target.lanes === 16 ? 0 : 2, fn.body);
		uleb128(0, fn.body);
		return target;
	}

	function compileVectorStore(args: Node | undefined, fn: FuncBuilder): Type {
		const [buffer, index, value] = bufArgList(args);
		if (!buffer || !index || !value)
			throw new Error('simd.store requires a buffer, index, and vector');
		const vector = inferType(value, fn);
		if (!isVectorType(vector)) throw new Error('simd.store requires a vector');
		compileVectorAddress(buffer, index, vector, fn);
		compileExpr(value, fn);
		emitSimdOpcode(SIMD_V128_STORE, fn.body);
		uleb128(vector.lanes === 16 ? 0 : 2, fn.body);
		uleb128(0, fn.body);
		return BaseTypes.Void;
	}

	function compileVectorSum(args: Node | undefined, fn: FuncBuilder): Type {
		const [value] = bufArgList(args);
		if (!value) throw new Error('simd.sum requires a vector');
		const vector = compileExpr(value, fn);
		if (!isVectorType(vector)) throw new Error('simd.sum requires a vector');
		const local = allocLocal(fn, V128);
		emitStoreLocal(local, fn);
		const lane = (index: number): void => {
			emitLoadLocal(local, fn);
			emitSimdOpcode(SIMD_F32X4_EXTRACT_LANE, fn.body);
			fn.body.push(index);
		};
		lane(0);
		lane(1);
		fn.body.push(OP_F32_ADD);
		lane(2);
		lane(3);
		fn.body.push(OP_F32_ADD, OP_F32_ADD);
		return BaseTypes.Float32;
	}

	// `local.get baseLocal; i32.load off` — read a header word (len@0/cap@4).
	function emitHeaderRead(baseLocal: number, off: number, fn: FuncBuilder) {
		fn.body.push(OP_LOCAL_GET);
		uleb128(baseLocal, fn.body);
		fn.body.push(OP_I32_LOAD);
		uleb128(2, fn.body);
		uleb128(off, fn.body);
	}

	function initWindowStorage(main: FuncBuilder) {
		if (!windows) return;
		heap = Math.max(8, heap);
		initAddress(windowFrame, heap);
		initAddress(mainWindowFrame, heap + windowStorage);
		windowStorage += main.windowBytes ?? 0;
		initAddress(windowLimit, windowStorage);
		heap += windowStorage;
	}

	function initAddress(index: number, address: number) {
		const global = globals[index];
		if (!global) throw new Error('Missing address global');
		global.init = [OP_I32_CONST];
		sleb128(address, global.init);
	}

	function emitWindowTest(base: number, fn: FuncBuilder) {
		emitLoadLocal(base, fn);
		fn.body.push(OP_GLOBAL_GET, windowFrame, OP_I32_SUB, OP_GLOBAL_GET, windowLimit, OP_I32_LT_U);
	}

	function emitBufferData(base: number, fn: FuncBuilder) {
		if (fn.relocs) fn.relocTainted = true;
		if (windows) {
			emitWindowTest(base, fn);
			fn.body.push(OP_IF, I32);
			emitHeaderRead(base, 8, fn);
			fn.body.push(OP_ELSE);
		}
		emitLoadLocal(base, fn);
		fn.body.push(OP_I32_CONST, 8, OP_I32_ADD);
		if (windows) fn.body.push(OP_END);
	}

	function windowLocal(fn: FuncBuilder) {
		if (fn.relocs) fn.relocTainted = true;
		const local = allocLocal(fn, I32);
		fn.body.push(OP_GLOBAL_GET, fn.windowBase ?? windowFrame);
		emitConst(fn.windowBytes ?? 0, fn);
		fn.body.push(OP_I32_ADD);
		emitStoreLocal(local, fn);
		fn.windowBytes = (fn.windowBytes ?? 0) + windowSize;
		if (fn.windowBase === undefined) windowStorage = Math.max(windowStorage, fn.windowBytes);
		return local;
	}

	function captureWindow(pointer: number, fn: FuncBuilder) {
		const size = allocLocal(fn, I32), data = allocLocal(fn, I32);
		emitWindowTest(pointer, fn);
		fn.body.push(OP_IF, 0x40);
		emitHeaderRead(pointer, 0, fn);
		emitStoreLocal(size, fn);
		emitHeaderRead(pointer, 8, fn);
		emitStoreLocal(data, fn);
		fn.body.push(OP_END);
		return () => {
			emitWindowTest(pointer, fn);
			fn.body.push(OP_IF, 0x40);
			const local = windowLocal(fn);
			for (const offset of [0, 4, 8]) {
				emitLoadLocal(local, fn);
				emitLoadLocal(offset === 8 ? data : size, fn);
				fn.body.push(OP_I32_STORE, 2, offset);
			}
			emitLoadLocal(local, fn);
			emitStoreLocal(pointer, fn);
			fn.body.push(OP_END);
		};
	}

	function bufferTags(type: Type) {
		if (type.kind !== 'type' || type.family !== 'union') return [];
		return type.members.filter(member => member.kind === 'type' && member.family === 'buffer').map(memberTag);
	}

	function captureTaggedWindow(payload: number, tag: number, type: Type, tags: number[], fn: FuncBuilder) {
		const pointer = allocLocal(fn, I32);
		emitTagAnyMatch(tags, tag, fn);
		fn.body.push(OP_IF, I32);
		loadPayload(payload, type, fn);
		fn.body.push(OP_ELSE, OP_I32_CONST, 0, OP_END);
		emitStoreLocal(pointer, fn);
		const copy = captureWindow(pointer, fn);
		return () => {
			copy();
			emitLoadLocal(pointer, fn);
			fn.body.push(OP_IF, 0x40);
			emitLoadLocal(pointer, fn);
			bitcast(I32, unionPayloadWasm(type), fn);
			emitStoreLocal(payload, fn);
			fn.body.push(OP_END);
		};
	}

	function captureWindowResult(type: Type, fn: FuncBuilder) {
		const tags = bufferTags(type);
		if (tags.length) {
			const tag = allocLocal(fn, I32), payload = allocLocal(fn, unionPayloadWasm(type));
			emitStoreLocal(tag, fn);
			emitStoreLocal(payload, fn);
			captureTaggedWindow(payload, tag, type, tags, fn)();
			emitLoadLocal(payload, fn);
			emitLoadLocal(tag, fn);
		} else if (type.kind === 'type' && type.family === 'buffer') {
			const result = allocLocal(fn, I32);
			emitStoreLocal(result, fn);
			captureWindow(result, fn)();
			emitLoadLocal(result, fn);
		}
	}

	function loadWindowParameters(fn: FuncBuilder, parameters: NodeMap['parameter'][]) {
		const copies = [];
		for (const { symbol } of parameters) {
			const index = fn.paramMap.get(symbol);
			if (index === undefined || symbol.ownership === 'own' || symbol.ownership === 'var') continue;
			const type = typeOf(symbol);
			if (type.kind === 'type' && type.family === 'buffer') {
				copies.push(captureWindow(index, fn));
				(fn.windowInputs ??= new Map()).set(index, allocLocal(fn, I32));
			} else {
				const tag = fn.tagMap?.get(symbol), tags = bufferTags(type);
				if (tag !== undefined && tags.length) copies.push(captureTaggedWindow(index, tag, type, tags, fn));
			}
		}
		for (const copy of copies) copy();
		for (const [pointer, data] of fn.windowInputs ?? []) {
			emitBufferData(pointer, fn);
			emitStoreLocal(data, fn);
		}
	}

	function spillWindows(fn: FuncBuilder) {
		if (fn.windowBase !== undefined) return;
		const saved: number[] = [];
		for (let offset = 0; offset < (fn.windowBytes ?? 0); offset += windowSize) {
			for (const word of [0, 8]) {
				const local = allocLocal(fn, word ? I32 : I64);
				fn.body.push(OP_GLOBAL_GET, windowFrame, word ? OP_I32_LOAD : OP_I64_LOAD, 2);
				uleb128(offset + word, fn.body);
				emitStoreLocal(local, fn);
				saved.push(local);
			}
		}
		return () => saved.forEach((local, index) => {
			fn.body.push(OP_GLOBAL_GET, windowFrame);
			emitLoadLocal(local, fn);
			fn.body.push(index % 2 ? OP_I32_STORE : OP_I64_STORE, 2);
			uleb128(Math.floor(index / 2) * windowSize + (index % 2 ? 8 : 0), fn.body);
		});
	}

	function compileWindow(args: Node | undefined, fn: FuncBuilder): Type {
		const [buffer, start, end] = bufArgList(args);
		if (!buffer || !start || !end) throw new Error('window requires a buffer, start and end');
		const type = inferType(buffer, fn);
		if (type.kind !== 'type' || type.family !== 'buffer') throw new Error('window requires a Buffer');
		const base = allocLocal(fn, I32), left = allocLocal(fn, I32), right = allocLocal(fn, I32);
		compileValueExpr(buffer, fn);
		trackCallArgOwned(buffer, type, false, false, false, fn);
		emitStoreLocal(base, fn);
		compileValueExpr(start, fn);
		emitStoreLocal(left, fn);
		compileValueExpr(end, fn);
		emitStoreLocal(right, fn);
		emitLoadLocal(left, fn);
		emitLoadLocal(right, fn);
		fn.body.push(OP_I32_GT_U);
		emitLoadLocal(right, fn);
		emitHeaderRead(base, 0, fn);
		fn.body.push(OP_I32_GT_U, OP_I32_OR);
		emitTrapIf(fn);
		const view = windowLocal(fn);
		for (const offset of [0, 4]) {
			emitLoadLocal(view, fn);
			emitLoadLocal(right, fn);
			emitLoadLocal(left, fn);
			fn.body.push(OP_I32_SUB, OP_I32_STORE, 2, offset);
		}
		emitLoadLocal(view, fn);
		emitSlotAddr(base, left, fieldBytes(type.elem), fn);
		fn.body.push(OP_I32_STORE, 2, 8);
		const offset = type.storage === 'sparse' ? undefined : resourceOffset(type.elem);
		if (type.storage === 'sparse' || offset !== undefined) {
			fn.body.push(OP_BLOCK, 0x40, OP_LOOP, 0x40);
			emitLoadLocal(left, fn);
			emitLoadLocal(right, fn);
			fn.body.push(OP_I32_EQ, OP_BR_IF, 1);
			if (offset === undefined) slotBit(base, left, fieldBytes(type.elem), fn).read();
			else {
				emitSlotAddr(base, left, fieldBytes(type.elem), fn);
				emitFieldLoad(BaseTypes.Int32, offset, fn);
			}
			fn.body.push(OP_I32_EQZ);
			emitTrapIf(fn);
			emitLoadLocal(left, fn);
			fn.body.push(OP_I32_CONST, 1, OP_I32_ADD);
			emitStoreLocal(left, fn);
			fn.body.push(OP_BR, 0, OP_END, OP_END);
		}
		emitLoadLocal(view, fn);
		return bufferTypeOf(type.elem);
	}

	function emitSlotAddr(
		base: number,
		idx: number,
		stride: number,
		fn: FuncBuilder,
		data?: number,
	) {
		if (data === undefined) emitBufferData(base, fn);
		else emitLoadLocal(data, fn);
		fn.body.push(OP_LOCAL_GET);
		uleb128(idx, fn.body);
		fn.body.push(OP_I32_CONST);
		sleb128(stride, fn.body);
		fn.body.push(OP_I32_MUL);
		fn.body.push(OP_I32_ADD);
	}

	// Trap when the i32 already on the stack is non-zero (a failed bound).
	function emitTrapIf(fn: FuncBuilder) {
		fn.body.push(OP_IF, 0x40);
		fn.body.push(0x00);
		fn.body.push(OP_END);
	}

	type RuntimeErrorPayloadField = { name: string; emit: () => void };
	type ErrorDataType = ResolvedType & { family: 'data' };
	type ErrorLayout = ReturnType<typeof fieldLayout>;

	function emitStaticError(frame: number, fn: FuncBuilder): void {
		relocTaint(fn);
		emitConst(internWords([frame]), fn);
	}

	function emitFieldlessError(
		error: ErrorDataType,
		frame: number,
		layout: ErrorLayout,
		traceIndex: number,
		fn: FuncBuilder,
	): Type {
		if (!debugBuild) {
			emitStaticError(frame, fn);
			return error;
		}
		emitConst(Math.max(4, layout.total), fn);
		emitFixedCall(fn, allocBuilderIdx);
		const box = allocLocal(fn, I32);
		emitStoreLocal(box, fn);
		emitLoadLocal(box, fn);
		fn.body.push(OP_IF, I32);
		emitLoadLocal(box, fn);
		emitConst(frame, fn);
		emitFixedCall(fn, captureBuilderIdx);
		fn.body.push(OP_I32_STORE);
		uleb128(2, fn.body);
		uleb128(traceIndex >= 0 ? (layout.offs[traceIndex] ?? 0) : 0, fn.body);
		emitLoadLocal(box, fn);
		fn.body.push(OP_ELSE);
		emitStaticError(frame, fn);
		fn.body.push(OP_END);
		return error;
	}

	function emitPayloadError(
		error: ErrorDataType,
		node: Node,
		frame: number,
		layout: ErrorLayout,
		traceIndex: number,
		payloadFields: RuntimeErrorPayloadField[],
		fn: FuncBuilder,
		recoverTrace: boolean,
	): Type {
		const result = runtimeResultType(error, 'OutOfMemory');
		if (!isUnionType(result)) throw new Error('OutOfMemory type is unavailable');
		const payload = allocLocal(fn, unionPayloadWasm(result));
		const tag = allocLocal(fn, I32);
		emitConst(Math.max(4, layout.total), fn);
		emitFixedCall(fn, allocBuilderIdx);
		const box = allocLocal(fn, I32);
		emitStoreLocal(box, fn);
		const trace = debugBuild && recoverTrace ? allocLocal(fn, I32) : undefined;
		if (trace !== undefined) {
			emitLoadLocal(box, fn);
			fn.body.push(OP_IF, 0x40);
			emitConst(frame, fn);
			emitFixedCall(fn, captureBuilderIdx);
			emitStoreLocal(trace, fn);
			emitLoadLocal(trace, fn);
			emitConst(frame, fn);
			fn.body.push(OP_I32_EQ, OP_IF, 0x40);
			emitLoadLocal(box, fn);
			emitFixedCall(fn, freeBuilderIdx);
			emitConst(0, fn);
			emitStoreLocal(box, fn);
			fn.body.push(OP_END, OP_END);
		}
		emitLoadLocal(box, fn);
		fn.body.push(OP_I32_EQZ, OP_IF, 0x40);
		const oom = runtimeErrorType('OutOfMemory');
		if (!oom) throw new Error('OutOfMemory type is unavailable');
		emitStaticError(
			runtimeFrame(oom.name ?? 'OutOfMemory', node, fn),
			fn,
		);
		coerceToUnion(oom, result, fn);
		emitStoreLocal(tag, fn);
		emitStoreLocal(payload, fn);
		fn.body.push(OP_ELSE);
		emitLoadLocal(box, fn);
		if (trace !== undefined) emitLoadLocal(trace, fn);
		else {
			emitConst(frame, fn);
			if (debugBuild) emitFixedCall(fn, captureBuilderIdx);
		}
		fn.body.push(OP_I32_STORE);
		uleb128(2, fn.body);
		uleb128(traceIndex >= 0 ? (layout.offs[traceIndex] ?? 0) : 0, fn.body);
		for (const field of payloadFields) {
			const index = layout.keys.indexOf(field.name);
			const member = index >= 0 ? error.members[field.name] : undefined;
			if (index < 0 || !member?.type) continue;
			emitLoadLocal(box, fn);
			field.emit();
			emitFieldStore(member.type, layout.offs[index] ?? 0, fn);
		}
		emitLoadLocal(box, fn);
		coerceToUnion(error, result, fn);
		emitStoreLocal(tag, fn);
		emitStoreLocal(payload, fn);
		fn.body.push(OP_END);
		emitLoadLocal(payload, fn);
		emitLoadLocal(tag, fn);
		return result;
	}

	function emitErrorValue(
		error: Type,
		node: Node,
		fn: FuncBuilder,
		payloadFields: RuntimeErrorPayloadField[] = [],
		recoverTrace = false,
	): Type {
		if (error.kind !== 'type' || error.family !== 'data')
			throw new Error('Runtime error type is unavailable');
		const frame = runtimeFrame(error.name, node, fn);
		const layout = fieldLayout(error.members);
		const traceIndex = layout.keys.indexOf('__trace');
		if (error.name === 'OutOfMemory') {
			emitStaticError(frame, fn);
			return error;
		}
		return layout.keys.some(key => key !== '__trace')
			? emitPayloadError(error, node, frame, layout, traceIndex, payloadFields, fn, recoverTrace)
			: emitFieldlessError(error, frame, layout, traceIndex, fn);
	}

	function emitRuntimeError(
		name: RuntimeErrorName,
		node: Node,
		fn: FuncBuilder,
		payloadFields: RuntimeErrorPayloadField[] = [],
	): Type {
		const error = runtimeErrorType(name);
		if (!error) throw new Error(`Runtime error type "${name}" is unavailable`);
		return emitErrorValue(error, node, fn, payloadFields, true);
	}

	function emitCheckedRuntimeResult(
		name: RuntimeErrorName,
		success: Type,
		node: Node,
		fn: FuncBuilder,
		emitSuccess: () => void,
		payloadFields: RuntimeErrorPayloadField[] = [],
		result = runtimeResultType(success, name),
	): Type {
		if (!runtimeErrorType(name)) {
			fn.body.push(OP_DROP);
			emitSuccess();
			return success;
		}
		if (!isUnionType(result)) throw new Error(`Runtime result for "${name}" is unavailable`);
		const payload = allocLocal(fn, unionPayloadWasm(result));
		const tag = allocLocal(fn, I32);
		fn.body.push(OP_IF, 0x40);
		const error = emitRuntimeError(name, node, fn, payloadFields);
		coerceFallbackValue(error, result, fn);
		emitStoreLocal(tag, fn);
		emitStoreLocal(payload, fn);
		fn.body.push(OP_ELSE);
		emitSuccess();
		coerceToUnion(success, result, fn);
		emitStoreLocal(tag, fn);
		emitStoreLocal(payload, fn);
		fn.body.push(OP_END);
		emitLoadLocal(payload, fn);
		emitLoadLocal(tag, fn);
		return result;
	}

	function resourceOffset(type: Type): number | undefined {
		if (type.kind !== 'type') return;
		if (type.family === 'union' && hasHandle(type)) return fieldAlign(type);
		if (isNativeHandle(type) || type.family === 'buffer' && hasHandle(type)) return 0;
		if (type.family !== 'data') return;
		const { keys, offs } = fieldLayout(type.members);
		for (const [index, key] of keys.entries()) {
			const member = type.members[key]?.type;
			const offset = member && resourceOffset(member);
			if (offset !== undefined) return (offs[index] ?? 0) + offset;
		}
	}

	function slotBit(base: number, idx: number, stride: number, fn: FuncBuilder) {
		const address = allocLocal(fn, I32);
		emitHeaderRead(base, 4, fn);
		emitStoreLocal(address, fn);
		emitSlotAddr(base, address, stride, fn);
		emitLoadLocal(idx, fn);
		fn.body.push(OP_I32_CONST, 3, OP_I32_SHR_U, OP_I32_ADD);
		emitStoreLocal(address, fn);
		function masked(write?: boolean) {
			if (write !== undefined) emitLoadLocal(address, fn);
			emitLoadLocal(address, fn);
			fn.body.push(OP_I32_LOAD8_U, 0, 0, OP_I32_CONST, 1);
			emitLoadLocal(idx, fn);
			fn.body.push(OP_I32_CONST, 7, OP_I32_AND, OP_I32_SHL);
			if (write === false) fn.body.push(OP_I32_CONST, 0x7f, OP_I32_XOR);
			fn.body.push(write ? OP_I32_OR : OP_I32_AND);
			if (write !== undefined) fn.body.push(OP_I32_STORE8, 0, 0);
		}
		return { read: () => masked(), write: (live: boolean) => masked(live) };
	}

	function compileBufferSlot(op: 'get' | 'unset' | 'occupied' | 'extract', args: Node | undefined, fn: FuncBuilder, drops?: ComparisonDrops): Type {
		const [bNode, iNode] = bufArgList(args);
		if (!bNode || !iNode)
			throw new Error(`${op}(buffer, i) requires two arguments`);
		const type = inferType(bNode, fn);
		const elem = type.kind === 'type' && type.family === 'buffer' ? type.elem : BaseTypes.Uint8;
		const stride = fieldBytes(elem);
		const byValue = !(
			elem.kind === 'type' &&
			elem.family === 'data' &&
			Object.keys(elem.members).length > 0
		);
		const base = allocLocal(fn, I32);
		const idx = allocLocal(fn, I32);
		compileComparisonValue(bNode, fn, drops);
		fn.body.push(OP_LOCAL_SET);
		uleb128(base, fn.body);
		compileValueExpr(iNode, fn);
		fn.body.push(OP_LOCAL_SET);
		uleb128(idx, fn.body);
		fn.body.push(OP_LOCAL_GET);
		uleb128(idx, fn.body);
		emitHeaderRead(base, 0, fn);
		fn.body.push(OP_I32_GE_U);
		emitTrapIf(fn);
		const sparse = type.kind === 'type' && type.family === 'buffer' && type.storage === 'sparse';
		if (sparse) {
			const bit = slotBit(base, idx, stride, fn);
			bit.read();
			if (op === 'occupied') {
				fn.body.push(OP_I32_EQZ, OP_I32_EQZ);
				return BaseTypes.Bool;
			}
			if (op === 'unset') {
				fn.body.push(OP_IF, 0x40);
				freeMemberAt(() => emitSlotAddr(base, idx, stride, fn), undefined, elem, 0, fn);
				bit.write(false);
				fn.body.push(OP_END);
				return BaseTypes.Void;
			}
			fn.body.push(OP_I32_EQZ);
			emitTrapIf(fn);
			if (op === 'extract') {
				bit.write(false);
				if (isInlineData(elem)) {
					const result = allocLocal(fn, I32);
					fn.body.push(OP_I32_CONST);
					sleb128(stride, fn.body);
					emitFixedCall(fn, allocBuilderIdx);
					emitStoreLocal(result, fn);
					emitLoadLocal(result, fn);
					fn.body.push(OP_I32_EQZ);
					emitTrapIf(fn);
					emitLoadLocal(result, fn);
					emitSlotAddr(base, idx, stride, fn);
					fn.body.push(OP_I32_CONST);
					sleb128(stride, fn.body);
					fn.body.push(0xfc, 0x0a, 0, 0);
					emitLoadLocal(result, fn);
					return elem;
				}
			}
		}
		const input = bNode.kind === 'ident' ? fn.paramMap.get(bNode.symbol) : undefined;
		emitSlotAddr(base, idx, stride, fn, input === undefined ? undefined : fn.windowInputs?.get(input));
		const offset = sparse ? undefined : resourceOffset(elem);
		if (offset !== undefined) {
			fn.body.push(OP_LOCAL_TEE);
			uleb128(base, fn.body);
			emitFieldLoad(BaseTypes.Int32, offset, fn);
			if (op === 'unset') {
				fn.body.push(OP_IF, 0x40);
				freeMemberAt(() => emitLoadLocal(base, fn), undefined, elem, 0, fn);
				emitLoadLocal(base, fn);
				fn.body.push(OP_I32_CONST, 0, OP_I32_CONST);
				sleb128(stride, fn.body);
				fn.body.push(0xfc, 0x0b, 0x00, OP_END);
				return BaseTypes.Void;
			}
			fn.body.push(OP_I32_EQZ);
			emitTrapIf(fn);
			emitLoadLocal(base, fn);
		}
		if (isUnionType(elem)) {
			emitStoreLocal(base, fn);
			return emitFieldRead(base, elem, 0, fn);
		}
		if (byValue) emitFieldLoad(elem, 0, fn);
		return elem;
	}

	// `set(b, i, x): Void` — bounds-checked (`i <= len`, `i < cap`) typed
	// write; appending at `i == len` bumps `len`, overwriting frees the old
	// element first.
	function compileBufferSet(args: Node | undefined, fn: FuncBuilder): Type {
		const [bNode, iNode, xNode] = bufArgList(args);
		if (!bNode || !iNode || !xNode)
			throw new Error('set(buffer, i, x) requires three arguments');
		const bt = inferType(bNode, fn);
		const elem =
			bt.kind === 'type' && bt.family === 'buffer'
				? bt.elem
				: BaseTypes.Unknown;
		const stride = fieldBytes(elem);
		const base = allocLocal(fn, I32);
		const idx = allocLocal(fn, I32);
		const addrL = allocLocal(fn, I32);
		compileExpr(bNode, fn);
		fn.body.push(OP_LOCAL_SET);
		uleb128(base, fn.body);
		compileValueExpr(iNode, fn);
		fn.body.push(OP_LOCAL_SET);
		uleb128(idx, fn.body);
		fn.body.push(OP_LOCAL_GET);
		uleb128(idx, fn.body);
		emitHeaderRead(base, 0, fn);
		fn.body.push(OP_I32_GT_U);
		fn.body.push(OP_LOCAL_GET);
		uleb128(idx, fn.body);
		emitHeaderRead(base, 4, fn);
		fn.body.push(OP_I32_GE_U, OP_I32_OR);
		emitTrapIf(fn);
		emitSlotAddr(base, idx, stride, fn);
		fn.body.push(OP_LOCAL_SET);
		uleb128(addrL, fn.body);
		const bit = bt.kind === 'type' && bt.family === 'buffer' && bt.storage === 'sparse'
			? slotBit(base, idx, stride, fn) : undefined;
		storeMember(xNode, elem, 0, addrL, fn, undefined, () => {
			if (!typeOwnsHeap(elem)) return;
			if (bit) bit.read();
			else {
				emitLoadLocal(idx, fn);
				emitHeaderRead(base, 0, fn);
				fn.body.push(OP_I32_LT_U);
			}
			fn.body.push(OP_IF, 0x40);
			freeMemberAt(() => emitLoadLocal(addrL, fn), undefined, elem, 0, fn);
			fn.body.push(OP_END);
		});
		// Embedding a heap element moves it into the buffer (which now owns it),
		// so release an owned-ident value arg from this frame — the buffer's
		// drop-glue frees it. A fresh temp or scalar arg is a no-op here.
		releaseOwned(fn, xNode);
		if (bit) {
			bit.write(true);
			return BaseTypes.Void;
		}
		fn.body.push(OP_LOCAL_GET);
		uleb128(idx, fn.body);
		emitHeaderRead(base, 0, fn);
		fn.body.push(OP_I32_EQ);
		fn.body.push(OP_IF, 0x40);
		fn.body.push(OP_LOCAL_GET);
		uleb128(base, fn.body);
		emitHeaderRead(base, 0, fn);
		fn.body.push(OP_I32_CONST, 1, OP_I32_ADD);
		fn.body.push(OP_I32_STORE);
		uleb128(2, fn.body);
		uleb128(0, fn.body);
		fn.body.push(OP_END);
		return BaseTypes.Void;
	}

	// `capacity(b): Int32` — the cap header word (frees a fresh-temp arg).
	function compileBufferCap(args: Node | undefined, fn: FuncBuilder): Type {
		const [bNode] = bufArgList(args);
		if (!bNode) throw new Error('capacity(buffer) requires an argument');
		return emitCollectionHeader(bNode, 4, fn);
	}

	function compileBufferTransfer(args: Node | undefined, fn: FuncBuilder): Type {
		const [sourceNode, destinationNode] = bufArgList(args);
		if (!sourceNode || !destinationNode)
			throw new Error('transfer requires source and destination buffers');
		const bt = inferType(destinationNode, fn);
		const elem =
			bt.kind === 'type' && bt.family === 'buffer'
				? bt.elem
				: BaseTypes.Unknown;
		const stride = fieldBytes(elem);
		const source = allocLocal(fn, I32);
		const destination = allocLocal(fn, I32);
		const len = allocLocal(fn, I32);
		compileStored(sourceNode, inferType(sourceNode, fn), fn);
		emitStoreLocal(source, fn);
		compileStored(destinationNode, bt, fn);
		emitStoreLocal(destination, fn);
		emitLoadLocal(source, fn);
		emitLoadLocal(destination, fn);
		fn.body.push(OP_I32_EQ);
		emitTrapIf(fn);
		emitHeaderRead(destination, 0, fn);
		emitTrapIf(fn);
		emitHeaderRead(source, 0, fn);
		emitStoreLocal(len, fn);
		emitLoadLocal(len, fn);
		emitHeaderRead(destination, 4, fn);
		fn.body.push(OP_I32_GT_U);
		emitTrapIf(fn);
		emitLoadLocal(destination, fn);
		emitLoadLocal(len, fn);
		fn.body.push(OP_I32_STORE);
		uleb128(2, fn.body);
		uleb128(0, fn.body);
		emitLoadLocal(destination, fn);
		fn.body.push(OP_I32_CONST, 8, OP_I32_ADD);
		emitLoadLocal(source, fn);
		fn.body.push(OP_I32_CONST, 8, OP_I32_ADD);
		emitLoadLocal(len, fn);
		fn.body.push(OP_I32_CONST);
		sleb128(stride, fn.body);
		fn.body.push(OP_I32_MUL);
		fn.body.push(0xfc, 0x0a, 0x00, 0x00);
		const sourceOwned = hasHandle(bt) || (
			sourceNode.kind === 'ident'
				? !!fn.owned?.some(o => o.sym === sourceNode.symbol)
				: ownableExpr(sourceNode, fn));
		if (sourceOwned) {
			emitLoadLocal(source, fn);
			emitFixedCall(fn, freeBuilderIdx);
			releaseOwned(fn, sourceNode);
		}
		releaseOwned(fn, destinationNode);
		emitLoadLocal(destination, fn);
		return bt;
	}

	function compileErrorCtor(
		target: Extract<ResolvedType, { family: 'data' }>,
		fn: FuncBuilder,
		node: NodeMap['call'],
	): Type {
		const layout = fieldLayout(target.members);
		fn.body.push(OP_I32_CONST);
		sleb128(layout.total, fn.body);
		emitFixedCall(fn, allocBuilderIdx);
		const bufLocal = allocLocal(fn, I32);
		fn.body.push(OP_LOCAL_TEE);
		uleb128(bufLocal, fn.body);
		relocTaint(fn);
		fn.body.push(OP_I32_CONST);
		sleb128(
			staticFramePtr(
				target.name,
				originOf(node) ?? fn.name ?? 'main',
				node.line + 1,
				sourceFileOf(node),
			),
			fn.body,
		);
		if (debugBuild) emitFixedCall(fn, captureBuilderIdx);
		fn.body.push(OP_I32_STORE);
		uleb128(2, fn.body);
		uleb128(0, fn.body);
		fn.body.push(OP_LOCAL_GET);
		uleb128(bufLocal, fn.body);
		return target;
	}

	function compileStringCtor(args: Node | undefined, fn: FuncBuilder): Type {
		if (!args) throw new Error('String() requires an argument');
		const user = tryUserCtorArm('String', args, fn);
		if (user) return user;
		const t = inferType(args, fn);
		if (t.kind === 'type' && t.family === 'char') {
			compileExpr(args, fn);
			return emitCharToString(fn);
		}
		if (
			t.kind === 'type' &&
			(t.family === 'string' ||
				(t.family === 'literal' && typeof t.value === 'string'))
		) {
			compileExpr(args, fn);
			return BaseTypes.String;
		}
		if (t.kind === 'type' && t.family === 'float') {
			compileExpr(args, fn);
			if (t.size === 4) fn.body.push(OP_F64_PROMOTE_F32);
			return emitFloatToString(fn);
		}
		throw new Error(`String(...) cannot convert ${t.name}`);
	}

	function emitFixedCall(fn: FuncBuilder, builderIdx: number, tail = false) {
		const traced = debugBuild && builderIdx > captureBuilderIdx;
		if (traced) {
			const site = builderFramePtr(builderIdx);
			if (tail) emitShadowReplaceTop(fn, site);
			else emitShadowPush(fn, site);
		}
		const target = funcBuilders[builderIdx];
		const restore = windows && !tail && fn.windowBytes && !runtimeBuilderName(builderIdx) ? spillWindows(fn) : undefined;
		fn.body.push(tail ? OP_RETURN_CALL : OP_CALL);
		const fixupOffset = fn.body.length;
		for (let i = 0; i < 5; i++) fn.body.push(0);
		fn.callFixups.push({ offset: fixupOffset, builderIdx, size: 5 });
		if (!tail && windows && target) captureWindowResult(target.returnType, fn);
		restore?.();
		if (traced && !tail) emitShadowPop(fn);
	}

	function returnedFnLiteral(
		callNode: NodeMap['call'],
	): NodeMap['fn'] | undefined {
		const callee = callNode.children[0];
		if (callee.kind !== 'ident') return undefined;
		const def = callee.symbol.definition;
		const g =
			def?.kind === 'def' && def.value.kind === 'fn'
				? def.value
				: undefined;
		const stmts = g?.statements ?? [];
		if (stmts.length !== 1) return undefined;
		const s = stmts[0];
		if (s?.kind === 'fn') return s;
		if (s?.kind === 'next' && s.children?.[0]?.kind === 'fn')
			return s.children[0];
		return undefined;
	}

	function resolveFnArg(node: Node): SymbolMap['function'] | undefined {
		return preparation.functionArgument(node, environment);
	}

	// An inline fn literal passed as a higher-order argument (`reduce(t, 0, (a,
	// b){ a + b })`) is lifted to a real top-level function — declared and
	// compiled on first use — so it gets a `builderIdx` and binds to the param
	// like a named fn.
	function liftFnArg(node: Node): SymbolMap['function'] | undefined {
		if (node.kind !== 'fn') return undefined;
		const sym = node.symbol;
		if (!fnDefBuilderIdx.has(sym) && !fnTemplates.has(sym)) {
			const declared = declareFn(sym, node);
			if (declared) compileFnBody(declared.builder, declared.fnNode);
		}
		return sym;
	}

	function compileTemplateCall(
		templateNode: NodeMap['fn'],
		args: Node | undefined,
		fn: FuncBuilder,
		fnSym = templateNode.symbol,
	): Type {
		const params = templateNode.parameters ?? [];
		const argList = resolveArgNodes(fnSym.parameters ?? [], argListFromCall(args));
		const bindings = new Map<GbcSymbol, SymbolMap['function']>();
		params.forEach((p, i) => {
			if (typeOf(p.symbol).kind !== 'function') return;
			const a = argList[i];
			const fa = a ? (resolveFnArg(a) ?? liftFnArg(a)) : undefined;
			if (fa) bindings.set(p.symbol, fa);
		});
		const argTypes = collectArgTypes(args, fn, fnSym);
		let projections: Map<number, RecordType> | undefined;
		argTypes.forEach((actual, i) => {
			const param = params[i]?.symbol;
			const declared = param?.type;
			if (declared && isUnionType(actual) && isUnionType(declared) && hasHandle(declared))
				argTypes[i] = declared;
			const specialized = !inferredTemplates.has(templateNode) && actual.kind === 'type' && actual.family === 'data' &&
				!hasHandle(actual) && !hasHandle(declared) && reorderedArgument(actual, declared);
			const member = specialized ? actual : recordMember(declared, actual);
			if (!member) return;
			(projections ??= new Map()).set(i, member);
			argTypes[i] = member;
		});
		const builderIdx = getOrCreateSpec(templateNode, argTypes, bindings, fnSym.constructorBindings);
		compileCallArgs(args, fnSym, fn, () => emitFixedCall(fn, builderIdx), bindings, false, projections);
		return specReturn.get(builderIdx) ?? abiReturnType(fnSym) ?? BaseTypes.Void;
	}

	function compileDirectCall(
		calleeSym: GbcSymbol,
		args: Node | undefined,
		fn: FuncBuilder,
	): Type {
		const builderIdx = fnDefBuilderIdx.get(calleeSym);
		if (builderIdx === undefined)
			throw new Error(`Unknown function: "${calleeSym.name ?? '?'}"`);
		const fnSym = functionTypeOf(calleeSym);
		if (!fnSym)
			throw new Error(
				`"${calleeSym.name ?? '?'}" has no function type`,
			);
		compileCallArgs(args, fnSym, fn, () => emitFixedCall(fn, builderIdx));
		return abiReturnType(fnSym) ?? BaseTypes.Void;
	}

	function resolveStaticMemberFn(callee: Node): SymbolMap['function'] | undefined {
		return preparation.staticMemberFunction(callee, environment);
	}

	function releaseDeadBorrows(fn: FuncBuilder, lastUses: () => ReadonlyMap<BorrowOrigin, number>, index: number): void {
		if (!fn.owned?.some(value => value.borrowedOrigins)) return;
		const uses = lastUses();
		const retained = fn.owned.filter(value => !value.borrowedOrigins || value.borrowedOrigins.some(origin => (uses.get(origin) ?? -1) > index));
		fn.owned = fn.owned.filter(value => !retained.includes(value));
		emitOwnedFrees(fn);
		fn.owned = retained;
	}

	function consumingExpression(fn: FuncBuilder, compile: () => Type): Type {
		const previous = fn.owned?.slice();
		const type = compile();
		if (scalarOrVoidReturn(type) && fn.owned?.length) {
			const retained = fn.owned.filter(value => previous?.includes(value));
			fn.owned = fn.owned.filter(value => !previous?.includes(value));
			emitOwnedFrees(fn);
			fn.owned = retained;
		}
		return type;
	}

	function compileCall(node: NodeMap['call'], fn: FuncBuilder): Type {
		return consumingExpression(fn, () => compileCallInner(node, fn));
	}

	function materializeThreadCarrier(
		expression: Node,
		carrierType: Type,
		reference: NodeMap['ident'],
		fn: FuncBuilder,
	): void {
		const actual = compileExpr(expression, fn);
		if (isUnknownType(carrierType)) {
			carrierType = actual;
			environment.types.set(reference.symbol, actual);
		}
		if (isUnionType(carrierType) && !isUnionType(actual))
			coerceToUnion(actual, carrierType, fn);
		const symbol = reference.symbol;
		if (isUnionType(carrierType)) {
			const tagLocal = allocLocal(fn, I32);
			const payloadLocal = allocLocal(fn, unionPayloadWasm(carrierType));
			fn.body.push(OP_LOCAL_SET);
			uleb128(tagLocal, fn.body);
			fn.body.push(OP_LOCAL_SET);
			uleb128(payloadLocal, fn.body);
			fn.paramMap.set(symbol, payloadLocal);
			(fn.tagMap ??= new Map()).set(symbol, tagLocal);
		} else {
			const local = allocLocal(fn, gbcToWasm(carrierType));
			fn.body.push(OP_LOCAL_SET);
			uleb128(local, fn.body);
			fn.paramMap.set(symbol, local);
		}
	}

	function compileThread(node: NodeMap['->'], fn: FuncBuilder): Type {
		const plan = preparation.prepareThread(node, child => inferType(child, fn), call => threadCallResolution(call, fn));
		for (const operation of plan.operations) {
			if (operation.kind === 'bind')
				materializeThreadCarrier(operation.expression, operation.type, operation.reference, fn);
			else compileCall(operation.call, fn);
		}
		return compileExpr(plan.result, fn);
	}

	function compileCallInner(node: NodeMap['call'], fn: FuncBuilder): Type {
		const callee = node.children[0];
		const args = node.children[1];
		if (args) {
			const block = getCallableFn(node);
			if (block && !block.parameters) {
				const input = callDataBlock(args);
				if (input) return compileValueExpr({ ...node, kind: '>>', children: [input, block] }, fn);
			}
		}
		if (callee.kind === 'typeident') {
			const calleeType = typeOf(callee.symbol);
			if (isVectorType(calleeType))
				return compileVectorCtor(calleeType, args, fn);
			if (callee.symbol === BufferSymbol)
				return compileBufferCtor(
					bufferTypeOf(BaseTypes.Unknown),
					args,
					fn,
				);
			if (isCollection(calleeType))
				return compileBufferCtor(calleeType, args, fn);
			if (calleeType.kind !== 'type') return BaseTypes.Unknown;
			if (calleeType.family === 'string')
				return compileStringCtor(args, fn);
			if (calleeType.family === 'char')
				return compileCharCtor(args, fn);
			const arm = ownership.findCallArm(calleeType, args, preparation.semantic, arg => inferType(arg, fn));
			if (arm) return compileTemplateCall(arm.node, args, fn, arm.symbol);
			if (isNumericType(calleeType))
				return compileScalarCtor(calleeType, node, fn);
			if (calleeType.family === 'data')
				return compileDataCtor(calleeType, args, fn, node);
		}
		if (callee.kind === 'call') {
			const innerFn = returnedFnLiteral(callee);
			if (!innerFn) throw new Error('Indirect call not yet supported');
			return compileTemplateCall(innerFn, args, fn);
		}
		if (callee.kind === '.') return compileMemberCall(callee, args, fn);
		if (callee.kind !== 'ident')
			throw new Error('Indirect call not yet supported');
		return compileIdentCall(callee, args, fn);
	}

	function unsupportedResource(symbol: SymbolMap['function'], name: keyof typeof resourceResults, node: Node, fn: FuncBuilder): Type {
		for (let i = fnSignature(symbol).params.length; i; i--) fn.body.push(OP_DROP);
		if (resourceResults[name] === 'scalar') {
			emitConst(-1, fn);
			return BaseTypes.Int32;
		}
		const result = abiReturnType(symbol);
		const error = result?.kind === 'type' && result.family === 'union'
			? result.members.find(member => member.kind === 'type' && member.name === 'Unsupported') : undefined;
		if (!result || !error) throw new Error('Missing Unsupported resource result');
		coerceToUnion(emitErrorValue(error, node, fn), result, fn);
		return result;
	}

	function compileMemberCall(
		callee: NodeMap['.'],
		args: Node | undefined,
		fn: FuncBuilder,
	): Type {
		const sfn = resolveStaticMemberFn(callee);
		if (sfn && sfn.flags & Flags.External) {
			if (args) compileCallArgs(args, sfn, fn);
			const sig = fnSignature(sfn);
			emitHostCall(fn, sfn.name ?? '', sig.params, sig.results);
			return abiReturnType(sfn) ?? BaseTypes.Void;
		}
		if (sfn && sfn.flags & Flags.Intrinsic)
			return compileBoundIntrinsic(sfn, args, fn);
		if (sfn) {
			const template = fnTemplates.get(sfn);
			if (template) return compileTemplateCall(template, args, fn);
			const disp = tryCompileDispatch(sfn, args, fn);
			if (disp) return disp;
		}
		if (sfn) return compileDirectCall(sfn, args, fn);
		throw new Error('Indirect call not yet supported');
	}

	function compileIdentCall(
		callee: NodeMap['ident'],
		args: Node | undefined,
		fn: FuncBuilder,
	): Type {
		const calleeSym = callee.symbol;
		const bound = boundFunction(calleeSym);
		if (bound) {
			const template = fnTemplates.get(bound);
			return template ? compileTemplateCall(template, args, fn) : compileDirectCall(bound, args, fn);
		}
		if (calleeSym.kind === 'function' && calleeSym.flags & Flags.Intrinsic)
			return compileBoundIntrinsic(calleeSym, args, fn);
		const templateNode = fnTemplates.get(calleeSym);
		if (templateNode) return compileTemplateCall(templateNode, args, fn);
		const disp = tryCompileDispatch(calleeSym, args, fn);
		if (disp) return disp;
		if (calleeSym.kind === 'function' && !!(calleeSym.flags & Flags.External)) {
			if (args) compileCallArgs(args, calleeSym, fn);
			if (calleeSym.name === 'processString' && options.standardExternals?.has(calleeSym)) {
				const bytes = allocLocal(fn, I32);
				emitStoreLocal(bytes, fn);
				emitLoadLocal(bytes, fn);
				emitConst(1, fn);
				fn.body.push(OP_I32_STORE, 2, 4);
				emitLoadLocal(bytes, fn);
				return BaseTypes.String;
			}
			if (options.standardExternals?.has(calleeSym) && isResourceHost(calleeSym.name))
				return unsupportedResource(calleeSym, calleeSym.name, callee, fn);
			const sig = fnSignature(calleeSym);
			const field = calleeSym.name === 'monotonicHost' && options.standardExternals?.has(calleeSym)
				? 'monotonicMilliseconds' : calleeSym.name;
			emitHostCall(fn, field ?? '', sig.params, sig.results);
			return abiReturnType(calleeSym) ?? BaseTypes.Void;
		}
		return compileDirectCall(calleeSym, args, fn);
	}

	// Emit a call to a resolved dispatch arm: a builder call for an inline-fn or
	// named-fn arm, or a host-import call when the arm is an `external` (e.g.
	// `out = out_i32 | out_str | …`). Args/input must already be on the stack.
	function emitArmCall(
		arm: SymbolMap['function'],
		dispatchName: string | undefined,
		fn: FuncBuilder,
	): void {
		const builderIdx = fnDefBuilderIdx.get(arm);
		if (builderIdx !== undefined) {
			emitFixedCall(fn, builderIdx);
			return;
		}
		if (arm.flags & Flags.External && arm.name) {
			const sig = fnSignature(arm);
			emitHostCall(fn, arm.name, sig.params, sig.results);
			return;
		}
		throw new Error(
			`dispatch "${dispatchName ?? '?'}": arm "${arm.name ?? '_'}" not compiled`,
		);
	}

	function tryCompileDispatch(
		calleeSym: GbcSymbol,
		args: Node | undefined,
		fn: FuncBuilder,
	): Type | undefined {
		const dt = calleeSym.kind === 'function' ? calleeSym : typeOf(calleeSym);
		if (dt.kind !== 'function' || !dt.overloads) return undefined;
		const argTypes = collectArgTypes(args, fn, dt);
		const arm = preparation.semantic.selectCallFunction(dt, args, node => inferType(node, fn),
			(arms, types, _catchAll, argumentsFor) => preparation.resolveOverload(arms, types, fnTemplates, argumentsFor));
		if (!arm)
			throw new Error(
				`dispatch "${calleeSym.name ?? '?'}": no arm accepts (${argTypes
					.map(t => (t.kind === 'type' ? t.name : t.kind))
					.join(', ')}); arms: ${dt.overloads
					.map(o => o.parameters?.[0]?.type?.name ?? '_')
					.join(' | ')}`,
			);
		const tmpl = fnTemplates.get(arm);
		if (tmpl) return compileTemplateCall(tmpl, args, fn);
		if (arm.flags & Flags.Intrinsic)
			return compileBoundIntrinsic(arm, args, fn);
		compileCallArgs(args, arm, fn, () => emitArmCall(arm, calleeSym.name, fn));
		return abiReturnType(arm) ?? BaseTypes.Void;
	}

	function slotSizeOf(nominal: Type | undefined, itemTypes: Type[]): number {
		if (nominal || itemTypes.length === 0) return 4;
		if (itemTypes.every(isFloatType)) return 8;
		if (
			itemTypes.every(
				t => t.kind === 'type' && t.family === 'uint' && t.size === 1,
			)
		)
			return 1;
		return 4;
	}

	function stampNominalTrace(
		node: Node,
		nominal: Type,
		off: number,
		bufLocal: number,
		fn: FuncBuilder,
	) {
		relocTaint(fn);
		fn.body.push(OP_LOCAL_GET);
		uleb128(bufLocal, fn.body);
		fn.body.push(OP_I32_CONST);
		sleb128(
			staticFramePtr(
				nominal.name ?? '',
				(node.kind === 'data' || node.kind === 'call' ? originOf(node) : undefined) ?? fn.name ?? 'main',
				node.line + 1,
				sourceFileOf(node),
			),
			fn.body,
		);
		if (debugBuild) emitFixedCall(fn, captureBuilderIdx);
		fn.body.push(OP_I32_STORE);
		uleb128(2, fn.body);
		uleb128(off, fn.body);
	}

	function storeUnionField(ft: Type, off: number, bufLocal: number, fn: FuncBuilder) {
		const payWasm = unionPayloadWasm(ft);
		const tagTmp = allocLocal(fn, I32);
		const payTmp = allocLocal(fn, payWasm);
		emitStoreLocal(tagTmp, fn);
		emitStoreLocal(payTmp, fn);
		emitLoadLocal(bufLocal, fn);
		emitLoadLocal(payTmp, fn);
		emitFieldStore(ft, off, fn, fieldAlign(ft));
		emitLoadLocal(bufLocal, fn);
		emitLoadLocal(tagTmp, fn);
		emitFieldStore(BaseTypes.Int32, off + fieldAlign(ft), fn);
	}

	function compileStored(node: Node, target: Type, fn: FuncBuilder, comparison?: ComparisonDrops) {
		if (comparison) return compileComparisonValue(node, fn, comparison);
		if (target.kind !== 'type' || !hasHandle(target)) {
			const stored = typeOwnsHeap(target);
			const record = stored && target.kind === 'type' && target.family === 'data' ? target : undefined;
			const actual = compileExpr(node, fn, record, stored);
			return record ? projectOwnedValue(node, actual, record, fn, true) : actual;
		}
		return projectOwnedValue(node, compileExpr(node, fn, target), target, fn);
	}

	function compileInlineView(node: Node, target: RecordType, fn: FuncBuilder, drops: ComparisonDrops): Type {
		if (node.kind === '?' && !evaluatedArguments.get(fn)?.has(node))
			return compileTernary(node, fn, target, drops);
		const actual = compileComparisonValue(node, fn, drops);
		if (actual !== target && actual.kind === 'type' && actual.family === 'data')
			projectRecordArgument(node, actual, target, fn, false, drops);
		return target;
	}

	function freeOmitted(local: number, omitted: OmittedField[] | undefined, fn: FuncBuilder) {
		for (const { key, type, from } of omitted ?? [])
			freeMemberAt(() => emitLoadLocal(local, fn), key, type, from, fn);
	}

	function wrapperOrigins(node: Node, fn: FuncBuilder): BorrowOrigin[] {
		const context = expressionContext(fn);
		const origins = new Set<BorrowOrigin>();
		const seen = new Set<Node>();
		function visit(value: Node) {
			if (seen.has(value)) return;
			seen.add(value);
			for (const origin of preparation.borrowOrigins(value, context)) {
				if (origin.kind !== 'static') origins.add(origin);
				if (origin.kind === 'variable' && origin.definition?.kind === 'def') visit(origin.definition.value);
			}
			if (value.kind === 'ident' && value.symbol.definition?.kind === 'def') {
				origins.add(value.symbol);
				visit(value.symbol.definition.value);
			} else if (value.kind === 'data') {
				for (const item of dataItems(value)) visit(itemValue(item));
			} else if (value.kind === '?' || value.kind === '??') {
				for (const arm of value.children.slice(value.kind === '?' ? 1 : 0)) if (arm) visit(arm);
			} else if (value.kind === 'call' && value.children[0].kind === 'typeident' && value.children[1] &&
				isInlineData(inferType(value, fn))) {
				visit(value.children[1]);
			}
		}
		visit(node);
		return [...origins];
	}

	function releaseOmittedUnion(node: Node, local: number, offset: number, union: Extract<ResolvedType, { family: 'union' }>, fn: FuncBuilder) {
		const payload = allocLocal(fn, unionPayloadWasm(union));
		const tag = allocLocal(fn, I32);
		emitFieldRead(local, union, offset, fn);
		emitStoreLocal(tag, fn);
		emitStoreLocal(payload, fn);
		for (const member of union.members) {
			if (!isHeapType(member)) continue;
			emitLoadLocal(tag, fn);
			emitTagConst(memberTag(member), memberKey(member), fn);
			fn.body.push(OP_I32_EQ, OP_IF, 0x40);
			if (member.kind === 'type' && member.family === 'data') {
				const wrapper = allocLocal(fn, I32);
				loadPayload(payload, union, fn);
				emitStoreLocal(wrapper, fn);
				const fields: OmittedField[] = [];
				collectOmitted(fields, '', member, 0);
				releaseRecordWrapper(node, member, wrapper, fn, fields);
			} else {
				const owner = allocLocal(fn, I32);
				loadPayload(payload, union, fn);
				emitStoreLocal(owner, fn);
				if (hasHandle(member)) {
					emitDataMemberFrees(() => emitLoadLocal(owner, fn), member, fn);
					emitLoadLocal(owner, fn);
					emitFixedCall(fn, freeBuilderIdx);
				} else (fn.owned ??= []).push({
					sym: { kind: 'variable', name: '', flags: 0 }, temp: true, localIdx: owner,
					type: member, conditionalMove: true, borrowedOrigins: wrapperOrigins(node, fn),
				});
			}
			fn.body.push(OP_END);
		}
	}

	function releaseRecordWrapper(node: Node, type: Type, localIdx: number, fn: FuncBuilder, omitted: OmittedField[] = []) {
		const deferred: OmittedField[] = [];
		for (const field of omitted) {
			const member = field.type;
			if (member?.kind === 'type' && member.family === 'union' && hasHandle(member))
				releaseOmittedUnion(node, localIdx, field.from, member, fn);
			else if (!hasHandle(member) && typeOwnsHeap(member)) deferred.push(field);
			else freeMemberAt(() => emitLoadLocal(localIdx, fn), field.key, member, field.from, fn);
		}
		if (deferred.length || !hasHandle(type) && (node.kind === 'ident' || node.kind === '?')) {
			(fn.owned ??= []).push({
				sym: { kind: 'variable', name: '', flags: 0 },
				temp: true,
				localIdx,
				omitted: deferred,
				conditionalMove: true,
				borrowedOrigins: wrapperOrigins(node, fn),
			});
		} else {
			emitLoadLocal(localIdx, fn);
			emitFixedCall(fn, freeBuilderIdx);
		}
	}

	function storeInlineMember(
		itemNode: Node,
		ft: Type,
		off: number,
		bufLocal: number,
		fn: FuncBuilder,
		comparison?: ComparisonDrops,
		beforeWrite?: () => void,
	) {
		// A record member embeds by value — the source block is dead
		// after the copy. Free it (shallow) when this literal owns it:
		// its heap members now live in the inline copy.
		const srcDead = !comparison && (
			hasHandle(ft) || ownableExpr(itemNode, fn) ||
			(itemNode.kind === '?' && typeOwnsHeap(ft)) ||
			(itemNode.kind === 'ident' && !!fn.owned?.some(o => o.sym === itemNode.symbol))
		);
		const scalar = ft.kind === 'type' && ft.family === 'data' && !typeOwnsHeap(ft) ? ft : undefined;
		const view = scalar && (!srcDead || itemNode.kind === '?');
		const drops: ComparisonDrops = [];
		if (view) compileInlineView(itemNode, scalar, fn, drops);
		else {
			const actual = compileStored(itemNode, ft, fn, comparison);
			if (scalar) projectOwnedValue(itemNode, actual, scalar, fn, true);
		}
		const srcLocal = allocLocal(fn, I32);
		fn.body.push(OP_LOCAL_SET);
		uleb128(srcLocal, fn.body);
		beforeWrite?.();
		fn.body.push(OP_LOCAL_GET);
		uleb128(bufLocal, fn.body);
		fn.body.push(OP_I32_CONST);
		sleb128(off, fn.body);
		fn.body.push(OP_I32_ADD);
		fn.body.push(OP_LOCAL_GET);
		uleb128(srcLocal, fn.body);
		fn.body.push(OP_I32_CONST);
		sleb128(fieldBytes(ft), fn.body);
		fn.body.push(0xfc, 0x0a, 0x00, 0x00);
		if (view) for (const drop of drops) drop();
		else if (srcDead) releaseRecordWrapper(itemNode, ft, srcLocal, fn);
	}

	function storeMember(
		itemNode: Node,
		ft: Type,
		off: number,
		bufLocal: number,
		fn: FuncBuilder,
		comparison?: ComparisonDrops,
		beforeWrite?: () => void,
	) {
		if (isUnionType(ft)) {
			const actual = compileStored(itemNode, ft, fn, comparison);
			const record = recordMember(ft, actual);
			if (record && actual.kind === 'type' && actual.family === 'data')
				projectRecordArgument(itemNode, actual, record, fn, !comparison, comparison);
			if (isUnionType(actual) && actual !== ft) projectUnion(itemNode, actual, ft, fn, !comparison, comparison);
			else coerceFallbackValue(record ?? actual, ft, fn);
			beforeWrite?.();
			storeUnionField(ft, off, bufLocal, fn);
			return;
		}
		if (isInlineData(ft)) return storeInlineMember(itemNode, ft, off, bufLocal, fn, comparison, beforeWrite);
		if (isVoidType(ft)) {
			if (itemNode.kind !== 'ident') compileComparisonValue(itemNode, fn, comparison);
			return;
		}
		fn.body.push(OP_LOCAL_GET);
		uleb128(bufLocal, fn.body);
		const t = compileStored(itemNode, ft, fn, comparison);
		if (isFloatType(ft) && gbcToWasm(ft) !== gbcToWasm(t))
			coerceToFloat(t, fn, ft);
		beforeWrite?.();
		emitFieldStore(ft, off, fn);
	}

	function comparisonValueType(node: Node, fn: FuncBuilder): Type {
		node = literalFieldValue(node);
		if (node.kind !== '?' || !node.children[2]) return inferType(node, fn);
		const [condition, yes, no] = node.children;
		const known = constEvalBool(condition, fn);
		if (known !== undefined) return comparisonValueType(known ? yes : no, fn);
		return ternaryType(yes, no, fn);
	}

	function widerLiteral(items: Node[], target: ResolvedType | undefined) {
		return target?.family === 'data' && hasHandle(target) && items.some((item, i) =>
			!Object.hasOwn(target.members, item.kind === 'propdef' && item.symbol.name || String(i)));
	}

	function literalLayoutType(items: Node[], target: ResolvedType | undefined, constructorLiteral: boolean) {
		if (target?.family !== 'data') return;
		if (hasHandle(target) || constructorLiteral && matchesRecordFields(items, target)) return target;
	}

	function matchesUnionLiteral(node: NodeMap['data'], target: Type | undefined, fn: FuncBuilder): target is RecordType {
		return target?.kind === 'type' && target.family === 'data' &&
			!evaluatedArguments.get(fn)?.has(node) && matchesRecordFields(dataItems(node), target) &&
			Object.values(target.members).some(field => field.type && isUnionType(field.type));
	}

	function matchesRecordFields(items: Node[], target: RecordType) {
		return items.length === Object.keys(target.members).length &&
			items.every(item => item.kind === 'propdef' && item.label && Object.hasOwn(target.members, item.symbol.name));
	}

	function singletonValue(items: Node[]): Node | undefined {
		const first = items[0];
		if (items.length === 1 && first && !(first.kind === 'propdef' && first.label))
			return itemValue(first);
	}

	function compileData(
		node: NodeMap['data'],
		fn: FuncBuilder,
		comparison?: ComparisonDrops,
		target?: ResolvedType,
		constructorLiteral = false,
	): Type {
		const items = dataItems(node).flatMap(flattenDataItem);
		if (target && widerLiteral(items, target))
			return projectOwnedValue(node, compileData(node, fn), target, fn);
		const preparedNominal = nominalOf(node);
		const nominal = isTraceComposed(preparedNominal) ? preparedNominal :
			literalLayoutType(items, target, constructorLiteral);
		if (items.length === 0) {
			fn.body.push(OP_I32_CONST);
			sleb128(0, fn.body);
			return BaseTypes.Unknown;
		}
		const singleton = !nominal && singletonValue(items);
		if (singleton) return compileComparisonValue(singleton, fn, comparison);
		const fieldType = comparison ? comparisonValueType : inferType;
		const itemTypes = items.map(it => fieldType(itemValue(it), fn));
		const slotSize = slotSizeOf(nominal, itemTypes);
		const nomLayout = nominal
			? fieldLayout(nominal.members)
			: undefined;
		const layout = nomLayout ?? layoutTypes(itemTypes);
		const totalSize = layout.total;
		fn.body.push(OP_I32_CONST);
		sleb128(totalSize, fn.body);
		emitFixedCall(fn, allocBuilderIdx);
		const bufLocal = allocLocal(fn, I32);
		fn.body.push(OP_LOCAL_SET);
		uleb128(bufLocal, fn.body);
		if (isTraceComposed(nominal) && nomLayout) {
			const off = nomLayout.offs[nomLayout.keys.indexOf('__trace')] ?? 0;
			stampNominalTrace(node, nominal, off, bufLocal, fn);
			comparison?.push(() => freeMemberAt(() => emitLoadLocal(bufLocal, fn), '__trace', nominal, off, fn));
		}
		items.forEach((item, i) => {
			const key = item.kind === 'propdef' && item.symbol.name || String(i);
			const position = nomLayout?.keys.indexOf(key) ?? -1;
			const fallback = i + Number(nomLayout?.keys.includes('__trace') ?? false);
			const off = layout.offs[position >= 0 ? position : fallback] ?? 0;
			const type = nominal?.members[key]?.type ?? itemTypes[i] ?? BaseTypes.Int32;
			storeMember(itemValue(item), type, off, bufLocal, fn, comparison);
		});
		// Embedding moves ownership into the record — drop glue frees members
		// with it, so the source's own entry must not free them again.
		if (comparison) comparison.push(() => {
			emitLoadLocal(bufLocal, fn);
			emitFixedCall(fn, freeBuilderIdx);
		});
		else for (const item of items) releaseOwned(fn, itemValue(item));
		fn.body.push(OP_LOCAL_GET);
		uleb128(bufLocal, fn.body);
		return nominal ?? makeDataType(slotSize, items);
	}

	function flattenDataItem(item: Node): Node[] {
		// A block's items are its elements — nothing splices. Labeled or
		// not, a nested block is one element (an inline unit); collections
		// of records are just blocks whose elements are records.
		return [item];
	}

	function makeDataType(slotSize: number, items: Node[]): Type {
		const members: Record<string, GbcSymbol> = {};
		items.forEach((it, idx) => {
			const t = inferType(itemValue(it));
			const key = it.kind === 'propdef' && it.symbol.name || String(idx);
			members[key] = { kind: 'variable', name: key, flags: 0, type: t };
		});
		return {
			kind: 'type',
			flags: 0,
			name: '__data',
			family: 'data',
			size: slotSize,
			members,
		};
	}

	function memberDataTarget(recv: NodeMap['data'], field: Node): Node {
		const target = dataMemberValue(recv, field);
		if (!target) throw new Error('Member access target not found');
		return target;
	}

	function emitElemLoad(size: number, off: number, fn: FuncBuilder) {
		fn.body.push(size === 8 ? OP_F64_LOAD : size === 1 ? 0x2d : OP_I32_LOAD);
		uleb128(size === 8 ? 3 : size === 1 ? 0 : 2, fn.body);
		uleb128(off, fn.body);
	}

	function emitFieldStore(ft: Type, off: number, fn: FuncBuilder, b = fieldBytes(ft)) {
		if (b === 16) {
			emitSimdOpcode(SIMD_V128_STORE, fn.body);
			uleb128(4, fn.body);
			uleb128(off, fn.body);
			return;
		}
		const op = isFloatType(ft)
			? b === 8
				? OP_F64_STORE
				: OP_F32_STORE
			: b === 8
				? OP_I64_STORE
				: b === 1
					? OP_I32_STORE8
					: b === 2
						? OP_I32_STORE16
						: OP_I32_STORE;
		const align = b === 8 ? 3 : b === 4 ? 2 : b === 2 ? 1 : 0;
		fn.body.push(op);
		uleb128(align, fn.body);
		uleb128(off, fn.body);
	}

	function emitFieldLoad(ft: Type, off: number, fn: FuncBuilder, b = fieldBytes(ft)) {
		if (b === 16) {
			emitSimdOpcode(SIMD_V128_LOAD, fn.body);
			uleb128(4, fn.body);
			uleb128(off, fn.body);
			return;
		}
		const signed = ft.kind === 'type' && ft.family === 'int';
		const op = isFloatType(ft)
			? b === 8
				? OP_F64_LOAD
				: OP_F32_LOAD
			: b === 8
				? OP_I64_LOAD
				: b === 1
					? signed ? OP_I32_LOAD8_S : OP_I32_LOAD8_U
					: b === 2
						? signed ? OP_I32_LOAD16_S : OP_I32_LOAD16_U
						: OP_I32_LOAD;
		const align = b === 8 ? 3 : b === 4 ? 2 : b === 2 ? 1 : 0;
		fn.body.push(op);
		uleb128(align, fn.body);
		uleb128(off, fn.body);
	}

	function compileMemberDollar(field: Node, fn: FuncBuilder): Type {
		const dt = fn.dollarType;
		if (
			fn.dollarLocal !== undefined &&
			dt?.kind === 'type' &&
			dt.family === 'data'
		) {
			const layout = fieldLayout(dt.members);
			let idx = 0;
			if (field.kind === 'number') idx = Number(field.value);
			else if (field.kind === 'ident') {
				const i = layout.keys.indexOf(field.symbol.name ?? '');
				if (i >= 0) idx = i;
			}
			const ft = dt.members[layout.keys[idx] ?? '']?.type ?? BaseTypes.Int32;
			const off = layout.offs[idx] ?? 0;
			return emitFieldRead(fn.dollarLocal, ft, off, fn);
		}
		fn.body.push(OP_I32_CONST);
		sleb128(0, fn.body);
		return BaseTypes.Int32;
	}

	function emitFieldRead(
		baseLocal: number,
		ft: Type,
		off: number,
		fn: FuncBuilder,
	): Type {
		if (isInlineData(ft)) {
			fn.body.push(OP_LOCAL_GET);
			uleb128(baseLocal, fn.body);
			if (off !== 0) {
				fn.body.push(OP_I32_CONST);
				sleb128(off, fn.body);
				fn.body.push(OP_I32_ADD);
			}
			return ft;
		}
		emitLoadLocal(baseLocal, fn);
		if (isUnionType(ft)) {
			const width = fieldAlign(ft);
			emitFieldLoad(ft, off, fn, width);
			emitLoadLocal(baseLocal, fn);
			emitFieldLoad(BaseTypes.Int32, off + width, fn);
		} else emitFieldLoad(ft, off, fn);
		return ft;
	}

	function compileMember(node: NodeMap['.'], fn: FuncBuilder, drops?: ComparisonDrops): Type {
		const recv = node.children[0];
		const field = node.children[1];
		if (recv.kind === 'data' || recv.kind === '.') {
			const result = compileLiteralProjection(node, fn, drops);
			if (result) return result;
		}
		if (
			recv.kind === 'ident' &&
			recv.symbol.kind === 'variable' &&
			recv.symbol.flags & Flags.Module &&
			field.kind === 'ident'
		)
			return compileIdent(field, fn);
		const staticValue = staticNamespaceMember(recv, field);
		if (staticValue) return compileExpr(staticValue, fn);
		if (recv.kind === '$') return compileMemberDollar(field, fn);
		const recvType = inferType(recv, fn);
		if (recvType.kind === 'type' && recvType.family === 'data')
			return compileMemberLoad(recv, recvType, field, fn, drops);
		fn.body.push(OP_I32_CONST);
		sleb128(0, fn.body);
		return BaseTypes.Int32;
	}

	function staticNamespaceMember(recv: Node, field: Node): Node | undefined {
		if (
			recv.kind !== 'ident' ||
			!(recv.symbol.flags & Flags.Intrinsic) ||
			recv.symbol.flags & Flags.Variable
		)
			return undefined;
		const definition = recv.symbol.definition;
		if (definition?.kind !== 'def' || definition.value.kind !== 'data')
			return undefined;
		const items = dataItems(definition.value).flatMap(flattenDataItem);
		let target: Node | undefined;
		if (field.kind === 'number') target = items[Number(field.value)];
		else if (field.kind === 'ident')
			target = items.find(
				item =>
					item.kind === 'propdef' &&
					item.symbol.name === field.symbol.name,
			);
		if (!target) return undefined;
		const value = itemValue(target);
		return value.kind === 'number' ||
			(value.kind === 'ident' && value.symbol.kind === 'literal')
			? value
			: undefined;
	}

	function isStaticMember(value: Node): boolean {
		return value.kind === 'number' ||
			(value.kind === 'ident' &&
				(value.symbol.kind === 'literal' ||
					value.symbol.kind === 'function' ||
					typeOf(value.symbol).kind === 'function'));
	}

	function isStaticNamespace(value: NodeMap['data']): boolean {
		const items = dataItems(value).flatMap(flattenDataItem);
		return items.length > 0 && items.every(item => isStaticMember(itemValue(item)));
	}

	function discardInitializer(value: Node, fn: FuncBuilder, drops: ComparisonDrops) {
		if (value.kind === 'fn' || isStaticMember(value)) return;
		if (!evaluatedArguments.get(fn)?.has(value)) {
			if (value.kind === ',' || value.kind === 'data') {
				const items = value.kind === ',' ? value.children : dataItems(value);
				for (const item of items) discardInitializer(itemValue(item), fn, drops);
				return;
			}
			if (value.kind === '.' && compileLiteralProjection(value, fn, drops, true)) return;
			if (value.kind === '?' && value.children[2]) {
				const [condition, yes, no] = value.children;
				const known = compileKnownCondition(condition, fn);
				if (known !== undefined) {
					discardInitializer(known ? yes : no, fn, drops);
					return;
				}
				compileExpr(condition, fn);
				const branches = comparisonBranches(fn, drops);
				fn.body.push(OP_IF);
				compileTernaryValue(yes, no, BaseTypes.Void, fn, undefined, (arm, cleanup) => {
					discardInitializer(arm, fn, cleanup ?? drops);
					return BaseTypes.Void;
				}, branches?.yes, branches?.no);
				return;
			}
		}
		const type = compileComparisonValue(value, fn, drops);
		if (hasRuntimeValue(type)) {
			fn.body.push(OP_DROP);
			if (isUnionType(type)) fn.body.push(OP_DROP);
		}
	}

	function compileLiteralProjection(node: NodeMap['.'], fn: FuncBuilder, drops?: ComparisonDrops, discard = false): Type | undefined {
		const path: { literal: NodeMap['data']; selected: Node }[] = [];
		function resolve(member: NodeMap['.']): Node | undefined {
			const [recv, field] = member.children;
			if (evaluatedArguments.get(fn)?.has(recv)) return;
			const literal = recv.kind === '.' ? resolve(recv) : recv;
			if (literal?.kind !== 'data' || (recv !== literal && nominalOf(literal))) return;
			const selected = memberDataTarget(literal, field);
			if (dataItems(literal).some(item => item.kind === 'propdef'))
				path.push({ literal, selected });
			return selected;
		}
		const target = resolve(node);
		if (!target) return;
		if (!discard && !path.length) return compileComparisonValue(target, fn, drops);

		const cleanup = drops ?? [];
		const selectedDrops = !discard && isCopyType(inferType(node, fn)) ? cleanup : drops;
		const project = (index: number): Type => {
			const step = path[index];
			if (!step) {
				if (!discard) return compileValueExpr(target, fn, selectedDrops);
				withPipeValue(fn, () => discardInitializer(target, fn, cleanup));
				return BaseTypes.Void;
			}
			let result: Type = BaseTypes.Unknown;
			const evaluate = (item: Node) => {
				const value = itemValue(item);
				if (value === step.selected) {
					result = project(index + 1);
					return;
				}
				if (value.kind === ',') return value.children.forEach(evaluate);
				withPipeValue(fn, () => discardInitializer(value, fn, cleanup));
			};
			dataItems(step.literal).forEach(evaluate);
			return result;
		};
		const result = project(0);
		if (!drops) for (const drop of cleanup) drop();
		return result;
	}

	function compileMemberLoad(
		recv: Node,
		recvType: Type,
		field: Node,
		fn: FuncBuilder,
		drops?: ComparisonDrops,
	): Type {
		if (recvType.kind !== 'type' || recvType.family !== 'data')
			throw new Error('compileMemberLoad: not a data type');
		const layout = fieldLayout(recvType.members);
		let idx: number | undefined;
		if (field.kind === 'number') idx = Number(field.value);
		else if (field.kind === 'ident') {
			const i = layout.keys.indexOf(field.symbol.name ?? '');
			if (i >= 0) idx = i;
		}
		if (idx === undefined || idx < 0 || idx >= layout.keys.length)
			throw new Error('Member access target not found');
		const ft =
			recvType.members[layout.keys[idx] ?? '']?.type ?? BaseTypes.Int32;
		const off = layout.offs[idx] ?? 0;
		const baseLocal = allocLocal(fn, I32);
		compileComparisonValue(recv, fn, drops);
		fn.body.push(OP_LOCAL_SET);
		uleb128(baseLocal, fn.body);
		return emitFieldRead(baseLocal, ft, off, fn);
	}

	function compileInlineFn(_node: NodeMap['fn'], fn: FuncBuilder): Type {
		// In MVP we don't yet emit a funcref table entry for anonymous fn
		// values. As a value, it appears only in deferred positions (e.g.
		// the truthy branch of an optional-else ternary) and isn't invoked.
		// Push a 0 funcref placeholder.
		fn.body.push(OP_I32_CONST);
		sleb128(0, fn.body);
		return BaseTypes.Fn;
	}

	function reorderedArgument(actual: Type, target: Type | undefined, layout: 'root' | 'inline' | 'labels' = 'root'): boolean {
		if (actual === target || target?.kind !== 'type' || target.family !== 'data' ||
			actual.kind !== 'type' || actual.family !== 'data' || (namedData(actual) && namedData(target))) return false;
		const keys = dataMemberKeys(actual.members);
		const expected = dataMemberKeys(target.members);
		if (layout === 'root' && hasHandle(actual)) layout = 'labels';
		if (layout === 'inline' && keys.length > expected.length) return true;
		return expected.some((key, i) => {
			if (keys[i] !== key) return true;
			const field = actual.members[key]?.type;
			return !!field && reorderedArgument(field, target.members[key]?.type, layout === 'labels' ? 'labels' : 'inline');
		});
	}

	function projectBorrowedValue(node: Node, actual: Type, target: Type | undefined, fn: FuncBuilder, drops?: ComparisonDrops, boundary?: 'argument'): Type {
		if (target === actual || target?.kind !== 'type') return actual;
		if (target.family === 'union' && isUnionType(actual) && hasHandle(target))
			return projectUnion(node, actual, target, fn, false, drops);
		if (target.family !== 'data' || actual.kind !== 'type' || actual.family !== 'data') return actual;
		if (isNativeHandle(actual) || isNativeHandle(target)) return actual;
		if (!hasHandle(actual) && !hasHandle(target) &&
			!(boundary === 'argument' && reorderedArgument(actual, target))) return actual;
		projectRecordArgument(node, actual, target, fn, false, drops);
		return target;
	}

	function compileInitializer(node: Node, declared: Type | undefined, fn: FuncBuilder) {
		const target = declared ?? (node.kind === '?' ? inferType(node, fn) : undefined);
		if (target && hasHandle(target) && ownableExpr(node, fn)) return compileStored(node, target, fn);
		if (target?.kind === 'type' && target.family === 'data' && !hasHandle(target) && namedData(target))
			return compileRecordInitializer(node, target, fn);
		if (!declared || declared === BaseTypes.Unknown) {
			const conditional = compileConditionalRecord(node, undefined, fn);
			if (conditional) return conditional;
		}
		return projectBorrowedValue(node, compileExpr(node, fn), declared, fn);
	}

	function unwrapRecordInitializer(node: Node): Node {
		while (node.kind === 'data' && !isTraceComposed(nominalOf(node))) {
			const value = singletonValue(dataItems(node));
			if (!value) break;
			node = value;
		}
		return node;
	}

	function compileConditionalRecord(node: Node, record: RecordType | undefined, fn: FuncBuilder): Type | undefined {
		node = unwrapRecordInitializer(node);
		if (node.kind === '?' && node.children[2]) {
			const inferred = inferType(node, fn);
			if (inferred.kind === 'type' && inferred.family === 'data' && !hasHandle(inferred))
				return compileTernary(node, fn, undefined, undefined, false, record ?? inferred);
		}
	}

	function compileRecordInitializer(node: Node, record: RecordType, fn: FuncBuilder, conditionalArm = false): Type {
		const conditional = compileConditionalRecord(node, record, fn);
		if (conditional) return conditional;
		const layout = conditionalArm ? 'labels' : 'root';
		const actual = node.kind === 'data' && reorderedArgument(inferType(node, fn), record, layout)
			? compileData(node, fn, undefined, record, true)
			: compileExpr(node, fn);
		if (actual.kind === 'type' && actual.family === 'data' &&
			!hasHandle(actual) && (conditionalArm ? actual !== record : reorderedArgument(actual, record, layout))) {
			projectRecordArgument(node, actual, record, fn, ownableExpr(node, fn), undefined, undefined, fn.bindingSym, conditionalArm);
			return record;
		}
		return projectBorrowedValue(node, actual, record, fn);
	}

	function trackConditionalAlias(node: NodeMap['def'], rt: Type, fn: FuncBuilder) {
		if (!fn.owned?.length || rt.kind !== 'type' || rt.family !== 'data') return;
		const value = unwrapRecordInitializer(node.value);
		if (value.kind !== 'ident') return;
		for (const owner of fn.owned)
			if (owner.conditionalProjection && owner.borrowedOrigins?.includes(value.symbol))
				owner.borrowedOrigins = [...owner.borrowedOrigins, node.symbol];
	}

	function compileLocalDef(node: NodeMap['def'], fn: FuncBuilder): Type {
		const sym = node.symbol;
		const declared = node.type ? resolveTypeFromNode(node.type) : undefined;
		stampErrorData(node.value, declared);
		const savedBinding = fn.bindingSym;
		const savedPipeValue = fn.pipeValue;
		fn.bindingSym = sym;
		fn.pipeValue = true;
		let rt: Type;
		try {
			rt = compileInitializer(node.value, declared, fn);
		} finally {
			fn.bindingSym = savedBinding;
			fn.pipeValue = savedPipeValue;
		}
		if (
			declared?.kind === 'type' &&
			declared !== rt &&
			isIntType(declared) &&
			isIntType(rt)
		) {
			coerceIntWidth(rt, declared, fn);
			if (isInt64Type(declared) || !isInt64Type(rt)) rt = declared;
		}
		if (
			declared?.kind === 'type' &&
			(declared.family === 'data' || declared.family === 'buffer')
		)
			rt = declared;
		trackConditionalAlias(node, rt, fn);
		if (isUnionType(rt)) {
			const tagIdx = allocLocal(fn, I32);
			const payIdx = allocLocal(fn, unionPayloadWasm(rt));
			fn.body.push(OP_LOCAL_SET);
			uleb128(tagIdx, fn.body);
			fn.body.push(OP_LOCAL_SET);
			uleb128(payIdx, fn.body);
			fn.paramMap.set(sym, payIdx);
			(fn.tagMap ??= new Map()).set(sym, tagIdx);
			environment.types.set(sym, rt);
			if (ownableExpr(node.value, fn))
				(fn.owned ??= []).push({
					sym,
					localIdx: payIdx,
					tagIdx,
					type: rt,
				});
			return BaseTypes.Void;
		}
		const wasmType = hasRuntimeValue(rt)
			? gbcToWasm(rt)
			: I32;
		const localIdx = allocLocal(fn, wasmType);
		fn.body.push(OP_LOCAL_SET);
		uleb128(localIdx, fn.body);
		fn.paramMap.set(sym, localIdx);
		environment.types.set(sym, rt);
		if (
			ownableExpr(node.value, fn) &&
			isHeapType(rt)
		)
			(fn.owned ??= []).push({ sym, localIdx, type: rt });
		return BaseTypes.Void;
	}

	function callReturnUnion(
		callNode: NodeMap['call'],
		fn: FuncBuilder,
	): ResolvedType | undefined {
		const callee = callNode.children[0];
		if (callee.kind !== 'ident') return undefined;
		const signature = functionTypeOf(callee.symbol);
		if (!signature) return;
		const rt = signature.overloads ? inferType(callNode, fn) : abiReturnType(signature);
		if (rt?.kind === 'type' && rt.family === 'union') return rt;
		return undefined;
	}

	type PipeInlineResult =
		| { kind: 'done' }
		| { kind: 'continue'; source: Node; stages: Node[] }
		| { kind: 'stop' };

	function tryInlinePipeCall(
		source: NodeMap['call'],
		stages: Node[],
		fn: FuncBuilder,
	): PipeInlineResult {
		if (tryInlineEmittingCall(source, stages, fn)) return { kind: 'done' };
		if (emitInlineDepth < MAX_EMIT_INLINE) {
			emitInlineDepth++;
			try {
				if (tryInlineEmitTemplate(source, stages, fn)) return { kind: 'done' };
			} finally {
				emitInlineDepth--;
			}
		}
		const inlined = tryInlineStreamCall(source, fn);
		if (!inlined) return { kind: 'stop' };
		const reflat = flattenPipe([inlined, ...stages]);
		const first = reflat[0];
		if (!first) return { kind: 'stop' };
		return { kind: 'continue', source: first, stages: reflat.slice(1) };
	}

	function compileOptionalSource(
		source: NodeMap['?'],
		stages: Node[],
		fn: FuncBuilder,
	) {
		compileExpr(source.children[0], fn);
		fn.body.push(OP_IF);
		fn.body.push(0x40);
		fn.blockDepth++;
		const inner = source.children[1];
		if (inner.kind === 'fn') {
			compileFnSource(inner, stages, fn);
		} else {
			const t = compileExpr(inner, fn);
			driveStages(stages, t, fn);
		}
		fn.body.push(OP_END);
		fn.blockDepth--;
	}

	function compileDataCallPipe(
		source: NodeMap['data'],
		stages: Node[],
		fn: FuncBuilder,
	): Type | undefined {
		const stage = stages[0];
		if (!stage) return undefined;
		const fnSym =
			stage.kind === '.'
				? resolveStaticMemberFn(stage)
				: stage.kind === 'ident'
					? functionTypeOf(stage.symbol)
					: undefined;
		const args = source.children[0];
		if (fnSym?.overloads) {
			const arm = preparation.resolvePipeOverload(fnSym.overloads, inferType(source, fn), fnTemplates);
			if (arm && arm.flags & Flags.Intrinsic && arm.name === 'get')
				return driveStages(stages.slice(1), compileBoundIntrinsic(arm, args, fn), fn);
		}
		if ((fnSym?.parameters?.length ?? 0) <= 1) return undefined;
		const result =
			stage.kind === '.'
				? compileMemberCall(stage, args, fn)
				: stage.kind === 'ident'
					? compileIdentCall(stage, args, fn)
					: BaseTypes.Unknown;
		const owned = fnSym && isUnionType(result) && calleeCannotRetain(fnSym);
		return driveCallResult(stages.slice(1), result, fn, fnSym, inferType(source, fn), owned ? [] : undefined);
	}

	function compilePipe(children: Node[], fn: FuncBuilder): Type {
		const flat = flattenPipe(children);
		return consumingExpression(fn, () => flat[0]?.kind === 'call'
			? inlineEnvironment(fn, preparation.createEnvironment(environment), () => compilePipeSource(flat, fn))
			: compilePipeSource(flat, fn));
	}

	function compilePipeSource(flat: Node[], fn: FuncBuilder): Type {
		let source = flat[0];
		let stages = flat.slice(1);
		if (!source) throw new Error('Invalid pipe');
		if (source.kind === 'data') {
			const result = compileDataCallPipe(source, stages, fn);
			if (result) return result;
		}

		let originalUnion: ResolvedType | undefined;
		const originalSource = source;
		while (source.kind === 'call' && !fn.pipeValue) {
			if (!originalUnion) originalUnion = callReturnUnion(source, fn);
			const r = tryInlinePipeCall(source, stages, fn);
			if (r.kind === 'done') return BaseTypes.Void;
			if (r.kind === 'stop') break;
			if (r.stages.length > stages.length) originalUnion = undefined;
			source = r.source;
			stages = r.stages;
		}
		if (source.kind === 'loop') {
			compileLoopSource(stages, fn);
			return BaseTypes.Void;
		}
		if (source.kind === 'fn') {
			compileFnSource(source, stages, fn);
			return BaseTypes.Void;
		}
		if (source.kind === ',') {
			const savedFusion = fn.fusion;
			fn.fusion = makeFusion(stages, savedFusion, fn);
			try {
				compileComma(source, fn);
			} finally {
				fn.fusion = savedFusion;
			}
			return BaseTypes.Void;
		}
		if (source.kind === '?' && source.children[2] === undefined) {
			compileOptionalSource(source, stages, fn);
			return BaseTypes.Void;
		}

		return drivePipeValue(source, stages, originalUnion, originalSource, fn);
	}

	function dispatchAliases(source: Node, fn: FuncBuilder): DispatchAliases {
		const aliases: DispatchAliases = [];
		function visit(node: Node) {
			if (node.kind === '?') {
				visit(node.children[1]);
				if (node.children[2]) visit(node.children[2]);
			} else if (node.kind === 'ident') {
				const owner = fn.owned?.findLast(o => o.sym === node.symbol);
				if (owner) {
					if (!aliases.includes(owner)) aliases.push(owner);
				} else {
					const def = node.symbol.definition;
					if (def?.kind === 'def') visit(def.value);
				}
			} else if (node.kind === '>>' && node.children[0]) visit(node.children[0]);
		}
		visit(source);
		return aliases;
	}

	function pipeInputType(source: Type, original?: ResolvedType): Type {
		if (!original) return source;
		if (isUnionType(source) && unionPayloadWasm(source) !== unionPayloadWasm(original))
			return source;
		return original;
	}

	function directArgumentStage(source: Node, first: Node | undefined, fn: FuncBuilder) {
		if (first?.kind !== 'ident') return;
		const target = directFnTarget(first.symbol)?.fnSym;
		if (!target || target.parameters?.length !== 1) return;
		const param = target.parameters[0];
		if (hasHandle(inferType(source, fn)) ||
			argumentNeedsProjection(source, param?.type, fn) ||
			(source.kind === 'data' && param?.ownership === 'own' && param.type &&
				isInlineData(param.type) && scalarOrVoidReturn(abiReturnType(target))))
			return first.symbol;
	}

	function consumesWholeInput(stage: Node, type: Type, target: SymbolMap['function']) {
		const params = target.parameters ?? [];
		if (params.length > 1 && isInlineData(type)) return false;
		const bound = bindCallArguments(params, [stage]);
		return params[bound.arguments.indexOf(stage)]?.ownership === 'own';
	}

	function trackPipeSource(source: Node | undefined, stage: Node | undefined, type: Type, fn: FuncBuilder, ownedResult = false) {
		if (!isHeapType(type)) return;
		const target = preparation.resolvedStage(stage, type, expressionContext(fn));
		if (ownedResult && target && stage && consumesWholeInput(stage, type, target)) return;
		const consumed = ownedResult || (target && movedPipeBuffer(type, target) >= 0);
		if (!consumed && (!source || !ownableExpr(source, fn))) return;
		const sources = consumed && source ? preparation.semantic.pipeOwnerSources(source) : [];
		const locals = registerPipeOwners(sources, fn);
		if (sources.length && locals.length === sources.length) return;
		const localIdx = allocLocal(fn, I32);
		fn.body.push(OP_LOCAL_TEE);
		uleb128(localIdx, fn.body);
		if (!consumed) return localIdx;
		for (const local of locals) {
			emitLoadLocal(localIdx, fn);
			emitLoadLocal(local, fn);
			fn.body.push(OP_I32_EQ, OP_IF, 0x40);
			emitConst(0, fn);
			emitStoreLocal(localIdx, fn);
			fn.body.push(OP_END);
		}
		(fn.owned ??= []).push({ sym: { kind: 'variable', name: '', flags: 0 }, localIdx, type, temp: true, conditionalMove: !!locals.length });
	}

	function registerPipeOwners(sources: Node[], fn: FuncBuilder) {
		const locals: number[] = [];
		for (const value of sources) {
			if (value.kind !== 'ident') continue;
			const localIdx = fn.paramMap.get(value.symbol);
			if (localIdx === undefined) continue;
			locals.push(localIdx);
			if (!fn.owned?.some(o => o.sym === value.symbol))
				(fn.owned ??= []).push({ sym: value.symbol, localIdx, type: inferType(value, fn) });
		}
		return locals;
	}

	function drivePipeValue(
		source: Node,
		stages: Node[],
		originalUnion: ResolvedType | undefined,
		originalSource: Node,
		fn: FuncBuilder,
	): Type {
		const first = directArgumentStage(source, stages[0], fn);
		if (first) {
			const result = compileDirectCall(first, source, fn);
			return driveStages(stages.slice(1), result, fn);
		}
		let sourceType = compileExpr(source, fn, hasHandle(originalUnion) ? undefined : originalUnion);
		if (
			originalUnion &&
			isUnionType(originalUnion) &&
			!isUnionType(sourceType) &&
			hasRuntimeValue(sourceType)
		) {
			coerceToUnion(sourceType, originalUnion, fn);
			sourceType = originalUnion;
		}
		if (
			source.kind === 'call' &&
			sourceType.kind === 'type' &&
			sourceType.family === 'unknown'
		) {
			const inferred = inferType(source, fn);
			if (inferred.kind === 'type' && inferred.family !== 'unknown')
				sourceType = inferred;
		}
		const passType = pipeInputType(sourceType, originalUnion);
		const srcTmp = trackPipeSource(source, stages[0], passType, fn);
		const ownedUnion =
			isUnionType(passType) &&
			!(source.kind === 'ident' && fn.owned?.some(o => o.sym === source.symbol)) &&
			ownableExpr(originalSource, fn)
				? dispatchAliases(source, fn) : undefined;
		const result = driveStages(stages, passType, fn, ownedUnion);
		if (srcTmp !== undefined && scalarOrVoidReturn(result)) {
			const idx = srcTmp;
			const loadTmp = () => {
				fn.body.push(OP_LOCAL_GET);
				uleb128(idx, fn.body);
			};
			emitDataMemberFrees(loadTmp, passType, fn);
			loadTmp();
			emitFixedCall(fn, freeBuilderIdx);
		}
		return result;
	}

	/**
	 * Inline an anonymous sequence fn `{ ... }` body as a pipe source.
	 * Each top-level expression in the body emits through the stages.
	 */
	function compileFnSource(
		source: NodeMap['fn'],
		stages: Node[],
		fn: FuncBuilder,
	) {
		const originFn = recordInlineOrigin(source);
		const stmts = source.statements ?? [];
		for (const s of stmts)
			stampErrorData(s, abiReturnType(source.symbol), originFn);
		const savedFusion = fn.fusion;
		const declaredReturn = abiReturnType(source.symbol);
		fn.fusion = {
			emit: (t: Type, value) => {
				if (stages.length === 0) {
					if (savedFusion) return savedFusion.emit(t, value);
					if (hasRuntimeValue(t)) fn.body.push(OP_DROP);
					return BaseTypes.Void;
				}
				const cur = fn.fusion;
				fn.fusion = savedFusion;
				try {
					if (declaredReturn && isUnionType(declaredReturn)) {
						if (value?.kind === 'string') t = literalType(value) ?? t;
						coerceFallbackValue(t, declaredReturn, fn);
						t = declaredReturn;
					}
					return driveStages(stages, t, fn);
				} finally {
					fn.fusion = cur;
				}
			},
			targetDepth: fn.loop?.targetDepth ?? savedFusion?.targetDepth ?? fn.blockDepth,
		};
		for (const stmt of stmts) {
			if (stmt.kind === ',') {
				for (const c of stmt.children) emitOne(c, fn);
			} else {
				emitOne(stmt, fn);
			}
		}
		fn.fusion = savedFusion;
	}

	function emitOne(expr: Node, fn: FuncBuilder) {
		if (expr.kind === ',') {
			for (const child of expr.children) emitOne(child, fn);
			return;
		}
		if (
			expr.kind === '?' &&
			expr.children[2] &&
			expressionEmitsSequence(expr, callHasNonScalarEmission)
		) {
			emitConditional(expr, fn);
			return;
		}
		if (expr.kind === 'next') {
			compileExpr(expr, fn);
			return;
		}
		if (expr.kind === 'break' || expr.kind === 'done') {
			compileExpr(expr, fn);
			return;
		}
		if (tryInlineEmitCall(expr, fn)) return;
		const t = compileExpr(expr, fn);
		if (
			fn.fusion &&
			hasRuntimeValue(t)
		) {
			emitToFusion(expr, t, fn);
		} else if (
			hasRuntimeValue(t)
		) {
			fn.body.push(OP_DROP);
		}
	}

	function emitConditional(node: NodeMap['?'], fn: FuncBuilder): void {
		const condition = node.children[0];
		const truthy = node.children[1];
		const falsy = node.children[2];
		if (!falsy) {
			compileExpr(node, fn);
			return;
		}
		const known = compileKnownCondition(condition, fn);
		if (known !== undefined) {
			emitOne(known ? truthy : falsy, fn);
			return;
		}
		compileExpr(condition, fn);
		fn.body.push(OP_IF, 0x40);
		fn.blockDepth++;
		emitOne(truthy, fn);
		fn.body.push(OP_ELSE);
		emitOne(falsy, fn);
		fn.body.push(OP_END);
		fn.blockDepth--;
	}

	function flattenPipe(children: Node[]): Node[] {
		const out: Node[] = [];
		for (const c of children) {
			if (c.kind === '>>') out.push(...flattenPipe(c.children));
			else out.push(c);
		}
		return out;
	}

	/**
	 * Inline a multi-emit fn body at a pipe-source call site. Wraps the
	 * inlined body in a WASM block so `done` can branch to its end without
	 * returning from the enclosing function.
	 */

	function bindInlineParams(
		params: NodeMap['parameter'][],
		argList: Node[],
		fn: FuncBuilder,
		ownArgs?: boolean,
		ownedIn?: boolean[],
	): boolean {
		const facts = bindCallArguments(
			params.map(p => p.symbol),
			argList,
		);
		for (const i of facts.evaluationOrder) {
			const p = params[i];
			if (!p) return false;
			const argNode = facts.arguments[i];
			if (!argNode) return false;
			bindOneParam(
				p,
				argNode,
				ownArgs,
				p.symbol.ownership === 'own' || ownedIn?.[i],
				fn,
			);
		}
		return true;
	}

	function bindOneParam(
		p: NodeMap['parameter'],
		argNode: Node,
		ownArgs: boolean | undefined,
		ownedInFlag: boolean | undefined,
		fn: FuncBuilder,
	): void {
		const pSym = p.symbol;
		let parameterType = typeOf(pSym);
		if (parameterType.kind === 'function') {
			// A function-valued argument binds by symbol (like the
			// monomorphization path) rather than compiling as a value.
			const fa = resolveFnArg(argNode) ?? liftFnArg(argNode);
			if (fa) {
				environment.bindings.set(pSym, fa);
				return;
			}
		}
		stampErrorData(argNode, parameterType);
		const target = parameterType;
		const argType = withPipeValue(fn, () => {
			if (argNode.kind === 'data' && matchesUnionLiteral(argNode, target, fn))
				return compileData(argNode, fn, undefined, target, true);
			return compileExpr(argNode, fn);
		});
		coerceIntWidth(argType, parameterType, fn);
		maybeUpcastAdjust(argType, parameterType, fn);
		if (isUnknownType(parameterType))
			environment.types.set(pSym, parameterType = argType);
		if (
			parameterType.kind === 'type' &&
			parameterType.family === 'union' &&
			argType.kind === 'type' &&
			argType.family !== 'union'
		) {
			environment.types.set(pSym, parameterType = argType);
		}
		const { localIdx } = bindStageLocal(p, parameterType, fn);
		trackInlineOwned(p, argNode, argType, localIdx, ownArgs, ownedInFlag, fn);
	}

	// A fresh arg bound for an inlined body that cannot retain it is this
	// frame's to free — the param local doubles as the temp. An owned-in slot
	// keeps its real name so the inlined body's moves and re-passes release it.
	function trackInlineOwned(
		p: NodeMap['parameter'],
		argNode: Node,
		argType: Type,
		localIdx: number,
		ownArgs: boolean | undefined,
		ownedInFlag: boolean | undefined,
		fn: FuncBuilder,
	): void {
		if (!isHeapType(argType)) return;
		if (ownedInFlag) {
			releaseOwned(fn, argNode);
			(fn.owned ??= []).push({
				sym: p.symbol,
				localIdx,
				type: argType,
				paramOwned: true,
			});
			return;
		}
		const pType = typeOf(p.symbol);
		if (
			ownArgs &&
			pType.kind === 'type' &&
			pType.family !== 'union' &&
			ownableExpr(argNode, fn)
		)
			(fn.owned ??= []).push({
				sym: { kind: 'variable', name: '', flags: 0 },
				localIdx,
				type: argType,
				temp: true,
			});
	}

	function getCallableFn(callNode: NodeMap['call']): NodeMap['fn'] | undefined {
		const callee = callNode.children[0];
		if (callee.kind === '.') {
			const fn = resolveStaticMemberFn(callee);
			const definition = fn?.definition;
			if (definition?.kind === 'fn') return definition;
			if (definition?.kind === 'def' && definition.value.kind === 'fn')
				return definition.value;
			return;
		}
		if (callee.kind !== 'ident') return;
		const bound = boundFunction(callee.symbol);
		if (bound?.definition?.kind === 'fn') return bound.definition;
		if (
			bound?.definition?.kind === 'def' &&
			bound.definition.value.kind === 'fn'
		)
			return bound.definition.value;
		const fnDef = callee.symbol.definition;
		if (!fnDef || fnDef.kind !== 'def') return;
		const fnNode = fnDef.value;
		if (fnNode.kind !== 'fn') return;
		return fnNode;
	}

	function callHasNonScalarEmission(callNode: NodeMap['call']): boolean {
		const callee = callNode.children[0];
		const typed =
			callee.kind === 'ident'
				? resolveFnArg(callee)
				: callee.kind === '.'
					? resolveStaticMemberFn(callee)
					: undefined;
		const fnNode = getCallableFn(callNode);
		return (
			(!!typed && hasNonScalarEmission(typed)) ||
			(!!fnNode && hasNonScalarEmission(fnNode.symbol))
		);
	}

	function makeFusion(stages: Node[], savedFusion: Fusion | undefined, fn: FuncBuilder): Fusion {
		return {
			emit: (t: Type) => {
				if (stages.length === 0) {
					if (savedFusion) return savedFusion.emit(t);
					if (!hasRuntimeValue(t)) return BaseTypes.Void;
					if (!hasRuntimeValue(fn.returnType)) {
						fn.body.push(OP_DROP);
						return BaseTypes.Void;
					}
					return undefined;
				}
				const cur = fn.fusion;
				fn.fusion = savedFusion;
				const rt = driveStages(stages, t, fn);
				fn.fusion = cur;
				return rt;
			},
			targetDepth: fn.loop?.targetDepth ?? savedFusion?.targetDepth ?? fn.blockDepth,
		};
	}

	function tryInlineEmittingCall(
		callNode: NodeMap['call'],
		stages: Node[],
		fn: FuncBuilder,
	): boolean {
		return inlineEnvironment(fn, preparation.createEnvironment(environment), () => {
			const fnNode = getCallableFn(callNode);
			if (!fnNode) return false;
			const params = fnNode.parameters ?? [];
			if (
				!callHasNonScalarEmission(callNode) &&
				(params.length > 0 && !fnNode.symbol.forwardsPipe ||
					!callNode.children[1])
			)
				return false;
			if (inliningStages.has(fnNode.symbol)) return false;
			const stmts = fnNode.statements ?? [];

			if (fnNode.typeParameters?.length) {
				const argTypes = collectArgTypes(callNode.children[1], fn, fnNode.symbol);
				environment.typeArguments = preparation.semantic.callTypeBindings(fnNode.symbol, argTypes);
			}
			const argList = argListFromCall(callNode.children[1]);
			const scalarEmissions = resolvedEmissionType(fnNode.symbol)?.elements.every(scalarOrVoidReturn);
			if (params.length > 0 && !bindInlineParams(params, argList, fn, scalarEmissions)) return false;

			const savedDollarLocal = fn.dollarLocal;
			const savedDollarTagLocal = fn.dollarTagLocal;
			const savedDollarType = fn.dollarType;
			if (params.length === 0) {
				const dataType = buildCallDataBlock(callNode.children[1], fn);
				const { localIdx, tagIdx } = bindStageLocal(
					undefined,
					hasRuntimeValue(dataType) ? dataType : BaseTypes.Int32,
					fn,
				);
				fn.dollarLocal = localIdx;
				fn.dollarTagLocal = tagIdx;
				fn.dollarType = dataType;
			}

			inliningStages.add(fnNode.symbol);
			fn.body.push(OP_BLOCK);
			fn.body.push(0x40);
			fn.blockDepth++;
			const savedFusion = fn.fusion;
			const savedCompletion = fn.completion;
			fn.completion = { depth: fn.blockDepth };
			fn.fusion = makeFusion(stages, savedFusion, fn);
			const inlineName = recordInlineOrigin(fnNode);
			try {
				for (const stmt of stmts) {
					stampErrorData(stmt, abiReturnType(fnNode.symbol), inlineName);
					emitOne(stmt, fn);
				}
			} finally {
				inliningStages.delete(fnNode.symbol);
				fn.fusion = savedFusion;
				fn.completion = savedCompletion;
				fn.dollarLocal = savedDollarLocal;
				fn.dollarTagLocal = savedDollarTagLocal;
				fn.dollarType = savedDollarType;
			}
			fn.body.push(OP_END);
			fn.blockDepth--;
			return true;
		});
	}

	function callDataBlock(args: Node): NodeMap['data'] | undefined {
		const first = args.kind === ',' ? args.children[0] : args;
		if (first) return { ...first, kind: 'data', children: [args] };
	}

	function buildCallDataBlock(
		args: Node | undefined,
		fn: FuncBuilder,
	): Type {
		const input = args && callDataBlock(args);
		if (input) return compileData(input, fn);
		fn.body.push(OP_I32_CONST);
		sleb128(0, fn.body);
		return BaseTypes.Unknown;
	}

	function argumentNeedsProjection(arg: Node, target: Type | undefined, fn: FuncBuilder): boolean {
		if (target?.kind !== 'type' || target.family !== 'data') return false;
		if (arg.kind === '?' && arg.children[2] && !hasHandle(target))
			return argumentNeedsProjection(arg.children[1], target, fn) ||
				argumentNeedsProjection(arg.children[2], target, fn);
		return reorderedArgument(inferType(arg, fn), target);
	}

	function needsRecordProjection(signature: SymbolMap['function'], args: Node[], fn: FuncBuilder) {
		const params = signature.parameters;
		if (!params?.some(p => p.type?.kind === 'type' && p.type.family === 'data') || !scalarOrVoidReturn(abiReturnType(signature)))
			return false;
		const bound = bindCallArguments(params, args);
		return params.some((p, i) => {
			const arg = bound.arguments[i];
			return p.type?.kind === 'type' && p.type.family === 'data' && p.ownership !== 'own' && !!arg &&
				argumentNeedsProjection(arg, p.type, fn) &&
				!ownership.ownedParameters(signature, environment)?.[i];
		});
	}

	function requiresCallCleanup(signature: SymbolMap['function'], args: Node[], fn: FuncBuilder) {
		const ret = abiReturnType(signature);
		if (ret && isUnionType(ret) && calleeCannotRetain(signature)) {
			const owned = ownership.ownedParameters(signature, environment);
			if (signature.parameters?.some((p, i) =>
				p.ownership !== 'own' && !owned?.[i] && supportsArgumentDrops(p.type)
			)) return true;
		}
		return needsRecordProjection(signature, args, fn);
	}

	function tryInlineStreamCall(
		callNode: NodeMap['call'],
		fn: FuncBuilder,
	): Node | undefined {
		const callee = callNode.children[0];
		if (callee.kind !== 'ident') return;
		const sym = callee.symbol;
		if (fnTemplates.has(sym)) return;
		const fnNode = getCallableFn(callNode);
		if (!fnNode) return;
		const stmts = fnNode.statements ?? [];
		const tail = stmts[stmts.length - 1];
		if (tail?.kind !== 'next') return;
		const body = tail.children?.[0];
		if (!body) return;
		for (let i = 0; i < stmts.length - 1; i++) {
			const s = stmts[i];
			if (!s || (s.kind !== 'def' && s.kind !== '=')) return;
		}

		const params = fnNode.parameters ?? [];
		const signature = fnNode.symbol;
		const argList = argListFromCall(callNode.children[1]);
		if (requiresCallCleanup(signature, argList, fn)) return;
		if (!bindInlineParams(params, argList, fn)) return;
		const inlineName = recordInlineOrigin(fnNode);
		for (let i = 0; i < stmts.length - 1; i++) {
			const s = stmts[i];
			if (s) compileExpr(s, fn);
		}
		stampErrorData(body, abiReturnType(fnNode.symbol), inlineName);
		return body;
	}

	function compileLoopSource(stages: Node[], fn: FuncBuilder) {
		const counter = allocLocal(fn, I32);
		fn.body.push(OP_I32_CONST);
		sleb128(0, fn.body);
		fn.body.push(OP_LOCAL_SET);
		uleb128(counter, fn.body);

		fn.body.push(OP_BLOCK);
		fn.body.push(0x40);
		fn.blockDepth++;
		const targetDepth = fn.blockDepth;
		fn.body.push(OP_LOOP);
		fn.body.push(0x40);
		fn.blockDepth++;

		const savedFusion = fn.fusion;
		fn.fusion = {
			emit: (t: Type) => {
				if (savedFusion) return savedFusion.emit(t);
				if (hasRuntimeValue(t)) {
					fn.body.push(OP_DROP);
					if (isUnionType(t)) fn.body.push(OP_DROP);
				}
				return BaseTypes.Void;
			},
			targetDepth,
		};

		fn.body.push(OP_LOCAL_GET);
		uleb128(counter, fn.body);
		// Values owned by one iteration (stage-body locals, arg temps) die
		// with it — free them per iteration, not at frame exit, so loops
		// run flat.
		const ownedBase = fn.owned?.length ?? 0;
		const outerLoop = fn.loop;
		fn.loop = { targetDepth, ownedBase };
		driveStages(stages, BaseTypes.Int32, fn);
		fn.loop = outerLoop;
		if (fn.owned && fn.owned.length > ownedBase) {
			emitOwnedFrees(fn, ownedBase);
			fn.owned.length = ownedBase;
		}

		fn.body.push(OP_LOCAL_GET);
		uleb128(counter, fn.body);
		fn.body.push(OP_I32_CONST);
		sleb128(1, fn.body);
		fn.body.push(OP_I32_ADD);
		fn.body.push(OP_LOCAL_SET);
		uleb128(counter, fn.body);

		fn.body.push(OP_BR);
		uleb128(0, fn.body);

		fn.body.push(OP_END);
		fn.blockDepth--;
		fn.body.push(OP_END);
		fn.blockDepth--;

		fn.fusion = savedFusion;
	}

	function driveStagesEmpty(inputType: Type, fn: FuncBuilder): Type {
		if (hasRuntimeValue(inputType) && fn.fusion && !fn.pipeValue) {
			fn.fusion.emit(inputType);
			return BaseTypes.Void;
		}
		return inputType;
	}

	// Re-derive an unannotated multi-data slot's type from the concrete
	// input every call (recursion needs the shrinking per-level type); annotated
	// slots keep their declared type.
	function rederiveSlotType(
		p: NodeMap['parameter'],
		idx: number,
		inputType: Type,
		headCount: number,
		allKeys: string[],
	): void {
		if (p.type) return;
		if (idx < headCount) {
			environment.types.set(p.symbol,
				inputType.kind === 'type' && inputType.family === 'data'
					? (inputType.members[allKeys[idx] ?? '']?.type ?? BaseTypes.Int32)
					: inputType);
			return;
		}
		if (inputType.kind !== 'type' || inputType.family !== 'data') {
			environment.types.set(p.symbol, BaseTypes.Void); // scalar → empty rest
			return;
		}
		const restKeys = allKeys.slice(headCount);
		const singleRest =
			restKeys.length === 1
				? inputType.members[restKeys[0] ?? '']?.type
				: undefined;
		if (restKeys.length === 0) environment.types.set(p.symbol, BaseTypes.Void);
		else if (
			restKeys.length === 1 &&
			!(singleRest?.kind === 'type' && singleRest.family === 'data')
		)
			// A single scalar rest collapses to the value. A record
			// element stays wrapped — collapsing it would be
			// indistinguishable from a block of its fields.
			environment.types.set(p.symbol, singleRest ?? BaseTypes.Int32);
		else {
			const members: Record<string, GbcSymbol> = {};
			restKeys.forEach((k, i) => {
				members[String(i)] = {
					kind: 'variable',
					name: String(i),
					flags: 0,
					type: inputType.members[k]?.type ?? BaseTypes.Int32,
				};
			});
			environment.types.set(p.symbol, {
				kind: 'type',
				flags: 0,
				name: '__data',
				family: 'data',
				size: inputType.size,
				members,
			});
		}
	}

	// Scalar input lifts to [scalar] — head slot = the value (on stack),
	// remaining slots = Void. Used by recursive generic stages when the data has
	// collapsed to a scalar.
	function bindScalarLift(
		params: NodeMap['parameter'][],
		inputType: Type,
		fn: FuncBuilder,
	): void {
		params.forEach((p, idx) => {
			if (!p.type) environment.types.set(p.symbol, idx === 0 ? inputType : BaseTypes.Void);
			// The head slot holds the scalar (already on the stack) and must match
			// its wasm type (e.g. f64); rest slots are the Void i32 sentinel.
			const slotType = typeOf(p.symbol);
			const localIdx = allocLocal(
				fn,
				idx === 0 && hasRuntimeValue(slotType)
					? gbcToWasm(slotType)
					: I32,
			);
			if (idx !== 0) {
				fn.body.push(OP_I32_CONST);
				sleb128(0, fn.body);
			}
			fn.body.push(OP_LOCAL_SET);
			uleb128(localIdx, fn.body);
			fn.paramMap.set(p.symbol, localIdx);
		});
	}

	function bindSingleParam(
		params: NodeMap['parameter'][],
		inputType: Type,
		fn: FuncBuilder,
	): void {
		const p = params[0];
		if (p && isUnknownType(typeOf(p.symbol))) {
			const declared = p.type?.kind === 'typeident' ? typeOf(p.type.symbol) : inputType;
			environment.types.set(p.symbol, isUnknownType(declared) ? inputType : declared);
		}
		const pType = p ? typeOf(p.symbol) : inputType;
		if (isUnionType(pType)) coerceFallbackValue(inputType, pType, fn);
		else if (p) projectStageArgument(p, inputType, pType, fn);
		const { localIdx, tagIdx } = bindStageLocal(p, pType, fn);
		if (!p?.label) {
			fn.dollarLocal = localIdx;
			fn.dollarTagLocal = tagIdx;
			fn.dollarType = pType;
		}
	}

	function bindStageLocal(p: NodeMap['parameter'] | undefined, pType: Type, fn: FuncBuilder) {
		let tagIdx: number | undefined;
		if (isUnionType(pType)) {
			tagIdx = allocLocal(fn, I32);
			fn.body.push(OP_LOCAL_SET);
			uleb128(tagIdx, fn.body);
			if (p) (fn.tagMap ??= new Map()).set(p.symbol, tagIdx);
		}
		const localIdx = allocLocal(
			fn,
			isUnionType(pType) ? unionPayloadWasm(pType) : gbcToWasm(pType),
		);
		fn.body.push(OP_LOCAL_SET);
		uleb128(localIdx, fn.body);
		if (p) fn.paramMap.set(p.symbol, localIdx);
		return { localIdx, tagIdx };
	}

	function bindMultiData(
		params: NodeMap['parameter'][],
		inputType: Type,
		fn: FuncBuilder,
	): void {
		const dataLocal = allocLocal(fn, I32);
		fn.body.push(OP_LOCAL_SET);
		uleb128(dataLocal, fn.body);
		const inputData =
			inputType.kind === 'type' && inputType.family === 'data'
				? inputType
				: undefined;
		const inputLayout = inputData ? fieldLayout(inputData.members) : undefined;
		const itemSize =
			inputType.kind === 'type' && inputType.size > 0 ? inputType.size : 4;
		const inputMembers = inputLayout?.keys ?? [];
		const order = inlinePipeOrder(inputMembers, params.map(p => p.symbol.name));
		const headCount = params.length - 1;

		const allKeys = order?.map(index => inputMembers[index] ?? '') ?? inputMembers;
		if (inTemplateInline > 0)
			params.forEach((p, idx) =>
				rederiveSlotType(p, idx, inputType, headCount, allKeys),
			);

		const bindUnionSlot = (pSym: GbcSymbol, sft: Type, sOff: number) => {
			const payWasm = unionPayloadWasm(sft);
			const payLoc = allocLocal(fn, payWasm);
			const tagLoc = allocLocal(fn, I32);
			emitFieldRead(dataLocal, sft, sOff, fn);
			emitStoreLocal(tagLoc, fn);
			emitStoreLocal(payLoc, fn);
			fn.paramMap.set(pSym, payLoc);
			(fn.tagMap ??= new Map()).set(pSym, tagLoc);
		};

		const bindRestSubBlock = (
			pSym: GbcSymbol,
			ptype: Type,
			localIdx: number,
		) => {
			if (ptype.kind !== 'type' || ptype.family !== 'data') return;
			const restLayout = fieldLayout(ptype.members);
			fn.body.push(OP_I32_CONST);
			sleb128(restLayout.total || 4, fn.body);
			emitFixedCall(fn, allocBuilderIdx);
			fn.body.push(OP_LOCAL_SET);
			uleb128(localIdx, fn.body);
			// The rest block is this frame's scratch — free it (block only:
			// no type on the entry, so no member walk — its pointers are
			// borrows of the original collection).
			(fn.owned ??= []).push({
				sym: { kind: 'variable', name: '', flags: 0 },
				localIdx,
				temp: true,
			});
			for (let i = 0; i < restLayout.keys.length; i++) {
				const rft =
					ptype.members[restLayout.keys[i] ?? '']?.type ?? BaseTypes.Int32;
				const srcOff = inputLayout
					? (inputLayout.offs[headCount + i] ?? 0)
					: (headCount + i) * itemSize;
				const dstOff = restLayout.offs[i] ?? 0;
				// A record element copies whole (its bytes, not a slot load).
				if (isInlineData(rft)) {
					fn.body.push(OP_LOCAL_GET);
					uleb128(localIdx, fn.body);
					fn.body.push(OP_I32_CONST);
					sleb128(dstOff, fn.body);
					fn.body.push(OP_I32_ADD);
					fn.body.push(OP_LOCAL_GET);
					uleb128(dataLocal, fn.body);
					fn.body.push(OP_I32_CONST);
					sleb128(srcOff, fn.body);
					fn.body.push(OP_I32_ADD);
					fn.body.push(OP_I32_CONST);
					sleb128(fieldBytes(rft), fn.body);
					fn.body.push(0xfc, 0x0a, 0x00, 0x00);
					continue;
				}
				fn.body.push(OP_LOCAL_GET);
				uleb128(localIdx, fn.body);
				fn.body.push(OP_LOCAL_GET);
				uleb128(dataLocal, fn.body);
				emitFieldLoad(rft, srcOff, fn);
				emitFieldStore(rft, dstOff, fn);
			}
			fn.paramMap.set(pSym, localIdx);
		};

		params.forEach((p, idx) => {
			const pSym = p.symbol;
			if (isUnknownType(typeOf(pSym))) environment.types.set(pSym, BaseTypes.Int32);
			const ptype = typeOf(pSym);
			const isLast = idx === headCount;
			// Empty rest binds Void.
			if (isLast && ptype.kind === 'type' && ptype.family === 'void') {
				const localIdx = allocLocal(fn, I32);
				fn.body.push(OP_I32_CONST);
				sleb128(0, fn.body);
				fn.body.push(OP_LOCAL_SET);
				uleb128(localIdx, fn.body);
				fn.paramMap.set(pSym, localIdx);
				return;
			}
			const localIdx = allocLocal(fn, gbcToWasm(typeOf(pSym)));
			// Multi-element rest materializes a sub-data-block; a
			// single-element rest falls through to slot read.
			if (isLast && inputMembers.length > params.length && isInlineData(ptype)) {
				bindRestSubBlock(pSym, ptype, localIdx);
				return;
			}
			const slotIdx = order?.[idx] ?? idx;
			const sft =
				inputData && inputLayout
					? (inputData.members[inputLayout.keys[slotIdx] ?? '']?.type ??
						typeOf(pSym))
					: typeOf(pSym);
			const sOff = inputLayout
				? (inputLayout.offs[slotIdx] ?? 0)
				: slotIdx * itemSize;
			if (isUnionType(sft)) {
				bindUnionSlot(pSym, sft, sOff);
				return;
			}
			// A record element binds as an interior pointer into the block —
			// a borrow of the collection, never a value load.
			if (isInlineData(sft)) {
				fn.body.push(OP_LOCAL_GET);
				uleb128(dataLocal, fn.body);
				if (sOff !== 0) {
					fn.body.push(OP_I32_CONST);
					sleb128(sOff, fn.body);
					fn.body.push(OP_I32_ADD);
				}
				fn.body.push(OP_LOCAL_SET);
				uleb128(localIdx, fn.body);
				fn.paramMap.set(pSym, localIdx);
				return;
			}
			fn.body.push(OP_LOCAL_GET);
			uleb128(dataLocal, fn.body);
			emitFieldLoad(sft, sOff, fn);
			if (detachStageBuffer(inputType, dataLocal, sOff, sft, pSym, fn))
				(fn.owned ??= []).push({ sym: pSym, localIdx, type: sft, paramOwned: true });
			fn.body.push(OP_LOCAL_SET);
			uleb128(localIdx, fn.body);
			fn.paramMap.set(pSym, localIdx);
		});
	}

	function beginStageCompletion(stage: NodeMap['fn'], fn: FuncBuilder) {
		if (!hasStageCompletion(stage, !!fn.pipeValue)) return;
		fn.body.push(OP_BLOCK, 0x40);
		const priorOwners = new Set(fn.owned);
		fn.completion = { depth: ++fn.blockDepth, priorOwners };
		return priorOwners;
	}

	function driveFnStage(
		stage: NodeMap['fn'],
		inputType: Type,
		rest: Node[],
		fn: FuncBuilder,
	): Type {
		recordInlineOrigin(stage);
		return inlineEnvironment(fn, preparation.createEnvironment(environment), () => {
			const params = stage.parameters ?? [];
			const savedDollarLocal = fn.dollarLocal;
			const savedDollarTagLocal = fn.dollarTagLocal;
			const savedDollarType = fn.dollarType;
			const scalarLift =
				inTemplateInline > 0 &&
				params.length > 1 &&
				!(inputType.kind === 'type' && inputType.family === 'data');
			const isMultiData = params.length > 1 && !scalarLift;
			if (scalarLift) bindScalarLift(params, inputType, fn);
			else if (isMultiData) bindMultiData(params, inputType, fn);
			else bindSingleParam(params, inputType, fn);

			const savedFusion = fn.fusion;
			const valueMode = !!fn.pipeValue;
			const savedCompletion = fn.completion;
			const priorOwners = beginStageCompletion(stage, fn);
			fn.fusion = valueMode ? undefined : makeFusion(rest, savedFusion, fn);
			let result: Type = BaseTypes.Void;
			try {
				for (const stmt of stage.statements ?? []) {
					if (valueMode) result = compileExpr(stmt, fn);
					else if (stmt.kind === ',')
						for (const c of stmt.children) emitOne(c, fn);
					else emitOne(stmt, fn);
				}
			} finally {
				if (priorOwners) {
					emitOwnedFrees(fn, 0, priorOwners);
					fn.owned = fn.owned?.filter(owner => priorOwners.has(owner));
					fn.body.push(OP_END);
					fn.blockDepth--;
					fn.completion = savedCompletion;
				}
				fn.fusion = savedFusion;
				fn.dollarLocal = savedDollarLocal;
				fn.dollarTagLocal = savedDollarTagLocal;
				fn.dollarType = savedDollarType;
			}
			if (valueMode) return driveStages(rest, result, fn);
			return BaseTypes.Void;
		});
	}

	// Drive a generic Sequence template as a pipe stage. The piped value
	// (already on the stack) becomes the template's first value-param; mirrors
	// tryInlineEmitTemplate but sources its input from the pipe, not call args.
	function driveTemplateStage(
		template: NodeMap['fn'],
		inputType: Type,
		rest: Node[],
		fn: FuncBuilder,
	): Type {
		return inlineEnvironment(fn, preparation.createEnvironment(environment), () => {
			const vparams = template.parameters ?? [];
			const p0 = vparams[0];
			if (!p0) return BaseTypes.Void;
			const isVoid = inputType.kind === 'type' && inputType.family === 'void';
			const isEmpty =
				inputType.kind === 'type' &&
				inputType.family === 'data' &&
				Object.keys(inputType.members).length === 0;
			if (isVoid || isEmpty) {
				if (!isVoid) fn.body.push(OP_DROP);
				return BaseTypes.Void; // base case: nothing to emit
			}
			if (typeOf(p0.symbol).kind !== 'function') environment.types.set(p0.symbol, inputType);
			if (inputType.kind === 'type' && inputType.family === 'unknown')
				throw new Error(
					`stage "${template.symbol.name ?? '?'}" received an unresolved (unknown) input type — the upstream value's type could not be inferred (e.g. an unresolved generic return)`,
				);
			bindStageLocal(p0, inputType, fn);
			inTemplateInline++;
			try {
				compileFnSource(template, rest, fn);
			} finally {
				inTemplateInline--;
			}
			return BaseTypes.Void;
		});
	}

	// Spread a data-block input (already on the stack) into positional call args
	// for a multi-param fn stage, matching block members to params by label and
	// otherwise by position — the pipe-stage form of `resolveArgNodes`.
	function pipeArgFields(
		inputType: Type,
		paramSyms: GbcSymbol[],
	): { type: Type; offset: number }[] {
		const data =
			inputType.kind === 'type' && inputType.family === 'data'
				? inputType
				: undefined;
		if (!data)
			throw new Error('A multi-parameter pipe stage requires a data block');
		const layout = fieldLayout(data.members);
		const keys = layout.keys;
		return paramSyms.slice(0, keys.length).map((_, i) => {
			const pname = paramSyms[i]?.name;
			const named = pname ? keys.indexOf(pname) : -1;
			const idx = named >= 0 ? named : i;
			const ft = data.members[keys[idx] ?? '']?.type ?? BaseTypes.Int32;
			const off = layout.offs[idx] ?? 0;
			return { type: ft, offset: off };
		});
	}

	function detachStageBuffer(input: Type, ptr: number, offset: number, type: Type, param: GbcSymbol | undefined, fn: FuncBuilder) {
		if (!isInlineData(input) || param?.ownership !== 'own' || type.kind !== 'type' || type.family !== 'buffer') return false;
		emitLoadLocal(ptr, fn);
		emitConst(0, fn);
		emitFieldStore(type, offset, fn);
		return true;
	}

	function spreadDataToStack(
		inputType: Type,
		paramSyms: GbcSymbol[],
		fn: FuncBuilder,
		mode: 'call' | 'locals',
		stage?: Node,
		drops?: ComparisonDrops,
	): Type[] {
		const ptr = allocLocal(fn, I32);
		emitStoreLocal(ptr, fn);
		return pipeArgFields(inputType, paramSyms).map(({ type, offset }, i) => {
			if (isVoidType(type)) return type;
			emitFieldRead(ptr, type, offset, fn);
			const param = paramSyms[i];
			detachStageBuffer(inputType, ptr, offset, type, param, fn);
			if (stage && param) projectStageArgument(stage, type, param.type, fn, param.ownership === 'own', drops);
			return mode === 'call' ? coerceIntWidth(type, param?.type, fn) : type;
		});
	}

	function projectStageArgument(stage: Node, inputType: Type, target: Type | undefined, fn: FuncBuilder, own = false, drops?: ComparisonDrops) {
		if (target?.kind === 'type' && target.family === 'data' && inputType.kind === 'type' && inputType.family === 'data' &&
			!hasHandle(inputType) && !hasHandle(target) && reorderedArgument(inputType, target))
			projectRecordArgument(stage, inputType, target, fn, own ? 'copy' : false, drops);
	}

	function prepareStageArguments(stage: Node | undefined, params: GbcSymbol[], inputType: Type, fn: FuncBuilder, drops?: ComparisonDrops) {
		const param = params.length === 1 ? params[0] : undefined;
		if (stage && param) projectStageArgument(stage, inputType, param.type, fn, param.ownership === 'own', drops);
		if (param?.ownership === 'own') releaseLoopBuffer(fn, inputType);
		if (params.length > 1 && inputType.kind === 'type' && inputType.family === 'data')
			return spreadDataToStack(inputType, params, fn, 'call', stage, drops);
	}

	function driveCallResult(rest: Node[], result: Type, fn: FuncBuilder, target: SymbolMap['function'] | undefined, input: Type, ownedUnion?: DispatchAliases): Type {
		if (rest.length) {
			const owned = target?.returnOwnership === 'own' && movedPipeBuffer(input, target) >= 0;
			trackPipeSource(undefined, rest[0], result, fn, owned);
		}
		return driveStages(rest, result, fn, ownedUnion);
	}

	function driveDirectCallStage(
		stage: NodeMap['ident'],
		builderIdx: number,
		inputType: Type,
		rest: Node[],
		fn: FuncBuilder,
	): Type {
		const fnSym = functionTypeOf(stage.symbol);
		const retType = (fnSym ? abiReturnType(fnSym) : undefined) ?? BaseTypes.Unknown;
		const drops: ComparisonDrops = [];
		prepareStageArguments(stage, fnSym?.parameters ?? [], inputType, fn, scalarOrVoidReturn(retType) ? drops : undefined);
		emitFixedCall(fn, builderIdx);
		for (const drop of drops) drop();
		return driveCallResult(rest, retType, fn, fnSym, inputType);
	}

	function driveSequenceTemplate(
		template: NodeMap['fn'],
		_sym: GbcSymbol,
		inputType: Type,
		rest: Node[],
		fn: FuncBuilder,
	): Type {
		return driveTemplateStage(template, inputType, rest, fn);
	}

	function driveExternalStage(
		sym: SymbolMap['function'],
		inputType: Type,
		rest: Node[],
		fn: FuncBuilder,
	): Type {
		const params = sym.parameters ?? [];
		if (
			params.length > 1 &&
			inputType.kind === 'type' &&
			inputType.family === 'data'
		)
			spreadDataToStack(inputType, params, fn, 'call');
		const sig = fnSignature(sym);
		emitHostCall(fn, sym.name ?? '', sig.params, sig.results);
		return driveStages(rest, abiReturnType(sym) ?? BaseTypes.Void, fn);
	}

	function driveIntrinsicStage(
		position: NodeMap['ident'],
		intrinsic: SymbolMap['function'],
		inputType: Type,
		rest: Node[],
		fn: FuncBuilder,
	): Type {
		const params = intrinsic.parameters ?? [];
		if (params.length === 0) {
			if (hasRuntimeValue(inputType)) fn.body.push(OP_DROP);
			const result = compileBoundIntrinsic(intrinsic, undefined, fn);
			return driveStages(rest, result, fn);
		}
		return withStageArguments(position, params, inputType, fn, args => {
			const result = compileBoundIntrinsic(intrinsic, args, fn);
			return driveStages(rest, result, fn);
		});
	}

	function withStageArguments(
		position: NodeMap['ident'],
		params: GbcSymbol[],
		inputType: Type,
		fn: FuncBuilder,
		emit: (args: Node | undefined) => Type,
		names?: string[],
	): Type {
		const types = (names || params.length > 1) && inputType.kind === 'type' && inputType.family === 'data'
			? spreadDataToStack(inputType, params, fn, 'locals') : [inputType];
		const args = types.map((type, index): NodeMap['ident'] => ({
			...position,
			symbol: { kind: 'variable', name: params[index]?.name ?? '', flags: 0, type },
		}));
		for (let i = args.length - 1; i >= 0; i--) {
			const arg = args[i];
			const type = types[i];
			if (!arg || !type || isVoidType(type)) continue;
			const { localIdx, tagIdx } = bindStageLocal(undefined, type, fn);
			fn.paramMap.set(arg.symbol, localIdx);
			if (tagIdx !== undefined) (fn.tagMap ??= new Map()).set(arg.symbol, tagIdx);
		}
		try {
			const nodes = pipeArgumentNodes(args.map((arg, i) => pipeSlot(arg, types[i])), names);
			return emit(nodes.length > 1 ? { ...position, kind: ',', children: nodes } : nodes[0]);
		} finally {
			for (const arg of args) {
				fn.paramMap.delete(arg.symbol);
				fn.tagMap?.delete(arg.symbol);
			}
		}
	}

	function driveDefaultedStage(
		stage: NodeMap['ident'],
		inputType: Type,
		rest: Node[],
		fn: FuncBuilder,
	): Type | undefined {
		const target = functionTypeOf(stage.symbol);
		const params = target?.parameters;
		if (!target || !params || params.length <= 1) return;
		const data = inputType.kind === 'type' && inputType.family === 'data' ? inputType : undefined;
		const keys = data && Object.keys(data.members);
		const count = keys?.length ?? 1;
		if (count > params.length) return;
		if (count === params.length && !keys?.some(key => isVoidType(data?.members[key]?.type))) return;
		const names = keys && namedPipeFields(keys, params);
		const missing = names ? params.filter(p => !p.name || !names.includes(p.name)) : params.slice(count);
		if (!missing.every(p => p.definition?.kind === 'parameter' && p.definition.value)) return;
		const fields = data && names
			? Object.entries(data.members).map(([key, field]) => params.find(p => p.name === key) ?? field)
			: params;
		return withStageArguments(stage, fields, inputType, fn, args => {
			const call: NodeMap['call'] = { ...stage, kind: 'call', children: [stage, args] };
			if (hasNonScalarEmission(target))
				return consumingExpression(fn, () => compilePipeSource([call, ...rest], fn));
			if (target.returnOwnership === 'own' && movedPipeBuffer(inputType, target) >= 0)
				return driveCallResult(rest, compileExpr(call, fn), fn, target, inputType);
			return drivePipeValue(call, rest, callReturnUnion(call, fn), call, fn);
		}, names);
	}

	function tryInlineIdentStage(
		site: NodeMap['ident'],
		stage: NodeMap['fn'],
		inputType: Type,
		rest: Node[],
		fn: FuncBuilder,
	): Type | undefined {
		const sequence = hasNonScalarEmission(stage.symbol);
		const implicit = !stage.parameters?.length;
		if (!sequence) {
			if (!implicit || !hasRuntimeValue(inputType)) return;
			const typedInput = inputType.family === 'bool' ||
				isStringType(inputType) || isInlineData(inputType);
			if (!typedInput && gbcToWasm(inputType) === I32) return;
		}
		const key = sequence ? stage.symbol : site;
		if (inliningStages.has(key)) return;
		inliningStages.add(key);
		try {
			return sequence && implicit
				? driveNoParamSequenceStage(stage, inputType, rest, fn)
				: driveFnStage(stage, inputType, rest, fn);
		} finally {
			inliningStages.delete(key);
		}
	}

	function driveSpecializedStage(stage: Node, template: NodeMap['fn'], target: SymbolMap['function'], inputType: Type, rest: Node[], fn: FuncBuilder) {
		const argTypes = prepareStageArguments(inferredTemplates.has(template) ? stage : undefined, target.parameters ?? [], inputType, fn);
		const idx = getOrCreateSpec(template, argTypes ?? inferStageArgumentTypes(inputType, target));
		emitFixedCall(fn, idx);
		return driveCallResult(rest, specReturn.get(idx) ?? armReturnOrVoid(abiReturnType(target)), fn, target, inputType);
	}

	function stageUnionParameter(symbol: GbcSymbol) {
		const params = functionTypeOf(symbol)?.parameters;
		const target = params?.length === 1 ? params[0]?.type : undefined;
		return target && isUnionType(target) ? target : undefined;
	}

	function driveIdentStage(
		stage: NodeMap['ident'],
		inputType: Type,
		rest: Node[],
		fn: FuncBuilder,
	): Type {
		const sym = stage.symbol;
		if (sym.kind === 'function' && sym.flags & Flags.Intrinsic)
			return driveIntrinsicStage(stage, sym, inputType, rest, fn);
		const defaulted = driveDefaultedStage(stage, inputType, rest, fn);
		if (defaulted) return defaulted;
		const template = fnTemplates.get(sym);
		if (template && templateHasNonScalarEmission(template))
			return driveSequenceTemplate(template, sym, inputType, rest, fn);
		if (template && movedPipeBuffer(inputType, template.symbol) >= 0)
			return driveSpecializedStage(stage, template, template.symbol, inputType, rest, fn);
		const def = sym.definition;
		const fnValue =
			def?.kind === 'def' && def.value.kind === 'fn'
				? def.value
				: undefined;
		const inlined = fnValue && tryInlineIdentStage(stage, fnValue, inputType, rest, fn);
		if (inlined) return inlined;
		const builderIdx = fnDefBuilderIdx.get(sym);
		if (builderIdx !== undefined)
			return driveDirectCallStage(stage, builderIdx, inputType, rest, fn);
		if (fnValue) return driveFnStage(fnValue, inputType, rest, fn);
		if (template && stageUnionParameter(sym))
			return driveSpecializedStage(stage, template, template.symbol, inputType, rest, fn);
		const dispatched = driveOverloadDispatch(stage, inputType, rest, fn);
		if (dispatched) return dispatched;
		if (sym.kind === 'function' && sym.flags & Flags.External)
			return driveExternalStage(sym, inputType, rest, fn);
		throw new Error(`Unknown pipe-stage ident: "${sym.name ?? '?'}"`);
	}

	function driveNoParamSequenceStage(
		fnValue: NodeMap['fn'],
		inputType: Type,
		rest: Node[],
		fn: FuncBuilder,
	): Type {
		const dollarLocal = allocLocal(fn, gbcToWasm(inputType));
		fn.body.push(OP_LOCAL_SET);
		uleb128(dollarLocal, fn.body);
		const savedDollarLocal = fn.dollarLocal;
		const savedDollarTagLocal = fn.dollarTagLocal;
		const savedDollarType = fn.dollarType;
		fn.dollarLocal = dollarLocal;
		fn.dollarTagLocal = undefined;
		fn.dollarType = inputType;
		compileFnSource(fnValue, rest, fn);
		fn.dollarLocal = savedDollarLocal;
		fn.dollarTagLocal = savedDollarTagLocal;
		fn.dollarType = savedDollarType;
		return BaseTypes.Void;
	}

	/** An arm's Unknown return compiles to a resultless builder — at the
	 * call boundary it behaves as Void, and reading it that way keeps a
	 * recompile of an already-stamped AST identical to the first pass. */
	function armReturnOrVoid(rt: Type | undefined): Type {
		if (!rt || (rt.kind === 'type' && rt.family === 'unknown'))
			return BaseTypes.Void;
		return rt;
	}

	function driveOverloadDispatch(
		stage: NodeMap['ident'],
		inputType: Type,
		rest: Node[],
		fn: FuncBuilder,
	): Type | undefined {
		const sym = stage.symbol;
		const dt = sym.kind === 'function' ? sym : typeOf(sym);
		if (dt.kind !== 'function' || !dt.overloads) return undefined;
		if (inputType.kind === 'type' && inputType.family === 'void')
			return driveStages(rest, BaseTypes.Void, fn);
		const arm = preparation.resolvePipeOverload(dt.overloads, inputType, fnTemplates);
		if (!arm) return undefined;
		const defaulted = driveDefaultedStage({ ...stage, symbol: arm }, inputType, rest, fn);
		if (defaulted) return defaulted;
		if (arm.flags & Flags.Intrinsic)
			return driveIntrinsicStage(stage, arm, inputType, rest, fn);
		const template = fnTemplates.get(arm);
		if (template) return driveSpecializedStage(stage, template, arm, inputType, rest, fn);
		prepareStageArguments(stage, arm.parameters ?? [], inputType, fn);
		emitArmCall(arm, sym.name, fn);
		return driveCallResult(rest, armReturnOrVoid(abiReturnType(arm)), fn, arm, inputType);
	}

	function implicitDispatchType(stage: Node): ResolvedType | undefined {
		const type = preparation.stageInputType(stage, environment);
		return type?.family === 'union' ? undefined : type;
	}

	function isDispatchedInput(t: Type): boolean {
		if (t.kind !== 'type') return false;
		if (t.family === 'union') return true;
		if (namedData(t)) return true;
		return false;
	}

	function driveNamedOrUnionStage(
		stage: Node,
		rest: Node[],
		inputType: Type,
		fn: FuncBuilder,
	): Type {
		if (stage.kind === 'ident') {
			const target = stageUnionParameter(stage.symbol);
			if (target) {
				coerceFallbackValue(inputType, target, fn);
				return driveIdentStage(stage, target, rest, fn);
			}
		}

		if (!isUnionType(inputType)) {
			if (stage.kind === 'ident') return driveIdentStage(stage, inputType, rest, fn);
			throw new Error(`Unsupported pipe stage: ${stage.kind}`);
		}
		const stages = [stage, ...rest];
		const members =
			inputType.kind === 'type' && inputType.family === 'union'
				? inputType.members
				: [];
		const tagLocal = allocLocal(fn, I32);
		const payloadLocal = allocLocal(fn, unionPayloadWasm(inputType));
		fn.body.push(OP_LOCAL_SET);
		uleb128(tagLocal, fn.body);
		fn.body.push(OP_LOCAL_SET);
		uleb128(payloadLocal, fn.body);
		for (const m of members) {
			if (m.kind === 'type' && m.family === 'void') continue;
			fn.body.push(OP_LOCAL_GET);
			uleb128(tagLocal, fn.body);
			emitTagConst(memberTag(m), memberKey(m), fn);
			fn.body.push(0x46);
			fn.body.push(OP_IF);
			fn.body.push(0x40);
			fn.blockDepth++;
			fn.body.push(OP_LOCAL_GET);
			uleb128(payloadLocal, fn.body);
			if (hasRuntimeValue(m))
				bitcast(unionPayloadWasm(inputType), gbcToWasm(m), fn);
			driveStages(stages, m, fn);
			fn.body.push(OP_END);
			fn.blockDepth--;
		}
		return BaseTypes.Void;
	}

	function driveStages(
		stages: Node[],
		inputType: Type,
		fn: FuncBuilder,
		ownedUnion?: DispatchAliases,
	): Type {
		if (stages.length === 0) return driveStagesEmpty(inputType, fn);
		if (inputType.kind === 'type' && inputType.family === 'void')
			return BaseTypes.Void;
		const [stage, ...rest] = stages;
		if (!stage) return BaseTypes.Void;

		if (stage.kind === '.') {
			const member = resolveStaticMemberFn(stage);
			const field = stage.children[1];
			if (member && field.kind === 'ident')
				return driveNamedOrUnionStage(
					{ ...field, symbol: member },
					rest,
					inputType,
					fn,
				);
			const outType = emitHostStage(stage, fn);
			return driveStages(rest, outType, fn);
		}

		// Dispatch group: when input is a union and consecutive stages are
		// typed to discriminate union members.
		const dispatchOnInput = isDispatchedInput(inputType);
		const firstDispatchType = implicitDispatchType(stage);
		const useDispatch =
			(dispatchOnInput && firstDispatchType) ||
			(firstDispatchType?.family === 'literal');
		if (useDispatch) {
			let n = 0;
			while (n < stages.length) {
				const s = stages[n];
				if (!s || !implicitDispatchType(s)) break;
				n++;
			}
			const dispatchStages = stages.slice(0, n);
			const after = stages.slice(n);
			return driveDispatch(dispatchStages, after, inputType, fn, ownedUnion);
		}

		if (stage.kind === 'fn') return driveFnStage(stage, inputType, rest, fn);

		if (stage.kind === '|') {
			const arms: Node[] = [];
			const collect = (n: Node): void => {
				if (n.kind === '|') {
					collect(n.children[0]);
					collect(n.children[1]);
				} else arms.push(n);
			};
			collect(stage);
			return driveDispatch(arms, rest, inputType, fn, ownedUnion);
		}

		return driveNamedOrUnionStage(stage, rest, inputType, fn);
	}

	function dispatchValueType(
		dispatchStages: Node[],
		afterStages: Node[],
	): Type | undefined {
		let valueType: Type | undefined;
		for (const stage of dispatchStages) {
			const dispatchType = preparation.stageInputType(stage, environment);
			if (!dispatchType) continue;
			let result = inferStageReturn(stage, dispatchType);
			for (const after of afterStages)
				result = inferStageReturn(after, result);
			valueType = valueType ? unionOfTypes(valueType, result) : result;
		}
		return valueType;
	}

	function allocDispatchResult(result: Type, fn: FuncBuilder) {
		const value = allocLocal(
			fn,
			isUnionType(result) ? unionPayloadWasm(result) : gbcToWasm(result),
		);
		return {
			value,
			tag: isUnionType(result) ? allocLocal(fn, I32) : -1,
		};
	}

	function loadDispatchInput(
		arm: Type,
		input: Type,
		valueLocal: number,
		tagLocal: number,
		fn: FuncBuilder,
	): void {
		if (!hasRuntimeValue(arm)) return;
		emitLoadLocal(valueLocal, fn);
		if (isUnionType(arm) && input.kind === 'type' && input.family === 'union') {
			bitcast(unionPayloadWasm(input), unionPayloadWasm(arm), fn);
			emitLoadLocal(tagLocal, fn);
			for (const source of input.members) {
				const target = dispatchMember(source, arm);
				if (!target || memberKey(source) === memberKey(target)) continue;
				emitTagConst(memberTag(target), memberKey(target), fn);
				emitLoadLocal(tagLocal, fn);
				emitTagConst(memberTag(source), memberKey(source), fn);
				fn.body.push(OP_I32_NE, OP_SELECT);
			}
		} else if (isUnionType(input))
			bitcast(unionPayloadWasm(input), gbcToWasm(arm), fn);
	}

	function storeDispatchResult(
		emitted: Type,
		result: Type,
		valueLocal: number,
		tagLocal: number,
		fn: FuncBuilder,
	): void {
		coerceFallbackValue(emitted, result, fn);
		if (tagLocal >= 0) emitStoreLocal(tagLocal, fn);
		emitStoreLocal(valueLocal, fn);
	}

	function trackDispatchConsumption(
		fn: FuncBuilder,
		ownedUnion: boolean,
		result: Type | undefined,
	) {
		if (!ownedUnion) return;
		if (result) return () => scalarOrVoidReturn(result);
		const downstream = fn.fusion;
		let consumed = true;
		if (downstream) fn.fusion = {
			targetDepth: downstream.targetDepth,
			emit: type => {
				const result = downstream.emit(type);
				if (!result || !scalarOrVoidReturn(result)) consumed = false;
				return result;
			},
		};
		return () => {
			fn.fusion = downstream;
			return consumed;
		};
	}

	function driveDispatch(
		dispatchStages: Node[],
		afterStages: Node[],
		inputType: Type,
		fn: FuncBuilder,
		ownedUnion: DispatchAliases | undefined,
	): Type {
		const valueMode = !!fn.pipeValue;
		const isUnion = isUnionType(inputType);
		const valueLocal = allocLocal(
			fn,
			isUnion ? unionPayloadWasm(inputType) : gbcToWasm(inputType),
		);
		let tagLocal = -1;
		if (isUnion) {
			tagLocal = allocLocal(fn, I32);
			fn.body.push(OP_LOCAL_SET);
			uleb128(tagLocal, fn.body);
		}
		fn.body.push(OP_LOCAL_SET);
		uleb128(valueLocal, fn.body);
		const valueType = valueMode
			? dispatchValueType(dispatchStages, afterStages)
			: undefined;
		const resultType = valueType ?? fn.returnType;
		const valueReturn = valueMode
			? !!valueType && hasRuntimeValue(valueType)
			: afterStages.length === 0 && hasRuntimeValue(fn.returnType);
		const savedDispatchFusion = fn.fusion;
		const finishDispatch = trackDispatchConsumption(
			fn, !!ownedUnion, valueReturn ? resultType : undefined,
		);
		let resultLocal = -1;
		let resultTagLocal = -1;
		if (valueReturn) {
			const locals = allocDispatchResult(resultType, fn);
			resultLocal = locals.value;
			resultTagLocal = locals.tag;
			if (!valueMode) fn.fusion = {
				// The emitted value becomes the frame result — it escapes,
				// so report no drive type and nothing gets freed.
				emit: emitted => {
					if (isUnionType(resultType)) {
						coerceFallbackValue(emitted, resultType, fn);
						emitStoreLocal(resultTagLocal, fn);
					}
					fn.body.push(OP_LOCAL_SET);
					uleb128(resultLocal, fn.body);
					return undefined;
				},
				targetDepth: fn.blockDepth,
			};
		}
		for (const ds of dispatchStages) {
			if (ds.kind !== 'fn') continue;
			const dispatchType = emitDispatchMatch(
				ds,
				inputType,
				isUnion,
				valueLocal,
				tagLocal,
				fn,
			);
			if (!dispatchType) continue;
			const armMember = isUnion ? dispatchType : inputType;
			fn.body.push(OP_IF);
			fn.body.push(0x40);
			fn.blockDepth++;
			loadDispatchInput(armMember, inputType, valueLocal, tagLocal, fn);
			const emitted = driveFnStage(ds, armMember, afterStages, fn);
			if (valueMode && valueReturn)
				storeDispatchResult(
					emitted, resultType, resultLocal, resultTagLocal, fn,
				);
			fn.body.push(OP_END);
			fn.blockDepth--;
		}
		if (finishDispatch?.())
			emitUnionFree(inputType, valueLocal, tagLocal, fn, ownedUnion);
		if (valueReturn) {
			fn.fusion = savedDispatchFusion;
			fn.body.push(OP_LOCAL_GET);
			uleb128(resultLocal, fn.body);
			if (resultTagLocal >= 0) {
				fn.body.push(OP_LOCAL_GET);
				uleb128(resultTagLocal, fn.body);
			}
			return resultType;
		}
		return valueType ?? BaseTypes.Void;
	}

	// Emit `tag == ids[0] || tag == ids[1] || ...` as an i32 boolean.
	function emitTagAnyMatch(ids: number[], tagLocal: number, fn: FuncBuilder): void {
		fn.body.push(OP_LOCAL_GET);
		uleb128(tagLocal, fn.body);
		fn.body.push(OP_I32_CONST);
		sleb128(ids[0] ?? 0, fn.body);
		fn.body.push(0x46); // i32.eq
		for (let k = 1; k < ids.length; k++) {
			fn.body.push(OP_LOCAL_GET);
			uleb128(tagLocal, fn.body);
			fn.body.push(OP_I32_CONST);
			sleb128(ids[k] ?? 0, fn.body);
			fn.body.push(0x46);
			fn.body.push(0x72); // i32.or
		}
	}

	// Push an i32 boolean: does the dispatched value match this arm's type?
	function emitDispatchMatch(
		stage: NodeMap['fn'],
		inputType: Type,
		isUnion: boolean,
		valueLocal: number,
		tagLocal: number,
		fn: FuncBuilder,
	): ResolvedType | undefined {
		const dispatchType = preparation.stageInputType(stage, environment);
		if (!dispatchType) return;
		if (dispatchType.family === 'literal' || (dispatchType.family === 'union' && !isUnionType(dispatchType))) {
			const literals = dispatchType.family === 'union' ? dispatchType.members : [dispatchType];
			literals.forEach((literal, index) => {
				if (literal.kind !== 'type' || literal.family !== 'literal') return;
				emitLoadLocal(valueLocal, fn);
				if (isUnion) bitcast(unionPayloadWasm(inputType), I32, fn);
				fn.body.push(OP_I32_CONST);
				const value = literal.value;
				if (typeof value === 'boolean') sleb128(value ? 1 : 0, fn.body);
				else if (typeof value === 'number') sleb128(value | 0, fn.body);
				else if (typeof value === 'string') dataImm(value, fn);
				else sleb128(0, fn.body);
				fn.body.push(OP_I32_EQ);
				if (isUnion) {
					emitTagAnyMatch([memberTag(literal), memberTag(dispatchArgType(literal))], tagLocal, fn);
					fn.body.push(OP_I32_AND);
				}
				if (index) fn.body.push(OP_I32_OR);
			});
			return dispatchType;
		}
		if (!isUnion) {
			const matches =
				composes(inputType, dispatchType) ||
				(inputType.kind === 'type' &&
					inputType.family === dispatchType.family &&
					memberName(inputType) === memberName(dispatchType));
			if (!matches) return;
			fn.body.push(OP_I32_CONST, 1);
			return dispatchType;
		}
		const ids = matchingTags(inputType, dispatchType);
		if (namedData(dispatchType) && ids.length === 0) {
			fn.body.push(OP_I32_CONST);
			sleb128(0, fn.body);
			return dispatchType;
		}
		emitTagAnyMatch(ids, tagLocal, fn);
		return dispatchType;
	}

	function emitHostStage(stage: Node, fn: FuncBuilder): Type {
		if (stage.kind !== '.')
			throw new Error(`Unsupported pipe stage: ${stage.kind}`);
		const recv = stage.children[0];
		const field = stage.children[1];
		if (recv.kind !== '@')
			throw new Error('Pipe stage must be a module access (@module.X)');
		if (field.kind !== 'ident')
			throw new Error('Pipe stage must name a member');
		const fname = field.symbol.name;
		if (!fname) throw new Error('Stage member is unnamed');

		if (field.symbol.kind !== 'function')
			throw new Error(`Pipe stage member "${fname}" is not a function`);
		const sig = fnSignature(field.symbol);
		emitHostCall(fn, fname, sig.params, sig.results);
		return abiReturnType(field.symbol) ?? BaseTypes.Void;
	}

	function allocLocal(fn: FuncBuilder, type: number): number {
		const idx = fn.paramCount + fn.locals.length;
		fn.locals.push(type);
		return idx;
	}

	function maybeUpcastAdjust(s: Type, t: Type | undefined, fn: FuncBuilder) {
		if (!t || s.kind !== 'type' || t.kind !== 'type') return;
		if (s.family !== 'data' || t.family !== 'data' || s === t) return;
		if (!composes(s, t)) return;
		const f0 = Object.keys(t.members)[0];
		if (!f0) return;
		const sl = fieldLayout(s.members);
		const tl = fieldLayout(t.members);
		const si = sl.keys.indexOf(f0);
		const ti = tl.keys.indexOf(f0);
		if (si < 0 || ti < 0) return;
		const adjust = (sl.offs[si] ?? 0) - (tl.offs[ti] ?? 0);
		if (adjust !== 0) {
			fn.body.push(OP_I32_CONST);
			sleb128(adjust, fn.body);
			fn.body.push(OP_I32_ADD);
		}
	}

	/** The callee's output cannot alias an argument — a scalar/void return
	 * carries no pointer, and an owned return is fresh on every path. Fresh
	 * argument temporaries passed to such a callee die with the call, so
	 * the caller can own and free them. */
	function scalarOrVoidReturn(ret: Type | undefined): boolean {
		return (
			!ret ||
			(ret.kind === 'type' &&
				(ret.family === 'int' ||
					ret.family === 'uint' ||
					ret.family === 'float' ||
					ret.family === 'bool' ||
					ret.family === 'char' ||
					ret.family === 'void'))
		);
	}

	function noValueReturn(ret: Type | undefined): boolean {
		return (
			scalarOrVoidReturn(ret) ||
			(ret?.kind === 'type' && ret.family === 'unknown')
		);
	}

	function calleeCannotRetain(calleeSym: SymbolMap['function']): boolean {
		if (noValueReturn(abiReturnType(calleeSym))) return true;
		const node = fnTemplates.get(calleeSym) ?? fnNodeBySym.get(calleeSym);
		return node ? ownership.fnReturnsOwned(node, expressionContext()) : false;
	}

	type RecordType = Extract<ResolvedType, { family: 'data' }>;

	function recordMember(union: Type | undefined, actual: Type): RecordType | undefined {
		if (actual.kind !== 'type' || actual.family !== 'data' || actual.name !== '__data') return;
		if (union?.kind !== 'type' || union.family !== 'union') return;
		if (resolveUnionMember(union, actual) !== actual) return;
		return union.members.find((m): m is RecordType =>
			namedData(m) && preparation.semantic.canAssign(m, actual));
	}

	function projectUnion(node: Node, actual: Type, target: Type, fn: FuncBuilder, move: boolean, drops?: ComparisonDrops): Type {
		if (actual.kind !== 'type' || actual.family !== 'union') return actual;
		const source = actual.members.find((m): m is RecordType => m.kind === 'type' && m.family === 'data' && m.name === '__data');
		const record = source && recordMember(target, source);
		coerceFallbackValue(actual, target, fn);
		if (!source || !record) return target;
		const { value, tag } = allocDispatchResult(target, fn);
		emitStoreLocal(tag, fn);
		emitStoreLocal(value, fn);
		emitLoadLocal(tag, fn);
		emitTagConst(memberTag(source), memberKey(source), fn);
		fn.body.push(OP_I32_EQ);
		const branches = comparisonBranches(fn, drops);
		fn.body.push(OP_IF, 0x40);
		loadPayload(value, target, fn);
		projectRecordArgument(node, source, record, fn, move, branches?.yes);
		coerceToUnion(record, target, fn);
		emitStoreLocal(tag, fn);
		emitStoreLocal(value, fn);
		fn.body.push(OP_END);
		emitLoadLocal(value, fn);
		emitLoadLocal(tag, fn);
		return target;
	}

	function projectOwnedValue(node: Node, actual: Type, target: Type, fn: FuncBuilder, stored = false): Type {
		if (actual === target || !stored && !hasHandle(target)) return actual;
		if (isUnionType(actual) && isUnionType(target)) return projectUnion(node, actual, target, fn, true);
		if (actual.kind !== 'type' || actual.family !== 'data' || isNativeHandle(actual) || isNativeHandle(target)) return actual;
		const record = target.kind === 'type' && target.family === 'data' ? target : recordMember(target, actual);
		if (!record) return actual;
		projectRecordArgument(node, actual, record, fn, true, undefined);
		return record;
	}

	function projectedMember(union: Type, have: Type) {
		return recordMember(union, have) ?? resolveUnionMember(union, have);
	}

	function reusableField(have: Type, want: Type) {
		if (isUnionType(have) !== isUnionType(want) || fieldBytes(have) !== fieldBytes(want))
			return false;
		if (have.kind === 'type' && have.family === 'union')
			return have.members.every(m => memberKey(m) === memberKey(projectedMember(want, m)));
		return gbcToWasm(have) === gbcToWasm(want);
	}

	function collectOmitted(fields: OmittedField[], key: string, type: Type | undefined, from: number) {
		if (type?.kind !== 'type' || type.family !== 'data' || isNativeHandle(type) || key === '__trace') {
			fields.push({ key, type, from });
			return;
		}
		const layout = fieldLayout(type.members);
		layout.keys.forEach((name, i) =>
			collectOmitted(fields, name, type.members[name]?.type, from + (layout.offs[i] ?? 0)));
	}

	function projectRecordArgument(
		node: Node,
		actual: RecordType,
		member: RecordType,
		fn: FuncBuilder,
		move: boolean | 'copy',
		drops: ComparisonDrops | undefined,
		embedded?: { from: number; omitted: OmittedField[] },
		viewOwner?: GbcSymbol,
		conditionalArm = false,
	) {
		const fields: { from: number; to: number; have: Type; want: Type }[] = [];
		const traces: { type: RecordType; to: number }[] = [];
		const omitted: OmittedField[] = [];
		function collect(have: RecordType, want: RecordType, src: number, dst: number) {
			const source = fieldLayout(have.members);
			const target = fieldLayout(want.members);
			const offsets = new Map<string, number>();
			source.keys.forEach((key, i) => {
				const from = src + (source.offs[i] ?? 0);
				offsets.set(key, from);
				if (move && !Object.hasOwn(want.members, key))
					collectOmitted(omitted, key, have.members[key]?.type, from);
			});
			target.keys.forEach((key, i) => {
				const to = dst + (target.offs[i] ?? 0);
				const from = offsets.get(key);
				if (from === undefined && key === '__trace') {
					traces.push({ type: want, to });
					return;
				}
				const a = have.members[key]?.type ?? BaseTypes.Int32;
				const b = want.members[key]?.type ?? BaseTypes.Int32;
				if (from === undefined) throw new Error(`Missing record field: ${key}`);
				if (isVoidType(a) && isVoidType(b)) return;
				if (a.kind === 'type' && a.family === 'data' && b.kind === 'type' && b.family === 'data')
					collect(a, b, from, to);
				else fields.push({ from, to, have: a, want: b });
			});
			return target.total;
		}
		const total = collect(actual, member, 0, 0);
		const first = fields[0];
		const shift = first ? first.from - first.to : 0;
		if (!traces.length && !omitted.length && (!move || (!shift && !embedded)) &&
			fields.every(({ from, to, have, want }) => from === shift + to && reusableField(have, want))) {
			if (shift) {
				emitConst(shift, fn);
				fn.body.push(OP_I32_ADD);
			}
			return;
		}
		const input = allocLocal(fn, I32);
		const view = allocLocal(fn, I32);
		emitStoreLocal(input, fn);
		emitConst(total, fn);
		emitFixedCall(fn, allocBuilderIdx);
		emitStoreLocal(view, fn);
		for (const { type, to } of traces)
			stampNominalTrace(node, type, to, view, fn);
		function storePayload(have: Type, want: Type, to: number, from: number | undefined, cleanup?: ComparisonDrops) {
			const selected = isUnionType(want) ? projectedMember(want, have) : want;
			if (have.kind === 'type' && have.family === 'data' &&
				selected.kind === 'type' && selected.family === 'data')
				projectRecordArgument(node, have, selected, fn, move, cleanup, from === undefined ? undefined : { from, omitted }, viewOwner, conditionalArm);
			if (isUnionType(want)) {
				coerceToUnion(selected, want, fn);
				storeUnionField(want, to, view, fn);
			} else if (isInlineData(want)) {
				const source = allocLocal(fn, I32);
				emitStoreLocal(source, fn);
				emitFieldRead(view, want, to, fn);
				emitLoadLocal(source, fn);
				emitConst(fieldBytes(want), fn);
				fn.body.push(0xfc, 0x0a, 0x00, 0x00);
				if (move) {
					emitLoadLocal(source, fn);
					emitFixedCall(fn, freeBuilderIdx);
				}
			} else {
				if (isFloatType(want) && gbcToWasm(have) !== gbcToWasm(want))
					coerceToFloat(have, fn, want);
				else coerceIntWidth(have, want, fn);
				emitFieldStore(want, to, fn);
			}
		}
		function emitField(from: number, to: number, have: Type, want: Type) {
			const scalar = !isUnionType(want) && !isInlineData(want);
			if (!isUnionType(have) || have.kind !== 'type' || have.family !== 'union') {
				if (scalar) emitLoadLocal(view, fn);
				emitFieldRead(input, have, from, fn);
				return storePayload(have, want, to, from, drops);
			}
			emitFieldRead(input, have, from, fn);
			const tag = allocLocal(fn, I32);
			const payload = allocLocal(fn, unionPayloadWasm(have));
			emitStoreLocal(tag, fn);
			emitStoreLocal(payload, fn);
			if (isUnionType(want)) {
				emitLoadLocal(payload, fn);
				bitcast(unionPayloadWasm(have), unionPayloadWasm(want), fn);
				emitLoadLocal(tag, fn);
				storeUnionField(want, to, view, fn);
			}
			for (const m of have.members) {
				if (isUnionType(want) && memberKey(m) === memberKey(projectedMember(want, m))) continue;
				emitLoadLocal(tag, fn);
				emitTagConst(memberTag(m), memberKey(m), fn);
				fn.body.push(OP_I32_EQ);
				const branch = comparisonBranches(fn, drops);
				fn.body.push(OP_IF, 0x40);
				if (scalar) emitLoadLocal(view, fn);
				emitLoadLocal(payload, fn);
				bitcast(unionPayloadWasm(have), gbcToWasm(m), fn);
				storePayload(m, want, to, undefined, branch?.yes);
				fn.body.push(OP_END);
			}
		}
		for (const { from, to, have, want } of fields) emitField(from, to, have, want);
		function releaseInput() {
			if (embedded) {
				for (const field of omitted) embedded.omitted.push({ ...field, from: embedded.from + field.from });
			} else if (move === true) releaseRecordWrapper(node, actual, input, fn, omitted);
		}
		if (move) releaseInput();
		else if (drops) {
			drops.push(() => {
				for (const { type, to } of traces)
					freeMemberAt(() => emitLoadLocal(view, fn), '__trace', type, to, fn);
				emitLoadLocal(view, fn);
				emitFixedCall(fn, freeBuilderIdx);
			});
		} else if (!viewOwner || !globalIdx.has(viewOwner)) {
			const owner = {
				sym: fn.bindingSym ?? { kind: 'variable' as const, name: '', flags: 0 },
				temp: !fn.bindingSym,
				borrowedOrigins: viewOwner ? [viewOwner] : preparation.borrowOrigins(node, expressionContext(fn)),
				conditionalProjection: conditionalArm && !!viewOwner,
				conditionalMove: true,
			};
			(fn.owned ??= []).push({ ...owner, localIdx: view });
			if (debugBuild) for (const { to } of traces) {
				const localIdx = allocLocal(fn, I32);
				emitLoadLocal(view, fn);
				emitElemLoad(4, to, fn);
				emitStoreLocal(localIdx, fn);
				fn.owned.push({ ...owner, localIdx });
			}
		}
		emitLoadLocal(view, fn);
	}

	function compileCallArgs(
		args: Node | undefined,
		calleeSym: SymbolMap['function'],
		fn: FuncBuilder,
		emitCall?: () => void,
		bindings?: Map<GbcSymbol, SymbolMap['function']>,
		noArgFrees?: boolean,
		projections?: ReadonlyMap<number, RecordType>,
	) {
		const params = calleeSym.parameters ?? [];
		const drops: ComparisonDrops = [];
		const ownedIn = ownership.ownedParameters(calleeSym, environment);
		const takesOwnership = (i: number) => params[i]?.ownership === 'own' || ownedIn?.[i];
		const ret = abiReturnType(calleeSym);
		const ownArgs = !noArgFrees && calleeCannotRetain(calleeSym);
		const scalarOrVoid = scalarOrVoidReturn(ret);
		const ownedResult = ownArgs && ret && (
			isInlineData(ret) ||
			isStringType(ret) ||
			(ret.kind === 'type' && ret.family === 'buffer')
		);
		const ownedUnion = ownArgs && ret && isUnionType(ret);
		const argumentDrops = (i: number) => {
			if (!emitCall || calleeSym.flags & Flags.External) return;
			const type = params[i]?.type;
			if (takesOwnership(i) || !(scalarOrVoid || ownedResult || ownedUnion)) return;
			if (type && isUnionType(type))
				return typeOwnsHeap(type) ? drops : undefined;
			return supportsArgumentDrops(type) ? drops : undefined;
		};
		withBoundArguments(params, bindCallArguments(params, argListFromCall(args)), fn, resolved => {
			resolved.forEach((a, i) => {
				const p = params[i];
				if (!p || bindings?.has(p)) return;
				const record = projections?.get(i);
				if (!record) stampErrorData(a, p.type);
				const cleanup = argumentDrops(i);
				const at = compileArgument(a, fn, cleanup, p, record);
				if (!cleanup)
					trackCallArgOwned(a, at, takesOwnership(i), ownArgs, noArgFrees, fn);
				if (record && at.kind === 'type' && at.family === 'data') {
					if (at !== record) projectRecordArgument(a, at, record, fn, !!takesOwnership(i), ownArgs ? drops : undefined);
				} else if (!takesOwnership(i)) projectBorrowedValue(a, at, p.type, fn, cleanup, 'argument');
				else if (p.type && reorderedArgument(at, p.type) && !hasHandle(at) && !hasHandle(p.type))
					projectOwnedValue(a, at, p.type, fn, true);
				if (calleeSym.flags & Flags.External && p.type && isUnionType(p.type) && isNativeHandle(at))
					coerceToUnion(at, p.type, fn);
				else coerceIntWidth(at, p.type, fn);
				maybeUpcastAdjust(at, p.type, fn);
			});
		}, argumentDrops, projections);
		emitCall?.();
		for (const drop of drops) drop();
	}

	function trackCallArgOwned(
		a: Node,
		at: Type,
		ownedInSlot: boolean | undefined,
		ownArgs: boolean,
		noArgFrees: boolean | undefined,
		fn: FuncBuilder,
	): void {
		if (ownedInSlot) {
			// Ownership moves into the callee — a bare re-pass releases
			// this frame's entry; fresh values need no caller temp.
			releaseOwned(fn, a);
			return;
		}
		const heap = isHeapType(at) && ownableExpr(a, fn);
		if (ownArgs && heap) {
			const tmp = allocLocal(fn, I32);
			fn.body.push(OP_LOCAL_TEE);
			uleb128(tmp, fn.body);
			(fn.owned ??= []).push({
				sym: { kind: 'variable', name: '', flags: 0 },
				localIdx: tmp,
				type: at,
				temp: true,
			});
			return;
		}
		if (!noArgFrees && !ownArgs && heap) {
			const tmp = allocLocal(fn, I32);
			fn.body.push(OP_LOCAL_TEE);
			uleb128(tmp, fn.body);
			(fn.owned ??= []).push({
				sym: fn.bindingSym ?? { kind: 'variable', name: '', flags: 0 },
				temp: !fn.bindingSym,
				borrowedOrigins: preparation.borrowOrigins(a, expressionContext(fn)),
				localIdx: tmp,
				type: at,
			});
		}
	}

	/**
	 * Allocate a fresh `FuncBuilder` for `fnNode` and append it to
	 * `funcBuilders`. Used by both `declareFn` (eager, per source-level fn)
	 * and `getOrCreateSpec` (per-call-site specialization).
	 */
	function buildParamTypes(paramSyms: NodeMap['parameter'][]): {
		paramTypes: number[];
		paramMap: Map<GbcSymbol, number>;
		tagMap: Map<GbcSymbol, number>;
	} {
		const paramTypes: number[] = [];
		const paramMap = new Map<GbcSymbol, number>();
		const tagMap = new Map<GbcSymbol, number>();
		let local = 0;
		for (let i = 0; i < paramSyms.length; i++) {
			const p = paramSyms[i];
			if (!p) continue;
			const sym = p.symbol;
			let parameterType = typeOf(sym);
			if (boundFunction(sym)) continue;
			if (isUnknownType(parameterType))
				environment.types.set(sym, parameterType = BaseTypes.Int32);
			const wts = wasmTypesOf(parameterType);
			paramMap.set(sym, local);
			if (isUnionType(parameterType) && wts.length === 2)
				tagMap.set(sym, local + 1);
			for (const wt of wts) {
				paramTypes.push(wt);
				local++;
			}
		}
		return { paramTypes, paramMap, tagMap };
	}

	function resolveFnReturnType(
		fnNode: NodeMap['fn'],
		typeArgs?: Map<string, Type>,
	): Type {
		const bindings = typeArgs ?? environment.typeArguments;
		const emission = preparation.emissionType(fnNode.symbol, bindings);
		if (emission && classifyEmission(emission).cardinality === 'many')
			return BaseTypes.Void;
		const emitted = emission?.elements[0];
		const declared = emission ? BaseTypes.Unknown : preparation.functionResult(fnNode.symbol, bindings).type;
		const result = emission?.elements.length === 1 && emitted?.kind === 'type'
				? emitted
				: emission
					? BaseTypes.Void
					: declared.kind === 'type'
						? declared
						: BaseTypes.Unknown;
		return preparation.concreteType(result, bindings);
	}

	function allocFuncBuilder(
		fnNode: NodeMap['fn'],
		typeArgs?: Map<string, Type>,
	): {
		builder: FuncBuilder;
		builderIdx: number;
		returnType: Type;
	} {
		const paramSyms = fnNode.parameters ?? [];
		const { paramTypes, paramMap, tagMap } = buildParamTypes(paramSyms);
		const returnType = resolveFnReturnType(fnNode, typeArgs);
		const resultTypes: number[] = hasRuntimeValue(returnType)
			? wasmTypesOf(returnType)
			: [];
		const builder: FuncBuilder = {
			params: paramTypes,
			results: resultTypes,
			body: [],
			locals: [],
			paramCount: paramTypes.length,
			paramMap,
			tagMap: tagMap.size ? tagMap : undefined,
			returnType,
			callFixups: [],
			blockDepth: 0,
			name: fnNode.symbol.name,
		};
		const implicit = paramSyms.length === 1 ? paramSyms[0] : undefined;
		if (implicit && !implicit.label) {
			builder.dollarLocal = paramMap.get(implicit.symbol);
			builder.dollarTagLocal = tagMap.get(implicit.symbol);
			builder.dollarType = typeOf(implicit.symbol);
		}
		const builderIdx = funcBuilders.length;
		funcBuilders.push(builder);
		return { builder, builderIdx, returnType };
	}

	function declareFn(defSym: GbcSymbol, fnNode: NodeMap['fn']) {
		if (defSym.name) lexicalNames.set(fnNode, defSym.name);
		const paramSyms = fnNode.parameters ?? [];
		const fnSym = fnNode.symbol;
		const needsSpec =
			(fnNode.typeParameters?.length ?? 0) > 0 ||
			paramSyms.some(p => {
				const t = typeOf(p.symbol);
				return (
					t.kind === 'function' ||
					t.family === 'union'
				);
			});
		if (needsSpec || paramSyms.some(p => isUnknownType(typeOf(p.symbol)))) {
			fnTemplates.set(defSym, fnNode);
			fnTemplates.set(fnSym, fnNode);
			if (needsSpec) return null;
			inferredTemplates.add(fnNode);
			if (!hostExports?.some(def => def.value === fnNode)) return null;
		}
		const { builder, builderIdx, returnType } = allocFuncBuilder(fnNode);
		builder.name = defSym.name;
		builder.originLine = fnNode.line + 1;
		if (recordObjects) builder.relocs = [];
		const obj = splice?.objects.get(defSym);
		if (obj) spliceByBuilder.set(builder, obj);
		abiReturns.set(fnSym, returnType);
		fnDefBuilderIdx.set(defSym, builderIdx);
		fnDefBuilderIdx.set(fnSym, builderIdx);
		builderSym.set(builderIdx, defSym);
		fnNodeBySym.set(defSym, fnNode);
		fnNodeBySym.set(fnSym, fnNode);
		return { builder, fnNode };
	}

	/**
	 * Compose a deterministic cache key for the (template, argTypes) pair.
	 * Uses the fn symbol's identity (via a side-table id) and the names of
	 * the concrete argument types.
	 */

	function getOrCreateSpec(
		template: NodeMap['fn'],
		argTypes: Type[],
		bindings: Map<GbcSymbol, SymbolMap['function']> = new Map(),
		constructorBindings?: Map<string, Type>,
	): number {
		const key = specKey(template, argTypes, bindings, constructorBindings);
		const cached = specCache.get(key);
		if (cached !== undefined) return cached;
		const params = template.parameters ?? [];
		const scope = preparation.createEnvironment(environment, new Map(constructorBindings));
		bindTypeArguments(template, params, argTypes, scope.typeArguments, bindings);
		for (const [symbol, bound] of bindings) scope.bindings.set(symbol, bound);
		params.forEach((p, i) => {
			const type = argTypes[i];
			const declared = p.symbol.type;
			if (inferredTemplates.has(template) && declared && !isUnknownType(declared)) return;
			if (type?.kind === 'type' && declared?.kind !== 'function')
				scope.types.set(p.symbol, type);
		});
		return inEnvironment(scope, () => {
			const { builder, builderIdx, returnType } = allocFuncBuilder(template, scope.typeArguments);
			specReturn.set(builderIdx, returnType);
			specCache.set(key, builderIdx);
			const statements = template.statements ?? [];
			const only = statements.length === 1 ? statements[0] : undefined;
			const valueCallBody = only?.kind === 'call' && returnType.kind === 'type' &&
				returnType.family !== 'void' && returnType.family !== 'unknown';
			const sequence = templateHasNonScalarEmission(template) && !valueCallBody;
			if (sequence) inTemplateInline++;
			try {
				compileFnBody(builder, template);
			} catch (error) {
				specCache.delete(key);
				specReturn.delete(builderIdx);
				throw error;
			} finally {
				if (sequence) inTemplateInline--;
			}
			return builderIdx;
		});
	}

	function collectArgTypes(args: Node | undefined, fn: FuncBuilder, target: SymbolMap['function']): Type[] {
		return preparation.semantic.callArgumentTypes(target, args, node => comparisonValueType(node, fn));
	}

	function stableTailLoan(node: Node, expected: Type | undefined, fn: FuncBuilder): boolean {
		if (node.kind === 'string') return true;
		const actual = inferType(node, fn);
		if (reorderedArgument(actual, expected)) return false;
		if (expected && hasHandle(actual) && !preparation.semantic.sameElementStorage(expected, actual)) return false;
		if (node.kind === '?')
			return node.children.slice(1).every(arm => !!arm && stableTailLoan(arm, actual, fn));
		if (node.kind === '.') return stableTailLoan(node.children[0], undefined, fn);
		if (node.kind !== 'ident' && hasHandle(actual)) return false;
		const origins = preparation.borrowOrigins(node, expressionContext(fn));
		return !fn.owned?.some(owner => node.kind === 'ident' && owner.sym === node.symbol ||
			origins.includes(owner.sym) || owner.borrowedOrigins?.some(root => origins.includes(root)));
	}

	// A direct call whose result types match this fn's is emitted as a tail
	// transfer, so tail recursion doesn't grow the stack.
	function tailCallOwnedOk(
		fn: FuncBuilder,
		target: SymbolMap['function'],
		args: readonly Node[],
		inferred?: Type[],
	): boolean {
		const params = target.parameters ?? [];
		const typeAt = (p: GbcSymbol, i: number) =>
			p.type && !isUnknownType(p.type) ? p.type : inferred?.[i] ?? p.type;
		if (params.every((p, i) => scalarOrVoidReturn(typeAt(p, i)))) return true;
		if (fn.owned?.some(o => !o.temp && !o.paramOwned)) return false;
		const bound = bindCallArguments(params, args);
		return params.every((p, i) => {
			const type = typeAt(p, i);
			if (p.ownership === 'own' || !isHeapType(type) && !typeOwnsHeap(type)) return true;
			const arg = bound.arguments[i];
			if (!arg) return false;
			if (arg.kind === 'ident' && arg.symbol === p) return true;
			return stableTailLoan(arg, type, fn);
		});
	}

	function directFnTarget(
		sym: GbcSymbol,
		fn?: FuncBuilder,
		args?: Node,
	): { builderIdx: number; fnSym: SymbolMap['function']; inferred?: Type[] } | undefined {
		if (boundFunction(sym)) return undefined;
		const template = fnTemplates.get(sym);
		if (template) {
			if (!fn || !inferredTemplates.has(template) || hasNonScalarEmission(template.symbol)) return;
			const types = collectArgTypes(args, fn, template.symbol);
			return { builderIdx: getOrCreateSpec(template, types), fnSym: template.symbol, inferred: types };
		}
		if (
			sym.kind === 'function' &&
			!!(sym.flags & (Flags.Intrinsic | Flags.External))
		)
			return undefined;
		const builderIdx = fnDefBuilderIdx.get(sym);
		if (builderIdx === undefined) return undefined;
		const fnSym = functionTypeOf(sym);
		if (!fnSym) return undefined;
		if (hasNonScalarEmission(fnSym)) return undefined;
		return { builderIdx, fnSym };
	}

	function sameWasmShape(a: Type, b: Type): boolean {
		if (isUnknownType(a) || isUnknownType(b)) return false;
		const wa = wasmTypesOf(a);
		const wb = wasmTypesOf(b);
		return wa.length === wb.length && wa.every((x, i) => x === wb[i]);
	}

	function canForwardResult(callee: SymbolMap['function'], fn: FuncBuilder): boolean {
		const result = abiReturnType(callee) ?? BaseTypes.Void;
		return sameWasmShape(result, fn.returnType) && !reorderedArgument(result, fn.returnType);
	}

	function tryTailCall(node: NodeMap['call'], fn: FuncBuilder): boolean {
		const callee = node.children[0];
		if (callee.kind !== 'ident') return false;
		const template = fnTemplates.get(callee.symbol);
		if (template && !inferredTemplates.has(template)) {
			const sym = template.symbol;
			const params = sym.parameters ?? [];
			if (
				!params.some(p => p.type && isUnionType(p.type)) ||
				!tailCallOwnedOk(fn, sym, argListFromCall(node.children[1])) ||
				hasNonScalarEmission(sym)
			) return false;
			const types = collectArgTypes(node.children[1], fn, sym);
			const idx = specCache.get(specKey(template, types, new Map()));
			if (idx === undefined || funcBuilders[idx] !== fn) return false;
			return trySelfLoopArgs(argListFromCall(node.children[1]), params, sym, fn, true);
		}
		const target = directFnTarget(callee.symbol, fn, node.children[1]);
		if (!target) return false;
		const { builderIdx, fnSym } = target;
		if (!tailCallOwnedOk(fn, fnSym, argListFromCall(node.children[1]), target.inferred)) return false;
		if (!canForwardResult(fnSym, fn))
			return false;
		if (
			funcBuilders[builderIdx] === fn &&
			trySelfLoopArgs(argListFromCall(node.children[1]), fnSym.parameters ?? [], fnSym, fn)
		)
			return true;
		// A fresh heap arg would be orphaned by `return_call` (no frame left
		// to free it). Only self-recursion is worth that trade — a non-self
		// tail call saves one frame, so demote it to a plain call + frees.
		if (
			funcBuilders[builderIdx] !== fn &&
			argListFromCall(node.children[1]).some(x => {
				const xt = inferType(x, fn);
				return (
					isHeapType(xt) &&
					ownableExpr(x, fn)
				);
			})
		)
			return false;
		// Anonymous arg temps can't be read by the tail call — free them on
		// this path (it exits via return_call, skipping body-end frees).
		// After arg compilation, so temps born in nested calls inside the
		// args are included; the pending args sit beneath on the stack.
		compileCallArgs(node.children[1], fnSym, fn, undefined, undefined, true);
		if (fn.owned?.length) emitOwnedFrees(fn);
		emitFixedCall(fn, builderIdx, true);
		return true;
	}

	function canForwardUnchanged(t: Type): boolean {
		return isUnionType(t) || isStringType(t) || isInlineData(t) || (t.kind === 'type' && t.family === 'buffer');
	}

	function sameUnion(a: Type, b: Type | undefined): boolean {
		return a.kind === 'type' && a.family === 'union' &&
			b?.kind === 'type' && b.family === 'union' &&
			a.members.length === b.members.length &&
			a.members.every((member, i) => {
				const other = b.members[i];
				return other && preparation.semantic.sameType(member, other);
			});
	}

	function loopParameter(target: Type, unionTemplate: boolean, actual: Type) {
		return !isUnknownType(target) && (!unionTemplate || isUnionType(target) || sameWasmShape(target, actual));
	}

	function rebindsWindow(fn: FuncBuilder, params: GbcSymbol[], args: readonly (Node | undefined)[]) {
		if (!fn.windowInputs) return false;
		return params.some((symbol, i) => {
			const local = fn.paramMap.get(symbol);
			const arg = args[i];
			return local !== undefined && fn.windowInputs?.has(local) && (arg?.kind !== 'ident' || arg.symbol !== symbol);
		});
	}

	function trySelfLoopArgs(
		args: readonly Node[],
		params: GbcSymbol[],
		fnSym: SymbolMap['function'],
		fn: FuncBuilder,
		unionTemplate = false,
	): boolean {
		const depth = fn.selfLoopDepth;
		const facts = bindCallArguments(params, args);
		if (depth === undefined || rebindsWindow(fn, params, facts.arguments)) return false;
		const ownedIn = ownership.ownedParameters(fnSym, environment);
		const moves: [number, number][] = [];
		const slots: { arg: Node; param: number; type: number; target: Type; owned: boolean }[] = [];

		function forwardBorrowed(i: number, p: GbcSymbol, param: number, target: Type, arg: Node, owned: boolean) {
			if (!canForwardUnchanged(target)) return false;
			if (owned || arg.kind !== 'ident') return false;
			const source = arg.symbol;
			if (source === p) return true;
			if (!isUnionType(target) || !sameUnion(target, source.type)) return false;
			const j = params.indexOf(source);
			const back = facts.arguments[j];
			if (
				back?.kind !== 'ident' ||
				back.symbol !== p ||
				facts.defaulted.includes(i) ||
				!sameUnion(typeOf(p), typeOf(source))
			) return false;
			const payload = fn.paramMap.get(source);
			const tag = fn.tagMap?.get(source);
			const destTag = fn.tagMap?.get(p);
			if (payload === undefined || tag === undefined || destTag === undefined) return false;
			moves.push([payload, param], [tag, destTag]);
			return true;
		}

		for (const [i, p] of params.entries()) {
			const target = p.type;
			const param = fn.paramMap.get(p);
			const arg = facts.arguments[i];
			if (!target || !arg || param === undefined) return false;
			if (!loopParameter(target, unionTemplate, typeOf(p))) return false;
			const owned = p.ownership === 'own' || !!ownedIn?.[i];
			if (owned && !hasHandle(target) && argumentNeedsProjection(arg, target, fn)) return false;
			const union = isUnionType(target);
			if (union || (unionTemplate && !scalarOrVoidReturn(target))) {
				if (!forwardBorrowed(i, p, param, target, arg, owned)) return false;
				continue;
			}
			const wasm = wasmTypesOf(target);
			if (wasm.length !== 1) return false;
			slots.push({ arg, param, type: wasm[0] ?? I32, target, owned });
		}
		return withBoundArguments(params, facts, fn, () => {
			const temps = slots.map(s => allocLocal(fn, s.type));
			for (const [i, slot] of slots.entries()) {
				stampErrorData(slot.arg, slot.target);
				const at = slot.owned ? compileStored(slot.arg, slot.target, fn) : compileExpr(slot.arg, fn);
				trackCallArgOwned(slot.arg, at, slot.owned, false, true, fn);
				coerceIntWidth(at, slot.target, fn);
				maybeUpcastAdjust(at, slot.target, fn);
				fn.body.push(OP_LOCAL_SET);
				uleb128(temps[i] ?? 0, fn.body);
			}
			if (fn.owned?.length) emitOwnedFrees(fn);
			for (const [from] of moves) emitLoadLocal(from, fn);
			moves.reverse();
			for (const [, to] of moves) emitStoreLocal(to, fn);
			for (const [i, slot] of slots.entries()) {
				fn.body.push(OP_LOCAL_GET);
				uleb128(temps[i] ?? 0, fn.body);
				fn.body.push(OP_LOCAL_SET);
				uleb128(slot.param, fn.body);
			}
			fn.body.push(OP_BR);
			uleb128(fn.blockDepth - depth, fn.body);
			fn.selfLoopUsed = true;
			return true;
		});
	}

	// A pipe whose final stage is a direct single-param fn call, in tail
	// position (`(n - 1) >> f`). Compiles the input to the last stage as a value,
	// then transfers to the stage fn — so recursion through a pipe stays flat.
	function tryTailPipe(node: NodeMap['>>'], fn: FuncBuilder): boolean | NodeMap['call'] {
		const flat = flattenPipe(node.children);
		if (flat.length !== 2) return false;
		const source = flat[0];
		const last = flat[1];
		if (!source || last?.kind !== 'ident') return false;
		const target = directFnTarget(last.symbol, fn, source);
		if (!target) return false;
		const { builderIdx, fnSym } = target;
		const params = fnSym.parameters ?? [];
		if (params.length !== 1) return false;
		if (!canForwardResult(fnSym, fn))
			return false;
		const st = inferType(source, fn);
		if (params[0]?.ownership !== 'own' && reorderedArgument(st, params[0]?.type))
			return { ...last, kind: 'call', children: [last, source] };
		if (!tailCallOwnedOk(fn, fnSym, [source], target.inferred)) return false;
		if (
			funcBuilders[builderIdx] === fn &&
			trySelfLoopArgs([source], params, fnSym, fn)
		)
			return true;
		if (
			funcBuilders[builderIdx] !== fn &&
			isHeapType(st) &&
			ownableExpr(source, fn)
		)
			return false;
		compileCallArgs(source, fnSym, fn, undefined, undefined, true);
		if (fn.owned?.length) emitOwnedFrees(fn);
		emitFixedCall(fn, builderIdx, true);
		return true;
	}

	function scalarTernaryTail(
		cond: Node,
		thenB: Node,
		elseB: Node,
		rt: Type,
		fn: FuncBuilder,
	): boolean {
		compileExpr(cond, fn);
		fn.body.push(OP_IF);
		fn.body.push(gbcToWasm(rt));
		fn.blockDepth++;
		const snap = fn.owned?.slice();
		const exits1 = compileTail(thenB, fn);
		if (!exits1) emitOwnedFrees(fn);
		fn.owned = snap;
		fn.body.push(OP_ELSE);
		const exits2 = compileTail(elseB, fn);
		if (!exits2) emitOwnedFrees(fn);
		fn.owned = [];
		fn.body.push(OP_END);
		fn.blockDepth--;
		return exits1 && exits2;
	}

	// Union-return ternary in tail position. WASM `if` can't yield the
	// union's two-value `[payload][tag]` shape via a single block type, so we
	// route each branch through scratch locals (mirrors the value-context
	// path in `compileTernary`). Recursing per branch lets a branch that ends
	// in a tail call emit `return_call` instead of stacking; a non-tail branch
	// stores its (coerced) union value into the locals, which are reloaded
	// after the block to become the function's return.
	function unionTernaryTail(
		cond: Node,
		thenB: Node,
		elseB: Node,
		rt: Type,
		fn: FuncBuilder,
	): boolean {
		const payloadLocal = allocLocal(fn, unionPayloadWasm(rt));
		const tagLocal = allocLocal(fn, I32);
		const emitBranch = (branch: Node): void => {
			if (compileTail(branch, fn)) return;
			emitStoreLocal(tagLocal, fn);
			emitStoreLocal(payloadLocal, fn);
			emitOwnedFrees(fn);
		};
		compileExpr(cond, fn);
		fn.body.push(OP_IF);
		fn.body.push(0x40);
		fn.blockDepth++;
		const snap = fn.owned ? [...fn.owned] : undefined;
		emitBranch(thenB);
		fn.owned = snap;
		fn.body.push(OP_ELSE);
		emitBranch(elseB);
		fn.owned = [];
		fn.body.push(OP_END);
		fn.blockDepth--;
		emitLoadLocal(payloadLocal, fn);
		emitLoadLocal(tagLocal, fn);
		return false;
	}

	function compileTail(node: Node, fn: FuncBuilder): boolean {
		stampErrorData(node, fn.returnType);
		if (node.kind === 'next') {
			const v = node.children?.[0];
			if (v) return compileTail(v, fn);
			return false;
		}
		const rt = fn.returnType;
		const alt = node.kind === '?' ? node.children[2] : undefined;
		if (node.kind === '?' && alt && hasRuntimeValue(rt) && !isUnionType(rt))
			return scalarTernaryTail(node.children[0], node.children[1], alt, rt, fn);
		if (node.kind === '?' && alt && isUnionType(rt))
			return unionTernaryTail(node.children[0], node.children[1], alt, rt, fn);
		if (node.kind === 'call' && tryTailCall(node, fn)) return true;
		if (node.kind === '>>') {
			const transfer = tryTailPipe(node, fn);
			if (transfer === true) return true;
			if (transfer) node = transfer;
		}
		releaseTailOwned(fn, node);
		return compileTailValue(node, rt, fn);
	}

	function emitUnionReturn(type: Type, value: number, tag: number, fn: FuncBuilder) {
		for (const owner of fn.owned ?? []) {
			if (owner.tagIdx === undefined) continue;
			matchAlias(type, value, tag, owner, fn);
			fn.body.push(OP_IF, 0x40);
			emitConst(0, fn);
			emitStoreLocal(owner.tagIdx, fn);
			fn.body.push(OP_END);
		}
		emitLoadLocal(value, fn);
		emitLoadLocal(tag, fn);
	}

	function compileTailValue(node: Node, rt: Type, fn: FuncBuilder) {
		const t = hasRuntimeValue(rt)
			? projectOwnedValue(node, compileValueExpr(node, fn), rt, fn, isInlineData(rt))
			: compileExpr(node, fn);
		if (hasRuntimeValue(rt) && node.kind === 'call' && node.children[0].kind === 'typeident' && fn.owned)
			fn.owned = fn.owned.filter(owner => !owner.temp || !owner.borrowedOrigins?.includes(node));
		if (!hasRuntimeValue(rt)) {
			if (hasRuntimeValue(t)) {
				fn.body.push(OP_DROP);
				if (isUnionType(t)) fn.body.push(OP_DROP);
			}
		} else if (
			isStringType(rt) && t.kind === 'type' && t.family === 'union' &&
			isUnionType(t) && t.members.every(member => isStringType(dispatchArgType(member)))
		) {
			fn.body.push(OP_DROP);
		} else if (hasRuntimeValue(t) || isUnionType(rt)) coerceFallbackValue(t, rt, fn);
		if (isUnionType(rt) && fn.owned?.some(o => o.tagIdx !== undefined)) {
			const { value, tag } = allocDispatchResult(rt, fn);
			emitStoreLocal(tag, fn);
			emitStoreLocal(value, fn);
			emitUnionReturn(rt, value, tag, fn);
		}
		return false;
	}

	function compileFnStatements(builder: FuncBuilder, fnNode: NodeMap['fn']) {
		const stmts = fnNode.statements ?? [];
		if (stmts.length === 1 && stmts[0]?.kind === 'next') {
			compileTail(stmts[0], builder);
			return;
		}
		let uses: ReadonlyMap<BorrowOrigin, number> | undefined;
		const lastUses = () => uses ??= preparation.borrowLastUses(stmts, expressionContext(builder));
		for (let i = 0; i < stmts.length; i++) {
			const stmt = stmts[i];
			if (!stmt) continue;
			if (stmt.kind === 'next' && hasRuntimeValue(builder.returnType)) {
				compileTail(stmt, builder);
				emitOwnedFrees(builder);
				builder.body.push(OP_RETURN);
				continue;
			}
			if (i === stmts.length - 1) {
				compileTail(stmt, builder);
				continue;
			}
			const t = compileExpr(stmt, builder);
			if (hasRuntimeValue(t)) {
				builder.body.push(OP_DROP);
				if (isUnionType(t)) builder.body.push(OP_DROP);
			}
			releaseDeadBorrows(builder, lastUses, i);
		}
	}

	function beginSelfLoop(builder: FuncBuilder): number | undefined {
		if (isUnknownType(builder.returnType)) return;
		const resultTypes = wasmTypesOf(builder.returnType);
		if (resultTypes.length > 1) return;
		const start = builder.body.length;
		builder.body.push(OP_LOOP, resultTypes[0] ?? 0x40);
		builder.blockDepth++;
		builder.selfLoopDepth = builder.blockDepth;
		builder.selfLoopUsed = false;
		return start;
	}

	function endSelfLoop(builder: FuncBuilder, start: number | undefined) {
		if (start === undefined) return;
		builder.blockDepth--;
		builder.selfLoopDepth = undefined;
		if (builder.selfLoopUsed) builder.body.push(OP_END);
		else {
			builder.body.splice(start, 2);
			for (const fixup of builder.callFixups)
				if (fixup.offset >= start) fixup.offset -= 2;
			for (const reloc of builder.relocs ?? [])
				if (reloc.offset >= start) reloc.offset -= 2;
		}
		builder.selfLoopUsed = undefined;
	}

	function compileFnBody(builder: FuncBuilder, fnNode: NodeMap['fn']) {
		const wasInlining = inliningStages.has(fnNode.symbol);
		inliningStages.add(fnNode.symbol);
		try {
			if (windows) loadWindowParameters(builder, fnNode.parameters ?? []);
			const loopStart = beginSelfLoop(builder);
			const ownedIn = (fnNode.parameters ?? []).map(
				p => p.symbol.ownership === 'own',
			);
			if (ownedIn.some(Boolean)) {
				const params = fnNode.parameters ?? [];
				for (let i = 0; i < params.length; i++) {
					const p = params[i];
					if (!p || !ownedIn[i]) continue;
					// Only heap params carry drop-glue. A type-param value slot
					// (e.g. `push`'s embedded `x: T`) is owned-in on the template
					// but monomorphizes to a scalar in some specs — freeing that
					// would treat a number as a pointer, so gate on the concrete
					// element type here.
					const pt = typeOf(p.symbol);
					const tagIdx = builder.tagMap?.get(p.symbol);
					if (!isHeapType(pt) && !(tagIdx !== undefined && hasHandle(pt))) continue;
					const localIdx = builder.paramMap.get(p.symbol);
					if (localIdx === undefined) continue;
					(builder.owned ??= []).push({
						sym: p.symbol,
						localIdx,
						type: pt,
						tagIdx,
						paramOwned: true,
					});
				}
			}
			compileFnStatements(builder, fnNode);
			emitOwnedFrees(builder);
			endSelfLoop(builder, loopStart);
		} finally {
			if (!wasInlining) inliningStages.delete(fnNode.symbol);
		}
	}

	function initNumberGlobal(
		value: NodeMap['number'],
		declaredType: Type | undefined,
	): { initBuf: number[]; wasmType: number; valueType: Type } {
		const initBuf: number[] = [];
		let valueType: Type = value.float ? BaseTypes.Float64 : BaseTypes.Int32;
		if (declaredType && isFloatType(declaredType)) {
			valueType = declaredType;
			initBuf.push(OP_F64_CONST);
			f64le(Number(value.value), initBuf);
			return { initBuf, wasmType: F64, valueType };
		}
		if (isFloatType(valueType)) {
			initBuf.push(OP_F64_CONST);
			f64le(Number(value.value), initBuf);
			return { initBuf, wasmType: F64, valueType };
		}
		const raw = value.value;
		const fitsI32 =
			typeof raw === 'number' && raw >= -0x80000000 && raw <= 0x7fffffff;
		if (!fitsI32 || isInt64Type(declaredType)) {
			valueType = isInt64Type(declaredType)
				? (declaredType ?? BaseTypes.Int64)
				: numberLiteralType(raw);
			initBuf.push(OP_I64_CONST);
			const v = BigInt(raw);
			sleb128big(v >= 1n << 63n ? v - (1n << 64n) : v, initBuf);
			return { initBuf, wasmType: I64, valueType };
		}
		if (declaredType?.kind === 'type' && isIntType(declaredType))
			valueType = declaredType;
		initBuf.push(OP_I32_CONST);
		sleb128(raw | 0, initBuf);
		return { initBuf, wasmType: I32, valueType };
	}

	function initIdentGlobal(
		value: NodeMap['ident'],
	): {
		initBuf: number[];
		wasmType: number;
		valueType: Type | undefined;
		needsRuntimeInit: boolean;
	} {
		const initBuf: number[] = [];
		const idSym = value.symbol;
		if (idSym.kind === 'literal') {
			const t = typeOf(idSym);
			if (t.kind === 'type') {
				if (t.family === 'bool') {
					initBuf.push(OP_I32_CONST);
					sleb128(idSym.value ? 1 : 0, initBuf);
					return { initBuf, wasmType: I32, valueType: t, needsRuntimeInit: false };
				}
				if (t.family === 'float') {
					initBuf.push(OP_F64_CONST);
					f64le(Number(idSym.value), initBuf);
					return { initBuf, wasmType: F64, valueType: t, needsRuntimeInit: false };
				}
			}
		}
		initBuf.push(OP_I32_CONST);
		sleb128(0, initBuf);
		return { initBuf, wasmType: I32, valueType: undefined, needsRuntimeInit: true };
	}

	function initPlaceholderGlobal(
		value: Node,
		declaredType: Type | undefined,
	): { initBuf: number[]; wasmType: number; valueType: Type } {
		const initBuf: number[] = [];
		const inferred = declaredType ?? inferType(value);
		if (inferred.kind === 'type' && inferred.family === 'float') {
			initBuf.push(OP_F64_CONST);
			f64le(0, initBuf);
			return { initBuf, wasmType: F64, valueType: inferred };
		}
		if (isInt64Type(inferred)) {
			initBuf.push(OP_I64_CONST);
			sleb128(0, initBuf);
			return { initBuf, wasmType: I64, valueType: inferred };
		}
		initBuf.push(OP_I32_CONST);
		sleb128(0, initBuf);
		return { initBuf, wasmType: I32, valueType: inferred };
	}

	function compileTopLevelDef(node: NodeMap['def']) {
		const sym = node.symbol;
		const value = node.value;
		if (value.kind === 'fn') return;
		if (
			value.kind === 'data' &&
			sym.flags & Flags.Intrinsic &&
			isStaticNamespace(value)
		)
			return;
		// A static namespace (fn-member record, incl. module binds) has no
		// runtime value — member calls compile direct.
		if (value.kind === 'data' || value.kind === 'ident') {
			const st = typeOf(sym);
			if (st.kind === 'type' && st.family === 'data') {
				const ms = Object.values(st.members);
				if (ms.length > 0 && ms.every(m => m.type?.kind === 'function')) return;
			}
		}
		const isMut = !!(sym.flags & Flags.Variable);
		const declaredType = typeOf(sym);
		let valueType: Type | undefined = declaredType;
		let initBuf: number[];
		let wasmType: number;
		let needsRuntimeInit = true;
		if (value.kind === 'number') {
			({ initBuf, wasmType, valueType } = initNumberGlobal(value, declaredType));
			needsRuntimeInit = false;
		} else if (value.kind === 'string') {
			const raw = value.value ?? text(value);
			const decoded = decodeEscapes(raw.slice(1, -1), value);
			const ptr = intern(decoded);
			initBuf = [OP_I32_CONST];
			sleb128(ptr, initBuf);
			wasmType = I32;
			valueType = BaseTypes.String;
			needsRuntimeInit = false;
		} else if (value.kind === 'ident') {
			const r = initIdentGlobal(value);
			initBuf = r.initBuf;
			wasmType = r.wasmType;
			if (r.valueType) valueType = r.valueType;
			needsRuntimeInit = r.needsRuntimeInit;
		} else {
			({ initBuf, wasmType, valueType } = initPlaceholderGlobal(value, valueType));
		}

		const gIdx = globals.length;
		globals.push({
			type: wasmType,
			mutable: isMut || needsRuntimeInit,
			init: initBuf,
		});
		globalIdx.set(sym, gIdx);
		globalType.set(sym, valueType);
		environment.types.set(sym, valueType);
		if (needsRuntimeInit) {
			runtimeInits.push({ sym, gIdx, value, expectedType: valueType });
		}
	}

	const runtimeInits: {
		sym: SymbolMap['variable'];
		gIdx: number;
		value: Node;
		expectedType: Type;
	}[] = [];

	function compileMainStatement(stmt: Node, fn: FuncBuilder) {
		if (stmt.kind === 'def') {
			compileLocalDef(stmt, fn);
			return;
		}
		if (stmt.kind === '=') {
			compileExpr(stmt, fn);
			return;
		}
		const t = compileExpr(stmt, fn);
		if (
			hasRuntimeValue(t)
		)
			fn.body.push(OP_DROP);
	}

	function declareTopLevel(): { builder: FuncBuilder; fnNode: NodeMap['fn'] }[] {
		const fnsToCompile: { builder: FuncBuilder; fnNode: NodeMap['fn'] }[] = [];
		if (root.kind !== 'root') return fnsToCompile;
		const declareArm = (arm: NodeMap['fn']): void => {
			const p0 = arm.parameters?.[0];
			if (arm.parameters?.length === 1 && p0 && !p0.type) {
				fnTemplates.set(arm.symbol, arm);
				return;
			}
			const declared = declareFn(arm.symbol, arm);
			if (declared) fnsToCompile.push(declared);
		};
		ownership.initialize(expressionContext());
		for (const child of root.children) {
			if (
				child.kind === 'extend' &&
				child.children[0].symbol.kind === 'function'
			) {
				declareArm(child.children[1]);
				continue;
			}
			if (child.kind !== 'def') continue;
			if (child.value.kind === 'fn') {
				const declared = declareFn(child.symbol, child.value);
				if (declared) fnsToCompile.push(declared);
				continue;
			}
			const arms = dispatchArms(child.value);
			if (arms)
				for (const arm of arms) {
					if (arm.kind !== 'fn') continue;
					declareArm(arm);
				}
		}
		for (const child of root.children) {
			if (
				child.kind === 'def' &&
				child.value.kind !== 'fn' &&
				!dispatchArms(child.value) && !options.standardState?.has(child.symbol)
			)
				compileTopLevelDef(child);
		}
		return fnsToCompile;
	}

	function runtimeBuilderName(idx: number): string | undefined {
		if (idx === allocBuilderIdx) return '__alloc';
		if (idx === streqBuilderIdx) return '__streq';
		if (idx === freeBuilderIdx) return '__free';
		if (debugBuild && idx === captureBuilderIdx) return '__capture';
		return undefined;
	}
	function runtimeBuilderIdx(rt: string): number | undefined {
		if (rt === '__alloc') return allocBuilderIdx;
		if (rt === '__streq') return streqBuilderIdx;
		if (rt === '__free') return freeBuilderIdx;
		if (rt === '__capture' && debugBuild) return captureBuilderIdx;
		return undefined;
	}

	function spliceObject(builder: FuncBuilder, obj: SerialObject) {
		builder.body = [...obj.code];
		builder.locals = [...obj.locals];
		builder.callFixups = [];
		for (const r of obj.relocs) {
			if (r.kind === 'data')
				patchFixed5(builder.body, r.offset, intern(r.str));
			else if (r.kind === 'tag')
				patchFixed5(builder.body, r.offset, memberTagByKey(r.key));
			else if (r.kind === 'global') {
				const sym = splice?.resolveRef(r.ref);
				const g = sym && globalIdx.get(sym);
				if (g === undefined)
					throw new Error(
						`splice: unresolved global "${r.ref.name}"`,
					);
				patchFixed5(builder.body, r.offset, g);
			} else if (r.kind === 'call') {
				const sym = splice?.resolveRef(r.ref);
				const bi = sym !== undefined ? fnDefBuilderIdx.get(sym) : undefined;
				if (bi === undefined)
					throw new Error(`splice: unresolved call "${r.ref.name}"`);
				builder.callFixups.push({
					offset: r.offset,
					builderIdx: bi,
					size: 5,
				});
			} else {
				const bi = runtimeBuilderIdx(r.rt);
				if (bi === undefined)
					throw new Error(`splice: unknown runtime "${r.rt}"`);
				builder.callFixups.push({
					offset: r.offset,
					builderIdx: bi,
					size: 5,
				});
			}
		}
	}

	function collectLibraryObjects(sink: LibraryObject[]) {
		for (const [builderIdx, sym] of builderSym) {
			const b = funcBuilders[builderIdx];
			if (!b?.relocs || b.relocTainted) continue;
			// An owned-in param's contract is whole-program: this build marked it
			// owned (its wasm frees the param) because every call site here feeds
			// it fresh, but a consumer could add a call site that doesn't — its
			// re-derived owned-in would then disagree with the baked free. Leave
			// such fns as IR so the consumer derives the contract consistently.
			if (ownership.ownedParameters(sym, environment)?.some(Boolean)) continue;
			const relocs: ObjReloc[] = [...b.relocs];
			let ok = true;
			for (const fix of b.callFixups) {
				const rt = runtimeBuilderName(fix.builderIdx);
				if (rt) {
					relocs.push({ kind: 'callrt', offset: fix.offset, rt });
					continue;
				}
				const callee = builderSym.get(fix.builderIdx);
				if (!callee) {
					ok = false;
					break;
				}
				relocs.push({ kind: 'call', offset: fix.offset, sym: callee });
			}
			if (!ok) continue;
			relocs.sort((x, y) => x.offset - y.offset);
			sink.push({
				sym,
				params: [...b.params],
				results: [...b.results],
				locals: [...b.locals],
				code: [...b.body],
				relocs,
			});
		}
	}

	function needsWindowFrame(node: NodeMap['fn']) {
		return windows && node.parameters?.some(({ symbol }) => {
			if (symbol.ownership === 'own' || symbol.ownership === 'var') return false;
			const type = typeOf(symbol);
			return type.kind === 'type' && (type.family === 'buffer' || bufferTags(type).length > 0);
		});
	}

	function compileBody(builder: FuncBuilder, fnNode: NodeMap['fn']) {
		const obj = spliceByBuilder.get(builder);
		if (obj && !needsWindowFrame(fnNode)) {
			spliceObject(builder, obj);
			return;
		}
		if (fnNode.objectBacked && (!obj || !fnNode.statements))
			throw new Error(
				`gbm: missing object for "${builder.name ?? fnNode.symbol.name ?? ''}"`,
			);
		const before = internCalls;
		compileFnBody(builder, fnNode);
		if (builder.relocs && !builder.relocTainted) {
			const dataRelocs = builder.relocs.filter(
				r => r.kind === 'data',
			).length;
			if (internCalls - before > dataRelocs) builder.relocTainted = true;
		}
	}

	function compileRuntimeInits(mainBuilder: FuncBuilder) {
		for (const init of runtimeInits) {
			const target = init.expectedType;
			const named = target.kind === 'type' && target.family === 'data' && namedData(target);
			let conditional: Type | undefined;
			if (named && !hasHandle(target)) {
				const savedBinding = mainBuilder.bindingSym;
				mainBuilder.bindingSym = init.sym;
				try {
					conditional = compileConditionalRecord(init.value, target, mainBuilder);
				} finally {
					mainBuilder.bindingSym = savedBinding;
				}
			}
			const t = conditional ?? compileExpr(init.value, mainBuilder);
			if (named &&
				t.kind === 'type' && t.family === 'data' && !namedData(t))
				projectRecordArgument(init.value, t, target, mainBuilder, ownableExpr(init.value, mainBuilder), undefined, undefined, init.sym);
			if (
				isFloatType(init.expectedType) &&
				!isFloatType(t) &&
				t.kind === 'type' &&
				isIntType(t)
			)
				coerceToFloat(t, mainBuilder);
			else coerceIntWidth(t, init.expectedType, mainBuilder);
			mainBuilder.body.push(OP_GLOBAL_SET);
			uleb128(init.gIdx, mainBuilder.body);
		}
	}

	function compileMainStatements(statements: readonly Node[], fn: FuncBuilder): void {
		let uses: ReadonlyMap<BorrowOrigin, number> | undefined;
		const lastUses = () => uses ??= preparation.borrowLastUses(statements, expressionContext(fn));
		statements.forEach((statement, index) => {
			compileMainStatement(statement, fn);
			releaseDeadBorrows(fn, lastUses, index);
		});
	}

	function compileTopLevelStatements(mainBuilder: FuncBuilder) {
		if (root.kind !== 'root') return;
		if (testMode) {
			for (const child of root.children) {
				if (child.kind !== 'test') continue;
				compileMainStatements(child.statements, mainBuilder);
			}
			return;
		}
		for (const child of root.children) {
			if (child.kind === '=' || child.kind === '>>') {
				compileExpr(child, mainBuilder);
				continue;
			}
			if (child.kind === 'main') {
				compileMainStatements(child.statements, mainBuilder);
			}
		}
	}

	function resolveCallFixups(baseFuncIdx: number) {
		for (const b of funcBuilders) {
			for (const fix of b.callFixups) {
				const funcIdx = (fix.host ? 0 : baseFuncIdx) + fix.builderIdx;
				const enc: number[] = [];
				uleb128(funcIdx, enc);
				while (enc.length < fix.size) {
					const last = enc[enc.length - 1] ?? 0;
					enc[enc.length - 1] = (last | 0x80) & 0xff;
					enc.push(0x00);
				}
				for (let i = 0; i < fix.size; i++) {
					const e = enc[i];
					if (e !== undefined) b.body[fix.offset + i] = e;
				}
			}
		}
	}

	function exportedBuilderIdx(def: NodeMap['def']): number | undefined {
		return (
			fnDefBuilderIdx.get(def.symbol) ??
			(def.value.kind === 'fn'
				? fnDefBuilderIdx.get(def.value.symbol)
				: undefined)
		);
	}

	function compactFunctions(mainIdx: number): number {
		const reachable = new Set<number>();
		const pending = [allocBuilderIdx, streqBuilderIdx, freeBuilderIdx, mainIdx];
		if (debugBuild) pending.push(captureBuilderIdx);
		for (const def of hostExports ?? []) {
			const idx = exportedBuilderIdx(def);
			if (idx !== undefined) pending.push(idx);
		}
		while (pending.length) {
			const idx = pending.pop();
			if (idx === undefined || reachable.has(idx)) continue;
			reachable.add(idx);
			const builder = funcBuilders[idx];
			if (builder?.deferred) compileBody(builder, builder.deferred);
			for (const fix of builder?.callFixups ?? [])
				if (!fix.host) pending.push(fix.builderIdx);
		}
		const remap = new Map<number, number>();
		const kept = funcBuilders.filter((_, oldIdx) => {
			if (!reachable.has(oldIdx)) return false;
			remap.set(oldIdx, remap.size);
			return true;
		});
		for (const builder of kept)
			for (const fix of builder.callFixups) {
				if (fix.host) {
					const { field, params, results } = fix.host;
					fix.builderIdx = importHost(field, params, results);
					continue;
				}
				const idx = remap.get(fix.builderIdx);
				if (idx === undefined)
					throw new Error('reachable function calls an unreachable function');
				fix.builderIdx = idx;
			}
		for (const [symbol, oldIdx] of fnDefBuilderIdx) {
			const idx = remap.get(oldIdx);
			if (idx === undefined) fnDefBuilderIdx.delete(symbol);
			else fnDefBuilderIdx.set(symbol, idx);
		}
		funcBuilders.splice(0, funcBuilders.length, ...kept);
		const remappedMain = remap.get(mainIdx);
		if (remappedMain === undefined) throw new Error('main is unreachable');
		return remappedMain;
	}

	for (const { builder, fnNode } of declareTopLevel()) {
		if (objectSink) compileBody(builder, fnNode);
		else builder.deferred = fnNode;
	}
	if (objectSink) collectLibraryObjects(objectSink);

	// Phase 4: compile main
	const mainBuilder: FuncBuilder = {
		windowBase: mainWindowFrame,
		params: [],
		results: [],
		body: [],
		locals: [],
		paramCount: 0,
		paramMap: new Map(),
		returnType: BaseTypes.Void,
		callFixups: [],
		blockDepth: 0,
		name: 'main',
	};
	const mainBuilderIdx = funcBuilders.length;
	funcBuilders.push(mainBuilder);

	compileRuntimeInits(mainBuilder);
	compileTopLevelStatements(mainBuilder);

	if (debugBuild) {
		// __capture(origin): count = entries/4 + 1; block = [count][origin][
		// shadow entries base..sp]. Reads only globals, so it can be written
		// before the static layout is final.
		const C = captureBuilder.body;
		C.push(OP_GLOBAL_GET);
		uleb128(shadowSpIdx, C);
		C.push(OP_GLOBAL_GET);
		uleb128(shadowBaseIdx, C);
		C.push(OP_I32_SUB);
		C.push(OP_LOCAL_SET, 1);
		C.push(OP_LOCAL_GET, 1, OP_I32_CONST, 8, OP_I32_ADD);
		emitFixedCall(captureBuilder, allocBuilderIdx);
		C.push(OP_LOCAL_TEE, 2, OP_I32_EQZ, OP_IF, 0x40);
		C.push(OP_LOCAL_GET, 0, OP_RETURN, OP_END);
		C.push(OP_LOCAL_GET, 2);
		C.push(OP_LOCAL_GET, 1, OP_I32_CONST, 2, 0x76); // entries/4
		C.push(OP_I32_CONST, 1, OP_I32_ADD);
		C.push(OP_I32_STORE);
		uleb128(2, C);
		uleb128(0, C);
		C.push(OP_LOCAL_GET, 2);
		C.push(OP_LOCAL_GET, 0);
		C.push(OP_I32_STORE);
		uleb128(2, C);
		uleb128(4, C);
		C.push(OP_LOCAL_GET, 2, OP_I32_CONST, 8, OP_I32_ADD);
		C.push(OP_GLOBAL_GET);
		uleb128(shadowBaseIdx, C);
		C.push(OP_LOCAL_GET, 1);
		C.push(0xfc, 0x0a, 0x00, 0x00); // memory.copy
		C.push(OP_LOCAL_GET, 2);
	}

	// Phase 5: resolve funcidx fixups
	const compactMainBuilderIdx = compactFunctions(mainBuilderIdx);
	const baseFuncIdx = imports.length;
	resolveCallFixups(baseFuncIdx);
	const mainFuncIdx = baseFuncIdx + compactMainBuilderIdx;

		initWindowStorage(mainBuilder);
		const shadowBase = (heap + 7) & ~7;
		const heapStart =
			(debugBuild ? shadowBase + SHADOW_BYTES : shadowBase) + 4;
		if (debugBuild) {
			initAddress(shadowSpIdx, shadowBase);
			initAddress(shadowBaseIdx, shadowBase);
			initAddress(shadowLimitIdx, shadowBase + SHADOW_BYTES);
		}
		const heapGlobalIdx = globals.length;
		const heapInit: number[] = [OP_I32_CONST];
		sleb128(heapStart, heapInit);
		globals.push({ type: I32, mutable: true, init: heapInit });
		const freeHeadIdx = globals.length;
		globals.push({ type: I32, mutable: true, init: [OP_I32_CONST, 0] });
		// __alloc(n): each block carries a hidden capacity word at ptr-4,
		// written once — it survives reuse cycles. The returned pointer is
		// aligned to 8; capacities are 4 mod 8 with a minimum of 12, so the
		// next block remains aligned after its 4-byte hidden header. A freed
		// block stores its free-list
		// link at ptr+4). First-fit walk of the free list; a hit whose
		// capacity leaves room for a standalone remainder (header + 12) is
		// SPLIT — the tail re-enters the list in place, so coalesced runs
		// serve many asks instead of vanishing into the first. On a miss,
		// bump (+4 for the capacity word), growing memory on demand; OOM
		// traps.
		// locals: 1=cur 2=prev 3=cap 4=rem
		allocBuilder.locals.push(I32, I32, I32, I32);
		const A = allocBuilder.body;
		A.push(OP_LOCAL_GET, 0);
		A.push(OP_I32_CONST, 3, OP_I32_ADD);
		A.push(OP_I32_CONST, 0x78, OP_I32_AND);
		A.push(OP_I32_CONST, 4, OP_I32_ADD);
		A.push(OP_LOCAL_SET, 0);
		A.push(OP_I32_CONST, 12);
		A.push(OP_LOCAL_GET, 0);
		A.push(OP_LOCAL_GET, 0);
		A.push(OP_I32_CONST, 12);
		A.push(0x48); // i32.lt_s
		A.push(0x1b); // select
		A.push(OP_LOCAL_SET, 0);
		A.push(OP_GLOBAL_GET);
		uleb128(freeHeadIdx, A);
		A.push(OP_LOCAL_SET, 1); // cur
		A.push(OP_I32_CONST, 0);
		A.push(OP_LOCAL_SET, 2); // prev
		A.push(OP_BLOCK, 0x40);
		A.push(OP_LOOP, 0x40);
		A.push(OP_LOCAL_GET, 1);
		A.push(OP_I32_EQZ);
		A.push(OP_BR_IF, 1); // list exhausted
		A.push(OP_LOCAL_GET, 1);
		A.push(OP_I32_CONST, 4, OP_I32_SUB);
		A.push(OP_I32_LOAD);
		uleb128(2, A);
		uleb128(0, A);
		A.push(OP_LOCAL_SET, 3); // cap
		A.push(OP_LOCAL_GET, 3);
		A.push(OP_LOCAL_GET, 0);
		A.push(OP_I32_GE_S);
		A.push(OP_IF, 0x40);
		A.push(OP_LOCAL_GET, 3);
		A.push(OP_LOCAL_GET, 0);
		A.push(OP_I32_CONST, 12, OP_I32_ADD);
		A.push(OP_I32_GE_S);
		A.push(OP_IF, 0x40);
		// split: front keeps the ask, the remainder re-enters in place
		A.push(OP_LOCAL_GET, 1);
		A.push(OP_I32_CONST, 4, OP_I32_SUB);
		A.push(OP_LOCAL_GET, 0);
		A.push(OP_I32_STORE);
		uleb128(2, A);
		uleb128(0, A);
		A.push(OP_LOCAL_GET, 1);
		A.push(OP_LOCAL_GET, 0);
		A.push(OP_I32_ADD);
		A.push(OP_I32_CONST, 4, OP_I32_ADD);
		A.push(OP_LOCAL_SET, 4); // rem
		A.push(OP_LOCAL_GET, 4);
		A.push(OP_I32_CONST, 4, OP_I32_SUB);
		A.push(OP_LOCAL_GET, 3);
		A.push(OP_LOCAL_GET, 0);
		A.push(OP_I32_SUB);
		A.push(OP_I32_CONST, 4, OP_I32_SUB);
		A.push(OP_I32_STORE);
		uleb128(2, A);
		uleb128(0, A);
		A.push(OP_LOCAL_GET, 4);
		A.push(OP_LOCAL_GET, 1);
		A.push(OP_I32_LOAD);
		uleb128(2, A);
		uleb128(4, A);
		A.push(OP_I32_STORE);
		uleb128(2, A);
		uleb128(4, A);
		A.push(OP_LOCAL_GET, 2);
		A.push(OP_IF, 0x40);
		A.push(OP_LOCAL_GET, 2);
		A.push(OP_LOCAL_GET, 4);
		A.push(OP_I32_STORE);
		uleb128(2, A);
		uleb128(4, A);
		A.push(OP_ELSE);
		A.push(OP_LOCAL_GET, 4);
		A.push(OP_GLOBAL_SET);
		uleb128(freeHeadIdx, A);
		A.push(OP_END);
		A.push(OP_ELSE);
		// whole-block unlink
		A.push(OP_LOCAL_GET, 2);
		A.push(OP_IF, 0x40);
		A.push(OP_LOCAL_GET, 2);
		A.push(OP_LOCAL_GET, 1);
		A.push(OP_I32_LOAD);
		uleb128(2, A);
		uleb128(4, A);
		A.push(OP_I32_STORE);
		uleb128(2, A);
		uleb128(4, A);
		A.push(OP_ELSE);
		A.push(OP_LOCAL_GET, 1);
		A.push(OP_I32_LOAD);
		uleb128(2, A);
		uleb128(4, A);
		A.push(OP_GLOBAL_SET);
		uleb128(freeHeadIdx, A);
		A.push(OP_END);
		A.push(OP_END);
		A.push(OP_LOCAL_GET, 1);
		A.push(OP_RETURN);
		A.push(OP_END);
		A.push(OP_LOCAL_GET, 1);
		A.push(OP_LOCAL_SET, 2);
		A.push(OP_LOCAL_GET, 1);
		A.push(OP_I32_LOAD);
		uleb128(2, A);
		uleb128(4, A);
		A.push(OP_LOCAL_SET, 1);
		A.push(OP_BR, 0); // continue walk
		A.push(OP_END);
		A.push(OP_END);
		A.push(OP_GLOBAL_GET);
		uleb128(heapGlobalIdx, A);
		A.push(OP_I32_CONST, 4, OP_I32_ADD);
		A.push(OP_LOCAL_SET, 1);
		A.push(OP_LOCAL_GET, 1);
		A.push(OP_LOCAL_GET, 0);
		A.push(OP_I32_ADD);
		A.push(OP_LOCAL_SET, 2);
		A.push(OP_LOCAL_GET, 2);
		A.push(0x3f, 0x00); // memory.size
		A.push(OP_I32_CONST, 16, OP_I32_SHL);
		A.push(0x4b); // i32.gt_u
		A.push(OP_IF, 0x40);
		A.push(OP_LOCAL_GET, 2);
		A.push(0x3f, 0x00);
		A.push(OP_I32_CONST, 16, OP_I32_SHL);
		A.push(OP_I32_SUB);
		A.push(OP_I32_CONST);
		sleb128(65535, A);
		A.push(OP_I32_ADD);
		A.push(OP_I32_CONST, 16, 0x76); // i32.shr_u
		A.push(0x40, 0x00); // memory.grow
		A.push(OP_I32_CONST, 0x7f); // -1
		A.push(OP_I32_EQ);
		A.push(OP_IF, 0x40);
		A.push(0x00); // unreachable
		A.push(OP_END);
		A.push(OP_END);
		// Grow settled — only now is the capacity-word store in bounds.
		A.push(OP_GLOBAL_GET);
		uleb128(heapGlobalIdx, A);
		A.push(OP_LOCAL_GET, 0);
		A.push(OP_I32_STORE);
		uleb128(2, A);
		uleb128(0, A);
		A.push(OP_LOCAL_GET, 2);
		A.push(OP_GLOBAL_SET);
		uleb128(heapGlobalIdx, A);
		A.push(OP_LOCAL_GET, 1);
		// __free(ptr): address-ordered insert with coalescing (next link at
		// ptr+4; the capacity word at ptr-4 stays intact). A block spans
		// [p-4, p+cap), so the block q just above is adjacent iff
		// q == p + cap + 4 — merging absorbs its header too (+4). Merging
		// both ways keeps the list short and lets monotonically growing
		// requests reuse the coalesced run instead of bumping forever.
		// Static pointers (interned literals live below heapStart) are a
		// no-op, so freeing a fresh-or-static value is always safe.
		// locals: 1=cap 2=prev 3=cur
		freeBuilder.locals.push(I32, I32);
		const F = freeBuilder.body;
		F.push(OP_LOCAL_GET, 0);
		F.push(OP_I32_CONST);
		sleb128(heapStart, F);
		F.push(0x49); // i32.lt_u
		F.push(OP_IF, 0x40, OP_RETURN, OP_END);
		F.push(OP_LOCAL_GET, 0);
		F.push(OP_I32_CONST, 4, OP_I32_SUB);
		F.push(OP_I32_LOAD);
		uleb128(2, F);
		uleb128(0, F);
		F.push(OP_LOCAL_SET, 1); // cap
		F.push(OP_I32_CONST, 0);
		F.push(OP_LOCAL_SET, 2); // prev
		F.push(OP_GLOBAL_GET);
		uleb128(freeHeadIdx, F);
		F.push(OP_LOCAL_SET, 3); // cur
		// walk to the insertion point: first node at or above p
		F.push(OP_BLOCK, 0x40);
		F.push(OP_LOOP, 0x40);
		F.push(OP_LOCAL_GET, 3);
		F.push(OP_I32_EQZ);
		F.push(OP_BR_IF, 1);
		F.push(OP_LOCAL_GET, 3);
		F.push(OP_LOCAL_GET, 0);
		F.push(0x4f); // i32.ge_u
		F.push(OP_BR_IF, 1);
		F.push(OP_LOCAL_GET, 3);
		F.push(OP_LOCAL_SET, 2);
		F.push(OP_LOCAL_GET, 3);
		F.push(OP_I32_LOAD);
		uleb128(2, F);
		uleb128(4, F);
		F.push(OP_LOCAL_SET, 3);
		F.push(OP_BR, 0);
		F.push(OP_END);
		F.push(OP_END);
		// absorb the successor when adjacent
		F.push(OP_LOCAL_GET, 3);
		F.push(OP_IF, 0x40);
		F.push(OP_LOCAL_GET, 0);
		F.push(OP_LOCAL_GET, 1);
		F.push(OP_I32_ADD);
		F.push(OP_I32_CONST, 4, OP_I32_ADD);
		F.push(OP_LOCAL_GET, 3);
		F.push(OP_I32_EQ);
		F.push(OP_IF, 0x40);
		F.push(OP_LOCAL_GET, 1);
		F.push(OP_I32_CONST, 4, OP_I32_ADD);
		F.push(OP_LOCAL_GET, 3);
		F.push(OP_I32_CONST, 4, OP_I32_SUB);
		F.push(OP_I32_LOAD);
		uleb128(2, F);
		uleb128(0, F);
		F.push(OP_I32_ADD);
		F.push(OP_LOCAL_SET, 1);
		F.push(OP_LOCAL_GET, 0);
		F.push(OP_I32_CONST, 4, OP_I32_SUB);
		F.push(OP_LOCAL_GET, 1);
		F.push(OP_I32_STORE);
		uleb128(2, F);
		uleb128(0, F);
		F.push(OP_LOCAL_GET, 3);
		F.push(OP_I32_LOAD);
		uleb128(2, F);
		uleb128(4, F);
		F.push(OP_LOCAL_SET, 3);
		F.push(OP_END);
		F.push(OP_END);
		// p.next = cur (the possibly-absorbed successor's next)
		F.push(OP_LOCAL_GET, 0);
		F.push(OP_LOCAL_GET, 3);
		F.push(OP_I32_STORE);
		uleb128(2, F);
		uleb128(4, F);
		// absorb into the predecessor when adjacent, else link after it
		F.push(OP_LOCAL_GET, 2);
		F.push(OP_IF, 0x40);
		F.push(OP_LOCAL_GET, 2);
		F.push(OP_LOCAL_GET, 2);
		F.push(OP_I32_CONST, 4, OP_I32_SUB);
		F.push(OP_I32_LOAD);
		uleb128(2, F);
		uleb128(0, F);
		F.push(OP_I32_ADD);
		F.push(OP_I32_CONST, 4, OP_I32_ADD);
		F.push(OP_LOCAL_GET, 0);
		F.push(OP_I32_EQ);
		F.push(OP_IF, 0x40);
		F.push(OP_LOCAL_GET, 2);
		F.push(OP_I32_CONST, 4, OP_I32_SUB);
		F.push(OP_LOCAL_GET, 2);
		F.push(OP_I32_CONST, 4, OP_I32_SUB);
		F.push(OP_I32_LOAD);
		uleb128(2, F);
		uleb128(0, F);
		F.push(OP_I32_CONST, 4, OP_I32_ADD);
		F.push(OP_LOCAL_GET, 1);
		F.push(OP_I32_ADD);
		F.push(OP_I32_STORE);
		uleb128(2, F);
		uleb128(0, F);
		F.push(OP_LOCAL_GET, 2);
		F.push(OP_LOCAL_GET, 3);
		F.push(OP_I32_STORE);
		uleb128(2, F);
		uleb128(4, F);
		F.push(OP_RETURN);
		F.push(OP_END);
		F.push(OP_LOCAL_GET, 2);
		F.push(OP_LOCAL_GET, 0);
		F.push(OP_I32_STORE);
		uleb128(2, F);
		uleb128(4, F);
		F.push(OP_RETURN);
		F.push(OP_END);
		F.push(OP_LOCAL_GET, 0);
		F.push(OP_GLOBAL_SET);
		uleb128(freeHeadIdx, F);
		const allocFuncIdx = baseFuncIdx + allocBuilderIdx;

		const sq = streqBuilder.body;
		sq.push(OP_LOCAL_GET, 0, OP_LOCAL_GET, 1, OP_I32_EQ);
		sq.push(OP_IF, 0x40, OP_I32_CONST, 1, OP_RETURN, OP_END);
		sq.push(OP_LOCAL_GET, 0, OP_I32_LOAD, 2, 0, OP_LOCAL_SET, 2);
		sq.push(OP_LOCAL_GET, 1, OP_I32_LOAD, 2, 0, OP_LOCAL_GET, 2, OP_I32_NE);
		sq.push(OP_IF, 0x40, OP_I32_CONST, 0, OP_RETURN, OP_END);
		sq.push(OP_I32_CONST, 0, OP_LOCAL_SET, 3);
		sq.push(OP_LOOP, 0x40);
		sq.push(OP_LOCAL_GET, 3, OP_LOCAL_GET, 2, OP_I32_GE_S);
		sq.push(OP_IF, 0x40, OP_I32_CONST, 1, OP_RETURN, OP_END);
		sq.push(OP_LOCAL_GET, 0, OP_LOCAL_GET, 3, OP_I32_ADD, 0x2d, 0, 8);
		sq.push(OP_LOCAL_GET, 1, OP_LOCAL_GET, 3, OP_I32_ADD, 0x2d, 0, 8);
		sq.push(OP_I32_NE);
		sq.push(OP_IF, 0x40, OP_I32_CONST, 0, OP_RETURN, OP_END);
		sq.push(OP_LOCAL_GET, 3, OP_I32_CONST, 1, OP_I32_ADD, OP_LOCAL_SET, 3);
		sq.push(OP_BR, 0, OP_END, 0x00);

	// Main-less builds export the entry's exported fns and run the
	// top-level inits from the wasm start section instead.
	const exportEntries: Module['exports'] = [
		{ name: 'memory', kind: EXTERNAL_MEMORY, idx: 0 },
		{ name: '__alloc', kind: EXTERNAL_FUNC, idx: allocFuncIdx },
	];
	let startIdx: number | undefined;
	if (hostExports) {
		mainBuilder.name = '__start';
		startIdx = mainFuncIdx;
		for (const def of hostExports) {
			const name = def.symbol.name;
			if (!name) continue;
			checkHostVectorSignature(def);
			const builderIdx = exportedBuilderIdx(def);
			if (builderIdx === undefined)
				throw new Error(
					`"${name}" cannot be exported to the host — generic and dispatch functions have no single wasm signature`,
				);
			exportEntries.push({
				name,
				kind: EXTERNAL_FUNC,
				idx: baseFuncIdx + builderIdx,
			});
		}
	} else {
		exportEntries.unshift({
			name: 'main',
			kind: EXTERNAL_FUNC,
			idx: mainFuncIdx,
		});
	}

	const m: Module = {
		types,
		imports,
		functions: funcBuilders.map(b => ({
			// Intern signatures only after unreachable standard functions are removed.
			typeIdx: typeIdx(b.params, b.results),
			body: b.body,
			locals: b.locals,
			name: b.name,
		})),
		globals,
		memoryPages: 1,
		memoryMaxPages: maxMemoryPages,
		exports: exportEntries,
		start: startIdx,
		datas,
	};

	return emitModule(m);
}
