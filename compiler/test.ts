import { floatAllocations, floatBenchmark, floatCases, floatIterations, floatTokens } from './test-float.js';
import { binaryBenchmark, binaryCases, binaryIterations, binaryLabels } from './test-binary.js';
import { integerBenchmark, integerCases, iterations, literals } from './test-integer.js';
import { reportUtf8, utf8Benchmark, utf8Cases, utf8Expected } from './test-utf8.js';
import { recordPipeCases, slotOwners } from './test-record-pipe.js';
import { conversionCases } from './test-conversions.js';
import { highlight as createHighlight } from './highlight.js';
import { spec } from './test-api.js';
import type { SpecApi as TestApi } from './test-api.js';
import {
	Flags as SdkFlags,
	compileLlvm,
	encodeModuleBundle,
	materializeModuleGraph,
	resourceResults,
	resolveModuleInterfaces,
	tokenize,
	uleb128,
	type Symbol as SdkSymbol,
	type AstNodeMap,
	type CompilerError,
	type NumericOperationFacts,
} from '@cxl/gbc.sdk';
import {
	decodeBundle,
	encodeBundle,
	materializeModule,
} from './bundle.js';
import { createCompiler, Program, scan } from './index.js';
import { buildStdlibBundle } from './program.js';
import { bufferView, instantiateWasm, runWasm } from './host.js';
import { childNodes } from './node.js';
import type { CompilerAstContext, Node, NodeMap } from './node.js';
import {
	BaseTypes,
	Flags,
	SymbolTable,
	type Symbol,
	type Type,
} from './symbol-table.js';
import { compileWasm, type LibraryObject } from './target-wasm.js';
import { checker } from './checker.js';
import { dispatchArms, numericConversion, numericOperation } from './semantic.js';
import lifecycle from './test-lifecycle.js';

const highlight = createHighlight();
const packagedStdlib = new Uint8Array(
	await (await fetch(new URL('./stdlib.gbm', import.meta.url))).arrayBuffer(),
);

const trailingMixedRecord = 'show = (r: [name: Int32, Int32, last: Int32]) { r.1 >> out }; main { show([name = 3, 41, last = 5]) }';

const probeOffset = 65536 - 4 * Uint32Array.BYTES_PER_ELEMENT;

function withAllocationProbe(bytes: Uint8Array, poisonBuffers = false, checkLive = false): Uint8Array {
	let pos = 8;
	function readSize() {
		let n = 0, shift = 0, byte: number;
		do {
			byte = bytes[pos++] ?? 0;
			n |= (byte & 127) << shift;
			shift += 7;
		} while (byte & 128);
		return n;
	}
	const load = (offset: number) => {
		const code = [0x41, 0, 0x28, 2];
		uleb128(probeOffset + offset, code);
		return code;
	};
	const increment = (offset: number) => {
		const code = [0x41, 0, ...load(offset), 0x41, 1, 0x6a, 0x36, 2];
		uleb128(probeOffset + offset, code);
		return code;
	};
	const failAt = 0, attempts = 4, frees = 8, firstHeapPointer = 12;
	const alloc = [
		...increment(attempts), ...load(attempts), ...load(failAt),
		0x46, 0x04, 0x40, 0x41, 0, 0x0f, 0x0b,
	];
	const liveMark = (value: number) => {
		const offset: number[] = [];
		uleb128(32768, offset);
		return [
			0x20, 0, 0x2d, 0, ...offset, 0x41, value, 0x46, 0x04, 0x40, 0, 0x0b,
			0x20, 0, 0x41, value, 0x3a, 0, ...offset,
		];
	};
	const free = [
		...(poisonBuffers ? [0, 4, 8].flatMap(offset =>
			[0x20, 0, 0x41, 0, 0x36, 2, offset]) : []),
		0x20, 0, ...load(firstHeapPointer), 0x4f, 0x04, 0x40, ...increment(frees),
		...(checkLive ? liveMark(0) : []), 0x0b,
	];
	let allocatorIndex = 0;
	while (pos < bytes.length) {
		const id = bytes[pos++] ?? 0;
		const start = pos;
		const size = readSize();
		const end = pos + size;
		if (checkLive && id === 3) {
			const count = readSize();
			const functions: number[] = [];
			uleb128(count + 1, functions);
			functions.push(...bytes.subarray(pos, end));
			uleb128(readSize(), functions);
			allocatorIndex = count + WebAssembly.Module.imports(new WebAssembly.Module(bytes)).filter(i => i.kind === 'function').length;
			const header = [...bytes.subarray(0, start)];
			uleb128(functions.length, header);
			bytes = Uint8Array.from([...header, ...functions, ...bytes.subarray(end)]);
			pos = header.length + functions.length;
			continue;
		}
		if (id !== 10) {
			pos = end;
			continue;
		}
		const code: number[] = [];
		uleb128(readSize() + Number(checkLive), code);
		let original: Uint8Array | undefined;
		const streq: number[] = [];
		for (const prefix of [alloc, streq, free]) {
			const length = readSize();
			const body = pos;
			for (let groups = readSize(); groups; groups--) {
				readSize();
				pos++;
			}
			if (checkLive && prefix === alloc) {
				original = bytes.subarray(body, body + length);
				const wrapper = [0, ...alloc, 0x20, 0, 0x10];
				uleb128(allocatorIndex, wrapper);
				wrapper.push(0x22, 0, ...liveMark(1), 0x0b);
				uleb128(wrapper.length, code);
				code.push(...wrapper);
				pos = body + length;
				continue;
			}
			uleb128(length + prefix.length, code);
			code.push(...bytes.subarray(body, pos), ...prefix, ...bytes.subarray(pos, body + length));
			pos = body + length;
		}
		const result = [...bytes.subarray(0, start)];
		const extra: number[] = [];
		if (original) {
			uleb128(original.length, extra);
			extra.push(...original);
		}
		uleb128(code.length + end - pos + extra.length, result);
		return Uint8Array.from([...result, ...code, ...bytes.subarray(pos, end), ...extra, ...bytes.subarray(end)]);
	}
	throw new Error('Missing Wasm code section');
}

function snapshotGraph(root: object): () => string[] {
	const objects = new Map<object, { path: string; properties: Record<PropertyKey, PropertyDescriptor>; entries?: unknown[] }>();
	function visit(value: unknown, path: string): void {
		if (!value || typeof value !== 'object' || objects.has(value)) return;
		const properties = Object.getOwnPropertyDescriptors(value) as Record<PropertyKey, PropertyDescriptor>;
		const entries = value instanceof Map ? [...value].flat() : value instanceof Set ? [...value] : undefined;
		objects.set(value, { path, properties, entries });
		for (const key of Reflect.ownKeys(properties)) visit(properties[key]?.value, `${path}.${String(key)}`);
		entries?.forEach((entry, index) => visit(entry, `${path}[${index}]`));
	}
	visit(root, 'ast');
	return () => {
		const changed: string[] = [];
		for (const [value, saved] of objects) {
			const current = Object.getOwnPropertyDescriptors(value) as Record<PropertyKey, PropertyDescriptor>;
			const keys = Reflect.ownKeys(saved.properties);
			if (Reflect.ownKeys(current).length !== keys.length) changed.push(saved.path);
			for (const key of keys) {
				const before = saved.properties[key];
				const after = current[key];
				if (!after || !before || !Object.is(before.value, after.value) || before.get !== after.get || before.set !== after.set || before.writable !== after.writable || before.configurable !== after.configurable || before.enumerable !== after.enumerable)
					changed.push(`${saved.path}.${String(key)}`);
			}
			const entries = value instanceof Map ? [...value].flat() : value instanceof Set ? [...value] : undefined;
			if (entries?.length !== saved.entries?.length || entries?.some((entry, index) => entry !== saved.entries?.[index])) changed.push(`${saved.path}.entries`);
		}
		return changed;
	};
}

declare const WebAssembly: {
	validate: (bytes: Uint8Array) => boolean;
	Instance: new (module: unknown, imports: object) => { exports: { main(): void } };
	Module: {
		new (bytes: Uint8Array): unknown;
		imports(module: unknown): { module: string; name: string; kind: string }[];
	};
};

function runBorrowedCall(a: TestApi, src: string, options?: { debug: boolean }) {
	const result = Program(options).compile(src);
	a.equalValues(result.errors, []);
	a.assert(result.bytes);
	a.ok(WebAssembly.validate(result.bytes));
	const output: string[] = [];
	const runtime = runWasm(result.bytes, text => output.push(text));
	a.equal(runtime.exitCode, 0);
	a.ok(runtime.pages <= 3);
	return output;
}

function checkBorrowedCall(a: TestApi, src: string, expected: string[]) {
	a.equalValues(runBorrowedCall(a, src), expected);
}

const borrowingUnionResults = spec('Borrowing arguments for owned union results', s => {
	const buffer = (elem: string, arm: string) => [
		`Buffer<${elem}>`, arm, `Buffer<${elem}>(256)`, 'capacity(x)', '25600000', '25600000', '25600000',
	] as const;
	for (const [type, arm, make, measure, borrowed, fresh, mixed] of [
		buffer('Int32', 'String'),
		buffer('Bool', 'String'),
		buffer('String', 'String'),
		buffer('Int32', 'Bool'),
		buffer('Bool', 'Bool'),
		['String', 'String', "'v${i}'", 'length(x)', '200000', '588890', '394445'],
		['Point', 'String', '[ x = 5 ]', 'x.x', '500000', '500000', '500000'],
	] as const) {
		const fallback = arm === 'Bool' ? 'false' : "'empty'";
		for (const [choice, expected] of [
			['b', borrowed],
			['make(i)', fresh],
			['i % 2 == 0 ? b : make(i)', mixed],
			['i % 2 == 0 ? make(i) : b', mixed],
		] as const) {
			s.test(`${type} to owned Int32 | ${arm} bounds memory for ${choice}`, (a: TestApi) => {
				checkBorrowedCall(a, `type Point = [ x: Int32 ];
make = (i: Int32): own ${type} { ${make} };
wrap = (x: ${type}): own Int32 | ${arm} { ${measure} > 0 ? ${measure} : ${fallback} };
spin = (i: Int32, total: Int32, b: ${type}): Int32 {
	i >= 100000 ? total : spin(i + 1, total + (wrap(${choice}) >> Int32 { $ } | ${arm} { 0 }), b)
};
main { spin(0, 0, make(1)) >> out }`, [expected]);
			});
		}

		if (type !== 'String' && type !== 'Point') continue;
		const string = type === 'String';
		s.test(`owned union call evaluates once and preserves string and borrowed ${type}`, (a: TestApi) => {
			checkBorrowedCall(a, `type Point = [ x: Int32 ];
make = (i: Int32): own ${type} { ${string ? make : '[ x = i ]'} };
wrap = (x: ${type}): own Int32 | String { ${measure} == 0 ? 0 : 'size \${${measure}}' };
mark = (i: Int32): Int32 { i >> out; next i };
check = (b: ${type}, i: Int32) {
	r = wrap(mark(i) == 0 ? b : make(mark(55)));
	other = make(9);
	r >> Int32 { $ >> out } | String { $ >> out };
	${string ? 'b' : 'b.x'} >> out;
	${string ? 'other' : 'other.x'} >> out
};
main { b = make(4); check(b, 0); check(b, 1) }`, string
				? ['0', 'size 2', 'v4', 'v9', '1', '55', 'size 3', 'v4', 'v9']
				: ['0', 'size 4', '4', '9', '1', '55', 'size 55', '4', '9']);
		});
	}

	for (const elem of ['Int32', 'String']) {
		const [value, other] = elem === 'String' ? ["'7'", "'9'"] : ['7', '9'];
		s.test(`Buffer<${elem}> owned union call evaluates once and preserves string and borrowed buffer`, (a: TestApi) => {
			const result = Program().compile(`wrap = (x: Buffer<${elem}>): own Int32 | String {
	capacity(x) == 0 ? 0 : 'size \${capacity(x)}'
};
mark = (i: Int32): Int32 { i >> out; next i };
check = (b: Buffer<${elem}>, i: Int32) {
	r = wrap(mark(i) == 0 ? b : Buffer<${elem}>(mark(5)));
	other = Buffer<${elem}>(4);
	set(other, 0, ${other});
	r >> Int32 { $ >> out } | String { $ >> out };
	get(b, 0) >> out
};
main { b = Buffer<${elem}>(4); set(b, 0, ${value}); check(b, 0); check(b, 1) }`);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			a.ok(WebAssembly.validate(result.bytes));
			const output: string[] = [];
			const runtime = runWasm(result.bytes, text => output.push(text));
			a.equal(runtime.exitCode, 0);
			a.equalValues(output, ['0', 'size 4', '7', '1', '5', 'size 5', '7']);
		});
	}
});

const borrowingBufferResults = spec('Borrowing calls returning owned buffers', s => {
	const bufferType = (elem: string) => elem.endsWith('>') ? `Buffer<${elem} >` : `Buffer<${elem}>`;
	for (const [type, elem] of [
		['Buffer<Int32>', 'Int32'],
		['String', 'Int32'],
		['Buffer<Int32>', 'Bool'],
		['Buffer<Int32>', 'Int32 | String'],
		['Buffer<Int32>', 'Int32 | Bool'],
		['Buffer<Int32>', 'Buffer<Int32>'],
		['Buffer<Int32>', 'Uint8'],
		['Buffer<Int32>', 'Float32'],
		['Buffer<Int32>', 'Int64'],
		['Buffer<Int32>', 'Float64'],
	] as const) {
		const buffer = type === 'Buffer<Int32>';
		const args = ['i % 2 == 0 ? b : make(i)', 'i % 2 == 0 ? make(i) : b'];
		const resultType = bufferType(elem);
		if (elem === 'Bool' || elem === 'Buffer<Int32>') args.push('b', 'make(i)');
		for (const choice of args) {
			s.test(`borrowing own Buffer<${elem}> call bounds memory for ${type}: ${choice}`, (a: TestApi) => {
				const result = Program().compile(`make = (i: Int32): own ${type} { ${buffer ? 'Buffer<Int32>(256)' : "'v${i}'"} };
wrap = (x: ${type}): own ${resultType} { ${resultType}(${buffer ? 'capacity' : 'length'}(x)) };
spin = (i: Int32, total: Int32, b: ${type}): Int32 {
	i >= 100000 ? total : spin(i + 1, total + capacity(wrap(${choice})), b)
};
main { spin(0, 0, make(1)) >> out }`);
				a.equalValues(result.errors, []);
				a.assert(result.bytes);
				a.ok(WebAssembly.validate(result.bytes));
				const output: string[] = [];
				const runtime = runWasm(result.bytes, text => output.push(text));
				a.equal(runtime.exitCode, 0);
				a.equalValues(output, [buffer ? '25600000' : '394445']);
				a.ok(runtime.pages <= 3);
			});
		}
	}

	for (const elem of ['Int32 | String', 'Int32 | Bool']) {
		s.test(`borrowing own Buffer<${elem}> call evaluates the choice once and preserves both buffers`, (a: TestApi) => {
			checkBorrowedCall(a, `mark = (i: Int32): Int32 { i >> out; next i };
wrap = (x: Buffer<Int32>): own Buffer<${elem}> { Buffer<${elem}>(capacity(x)) };
check = (b: Buffer<Int32>, i: Int32) {
	r = wrap(mark(i) == 0 ? b : Buffer<Int32>(mark(5)));
	other = Buffer<Int32>(4);
	set(other, 0, 9);
	capacity(r) >> out;
	get(b, 0) >> out
};
main { b = Buffer<Int32>(4); set(b, 0, 7); check(b, 0); check(b, 1) }`, ['0', '4', '7', '1', '5', '5', '7']);
		});
	}

	for (const field of [undefined, 'Int32', 'String']) {
		const elem = field ? 'Item' : 'String';
		const value = field === 'Int32' ? 'capacity(x)' : "'n${capacity(x)}'";
		const wrap = `${field ? `type Item = [value: ${field}];` : ''}
wrap = (x: Buffer<Int32>): own Buffer<${elem}> {
	s = Buffer<${elem}>(1);
	set(s, 0, ${field ? `[value = ${value}]` : value});
	next s
};`;
		const access = field ? 'get(s, 0).value' : 'get(s, 0)';
		const label = field ? `[value: ${field}]` : elem;
		for (const arg of ['b', 'make(i)', 'i % 2 == 0 ? b : make(i)', 'i % 2 == 0 ? make(i) : b']) {
			s.test(`borrowing own Buffer<${label}> call bounds memory for ${arg}`, (a: TestApi) => {
				const result = Program().compile(`${wrap}
make = (i: Int32): own Buffer<Int32> { Buffer<Int32>(256) };
read = (s: Buffer<${elem}>): Int32 { ${field === 'Int32' ? access : `length(${access})`} };
spin = (i: Int32, total: Int32, b: Buffer<Int32>): Int32 {
	i >= 100000 ? total : spin(i + 1, total + read(wrap(${arg})), b)
};
main { spin(0, 0, make(1)) >> out }`);
				a.equalValues(result.errors, []);
				a.assert(result.bytes);
				a.ok(WebAssembly.validate(result.bytes));
				const output: string[] = [];
				const runtime = runWasm(result.bytes, text => output.push(text));
				a.equal(runtime.exitCode, 0);
				a.equalValues(output, [field === 'Int32' ? '25600000' : '400000']);
				a.ok(runtime.pages <= 3);
			});
		}

		if (!field) continue;
		s.test(`borrowing own Buffer<${label}> call evaluates the choice once and preserves both buffers`, (a: TestApi) => {
			const result = Program().compile(`${wrap}
mark = (i: Int32): Int32 { i >> out; next i };
check = (b: Buffer<Int32>, i: Int32) {
	r = wrap(mark(i) == 0 ? b : Buffer<Int32>(mark(5)));
	other = Buffer<Int32>(4);
	set(other, 0, 9);
	get(r, 0).value >> out;
	get(b, 0) >> out
};
main { b = Buffer<Int32>(4); set(b, 0, 7); check(b, 0); check(b, 1) }`);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			a.ok(WebAssembly.validate(result.bytes));
			const output: string[] = [];
			const runtime = runWasm(result.bytes, text => output.push(text));
			a.equal(runtime.exitCode, 0);
			const prefix = field === 'String' ? 'n' : '';
			a.equalValues(output, ['0', prefix + '4', '7', '1', '5', prefix + '5', '7']);
		});
	}

	for (const elem of ['Int32', 'Float32', 'String', 'Bool', 'Buffer<Int32>']) {
		const nested = elem === 'Buffer<Int32>';
		const resultType = bufferType(elem);
		const value = nested ? 'Buffer<Int32>(capacity(x))' : elem === 'Bool' ? 'capacity(x) == 4' :
			elem === 'String' ? "'${capacity(x)}'" : `${elem}(capacity(x))`;
		s.test(`borrowing own Buffer<${elem}> call evaluates the choice once and preserves both buffers`, (a: TestApi) => {
			const result = Program().compile(`mark = (i: Int32): Int32 { i >> out; next i };
wrap = (x: Buffer<Int32>): own ${resultType} {
	r = ${resultType}(4);
	set(r, 0, ${value});
	next r
};
check = (b: Buffer<Int32>, i: Int32) {
	r = wrap(mark(i) == 0 ? b : Buffer<Int32>(mark(5)));
	other = Buffer<Int32>(4);
	set(other, 0, 9);
	${nested ? 'capacity(get(r, 0))' : 'get(r, 0)'} >> out;
	get(b, 0) >> out
};
main { b = Buffer<Int32>(4); set(b, 0, 7); check(b, 0); check(b, 1) }`);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			a.ok(WebAssembly.validate(result.bytes));
			const output: string[] = [];
			const runtime = runWasm(result.bytes, text => output.push(text));
			a.equal(runtime.exitCode, 0);
			a.equalValues(output, ['0', elem === 'Bool' ? 'true' : '4', '7', '1', '5', elem === 'Bool' ? 'false' : '5', '7']);
		});
	}
});

const borrowingRecordResults = (
	field: string, value = '', access = '', expectedLabel = '', nestedSum?: string,
) => spec(
	`Borrowing calls returning owned ${field ? field + '-field' : 'scalar'} records`, s => {
	const label = field ? `, label = ${value}` : '';
	const readLabel = field ? `${access} >> out;` : '';
	const labels = field ? [expectedLabel] : [];
	const size = `type Point = [ x: Int32 ];
type Size = [ n: Int32${field ? `, label: ${field}` : ''} ];`;

	for (const [type, make, measure, borrowed, fresh, mixed] of [
		['Buffer<Int32>', 'Buffer<Int32>(256)', 'capacity(x)', '25600000', '25600000', '25600000'],
		['String', "'v${i}'", 'length(x)', '200000', '588890', '394445'],
		['Point', '[ x = 5 ]', 'x.x', '500000', '500000', '500000'],
	] as const) {
		if (nestedSum && type !== 'Buffer<Int32>') continue;
		const wrap = `${size}
wrap = (x: ${type}): own Size { [ n = ${measure}${label} ] };`;
		for (const [arg, expected] of [
			['b', borrowed],
			['make(i)', fresh],
			['i % 2 == 0 ? b : make(i)', mixed],
			['i % 2 == 0 ? make(i) : b', mixed],
		] as const) {
			s.test(`owned record call bounds ${type} memory: ${arg}`, (a: TestApi) => {
				checkBorrowedCall(a, `${wrap}
make = (i: Int32): own ${type} { ${make} };
read = (r: Size): Int32 { r.n${nestedSum ? ` + ${access}` : ''} };
spin = (i: Int32, total: Int32, b: ${type}): Int32 {
	i >= 100000 ? total : spin(i + 1, total + read(wrap(${arg})), b)
};
main { spin(0, 0, make(1)) >> out }`, [nestedSum ?? expected]);
			});
		}

		if (type === 'Buffer<Int32>') continue;
		const string = type === 'String';
		s.test(`owned record call evaluates once and preserves the record and borrowed ${type}`, (a: TestApi) => {
			checkBorrowedCall(a, `${wrap}
make = (i: Int32): own ${type} { ${string ? make : '[ x = i ]'} };
mark = (i: Int32): Int32 { i >> out; next i };
check = (b: ${type}, i: Int32) {
	r = wrap(mark(i) == 0 ? b : make(mark(55)));
	other = make(9);
	r.n >> out;
	${readLabel}
	${string ? 'b' : 'b.x'} >> out;
	${string ? 'other' : 'other.x'} >> out
};
main { b = make(4); check(b, 0); check(b, 1) }`, string
				? ['0', '2', ...labels, 'v4', 'v9', '1', '55', '3', ...labels, 'v4', 'v9']
				: ['0', '4', ...labels, '4', '9', '1', '55', '55', ...labels, '4', '9']);
		});
	}

	s.test('owned record call evaluates once and preserves the record and borrowed Buffer', (a: TestApi) => {
		checkBorrowedCall(a, `${size}
wrap = (x: Buffer<Int32>): own Size { [ n = capacity(x)${label} ] };
mark = (i: Int32): Int32 { i >> out; next i };
check = (b: Buffer<Int32>, i: Int32) {
	r = wrap(mark(i) == 0 ? b : Buffer<Int32>(mark(5)));
	other = Buffer<Int32>(4);
	set(other, 0, 9);
	r.n >> out;
	${readLabel}
	get(b, 0) >> out
};
main { b = Buffer<Int32>(4); set(b, 0, 7); check(b, 0); check(b, 1) }`, ['0', '4', ...labels, '7', '1', '5', '5', ...labels, '7']);
	});
});

const borrowingUnionInputs = spec('Borrowing union arguments', s => {
	s.test('projected record fields unpack both union arms into the declared layout', (a: TestApi) => {
		checkBorrowedCall(a, `type Tag = [ id: Int32 ];
type Point = [ x: Int32 ];
type Wide = Tag & Point;
type Item = [ value: Point ];
makeWide = (): own Wide { [ id = 3, x = 7 ] };
makePoint = (): own Point { [ x = 9 ] };
choose = (n: Int32): own Point | Wide { n > 0 ? makeWide() : makePoint() };
read = (x: Int32 | Item): Int32 { x >> Int32 { $ } | Item { $.value.x } };
main {
	read([ value = choose(1) ]) >> out;
	read([ value = choose(0) ]) >> out
}`, ['7', '9']);
	});

	s.test('projected union fields adjust composed record payloads', (a: TestApi) => {
		checkBorrowedCall(a, `type Tag = [ id: Int32 ];
type Point = [ x: Int32 ];
type Wide = Tag & Point;
type Item = [ value: Int32 | Point ];
makeWide = (): own Wide { [ id = 3, x = 7 ] };
choose = (n: Int32): own Int32 | Wide { n > 0 ? makeWide() : 42 };
read = (x: Int32 | Item): Int32 { x >> Int32 { $ } | Item { $.value >> Int32 { $ } | Point { $.x } } };
main {
	read([ value = makeWide() ]) >> out;
	read([ value = choose(1) ]) >> out;
	read([ value = choose(0) ]) >> out
}`, ['7', '7', '42']);
	});

	s.test('projected union fields use the full vector payload width', (a: TestApi) => {
		checkBorrowedCall(a, `type Item = [ value: Int32 | Vector<Float32> ];
read = (x: Int32 | Item): Int32 { x >> Int32 { $ } | Item { $.value >> Int32 { $ } | Vector<Float32> { 0 } } };
main { read([ value = 7 ]) >> out }`, ['7']);
	});

	s.test('nested projected union dispatch returns a scalar constructor without a tag', (a: TestApi) => {
		checkBorrowedCall(a, `type Item = [ value: Int32 | String ];
read = (x: Int32 | Item): Int32 { x >> Int32 { $ } | Item { $.value >> Int32 { $ } | String { Int32(0) } } };
main { read([ value = 7 ]) >> out; read([ value = 'foo' ]) >> out }`, ['7', '0']);
	});

	for (const float of ['Float64', 'Float32']) {
		s.test(`nested dispatch preserves specialized ${float} inputs`, (a: TestApi) => {
			const zero = float === 'Float64' ? '0.0' : 'Float32(0)';
			const dispatch = `x >> ${float} { $ } | Item { $.value >> ${float} { $ } | String { ${zero} } }`;
			checkBorrowedCall(a, `type Item = [ value: ${float} | String ];
read = (x: ${float} | Item): ${float} { ${dispatch} };
increment = (x: ${float} | Item): ${float} { (${dispatch}) + ${float}(1) };
main {
	read([ value = 'foo' ]) >> out;
	read([ value = ${float}(2.5) ]) >> out;
	read(${float}(3.5)) >> out;
	increment([ value = 'foo' ]) >> out
}`, float === 'Float64' ? ['0.0', '2.5', '3.5', '1.0'] : ['0', '2.5', '3.5', '1']);
		});
	}

	s.test('direct union calls tag projected union fields', (a: TestApi) => {
		checkBorrowedCall(a, `type Item = [ value: Int32 | String ];
read = (x: Int32 | Item): Int32 { x >> Int32 { $ } | Item { $.value >> Int32 { $ } | String { length($) } } };
main { read([ value = 7, extra = 999 ]) >> out; read([ value = 'foo', extra = 999 ]) >> out }`, ['7', '3']);
	});

	s.test('direct union calls project error literals before stamping in either argument order', (a: TestApi) => {
		checkBorrowedCall(a, `type Point = [ x: Int32, y: Int32 ];
type Fail = Error & [ p: Point ];
read = (x: Int32 | Fail, n: Int32): Int32 { x >> Int32 { $ } | Fail { $.p.x + n } };
main { read([ p = [ y = 3, x = 7 ] ], 1) >> out; read(n = 2, x = [ p = [ y = 3, x = 7 ] ]) >> out }`, ['8', '9']);
	});

	s.test('direct union calls project nested record fields by name', (a: TestApi) => {
		checkBorrowedCall(a, `type Point = [ x: Int32, y: Int32 ];
type Item = [ p: Point ];
read = (x: Int32 | Item): Int32 { x >> Int32 { $ } | Item { $.p.x } };
main { read([ p = [ y = 3, x = 7 ] ]) >> out }`, ['7']);
	});

	s.test('direct union calls initialize a projected error trace', (a: TestApi) => {
		checkBorrowedCall(a, `type Fail = Error & [ code: Int32 ];
read = (x: Int32 | Fail): Int32 { x >> Int32 { $ } | Fail { length(String($)) + $.code } };
main { r = [ code = 7 ]; read(r) >> out; r.code >> out }`, ['21', '7']);
	});

	for (const overload of ['', ' | (v: Int32): Int32 { v }']) {
		s.test(`union arms forward records to score${overload}`, (a: TestApi) => {
			checkBorrowedCall(a, `type Item = [ n: Int32, k: Int32 ];
score = (v: Item): Int32 { v.n * 10 + v.k }${overload};
read = (x: Int32 | Item): Int32 { x >> Int32 { $ } | Item { score($) } };
main {
	r = [ extra = 3, n = 7, k = 100 ];
	read(r) >> out;
	read([ k = 100, n = 7, extra = 3 ]) >> out;
	r.n >> out
}`, ['170', '170', '7']);
		});
	}

	for (const union of ['Int32 | Item', 'Item | Int32']) {
		for (const local of ['make()', '[ n = 7 ]', '[ extra = 3, n = 7 ]']) {
			s.test(`direct ${union} calls dispatch literals and preserve ${local}`, (a: TestApi) => {
				checkBorrowedCall(a, `type Item = [ n: Int32 ];
${local === 'make()' ? 'make = (): own Item { [ n = 7 ] };' : ''}
read = (x: ${union}): Int32 { x >> Int32 { $ } | Item { $.n + 100 } };
main {
	r = ${local};
	r.n >> out;
	read(r) >> out;
	read([ n = 7 ]) >> out;
	read(42) >> out;
	r.n >> out
}`, ['7', '107', '107', '42', '7']);
			});
		}
	}

	for (const arg of ['n == 0 ? b : n', 'n != 0 ? n : b', 'n < 0 ? b : (n == 0 ? b : n)', '1 == 0 ? n : (n == 0 ? b : n)']) {
		s.test(`inline union argument ${arg} preserves borrowed strings`, (a: TestApi) => {
			checkBorrowedCall(a, `spin = (b: Int32 | String, i: Int32): Int32 {
	i == 0 ? (b >> Int32 { $ } | String { length($) }) : spin(b, i - 1)
};
check = (b: String, n: Int32) {
	spin(${arg}, 10) >> out;
	b >> out
};
main { spin('abc', 10) >> out; check('v42', 0); check('v42', 7) }`, ['3', '3', 'v42', '7', 'v42']);
		});
	}
	s.test('self-tail calls swap borrowed tagged unions without growing the stack', (a: TestApi) => {
		checkBorrowedCall(a, `spin = (a: Int32 | String, b: Int32 | String, i: Int32): Int32 {
	i == 0 ? (a >> Int32 { $ } | String { length($) }) : spin(b, a, i - 1)
};
make = (n: Int32): own Int32 | String { n == 42 ? 'v\${n}' : n };
check = (depth: Int32) {
	a = make(7);
	b = make(42);
	spin(a, b, depth) >> out;
	a >> Int32 { $ >> out } | String { $ >> out };
	b >> Int32 { $ >> out } | String { $ >> out }
};
main { check(100000); check(100001) }`, ['7', '7', 'v42', '3', '7', 'v42']);
	});
	s.test('self-tail swaps match separately declared buffer union members', (a: TestApi) => {
		checkBorrowedCall(a, `spin = (a: Buffer<Int32> | String, b: Buffer<Int32> | String, i: Int32): Int32 {
	i == 0 ? (a >> Buffer<Int32> { capacity($) } | String { length($) }) : spin(b, a, i - 1)
};
make = (n: Int32): own Buffer<Int32> | String { n > 0 ? Buffer<Int32>(n) : 'abc' };
main {
	a = make(7);
	b = make(0);
	spin(a, b, 100001) >> out;
	a >> Buffer<Int32> { capacity($) >> out } | String { $ >> out }
}`, ['3', '7']);
	});
	s.test('self-tail calls forward borrowed String and tagged union inputs', (a: TestApi) => {
		checkBorrowedCall(a, `spin = (b: Int32 | String, i: Int32): Int32 {
	i == 0 ? (b >> Int32 { $ } | String { length($) }) : spin(b, i - 1)
};
make = (n: Int32): own Int32 | String { n == 42 ? 'v\${n}' : n };
check = (n: Int32) {
	b = make(n);
	spin(b, 100000) >> out;
	b >> Int32 { $ >> out } | String { $ >> out }
};
main {
	spin('abc', 100000) >> out;
	check(42);
	check(7)
}`, ['3', '3', 'v42', '7', '7']);
	});
	for (const [type, value, measure, size] of [
		['String', "'${n}'", 'length(s)', 1],
		['Buffer<Int32>', 'Buffer<Int32>(n)', 'capacity(s)', 4],
	] as const) {
		s.test(`self-tail calls forward a union alongside borrowed ${type}`, (a: TestApi) => {
			checkBorrowedCall(a, `spin = (b: Int32 | String, i: Int32, s: ${type}): Int32 {
	i == 0 ? (b >> Int32 { $ } | String { length($) + ${measure} }) : spin(b, i - 1, s)
};
check = (n: Int32) {
	b = 'ab\${n}';
	s = ${value};
	spin(b, 100000, s) >> out;
	b >> out;
	${measure} >> out
};
main { check(4) }`, [String(3 + size), 'ab4', String(size)]);
		});
	}
	for (const debug of [false, true]) {
		for (const call of ['read(r)', 'r >> read']) {
			s.test(`scalar pipeline preserves borrowed labels for ${call} (debug=${debug})`, (a: TestApi) => {
				const source = `read = (p: [x: Int32, y: Int32, z: Int32]): Int32 { p.x };
forward = (r: [z: Int32, y: Int32, x: Int32]): Int32 { ${call} };`;
				const main = 'main { forward([z = 1, y = 7, x = 42]) >> out }';
				for (const src of [source, source.replace('x: Int32, y: Int32, z', 'z: Int32, y: Int32, x')])
					a.equalValues(runBorrowedCall(a, src + main, { debug }), ['42']);
				const bad = Program({ debug }).compile(source.replace('x: Int32', 'x: String').replace('p.x', 'length(p.x)') + main);
				a.ok(bad.errors.length > 0);
				a.equal(bad.bytes, undefined);
				a.equalValues(runBorrowedCall(a, source + `main {
	s = [z = 1, y = 7, x = 42];
	loop >> (i: Int32) {
		i >= 100000 ? break;
		forward(s) >> (v: Int32) { v != 42 ? v >> out }
	};
	s.z >> out; s.x >> out
}`, { debug }), ['1', '42']);
			});
		}
		s.test(`Point arguments preserve field labels across ownership modes (debug=${debug})`, (a: TestApi) => {
			for (const ownership of ['own ', '']) {
				const show = `type Point = [x: Int32, y: Int32];
show = (p: ${ownership}Point) { p.x >> out; p.y >> out };`;
				for (const point of ['[y = 7, x = 42]', '[x = 42, y = 7]'])
					for (const call of [`r = ${point}; show(r)`, `show(${point})`])
						a.equalValues(runBorrowedCall(a, `${show} main { ${call} }`, { debug }), ['42', '7']);
			}
		});
		s.test(`tail transfers keep reordered borrowed arguments live (debug=${debug})`, (a: TestApi) => {
			for (const call of ['read(r)', 'r >> read']) {
				const src = `read = (p: [x: Int32, y: Int32, z: Int32]): Int32 { p.x >> out; next p.y };
forward = (r: [z: Int32, y: Int32, x: Int32]): Int32 { r.z >> out; next ${call} };
main { s = [z = 1, y = 7, x = 42]; forward(s) >> out; s.y >> out }`;
				a.equalValues(runBorrowedCall(a, src, { debug }), ['1', '42', '7', '7']);
			}
		});
		s.test(`top-level conditional record constants check both arms (debug=${debug})`, (a: TestApi) => {
			for (const use of ['show(v)', 'alias=v; show(alias)', 'v >> show', 'show(Point(v))']) {
				const compile = (arms: string) => Program({ debug }).compile(`flag=():Bool { false };
v=flag() ? ${arms};
type Point=[x:Int32,y:Int32];
show=(a:Point) { a.y >> out };
main { ${use} }`);
				const good = '[x=1,y=2]';
				const bad = '[x=1,y=true]';
				for (const arms of [`${good} : ${bad}`, `${bad} : ${good}`]) {
					const result = compile(arms);
					a.ok(result.errors.some(e => e.message.includes(use === 'v >> show' ? 'pipe stage does not consume' : 'not assignable')));
					a.equal(result.bytes, undefined);
				}
				a.ok(compile(`${good} : [x=1,y=7]`).bytes);
			}
		});
		s.test(`exported conditional records check both arms through module access (debug=${debug})`, (a: TestApi) => {
			const compile = (arms: string, target?: 'llvm') => Program({ debug, sys: {
				readFile: path => path === '/main.gb' ? `m=@.lib;
type Point=[x:Int32,y:Int32];
show=(a:Point) { a.y >> out };
main { show(m.v) }` : `flag=():Bool { false }; export v=flag() ? ${arms};`,
				readBytes: () => new Uint8Array(),
			} }).compileFile('/main.gb', { target });
			for (const arms of ['[x=1,y=2] : [x=1,y=true]', '[x=1,y=true] : [x=1,y=2]']) {
				const result = compile(arms);
				a.ok(result.errors.some(e => e.message.includes('not assignable to parameter of type "Point"')));
				a.equal(result.bytes, undefined);
			}
			a.ok(compile('[x=1,y=2] : [x=1,y=7]', 'llvm').ir);
		});
		s.test(`imported generic calls check top-level conditional records (debug=${debug})`, (a: TestApi) => {
			const compile = (arms: string) => Program({ debug, sys: {
				readFile: path => path === '/main.gb' ? 'm=@.lib; main { m.check(1) }' :
					`flag=():Bool { false };
v=flag() ? ${arms};
type Point=[x:Int32,y:Int32];
show=(a:Point,n:Int32) { a.y >> out; n >> out };
export check=<T>(n:T) { show(v,n) };`,
				readBytes: () => new Uint8Array(),
			} }).compileFile('/main.gb');
			for (const arms of ['[x=1,y=2] : [x=1,y=true]', '[x=1,y=true] : [x=1,y=2]']) {
				const result = compile(arms);
				a.ok(result.errors.some(e => e.message.includes('not assignable to parameter of type "Point"')));
				a.equal(result.bytes, undefined);
			}
			a.ok(compile('[x=1,y=2] : [x=1,y=7]').bytes);
		});
		s.test(`imported generic conditional locals use specialized fields (debug=${debug})`, (a: TestApi) => {
			const compile = (value: string) => Program({ debug, sys: {
				readFile: path => path === '/main.gb' ? `m=@.lib; main { m.check(false,${value}) }` :
					`type Point=[x:Int32,y:Int32];
show=(a:Point) { a.y >> out };
export check=<T>(flag:Bool,n:T) { v=flag ? [x=1,y=2] : [x=1,y=n]; show(v) };`,
				readBytes: () => new Uint8Array(),
			} }).compileFile('/main.gb');
			const bad = compile('true');
			a.ok(bad.errors.some(e => e.message.includes('not assignable to parameter')));
			a.equal(bad.bytes, undefined);
			a.ok(compile('7').bytes);
		});
		s.test(`inferred conditional records check both arms (debug=${debug})`, (a: TestApi) => {
			for (const use of ['show(v)', 'alias=v; show(alias)', 'w=flag ? [x=1,y=2] : v; show(w)', 'v >> show', 'show(Point(v))']) {
				for (const generic of [false, true]) {
					const source = (arms: string, value: string) => `type Point=[x:Int32,y:Int32];
show=(a:Point) { a.y >> out };
test=${generic ? '<T>(flag:Bool,n:T)' : '(flag:Bool)'} { v=flag ? ${arms}; ${use} };
main { test(true${generic ? ',' + value : ''}); test(false${generic ? ',' + value : ''}) }`;
					const good = '[x=1,y=2]';
					const other = (y: string) => `[x=1,y=${generic ? 'n' : y}]`;
					const bad = other('true');
					for (const arms of [`${good} : ${bad}`, `${bad} : ${good}`]) {
						const result = Program({ debug }).compile(source(arms, 'true'));
						a.ok(result.errors.some(e => e.message.includes(use === 'v >> show' ? 'pipe stage does not consume' : 'not assignable')));
						a.equal(result.bytes, undefined);
					}
					a.equalValues(runBorrowedCall(a, source(`${good} : ${other('7')}`, '7'), { debug }), ['2', '7']);
				}
			}
		});
		s.test(`conditional record pipeline inputs check both arms (debug=${debug})`, (a: TestApi) => {
			for (const generic of [false, true]) {
				const source = (arms: string, value: string, pipe: boolean) => `type Point=[x:Int32,y:Int32];
show=(a:Point) { a.y >> out };
test=${generic ? '<T>(flag:Bool,v:T)' : '(flag:Bool)'} {
	${pipe ? `(flag ? ${arms}) >> show` : `show(flag ? ${arms})`}
};
main { test(true${generic ? ',' + value : ''}); test(false${generic ? ',' + value : ''}) }`;
				const good = '[x=1,y=2]';
				const bad = generic ? '[x=1,y=v]' : '[x=1,y=true]';
				for (const arms of [`${good} : ${bad}`, `${bad} : ${good}`]) {
					for (const pipe of [false, true]) {
						const result = Program({ debug }).compile(source(arms, 'true', pipe));
						a.ok(result.errors.some(e => e.message.includes(pipe ? 'pipe stage does not consume' : 'not assignable')));
						a.equal(result.bytes, undefined);
					}
				}
				const reordered = `[y=${generic ? 'v' : '7'},x=42]`;
				a.equalValues(runBorrowedCall(a, source(`${good} : ${reordered}`, '7', true), { debug }), ['2', '7']);
			}
		});
		s.test(`conditional record arguments reject incompatible fields in either arm (debug=${debug})`, (a: TestApi) => {
			for (const arms of ['[x=8,y=9] : r', 'r : [x=8,y=9]']) {
				const result = Program({ debug }).compile(`type Point=[x:Int32,y:Int32];
show=(p:own Point) { p.x >> out; p.y >> out };
test=(flag:Bool) { r=[y='bad',x=42]; show(flag ? ${arms}) };
main { test(false) }`);
				a.ok(result.errors.some(e => e.message.includes('not assignable to parameter of type "Point"')));
				a.equal(result.bytes, undefined);
			}
		});
		s.test(`conditional record arguments use specialized arm types (debug=${debug})`, (a: TestApi) => {
			for (const arms of ['[x=8,y=9] : r', 'r : [x=8,y=9]']) {
				for (const field of [false, true]) {
					const compile = (y: string) => Program({ debug }).compile(`type Point=[x:Int32,y:Int32];
show=(p:own Point) { p.x >> out; p.y >> out };
test=<T>(flag:Bool,${field ? 'v:T' : 'r:own T'}) {
	${field ? 'r=[y=v,x=42];' : ''}
	show(flag ? ${arms})
};
main { test(false,${field ? y : `[y=${y},x=42]`}) }`);
					const bad = compile("'bad'");
					a.ok(bad.errors.some(e => e.message.includes('not assignable to parameter of type "Point"')));
					a.equal(bad.bytes, undefined);
					a.ok(compile('1').bytes);
				}
			}
		});
		s.test(`nested conditional record arguments specialize field types (debug=${debug})`, (a: TestApi) => {
			for (const arms of ['[p=[x=8,y=9]] : r', 'r : [p=[x=8,y=9]]']) {
				const compile = (y: string) => Program({ debug }).compile(`type Point=[x:Int32,y:Int32];
show=(a:own [p:Point]) { a.p.x >> out; a.p.y >> out };
test=<T>(flag:Bool,v:T) { r=[p=[x=42,y=v]]; show(flag ? ${arms}) };
main { test(false,${y}) }`);
				const bad = compile("'bad'");
				a.ok(bad.errors.some(e => e.message.includes('not assignable to parameter')));
				a.equal(bad.bytes, undefined);
				a.ok(compile('1').bytes);
			}
		});
		s.test(`conditional arguments preserve field labels across ownership modes (debug=${debug})`, (a: TestApi) => {
			for (const [arms, expected] of [
				['[x=8,y=9] : r', ['8', '9', '42', '1']],
				['r : [x=8,y=9]', ['42', '1', '8', '9']],
			] as const) {
				const src = (after: string, param = '[x:Int32,y:Int32]') => `show=(p:${param}) { p.x >> out; p.y >> out };
test=(flag:Bool) { r=[y=1,x=42]; show(flag ? ${arms})${after} };
main { test(true); test(false) }`;
				const owned = `type Point=[x:Int32,y:Int32]; ${src('', 'own Point')}`;
				a.equalValues(runBorrowedCall(a, owned, { debug }), [...expected]);
				a.equalValues(runBorrowedCall(a, src(''), { debug }), [...expected]);
				a.equalValues(runBorrowedCall(a, src('; r.x >> out; r.y >> out'), { debug }),
					[...expected.slice(0, 2), '42', '1', ...expected.slice(2), '42', '1']);
			}
		});
		s.test(`nested borrowed arguments preserve field labels (debug=${debug})`, (a: TestApi) => {
			const show = `type Point = [x: Int32, y: Int32];
show = (a: [p: Point]) { a.p.x >> out; a.p.y >> out };`;
			for (const point of ['[x = 42, y = 7]', '[y = 7, x = 42]']) {
				for (const call of [`show([p = ${point}])`, `r = ${point}; show([p = r])`, `r = [p = ${point}]; show(r)`])
					a.equalValues(runBorrowedCall(a, `${show} main { ${call} }`, { debug }), ['42', '7']);
			}
			const bad = Program({ debug }).compile(`${show} main { show([p = [y = 7, x = 'bad']]) }`);
			a.ok(bad.errors.length > 0);
			a.equal(bad.bytes, undefined);
		});
		s.test(`nested borrowed calls release projections and preserve the caller (debug=${debug})`, (a: TestApi) => {
			a.equalValues(runBorrowedCall(a, `type Point = [x: Int32, y: Int32];
check = (a: [p: Point]) {
	a.p.x >> (v: Int32) { v != 42 ? v >> out };
	a.p.y >> (v: Int32) { v != 7 ? v >> out }
};
main {
	r = [p = [y = 7, x = 42]];
	loop >> (i: Int32) {
		i >= 100000 ? break;
		check(r)
	};
	r.p.y >> out; r.p.x >> out
}`, { debug }), ['7', '42']);
		});
		for (const type of ['Point', '[x: Int32, y: Int32]']) {
			s.test(`borrowed ${type} arguments preserve field labels (debug=${debug})`, (a: TestApi) => {
				for (const call of ['r = [y = 7, x = 42]; show(r)', 'show([y = 7, x = 42])', 'r = [x = 42, y = 7]; show(r)']) {
					const src = `type Point = [x: Int32, y: Int32];
show = (p: ${type}) { p.x >> out; p.y >> out };
main { ${call} }`;
					a.equalValues(runBorrowedCall(a, src, { debug }), ['42', '7']);
				}
			});
		}
	}
	s.test('self-tail calls forward a union alongside a borrowed record', (a: TestApi) => {
		checkBorrowedCall(a, `type Point = [ x: Int32 ];
spin = (b: Int32 | String, i: Int32, s: Point): Int32 {
	i == 0 ? (b >> Int32 { $ } | String { length($) + s.x }) : spin(b, i - 1, s)
};
main { s = [ x = 4 ]; spin('abc', 100000, s) >> out; s.x >> out }`, ['7', '4']);
	});
	s.test('self-tail calls forward both Int32 and Bool inputs', (a: TestApi) => {
		checkBorrowedCall(a, `spin = (b: Int32 | Bool, i: Int32): Int32 {
	i == 0 ? (b >> Int32 { $ } | Bool { 0 }) : spin(b, i - 1)
};
main { spin(3, 100000) >> out; spin(true, 100000) >> out }`, ['3', '0']);
	});
	const unionSize = `size = (x: Int32 | String): Int32 { x >> Int32 { $ } | String { length($) } };`;
	const printSize = `size = (x: Int32 | String): Void { x >> Int32 { $ >> out } | String { length($) >> out } };`;
	for (const [condition, total] of [['i < 0', '588890'], ['i % 2 != 0', '294445']] as const) {
		s.test(`scalar call releases temporary union payloads: ${condition}`, (a: TestApi) => {
			checkBorrowedCall(a, `${unionSize}
make = (i: Int32): own Int32 | String { ${condition} ? 0 : 'v\${i}' };
spin = (i: Int32, total: Int32): Int32 {
	i >= 100000 ? total : spin(i + 1, total + size(make(i)))
};
main { spin(0, 0) >> out }`, [total]);
		});
		s.test(`Void call releases temporary union payloads: ${condition}`, (a: TestApi) => {
			const output = runBorrowedCall(a, `${printSize}
make = (i: Int32): own Int32 | String { ${condition} ? 0 : 'v\${i}' };
spin = (i: Int32): Int32 { size(make(i)); next i >= 99999 ? i : spin(i + 1) };
main { spin(0) >> out }`);
			a.equal(output.pop(), '99999');
			a.equal(output.length, 100000);
			a.equal(output.reduce((sum, value) => sum + Number(value), 0), Number(total));
		});
	}
	const wrapUnion = `wrap = (x: Int32 | String): own Int32 | String {
	x >> Int32 { $ } | String { 'n\${$}' }
};`;
	const wrapString = `empty = (): String { '' };
wrap = (x: Int32 | String): own String {
	(x >> Int32 { true } | String { false })
		? 'n\${x >> Int32 { $ } | String { 0 }}'
		: 'n\${x >> Int32 { empty() } | String { $ }}'
};`;
	for (const [result, wrap, measure, mixed] of [
		['String', wrapString, 'length(wrap(make(i)))', '444445'],
		['union', wrapUnion, '(wrap(make(i)) >> Int32 { $ } | String { length($) })', '344445'],
	] as const) {
		for (const [condition, total] of [['i < 0', '688890'], ['i % 2 != 0', mixed]] as const) {
			s.test(`owned ${result} call releases temporary union payloads: ${condition}`, (a: TestApi) => {
				checkBorrowedCall(a, `${wrap}
make = (i: Int32): own Int32 | String { ${condition} ? 0 : 'v\${i}' };
spin = (i: Int32, total: Int32): Int32 {
	i >= 100000 ? total : spin(i + 1, total + ${measure})
};
main { spin(0, 0) >> out }`, [total]);
			});
		}
	}
	s.test('owned union result survives allocation and preserves named inputs', (a: TestApi) => {
		checkBorrowedCall(a, `${wrapUnion}
make = (i: Int32): own Int32 | String { i >> out; next i < 0 ? 0 : 'v\${i}' };
main {
	x = make(4);
	wrap(x) >> Int32 { $ >> out } | String { $ >> out };
	r = wrap(make(9));
	wrap(x) >> Int32 { $ >> out } | String { $ >> out };
	r >> Int32 { $ >> out } | String { $ >> out };
	x >> Int32 { $ >> out } | String { $ >> out }
}`, ['4', 'nv4', '9', 'nv4', 'nv9', 'v4']);
	});
	s.test('scalar calls preserve named unions and evaluate fresh arguments once', (a: TestApi) => {
		checkBorrowedCall(a, `${unionSize}
make = (i: Int32): own Int32 | String { i >> out; next i < 0 ? 0 : 'v\${i}' };
main {
	x = make(4);
	size(x) >> out;
	size(make(9)) >> out;
	size(x) >> out;
	x >> Int32 { $ >> out } | String { $ >> out }
}`, ['4', '2', '9', '2', '2', 'v4']);
	});
	s.test('Void calls preserve named unions and evaluate fresh arguments once', (a: TestApi) => {
		checkBorrowedCall(a, `${printSize}
make = (i: Int32): own Int32 | String { i >> out; next i < 0 ? 0 : 'v\${i}' };
main {
	x = make(4);
	size(x);
	size(make(9));
	size(x);
	x >> Int32 { $ >> out } | String { $ >> out }
}`, ['4', '2', '9', '2', '2', 'v4']);
	});
});

const recursivePipes = spec('Recursive Void pipes', s => {
	for (const debug of [false, true]) for (const own of ['', 'own ']) {
		for (const pipe of [
			'p.z == 0 ? show(r) : p.z >> out',
			'p.z != 0 ? p.z : show(r) >> out',
			'p.z == 0 ? show(r) : p.z >> sink.write',
		]) {
			s.test(`recursive Void pipe: ${pipe} (${own}Outer, debug=${debug})`, (a: TestApi) => {
				const sink = pipe.endsWith('sink.write')
					? 'emit=(n:Int32):Void { n >> out }; sink=[write=emit];'
					: '';
				const result = Program({ debug }).compile(`${sink}
type Inner=[x:Int32,y:Int32]; type Outer=[i:Inner,z:Int32];
show=(p:${own}Outer){ r=[i=[x=42,y=7,w=4],z=3]; ${pipe} };
main { show([i=[x=1,y=2],z=0]) }`);
				a.equalValues(result.errors, []);
				a.assert(result.bytes);
				a.ok(WebAssembly.validate(result.bytes));
				const output: string[] = [];
				const runtime = runWasm(result.bytes, text => output.push(text));
				a.equal(runtime.exitCode, 0);
				a.equalValues(output, ['3']);
			});
		}
	}
});

const inlinePipeConditions = spec('Inline pipe ternary conditions', s => {
	for (const [pipe, expected] of [
		['1 >> { $ > 0 }', ['2', '9']],
		['0 >> { $ > 0 }', ['3', '9']],
		['1 >> { 7 >> out; next $ > 0 }', ['7', '2', '9']],
		['0 >> { 7 >> out; next $ > 0 }', ['7', '3', '9']],
	] as const)
		s.test(`${pipe}`, (a: TestApi) => {
			for (const source of [
				`main { ok = ${pipe}; (ok ? 2 : 3) >> out; 9 >> out }`,
				`main { ((${pipe}) ? 2 : 3) >> out; 9 >> out }`,
			]) {
				const result = Program().compile(source);
				a.equalValues(result.errors, []);
				a.assert(result.bytes);
				a.ok(WebAssembly.validate(result.bytes));
				const output: string[] = [];
				const runtime = runWasm(result.bytes, text => output.push(text));
				a.equal(runtime.exitCode, 0);
				a.equalValues(output, [...expected]);
			}
		});
});

const inlinePipeOperators = spec('Inline pipe operators', s => {
	for (const debug of [false, true]) {
		const compare = (op: string, value: string) => `replace = (b: var Buffer<String>): Int32 { set(b, 0, 'new'); next 1 };
main {
	b = Buffer<String>(1); set(b, 0, 'original1');
	other = Buffer<String>(1); set(other, 0, 'old');
	(get(b, 0) ${op} (0 >> { replace(other) >> out; next '${value}' })) >> out
}`;
		const order = (op: string) => `main {
	((0 >> { 1 >> out; next 3 }) ${op} (0 >> { 2 >> out; next 3 })) >> out
}`;
		const logical = (lhs: string, op: string) => `main {
	(${lhs} ${op} (1 >> { 7 >> out; next $ > 0 })) >> out
}`;
		for (const [name, src, expected] of [
			['Int32 -', 'main { (-(1 >> { $ + 1 })) >> out; 9 >> out }', ['-2', '9']],
			['Int32 - with output', 'main { (-(1 >> { 7 >> out; next $ + 1 })) >> out; 9 >> out }', ['7', '-2', '9']],
			['Int32 ~', 'main { (~(1 >> { $ + 1 })) >> out; 9 >> out }', ['-3', '9']],
			['Int32 ~ with output', 'main { (~(1 >> { 7 >> out; next $ + 1 })) >> out; 9 >> out }', ['7', '-3', '9']],
			['Bool !', 'main { (!(1 >> { $ > 0 })) >> out; 9 >> out }', ['false', '9']],
			['Bool ! with output', 'main { (!(0 >> { 7 >> out; next $ > 0 })) >> out; 9 >> out }', ['7', 'true', '9']],
			['Bool left', 'main { ((1 >> { $ > 0 }) && true) >> out; 9 >> out }', ['true', '9']],
			['Bool right', 'main { (false || (1 >> { $ > 0 })) >> out; 9 >> out }', ['true', '9']],
			['false &&', logical('false', '&&'), ['false']],
			['true ||', logical('true', '||'), ['true']],
			['true &&', logical('true', '&&'), ['7', 'true']],
			['false ||', logical('false', '||'), ['7', 'true']],
			['Int32 left', 'main { ((1 >> { $ + 1 }) < 3) >> out; 9 >> out }', ['true', '9']],
			['Int32 right', 'main { (2 > (1 >> { $ })) >> out; 9 >> out }', ['true', '9']],
			['Int32 <', order('<'), ['1', '2', 'false']],
			['Int32 <=', order('<='), ['1', '2', 'true']],
			['Int32 >', order('>'), ['1', '2', 'false']],
			['Int32 >=', order('>='), ['1', '2', 'true']],
			['String ==', compare('==', 'original1'), ['1', 'true']],
			['String !=', compare('!=', 'different'), ['1', 'true']],
			['String left', `main {
	((0 >> { 'abc' }) == 'abc') >> out;
	('a' == 'b') >> out
}`, ['true', 'false']],
			['Int32 both', `main {
	((0 >> { 1 >> out; next 3 }) == (0 >> { 2 >> out; next 3 })) >> out;
	(4 == 5) >> out
}`, ['1', '2', 'true', 'false']],
		] as const) {
			s.test(`${name}, debug=${debug}`, (a: TestApi) => {
				const result = Program({ debug }).compile(src);
				a.equalValues(result.errors, []);
				a.assert(result.bytes);
				a.ok(WebAssembly.validate(result.bytes));
				const output: string[] = [];
				const runtime = runWasm(result.bytes, text => output.push(text));
				a.equal(runtime.exitCode, 0);
				a.equalValues(output, [...expected]);
			});
		}
	}
});

const borrowingCalls = spec('Borrowing calls', s => {
	const point = `type Point = [x: Int32];
make = (n: Int32): own Point { [x = n] };`;
	const wrapPoint = `${point}
wrap = (x: Point): own String { 'n\${x.x}' };`;
	for (const ret of ['Int32', 'Void', 'own String']) {
		const format = ret === 'own String';
		const isVoid = ret === 'Void';
		const consumer = format ? wrapPoint : `${point}
size = (p: Point): ${ret} { p.x${isVoid ? ' >> out' : ''} };`;
		for (const choice of ['b : make(5)', 'make(5) : b']) {
			s.test(`borrowing ${ret} call releases the owned record branch: ${choice}`, (a: TestApi) => {
				const arg = `i % 2 == 0 ? ${choice}`;
				const call = format ? `length(wrap(${arg}))` : `size(${arg})`;
				const result = Program().compile(`${consumer}
spin = (i: Int32, total: Int32, b: Point): Int32 {
	${isVoid
		? `${call}; next i >= 99999 ? b.x : spin(i + 1, total, b)`
		: `i >= 100000 ? total : spin(i + 1, total + ${call}, b)`}
};
main { spin(0, 0, make(4)) >> out }`);
				a.equalValues(result.errors, []);
				a.assert(result.bytes);
				a.ok(WebAssembly.validate(result.bytes));
				const output: string[] = [];
				const runtime = runWasm(result.bytes, text => output.push(text));
				a.equal(runtime.exitCode, 0);
				if (isVoid) {
					a.equal(output.pop(), '4');
					a.equal(output.length, 100000);
					a.equal(output.reduce((sum, v) => sum + Number(v), 0), 450000);
				} else a.equalValues(output, [format ? '200000' : '450000']);
				a.ok(runtime.pages <= 3);
			});
		}

		if (format) continue;
		s.test(`borrowing ${ret} call evaluates the choice once and preserves the borrowed record`, (a: TestApi) => {
			const result = Program().compile(`${consumer}
mark = (i: Int32): Int32 { i >> out; next i };
check = (b: Point, i: Int32) {
	size(mark(i) == 0 ? b : make(mark(5)))${isVoid ? '' : ' >> out'};
	other = make(9);
	b.x >> out;
	other.x >> out
};
main { b = make(4); check(b, 0); check(b, 1) }`);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			a.ok(WebAssembly.validate(result.bytes));
			const output: string[] = [];
			const runtime = runWasm(result.bytes, text => output.push(text));
			a.equal(runtime.exitCode, 0);
			a.equalValues(output, ['0', '4', '4', '9', '1', '5', '5', '4', '9']);
		});
	}

	s.test('own String result and borrowed record survive allocation after a single choice', (a: TestApi) => {
		const result = Program().compile(`${wrapPoint}
mark = (i: Int32): Int32 { i >> out; next i };
check = (b: Point, i: Int32) {
	result = wrap(mark(i) == 0 ? b : make(mark(5)));
	other = make(9);
	result >> out;
	b.x >> out;
	other.x >> out
};
main { b = make(4); check(b, 0); check(b, 1) }`);
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		a.ok(WebAssembly.validate(result.bytes));
		const output: string[] = [];
		const runtime = runWasm(result.bytes, text => output.push(text));
		a.equal(runtime.exitCode, 0);
		a.equalValues(output, ['0', 'n4', '4', '9', '1', '5', 'n5', '4', '9']);
	});

	for (const annotation of [': Void', '']) {
		for (const borrowedFirst of [true, false]) {
			for (const buffer of [true, false]) {
				const type = buffer ? 'Buffer<Int32>' : 'String';
				const fresh = buffer ? 'Buffer<Int32>(5)' : 'make(i)';
				const choice = borrowedFirst ? `b : ${fresh}` : `${fresh} : b`;
				s.test(`borrowing call${annotation || ' (inferred Void)'} releases ${choice}`, (a: TestApi) => {
					const result = Program().compile(`${buffer ? '' : "make = (i: Int32): own String { 'v${i}' };"}
show = (x: ${type})${annotation} { ${buffer ? 'capacity' : 'length'}(x) >> out };
spin = (i: Int32, b: ${type}): Int32 {
	show(i % 2 == 0 ? ${choice});
	next i >= 99999 ? i : spin(i + 1, b)
};
main { spin(0, ${buffer ? 'Buffer<Int32>(4)' : "'ok'"}) >> out }`);
					a.equalValues(result.errors, []);
					a.assert(result.bytes);
					a.ok(WebAssembly.validate(result.bytes));
					const output: string[] = [];
					const runtime = runWasm(result.bytes, text => output.push(text));
					a.equal(runtime.exitCode, 0);
					a.equal(output.pop(), '99999');
					a.equal(output.length, 100000);
					if (buffer)
						a.ok(output.every((v, i) => v === ((i % 2 === 0) === borrowedFirst ? '4' : '5')));
					else a.equal(output.reduce((sum, v) => sum + Number(v), 0), 394445);
					a.ok(runtime.pages <= 3);
				});
			}
		}
	}

	const wrapBuffer = `wrap = (x: Buffer<Int32>): own String { 'n\${capacity(x)}' };`;
	for (const format of [false, true]) {
		const consumer = format ? wrapBuffer : 'size = (x: Buffer<Int32>): Int32 { capacity(x) };';
		const fresh = `Buffer<Int32>(${format ? 15 : 5})`;
		for (const choice of [`b : ${fresh}`, `${fresh} : b`]) {
			s.test(`borrowing ${format ? 'own String' : 'Int32'} call releases the owned Buffer branch: ${choice}`, (a: TestApi) => {
				const arg = `i % 2 == 0 ? ${choice}`;
				const call = format ? `length(wrap(${arg}))` : `size(${arg})`;
				const result = Program().compile(`${consumer}
spin = (i: Int32, total: Int32, b: Buffer<Int32>): Int32 {
	i >= 100000 ? total : spin(i + 1, total + ${call}, b)
};
main { spin(0, 0, Buffer<Int32>(4)) >> out }`);
				a.equalValues(result.errors, []);
				a.assert(result.bytes);
				a.ok(WebAssembly.validate(result.bytes));
				const output: string[] = [];
				const runtime = runWasm(result.bytes, text => output.push(text));
				a.equal(runtime.exitCode, 0);
				a.equalValues(output, [format ? '250000' : '450000']);
				a.ok(runtime.pages <= 3);
			});
		}
	}

	s.test('borrowing own String call evaluates the choice once and preserves the result and Buffer', (a: TestApi) => {
		const result = Program().compile(`${wrapBuffer}
mark = (i: Int32): Int32 { i >> out; next i };
check = (b: Buffer<Int32>, i: Int32) {
	text = wrap(mark(i) == 0 ? b : Buffer<Int32>(mark(15)));
	other = Buffer<Int32>(4);
	set(other, 0, 9);
	text >> out;
	get(b, 0) >> out
};
main { b = Buffer<Int32>(4); set(b, 0, 7); check(b, 0); check(b, 1) }`);
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		a.ok(WebAssembly.validate(result.bytes));
		const output: string[] = [];
		const runtime = runWasm(result.bytes, text => output.push(text));
		a.equal(runtime.exitCode, 0);
		a.equalValues(output, ['0', 'n4', '7', '1', '15', 'n15', '7']);
	});

	for (const ret of ['Int32', 'Void']) {
		const out = ret === 'Void' ? ' >> out' : '';
		s.test(`borrowing ${ret} call evaluates the choice once and preserves the borrowed Buffer`, (a: TestApi) => {
			const result = Program().compile(`mark = (i: Int32): Int32 { i >> out; next i };
size = (x: Buffer<Int32>): ${ret} { capacity(x)${out} };
check = (b: Buffer<Int32>, i: Int32) {
	size(mark(i) == 0 ? b : Buffer<Int32>(mark(5)))${ret === 'Void' ? '' : ' >> out'};
	other = Buffer<Int32>(4);
	set(other, 0, 9);
	get(b, 0) >> out
};
main { b = Buffer<Int32>(4); set(b, 0, 7); check(b, 0); check(b, 1) }`);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			a.ok(WebAssembly.validate(result.bytes));
			const output: string[] = [];
			const runtime = runWasm(result.bytes, text => output.push(text));
			a.equal(runtime.exitCode, 0);
			a.equalValues(output, ['0', '4', '7', '1', '5', '5', '7']);
		});
	}

	[
		'i % 2 == 0 ? s : make(i)',
		'i % 2 == 0 ? make(i) : s',
		'[x = (i % 2 == 0 ? s : make(i)), y = 1].x',
	].forEach(choice => {
		for (const ret of ['Int32', 'own String']) {
			const consumer = ret === 'Int32'
				? 'size = (x: String): Int32 { length(x) };'
				: "wrap = (x: String): own String { 'n${x}' };";
			const call = ret === 'Int32' ? `size(${choice})` : `length(wrap(${choice}))`;
			s.test(`borrowing ${ret} call releases the owned String branch: ${choice}`, (a: TestApi) => {
				const result = Program().compile(`make = (i: Int32): own String { 'v\${i}' };
${consumer}
spin = (i: Int32, total: Int32, s: String): Int32 {
	i >= 100000 ? total : spin(i + 1, total + ${call}, s)
};
main { spin(0, 0, 'ok') >> out }`);
				a.equalValues(result.errors, []);
				a.assert(result.bytes);
				a.ok(WebAssembly.validate(result.bytes));
				const output: string[] = [];
				const runtime = runWasm(result.bytes, text => output.push(text));
				a.equal(runtime.exitCode, 0);
				a.equalValues(output, [ret === 'Int32' ? '394445' : '494445']);
				a.ok(runtime.pages <= 3);
			});
		}
	});

	for (const ret of ['Int32', 'Void']) {
		const out = ret === 'Void' ? ' >> out' : '';
		s.test(`borrowing ${ret} call evaluates the choice once and preserves the borrowed String`, (a: TestApi) => {
			const result = Program().compile(`mark = (i: Int32): Int32 { i >> out; next i };
make = (i: Int32): own String { 'made' >> out; next 'val\${i}' };
size = (x: String): ${ret} { length(x)${out} };
check = (s: String, i: Int32) {
	size(mark(i) == 0 ? s : make(i))${ret === 'Void' ? '' : ' >> out'};
	'z\${i}' >> out;
	s >> out
};
borrow = (n: Int32): own String { 'b\${n}' };
main { s = borrow(7); check(s, 0); check(s, 1) }`);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			a.ok(WebAssembly.validate(result.bytes));
			const output: string[] = [];
			const runtime = runWasm(result.bytes, text => output.push(text));
			a.equal(runtime.exitCode, 0);
			a.equalValues(output, ['0', '2', 'z0', 'b7', '1', 'made', '4', 'z1', 'b7']);
		});
	}

	s.test('own String result and borrowed input survive allocation after a single choice', (a: TestApi) => {
		const result = Program().compile(`mark = (i: Int32): Int32 { i >> out; next i };
borrow = (s: String): String { 'borrow' >> out; next s };
make = (i: Int32): own String { 'v\${i}' };
wrap = (x: String): own String { 'n\${x}' };
check = (s: String, i: Int32) {
	result = wrap(mark(i) == 0 ? borrow(s) : make(mark(5)));
	other = make(9);
	result >> out;
	s >> out;
	other >> out
};
main { s = make(7); check(s, 0); check(s, 1) }`);
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		a.ok(WebAssembly.validate(result.bytes));
		const output: string[] = [];
		const runtime = runWasm(result.bytes, text => output.push(text));
		a.equal(runtime.exitCode, 0);
		a.equalValues(output, ['0', 'borrow', 'nv7', 'v7', 'v9', '1', '5', 'nv5', 'v7', 'v9']);
	});
});

/*
Language design proposals must satisfy docs/feature-laws.md.
*/
export default spec('Language Reference', s => {
	s.test('retains native context and stable folds across checkpoint windows', a => {
		const value = 'var value = \'text ${\n{ a=1 }\n} tail\'\nvar x = 1';
		const source = highlightSource(value);
		const expected = drain(highlight.resume({ source })).tokens;
		const prefix = drain(highlight.resume({ source, end: Math.floor(value.length / 2) }));
		const snapshot = JSON.stringify(prefix.tokens);
		const suffix = drain(highlight.resume({ source }, prefix.checkpoint));
		a.equalValues([...prefix.tokens, ...suffix.tokens], expected);
		a.equalValues(drain(highlight.resume({ source }, prefix.checkpoint)).tokens, suffix.tokens);
		a.equal(JSON.stringify(prefix.tokens), snapshot);
		let result = drain(highlight.resume({ source, end: 0 }));
		const tokens = [...result.tokens];
		for (let end = 1; end <= value.length; end++) {
			result = drain(highlight.resume({ source, end }, result.checkpoint));
			tokens.push(...result.tokens);
		}
		a.equalValues(tokens, expected);
		a.equal(result.checkpoint.committed, value.length);
		a.equal(result.checkpoint.done, true);
	});

	s.test('Int32 checks arguments in nested dispatch arms', (a: TestApi) => {
		const source = (arg: string) => `type Item = [ value: Int32 | String ];
read = (x: Int32 | Item): Int32 {
	x >> Int32 { $ } | Item { $.value >> Int32 { $ } | String { Int32(${arg}) } }
};
main { read([ value = 'foo' ]) >> out }`;
		const program = Program();
		for (const arg of ["'foo'", '$']) {
			const src = source(arg);
			const result = program.compile(src);
			a.equal(result.errors.length, 1);
			a.ok(result.errors[0]?.message.includes('Cannot convert'));
			a.equal(result.errors[0]?.position.start, src.indexOf(`Int32(${arg})`));
			a.ok(!result.bytes);
		}
		const result = program.compile(source('1.5'));
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		const output: string[] = [];
		a.equal(runWasm(result.bytes, text => output.push(text)).exitCode, 0);
		a.equalValues(output, ['1']);
	});

	([
		["Int32 { 'hello' } | Bool { 1 }", ['hello', '1', '99']],
		["Int32 { 1 } | Bool { 'hello' }", ['1', 'hello', '99']],
	] satisfies [string, string[]][]).forEach(([arms, expected]) => {
		for (const signature of ['direct', '', ': own String | Int32']) {
			s.test(`mixed dispatch ${signature || 'inferred'}: ${arms}`, (a: TestApi) => {
				const body = signature === 'direct'
					? `main { pick(1) >> ${arms} >> out; pick(0) >> ${arms} >> out; 99 >> out }`
					: `f = (n: Int32)${signature} { pick(n) >> ${arms} };
main { f(1) >> out; f(0) >> out; 99 >> out }`;
				const result = Program().compile(`pick = (n: Int32): Int32 | Bool { n > 0 ? 42 : false };
${body}`);
				a.equalValues(result.errors, []);
				a.assert(result.bytes);
				a.ok(WebAssembly.validate(result.bytes));
				const output: string[] = [];
				const runtime = runWasm(result.bytes, text => output.push(text));
				a.equal(runtime.exitCode, 0);
				a.equalValues(output, expected);
			});
		}
	});

	s.test('folded nested String ternaries retain inferred return tags', (a: TestApi) => {
		const result = Program().compile(`n = 1;
f = (b: Bool, c: Bool) { b ? (n == 1 ? (c ? 'hello' : 'world') : 'other') : (n == 2 ? 1 : 'last') };
main { f(true,true) >> out; f(true,false) >> out; f(false,false) >> out }`);
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		a.ok(WebAssembly.validate(result.bytes));
		const output: string[] = [];
		const runtime = runWasm(result.bytes, text => output.push(text));
		a.equal(runtime.exitCode, 0);
		a.equalValues(output, ['hello', 'world', 'last']);
	});

	[true, false].forEach(stringsFirst => {
		const choice = "(c ? 'hello' : 'world')";
		const expression = stringsFirst ? `b ? ${choice} : 1` : `b ? 1 : ${choice}`;
		for (const signature of ['', ': own String | Int32']) {
			s.test(`nested String ternary ${signature || 'inferred'}: ${expression}`, (a: TestApi) => {
				const result = Program().compile(`f = (b: Bool, c: Bool)${signature} { ${expression} };
main { f(${stringsFirst},true) >> out; f(${stringsFirst},false) >> out; f(${!stringsFirst},false) >> out }`);
				a.equalValues(result.errors, []);
				a.assert(result.bytes);
				a.ok(WebAssembly.validate(result.bytes));
				const output: string[] = [];
				const runtime = runWasm(result.bytes, text => output.push(text));
				a.equal(runtime.exitCode, 0);
				a.equalValues(output, ['hello', 'world', '1']);
			});
		}
	});

	([
		["b ? 'hello' : 1", ['hello', '1']],
		["b ? 1 : 'hello'", ['1', 'hello']],
		["b ? 'yes' : 'no'", ['yes', 'no']],
	] satisfies [string, string[]][]).forEach(([expression, expected]) => {
		s.test(`ternary preserves String literals: ${expression}`, (a: TestApi) => {
			const result = Program().compile(`f = (b: Bool) { ${expression} };
main { f(true) >> out; f(false) >> out }`);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			a.ok(WebAssembly.validate(result.bytes));
			const output: string[] = [];
			const runtime = runWasm(result.bytes, text => output.push(text));
			a.equal(runtime.exitCode, 0);
			a.equalValues(output, expected);
		});
	});

	['', ': own String | Int32'].forEach(signature => {
		for (const [expression, expected] of [
			["b ? 'hello' : 1", ['2', '3', '99']],
			["b ? 1 : 'hello'", ['3', '2', '99']],
		] satisfies [string, string[]][]) {
			s.test(`ternary dispatch ${signature || 'inferred'}: ${expression}`, (a: TestApi) => {
				const result = Program().compile(`f = (b: Bool)${signature} { ${expression} };
main {
	f(true) >> String { 2 } | Int32 { 3 } >> out;
	f(false) >> String { 2 } | Int32 { 3 } >> out;
	99 >> out
}`);
				a.equalValues(result.errors, []);
				a.assert(result.bytes);
				a.ok(WebAssembly.validate(result.bytes));
				const output: string[] = [];
				const runtime = runWasm(result.bytes, text => output.push(text));
				a.equal(runtime.exitCode, 0);
				a.equalValues(output, expected);
			});
		}
	});

	for (const expression of [
		'n > 1 ? Int64(5) : pick(n)',
		'n <= 1 ? pick(n) : Int64(5)',
		'n > 1 ? 5 : pick(n)',
	]) {
		s.test(`ternary preserves union values: ${expression}`, (a: TestApi) => {
			const result = Program().compile(`pick = (n: Int32): Int32 | Bool { n > 0 ? 42 : false };
f = (n: Int32) { ${expression} };
main { f(2) >> out; f(1) >> out; f(0) >> out }`);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			a.ok(WebAssembly.validate(result.bytes));
			const output: string[] = [];
			const runtime = runWasm(result.bytes, text => output.push(text));
			a.equal(runtime.exitCode, 0);
			a.equalValues(output, ['5', '42', 'false']);
		});
	}

	['out', 'identity >> out'].forEach(pipeline => {
		const prelude = pipeline === 'out' ? '' : 'identity = <T>(value: T): T { value };';
		for (const values of [
			[1, 1.5],
			[1.5, 1],
			['hello', 1],
			[1, 'hello'],
			['hello', 1, 'bye'],
			['hello', 'bye'],
		]) {
			const items = values.map(value => typeof value === 'string' ? `'${value}'` : value);
			const source = `{ ${items.join(', ')} } >> ${pipeline}`;
			s.test(`source block: ${source}`, (a: TestApi) => {
				const result = Program().compile(`${prelude}main { ${source} }`);
				a.equalValues(result.errors, []);
				a.assert(result.bytes);
				a.ok(WebAssembly.validate(result.bytes));
				const output: string[] = [];
				const runtime = runWasm(result.bytes, text => output.push(text));
				a.equal(runtime.exitCode, 0);
				a.equalValues(output, values.map(String));
			});
		}
	});

	for (const type of ['Int32 | Bool | Int64', 'Int32 | Bool | Float64', 'Int32 | Bool']) {
		const pick = 'pick = (n: Int32): Int32 | Bool { n > 0 ? 42 : false };';
		const inline = `(x: ${type}) { x } >> out`;
		([
			['scalar', '', '1', 'true', ['1', 'true', '99']],
			['union', pick, 'pick(1)', 'pick(0)', ['42', 'false', '99']],
		] satisfies [string, string, string, string, string[]][]).forEach(([kind, setup, first, second, expected]) => {
			s.test(`inline stage preserves ${kind} inputs as ${type}`, (a: TestApi) => {
				const result = Program().compile(`${setup}
main { ${first} >> ${inline}; ${second} >> ${inline}; 99 >> out }`);
				a.equalValues(result.errors, []);
				a.assert(result.bytes);
				a.ok(WebAssembly.validate(result.bytes));
				const output: string[] = [];
				const runtime = runWasm(result.bytes, text => output.push(text));
				a.equal(runtime.exitCode, 0);
				a.equalValues(output, expected);
			});
		});
		[
			['call', pick, 'pass(pick(1)) >> out; pass(pick(0)) >> out', ['42', 'false']],
			['named stage', pick, 'pick(1) >> pass >> out; pick(0) >> pass >> out', ['42', 'false']],
			['scalar stage', '', '1 >> pass >> out; true >> pass >> out', ['1', 'true']],
			['comma stage', '', '(1,true) >> pass >> out', ['1', 'true']],
		].forEach(([kind, setup, pipeline, expected]) => {
			s.test(`${kind} preserves arguments returned as ${type}`, (a: TestApi) => {
				const result = Program().compile(`${setup}
pass = (x: ${type}): ${type} { x };
main { ${pipeline} }`);
				a.equalValues(result.errors, []);
				a.assert(result.bytes);
				a.ok(WebAssembly.validate(result.bytes));
				const output: string[] = [];
				const runtime = runWasm(result.bytes, text => output.push(text));
				a.equal(runtime.exitCode, 0);
				a.equalValues(output, expected);
			});
		});
	}

	s.test('String | Void ternary runs the Void branch before fallback', (a: TestApi) => {
		const result = Program().compile(`emit = (n: Int32): Void { n >> out };
maybe = (n: Int32, s: String): String | Void { n % 2 == 0 ? s : emit(n) };
main { (maybe(1, 'x') ?? 'z') >> out; (maybe(2, 'x') ?? 'z') >> out }`);
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		a.ok(WebAssembly.validate(result.bytes));
		const output: string[] = [];
		const runtime = runWasm(result.bytes, text => output.push(text));
		a.equal(runtime.exitCode, 0);
		a.equalValues(output, ['1', 'z', 'x']);
	});

	s.test('named sequence stages consume the entire union input', (a: TestApi) => {
		const result = Program().compile(`type Pair<T> = { T, T };
pick = (n: Int32): Int32 | Bool { n > 0 ? 42 : false };
twice = (x: Int32 | Bool): Pair<Int32> { next 1; next 2 };
main { pick(1) >> twice >> out; pick(0) >> twice >> out }`);
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		a.ok(WebAssembly.validate(result.bytes));
		const output: string[] = [];
		const runtime = runWasm(result.bytes, text => output.push(text));
		a.equal(runtime.exitCode, 0);
		a.equalValues(output, ['1', '2', '1', '2']);
	});

	s.addSpec(lifecycle);
	s.test('shared conditional aliases do not multiply origin traversal', (a: TestApi) => {
		const names = Array.from({ length: 30 }, (_, i) => `x${i}`);
		const aliases = names.map((name, i) => `x${i + 1}=flag ? ${name} : ${name};`).join(' ');
		const src = `read=(flag:Bool) {
			b=Buffer<Int32>(1); x0=flag ? 0 : 1; ${aliases}
			next length(b)+x30+${names.join('+')}
		}; main { read(true) >> out; read(false) >> out }`;
		for (const debug of [false, true])
			a.equalValues(runBorrowedCall(a, src, { debug }), ['1', '32']);
	});

	s.test('shared conditional aliases protect both buffer origins', (a: TestApi) => {
		for (const debug of [false, true]) for (const root of ['l', 'r']) {
			const body = `test=(flag:Bool) {
				l=Buffer<String>(1); r=Buffer<String>(1);
				x=flag ? get(l,0) : get(r,0); y=flag ? x : x;`;
			for (const [prefix, action, expected] of [
				['eat=(b:own Buffer<String>){done};', `eat(${root})`, `"y" used after its value moved with "${root}"`],
				['', `set(${root},0,'new')`, `mutable borrow of "${root}" overlaps live element borrow "y"`],
			] as const) {
				const result = Program({ debug }).compile(`${prefix} ${body} ${action}; y >> out }; main { test(true) }`);
				a.equal(result.bytes, undefined);
				a.ok(result.errors.some(error => error.message.includes(expected)));
			}
		}
	});

	s.test('borrowed return contracts retain all input origins', (a: TestApi) => {
		const source = `pick = (a: String, b: String, k: Int32): String { k > 0 ? a : b };
forward = (left: String, right: String): String { pick(b = right, a = left, k = 0) };
identity = <T>(value: T): T { value };
recursive = (value: String, n: Int32): String { n <= 0 ? value : recursive(value, n - 1) };
staticText = (): String { 'static' };
staticRecursive = (ignored: String, n: Int32): String { n <= 0 ? 'static' : staticRecursive(ignored, n - 1) };
main { staticRecursive('ignored', 2) >> out; forward('left', 'right') >> out; identity('value') >> out; recursive('recur', 2) >> out; staticText() >> out }`;
		const result = Program().compile(source);
		a.equalValues(result.errors, []);
		const expected: Record<string, number[]> = { pick: [0, 1], forward: [0, 1], identity: [0], recursive: [0], staticText: [], staticRecursive: [] };
		for (const node of result.ast.children)
			if (node.kind === 'def' && node.value.kind === 'fn' && node.symbol.name && expected[node.symbol.name])
				a.equalValues(node.value.symbol.returnBorrowOrigins, expected[node.symbol.name]);
	});

	s.test('derived borrows reject moved origins and locally rooted escapes', (a: TestApi) => {
		const prelude = `pick = (a: String, b: String, k: Int32): String { k > 0 ? a : b };
consume = (x: own String): Void { length(x) >> out };`;
		for (const owner of ['left', 'right']) {
			const result = Program().compile(`${prelude}
main { left = 'owner\${1}'; right = 'other\${2}'; alias = pick(left, right, 0); consume(${owner}); replacement = 'reuse\${3}'; alias >> out; replacement >> out }`);
			a.assert(result.errors.some(error => error.message.includes('used after')));
		}
		const escaped = Program().compile(`id = (s: String): String { s };
wrap = (n: Int32): String { local = 'value\${n}'; next id(local) };
main { alias = wrap(1); replacement = 'reuse\${2}'; alias >> out; replacement >> out }`);
		a.assert(escaped.errors.some(error => error.message.includes('dies with this block')));
	});

	s.test('member and element aliases retain their owner after binding', (a: TestApi) => {
		for (const source of [
			`consume = (items: own Buffer<String>): Void { length(items) >> out };
main { items = Buffer<String>(1); set(items, 0, 'value\${1}'); alias = get(items, 0); consume(items); alias >> out }`,
			`type Item = [text: String]; consume = (item: own Item): Void { length(item.text) >> out };
main { item: Item = [text = 'value\${1}']; alias = item.text; consume(item); alias >> out }`,
			`id = (s: String): String { s }; consume = (s: own String): Void { length(s) >> out };
main { owner = length('x') > 0 ? 'left\${1}' : 'right\${2}'; alias = id(owner); consume(owner); alias >> out }`,
		]) {
			const result = Program().compile(source);
			a.assert(result.errors.some(error => error.message.includes('used after')));
		}
	});

	s.test('Record comparison preserves borrowed operands', (a: TestApi) => {
		const result = Program().compile(`type Item = [text: String];
inspect = (item: Item) {
	(item == item ? 1 : 0) >> out;
	([x = item, y = 1].x == item ? 1 : 0) >> out;
	(item != [text = 'v\${2}'] ? 1 : 0) >> out;
	([text = 'v\${3}'] != item ? 1 : 0) >> out;
	other = [text = 'v\${4}'];
	other.text >> out;
	item.text >> out
};
main { item: Item = [text = 'v\${1}']; inspect(item) }`);
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		a.ok(WebAssembly.validate(result.bytes));
		const output: string[] = [];
		const runtime = runWasm(result.bytes, text => output.push(text));
		a.equal(runtime.exitCode, 0);
		a.equalValues(output, ['1', '1', '1', '1', 'v4', 'v1']);
	});

	const field = (value: string) => `[x = ${value}, y = 1].x`;
	const buffer = 'Buffer<Int32>(4)';
	[buffer, field(buffer), field(field(buffer))].forEach(value => {
		s.test(`capacity reclaims temporaries: ${value}`, (a: TestApi) => {
			const result = Program().compile(`spin = (i: Int32, total: Int32): Int32 {
	i >= 100000 ? total : spin(i + 1, total + capacity(${value}))
};
main { spin(0, 0) >> out }`);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			a.ok(WebAssembly.validate(result.bytes));
			const output: string[] = [];
			const runtime = runWasm(result.bytes, text => output.push(text));
			a.equal(runtime.exitCode, 0);
			a.equalValues(output, ['400000']);
			a.ok(runtime.pages <= 3);
		});
	});

	s.test('capacity evaluates selected initializers once and preserves borrowed buffers', (a: TestApi) => {
		const result = Program().compile(`size = (i: Int32): Int32 { i >> out; next i };
check = (b: Buffer<Int32>) {
	capacity([x = Buffer<Int32>(size(5)), y = 1].x) >> out;
	capacity(b) >> out;
	capacity(${field('b')}) >> out;
	capacity(${field(field('b'))}) >> out;
	capacity([outer = [x = b, y = 1], z = 2].outer.x) >> out;
	other = Buffer<Int32>(4);
	set(other, 0, 9);
	get(b, 0) >> out
};
main { b = Buffer<Int32>(4); set(b, 0, 7); check(b) }`);
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		a.ok(WebAssembly.validate(result.bytes));
		const output: string[] = [];
		const runtime = runWasm(result.bytes, text => output.push(text));
		a.equal(runtime.exitCode, 0);
		a.equalValues(output, ['5', '5', '4', '4', '4', '4', '7']);
	});

	s.test('capacity rejects a non-buffer sibling of a borrowed buffer', (a: TestApi) => {
		const result = Program().compile(`check = (b: Buffer<Int32>) {
	capacity([x = b, y = 1].y) >> out
};
main { check(Buffer<Int32>(4)) }`);
		a.assert(result.errors.some(error => error.message.includes(
			'Argument of type "Int32" is not assignable to parameter of type "Buffer<T>"',
		)));
	});

	s.addSpec(borrowingUnionInputs);
	s.addSpec(borrowingCalls);
	s.test('break exits only the inner values pipeline', (a: TestApi) => {
		checkBorrowedCall(a, `main {
			a = Array<String>(2);
			set(a, 0, 'x');
			set(a, 1, 'y');
			values(a) >> (s: String) {
				s >> out;
				values(a) >> (t: String) { t >> out; break };
				'!' >> out
			};
			'#' >> out
		}`, ['x', 'x', '!', 'y', 'x', '!', '#']);
	});
	s.test('Generic loop with explicit sequence output specializes each call', (a: TestApi) => {
		const f = 'f = <T>(a: Buffer<T>): { ...T } { loop >> (i: Int32) { i >= length(a) ? break : get(a,i) } };';
		const hello = "a = Array<String>(1); set(a,0,'hello'); f(a) >> out";
		checkBorrowedCall(a, `${f} main { ${hello} }`, ['hello']);
		checkBorrowedCall(a, `${f} main { a = Array<String>(0); f(a) >> out }`, []);
		checkBorrowedCall(a, `${f} main { ${hello};
			b = Array<Int32>(2); set(b,0,7); set(b,1,9); f(b) >> out }`, ['hello', '7', '9']);
	});
	s.addSpec(inlinePipeOperators);
	s.addSpec(inlinePipeConditions);
	s.addSpec(recursivePipes);
	s.addSpec(borrowingUnionResults);
	s.addSpec(borrowingBufferResults);
	s.addSpec(borrowingRecordResults(''));
	s.addSpec(borrowingRecordResults('String', "'ok'", 'r.label', 'ok'));
	s.addSpec(borrowingRecordResults('Point', '[ x = 7 ]', 'r.label.x', '7', '26300000'));
	s.addSpec(borrowingRecordResults('Buffer<Int32>', 'Buffer<Int32>(1)', 'capacity(r.label)', '1', '25700000'));

	['s : make(i)', 'make(i) : s'].forEach(choice => {
		s.test(`interpolation releases the owned String branch: ${choice}`, (a: TestApi) => {
			const result = Program().compile(`make = (i: Int32): own String { 'v\${i}' };
spin = (i: Int32, total: Int32, s: String): Int32 {
	i >= 100000 ? total : spin(i + 1, total + length('x\${i % 2 == 0 ? ${choice}}'), s)
};
main { spin(0, 0, 'ok') >> out }`);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			a.ok(WebAssembly.validate(result.bytes));
			const output: string[] = [];
			const runtime = runWasm(result.bytes, text => output.push(text));
			a.equal(runtime.exitCode, 0);
			a.equalValues(output, ['494445']);
			a.ok(runtime.pages <= 3);
		});
	});

	s.test('mixed record positions retain their declared types during interpolation', (a: TestApi) => {
		const result = Program().compile(`replace = (b: var Buffer<String>): [v: Int32] { set(b, 0, 'new'); next [v = 1] };
show = (r: [s: String, Int32]) { t = 'changed!\${r.1}'; r.s >> out; t >> out };
main {
	b = Buffer<String>(1); set(b, 0, 'original\${1}');
	other = Buffer<String>(1); set(other, 0, 'old');
	show([s = get(b, 0), replace(other).v])
}`);
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		const output: string[] = [];
		const runtime = runWasm(result.bytes, text => output.push(text.slice(0, 10)));
		a.equal(runtime.exitCode, 0);
		a.equalValues(output, ['original1', 'changed!1']);
	});

	s.test('next checks record literals and calls after a side effect', (a: TestApi) => {
		for (const debug of [false, true]) for (const type of ['Point', '[x:Int32,y:Int32]']) {
			const literal = (fields: string) => `
				type Point=[x:Int32,y:Int32];
				make=():${type} { 1 >> out; next [${fields}] };
				main { b=make(); b.x >> out; b.y >> out }
			`;
			const call = (fieldType: string, value: string) => `
				type Point=[x:Int32,y:Int32];
				source=():[x:${fieldType},y:Int32] { [x=${value},y=7] };
				make=():${type} { 1 >> out; next source() };
				main { p=make(); p.x >> out; p.y >> out }
			`;
			for (const [invalid, valid] of [
				[literal("x='abc',y=7"), literal('y=7,x=42')],
				[call('String', "'abc'"), call('Int32', '42')],
			] as const) {
				const diagnostic = /field x.*String.*Int32/;
				const parsed = Program({ debug }).parse(invalid);
				checker(parsed).run();
				a.ok(parsed.errors.some(e => diagnostic.test(e.message)));
				const rejected = Program({ debug }).compile(invalid);
				a.ok(rejected.errors.some(e => diagnostic.test(e.message)));
				a.equal(rejected.bytes, undefined);

				const result = Program({ debug }).compile(valid);
				a.equalValues(result.errors, []);
				a.assert(result.bytes);
				const output: string[] = [];
				const runtime = runWasm(result.bytes, text => output.push(text));
				a.equal(runtime.exitCode, 0);
				a.equalValues(output, ['1', '42', '7']);
			}
		}
	});

	s.test('next checks local record fields before lowering', (a: TestApi) => {
		for (const debug of [false, true]) for (const [fields, diagnostic] of [
			["x='abc',y=7", /field x.*String.*Int32/],
			["y=7,x='abc'", /field x.*String.*Int32/],
			['y=7', /Missing record field: x/],
		] as const) {
			const sources = [
				`type Point=[x:Int32,y:Int32];
				make = ():Point { r=[${fields}]; next r };
				main { p=make(); p.x >> out; p.y >> out }`,
				`make = ():[x:Int32,y:Int32] { r=[${fields}]; next r };
				main { p=make(); p.x >> out; p.y >> out }`,
				`make = ():[x:Int32,y:Int32] { r=[${fields}]; next [r] };
				main { p=make(); p.x >> out; p.y >> out }`,
				`make = <T>(v:T):[x:Int32,y:Int32] { r=v; next r };
				main { p=make([${fields}]); p.x >> out; p.y >> out }`,
			];
			for (const type of ['Point', '[x:Int32,y:Int32]'])
				for (const arms of ['bad : good', 'good : bad'])
					sources.push(`
						type Point=[x:Int32,y:Int32];
						make=(b:Bool):${type} {
							bad=[${fields}]; good=[y=7,x=42]; next b ? ${arms}
						};
						main { p=make(true); p.x >> out }
					`);
			for (const source of sources) {
				const parsed = Program({ debug }).parse(source);
				checker(parsed).run();
				a.ok(parsed.errors.some(e => diagnostic.test(e.message)));
				const result = Program({ debug }).compile(source);
				a.ok(result.errors.some(e => diagnostic.test(e.message)));
				a.equal(result.bytes, undefined);
			}
		}
	});

	s.test('conditional local returns preserve reordered fields in both arms', (a: TestApi) => {
		for (const debug of [false, true]) for (const type of ['Point', '[x:Int32,y:Int32]']) {
			const result = Program({ debug }).compile(`
				type Point=[x:Int32,y:Int32];
				make=(b:Bool):${type} {
					left=[y=7,x=42]; right=[y=8,x=43]; next b ? left : right
				};
				main {
					p=make(true); p.x >> out; p.y >> out;
					q=make(false); q.x >> out; q.y >> out
				}
			`);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			const output: string[] = [];
			a.equal(runWasm(result.bytes, text => output.push(text)).exitCode, 0);
			a.equalValues(output, ['42', '7', '43', '8']);
		}
	});

	s.test('inferred record results do not constrain other arms to one literal', (a: TestApi) => {
		for (const debug of [false, true]) {
			const result = Program({ debug }).compile(`
				pick=(b:Bool) { a=[x='a']; c=[x='c']; next b ? a : c };
				main { p=pick(true); p.x >> out; q=pick(false); q.x >> out }
			`);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			const output: string[] = [];
			a.equal(runWasm(result.bytes, text => output.push(text)).exitCode, 0);
			a.equalValues(output, ['a', 'c']);
		}
	});

	s.test('local return fields respect nominal identity', (a: TestApi) => {
		for (const debug of [false, true]) {
			const result = Program({ debug }).compile(`
				type Other=[x:Int32,y:Int32]; type Inner=[x:Int32,y:Int32];
				type Point=[x:Inner,y:Int32];
				make=():Point { r=[x=Other([x=1,y=2]),y=7]; next r };
				main { p=make(); p.x.x >> out }
			`);
			a.ok(result.errors.some(e => /field x.*Other.*Inner/.test(e.message)));
			a.equal(result.bytes, undefined);
		}
	});

	s.test('module record initializers preserve labels when adopting declaration order', (a: TestApi) => {
		for (const debug of [false, true]) for (const binding of ['p: Point=[y=1,x=42]', 'r=[y=1,x=42]; p: Point=r']) {
			const src = `type Point=[x:Int32,y:Int32]; ${binding}; main { p.x >> out; p.y >> out }`;
			a.equalValues(runBorrowedCall(a, src, { debug }), ['42', '1']);
		}
	});

	s.test('named locals project wider nested fields before reading later fields', (a: TestApi) => {
		const types = 'type Inner=[x:Int32,y:Int32]; type Outer=[i:Inner,z:Int32];';
		const value = '[i=[x=42,y=7,w=4],z=3]';
		const read = 'p.i.x >> out; p.i.y >> out; p.z >> out';
		for (const debug of [false, true]) {
			const literal = `${types} main { p:Outer=${value}; ${read} }`;
			const alias = `${types} main { r=${value}; p:Outer=r; ${read}; r.i.w >> out; r.z >> out }`;
			a.equalValues(runBorrowedCall(a, literal, { debug }), ['42', '7', '3']);
			a.equalValues(runBorrowedCall(a, alias, { debug }), ['42', '7', '3', '4', '3']);
		}
	});

	s.test('calls and pipes project wider nested arguments before reading later fields', (a: TestApi) => {
		for (const debug of [false, true]) for (const own of ['', 'own ']) for (const call of ['show(r)', 'r >> show', 'r >> { $ } >> show']) {
			const types = 'type Inner=[x:Int32,y:Int32]; type Outer=[i:Inner,z:Int32];';
			const show = `show=(p:${own}Outer){ p.i.x >> out; p.i.y >> out; p.z >> out };`;
			const run = (extra: string, after = '') => runBorrowedCall(a,
				`${types} ${show} main { r=[i=[x=42,y=7${extra}],z=3]; ${call}${after} }`, { debug });
			a.equalValues(run(''), ['42', '7', '3']);
			a.equalValues(run(',w=4'), ['42', '7', '3']);
			if (!own)
				a.equalValues(run(',w=4', '; r.i.w >> out; r.z >> out'), ['42', '7', '3', '4', '3']);
		}
	});

	s.test('inline pipe parameters project wider nested arguments', (a: TestApi) => {
		for (const debug of [false, true]) for (const own of ['', 'own ']) {
			const src = `type Inner=[x:Int32,y:Int32]; type Outer=[i:Inner,z:Int32];
				main { r=[i=[x=42,y=7,w=4],z=3]; r >> (p:${own}Outer){p.z >> out} }`;
			a.equalValues(runBorrowedCall(a, src, { debug }), ['3']);
		}
	});

	s.test('multi-parameter pipes project nested record slots', (a: TestApi) => {
		const types = 'type Inner=[x:Int32,y:Int32]; type Outer=[i:Inner,z:Int32];';
		for (const debug of [false, true]) for (const own of ['', 'own ']) {
			const stage = `(p:${own}Outer,n:Int32){ p.z >> out; n >> out }`;
			const source = 'r=[p=[i=[x=42,y=7,w=4],z=3],n=5]';
			for (const [def, call] of [[`show=${stage};`, 'show'], ['', stage]]) {
				const src = `${types} ${def} main { ${source}; r >> ${call} }`;
				a.equalValues(runBorrowedCall(a, src, { debug }), ['3', '5']);
			}
		}
	});

	s.test('generic calls use the specialized record layout', (a: TestApi) => {
		for (const debug of [false, true]) for (const own of ['', 'own ']) {
			const src = `type Inner=[x:Int32,y:Int32]; type Outer=[i:Inner,z:Int32];
				show=<T>(p:${own}Outer,n:T):Int32 { p.z };
				main { r=[i=[x=42,y=7,w=4],z=3]; show(r,0) >> out }`;
			a.equalValues(runBorrowedCall(a, src, { debug }), ['3']);
		}
	});

	s.test('structural parameters retain named specialized layouts', (a: TestApi) => {
		for (const debug of [false, true]) for (const own of ['', 'own ']) {
			const src = `type Inner=[x:Int32,y:Int32]; type Wide<T> = [i:T,z:Int32];
				make=<U>(i:U):own Wide<U> { [i=i,z=3] };
				show=<T>(p:${own}[i:Inner,z:Int32],n:T):Int32 { p.z };
				main { v=[x=42,y=7,w=4]; r=make(v); show(r,0) >> out }`;
			a.equalValues(runBorrowedCall(a, src, { debug }), ['3']);
		}
	});

	s.test('returned functions use the specialized record layout', (a: TestApi) => {
		const src = `type Inner=[x:Int32,y:Int32]; type Outer=[i:Inner,z:Int32];
			show=():((Outer):Int32) { (p:Outer):Int32 { p.z } };
			main { r=[i=[x=42,y=7,w=4],z=3]; show()(r) >> out }`;
		for (const debug of [false, true])
			a.equalValues(runBorrowedCall(a, src, { debug }), ['3']);
	});

	s.test('owned self-tail arguments project wider nested fields on every iteration', (a: TestApi) => {
		const value = '[i=[x=42,y=7,w=4],z=p.z+1]';
		for (const debug of [false, true]) for (const call of [`step(${value})`, `${value} >> step`]) {
			const src = `type Inner=[x:Int32,y:Int32]; type Outer=[i:Inner,z:Int32];
				step=(p:own Outer):Int32 { p.z < 2 ? (${call}) : p.z };
				main { step([i=[x=1,y=2],z=0]) >> out }`;
			a.equalValues(runBorrowedCall(a, src, { debug }), ['2']);
		}
	});

	s.test('module records project wider nested fields before reading later fields', (a: TestApi) => {
		for (const debug of [false, true]) for (const binding of ['p:Outer=[i=[x=1,z=2],y=42]', 'r=[i=[x=1,z=2],y=42]; p:Outer=r']) {
			const src = `type Inner=[x:Int32]; type Outer=[i:Inner,y:Int32]; ${binding}; main { p.i.x >> out; p.y >> out }`;
			a.equalValues(runBorrowedCall(a, src, { debug }), ['1', '42']);
		}
	});

	s.test('projected module aliases stay live across indirect reads', (a: TestApi) => {
		const src = `type Point=[x:Int32,y:Int32]; r=[y=1,x=42]; p:Point=r;
			read=():Int32 { p.y }; main { 0 >> out; read() >> out }`;
		for (const debug of [false, true])
			a.equalValues(runBorrowedCall(a, src, { debug }), ['0', '1']);
	});

	s.test('module alias projections retain nested union payloads', (a: TestApi) => {
		const src = `type Point=[x:Int32,y:Int32]; type Item=[value:Int32|Point];
			r=[value=[y=1,x=42]]; p:Item=r;
			read=():Int32 { p.value >> Int32 { $ } | Point { $.y } };
			main { 0 >> out; read() >> out }`;
		for (const debug of [false, true])
			a.equalValues(runBorrowedCall(a, src, { debug }), ['0', '1']);
	});

	s.test('annotated records retain declaration identity after structural initialization', (a: TestApi) => {
		const types = 'type Point=[x:Int32,y:Int32]; type Other=[x:Int32,y:Int32];';
		for (const debug of [false, true]) for (const test of [false, true]) for (const local of [false, true]) {
			const program = Program({ debug });
			const compile = test ? program.compileTest : program.compile;
			const source = (binding: string) => `${types}
				${local ? '' : 'export ' + binding}
				${test ? '#test' : 'main'} {
					${local ? binding : ''}
					p: Point=r; p.x >> out; p.y >> out
				}
				${test ? 'export target = (): Int32 { 1 };' : ''}`;
			for (const binding of ['r: Other=[x=42,y=1];', 'r=Other([x=42,y=1]);']) {
				const result = compile(source(binding));
				a.ok(result.errors.some(e => /Other.*not assignable.*Point/.test(e.message)));
				a.equal(result.bytes, undefined);
			}
			const valid = compile(source('r=[x=42,y=1];'));
			a.equalValues(valid.errors, []);
			a.assert(valid.bytes);
			const output: string[] = [];
			a.equal(runWasm(valid.bytes, text => output.push(text)).exitCode, 0);
			a.equalValues(output, ['42', '1']);
		}
	});

	s.test('tail calls forward structural results by label into named records', (a: TestApi) => {
		for (const debug of [false, true]) {
			const program = Program({ debug });
			for (const pipe of [false, true]) for (const next of [false, true]) {
				for (const fields of ['x:Int32,y:Int32', 'y:Int32,x:Int32']) {
					const result = program.compile(`
						type Point=[x:Int32,y:Int32];
						source=(${pipe ? 'v:Int32' : ''}):[${fields}]{
							9 >> out; next [y=7,x=${pipe ? 'v' : '42'}]
						};
						f=():Point{ ${next ? '1 >> out; next' : ''} ${pipe ? '42 >> source' : 'source()'} };
						main { p=f(); p.x >> out; p.y >> out }
					`);
					a.equalValues(result.errors, []);
					a.assert(result.bytes);
					const output: string[] = [];
					a.equal(runWasm(result.bytes, text => output.push(text)).exitCode, 0);
					a.equalValues(output, next ? ['1', '9', '42', '7'] : ['9', '42', '7']);
				}
			}
		}
	});

	s.test('next after output respects named record return types', (a: TestApi) => {
		for (const debug of [false, true]) for (const test of [false, true]) {
			const program = Program({ debug });
			const compile = test ? program.compileTest : program.compile;
			for (const local of [false, true]) for (const type of ['Other', 'Point', '[x:Int32,y:Int32]']) {
				const result = compile(`
					type Point=[x:Int32,y:Int32];
					${type === 'Other' ? 'type Other=[x:Int32,y:Int32];' : ''}
					source=():${type}{ [y=7,x=42] };
					${test ? 'export ' : ''}f=():Point{ 1 >> out; ${local ? 'r=source(); next r' : 'next source()'} };
					${test ? '#test' : 'main'} { p=f(); p.x >> out }
					${test ? 'export target = (): Int32 { 1 };' : ''}
				`);
				if (type === 'Other') {
					a.ok(result.errors.some(e => e.message === 'Type "Other" is not assignable to return type "Point"'));
					a.equal(result.bytes, undefined);
				} else {
					a.equalValues(result.errors, []);
					a.assert(result.bytes);
					const output: string[] = [];
					a.equal(runWasm(result.bytes, text => output.push(text)).exitCode, 0);
					a.equalValues(output, ['1', '42']);
				}
			}
		}
	});

	s.test('next checks generic record calls after side effects', (a: TestApi) => {
		const source = (body: string, result = 'Duo<K,V>') => `
			type Duo<K,V> = [a:K,b:V];
			type Other<K,V> = [a:K,b:V];
			id=<K,V>(m:own Duo<K,V>):own Duo<K,V>{m};
			wrap=<K,V>(m:own Duo<K,V>):own ${result}{1 >> out; ${body}};
			main { p=Duo<Int32,String>([a=1,b='hi']); wrap(p).a >> out }
		`;
		for (const debug of [false, true]) {
			for (const body of ['next id(m)', 'r=id(m); next r']) {
				const result = Program({ debug }).compile(source(body));
				a.equalValues(result.errors, []);
				a.assert(result.bytes);
				const output: string[] = [];
				a.equal(runWasm(result.bytes, text => output.push(text)).exitCode, 0);
				a.equalValues(output, ['1', '1']);
			}
			const nominal = Program({ debug }).compile(source('next id(m)', 'Other<K,V>'));
			a.ok(nominal.errors.some(e => e.message === 'Type "Duo" is not assignable to return type "Other"'));
			const swapped = Program({ debug }).compile(source('next id(m)', 'Duo<V,K>'));
			a.ok(swapped.errors.some(e => e.message === 'Return field a of type "Int32" is not assignable to "String"'));
		}
	});

	s.test('local record returns check each concrete field specialization', (a: TestApi) => {
		const make = 'make=<T>(v:T):[x:Int32,y:Int32] { r=[y=7,x=v]; next r };';
		for (const debug of [false, true]) {
			const result = Program({ debug }).compile(`
				${make}
				main { p=make(42); p.x >> out; p.y >> out }
			`);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			const output: string[] = [];
			a.equal(runWasm(result.bytes, text => output.push(text)).exitCode, 0);
			a.equalValues(output, ['42', '7']);
			const parsed = Program({ debug }).parse(`
				${make}
				main { p=make(42); p.x >> out; q=make('abc'); q.x >> out }
			`);
			checker(parsed).run();
			a.ok(parsed.errors.some(e => /field x.*String.*Int32/.test(e.message)));
		}
	});

	s.test('implicit record returns preserve labels like explicit construction', (a: TestApi) => {
		for (const debug of [false, true]) for (const [resultType, body] of [
			['Point', 'r=[y=7,x=42]; next r'],
			['Point', 'r=[x=42,y=7]; next r'],
			['Point', 'r=[y=7,x=42]; next Point(r)'],
			['Point', 'r=[x=42,y=7]; next Point(r)'],
			['Point', '[y=7,x=42]'],
			['Point', '[x=42,y=7]'],
			['[x:Int32,y:Int32]', 'r=[y=7,x=42]; next r'],
			['[x:Int32,y:Int32]', 'r=[x=42,y=7]; next r'],
		] as const) {
			const result = Program({ debug }).compile(`
				type Point = [x:Int32,y:Int32];
				make = ():${resultType} { ${body} };
				main { p=make(); p.x >> out; p.y >> out }
			`);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			a.ok(WebAssembly.validate(result.bytes));
			const output: string[] = [];
			a.equal(runWasm(result.bytes, text => output.push(text)).exitCode, 0);
			a.equalValues(output, ['42', '7']);
		}
	});

	s.test('returned record constructors preserve values through local aliases', (a: TestApi) => {
		for (const debug of [false, true]) for (const body of [
			'next Point(r)',
			'next [Point(r)]',
			't=Point(r); next [t]',
			'next Point([r])',
			'next [[Point([[r]])]]',
			's=[r]; t=[Point(s)]; next [[t]]',
			'p=Point(r); next p',
			's=r; next Point(s)',
			's=r; t=s; p=Point(t); next p',
		]) {
			const direct = Program({ debug }).compile(`
				type Point = [x:Int32,y:Int32];
				make=():Point { r=[x=42,y=7]; ${body} };
				main { p=make(); q=[x=9,y=8]; p.x >> out; p.y >> out; q.x >> out }
			`);
			a.equalValues(direct.errors, []);
			a.assert(direct.bytes);
			const values: string[] = [];
			runWasm(direct.bytes, value => values.push(value));
			a.equalValues(values, ['42', '7', '9']);
		}
	});

	s.test('returned record projections keep reordered constructor sources live', (a: TestApi) => {
		for (const debug of [false, true]) for (const arg of ['r', '[r]', '[[r]]']) {
			const result = Program({ debug }).compile(`
				type Point = [x:Int32,y:Int32];
				make=():Point {
					r=[y=7,x=42]; t=Point(${arg}); q=[x=9,y=8];
					r.y >> out; q.x >> out; next t
				};
				main { p=make(); p.x >> out; p.y >> out }
			`);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			const output: string[] = [];
			runWasm(result.bytes, value => output.push(value));
			a.equalValues(output, ['7', '9', '42', '7']);
		}
	});

	s.test('singleton returns preserve reordered local records', (a: TestApi) => {
		for (const debug of [false, true]) for (const value of ['r', '[r]', '[[r]]']) for (const [body, expected] of [
			['p.x >> out; p.y >> out', ['42', '7']],
			['q=[x=9,y=8]; p.x >> out; p.y >> out; q.x >> out', ['42', '7', '9']],
		] as const) {
			const result = Program({ debug }).compile(`
				type Point = [x:Int32,y:Int32];
				make=():[x:Int32,y:Int32] { r=[y=7,x=42]; next ${value} };
				main { p=make(); ${body} }
			`);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			const output: string[] = [];
			a.equal(runWasm(result.bytes, text => output.push(text)).exitCode, 0);
			a.equalValues(output, [...expected]);
		}
	});

	s.test('returned record aliases preserve local and borrowed cleanup', (a: TestApi) => {
		for (const debug of [false, true]) for (const [make, setup, last] of [
			['():Point { r=[x=42,y=7]; next Point(r) }', 'p=make()', 'p.y'],
			['():Point { r=[x=42,y=7]; t=Point(r); next t }', 'p=make()', 'p.y'],
			['():Point { r=[x=42,y=7]; s=r; next Point(s) }', 'p=make()', 'p.y'],
			['():Point { r=[x=42,y=7]; s=r; t=Point(s); next t }', 'p=make()', 'p.y'],
			['():Point { r=[x=42,y=7]; next [[Point([[r]])]] }', 'p=make()', 'p.y'],
			['():Point { r=[x=42,y=7]; s=[r]; t=[Point(s)]; next [[t]] }', 'p=make()', 'p.y'],
			['(r:[x:Int32,y:Int32]):Point { s=[r]; t=[Point([s])]; next [[t]] }', 'r=[x=42,y=7]; p=make(r)', 'r.y'],
			['(r:[x:Int32,y:Int32]):Point { s=r; t=Point(s); next t }', 'r=[x=42,y=7]; p=make(r)', 'r.y'],
		]) {
			const result = Program({ debug }).compile(`
				type Point = [x:Int32,y:Int32];
				make=${make};
				check=() {
					${setup}; q=[x=9,y=8];
					(p.x == 42 ? 'x' : 'bad') >> out;
					(${last} == 7 ? 'y' : 'bad') >> out;
					(q.y == 8 ? 'q' : 'bad') >> out
				};
				main { check(); check() }
			`);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			const output: string[] = [];
			const { exports: { main, memory } } = instantiateWasm(withAllocationProbe(result.bytes), value => {
				a.equal(new Uint32Array(memory.buffer, probeOffset, 4)[2], output.length < 3 ? 0 : 2);
				output.push(value);
			});
			a.assert(typeof main === 'function');
			main();
			a.equalValues(output, ['x', 'y', 'q', 'x', 'y', 'q']);
			const counters = new Uint32Array(memory.buffer, probeOffset, 4);
			a.equal(counters[1], 4);
			a.equal(counters[2], 4);
		}
	});

	s.test('typed local record initializers check both conditional arms', (a: TestApi) => {
		for (const debug of [false, true]) for (const [arms, expected] of [
			['[x=8,y=9] : r', ['9', '1']],
			['r : [x=8,y=9]', ['1', '9']],
		] as const) {
			const source = (y: string) => `type Point=[x:Int32,y:Int32];
test=(flag:Bool){ r=[y=${y},x=42]; p:Point=flag ? ${arms}; p.y >> out };
main {test(true); test(false)}`;
			const result = Program({ debug }).compile(source("'bad'"));
			a.ok(result.errors.some(e => e.message.includes('not assignable to declared type "Point"')));
			a.equal(result.bytes, undefined);
			a.equalValues(runBorrowedCall(a, source('1'), { debug }), [...expected]);
		}
	});

	s.test('default record constructors check both conditional arms', (a: TestApi) => {
		for (const debug of [false, true]) for (const [arms, expected] of [
			['[x=8,y=9] : r', ['9', '1']],
			['r : [x=8,y=9]', ['1', '9']],
		] as const) {
			const source = (y: string) => `type Point=[x:Int32,y:Int32];
test=(flag:Bool){ r=[y=${y},x=42]; p=Point(flag ? ${arms}); p.y >> out };
main {test(true); test(false)}`;
			const result = Program({ debug }).compile(source("'bad'"));
			a.ok(result.errors.some(e => e.message.includes('not assignable to "Point"')));
			a.equal(result.bytes, undefined);
			a.equalValues(runBorrowedCall(a, source('1'), { debug }), [...expected]);
		}
	});

	s.test('conditional local initializers preserve structural field labels', (a: TestApi) => {
		for (const debug of [false, true]) for (const [arms, expected] of [
			['[x=8,y=9] : r', ['8', '9', '42', '1']],
			['r : [x=8,y=9]', ['42', '1', '8', '9']],
		] as const) {
			const value = `flag ? ${arms}`;
			for (const binding of [
				`p=${value}`,
				`t=${value}; p:Point=t`,
				`t=${value}; p:Point=[t]`,
				`p:Point=${value}`,
				`p:[x:Int32,y:Int32]=${value}`,
				`p:Point=[${value}]`,
				`p=Point(${value})`,
			]) {
				const src = 'type Point=[x:Int32,y:Int32]; show=(flag:Bool) { r=[y=1,x=42]; ' +
					`${binding}; p.x >> out; p.y >> out }; main { show(true); show(false) }`;
				a.equalValues(runBorrowedCall(a, src, { debug }), [...expected]);
			}
		}
	});

	s.test('conditional record projections release before forwarding borrowed parameters', (a: TestApi) => {
		const src = `
			spin=(i:Int32,total:Int32,a:[x:Int32,y:Int32],b:[y:Int32,x:Int32]):Int32 {
				t=i==0 ? a : b; n=total+t.y;
				next i>=100000 ? n : spin(i+1,n,a,b)
			}; main { spin(0,0,[x=8,y=9],[y=1,x=42]) >> out }`;
		for (const debug of [false, true])
			a.equalValues(runBorrowedCall(a, src, { debug }), ['100009']);
	});

	s.test('conditional constructors project composed records to the requested fields', (a: TestApi) => {
		for (const debug of [false, true]) {
			const src = `
				type Tag=[id:Int32]; type Point=[x:Int32,y:Int32]; type Wide=Tag & Point;
				show=(flag:Bool) {
					a=Wide([id=3,x=8,y=9]); b=Wide([id=4,x=42,y=1]);
					p=Point(flag ? a : b); p.x >> out; p.y >> out
				};
				main { show(true); show(false) }
			`;
			a.equalValues(runBorrowedCall(a, src, { debug }), ['8', '9', '42', '1']);
		}
	});

	s.test('shared conditional Buffer aliases preserve borrowed ownership', (a: TestApi) => {
		const indices = Array.from({ length: 30 }, (_, i) => i);
		const aliases = indices.map(i => `x${i + 1} = flag ? x${i} : x${i};`).join('\n');
		const lengths = indices.map(i => `length(x${i})`).join(' + ');
		const source = `read = (flag: Bool, x0: Buffer<Int32>): Int32 {
	${aliases}
	next get(x30, 0) + ${lengths}
};
main { b = Buffer<Int32>(1); set(b, 0, 12); read(true, b) >> out; read(false, b) >> out }`;
		for (const debug of [false, true])
			a.equalValues(runBorrowedCall(a, source, { debug }), ['42', '42']);

		const moved = Program().compile(`consume = (b: own Buffer<Int32>): Int32 { length(b) };
read = (flag: Bool, x0: Buffer<Int32>): Int32 {
	${aliases}
	next consume(x30) + ${lengths}
};
main { read(true, Buffer<Int32>(1)) >> out }`);
		a.assert(moved.errors.some(error => error.message.includes('cannot move borrowed "x30"')));
	});

	s.test('conditional record initializers release buffers not consumed by the selected arm', (a: TestApi) => {
		const src = `consume = (b: own Buffer<Int32>): Int32 { capacity(b) };
pick = (flag: Bool): Int32 {
	b = Buffer<Int32>(256);
	p = flag ? [x=consume(b),y=0] : [y=0,x=1];
	next p.x
};
spin = (i: Int32, total: Int32): Int32 {
	i >= 1000 ? total : spin(i + 1, total + pick(i % 2 == 0))
};
main { spin(0, 0) >> out }`;
		for (const debug of [false, true])
			a.equalValues(runBorrowedCall(a, src, { debug }), ['128500']);
	});

	s.test('conditional named module initializers select fields by label once', (a: TestApi) => {
		for (const debug of [false, true]) {
			for (const flag of [false, true]) {
				for (const reversed of [false, true]) {
					const arms = reversed ? 'r : [x=8,y=9]' : '[x=8,y=9] : r';
					const src = `
						type Point=[x:Int32,y:Int32];
						flag=():Bool{77 >> out; next ${flag}};
						r=[y=1,x=42];
						p:Point=flag() ? ${arms};
						main {p.x >> out; p.y >> out}
					`;
					const fields = flag === reversed ? ['42', '1'] : ['8', '9'];
					a.equalValues(runBorrowedCall(a, src, { debug }), ['77', ...fields]);
				}
			}
		}
	});

	s.test('named local initializers preserve structural field labels', (a: TestApi) => {
		const point = 'type Point = [x:Int32,y:Int32]; ';
		for (const debug of [false, true]) {
			for (const init of [
				'r=[y=1,x=42]; p: Point = r',
				'p: Point = [y=1,x=42]',
				'r=[x=42,y=1]; p: Point = r',
				'r=[y=1,x=42]; p=Point(r)',
			]) {
				const result = Program({ debug }).compile(point + `main { ${init}; p.x >> out; p.y >> out }`);
				a.equalValues(result.errors, []);
				a.assert(result.bytes);
				a.ok(WebAssembly.validate(result.bytes));
				const output: string[] = [];
				a.equal(runWasm(result.bytes, text => output.push(text)).exitCode, 0);
				a.equalValues(output, ['42', '1']);
			}
			const invalid = Program({ debug }).compile(point +
				'type Other=[x:Int32,y:Int32]; main { r=Other([x=42,y=1]); p: Point=r; p.x >> out }');
			a.ok(invalid.errors.some(e => e.message.includes('not assignable')));
			a.equal(invalid.bytes, undefined);
		}
	});

	s.test('record constructors store by declared label and evaluate in source order', (a: TestApi) => {
		for (const debug of [false, true]) for (const [body, expected] of [
			['main { r=[y=0,x=1]; p=Point(r); p.x >> out; p.y >> out }', '10'],
			['main { r=[x=1,y=0]; p=Point(r); p.x >> out; p.y >> out }', '10'],
			['main { r=[y=7,x=42]; p=Point(r); q=p; q.y >> out }', '7'],
			['make=():Point { r=[y=7,x=42]; next Point(r) }; main { p=make(); p.x >> out; p.y >> out }', '427'],
			['main { r=[y=7,x=42]; p=Point(r); p.x >> out; p.y >> out }', '427'],
			['main { box=[n=8,r=[y=7,x=42]]; p=Point(box.r); p.x >> out; p.y >> out; box.r.x >> out; box.r.y >> out }', '427427'],
			['main { p=Point([y=0,x=1]); p.x >> out; p.y >> out }', '10'],
			['main { Point([y=0,x=1]) >> (x,j) { x >> out; j >> out } }', '10'],
			['mark = (i:Int32):Int32 { i >> out; next i }; main { p=Point([y=mark(0),x=mark(1)]); p.x >> out; p.y >> out }', '0110'],
		] as const) {
			const result = Program({ debug }).compile('type Point = [x:Int32,y:Int32]; ' + body);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			let output = '';
			a.equal(runWasm(result.bytes, text => output += text).exitCode, 0);
			a.equal(output, expected);
		}
	});

	s.test('a positional field can precede a trailing label', (a: TestApi) => {
		checkBorrowedCall(a, trailingMixedRecord, ['41']);
		const invalid = Program().compile(trailingMixedRecord.replace('last =', 'name ='));
		a.ok(invalid.errors.some(e => e.message.includes('Duplicate label "name"')));
		a.equal(invalid.bytes, undefined);
	});

	s.test('numeric access to a mixed record follows source order', (a: TestApi) => {
		const source = (slot: number) => `show = (r: [s: String, Int32]) { (r.${slot} + 1) >> out };
main { show([s = 'ok', 1]) }`;
		checkBorrowedCall(a, source(1), ['2']);
		const result = Program().compile(source(0));
		a.equal(result.bytes, undefined);
		a.ok(result.errors.some(e => e.message.includes('types "String" and "Int32"')));
	});

	s.test('interpolation evaluates each choice once and preserves borrowed Strings', (a: TestApi) => {
		const result = Program().compile(`mark = (i: Int32): Int32 { i >> out; next i };
make = (i: Int32): own String { 'made' >> out; next 'v\${i}' };
check = (s: String, i: Int32) {
	'x\${mark(i) == 0 ? s : make(i)}' >> out;
	'z\${i}' >> out;
	s >> out
};
borrow = (n: Int32): own String { 'b\${n}' };
main { s = borrow(7); check(s, 0); check(s, 1) }`);
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		a.ok(WebAssembly.validate(result.bytes));
		const output: string[] = [];
		const runtime = runWasm(result.bytes, text => output.push(text));
		a.equal(runtime.exitCode, 0);
		a.equalValues(output, ['0', 'xb7', 'z0', 'b7', '1', 'made', 'xv1', 'z1', 'b7']);
	});

	const makeStrings = `make = (i: Int32): own Buffer<String> {
	b = Buffer<String>(1);
	set(b, 0, 'v\${i}');
	next b
};`;
	['length', 'capacity'].forEach(query => {
		for (const value of [
			'make(i)',
			field('make(i)'),
			'i % 2 == 0 ? b : make(i)',
			'i % 2 == 0 ? make(i) : b',
		]) {
			s.test(`${query} releases owned buffer elements: ${value}`, (a: TestApi) => {
				const result = Program().compile(`${makeStrings}
spin = (i: Int32, total: Int32, b: Buffer<String>): Int32 {
	i >= 100000 ? total : spin(i + 1, total + ${query}(${value}), b)
};
main { spin(0, 0, make(1)) >> out }`);
				a.equalValues(result.errors, []);
				a.assert(result.bytes);
				a.ok(WebAssembly.validate(result.bytes));
				const output: string[] = [];
				const runtime = runWasm(result.bytes, text => output.push(text));
				a.equal(runtime.exitCode, 0);
				a.equalValues(output, ['100000']);
				a.ok(runtime.pages <= 3);
			});
		}
		s.test(`${query} evaluates a mixed buffer choice once and preserves the borrow`, (a: TestApi) => {
			const result = Program().compile(`mark = (i: Int32): Int32 { i >> out; next i };
check = (b: Buffer<Int32>, i: Int32) {
	${query}(mark(i) == 0 ? b : Buffer<Int32>(mark(5))) >> out;
	other = Buffer<Int32>(4);
	set(other, 0, 9);
	get(b, 0) >> out
};
main { b = Buffer<Int32>(4); set(b, 0, 7); check(b, 0); check(b, 1) }`);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			a.ok(WebAssembly.validate(result.bytes));
			const output: string[] = [];
			const runtime = runWasm(result.bytes, text => output.push(text));
			a.equal(runtime.exitCode, 0);
			a.equalValues(output, ['0', '4', '7', '1', '5', '5', '7']);
		});
	});

	s.test('length and capacity preserve borrowed buffer elements', (a: TestApi) => {
		const result = Program().compile(`${makeStrings}
check = (b: Buffer<String>) {
	length(b) >> out;
	capacity(b) >> out;
	other = make(2);
	get(b, 0) >> out;
	get(other, 0) >> out
};
main { check(transfer(make(1), Array<String>(4))) }`);
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		a.ok(WebAssembly.validate(result.bytes));
		const output: string[] = [];
		const runtime = runWasm(result.bytes, text => output.push(text));
		a.equal(runtime.exitCode, 0);
		a.equalValues(output, ['1', '4', 'v1', 'v2']);
	});

	const fieldPairs = (value: string, other: string) =>
		[field(value), field(field(value))].flatMap(selected => [
			[selected, other],
			[other, selected],
		]);

	for (const op of ['==', '!=']) {
		[false, true].forEach(reverse => {
			const compare = (borrowed: string, fresh: string) =>
				(reverse ? [fresh, borrowed] : [borrowed, fresh]).join(` ${op} `);
			const strings = compare('[text = s]', "[text = 'z']");
			const buffers = compare('[x = b]', '[x = Buffer<Int32>(4)]');
			s.test(`Record comparison preserves borrowed fields: ${strings}, ${buffers}`, (a: TestApi) => {
				const result = Program().compile(`inspect = (s: String, b: Buffer<Int32>) {
	(${strings} ? 1 : 0) >> out;
	t = 'w\${2}';
	t >> out;
	s >> out;
	(${buffers} ? 1 : 0) >> out;
	other = Buffer<Int32>(4);
	set(other, 0, 9);
	get(b, 0) >> out
};
main { b = Buffer<Int32>(4); set(b, 0, 7); inspect('v\${1}', b) }`);
				a.equalValues(result.errors, []);
				a.assert(result.bytes);
				a.ok(WebAssembly.validate(result.bytes));
				const output: string[] = [];
				const runtime = runWasm(result.bytes, text => output.push(text));
				const expected = op === '!=' ? '1' : '0';
				a.equal(runtime.exitCode, 0);
				a.equalValues(output, [expected, 'w2', 'v1', expected, '7']);
			});
		});

		s.test(`Conditional record comparison preserves the selected borrow: ${op}`, (a: TestApi) => {
			const result = Program().compile(`inspect = (flag: Bool, s: String, t: String) {
	((flag ? [text = s] : [text = t]) ${op} [text = 'z'] ? 1 : 0) >> out;
	a = 'w\${2}';
	a >> out;
	s >> out;
	t >> out
};
main { inspect(true, 'v\${1}', 'x\${3}'); inspect(false, 'v\${1}', 'x\${3}') }`);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			a.ok(WebAssembly.validate(result.bytes));
			const output: string[] = [];
			const runtime = runWasm(result.bytes, text => output.push(text));
			const expected = [op === '!=' ? '1' : '0', 'w2', 'v1', 'x3'];
			a.equal(runtime.exitCode, 0);
			a.equalValues(output, [...expected, ...expected]);
		});

		s.test(`Union comparison fields preserve borrows and reclaim temporaries: ${op}`, (a: TestApi) => {
			const result = Program().compile(`spin = (i: Int32, total: Int32, s: String): Int32 {
	i >= 100000 ? total : spin(i + 1, total + (
		([value = (i % 3 == 0 ? (i % 2 == 0 ? 'v\${i}' : s) : 0)] ${op}
		 [value = (i % 3 == 0 ? 'z' : 0)]) ? 1 : 0
	), s)
};
inspect = (flag: Bool, s: String) {
	([value = (flag ? [text = s] : 0)] ${op} [value = (flag ? [text = 'z'] : 0)] ? 1 : 0) >> out;
	t = 'w\${2}';
	t >> out;
	s >> out;
	spin(0, 0, s) >> out;
	s >> out
};
main { inspect(true, 'v\${1}') }`);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			a.ok(WebAssembly.validate(result.bytes));
			const output: string[] = [];
			const runtime = runWasm(result.bytes, text => output.push(text));
			a.equal(runtime.exitCode, 0);
			a.equalValues(output, [op === '!=' ? '1' : '0', 'w2', 'v1', op === '!=' ? '100000' : '0', 'v1']);
			a.ok(runtime.pages <= 3);
		});

		s.test(`Nested comparison preserves borrowed and reclaims fresh fields: ${op}`, (a: TestApi) => {
			const result = Program().compile(`spin = (i: Int32, total: Int32, s: String): Int32 {
	i >= 100000 ? total : spin(i + 1, total + (
		([1, (i % 2 == 0 ? [s, 'v\${i}'] : ['z', s])] ${op}
		 [2, [(i % 2 == 0 ? 'w\${i}' : 'fixed'), (i % 2 == 0 ? s : 'x\${i}')]]) ? 1 : 0
	), s)
};
inspect = (s: String) { spin(0, 0, s) >> out; s >> out };
main { inspect('x\${1}') }`);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			a.ok(WebAssembly.validate(result.bytes));
			const output: string[] = [];
			const runtime = runWasm(result.bytes, text => output.push(text));
			a.equal(runtime.exitCode, 0);
			a.equalValues(output, [op === '!=' ? '100000' : '0', 'x1']);
			a.ok(runtime.pages <= 3);
		});

		s.test(`Fallback comparison fields drop only selected temporaries: ${op}`, (a: TestApi) => {
			const result = Program().compile(`emit = (n: Int32): Void { n >> out };
spin = (i: Int32, total: Int32, s: String): Int32 {
	i >= 100000 ? total : spin(i + 1, total + (
		([text = ((i % 2 == 0 ? s : emit(i)) ?? 'v\${i}')] ${op}
		 [text = (emit(i) ?? 'w\${i}')]) ? 1 : 0
	), s)
};
inspect = (s: String) { spin(0, 0, s) >> out; s >> out };
main { inspect('x\${1}') }`);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			a.ok(WebAssembly.validate(result.bytes));
			const output: string[] = [];
			let count = 0;
			const runtime = runWasm(result.bytes, text => {
				if (++count > 150000) output.push(text);
			});
			a.equal(runtime.exitCode, 0);
			a.equal(count, 150002);
			a.equalValues(output, [op === '!=' ? '100000' : '0', 'x1']);
			a.ok(runtime.pages <= 3);
		});

		const records = [
			['i', ''],
			["'v${i}'", ''],
			["text = 'v${i}'", ''],
			['choose(i)', "choose = (n: Int32): own String | Int32 { n % 2 == 0 ? 'v${n}' : n };"],
			['items(i)', `type Item = [value: String | Int32];
choose = (n: Int32): own String | Int32 { n % 2 == 0 ? 'v\${n}' : n };
items = (n: Int32): own Buffer<Item> {
	b = Buffer<Item>(1);
	set(b, 0, [value = choose(n)]);
	set(b, 0, [value = choose(n)]);
	next b
};`],
			['wide(i)', "wide = (n: Int32): own String | Int64 { n % 2 == 0 ? 'v${n}' : Int64(n) };"],
		].map(([member, prelude]) => [`[${member}, 1]`, `[${member}, 2]`, prelude]);
		for (const [left, right, prelude] of [...records, ...fieldPairs('[i, 1]', '[i, 2]')]) {
			const comparison = `${left} ${op} ${right}`;
			s.test(`Record comparison reclaims temporaries: ${comparison}`, (a: TestApi) => {
				const result = Program().compile(`${prelude ?? ''}
spin = (i: Int32, total: Int32): Int32 {
	i >= 100000 ? total : spin(i + 1, total + ((${comparison}) ? 1 : 0))
};
main { spin(0, 0) >> out }`);
				a.equalValues(result.errors, []);
				a.assert(result.bytes);
				a.ok(WebAssembly.validate(result.bytes));
				const output: string[] = [];
				const runtime = runWasm(result.bytes, text => output.push(text));
				a.equal(runtime.exitCode, 0);
				a.equalValues(output, [op === '!=' ? '100000' : '0']);
				a.ok(runtime.pages <= 3);
			});
		}

		const temp = 'Buffer<Int32>(4)';
		for (const [left, right] of [[temp, temp], [temp, 'b'], ['b', temp], ...fieldPairs(temp, temp)]) {
			const comparison = `${left} ${op} ${right}`;
			s.test(`Buffer comparison reclaims temporaries: ${comparison}`, (a: TestApi) => {
				const result = Program().compile(`spin = (i: Int32, total: Int32, b: Buffer<Int32>): Int32 {
	i >= 100000 ? total : spin(i + 1, total + ((${comparison}) ? 1 : 0), b)
};
main { spin(0, 0, Buffer<Int32>(4)) >> out }`);
				a.equalValues(result.errors, []);
				a.assert(result.bytes);
				a.ok(WebAssembly.validate(result.bytes));
				const output: string[] = [];
				const runtime = runWasm(result.bytes, text => output.push(text));
				a.equal(runtime.exitCode, 0);
				a.equalValues(output, [op === '!=' ? '100000' : '0']);
				a.ok(runtime.pages <= 3);
			});
		}
	}

	s.test('Buffer comparison preserves borrowed operands', (a: TestApi) => {
		const result = Program().compile(`inspect = (b: Buffer<Int32>) {
	(b == b ? 1 : 0) >> out;
	(b != Buffer<Int32>(4) ? 1 : 0) >> out;
	(Buffer<Int32>(4) != b ? 1 : 0) >> out;
	other = Buffer<Int32>(4);
	set(other, 0, 9);
	get(b, 0) >> out
};
main { b = Buffer<Int32>(4); set(b, 0, 7); inspect(b) }`);
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		const output: string[] = [];
		const runtime = runWasm(result.bytes, text => output.push(text));
		a.equal(runtime.exitCode, 0);
		a.equalValues(output, ['1', '1', '1', '7']);
	});

	const text = "'v${i}'";
	for (const [comparison, expected] of [
		[`${text} == ${text}`, '100000'],
		[`${text} != 'z'`, '100000'],
		[`'z' != ${text}`, '100000'],
		...fieldPairs(text, "'z'").flatMap(([left, right]) => [
			[`${left} == ${right}`, '0'],
			[`${left} != ${right}`, '100000'],
		]),
	]) {
		s.test(`String comparison reclaims temporaries: ${comparison}`, (a: TestApi) => {
			const result = Program().compile(`spin = (i: Int32, total: Int32): Int32 { i >= 100000 ? total : spin(i + 1, total + ((${comparison}) ? 1 : 0)) };
main { spin(0, 0) >> out }`);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			a.ok(WebAssembly.validate(result.bytes));
			const output: string[] = [];
			const runtime = runWasm(result.bytes, text => output.push(text));
			a.equal(runtime.exitCode, 0);
			a.equalValues(output, [expected]);
			a.ok(runtime.pages <= 3);
		});
	}

	s.test('Comparisons evaluate selected initializers once and preserve borrowed fields', (a: TestApi) => {
		const result = Program().compile(`make = (i: Int32): own String { i >> out; next 'v\${i}' };
size = (i: Int32): Int32 { i >> out; next i };
check = (s: String, b: Buffer<Int32>) {
	([x = make(7), y = 1].x == [x = s, y = 1].x ? 1 : 0) >> out;
	([x = b, y = 1].x != [x = Buffer<Int32>(size(4)), y = 1].x ? 1 : 0) >> out;
	other = Buffer<Int32>(4);
	set(other, 0, 9);
	'x\${1}' >> out;
	s >> out;
	get(b, 0) >> out
};
main { b = Buffer<Int32>(4); set(b, 0, 8); check('v\${7}', b) }`);
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		a.ok(WebAssembly.validate(result.bytes));
		const output: string[] = [];
		const runtime = runWasm(result.bytes, text => output.push(text));
		a.equal(runtime.exitCode, 0);
		a.equalValues(output, ['7', '1', '4', '1', 'x1', 'v7', '8']);
	});

	s.test('String comparisons preserve false results and borrowed operands', (a: TestApi) => {
		const result = Program().compile(`check = (value: String, i: Int32) {
	(value == 'z\${i}' ? 1 : 0) >> out;
	('v\${i}' != value ? 1 : 0) >> out;
	'x\${i}' >> out;
	value >> out
};
main { i = 42; check('v\${i}', i) }`);
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		const output: string[] = [];
		const runtime = runWasm(result.bytes, text => output.push(text));
		a.equal(runtime.exitCode, 0);
		a.equalValues(output, ['0', '0', 'x42', 'v42']);
	});

	s.test('done cannot exit a function that owes a result', (a: TestApi) => {
		for (const source of [
			"f = (b: Bool): Int32 { b ? done : '' >> out; next 1 }; main { f(false) >> out }",
			"f = (b: Bool) { b ? done : '' >> out; next 1 }; main { f(false) >> out }",
			'helper = (cb: (Bool): Int32): Int32 { cb(false) }; main { helper((b: Bool): Int32 { b ? done; next 1 }) >> out }',
			'f = (x: Int32): Int32 { x >> (v: Int32) { y = (v >> { $ == 0 ? done; next $ }) + 3; y >> out }; next 1 }; main { f(1) + 1 >> out }',
			'f = (b: Bool): Int32 { { b ? done; next 1 } >> out; next 2 }; main { f(false) + 1 >> out }',
			'f = (b: Bool): Int32 { b >> (v: Bool) { (v ? { v ? done; next 1; next 2 }) >> out }; next 3 }; main { f(true) + 1 >> out }',
			'f = (x: Int32): Int32 { (x >> { $ == 0 ? done; next $ }) + 3 }; main { f(1) + 1 >> out }',
		]) {
			const result = Program().compile(source);
			a.ok(!result.bytes);
			const diagnostic = result.errors.find(e => e.position.start === source.indexOf('done'));
			a.ok(diagnostic?.message.includes('done') && diagnostic.message.includes('Int32'));
		}
	});

	s.test('done stays local to Void functions and nested stages', (a: TestApi) => {
		const result = Program().compile(`log = (b: Bool): Void { b ? done; 'a' >> out };
f = (b: Bool): Int32 { log(b); b >> (v: Bool) { v ? done; 'b' >> out };
	b >> (v: Bool) { v >> (w: Bool) { w ? done; 'c' >> out } };
	next b ? 2 : 1 };
main { f(true) >> out; f(false) >> out }`);
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		const output: string[] = [];
		a.equal(runWasm(result.bytes, text => output.push(text)).exitCode, 0);
		a.equalValues(output, ['2', 'a', 'b', 'c', '1']);
	});

	s.test('done completes a nested stage in a fused conditional sequence', (a: TestApi) => {
		const result = Program().compile(`f = (b: Bool): Int32 {
	b >> (v: Bool) { v ? ((v >> (w: Bool) { w ? done; next 1 }), 2) : (3, 4) } >> out;
	next 1
}; main { f(true) >> out; f(false) >> out }`);
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		const output: string[] = [];
		a.equal(runWasm(result.bytes, text => output.push(text)).exitCode, 0);
		a.equalValues(output, ['2', '1', '3', '4', '1']);
	});

	s.test('an optional pipe source can exit its enclosing Void function', (a: TestApi) => {
		const result = Program().compile(`f = (b: Bool): Void {
	b >> (v: Bool) { (v ? { v ? done; next 1 }) >> out };
	'x' >> out
}; main { f(true); f(false) }`);
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		const output: string[] = [];
		a.equal(runWasm(result.bytes, text => output.push(text)).exitCode, 0);
		a.equalValues(output, ['x']);
	});

	s.test('done frees live owners but skips later allocations and transfers', (a: TestApi) => {
		const source = `consume = (b: own Buffer<Int32>): Void { length(b) >> out };
main {
	loop >> (i: Int32) {
		i >= 1000 ? break;
		b = Buffer<Int32>(256); i != 0 ? done; consume(b)
	};
	loop >> (i: Int32) {
		i >= 2 ? break; i == 1 ? done;
		b = Buffer<Int32>(4); length(b) >> out
	};
	x = Buffer<Int32>(4); y = Buffer<Int32>(4);
	set(x, 0, 4); set(y, 0, 5); get(x, 0) >> out; get(y, 0) >> out
}`;
		for (const debug of [false, true]) {
			const result = Program({ debug }).compile(source);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			let output = '';
			const runtime = runWasm(result.bytes, text => { output += text; });
			a.equal(runtime.exitCode, 0);
			a.equal(output, '256445');
			a.ok(runtime.pages <= 4);
		}
	});

	s.test('a loop discards the full nested conditional result before the next comma operand', (a: TestApi) => {
		const source = `a = (): Void { 'a' >> out };
b = (): Void { 'b' >> out };
test = (x: Bool) {
	loop >> (i: Int32) {
		i == 0 ? (x ? ('x' >> out, a()) : b(), a());
		break
	}
};
main { test(true); test(false) }`;
		for (const debug of [false, true]) {
			const result = Program({ debug }).compile(source);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			let output = '';
			const runtime = runWasm(result.bytes, text => { output += text; });
			a.equal(runtime.exitCode, 0);
			a.equal(output, 'xaaba');
		}
	});

	s.test('nested stages restore the outer done target', (a: TestApi) => {
		const source = `f = () {
	loop >> (i: Int32) {
		i >= 3 ? break;
		i >> { $ == 1 ? done; 4 >> out };
		i >> out; i == 1 ? done; 8 >> out
	};
	9 >> out
}; main { f() }`;
		for (const debug of [false, true]) {
			const result = Program({ debug }).compile(source);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			let output = '';
			runWasm(result.bytes, text => { output += text; });
			a.equal(output, '40814289');
		}
	});

	s.test('nested borrowed-call temporaries are released after consumption', (a: TestApi) => {
		const source = `pick = (a: String, b: String, k: Int32): String { k > 0 ? a : b };
step = (n: Int32): Int32 { length(pick('left\${n}', 'right\${n}', 0)) };
main { loop >> (i: Int32) { i >= 20000 ? break; step(i) > 100 ? break }; 'done' >> out }`;
		for (const debug of [false, true]) {
			const result = Program({ debug }).compile(source);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			const output: string[] = [];
			const runtime = runWasm(result.bytes, text => output.push(text));
			a.equalValues(output, ['done']);
			a.ok(runtime.pages <= 4);
		}
	});

	s.test('default and spread bindings preserve borrowed origins', (a: TestApi) => {
		const prelude = `fallback = (first: String, second: String = first): String { second };
pick = <T>(left: T, right: T, k: Int32): T { k > 0 ? left : right };
consume = (value: own String): Void { length(value) >> out };`;
		for (const call of ['fallback(owner)', "pick([other, owner, 0])"]) {
			const result = Program().compile(`${prelude}
main { owner = 'value\${1}'; other = 'other\${2}'; alias = ${call}; length(other) >> out; consume(owner); alias >> out }`);
			a.assert(result.errors.some(error => error.message.includes('used after')));
		}
	});

	s.test('mutable summaries reject a nonmutable return branch', (a: TestApi) => {
		for (const [type, value] of [['String', "'static'"], ['Bool', 'true'], ['Int32', '7']]) {
			const result = Program().compile(`export invalid = (value: var ${type}, k: Bool): var ${type} { k ? value : ${value} }; main {}`);
			a.assert(result.errors.some(error => error.message.includes('`var` result must originate')));
		}
		const result = Program().compile(`shared = (s: String): String { s };
export invalid = (s: var String): var String { shared(s) }; main {}`);
		a.assert(result.errors.some(error => error.message.includes('`var` result must originate')));
	});

	s.test('missing and invalid borrow summaries retain conservative dependencies', (a: TestApi) => {
		for (const summary of [undefined, [99], [NaN]]) {
			const program = Program();
			const parsed = program.parse(`pick = (a: String, b: String, k: Int32): String { k > 0 ? a : b };
step = (n: Int32): Int32 { alias = pick('left\${n}', 'right\${n}', 0); derived = alias; next length(derived) };
main { loop >> (i: Int32) { i >= 20000 ? break; step(i) > 100 ? break }; 'done' >> out }`);
			checker(parsed).run();
			a.equalValues(parsed.errors, []);
			const definition = parsed.root.children.find(node => node.kind === 'def' && node.symbol.name === 'pick');
			a.assert(definition?.kind === 'def' && definition.value.kind === 'fn');
			definition.value.symbol.returnBorrowOrigins = summary;
			const unchanged = snapshotGraph(parsed.root);
			const output: string[] = [];
			const runtime = runWasm(program.compileAst(parsed.root), text => output.push(text));
			a.equalValues(output, ['done']);
			a.ok(runtime.pages <= 4);
			a.equalValues(unchanged(), []);
		}
	});

	s.test('borrow summaries compose through members, elements, recursion and higher-order calls', (a: TestApi) => {
		const source = `type Item = [text: String];
export field = (item: Item): String { item.text };
export element = (items: Buffer<String>, index: Int32): String { get(items, index) };
rotate = (first: String, second: String, n: Int32): String { n <= 0 ? first : rotate(second, first, n - 1) };
apply = (value: String, f: (String): String): String { f(value) };
main { apply('value', (s: String): String { s }) >> out; rotate('first', 'second', 2) >> out }`;
		const parsed = Program().parse(source);
		checker(parsed).run();
		a.equalValues(parsed.errors, []);
		const expected: Record<string, number[]> = { field: [0], element: [0], rotate: [0, 1], apply: [0] };
		for (const node of parsed.root.children)
			if (node.kind === 'def' && node.value.kind === 'fn' && node.symbol.name && expected[node.symbol.name])
				a.equalValues(node.value.symbol.returnBorrowOrigins, expected[node.symbol.name]);
		const decoded = decodeBundle(encodeBundle('/fixture.gb', [{ path: '/fixture.gb', hash: 'borrow-fixture', root: parsed.root }], () => false, []));
		const module = decoded.modules.get('/fixture.gb');
		a.assert(module);
		const unexpected = (): never => { throw new Error('Unexpected external reference'); };
		const restored = materializeModule(module, '/fixture.gb', unexpected, unexpected, unexpected, unexpected);
		a.assert(restored.kind === 'root');
		for (const node of restored.children)
			if (node.kind === 'def' && node.value.kind === 'fn' && node.symbol.name && expected[node.symbol.name])
				a.equalValues(node.value.symbol.returnBorrowOrigins, expected[node.symbol.name]);
	});

	s.test('source and GBM borrowed contracts reject moved imported origins', (a: TestApi) => {
		const library = `export pick = (a: String, b: String, k: Int32): String { length(a) >> out; next k > 0 ? a : b };`;
		for (const bundled of [false, true]) {
			a.modules({
				bundles: bundled ? { '/vendor/borrow.gbm': { entry: '/lib.gb', files: { '/lib.gb': library } } } : undefined,
				files: {
					'/lib.gb': library,
					'/main.gb': `#importmap { @borrow = '${bundled ? './vendor/borrow.gbm' : './lib.gb'}'; }
library = @borrow;
consume = (value: own String): Void { length(value) >> out };
main { left = 'first\${1}'; right = 'other\${2}'; result = library.pick(b = right, a = left, k = 0); consume(right); result >> out }`,
				},
				entry: '/main.gb',
				errors: 'used after',
			});
			a.modules({
				bundles: bundled ? { '/vendor/borrow.gbm': { entry: '/lib.gb', files: { '/lib.gb': library } } } : undefined,
				files: {
					'/lib.gb': library,
					'/main.gb': `#importmap { @borrow = '${bundled ? './vendor/borrow.gbm' : './lib.gb'}'; }
library = @borrow;
consume = (value: own String): Void { length(value) >> out };
main { left = 'first\${1}'; right = 'other\${2}'; result = library.pick(b = right, a = left, k = 0); result >> out; consume(right) }`,
				},
				entry: '/main.gb',
				out: ['6', 'other2', '6'],
			});
		}
	});

	s.test('borrowed branch and member results cannot escape local owners', (a: TestApi) => {
		for (const source of [
			`id = (s: String): String { s }; bad = (k: Bool): String { local = 'value\${1}'; next k ? id(local) : 'static' }; main { bad(true) >> out }`,
			`type Item = [text: String]; bad = (): String { item: Item = [text = 'value\${1}']; next item.text }; main { bad() >> out }`,
		]) {
			const result = Program().compile(source);
			a.assert(result.errors.some(error => error.message.includes('dies with this block')));
		}
	});

	s.test('length releases temporary String and Buffer fields of data literals', (a: TestApi) => {
		for (const value of [
			"'v${i}'",
			'Buffer<Int32>(4)',
			"[s = 'v${i}', y = 1].s",
			'[s = Buffer<Int32>(4), y = 1].s',
		]) {
			const result = Program().compile(`spin = (i: Int32, total: Int32): Int32 {
	i >= 200000 ? total : spin(i + 1, total + ((length([x = ${value}, y = 1].x) > 0) ? 1 : 0))
};
main { spin(0, 0) >> out }`);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			a.ok(WebAssembly.validate(result.bytes));
			const output: string[] = [];
			const runtime = runWasm(result.bytes, text => output.push(text));
			a.equal(runtime.exitCode, 0);
			a.equalValues(output, ['200000']);
			a.ok(runtime.pages <= 3);
		}
	});

	s.test('LLVM labeled projections preserve initializer order and the selected value', (a: TestApi) => {
		const record = '[a = mark(1), b = mark(2), c = mark(3)]';
		for (const target of ['llvm', 'llvm-wasm'] as const) {
			const { ir, errors } = Program().compile(`mark = (i: Int32): Int32 { i >> out; next i };
main {
	${record}.b >> out;
	${record}.1 >> out;
	[z = mark(3), x = [a = mark(4), b = mark(5)], y = mark(6)].x.a >> out;
	[mark(7), mark(8)].0 >> out;
	[s = mark(9), f = (true ? { 12 >> out } : { 14 >> out }), g = (true ? mark : mark),
	 h = [a = mark(10), b = mark].b, i = [a = mark(11), b = mark], (mark(15), mark, { 13 >> out }, mark(16))].s >> out
}`, { target });
			a.equalValues(errors, []);
			a.assert(ir);
			const body = ir.slice(ir.indexOf(' = call i32 @gb.fn.'));
			const events = body.matchAll(/call i32 @gb\.fn\.\d+\(i32 (\d+)\)|call void @gb\.out\.integer/g);
			a.equalValues(Array.from(events, m => m[1] ?? 'out'),
				['1', '2', '3', 'out', '1', '2', '3', 'out', '3', '4', '5', '6', 'out', '7', 'out', '9', '10', '11', '15', '16', 'out']);
			const outputs = Array.from(body.matchAll(/(%v\d+) = sext i32 (%v\d+) to i64\s+call void @gb\.out\.integer\(i64 \1,/g), m => m[2]);
			const saved = Array.from(body.matchAll(/(%v\d+) = call i32 @gb\.fn\.\d+\(i32 [279]\)/g), m => m[1]);
			a.equalValues([outputs[0], outputs[1], outputs[3], outputs[4]], saved);
			const field = body.match(/(%v\d+) = getelementptr \{ i32, i32 \}, ptr %v\d+, i32 0, i32 0\s+(%v\d+) = load i32, ptr \1/);
			a.assert(field);
			a.ok(body.includes(`${outputs[2]} = phi i32 [ ${field[2]},`));
		}
	});

	s.test('Int32 arithmetic consumes inline pipe values once in operand order', (a: TestApi) => {
		const check = (expr: string, ...expected: string[]) =>
			checkBorrowedCall(a, `main { (${expr}) >> out; 9 >> out }`, [...expected, '9']);
		check('(1 >> { $ + 1 }) + 3', '5');
		check('3 - (1 >> { $ + 1 })', '1');
		check('(1 >> { $ + 1 }) * 3', '6');
		check('(1 >> { 7 >> out; next $ + 1 }) + (3 >> { 8 >> out; next $ })', '7', '8', '5');
	});

	s.test('Float64 arithmetic consumes inline pipe values once in operand order', (a: TestApi) => {
		const check = (expr: string, ...expected: string[]) =>
			checkBorrowedCall(a, `main { (${expr}) >> out; 9 >> out }`, [...expected, '9']);
		check('(1.5 >> { $ + 1.0 }) + 3.0', '5.5');
		check('3.0 - (1.5 >> { $ + 1.0 })', '0.5');
		check('(1.5 >> { $ + 1.0 }) * 3.0', '7.5');
		check('(1.5 >> { $ + 1.0 }) / 2.0', '1.25');
		check('(1.5 >> { 7 >> out; next $ + 1.0 }) + (3.0 >> { 8 >> out; next $ })', '7', '8', '5.5');
	});

	s.test('Int64 arithmetic and bitwise operands consume inline pipe values once in order', (a: TestApi) => {
		for (const [op, result] of [
			['+', '13'], ['-', '7'], ['*', '30'], ['&', '2'],
			['^', '9'], ['|', '11'], ['<:', '80'], [':>', '1'],
		] as const) {
			checkBorrowedCall(a, `main {
				(Int64(10) ${op} Int64(3)) >> out;
				((Int64(10) >> { $ }) ${op} Int64(3)) >> out;
				(Int64(10) ${op} (Int64(3) >> { $ })) >> out;
				((Int64(10) >> { 7 >> out; next $ }) ${op} (Int64(3) >> { 8 >> out; next $ })) >> out;
				9 >> out
			}`, [result, result, result, '7', '8', result, '9']);
		}
	});

	s.test('scalar numeric operators consume inline pipe values once in order', (a: TestApi) => {
		for (const [type, op, result] of [
			['Float32', '+', '13'], ['Uint32', '-', '7'], ['Uint64', '*', '30'],
			['Uint32', '&', '2'], ['Uint64', '&', '2'],
			['Uint32', '/', '3'], ['Int64', '/', '3'],
		] as const) {
			const left = `${type}(10)`;
			const right = `${type}(3)`;
			const source = (lhs: string, rhs: string) =>
				`main { (${lhs} ${op} ${rhs}) >> out; 9 >> out }`;
			checkBorrowedCall(a, source(left, right), [result, '9']);
			checkBorrowedCall(a, source(`(${left} >> { $ })`, right), [result, '9']);
			checkBorrowedCall(a, source(left, `(${right} >> { $ })`), [result, '9']);
			checkBorrowedCall(a, source(`(${left} >> { 7 >> out; next $ })`, `(${right} >> { 8 >> out; next $ })`),
				['7', '8', result, '9']);
		}
	});

	s.test('checked unsigned pipe operands preserve zero recovery and order', (a: TestApi) => {
		for (const type of ['Uint32', 'Uint64']) {
			for (const [op, value] of [['/', '3'], ['%', '1']] as const) {
				checkBorrowedCall(a, `f = (a: ${type}, b: ${type}) {
	((a >> { 7 >> out; next $ }) ${op} (b >> { 8 >> out; next $ })) >> ${type} { $ } | Error { ${type}(42) } >> out;
	9 >> out
};
main { f(${type}(10), ${type}(3)); f(${type}(10), ${type}(0)) }`,
					['7', '8', value, '9', '7', '8', '42', '9']);
			}
		}
	});

	s.test('Int32 bitwise operators consume inline pipe values once in operand order', (a: TestApi) => {
		const check = (expr: string, ...expected: string[]) =>
			checkBorrowedCall(a, `main { (${expr}) >> out; 9 >> out }`, [...expected, '9']);
		for (const [op, result] of [['&', '2'], ['^', '9'], ['|', '11'], ['<:', '80'], [':>', '1']] as const) {
			check(`(10 >> { $ }) ${op} 3`, result);
			check(`10 ${op} (3 >> { $ })`, result);
		}
		check('(10 >> { 7 >> out; next $ }) & (3 >> { 8 >> out; next $ })', '7', '8', '2');
	});

	s.test('Int32 division and remainder consume inline pipe dividends once', (a: TestApi) => {
		for (const [op, divisor, value, error] of [
			['/', 3, '3', 'division by zero'],
			['%', 4, '1', 'modulo by zero'],
		] as const) {
			const operation = `${op} ${divisor}`;
			checkBorrowedCall(a, `main { n = 8 >> { $ + 1 }; (n ${operation}) >> out; 9 >> out }`, [value, '9']);
			checkBorrowedCall(a, `main { ((8 >> { $ + 1 }) ${operation}) >> out; 9 >> out }`, [value, '9']);
			checkBorrowedCall(a, `main { ((8 >> { 7 >> out; next $ + 1 }) ${operation}) >> out; 9 >> out }`,
				['7', value, '9']);
			const result = Program().compile(`main { ((8 >> { $ + 1 }) ${op} 0) >> out; 9 >> out }`);
			a.equal(result.errors[0]?.message, error);
			a.ok(!result.bytes);
		}
	});

	s.test('checked Int32 division and remainder consume inline pipe operands in order', (a: TestApi) => {
		for (const [op, value] of [['/', '3'], ['%', '1']] as const) {
			const source = (lhs: string, rhs: string) =>
				`f = (d: Int32) { (${lhs} ${op} ${rhs}) >> Int32 { $ } | Error { 42 } >> out; 9 >> out };
main { f(3); f(0) }`;
			const expected = [value, '9', '42', '9'];
			checkBorrowedCall(a, source('(10 >> { $ })', 'd'), expected);
			checkBorrowedCall(a, source('10', '(d >> { $ })'), expected);
			checkBorrowedCall(a, source('(10 >> { 7 >> out; next $ })', '(d >> { 8 >> out; next $ })'),
				['7', '8', value, '9', '7', '8', '42', '9']);
		}
	});

	s.test('checked Int64 division and remainder consume inline pipe operands in order', (a: TestApi) => {
		for (const [op, value] of [['/', '3'], ['%', '1']] as const) {
			const source = (lhs: string, rhs: string) =>
				`f = (a: Int64, b: Int64) { (${lhs} ${op} ${rhs}) >> Int64 { $ } | Error { Int64(42) } >> out; 9 >> out };
main { f(Int64(10), Int64(3)); f(Int64(10), Int64(0)) }`;
			const expected = [value, '9', '42', '9'];
			checkBorrowedCall(a, source('a', 'b'), expected);
			checkBorrowedCall(a, source('(a >> { $ })', 'b'), expected);
			checkBorrowedCall(a, source('a', '(b >> { $ })'), expected);
			checkBorrowedCall(a, source('(a >> { 7 >> out; next $ })', '(b >> { 8 >> out; next $ })'),
				['7', '8', value, '9', '7', '8', '42', '9']);
		}
	});

	s.test('checked Int32 pipe divisors preserve signed minimum behavior', (a: TestApi) => {
		checkBorrowedCall(a, `f = (d: Int32) {
	(-2147483648 / (d >> { $ })) >> Int32 { $ } | DivByZero { 10 } | NumericOverflow { 20 } >> out;
	(-2147483648 % (d >> { $ })) >> Int32 { $ } | DivByZero { 10 } >> out
};
main { f(-1) }`, ['20', '0']);
	});

	s.test('Int32 subtraction rejects a string inline pipe value', (a: TestApi) => {
		const result = Program().compile("main { ((1 >> { 's' }) - 3) >> out; 9 >> out }");
		a.ok(result.errors.some(e => e.message.includes('Operator "-" cannot be applied')));
		a.ok(!result.bytes);
	});

	s.test('labeled projections retain implicit and explicit inline pipe results', (a: TestApi) => {
		const mark = 'mark = (i: Int32): Int32 { i >> out; next i };';
		for (const emission of ['mark(1)', 'next mark(1)']) {
			const selected = `a = (0 >> { ${emission} })`;
			checkBorrowedCall(a, `${mark} main { [${selected}, b = mark(2)].a >> out; 9 >> out }`,
				['1', '2', '1', '9']);
			checkBorrowedCall(a, `${mark} main { [b = mark(2), ${selected}].a >> out; 9 >> out }`,
				['2', '1', '1', '9']);
		}
	});

	s.test('discarded function values preserve only initializer effects in Wasm', (a: TestApi) => {
		const check = (value: string, effects: string[]) =>
			checkBorrowedCall(a, `mark = (i: Int32): Int32 { i >> out; next i };
main { [a = mark(1), b = ${value}].a >> out }`, ['1', ...effects, '1']);
		const record = '[c = mark(2), d = mark]';
		check(record, ['2']);
		check('(true ? mark : mark)', []);
		check('[c = mark(2), d = (true ? { 12 >> out } : { 14 >> out }), e = mark(3)]', ['2', '3']);
		check(`${record}.d`, ['2']);
		for (const n of [3, 4]) {
			check(`(mark(${n}) == 3 ? ${record}.d : [c = mark(5), d = mark].d)`,
				[String(n), n === 3 ? '2' : '5']);
		}
	});

	s.test('discarded conditional arms do not forward pipe results to a fused stage', (a: TestApi) => {
		for (const arm of [
			'(0 >> { mark(2) }) : 4',
			'[c = (0 >> { mark(2) }), d = mark].d : mark',
			'(length((0 >> { mark(2) })) == 1 ? 4 : 5) : 4',
		]) {
			checkBorrowedCall(a, `mark = (i: Int32): Int32 { i >> out; next i };
main { 0 >> { [a = mark(1), b = (mark(3) == 3 ? ${arm})].a } >> out }`, ['1', '3', '2', '1']);
		}
	});

	s.test('labeled projections evaluate siblings in order while tuples select lazily', (a: TestApi) => {
		checkBorrowedCall(a, `mark = (i: Int32): Int32 { i >> out; next i };
main {
	b = Buffer<Int32>(1); set(b, 0, 7);
	get([x = b, y = mark(2)].x, 0) >> out;
	[x = [a = 1], y = mark(2)].x.a >> out;
	([x = [a = 1], y = mark(2)].x.a == 1) >> out;
	[z = mark(3), x = [a = mark(4), b = mark(5)], y = mark(6)].x.a >> out;
	[mark(7), mark(8)].0 >> out
}`, ['2', '7', '2', '1', '2', 'true', '3', '4', '5', '6', '4', '7', '7']);
	});

	s.test('sibling cleanup keeps borrowed and fresh buffers alive through reads', (a: TestApi) => {
		for (const value of ['b', 'make()']) {
			const direct = `[x = ${value}, y = Buffer<Int32>(4)].x`;
			const nested = `[outer = [x = ${value}, y = Buffer<Int32>(4)], z = Buffer<Int32>(4)].outer.x`;
			const result = Program().compile(`make = (): own Buffer<Int32> {
	v = Buffer<Int32>(4); set(v, 0, 7); next v
};
main {
	b = make();
	get(${direct}, 0) >> out;
	length(${nested}) >> out;
	capacity(${nested}) >> out;
	(${nested} == Buffer<Int32>(4)) >> out;
	get(b, 0) >> out
}`);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			const bytes = withAllocationProbe(result.bytes, true);
			a.ok(WebAssembly.validate(bytes));
			const output: string[] = [];
			const runtime = runWasm(bytes, text => output.push(text));
			a.equal(runtime.exitCode, 0);
			a.equalValues(output, ['7', '4', '4', 'false', '7']);
		}
	});

	s.test('chained literal fields evaluate inner initializers once in order', (a: TestApi) => {
		const field = (value: string) =>
			`[outer = [a = mark(1), x = ${value}, y = mark(2)], z = mark(9)].outer.x`;
		const result = Program().compile(`mark = (n: Int32): Int32 { n >> out; next n };
make = (n: Int32): String { n >> out; next 'abc' };
main {
	length(${field('make(7)')}) >> out;
	capacity(${field('Buffer<Int32>(mark(4))')}) >> out;
	(${field('make(8)')} == 'abc' ? 1 : 0) >> out
}`);
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		a.ok(WebAssembly.validate(result.bytes));
		const output: string[] = [];
		const runtime = runWasm(result.bytes, text => output.push(text));
		a.equal(runtime.exitCode, 0);
		a.equalValues(output, ['1', '7', '2', '9', '3', '1', '4', '2', '9', '4', '1', '8', '2', '9', '1']);
	});

	s.test('chained projections release owned receivers of sibling fields', (a: TestApi) => {
		const result = Program().compile(`type Point = [x: Int32];
make = (n: Int32): own Point { [x = n] };
spin = (i: Int32, total: Int32): Int32 {
	i >= 100000 ? total : spin(i + 1, total + length([outer = [x = 'abc', y = make(i).x], z = 2].outer.x))
};
main { spin(0, 0) >> out }`);
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		a.ok(WebAssembly.validate(result.bytes));
		const output: string[] = [];
		const runtime = runWasm(result.bytes, text => output.push(text));
		a.equal(runtime.exitCode, 0);
		a.equalValues(output, ['300000']);
		a.ok(runtime.pages <= 3);
	});

	s.test('chained literal fields release temporary buffers after header reads and equality', (a: TestApi) => {
		const field = '[outer = [x = Buffer<Int32>(4), y = 1], z = 2].outer.x';
		for (const [expr, expected] of [
			[`length(${field})`, '400000'],
			[`capacity(${field})`, '400000'],
			[`(${field} == Buffer<Int32>(4) ? 1 : 0)`, '0'],
		]) {
			const result = Program().compile(`spin = (i: Int32, total: Int32): Int32 {
	i >= 100000 ? total : spin(i + 1, total + ${expr})
};
main { spin(0, 0) >> out }`);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			a.ok(WebAssembly.validate(result.bytes));
			const output: string[] = [];
			const runtime = runWasm(result.bytes, text => output.push(text));
			a.equal(runtime.exitCode, 0);
			a.equalValues(output, [expected]);
			a.ok(runtime.pages <= 3);
		}
	});

	s.test('chained literal fields preserve borrows and evaluate the selected initializer once', (a: TestApi) => {
		const field = '[outer = [x = b, y = 1], z = 2].outer.x';
		const result = Program().compile(`make = (i: Int32): String { i >> out; next 'b\${i}' };
main {
	b = Buffer<Int32>(4);
	length(${field}) >> out;
	capacity(${field}) >> out;
	(${field} == b ? 1 : 0) >> out;
	other = Buffer<Int32>(4);
	(b == other ? 1 : 0) >> out;
	length([outer = [x = make(7), y = 1], z = 2].outer.x) >> out
}`);
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		a.ok(WebAssembly.validate(result.bytes));
		const output: string[] = [];
		const runtime = runWasm(result.bytes, text => output.push(text));
		a.equal(runtime.exitCode, 0);
		a.equalValues(output, ['4', '4', '1', '0', '7', '2']);
	});

	s.test('length preserves borrowed literal fields and evaluates the selected initializer once', (a: TestApi) => {
		const result = Program().compile(`make = (i: Int32): String { i >> out; next 'b\${i}' };
main {
	text = 'a\${1}';
	length([x = text, y = 1].x) >> out;
	length([x = make(7), y = 1].x) >> out;
	text >> out
}`);
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		const output: string[] = [];
		const runtime = runWasm(result.bytes, text => output.push(text));
		a.equal(runtime.exitCode, 0);
		a.equalValues(output, ['2', '7', '2', 'a1']);
	});

	s.test('bound borrowed temporaries release at the final derived use', (a: TestApi) => {
		const source = `id = (b: Buffer<Int32>): Buffer<Int32> { b };
main {
	alias = id(Buffer<Int32>(200000));
	derived = alias;
	length(derived) >> out;
	other = Buffer<Int32>(200000);
	length(other) >> out
}`;
		for (const debug of [false, true]) {
			const result = Program({ debug }).compile(source);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			const output: string[] = [];
			const runtime = runWasm(result.bytes, text => output.push(text));
			a.equalValues(output, ['200000', '200000']);
			a.ok(runtime.pages <= 16);
		}
	});

	s.test('borrowed tails and threads bound string record and buffer churn', (a: TestApi) => {
		for (const source of [
			`pick = (a: String, b: String, k: Int32): String { k > 0 ? a : b };
relay = (left: String, right: String, k: Int32): String { pick(left, right, k) };
step = (n: Int32): Int32 { length(relay('left\${n}', 'right\${n}', 0)) };`,
			`identity = <T>(value: T): T { value };
step = (n: Int32): Int32 { Buffer<Int32>(n % 10 + 1) -> identity() -> length() };`,
			`type Item = [text: String];
field = (item: Item): String { item.text };
step = (n: Int32): Int32 { [text = 'value\${n}'] >> field >> length };`,
		]) for (const debug of [false, true]) {
			const result = Program({ debug }).compile(`${source}
main { loop >> (i: Int32) { i >= 20000 ? break; step(i) > 100 ? break }; 'done' >> out }`);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			const output: string[] = [];
			const runtime = runWasm(result.bytes, text => output.push(text));
			a.equalValues(output, ['done']);
			a.ok(runtime.pages <= 4);
		}
	});

	s.test('borrow contracts survive replaced files and interleaved readonly emission', (a: TestApi) => {
		let source = '';
		const program = Program({ sys: { readFile: () => source, readBytes: () => new Uint8Array() } });
		const preparedInputs = [];
		for (const [body, expected] of [['left', [0]], ['right', [1]], ["'static'", []]] as const) {
			source = `export pick = (left: String, right: String): String { ${body} };
export target = (): Int32 { length(pick('first\${1}', 'other\${2}')) }`;
			const result = program.compileFile('/borrow.gb');
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			const definition = result.ast.children.find(node => node.kind === 'def' && node.symbol.name === 'pick');
			a.assert(definition?.kind === 'def' && definition.value.kind === 'fn');
			a.equalValues(definition.value.symbol.returnBorrowOrigins, [...expected]);
			const prepared = program.prepareAst(result.ast);
			const hostExports = result.ast.children.filter((node): node is NodeMap['def'] => node.kind === 'def' && !!(node.symbol.flags & Flags.Export));
			preparedInputs.push({ prepared, hostExports, expected: 6 });
		}
		source = `export target = (): String { local = 'value\${1}'; alias = local; next alias }`;
		a.ok(program.compileFile('/borrow.gb').errors.length > 0);
		const inputs = preparedInputs.map(input => ({ ...input, unchanged: snapshotGraph(input.prepared) }));
		for (let attempt = 0; attempt < 2; attempt++) for (const { prepared, hostExports, unchanged, expected } of inputs) {
			const target = instantiateWasm(compileWasm({ prepared, hostExports })).exports.target;
			a.assert(typeof target === 'function');
			a.equal(target(), expected);
			a.equalValues(unchanged(), []);
		}
	});

	s.test('shared ownership uses overload templates and selected return contracts', (a: TestApi) => {
		const program = Program();
		const parsed = program.parse(`pick = (value): own String { 'fresh\${1}' } | (value: Int32): String { 'static' };
main { a = pick(7); length(a) >> out; b = pick('text'); length(b) >> out }`);
		checker(parsed).run();
		a.equalValues(parsed.errors, []);
		const prepared = program.prepareAst(parsed.root);
		const unchanged = snapshotGraph(prepared);
		const preparation = prepared.createContext();
		const facts = preparation.createOwnership();
		const definition = parsed.root.children.find(node => node.kind === 'def');
		a.assert(definition?.kind === 'def');
		const arms = dispatchArms(definition.value);
		a.assert(arms);
		const templates = new Map<Symbol, NodeMap['fn']>();
		for (const arm of arms) {
			a.assert(arm.kind === 'fn');
			templates.set(arm.symbol, arm);
		}
		const context = { environment: preparation.createEnvironment(), templates };
		const main = parsed.root.children.find(node => node.kind === 'main');
		a.assert(main?.kind === 'main');
		for (const node of main.children.filter(child => child.kind === 'def')) {
			a.assert(node.value.kind === 'call');
			a.equal(facts.ownableExpr(node.value, context), node.symbol.name === 'b');
		}
		a.equalValues(unchanged(), []);
	});
	s.test('shared ownership facts are specialization scoped and retain checked provenance', (a: TestApi) => {
		const program = Program();
		const parsed = program.parse(`identity = <T>(value: own T): own T { value };
borrow = (value: String): String { value };
choose = (left: var Buffer<Int32>, right: var Buffer<Int32>, first: Bool = true): var Buffer<Int32> { first ? left : right };
main {
	left = Buffer<Int32>(1); right = Buffer<Int32>(2);
	one = choose(left, right, true); length(one) >> out;
	two = choose(left, right, void); length(two) >> out;
	length(borrow('x\${1}')) >> out; identity(7) >> out
}`);
		checker(parsed).run();
		a.equalValues(parsed.errors, []);
		const prepared = program.prepareAst(parsed.root);
		const unchanged = snapshotGraph(prepared);
		const first = prepared.createContext();
		const second = prepared.createContext();
		const facts = first.createOwnership();
		const other = second.createOwnership(true);
		const firstScope = { environment: first.createEnvironment() };
		const secondScope = { environment: second.createEnvironment() };
		const definitions = parsed.root.children.filter(node => node.kind === 'def');
		const identity = definitions.find(node => node.symbol.name === 'identity')?.value;
		const borrow = definitions.find(node => node.symbol.name === 'borrow')?.value;
		const choose = definitions.find(node => node.symbol.name === 'choose')?.value;
		a.assert(identity?.kind === 'fn');
		a.assert(borrow?.kind === 'fn');
		a.assert(choose?.kind === 'fn');
		const statement = identity.statements?.[0];
		a.assert(statement?.kind === 'next' && statement.children?.[0]);
		const value = statement.children[0];
		const parameter = identity.parameters?.[0];
		a.assert(parameter);
		firstScope.environment.types.set(parameter.symbol, BaseTypes.Int32);
		secondScope.environment.types.set(parameter.symbol, BaseTypes.String);
		const main = parsed.root.children.find(node => node.kind === 'main');
		a.assert(main?.kind === 'main');
		const locals = main.children.filter(node => node.kind === 'def');
		const left = locals.find(node => node.symbol.name === 'left');
		const right = locals.find(node => node.symbol.name === 'right');
		a.assert(left && right);
		for (let attempt = 0; attempt < 2; attempt++) {
			facts.initialize(firstScope);
			other.initialize(secondScope);
			a.equal(facts.fnReturnsOwned(identity, firstScope), true);
			a.equal(other.fnReturnsOwned(identity, secondScope), true);
			a.equal(facts.fnReturnsOwned(borrow, firstScope), false);
			a.equal(facts.ownableExpr(value, firstScope), true);
			a.equal(other.ownableExpr(value, secondScope), false);
			a.equalValues(facts.ownedParameters(identity.symbol, firstScope.environment), [true]);
			a.equalValues(other.ownedParameters(choose.symbol, secondScope.environment), [false, false, false]);
			const child = { environment: first.createEnvironment(firstScope.environment) };
			a.equalValues(facts.ownedParameters(identity.symbol, child.environment), [true]);
			for (const name of ['one', 'two']) {
				const call = locals.find(node => node.symbol.name === name)?.value;
				a.assert(call?.kind === 'call');
				const origins = facts.returnedBorrowArguments(call, firstScope);
				a.assert(origins);
				const [leftOrigin, rightOrigin] = origins;
				a.assert(leftOrigin?.kind === 'ident');
				a.assert(rightOrigin?.kind === 'ident');
				a.equal(leftOrigin.symbol, left.symbol);
				a.equal(rightOrigin.symbol, right.symbol);
			}
			a.equalValues(unchanged(), []);
		}
		a.throws(() => compileLlvm(parsed.root));
		a.equal(facts.fnReturnsOwned(identity, firstScope), true);
		a.equalValues(unchanged(), []);
	});
	s.test('shared call provenance binds valid named and data-block arguments', (a: TestApi) => {
		const source = `main {
	source0 = Buffer<Int32>(0); dest0 = Buffer<Int32>(0);
	three = transfer(destination = dest0, source = source0); length(three) >> out;
	source1 = Buffer<Int32>(0); dest1 = Buffer<Int32>(0);
	four = transfer([source1, dest1]); length(four) >> out
}`;
		const program = Program();
		const parsed = program.parse(source);
		checker(parsed).run();
		a.equalValues(parsed.errors, []);
		const prepared = program.prepareAst(parsed.root);
		const unchanged = snapshotGraph(prepared);
		const preparation = prepared.createContext();
		const facts = preparation.createOwnership();
		const context = { environment: preparation.createEnvironment() };
		const main = parsed.root.children.find(node => node.kind === 'main');
		a.assert(main?.kind === 'main');
		const locals = main.children.filter(node => node.kind === 'def');
		for (const [name, destination] of [['three', 'dest0'], ['four', 'dest1']]) {
			const call = locals.find(node => node.symbol.name === name)?.value;
			a.assert(call?.kind === 'call');
			const origin = facts.returnedBorrowArguments(call, context)?.[0];
			a.assert(origin?.kind === 'ident');
			a.equal(origin.symbol.name, destination);
		}
		a.equalValues(unchanged(), []);
	});
	s.test('ownership extraction preserves cleanup and repeated checked inputs', (a: TestApi) => {
		const sources = [
			`make = (n: Int32): own String { '\${n}' };
consume = (s: own String): Int32 { length(s) };
main { consume(make(12)) >> out }`,
			`identity = <T>(value: own T): own T { value };
main { identity(12) >> out; length(identity('x\${1}')) >> out }`,
			`borrow = (s: String): String { s };
main { value = 'x\${1}'; alias = borrow(value); length(alias) + length(value) >> out }`,
			`main { record = [text = 'x\${1}', values = Buffer<Int32>(2)];
set(record.values, 0, 7); length(record.text) + get(record.values, 0) >> out }`,
		];
		const expected = [['2'], ['12', '2'], ['4'], ['9']];
		for (const [index, source] of sources.entries()) {
			for (const debug of [false, true]) {
				const program = Program({ debug });
				const compiled = program.compile(source);
				a.equalValues(compiled.errors, []);
				const unchanged = snapshotGraph(compiled.ast);
				for (let attempt = 0; attempt < 2; attempt++) {
					const output: string[] = [];
					runWasm(program.compileAst(compiled.ast), value => output.push(value));
					a.equalValues(output, expected[index]);
					a.equalValues(unchanged(), []);
				}
			}
		}
	});
	s.test('shared expression facts preserve context isolation and semantic emissions', (a: TestApi) => {
		const program = Program();
		const parsed = program.parse(`identity = <T>(value: T): T { value };
echo = (value): Int32 { $ };
forward = (value): Float64 { identity($) };
emit = (n: Int32): Void { n >> out };
apply = <T, U>(value: T, f: (T): U): U { f(value) };
pair = <T>(value: T): { T, T } { next value; next value };
stream = <T>(value: T): { ...T } { next value; next value };
main {
	literal = 7; reference = literal; record = [count = 7]; member = record.count;
	constructor = Int8(7); called = identity(7); conditional = reference > 0 ? 7 : 8;
	fallback = emit(7) ?? 7; pipe = 7 >> identity; thread = 7 -> identity();
	dispatch = 7 >> Int32 { $ } | String { length($) };
	[literal, reference, member, constructor, called, conditional, fallback, pipe, thread, dispatch] >> out;
	apply(7, echo) >> out; pair(7) >> out; stream(7) >> out; forward(1.5) >> out; dispatch >> out
}`);
		checker(parsed).run();
		a.equalValues(parsed.errors, []);
		const prepared = program.prepareAst(parsed.root);
		const unchanged = snapshotGraph(prepared);
		const first = prepared.createContext();
		const second = prepared.createContext();
		const firstScope = { environment: first.createEnvironment(), inputType: BaseTypes.Float64 };
		const secondScope = { environment: second.createEnvironment(), inputType: BaseTypes.String };
		firstScope.environment.typeArguments.set('U', BaseTypes.Float64);
		secondScope.environment.typeArguments.set('U', BaseTypes.Int32);
		const definitions = new Map<string, NodeMap['def']>();
		const nodes: Node[] = [];
		const walk = (node: Node): void => {
			nodes.push(node);
			if (node.kind === 'def' && node.symbol.name) definitions.set(node.symbol.name, node);
			for (const child of childNodes(node)) if (child) walk(child);
		};
		walk(parsed.root);
		const definition = (name: string) => {
			const node = definitions.get(name);
			a.assert(node);
			return node.value;
		};
		const dollar = nodes.find(node => node.kind === '$');
		a.assert(dollar);
		for (let attempt = 0; attempt < 2; attempt++) {
			a.equal(first.expressionType(dollar, firstScope), BaseTypes.Float64);
			a.equal(second.expressionType(dollar, secondScope), BaseTypes.String);
			for (const name of ['literal', 'reference', 'member', 'called', 'conditional', 'fallback', 'pipe', 'thread', 'dispatch'])
				a.equal(first.expressionType(definition(name), firstScope), BaseTypes.Int32);
			a.equal(first.expressionType(definition('constructor'), firstScope), BaseTypes.Int8);
			const forward = definition('forward');
			a.assert(forward.kind === 'fn');
			const forwarded = forward.statements?.[0];
			a.assert(forwarded?.kind === 'next' && forwarded.children?.[0]);
			a.equal(first.expressionType(forwarded.children[0], firstScope), BaseTypes.Float64);
			a.equal(second.expressionType(forwarded.children[0], secondScope), BaseTypes.String);
			const pair = definition('pair');
			const stream = definition('stream');
			a.assert(pair.kind === 'fn' && stream.kind === 'fn');
			const bindings = new Map([['T', BaseTypes.String]]);
			const identity = definition('identity');
			a.assert(identity.kind === 'fn');
			a.equal(first.functionResult(identity.symbol, bindings).type, BaseTypes.String);
			a.equalValues(first.functionResult(pair.symbol, bindings).emission?.elements, [BaseTypes.String, BaseTypes.String]);
			a.equal(first.functionResult(stream.symbol, bindings).emission?.rest, BaseTypes.String);
			const apply = definition('apply');
			a.assert(apply.kind === 'fn');
			const statement = apply.statements?.[0];
			a.assert(statement?.kind === 'next');
			const call = statement.children?.[0];
			a.assert(call?.kind === 'call');
			const callee = call.children[0];
			a.assert(callee.kind === 'ident');
			firstScope.environment.bindings.set(callee.symbol, forward.symbol);
			a.equal(first.expressionType(call, firstScope), BaseTypes.Float64);
			a.equal(second.expressionType(call, secondScope), BaseTypes.Int32);
			const reference = definition('reference');
			a.assert(reference.kind === 'ident');
			firstScope.environment.types.set(reference.symbol, BaseTypes.Int64);
			a.equal(first.expressionType(reference, firstScope), BaseTypes.Int64);
			a.equal(second.expressionType(reference, secondScope), BaseTypes.Int32);
			firstScope.environment.types.delete(reference.symbol);
			const thread = definition('thread');
			a.assert(thread.kind === '->');
			const stage = thread.children[1];
			a.assert(stage?.kind === 'call' && stage.children[0].kind === 'ident');
			const target = stage.children[0].symbol;
			firstScope.environment.types.set(target, BaseTypes.Unknown);
			try {
				a.equal(first.threadResolution(stage, firstScope)?.target === identity.symbol, true);
			} finally {
				firstScope.environment.types.delete(target);
			}
			a.equalValues(unchanged(), []);
		}
		a.throws(() => compileLlvm(parsed.root));
		a.equal(first.expressionType(definition('called'), firstScope), BaseTypes.Int32);
		a.equalValues(unchanged(), []);
	});
	s.test('SDK nodes are the same GB AST before and after checking', (a: TestApi) => {
		const parsed = Program().parse(`add = (a: Int32, b: Int32): Int32 { a + b }; main { result = add(1, 2); result >> out }`);
		type SdkNodes = AstNodeMap<CompilerAstContext>;
		const root: SdkNodes['root'] = parsed.root;
		const definition = parsed.root.children.find(node => node.kind === 'def' && node.symbol.name === 'add');
		a.assert(definition?.kind === 'def' && definition.value.kind === 'fn');
		const sharedDefinition: SdkNodes['def'] = definition;
		const fn: SdkNodes['fn'] = definition.value;
		const main = root.children.find(node => node.kind === 'main');
		const result = main?.statements[0];
		a.assert(result?.kind === 'def');
		const children = fn.children;
		const symbol = fn.symbol;
		const resultSymbol = result.symbol;
		a.equal(resultSymbol.type, undefined);
		checker(parsed).run();
		a.equalValues(parsed.errors, []);
		a.equal(parsed.root, root);
		a.equal(main?.statements[0], result);
		a.equal(result.symbol, resultSymbol);
		a.equal(resultSymbol.type, BaseTypes.Int32);
		a.equal(sharedDefinition.value, fn);
		a.equal(fn.children, children);
		a.equal(fn.symbol, symbol);
		a.equalValues(fn.parameters?.map(parameter => parameter.symbol.name), ['a', 'b']);
		a.equal(fn.symbol.parameters?.[0]?.type, BaseTypes.Int32);
		a.equal(fn.statements?.[0]?.kind, 'next');
	});
	s.test('shared numeric facts distinguish guards, signedness and conversion bounds', (a: TestApi) => {
		const program = Program();
		const parsed = program.parse(`divide = (a: Int64, b: Uint32): Int64 | DivByZero | NumericOverflow { a / b };
main { divide(Int64(7), Uint32(2)) >> Int64 { $ } | Error { Int64(0) } >> out }`);
		checker(parsed).run();
		a.equalValues(parsed.errors, []);
		const definition = parsed.root.children.find(node => node.kind === 'def' && node.symbol.name === 'divide');
		a.assert(definition?.kind === 'def' && definition.value.kind === 'fn');
		const statement = definition.value.statements?.[0];
		a.assert(statement?.kind === 'next');
		const node = statement.children?.[0];
		a.assert(node?.kind === '/');
		const unchanged = snapshotGraph(parsed.root);
		const dynamic: NumericOperationFacts<Type> = numericOperation(node, BaseTypes.Int64, BaseTypes.Uint32, { value: undefined });
		a.equal(dynamic.valueType, BaseTypes.Int64);
		a.equal(dynamic.unsigned, true);
		a.equal(dynamic.wide, true);
		a.equal(dynamic.signedMinimum, -(1n << 63n));
		a.ok(dynamic.zeroError);
		a.ok(dynamic.overflowError);
		for (const divisor of [0, -1, 2]) {
			const facts = numericOperation(node, BaseTypes.Int32, BaseTypes.Int32, { value: divisor });
			a.equal(!!facts.overflowError, divisor === -1);
			a.ok(facts.zeroError);
			a.equal(facts.signedMinimum, -0x80000000n);
		}
		const unsigned = numericOperation(node, BaseTypes.Uint64, BaseTypes.Int32);
		a.equal(unsigned.valueType, BaseTypes.Uint64);
		a.equal(unsigned.overflowError, undefined);
		const floating = numericOperation(node, BaseTypes.Float32, BaseTypes.Int64);
		a.equal(floating.valueType, BaseTypes.Float32);
		a.equal(floating.zeroError, undefined);
		a.equal(floating.overflowError, undefined);
		const conversion = numericConversion(BaseTypes.Int8, node.children[0], BaseTypes.Float64);
		a.assert(conversion);
		a.equal(conversion.checked, true);
		a.equal(conversion.minimum, -128);
		a.equal(conversion.maximum, 128);
		const wideConversion = numericConversion(BaseTypes.Uint64, node.children[0], BaseTypes.Float64);
		a.assert(wideConversion);
		a.equal(wideConversion.maximum, 2 ** 64);
		a.equalValues(unchanged(), []);
	});
	s.test('generic multi-emit calls preserve tagged arguments across emissions', (a: TestApi) => {
		const probe = 'probe = <T>(x: T) { x, x };';
		const divide = 'divide = (n: Int32): Int32 | DivByZero | NumericOverflow { 3 / n };';
		const dispatch = 'Int32 { $ } | DivByZero { 7 } | NumericOverflow { 8 }';
		checkBorrowedCall(a, `${probe} ${divide} main { probe(divide(3)) >> out }`, ['1', '1']);
		checkBorrowedCall(a, `${probe} ${divide}
main {
	probe(divide(0)) >> ${dispatch} >> out;
	probe(divide(3)) >> ${dispatch} >> out
}`, ['7', '7', '1', '1']);
		checkBorrowedCall(a, `${probe} main { probe(1) >> out }`, ['1', '1']);
	});
	s.test('anonymous division keeps the lexical function without a file', (a: TestApi) => {
		const source = `divide = (a: Int32, b: Int32): Int32 | DivByZero | NumericOverflow { a / b };
main { divide(1, 0) >> out }`;
		for (const debug of [false, true]) {
			const { bytes, errors } = Program({ debug }).compile(source);
			a.equalValues(errors, []);
			a.assert(bytes);
			let output = '';
			runWasm(bytes, value => output += value);
			a.equal(output, 'DivByZero at divide:1');
		}
	});
	for (const [type, value, expected] of [
		['Float32', '1.5', '-1.5'],
		['Int64', '4294967296', '-4294967296'],
		['Float64', '1.5', '-1.5'],
		['Int32', '1', '-1'],
	]) {
		const input = `${type}(${value})`;
		for (const source of [
			`main { (-${input}) >> out }`,
			`neg = (x: ${type}): ${type} { -x }; main { neg(${input}) >> out }`,
		]) {
			s.test(`direct Wasm unary minus: ${source}`, (a: TestApi) => {
				const result = Program().compile(source);
				a.equalValues(result.errors, []);
				a.assert(result.bytes);
				a.ok(WebAssembly.validate(result.bytes));
				let output = '';
				runWasm(result.bytes, value => output += value);
				a.equal(output, expected);
			});
		}
	}
	for (const [type, values, extension] of [
		['Uint32', ['2147483647', '2147483648', '4000000000', '4294967295'], 'zext'],
		['Int32', ['-1'], 'sext'],
	] as const) {
		for (const expr of ['Int64(x)', 'x + Int64(0)']) {
			s.test(`Wasm and LLVM widen ${type} in ${expr}`, (a: TestApi) => {
				const calls = values.map(value => `check(${type}(${value})) >> out`);
				const source = `check = (x: ${type}): Int64 { ${expr} };
main { ${calls.join('; ')} }`;
				const wasm = Program().compile(source);
				a.equalValues(wasm.errors, []);
				a.assert(wasm.bytes);
				a.ok(WebAssembly.validate(wasm.bytes));
				const output: string[] = [];
				runWasm(wasm.bytes, text => output.push(text));
				a.equalValues(output, [...values]);

				const native = Program().compile(source, { target: 'llvm' });
				a.equalValues(native.errors, []);
				a.assert(native.ir);
				a.ok(native.ir.includes(`${extension} i32 %arg0 to i64`));
			});
		}
	}
	for (const [type, value, positive, conversion] of [
		['Uint32', '4000000000', 'true', 'uitofp'],
		['Int32', '-1', 'false', 'sitofp'],
	] as const) {
		for (const [expr, resultType, expected, width] of [
			['Float32(x)', 'Float32', value, 'float'],
			['Float64(x)', 'Float64', value + '.0', 'double'],
			['x + Float32(0.0)', 'Float32', value, 'float'],
			['x > Float32(0.0)', 'Bool', positive, 'float'],
		] as const) {
			s.test(`Wasm and LLVM preserve ${type} signedness in ${expr}`, (a: TestApi) => {
				const source = `check = (x: ${type}): ${resultType} { ${expr} };
main { check(${type}(${value})) >> out }`;
				const wasm = Program().compile(source);
				a.equalValues(wasm.errors, []);
				a.assert(wasm.bytes);
				a.ok(WebAssembly.validate(wasm.bytes));
				let output = '';
				runWasm(wasm.bytes, text => output += text);
				a.equal(output, expected);

				const native = Program().compile(source, { target: 'llvm' });
				a.equalValues(native.errors, []);
				a.assert(native.ir);
				a.ok(new RegExp(`${conversion} i32 %[^ ]+ to ${width}`).test(native.ir));
			});
		}
	}
	for (const [type, width, equal] of [
		['Float32', 'float', true],
		['Float64', 'double', false],
	] as const) {
		for (const [expr, predicate, expected] of [
			['x == y', 'oeq', equal],
			['y == x', 'oeq', equal],
			['x < y', 'olt', !equal],
			['y > x', 'ogt', !equal],
		] as const) {
			s.test(`Wasm and LLVM compare ${type} and Int32 at 2^24: ${expr}`, (a: TestApi) => {
				const source = `check = (x: ${type}, y: Int32): Bool { ${expr} };
main { check(${type}(16777216), 16777217) >> out }`;
				const wasm = Program().compile(source);
				a.equalValues(wasm.errors, []);
				a.assert(wasm.bytes);
				let output = '';
				runWasm(wasm.bytes, text => output += text);
				a.equal(output, String(expected));

				for (const target of ['llvm', 'llvm-wasm'] as const) {
					const result = Program().compile(source, { target });
					a.equalValues(result.errors, []);
					a.assert(result.ir);
					a.ok(result.ir.includes(`sitofp i32 %arg1 to ${width}`), target);
					a.ok(result.ir.includes(`fcmp ${predicate} ${width} `), target);
				}
			});
		}
	}
	s.test('direct Wasm compares Float32 operands at their common width', (a: TestApi) => {
		const program = Program();
		for (const [op, less, equal, greater] of [
			['==', false, true, false],
			['!=', true, false, true],
			['<', true, false, false],
			['<=', true, true, false],
			['>', false, false, true],
			['>=', false, true, true],
		] as const) {
			const expressions: string[] = [];
			const expected: boolean[] = [];
			for (const [x, y, value] of [[1, 2, less], [1, 1, equal], [2, 1, greater]] as const) {
				const left = `Float32(${x}.0)`;
				const right = `Float32(${y}.0)`;
				for (const expr of [
					`${left} ${op} ${right}`,
					`compare(${left}, ${right})`,
					`${left} ${op} ${y}.0`,
					`${x}.0 ${op} ${right}`,
					`${left} ${op} ${y}`,
					`${x} ${op} ${right}`,
					`${x}.0 ${op} ${y}.0`,
				]) {
					expressions.push(expr);
					expected.push(value);
				}
			}
			expressions.push(`Float32(1.0) ${op} 1.00000001`);
			expected.push(less);
			const result = program.compile(`
compare = (x: Float32, y: Float32): Bool { x ${op} y };
main { ${expressions.map(expr => `(${expr}) >> out`).join('; ')} }`);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			a.ok(WebAssembly.validate(result.bytes), op);
			let output = '';
			runWasm(result.bytes, value => output += value);
			a.equal(output, expected.join(''), op);
		}
	});
	for (const [type, mask, shifted] of [
		['Uint8', '255', '127'],
		['Uint16', '65535', '32767'],
		['Int8', '-1', '-1'],
		['Int16', '-1', '-1'],
		['Uint32', '4294967295', '2147483647'],
		['Uint64', '18446744073709551615', '9223372036854775807'],
		['Int32', '-1', '-1'],
		['Int64', '-1', '-1'],
	] as const) {
		const signed = type.startsWith('Int');
		const width = type.endsWith('64') ? 'i64' : 'i32';
		for (const use of ['return', 'output', 'shift']) {
			s.test(`${type} complement: ${use}`, (a: TestApi) => {
				const expression = use === 'shift' ? '((~x) :> 1)' : '(~x)';
				const source = use === 'return'
					? `f = (x: ${type}): ${type} { ~x }; main { f(${type}(0)) >> out }`
					: `f = (x: ${type}) { ${expression} >> out }; main { f(${type}(0)) }`;
				const wasm = Program().compile(source);
				a.equalValues(wasm.errors, []);
				a.assert(wasm.bytes);
				a.ok(WebAssembly.validate(wasm.bytes));
				let output = '';
				runWasm(wasm.bytes, text => output += text);
				a.equal(output, use === 'shift' ? shifted : mask);

				for (const target of ['llvm', 'llvm-wasm'] as const) {
					const result = Program().compile(source, { target });
					a.equalValues(result.errors, []);
					a.assert(result.ir);
					const ir = result.ir;
					const call = /@gb\.out\.integer\(i64 (%\w+), i1 (true|false)\)/.exec(ir);
					a.assert(call);
					a.equal(call[2], String(signed));
					if (type.endsWith('8') || type.endsWith('16')) {
						const bits = type.endsWith('8') ? 'i8' : 'i16';
						const normalized = /(%\w+) = xor i32 %arg0, -1\s+(%\w+) = trunc i32 \1 to (i8|i16)\s+%\w+ = (sext|zext) \3 \2 to i32/.exec(ir);
						a.assert(normalized);
						a.equal(normalized[3], bits);
						a.equal(normalized[4], signed ? 'sext' : 'zext');
					}
					if (width === 'i32')
						a.ok(ir.includes(`${call[1]} = ${signed ? 'sext' : 'zext'} i32 `), target);
					if (use === 'shift')
						a.ok(ir.includes(`${signed ? 'ashr' : 'lshr'} ${width} `), target);
				}
			});
		}
	}
	s.test('integer complement folds exactly at the safe integer boundary', (a: TestApi) => {
		const program = Program();
		for (const [operand, expected] of [
			['9007199254740990', '-9007199254740991'],
			['9007199254740991', '-9007199254740992'],
		] as const) {
			const source = `main { ~${operand} >> out }`;
			const wasm = program.compile(source);
			a.equalValues(wasm.errors, []);
			a.assert(wasm.bytes);
			let output = '';
			runWasm(wasm.bytes, value => output += value);
			a.equal(output, expected);
			for (const target of ['llvm', 'llvm-wasm'] as const) {
				const result = program.compile(source, { target });
				a.equalValues(result.errors, []);
				a.assert(result.ir);
				a.ok(result.ir.includes(`@gb.out.integer(i64 ${expected}, i1 true)`), target);
			}
		}
	});
	s.test('Bare generic stages check each emitted input', (a: TestApi) => {
		const program = Program();
		const numeric = 'numeric = <U: Int32 | Float64>(x: U): U { x };';
		const first = 'first = <U: Int32 | Float64>(x: U, y: Int32): U { x };';
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			for (const source of [
				`${numeric} main { (1, 'hi') >> numeric >> out }`,
				`${numeric} main { (Float64(1), 'hi') >> numeric >> out }`,
				`${numeric} main { { 'hi' } >> numeric >> out }`,
				`${numeric} main { { Float64(1), 'hi' } >> numeric >> out }`,
				`${first} main { 1 >> { ['hi', 0], [1, 0] } >> first >> out }`,
				`${first} main { (['hi', 0], [1, 0]) >> first >> out }`,
				`${first} f = (flag: Bool) { (flag ? ['hi', 0] : [1, 0]) >> first >> out }; main { f(true) }`,
				`${first} f = (flag: Bool) { 1 >> { flag ? ['hi', 0] : [1, 0] } >> first >> out }; main { f(true) }`,
			]) {
				const bad = program.compile(source, { target });
				a.equal(bad.errors.length, 1);
				a.ok(bad.errors[0]?.message.includes('does not satisfy constraint'));
				a.equal(bad.bytes, undefined);
				a.equal(bad.ir, undefined);
			}
		}
	});
	s.test('Generic constraints apply to nested calls, threads and bare pipeline stages', (a: TestApi) => {
		const program = Program();
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			for (const call of ['numeric(y)', 'y -> numeric()', 'y >> numeric', undefined]) {
				const numeric = 'numeric = <U: Int32 | Float64>(x: U): U { x };';
				const source = call ? `${numeric} f = <T>(y: T) { ${call} >> out };` : numeric;
				const invalid = call
					? `${source} main { f('hi'); f('hi') }`
					: `${source} main { 'hi' >> numeric >> out }`;
				const bad = program.compile(invalid, { target });
				a.equal(bad.errors.length, 1);
				a.equal(bad.errors[0]?.message, `Type argument "'hi'" does not satisfy constraint "Int32 | Float64" for type parameter "U"`);
				if (!call || call === 'y >> numeric')
					a.equal(bad.errors[0]?.position.start, invalid.lastIndexOf('numeric'));
				a.equal(bad.bytes, undefined);
				a.equal(bad.ir, undefined);

				const valid = call
					? `${source} main { f(Int32(1)); f(Float64(1.5)) }`
					: `${source} main { (1, 2) >> numeric >> out; 1.5 >> numeric >> out;
						{ 1, 2 } >> numeric >> out; 1 >> { 1, 1.5 } >> numeric >> out }`;
				const good = program.compile(valid, { target });
				a.equalValues(good.errors, []);
				if (target === 'wasm') {
					a.assert(good.bytes);
					a.ok(WebAssembly.validate(good.bytes));
				} else a.assert(good.ir);
			}
		}
	});
	s.test('Direct Wasm pipes strings into imported union parameters', (a: TestApi) => {
		const compile = (type: string, input: string) => Program({ sys: {
			readFile: path => path === '/row.gb' ? `export acceptRow = (x:${type}):Void {}` :
				`m = @.row; main { ${input} >> m.acceptRow }`,
			readBytes: () => new Uint8Array(),
		} }).compileFile('/main.gb', { target: 'wasm' });
		const union = 'String | Int32';
		for (const type of [union, 'String']) {
			const result = compile(type, "'abc'");
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			a.ok(WebAssembly.validate(result.bytes));
			a.equal(runWasm(result.bytes).exitCode, 0);
		}
		const bad = compile(union, 'true');
		a.ok(bad.errors.some(error => error.message.includes('pipe stage does not consume')));
	});
	s.test('Union parameters retain anonymous tuple positions', (a: TestApi) => {
		const program = Program();
		const tuple = '[Buffer<Int32>,Int32]';
		const row = '[Buffer<Int32>(1),2]';
		const accept = (type: string) => `acceptRow = (x:${type}):Void {}`;
		const fn = accept(`String | ${tuple}`);
		const check = program.compile(`${fn}; main { acceptRow(${row}) }`);
		a.equalValues(check.errors, []);
		const def = check.ast.children.find(node => node.kind === 'def');
		a.assert(def?.kind === 'def' && def.value.kind === 'fn');
		const type = def.value.symbol.parameters?.[0]?.type;
		a.assert(type?.kind === 'type' && type.family === 'union');
		a.equalValues(type.members.map(member => member.name), ['String', '__data']);
		const data = type.members[1];
		a.assert(data?.kind === 'type' && data.family === 'data');
		const buffer = data.members[0]?.type;
		a.assert(buffer?.kind === 'type' && buffer.family === 'buffer');
		a.equal(buffer.elem, BaseTypes.Int32);
		a.equal(data.members[1]?.type, BaseTypes.Int32);

		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			const imported = (arg: string) => Program({ sys: {
				readFile: path => path === '/row.gb' ? `export ${fn}` :
					`m = @.row; main { m.acceptRow(${arg}) }`,
				readBytes: () => new Uint8Array(),
			} }).compileFile('/main.gb', { target });
			for (const arg of ['[2,2]', "[Buffer<Int32>(1),'x']"]) {
				const bad = program.compile(`${fn}; main { acceptRow(${arg}) }`, { target });
				for (const result of [bad, imported(arg)])
					a.ok(result.errors.some(error => error.message.includes('not assignable to parameter')));
			}
			const main = `main { acceptRow(${row}); acceptRow('abc'); ${row} >> acceptRow }`;
			for (const good of [
				program.compile(`${fn}; ${main}`, { target }),
				program.compile(`${accept(`${tuple} | String`)}; ${main}`, { target }),
				imported(row),
			]) {
				a.equalValues(good.errors, []);
				if (target === 'wasm') {
					a.assert(good.bytes);
					a.ok(WebAssembly.validate(good.bytes));
				} else a.assert(good.ir);
			}
		}
		const chain = program.compile(`${accept('String | Bool | Int32')}; main { acceptRow(${row}) }`);
		a.ok(chain.errors.some(error => error.message.includes('String | Bool | Int32')));
		const redundant = program.compile(accept('Void | Bool'));
		a.ok(redundant.errors.some(error => error.message.includes('Void is the union identity')));
	});
	s.test('Generic record parameters preserve labels and specialize each field', (a: TestApi) => {
		const box = 'type Box<T> = [x:T,y:Int32]; read = <T>(b:Box<T>):T { b.x };';
		const anonymous = 'read = <T>(b:[x:T,y:Int32]):T { b.x };';
		const tagCall = (parameter: string, argument = parameter) => `
			type Box<T> = [x:T];
			type Other<T> = [x:T];
			type Tag<T> = [id:Int32];
			read = (b:Tag<${parameter} >):Int32 { b.id };
			main { b:Tag<${argument} > = [id=1]; read(b) >> out }
		`;
		const nested = 'Buffer<Box<Int32> >';
		const program = Program();
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			for (const [prefix, message] of [
				['', 'pipe stage does not consume'],
				['(b:Bool):Bool { b } | ', 'No matching overload'],
			] as const) {
				for (const imported of [false, true]) {
					const pipe = (fields: string, y = 'T') => {
						const reader = `read = ${prefix}<T>(b:[x:T,y:${y}]):T { b.x }`;
						const main = `main { [${fields}] >> ${imported ? 'm.' : ''}read >> out }`;
						if (!imported) return program.compile(`${reader}; ${main}`, { target });
						return Program({ sys: {
							readFile: path => path === '/reader.gb' ? `export ${reader}` : `m = @.reader; ${main}`,
							readBytes: () => new Uint8Array(),
						} }).compileFile('/main.gb', { target });
					};
					const bad = pipe('x=1,y=true');
					a.ok(bad.errors.some(error => error.message.includes(message)));
					a.equal(bad.bytes, undefined);
					a.equal(bad.ir, undefined);
					a.equalValues(pipe('x=1,y=2').errors, []);
					a.equalValues(pipe('y=2,x=false', 'Int32').errors, []);
				}
			}
			for (const source of [
				anonymous + 'main { read([x=1,y=true]) >> out }',
				tagCall('Int32', 'Bool'),
				tagCall(nested, 'Buffer<Box<Bool> >'),
				tagCall(nested, 'Buffer<Other<Int32> >'),
				'read = <T>(b:[x:T,y:T]):T { b.x }; main { read([x=1,y=true]) >> out }',
				box + 'type Other<T> = [x:T,y:Int32]; main { b:Other<Int32> = [x=1,y=2]; read(b) >> out }',
			]) {
				const result = program.compile(source, { target });
				a.ok(result.errors.some(error => error.message.includes('not assignable')));
				a.equal(result.bytes, undefined);
				a.equal(result.ir, undefined);
			}
			for (const [source, expected] of [
				[tagCall(nested), ['1']],
				[tagCall('Box<Int32>'), ['1']],
				[tagCall('Buffer<Int32>'), ['1']],
				[box + 'main { b:Box<Int32> = [x=1,y=2]; read(b) >> out }', ['1']],
				[box + 'main { b:Box<Int32> = [x=1,y=2]; b >> read >> out }', ['1']],
				[anonymous + 'main { read([x=1,y=2]) >> out }', ['1']],
				[anonymous + 'main { read([y=2,x=false]) >> out; [y=2,x=false] >> read >> out }', ['false', 'false']],
				['read = <T>(b:[x:T]):T { b.x }; main { read([x=1]) >> out; !read([x=false]) >> out }', ['1', 'true']],
				['read = <T>(b:[x:T,Int32]):T { b.x }; main { read([x=1,2]) >> out }', ['1']],
			] as const) {
				const result = program.compile(source, { target });
				a.equalValues(result.errors, []);
				if (target === 'wasm') {
					a.assert(result.bytes);
					const output: string[] = [];
					a.equal(runWasm(result.bytes, text => output.push(text)).exitCode, 0);
					a.equalValues(output, [...expected]);
				} else a.assert(result.ir);
			}
		}
	});
	s.test('Generic positional parameters drop Void and collapse a sole member', (a: TestApi) => {
		checkBorrowedCall(a, 'read = <T>(x:T,b:[gone:Void,T]):T { x }; main { read(1,2) >> out }', ['1']);
		checkBorrowedCall(a, 'read = <T>(x:T,b:[Void,T]):T { x }; main { read(1,2) >> out }', ['1']);
		checkBorrowedCall(a, 'read = <T>(x:T,b:[Void,T,Bool]):T { x }; main { read(1,[2,true]) >> out }', ['1']);
	});
	s.test('Generic positional parameters check surviving fields and recover', (a: TestApi) => {
		const source = (last: string) =>
			`read = <T>(x:T,b:[Void,T,Bool]):T { x }; main { read(1,[2,${last}]) >> out }`;
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			const program = Program();
			const bad = program.compile(source('3'), { target });
			a.ok(bad.errors.some(error => error.message.includes('not assignable')));
			a.equal(bad.bytes, undefined);
			a.equal(bad.ir, undefined);
			const good = program.compile(source('true'), { target });
			a.equalValues(good.errors, []);
			a.assert(target === 'wasm' ? good.bytes : good.ir);
		}
	});
	s.test('Thread and nested call arguments are checked after generic specialization', (a: TestApi) => {
		const program = Program();
		const g = 'g = (y: Bool): Bool { !y }';
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			for (const [definitions, chain] of [
				[g, 'x -> g()'],
				['g = <U>(y: Bool, z: U): Bool { !y }', 'g(x, 1)'],
				['h = (b: Bool, y: Bool): Bool { b && y }', 'true -> h(x)'],
				[`${g}; id = <U>(v: U): U { v }`, 'x -> id() -> g()'],
			]) {
				const source = `${definitions}; f = <T>(x: T) { ${chain} >> out }`;
				const bad = program.compile(`${source}; main { f(Int64(1)); f(Int64(1)) }`, { target });
				a.equal(bad.errors.length, 1);
				if (chain === 'g(x, 1)') a.equal(bad.errors[0]?.position.start, source.indexOf('x, 1'));
				a.equal(bad.errors[0]?.message, 'Argument of type "Int64" is not assignable to parameter of type "Bool".');
				a.equal(bad.bytes, undefined);
				a.equal(bad.ir, undefined);

				const good = program.compile(`${source}; main { f(true) }`, { target });
				a.equalValues(good.errors, []);
				if (target === 'wasm') {
					a.assert(good.bytes);
					a.ok(WebAssembly.validate(good.bytes));
				} else a.assert(good.ir);
			}
		}
	});
	s.test('Inline stages check the incoming type in each specialization', (a: TestApi) => {
		const program = Program();
		const source = (body: string, calls: string, identity = '{ $ }') =>
			`f = <T>(x: T) { x >> ${identity} >> { ${body} } >> out }; main { ${calls} }`;
		const splat = 'simd.sum(Vector<Float32>($))';
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			for (const [src, message] of [
				['pick = (n: Int32): Int32 | Bool { n > 0 ? 42 : false }; ' + source('$ == 1', 'f(pick(1))'),
					'Operator "==" cannot compare union values. Dispatch on the alternatives first.'],
				[source('!$', 'f(Int32(1))'), 'Operator "!" requires a Bool operand'],
				[source('!$', 'f(Int32(1))', '(y: T): T { y }'), 'Operator "!" requires a Bool operand'],
				[source(splat, 'f(true)'), 'Vector<Float32> splat requires a numeric scalar'],
			] as const) {
				const result = program.compile(src, { target });
				a.equalValues(result.errors.map(error => error.message), [message]);
				a.equal(result.bytes, undefined);
				a.equal(result.ir, undefined);
			}
			for (const [src, expected] of [
				[source(splat, 'f(Int32(1))'), ['4']],
				[source(splat, 'f(Int32(1))', '(y: T): T { y }'), ['4']],
				[source('$ == $', 'f(true); f(Int32(1))'), ['true', 'true']],
				[source('$ == $', 'f(Int32(1)); f(true)'), ['true', 'true']],
			] as const) {
				const result = program.compile(src, { target });
				a.equalValues(result.errors, []);
				if (target === 'wasm') {
					a.assert(result.bytes);
					a.ok(WebAssembly.validate(result.bytes));
					const output: string[] = [];
					runWasm(result.bytes, text => output.push(text));
					a.equalValues(output, [...expected]);
				} else a.assert(result.ir);
			}
		}
	});
	s.test('Buffer capacity requires Int32 before emission', (a: TestApi) => {
		const program = Program();
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			for (const capacity of ['Int64(1)', '1.5', 'true', '1']) {
				for (const source of [
					`main { b = Buffer<Int32>(${capacity}); length(b) >> out }`,
					`main { length(Buffer<Int32>(${capacity})) >> out }`,
					`f = <T>(x: T) { length(Buffer<Int32>(x)) }; main { f(${capacity}) >> out }`,
				]) {
					const result = program.compile(source, { target });
					if (capacity === '1') {
						a.equalValues(result.errors, []);
						if (target === 'wasm') {
							a.assert(result.bytes);
							a.ok(WebAssembly.validate(result.bytes));
						} else a.assert(result.ir);
					} else {
						a.equal(result.errors.length, 1);
						const error = result.errors[0];
						a.equal(error?.message, 'Buffer capacity must be an Int32');
						a.equal(error?.position.start, source.indexOf('Buffer'));
						a.equal(result.bytes, undefined);
						a.equal(result.ir, undefined);
					}
				}
			}
		}
	});
	s.test('Vector constructor operands are checked before emission', (a: TestApi) => {
		const program = Program();
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			const indexError = 'Vector load index must be an Int32';
			const loadError = 'Vector<Float32> load requires Buffer<Float32>';
			const buffer = 'b = Buffer<Float32>(4); ';
			const generic = 'f = <T>(b: Buffer<T>)';
			for (const [setup, args, operand, message, input] of [
				[buffer, 'b, Int64(0)', 'Int64(0)', indexError],
				[buffer, 'b, 1.5', '1.5', indexError],
				[buffer, 'b, true', 'true', indexError],
				['b = Buffer<Int32>(4); ', 'b, 0', 'b', loadError],
				[buffer, 'b, 0'],
				['', 'true', 'true', 'Vector<Float32> splat requires a numeric scalar'],
				['', '1'],
				[generic, 'b, 0', 'b', loadError, 'Int32'],
				[generic, 'b, 0', undefined, undefined, 'Float32'],
			] as const) {
				const vector = `Vector<Float32>(${args})`;
				for (const body of [
					`v = ${vector}; ${input ? 'next ' : ''}simd.sum(v)`,
					`simd.sum(${vector})`,
				]) {
					const source = input
						? `${setup} { ${body} }; main { f(Buffer<${input}>(4)) >> out }`
						: `main { ${setup}${body} >> out }`;
					const result = program.compile(source, { target });
					if (!operand) {
						a.equalValues(result.errors, []);
						if (target === 'wasm') {
							a.assert(result.bytes);
							a.ok(WebAssembly.validate(result.bytes));
						} else a.assert(result.ir);
					} else {
						a.equal(result.errors.length, 1);
						const error = result.errors[0];
						a.equal(error?.message, message);
						a.equal(error?.position.start, source.lastIndexOf(operand));
						a.equal(result.bytes, undefined);
						a.equal(result.ir, undefined);
					}
				}
			}
		}
	});
	s.test('generic return annotations are checked per specialization before emission', (a: TestApi) => {
		const program = Program();
		const f = 'f = <T>(x: T): Bool { x }; ';
		const pick = 'pick = <T>(k: Bool, a: T, b: T): Bool { k ? a : b }; ';
		const bad = 'f(Int64(1)) >> out';
		const good = 'f(true) >> out';
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			const reject = (source: string) => {
				const result = program.compile(source, { target });
				a.equal(result.errors.length, 1);
				const error = result.errors[0];
				a.equal(error?.message, 'Type "Int64" is not assignable to return type "Bool"');
				a.equal(error?.position.source, source);
				a.equal(error?.position.start, source.indexOf('{ ') + 2);
				a.equal(result.bytes, undefined);
				a.equal(result.ir, undefined);
			};
			for (const body of [bad, good + '; ' + bad, bad + '; ' + good])
				reject(f + `main { ${body} }`);
			reject(pick + 'main { pick(true, Int64(1), Int64(2)) >> out }');
			for (const source of [
				f + `main { ${good} }`,
				'id = <T>(x: T): T { x }; main { id(Int64(1)) >> out }',
				pick + 'main { pick(true, true, false) >> out }',
			]) {
				const result = program.compile(source, { target });
				a.equalValues(result.errors, []);
				if (target === 'wasm') {
					a.assert(result.bytes);
					a.ok(WebAssembly.validate(result.bytes));
				} else a.assert(result.ir);
			}
		}
	});
	s.test('equality rejects union, function and Vector operands and unsupported numeric comparisons before emission', (a: TestApi) => {
		const program = Program();
		const fn = '(x: Int32) { x }';
		const increment = '(x: Int32) { x+1 }';
		const functions = `f = ${fn}; g = ${increment}; `;
		const main = (expr: string, prefix = '') => `${prefix}main { (${expr}) >> out }`;
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			const reject = (source: string, expr: string, message: string) => {
				const result = program.compile(source, { target });
				a.equal(result.errors.length, 1);
				const error = result.errors[0];
				a.equal(error?.message, message);
				a.equal(error?.position.source, source);
				a.equal(error?.position.start, source.indexOf(expr));
				a.equal(result.bytes, undefined);
				a.equal(result.ir, undefined);
			};
			const divide = 'f = (n: Int32) { 4 / n }; ';
			const narrowed = program.compile(`${divide}check = (n: Int32) {
	f(n) >> Int32 { $ == 2 } | DivByZero { false } | NumericOverflow { false }
};
main { check(2) >> out; check(1) >> out }`, { target });
			a.equalValues(narrowed.errors, []);
			if (target === 'wasm') {
				a.assert(narrowed.bytes);
				a.ok(WebAssembly.validate(narrowed.bytes));
				let output = '';
				runWasm(narrowed.bytes, value => output += value);
				a.equal(output, 'truefalse');
			} else a.assert(narrowed.ir);
			for (const op of ['==', '!=']) {
				const unionMessage = `Operator "${op}" cannot compare union values. Dispatch on the alternatives first.`;
				for (const expr of [`f(2) ${op} 2`, `2 ${op} f(2)`, `f(2) ${op} f(1)`])
					reject(main(expr, divide), expr, unionMessage);
				const nested = `f(2) ${op} 2`;
				reject(main(`invert(${nested})`, `${divide}invert = (b: Bool) { !b }; `), nested, unionMessage);
				const comparison = `x ${op} 2`;
				reject(main('same(f(2))', `${divide}same = <T>(x: T): Bool { ${comparison} }; `), comparison, unionMessage);
				const inline = `(${fn}) ${op} (${increment})`;
				const named = `f ${op} g`;
				const fnMessage = `Operator "${op}" cannot be applied to types "function" and "function".`;
				reject(main(inline), inline.slice(1), fnMessage);
				reject(main(named, functions), named, fnMessage);
				const leftFn = `f ${op} 'hi'`;
				const rightFn = `'hi' ${op} f`;
				const rightMessage = `Operator "${op}" cannot be applied to types "String" and "function".`;
				reject(main(leftFn, `f = ${fn}; `), leftFn, `Operator "${op}" cannot be applied to types "function" and "String".`);
				reject(main(rightFn, `f = ${fn}; `), rightFn, rightMessage);
				const specialized = `x ${op} (${fn})`;
				reject(main("same('hi')", `same = <T>(x: T): Bool { ${specialized} }; `), specialized, rightMessage);
				const vector = 'Vector<Float32>(1)';
				const pair = `${vector} ${op} ${vector}`;
				const message = `Operator "${op}" cannot be applied to types "Vector<Float32>" and "Vector<Float32>".`;
				reject(main(pair), pair, message);
				const generic = `x ${op} x`;
				reject(main(`same(${vector})`, `same = <T>(x: T): Bool { ${generic} }; `), generic, message);
				for (const type of ['Float32', 'Int32']) {
					const number = type === 'Int32' ? '1' : 'Float32(1)';
					for (const [operand, name, prefix] of [
						["'hi'", 'String'],
						['[1,2]', '__data'],
						['Buffer<Int32>(4)', 'Buffer<Int32>'],
						[vector, 'Vector<Float32>'],
						[`(${fn})`, 'function'],
						['f', 'function', `f = ${fn}; `],
					]) {
						const left = `${operand} ${op} ${number}`;
						const right = `${number} ${op} ${operand}`;
						reject(main(left, prefix), left.replace(/^[(]/, ''), `Operator "${op}" cannot be applied to types "${name}" and "${type}".`);
						reject(main(right, prefix), right, `Operator "${op}" cannot be applied to types "${type}" and "${name}".`);
					}
				}
			}
			for (const [prefix, rhs, expected] of [
				[functions, 'g(1)', 'falsetrue'],
				[`f = ${fn}; `, '1', 'truefalse'],
			]) {
				const called = program.compile(`${prefix}main { (f(1) == ${rhs}) >> out; (f(1) != ${rhs}) >> out }`, { target });
				a.equalValues(called.errors, []);
				if (target === 'wasm') {
					a.assert(called.bytes);
					a.ok(WebAssembly.validate(called.bytes));
					let output = '';
					runWasm(called.bytes, value => output += value);
					a.equal(output, expected);
				} else a.assert(called.ir);
			}
			reject('same = <T>(x: T): Bool { x == 1 }; main { same([1,2]) >> out }',
				'x == 1', 'Operator "==" cannot be applied to types "__data" and "Int32".');
			for (const expr of ['Float32(1) == 1', 'Float32(1) != 1', '1 == 1', '[1,2] == [1,2]']) {
				const result = program.compile(main(expr), { target });
				a.equalValues(result.errors, []);
				if (target === 'wasm') {
					a.assert(result.bytes);
					a.ok(WebAssembly.validate(result.bytes));
				} else a.assert(result.ir);
			}
			reject("same = (s: String, n: Int32): Bool { s == n }; main { same('hi', 1) >> out }",
				's == n', 'Operator "==" cannot be applied to types "String" and "Int32".');
			reject(main('true != 1'), 'true != 1', '`==`/`!=` cannot compare `Bool` with a non-`Bool` type');
			reject(main('void == 1'), 'void == 1', 'void is not comparable; use length(x) == 0 to test for the empty terminal');
		}
		const valid = program.compile(main("'hi' == 'hi'"));
		a.equalValues(valid.errors, []);
		a.assert(valid.bytes);
		a.ok(WebAssembly.validate(valid.bytes));
	});
	s.test('binary bitwise operators check calls in both operands', (a: TestApi) => {
		const program = Program();
		const main = (expr: string) => `f = (x: Int32): Int32 { x }; main { ${expr} >> out }`;
		const cases = { '&': '2', '^': '9', '|': '11', '<:': '80', ':>': '1' };
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			for (const [op, expected] of Object.entries(cases)) {
				for (const [call, type] of [['f(1.5)', 'Float64'], ['f(true)', 'Bool']] as const) {
					for (const expr of [`${call} ${op} 1`, `1 ${op} ${call}`]) {
						const source = main(expr);
						const result = program.compile(source, { target });
						const error = result.errors[0];
						a.equal(result.errors.length, 1);
						a.equal(error?.message, `Argument of type "${type}" is not assignable to parameter of type "Int32".`);
						a.equal(error?.position.source, source);
						a.equal(error?.position.start, source.indexOf(call));
						a.equal(error?.position.end, source.indexOf(call) + call.length);
						a.equal(result.bytes, undefined);
						a.equal(result.ir, undefined);
					}
				}
				const result = program.compile(main(`f(10) ${op} f(3)`), { target });
				a.equalValues(result.errors, []);
				if (target === 'wasm') {
					a.assert(result.bytes);
					a.ok(WebAssembly.validate(result.bytes));
					let output = '';
					runWasm(result.bytes, value => output += value);
					a.equal(output, expected);
				} else a.assert(result.ir);
			}
		}
	});
	s.test('right shifts use the signedness of the left operand', (a: TestApi) => {
		const source = `half = (x: Uint32): Uint32 { x :> Uint32(1) };
literal = (x: Uint32): Uint32 { x :> 1 };
chained = (x: Uint32): Uint32 { (x :> 0) :> 1 };
shift = (x: Uint32, n: Uint32): Uint32 { x :> n };
masked = (x: Uint32): Uint32 { (x & Uint32(4294967295)) :> 1 };
signed = (x: Int32): Int32 { x :> Uint32(1) };
signedChain = (x: Int32): Int32 { (x :> Uint32(0)) :> 1 };
wide = (x: Int64): Int64 { x :> 1 };
main {
	(half(Uint32(4000000000)) == Uint32(2000000000)) >> out;
	(literal(Uint32(4000000000)) == Uint32(2000000000)) >> out;
	(masked(Uint32(4000000000)) == Uint32(2000000000)) >> out;
	(chained(Uint32(4000000000)) == Uint32(2000000000)) >> out;
	(shift(Uint32(4294967295), Uint32(31)) == Uint32(1)) >> out;
	(shift(Uint32(4294967295), Uint32(33)) == Uint32(2147483647)) >> out;
	signed(0 - 4) >> out;
	signedChain(0 - 4) >> out;
	wide(Int64(0 - 4)) >> out
}`;
		const program = Program();
		const wasm = program.compile(source);
		a.equalValues(wasm.errors, []);
		a.assert(wasm.bytes);
		a.ok(WebAssembly.validate(wasm.bytes));
		let output = '';
		runWasm(wasm.bytes, value => output += value);
		a.equal(output, 'truetruetruetruetruetrue-2-2-2');
		for (const target of ['llvm', 'llvm-wasm'] as const) {
			const result = program.compile(source, { target });
			a.equalValues(result.errors, []);
			a.assert(result.ir);
			a.equal(result.ir.match(/lshr i32/g)?.length, 6);
			a.ok(/(%\w+) = and i32 %\w+, 31\s+%\w+ = lshr i32 %\w+, \1\b/.test(result.ir));
			a.equal(result.ir.match(/ashr i32/g)?.length, 3);
			a.ok(result.ir.includes('ashr i64'));
		}
	});
	s.test('Uint64 right shifts zero-fill and preserve unsigned results', (a: TestApi) => {
		const source = `half = (x: Uint64): Uint64 { x :> 1 };
shift = (x: Uint64, n: Uint64): Uint64 { x :> n };
chained = (x: Uint64): Uint64 { (x :> 0) :> 1 };
masked = (x: Uint64): Uint64 { (x & x) :> 1 };
signed = (x: Int64): Int64 { x :> Uint64(1) };
main {
	(half(Uint64(18446744073709551615)) == Uint64(9223372036854775807)) >> out;
	(shift(Uint64(18446744073709551615), Uint64(63)) == Uint64(1)) >> out;
	(shift(Uint64(18446744073709551615), Uint64(65)) == Uint64(9223372036854775807)) >> out;
	(chained(Uint64(18446744073709551615)) == Uint64(9223372036854775807)) >> out;
	(masked(Uint64(18446744073709551615)) == Uint64(9223372036854775807)) >> out;
	signed(Int64(0 - 4)) >> out
}`;
		const program = Program();
		const wasm = program.compile(source);
		a.equalValues(wasm.errors, []);
		a.assert(wasm.bytes);
		a.ok(WebAssembly.validate(wasm.bytes));
		let output = '';
		runWasm(wasm.bytes, value => output += value);
		a.equal(output, 'truetruetruetruetrue-2');
		for (const target of ['llvm', 'llvm-wasm'] as const) {
			const result = program.compile(source, { target });
			a.equalValues(result.errors, []);
			a.assert(result.ir);
			a.equal(result.ir.match(/lshr i64/g)?.length, 5);
			a.ok(/(%\w+) = and i64 %arg1, 63\s+%\w+ = lshr i64 %arg0, \1\b/.test(result.ir));
			a.equal(result.ir.match(/ashr i64/g)?.length, 1);
		}
	});
	s.test('right shifts piped directly to out retain signedness', (a: TestApi) => {
		const source = `u32 = (x: Uint32) { (x :> 1) >> out };
u64 = (x: Uint64) { (x :> 1) >> out };
s32 = (x: Int32) { (x :> 1) >> out };
s64 = (x: Int64) { (x :> 1) >> out };
main {
	u32(Uint32(4000000000));
	u64(Uint64(18446744073709551615));
	s32(0 - 4);
	s64(Int64(0 - 4))
}`;
		const program = Program();
		const wasm = program.compile(source);
		a.equalValues(wasm.errors, []);
		a.assert(wasm.bytes);
		a.ok(WebAssembly.validate(wasm.bytes));
		let output = '';
		runWasm(wasm.bytes, value => output += value);
		a.equal(output, '20000000009223372036854775807-2-2');
		for (const target of ['llvm', 'llvm-wasm'] as const) {
			const result = program.compile(source, { target });
			a.equalValues(result.errors, []);
			a.assert(result.ir);
			a.ok(/(%\w+) = and i32 1, 31\s+(%\w+) = lshr i32 %arg0, \1\s+%\w+ = zext i32 \2 to i64/.test(result.ir));
			a.ok(/(%\w+) = and i64 %\w+, 63\s+%\w+ = lshr i64 %arg0, \1\b/.test(result.ir));
			a.equal(result.ir.match(/call void @gb\.out\.integer\(i64 %\w+, i1 false\)/g)?.length, 2);
			a.ok(result.ir.includes('ashr i32 %arg0'));
			a.ok(result.ir.includes('ashr i64 %arg0'));
		}
	});
	for (const [expr, op] of [['x & x', 'and'], ['x ^ 0', 'xor'], ['x <: 0', 'shl']]) {
		s.test(`${expr} piped directly to out retains signedness`, (a: TestApi) => {
			const program = Program();
			for (const [type, input, expected] of [
				['Uint32', 'Uint32(4000000000)', '4000000000'],
				['Uint64', 'Uint64(18446744073709551615)', '18446744073709551615'],
				['Int32', '0 - 4', '-4'],
				['Int64', 'Int64(0 - 4)', '-4'],
			] as const) {
				const source = `f = (x: ${type}) { (${expr}) >> out }; main { f(${input}) }`;
				const wasm = program.compile(source);
				a.equalValues(wasm.errors, []);
				a.assert(wasm.bytes);
				a.ok(WebAssembly.validate(wasm.bytes));
				let output = '';
				runWasm(wasm.bytes, value => output += value);
				a.equal(output, expected);

				const signed = type.startsWith('Int');
				const result = type.endsWith('32')
					? String.raw`(%\w+) = ${op} i32 %arg0, \S+\s+(%\w+) = ${signed ? 'sext' : 'zext'} i32 \1 to i64\s+call void @gb\.out\.integer\(i64 \2, i1 ${signed}\)`
					: String.raw`(%\w+) = ${op} i64 %arg0, \S+\s+call void @gb\.out\.integer\(i64 \1, i1 ${signed}\)`;
				for (const target of ['llvm', 'llvm-wasm'] as const) {
					const compiled = program.compile(source, { target });
					a.equalValues(compiled.errors, []);
					a.assert(compiled.ir);
					a.ok(new RegExp(result).test(compiled.ir));
				}
			}
		});
	}
	s.test('bitwise operators reject function values but accept integer calls', (a: TestApi) => {
		const identity = '(x: Int32) { x }';
		const program = Program();
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			for (const op of ['&', '^', '<:', ':>'])
				for (const fn of [`(${identity})`, 'f']) {
					const prelude = fn === 'f' ? `f = ${identity}; ` : '';
					for (const expr of [`${fn} ${op} 1`, `1 ${op} ${fn}`]) {
						const source = `${prelude}main { (${expr}) >> out }`;
						const result = program.compile(source, { target });
						a.equal(result.errors.length, 1);
						a.equal(result.errors[0]?.message, `Operator "${op}" requires integer operands`);
						a.equal(result.errors[0]?.position.source, source);
						a.equal(result.bytes, undefined);
						a.equal(result.ir, undefined);
					}
				}
			const result = program.compile(`f = ${identity}; main { (f(10) & f(3)) >> out }`, { target });
			a.equalValues(result.errors, []);
			if (target === 'wasm') {
				a.assert(result.bytes);
				a.ok(WebAssembly.validate(result.bytes));
				const output: string[] = [];
				runWasm(result.bytes, text => output.push(text));
				a.equalValues(output, ['2']);
			} else a.ok(result.ir);
		}
	});

	s.test('logical operators require Bool operands on every target', (a: TestApi) => {
		const program = Program();
		const main = (expr: string) => `main { (${expr}) >> out }`;
		const cases = [
			[main('!Int64(1)'), '!', 'Int64'],
			[main('!Int32(1)'), '!', 'Int32'],
			[main('Int64(1) && true'), '&&', 'Int64'],
			[main('true && Int64(1)'), '&&', 'Int64'],
			[main('false && Int64(1)'), '&&', 'Int64'],
			[main('Float32(2) || true'), '||', 'Float32'],
			[main('false || Float32(2)'), '||', 'Float32'],
			[main('true || Float32(2)'), '||', 'Float32'],
			['negate = (value: Int64): Bool { !value }; main { negate(1) >> out }', '!', 'value'],
			['accept = (x: Bool): Bool { x }; main { accept(!Int64(1)) >> out }', '!', 'Int64'],
		] as const;
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			for (const [source, op, operand] of cases) {
				const result = program.compile(source, { target });
				const error = result.errors[0];
				a.equal(error?.message, `Operator "${op}" requires a Bool operand`);
				a.equal(error?.position.source, source);
				a.equal(error?.position.start, source.lastIndexOf(operand));
				a.equal(result.bytes, undefined);
				a.equal(result.ir, undefined);
			}
			const result = program.compile('main { (!false && true || false) >> out }', { target });
			a.equalValues(result.errors, []);
			if (target === 'wasm') {
				a.assert(result.bytes);
				a.ok(WebAssembly.validate(result.bytes));
			} else a.assert(result.ir);
		}
	});
	s.test('generic operators and calls check each concrete specialization', (a: TestApi) => {
		const program = Program();
		const generic = (expr: string, calls: string) =>
			`f = <T>(x: T) { (${expr}) >> out }; main { ${calls} }`;
		const inline = (calls: string, stages = 'x') =>
			`f = <T>(x: T) { ${stages} >> Bool { !$ } >> out }; main { ${calls} }`;
		const named = (calls: string, expr: string) =>
			`g = (y: Bool): Bool { !y }; ${calls ? '' : 'export '}f = <T>(x: T) { ${expr} >> out }; main { ${calls} }`;
		const nested = (arg: string) =>
			`f = <T>(x: T) { !x >> out }; g = <U>(y: U) { f(y) }; main { g(${arg}) }`;
		const thread = (bool: boolean) =>
			`convert = <T>(x: T): ${bool ? 'Bool { true }' : 'Int64 { Int64(1) }'};
			negate = <U>(x: U): Bool { !x };
			wrap = <V>(x: V): Bool { x -> convert() -> negate() };
			main { wrap(${bool ? 'Int64(1)' : 'true'}) >> out }`;
		const pipeline = (value: string, body: string) =>
			`identity = <T>(x: T): T { x }; f = <U>(x: U): ${body}; main { ${value} >> identity >> f >> out }`;
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			function reject(source: string, at: string, message: string) {
				const result = program.compile(source, { target });
				a.equal(result.errors.length, 1);
				const error = result.errors[0];
				a.equal(error?.message, message);
				a.equal(error?.position.source, source);
				a.equal(error?.position.start, source.indexOf(at, source.indexOf('{')));
				a.equal(result.bytes, undefined);
				a.equal(result.ir, undefined);
			}
			for (const [call, type] of [['f(Int64(1))', 'Int64'], ['f(1)', 'Int32']] as const)
				for (const calls of [call, `f(true); ${call}`, `${call}; f(true)`]) {
					reject(inline(calls), 'Bool', `pipe stage does not consume "${type}" of "${type}"`);
					reject(named(calls, 'x >> g'), 'g >>', `pipe stage does not consume "${type}" of "${type}"`);
					reject(named(calls, 'g(x)'), 'x)', `Argument of type "${type}" is not assignable to parameter of type "Bool".`);
				}
			for (const stages of ['x >> { $ }', 'x >> { $ } >> { $ }'])
				for (const calls of ['f(Int64(1))', 'f(Int64(1)); f(Int64(1))', 'f(true); f(Int64(1))', 'f(Int64(1)); f(true)'])
					reject(inline(calls, stages), 'Bool', 'pipe stage does not consume "Int64" of "Int64"');
			for (const expr of ['g(x)', 'x >> g'])
				a.equalValues(program.compile(named('', expr), { target }).errors, []);
			const ternary = 'x ? 1 : 2';
			for (const call of ['f(Int64(1))', 'f(1)'])
				for (const calls of [call, `f(true); ${call}`, `${call}; f(true)`])
					reject(generic(ternary, calls), 'x', '`?:` condition must be `Bool`');
			reject(generic('true ? 1 : 2', 'f(1)'), 'true', '`?:` condition is a compile-time constant; one branch is dead code');
			a.equalValues(program.compile(`export ${generic(ternary, '')}`, { target }).errors, []);
			const negation = 'Operator "!" requires a Bool operand';
			for (const calls of ['f(Int64(1))', 'f(true); f(Int64(1))', 'f(Int64(1)); f(true)'])
				reject(generic('!x', calls), 'x', negation);
			reject(nested('Int64(1)'), 'x', negation);
			for (const op of ['|', '&', '+'])
				reject(generic(`!(x ${op} Int64(1))`, 'f(Int64(2))'), 'x', negation);
			reject('f = <T>(x: T): Bool { !x }; main { String(f(Int64(1))) >> out }', 'x', negation);
			reject(thread(false), 'x };', negation);
			reject('f = <T>(x: T) { x >> { !$ } >> out }; main { f(Int64(1)) }', '$', negation);
			reject(pipeline('Int64(1)', 'Bool { !x }'), 'x }; main', negation);
			reject(generic('!x', 'Int64(1) >> f'), 'x', negation);
			reject('f = <T>(x: T) { f(x); !x >> out }; main { f(Int64(1)) }', 'x >>', negation);
			for (const op of ['&&', '||'])
				reject(generic(`true ${op} x`, 'f(1)'), 'x', `Operator "${op}" requires a Bool operand`);
			for (const op of ['==', '!=']) {
				const expr = `x ${op} 'hi'`;
				reject(generic(expr, 'f(1.5)'), expr, `Operator "${op}" cannot be applied to types "Float64" and "String".`);
				reject(generic(`x ${op} true`, 'f(1)'), 'x', '`==`/`!=` cannot compare `Bool` with a non-`Bool` type');
			}
			for (const op of ['&', '|', '^', '<:', ':>'])
				reject(generic(`x ${op} 1`, 'f(1.5)'), 'x', `Operator "${op}" requires integer operands`);
			reject(generic('x | true', 'f(1.5)'), 'x', 'Operator "|" requires integer operands');
			for (const op of ['<', '<=', '>', '>=']) {
				const expr = `x ${op} 1`;
				const message = `Operator "${op}" cannot be applied to types "Bool" and "Int32".`;
				for (const calls of ['f(true)', 'f(2); f(true)', 'f(true); f(2)'])
					reject(generic(expr, calls), expr, message);
				reject(generic(`1 ${op} x`, 'f(true)'), '1', `Operator "${op}" cannot be applied to types "Int32" and "Bool".`);
				reject(`f = <T>(x: T) { (${expr}) >> out }; g = <U>(y: U) { f(y) }; main { g(true) }`, expr, message);
				a.equalValues(program.compile(`export ${generic(expr, '')}`, { target }).errors, []);
			}
			for (const op of ['+', '-', '*', '/', '%'])
				reject(generic(`x ${op} 1`, 'f(true)'), 'x', `Operator "${op}" cannot be applied to types "Bool" and "Int32".`);
			for (const calls of ['f(1.5)', 'f(2); f(1.5)'])
				reject(generic('x % 1', calls), 'x', 'modulo requires integer operands');
			reject(generic('x / 0', 'f(2)'), '0', 'division by zero');
			reject(generic('x % 0', 'f(2)'), '0', 'modulo by zero');
			reject(generic('x % x', 'f(Vector<Float32>(1))'), 'x', 'Operator "%" cannot be applied to types "Vector<Float32>" and "Vector<Float32>".');
			a.equalValues(program.compile(`export ${generic('x % 1', '')}`, { target }).errors, []);
			for (const [source, expected] of [
				[named('f(true)', 'g(x)'), 'false'],
				[inline('f(true)'), 'false'],
				[inline('f(true)', 'x >> { $ }'), 'false'],
				[inline('f(1)', 'x >> { true }'), 'false'],
				[named('f(true)', 'x >> g'), 'false'],
				[generic(ternary, 'f(true)'), '1'],
				[generic(ternary, 'f(false)'), '2'],
				[generic('x % 2', 'f(3)'), '1'],
				[generic('(x & 1) | (x & 2)', 'f(3)'), '3'],
				[generic('x < 1', 'f(2)'), 'false'],
				[generic('x <= 1', 'f(2)'), 'false'],
				[generic('x > 1', 'f(2)'), 'true'],
				[generic('x >= 1', 'f(2)'), 'true'],
				[pipeline('true', 'Bool { !x }'), 'false'],
				[pipeline('2', 'Int32 { x & 1 }'), '0'],
			] as const) {
				const result = program.compile(source, { target });
				a.equalValues(result.errors, []);
				if (target === 'wasm') {
					a.assert(result.bytes);
					a.ok(WebAssembly.validate(result.bytes));
					const output: string[] = [];
					runWasm(result.bytes, text => output.push(text));
					a.equalValues(output, [expected]);
				} else a.assert(result.ir);
			}
			for (const source of [
				`export ${generic('!x', '')}`, generic('!x', 'f(true)'), nested('true'),
				thread(true),
				'f = <T>(x: T) { x >> Bool { $ == true } >> out }; main { f(true) }',
				'f = <T>(x: T) { x >> out; true >> Bool { $ == true } >> out }; main { f(1) }',
				generic('x == true', 'f(true)'), generic('x & 1', 'f(2)'), generic('x | 1', 'f(2)'),
			]) {
				const result = program.compile(source, { target });
				a.equalValues(result.errors, []);
				if (target === 'wasm') {
					a.assert(result.bytes);
					a.ok(WebAssembly.validate(result.bytes));
				} else a.assert(result.ir);
			}
		}
	});
	s.test('unary operators check resolved operands before lowering', (a: TestApi) => {
		const program = Program();
		const integer = 'Operator "~" requires an integer operand';
		const numeric = 'Operator "-" requires a numeric operand';
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			const call = program.compile('id = (n: Int32): Int32 { n }; main { x = 1.5; id(~x) >> out }', { target });
			a.ok(call.errors.some(e => e.message === integer));
			a.equal(call.bytes, undefined);
			a.equal(call.ir, undefined);
			for (const [source, message, operand = 'x'] of [
				['main { x = Float32(1.5); ~x >> out }', integer],
				[
					'positive = (n: Int32): Bool { n > 0 }; id = (b: Bool): Bool { b }; main { id(true && positive(true)) >> out }',
					'Argument of type "Bool" is not assignable to parameter of type "Int32".',
					'positive',
				],
				['main { x = 1.5; ~x >> out }', integer],
				['main { x = 1.5; Int32(~x) >> out }', integer],
				['main { x = 1.5; ~(-x) >> out }', integer, '-x'],
				['main { x = 1.5; (-(x & 1) + 1.0) >> out }', 'Operator "&" requires integer operands'],
				['main { x = 1.5; (-Float32(x & 1) + 1.0) >> out }', 'Operator "&" requires integer operands'],
				['main { x = 1.5; (-(Float32(x & 1) + 1.0) + 1.0) >> out }', 'Operator "&" requires integer operands'],
				['id = (n: Float64): Float64 { n }; main { x = 1.5; (-id(x & 1) + 1.0) >> out }', 'Operator "&" requires integer operands'],
				['id = (n: Float64): Float64 { n }; main { x = 1.5; (-id(x % 2.0) + 1.0) >> out }', 'modulo requires integer operands'],
				['main { x = 1.5; (-Float32((x & 1) + 1.0) + 1.0) >> out }', 'Operator "&" requires integer operands'],
				['main { x = true; ~x >> out }', integer],
				['main { x = true; -x >> out }', numeric],
				["main { x = 'text'; ~x >> out }", integer],
				["main { x = 'text'; -x >> out }", numeric],
				['neg = (x: Bool): Bool { -x }; main { neg(true) >> out }', numeric],
				['f = <T>(x: T) { -x >> out }; main { f(true) }', numeric],
				['f = <T>(x: T) { ~x >> out }; main { f(1.5) }', integer],
			] as const) {
				const result = program.compile(source, { target });
				a.equalValues(result.errors.map(e => e.message), [message]);
				a.equal(result.errors[0]?.position.start, source.lastIndexOf(operand));
				a.equal(result.bytes, undefined);
				a.equal(result.ir, undefined);
			}
			for (const [source, expected] of [
				['main { x = 1; ~x >> out }', '-2'],
				['id = (n: Int32): Int32 { n }; main { -(7 -> id()) >> out }', '-7'],
				['main { x = 1.5; -x >> out }', '-1.5'],
			] as const) {
				const result = program.compile(source, { target });
				a.equalValues(result.errors, []);
				if (target === 'wasm') {
					a.assert(result.bytes);
					a.ok(WebAssembly.validate(result.bytes));
					let output = '';
					runWasm(result.bytes, value => output += value);
					a.equal(output, expected);
				} else a.assert(result.ir);
			}
		}
	});
	s.test('integer literals respect the Int64 minimum and Uint64 maximum', (a: TestApi) => {
		const program = Program();
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			for (const literal of ['-9223372036854775809', '-18446744073709551615', '~9223372036854775808']) {
				const source = `main { ${literal} >> out }`;
				const result = program.compile(source, { target });
				const error = result.errors[0];
				a.equal(error?.message, 'Integer literal is too small');
				a.equal(error?.position.source, source);
				a.equal(error?.position.start, source.indexOf(literal));
				a.equal(result.bytes, undefined);
				a.equal(result.ir, undefined);
			}
			for (const literal of ['-9223372036854775808', '18446744073709551615']) {
				const result = program.compile(`main { ${literal} >> out }`, { target });
				a.equalValues(result.errors, []);
				if (target === 'wasm') {
					a.assert(result.bytes);
					a.ok(WebAssembly.validate(result.bytes));
					let output = '';
					runWasm(result.bytes, value => output += value);
					a.equal(output, literal);
				} else a.assert(result.ir);
			}
		}
	});
	s.test('Unicode escapes require a complete scalar value', (a: TestApi) => {
		const program = Program();
		for (const payload of ['41xyz', '+41', '41.9', '', 'D800', 'DFFF', '110000']) {
			for (const prefix of ['', '${1}']) {
				const source = `main { '${prefix}\\u{${payload}}' >> out }`;
				for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
					const result = program.compile(source, { target });
					const error = result.errors[0];
					a.equal(error?.message, 'Invalid Unicode escape');
					a.equal(error?.position.source, source);
					a.equal(error?.position.start, source.indexOf("'"));
					a.equal(result.bytes, undefined);
					a.equal(result.ir, undefined);
				}
			}
		}
		const valid = program.compile("main { '\\u{41}\\u{D7FF}\\u{E000}\\u{FFFD}\\u{1F600}\\u{10FFFF}' >> out }");
		a.equalValues(valid.errors, []);
		a.assert(valid.bytes);
		let output = '';
		runWasm(valid.bytes, value => output += value);
		a.equal(output, 'A\uD7FF\uE000\uFFFD\u{1F600}\u{10FFFF}');
	});
	s.test('LLVM checked conversions require an OutOfMemory arm', (a: TestApi) => {
		const source = `convert = (value: Float64): Int8 | NumericOverflow | OutOfMemory { Int8(value) };
main { convert(128.0) >> Int8 { $ } | Error { Int8(0) } >> out }`;
		for (const target of ['llvm', 'llvm-wasm'] as const) {
			const program = Program();
			const rejected = program.compile(source.replace(' | OutOfMemory', ''), { target });
			a.equal(rejected.ir, undefined);
			a.ok(rejected.errors[0]?.message.includes('OutOfMemory'));
			const accepted = program.compile(source, { target });
			a.equalValues(accepted.errors, []);
			a.assert(accepted.ir);
		}
	});
	s.test('numeric extraction preserves mixed-width division and checked results', (a: TestApi) => {
		const source = `divide = (a: Int64, b: Uint32): Int64 | DivByZero | NumericOverflow { a / b };
signed = (a: Int32, b: Int32): Int32 | DivByZero | NumericOverflow { a / b };
remainder = (a: Int32, b: Int32): Int32 | DivByZero { a % b };
convert = (value: Float64): Int8 | NumericOverflow | OutOfMemory { Int8(value) };
main {
	divide(Int64(0 - 6), Uint32(2)) >> Int64 { $ } | Error { Int64(0) } >> out;
	signed(6, 2) >> Int32 { $ } | DivByZero { 10 } | NumericOverflow { 20 } >> out;
	signed(6, 0) >> Int32 { $ } | DivByZero { 10 } | NumericOverflow { 20 } >> out;
	signed(-2147483648, -1) >> Int32 { $ } | DivByZero { 10 } | NumericOverflow { 20 } >> out;
	remainder(-2147483648, -1) >> Int32 { $ } | DivByZero { 10 } >> out;
	convert(127.0) >> Int8 { $ } | Error { Int8(0) } >> out;
	convert(128.0) >> Int8 { $ } | Error { Int8(0) } >> out
}`;
		for (const debug of [false, true]) {
			const program = Program({ debug });
			const compiled = program.compile(source);
			a.equalValues(compiled.errors, []);
			a.assert(compiled.bytes);
			const unchanged = snapshotGraph(compiled.ast);
			for (const bytes of [compiled.bytes, program.compileAst(compiled.ast)]) {
				const output: string[] = [];
				runWasm(bytes, value => output.push(value));
				a.equalValues(output, ['9223372036854775805', '3', '10', '20', '0', '127', '0']);
				a.equalValues(unchanged(), []);
			}
		}
	});
	s.test('backend emission preserves the checked frontend graph on success and failure', (a: TestApi) => {
		const program = Program();
		const parsed = program.parse(`identity = <T>(value: T): T { value };
add = (value: Int32): Int32 { value + 1 };
main { identity(7) -> add() >> out }`);
		checker(parsed).run();
		a.equalValues(parsed.errors, []);
		const unchanged = snapshotGraph(parsed.root);
		for (let attempt = 0; attempt < 2; attempt++) {
			const output: string[] = [];
			runWasm(program.compileAst(parsed.root), value => output.push(value));
			a.equalValues(output, ['8']);
			a.equalValues(unchanged(), []);
		}
		const main = parsed.root.children.find(node => node.kind === 'main');
		a.assert(main?.kind === 'main');
		const statements = main.statements;
		main.statements = [{ ...main, kind: '@' }];
		const failedUnchanged = snapshotGraph(parsed.root);
		a.throws(() => program.compileAst(parsed.root));
		a.equalValues(failedUnchanged(), []);
		main.statements = statements;
		const output: string[] = [];
		runWasm(program.compileAst(parsed.root), value => output.push(value));
		a.equalValues(output, ['8']);
		a.equalValues(unchanged(), []);
	});
	for (const signature of ['(x: Int64)', '<T>(x: T)'])
		s.test(`inline pipeline from Int64 to Bool via ${signature}`, (a: TestApi) => {
			const result = Program().compile(
				`f = ${signature} { x >> { true } >> Bool { !$ } >> out }; main { f(Int64(1)) }`,
			);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			a.ok(WebAssembly.validate(result.bytes));
			const output: string[] = [];
			runWasm(result.bytes, text => output.push(text));
			a.equalValues(output, ['false']);
		});
	for (const n of [1, 0])
		for (const stage of ['true', '$'])
			s.test(`inline union pipeline pick(${n}) >> { ${stage} }`, (a: TestApi) => {
				const result = Program().compile(
					`pick = (n: Int32): Int32 | Bool { n > 0 ? 42 : false };
main { pick(${n}) >> { ${stage} } >> out }`,
				);
				a.equalValues(result.errors, []);
				a.assert(result.bytes);
				a.ok(WebAssembly.validate(result.bytes));
				const output: string[] = [];
				runWasm(result.bytes, text => output.push(text));
				a.equalValues(output, [stage === 'true' ? 'true' : n ? '42' : 'false']);
			});
	s.test('prepared inputs support target alternation and independent interleaved emission', (a: TestApi) => {
		const program = Program();
		const independent = Program();
		const other = independent.compile('main { 9 >> out }');
		a.equalValues(other.errors, []);
		for (const source of ['main {}', 'main { 42 >> out; 7 >> out }']) {
			const parsed = program.parse(source);
			checker(parsed).run();
			a.equalValues(parsed.errors, []);
			const prepared = program.prepareAst(parsed.root);
			const unchanged = snapshotGraph(prepared);
			const sink = program.symbolTable.get('out');
			const native = compileLlvm(parsed.root, sink);
			const wasm = compileWasm({ prepared });
			for (let attempt = 0; attempt < 2; attempt++) {
				a.equal(compileLlvm(parsed.root, sink), native);
				independent.compileAst(other.ast);
				a.equalValues(compileWasm({ prepared }), wasm);
				a.equalValues(unchanged(), []);
			}
		}
		const source = "main { 'unsupported' >> out }";
		const parsed = program.parse(source);
		checker(parsed).run();
		const unchanged = snapshotGraph(parsed.root);
		const prepared = program.prepareAst(parsed.root);
		a.throws(() => compileLlvm(parsed.root, program.symbolTable.get('out')));
		const output: string[] = [];
		runWasm(compileWasm({ prepared }), value => output.push(value));
		a.equalValues(output, ['unsupported']);
		a.equalValues(unchanged(), []);
	});

	s.test('implicit blocks evaluate the input once and forward the result', (a: TestApi) => {
		const program = Program();
		const bad = program.compile('f = (): Int32 { 42 }; main { 7 -> f() >> out }');
		a.equalValues(bad.errors.map(error => error.message), ['too many arguments']);
		a.equal(bad.bytes, undefined);
		const unionFn = 'pick = (n: Int32): Int32 | Bool { 8 >> out; next n > 0 ? 42 : false }; id = { $ };';
		const sourceFn = 'source = (): Float64 { 8 >> out; next 1.5 }; id = { $ };';
		const prefix = `f = (): Int32 { 42 };
mark = (i: Int32): Int32 { i >> out; next i };
id = { $ };`;
		for (const [source, expected] of [
			[`${prefix} main { f() -> mark() -> id() >> out }`, ['42', '42']],
			['id = { $ }; main { id(1.5) >> out }', ['1.5']],
			['id = { $ }; main { 1.5 >> id >> out }', ['1.5']],
			['id = { $ }; main { id(1.5) >> id >> id >> out }', ['1.5']],
			['id = { $ }; main { id(7) >> out; 7 >> id >> out }', ['7', '7']],
			["id = { $ }; main { 'hi' >> id >> out }", ['hi']],
			["id = { $ }; main { 'hi' >> id >> id >> out }", ['hi']],
			['id = { $ }; main { [1,2] >> id >> out }', ['1', '2']],
			['id = { $ }; main { [1,2] >> id >> id >> out }', ['1', '2']],
			['id = { $ }; main { [true,false] >> id >> out }', ['true', 'false']],
			['id = { $ }; main { [true,false] >> id >> id >> out }', ['true', 'false']],
			["source = (): String { 8 >> out; next 'hi' }; id = { $ }; main { source() >> id >> id >> out }", ['8', 'hi']],
			[`${unionFn} main { id(pick(1)) >> out }`, ['8', '42']],
			[`${unionFn} main { id(pick(0)) >> out }`, ['8', 'false']],
			[`${unionFn} main { pick(1) >> id >> out }`, ['8', '42']],
			[`${unionFn} main { pick(0) >> id >> out }`, ['8', 'false']],
			[`${unionFn} main { pick(0) >> id >> id >> out }`, ['8', 'false']],
			[`${sourceFn} main { source() >> id >> out }`, ['8', '1.5']],
			[`${sourceFn} main { id(source()) >> out }`, ['8', '1.5']],
			[`${sourceFn} main { source() -> id() >> out }`, ['8', '1.5']],
			['id = { $ }; main { 7 -> id() >> out }', ['7']],
			['id = { $ }; main { 1.5 -> id() -> id() >> out }', ['1.5']],
			['tap = { 8 >> out }; main { 42 -> tap() >> out }', ['8', '42']],
			['id = { $ }; tap = { 8 >> out }; main { 1.5 -> id() -> tap() >> out }', ['8', '1.5']],
			['id = { $ }; main { 42 -> id(7) >> out }', ['42', '7']],
			['id = { $ }; main { 1.5 -> id() -> id(7) >> out }', ['1.5', '7']],
			['id = { $ }; main { true -> id() -> id(7) >> out }', ['true', '7']],
			['id = { $ }; source = (): Float64 { 8 >> out; next 1.5 }; arg = (): Int32 { 9 >> out; next 7 }; main { source() -> id() -> id(arg()) >> out }', ['8', '9', '1.5', '7']],
			[`${prefix} nine = { 9 }; main { f() -> mark() -> id() -> nine() -> id() >> out }`, ['42', '9']],
		] as const) {
			const result = program.compile(source);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			a.ok(WebAssembly.validate(result.bytes));
			const output: string[] = [];
			a.equal(runWasm(result.bytes, value => output.push(value)).exitCode, 0);
			a.equalValues(output, [...expected]);
		}
	});

	s.test('checked Float64 signatures are exact and stdlib-only', a => {
		const members = 'Float64 | InvalidFloat | NumericOverflow';
		const result = 'own ' + members;
		const invalid = 'type InvalidFloat = [reason: String];';
		const message = 'constructor arm must return Float64';
		for (const [input, output] of [
			['s: own String', result],
			['s: Bool', result],
			['s: String, n: Int32', result],
			['s: String', members],
			['s: String', 'own Float64 | InvalidFloat'],
			['s: String', 'own Float64 | NumericOverflow | Bool'],
			['s: String', result + ' | Bool'],
			['s: String', 'Int32'],
		]) {
			const source = `${invalid} type NumericOverflow = [operation: String];
extend Float64 (${input}): ${output} { ${output === 'Int32' ? '1' : '1.25'} };`;
			a.throws(() => buildStdlibBundle('/index.gb', '/test.gb', {
				readFile: () => source,
				readBytes: path => { throw new Error(path); },
			}), { message: `module "/index.gb" line 2: ${message}` });
		}
		const spoof = `${invalid} extend Float64 (s: String): ${result} { 1.25 };`;
		a.ok(Program().compile(spoof + ' main {}').errors.some(e => e.message.includes(message)));
		const sys = {
			readFile: (path: string) => path === '/main.gb' ? 'lib = @.lib; main {}' : spoof,
			readBytes: (path: string): never => { throw new Error(path); },
		};
		a.throws(() => Program({ sys }).compileFile('/main.gb'), { message: `module "/lib.gb" line 1: ${message}` });
	});

	s.test('String bounds respect numeric constructor arms', (a: TestApi) => {
		checkBorrowedCall(a, `extend Int32 (n: Float64): Int32 { 0 };
main {
	n = Int32(2.0);
	get('a',Int32(2.0)) >> out;
	slice('a',0,Int32(2.0)) >> out;
	get('a',n) >> out;
	slice('a',0,n + 0) >> out
}`, ['97', '', '97', '']);

		const arm = 'extend Int32 (n: Float64): Int32 { 2 };';
		const { bytes, errors } = Program().compile(`${arm} main { get('a',Int32(0.0)) >> out }`);
		a.equalValues(errors, []);
		a.assert(bytes);
		a.throws(() => runWasm(bytes), { message: 'unreachable' });
		checkBorrowedCall(a, `${arm} main { slice('a',0,Int32(0.0)) >> out }`, ['InvalidRange at main:1']);
	});

	s.test('String bounds still reject invalid built-in numeric casts', (a: TestApi) => {
		const { errors } = Program().compile(`main {
	get('a',Int32(2.0)) >> out;
	slice('a',0,Int32(2.0)) >> out
}`);
		a.equalValues(errors.map(e => e.message), [
			'get index must be less than String byte length 1',
			'slice end exceeds String byte length 1',
		]);
	});

	s.test('numeric constructors dispatch declared arms before scalar conversion', (a: TestApi) => {
		const source = `extend Float64 (b: Bool): Float64 { 1.25 };
extend Float64 (flag: Bool, x: Float64): Float64 { flag ? x : 0.0 };
extend Int32 (x: Float64): Int32 { 42 };
convert = <T>(x: T): Float64 { Float64(x) };
asInt = (x: Float64): Int32 { Int32(x) };
main {
	Float64(true) >> out;
	false -> Float64() >> out;
	true >> { Float64($) } >> out;
	convert(false) >> out;
	convert(2) >> out;
	Float64(x = 3.5, flag = true) >> out;
	asInt(2.5) >> out
}`;
		checkBorrowedCall(a, source, ['1.25', '1.25', '1.25', '1.25', '2.0', '3.5', '42']);
		for (const target of ['llvm', 'llvm-wasm'] as const) {
			const result = Program().compile(source, { target });
			a.equalValues(result.errors, []);
			a.assert(result.ir);
			a.ok(result.ir.includes('call double @gb.fn.'));
			a.ok(result.ir.includes('ret i32 42'));
		}
	});

	s.test('numeric arms bind after generic specialization and threaded casts', (a: TestApi) => {
		const declarations = `extend Float64 (s: String, flag: Bool): Float64 { 1.25 };
extend Int8 (x: Float64, flag: Bool): Int8 { Int8(7) };
export convert = <T>(x: T): Float64 { Float64(x, true) };
export thread = <T>(x: T): Float64 { x -> Float64(true) };
export mark = (): Int32 { 1 };`;
		checkBorrowedCall(a, `${declarations}
main { convert('x') >> out; thread('x') >> out; mark() -> Float64() -> Int8(true) >> out }`, ['1.25', '1.25', '7']);
		for (const fn of ['convert', 'thread']) {
			const { errors } = Program().compile(`${declarations} main { ${fn}(false) >> out }`);
			a.ok(errors.some(error => error.message.includes('takes a single numeric value')));
		}
	});

	s.test('numeric arms defer nested type parameters until concrete binding', (a: TestApi) => {
		const declarations = `extend Float64 (b: Buffer<Int32>): Float64 { 1.25 };
convert = <T>(b: Buffer<T>): Float64 { Float64(b) };`;
		checkBorrowedCall(a, `${declarations} main { convert(Buffer<Int32>(1)) >> out }`, ['1.25']);
		const { errors } = Program().compile(`${declarations} main { convert(Buffer<Bool>(1)) >> out }`);
		a.ok(errors.some(error => error.message.includes('Cannot convert "Buffer<Bool>"')));
	});

	s.test('checked casts do not fold through a numeric constructor arm', (a: TestApi) => {
		checkBorrowedCall(a, `extend Float64 (n: Int32): Float64 { 300.0 };
main {
	Int8(Float64(1)) >> Int8 { 1 } | NumericOverflow { 2 } | OutOfMemory { 3 } >> out
}`, ['2']);
	});

	s.test('unmatched numeric constructor arms preserve cast diagnostics', (a: TestApi) => {
		for (const [call, message] of [
			['Float64(false)', 'Cannot convert'],
			['Float64()', 'requires a numeric argument'],
			['Float64(1, 2)', 'takes a single numeric value'],
			['Float64(x)', 'Redundant type constructor'],
		] as const) {
			const { errors } = Program().compile(`extend Float64 (s: String): Float64 { 1.25 };
main { x = 2.5; ${call} >> out }`);
			a.ok(errors.some(error => error.message.includes(message)));
		}
	});

	s.test('specialized numeric thread casts reject nonnumeric carriers before lowering', (a: TestApi) => {
		const source = (type: string, input: string) =>
			`read = <T>(s: T): ${type} { s -> ${type}() }; main { read(${input}) >> out }`;
		const program = Program();
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			for (const type of ['Float32', 'Float64']) {
				const result = program.compile(source(type, 'false'), { target });
				a.equalValues(result.errors.map(e => e.message), [`Cannot convert "Bool" to "${type}"`]);
				a.ok(!result.bytes && !result.ir);
			}
			const valid = program.compile(source('Float32', '1'), { target });
			a.equalValues(valid.errors, []);
			if (target === 'wasm') {
				a.assert(valid.bytes);
				a.ok(WebAssembly.validate(valid.bytes));
			} else a.assert(valid.ir);
		}
	});

	s.test('numeric thread stages convert the carrier once and reject invalid arguments', (a: TestApi) => {
		for (const debug of [false, true]) {
			const program = Program({ debug });
			for (const [stage, message] of [
				["'abc' -> Int32()", 'Cannot convert'],
				['1.5 -> Int32(2)', 'takes a single numeric value'],
			] as const) {
				const { errors } = program.compile(`main { ${stage} >> out }`);
				a.ok(errors.some(error => error.message.includes(message)));
			}
			const { errors, bytes } = program.compile(`mark = (): Int32 { 'once' >> out; next 2 };
main { 1.5 -> Int32() >> out; mark() -> Uint32() -> Float64() >> out }`);
			a.equalValues(errors, []);
			a.assert(bytes);
			const output: string[] = [];
			runWasm(bytes, value => output.push(value));
			a.equalValues(output, ['1', 'once', '2.0']);
		}
	});

	s.test('thread preparation preserves effect ordering and evaluates retained carriers once', (a: TestApi) => {
		const source = `mark = (n: Int32): Int32 { n >> out; next n };
touch = (n: Int32, extra: Int32): Void { (n + extra) >> out };
maybe = (n: Int32, choose: Bool): Int32 | Void { choose ? n + 1 : n };
maybeBool = (flag: Bool): Int32 | Void { flag ? 23 : 22 };
main {
	mark(3) -> touch(mark(4)) -> touch(mark(5)) >> out;
	mark(7) -> maybe(false) -> touch(mark(8)) >> out;
	mark(9) -> maybe(true) -> touch(mark(10)) >> out;
	false -> maybeBool() >> out; true -> maybeBool() >> out
}`;
		for (const debug of [false, true]) {
			const program = Program({ debug });
			const parsed = program.parse(source);
			checker(parsed).run();
			a.equalValues(parsed.errors, []);
			const unchanged = snapshotGraph(parsed.root);
			for (let attempt = 0; attempt < 2; attempt++) {
				const output: string[] = [];
				runWasm(program.compileAst(parsed.root), value => output.push(value));
				a.equalValues(output, ['3', '4', '7', '5', '8', '3', '7', '8', '15', '7', '9', '10', '20', '10', '22', '23']);
				a.equalValues(unchanged(), []);
			}
		}
	});

	s.test('trace construction and recursive owned specializations leave frontend cycles unchanged', (a: TestApi) => {
		const source = `type Boom = Error & [ id: Int32 ];
boom = (): Boom { [ id = 7 ] };
repeat = <T>(value: own T, n: Int32): own T { n <= 0 ? value : repeat(value, n - 1) };
main {
	b = boom(); b.id >> out;
	repeat('text', 3) >> out;
	buffer = repeat(Buffer<Int32>(1), 2); length(buffer) >> out
}`;
		for (const debug of [false, true]) {
			const program = Program({ debug });
			const parsed = program.parse(source);
			checker(parsed).run();
			a.equalValues(parsed.errors, []);
			const unchanged = snapshotGraph(parsed.root);
			for (let attempt = 0; attempt < 2; attempt++) {
				const output: string[] = [];
				runWasm(program.compileAst(parsed.root), value => output.push(value));
				a.equalValues(output, ['7', 'text', '1']);
				a.equalValues(unchanged(), []);
			}
		}
	});
	s.test('Static length releases discarded heap temporaries', (a: TestApi) => {
		a.equalValues(runBorrowedCall(a, `spin = (i: Int32, total: Int32): Int32 {
	i >= 100000 ? total : spin(i + 1, total + length([Buffer<Int32>(4), i]))
};
main { spin(0, 0) >> out }`), ['200000']);
	});

	s.test('Static length evaluates arguments once in source order', (a: TestApi) => {
		for (const [expression, marks, count, result] of [
			['length(mark(7))', [7], 1, 1],
			['length(s = mark(7))', [7], 1, 1],
			['(length(s = [mark(7), mark(8)]) == 2 ? 3 : 4)', [7, 8], 2, 3],
			['x = mark(7); length(x)', [7], 1, 1],
			['length([mark(7), mark(8)])', [7, 8], 2, 2],
			['(length(mark(7)) == 1 ? 3 : 4)', [7], 1, 3],
		] as const) {
			const source = `mark = (i: Int32): Int32 { i >> out; next i }; main { ${expression} >> out }`;
			a.equalValues(runBorrowedCall(a, source), [...marks, result].map(String));
			for (const target of ['llvm', 'llvm-wasm'] as const) {
				const compiled = Program().compile(source, { target });
				a.equalValues(compiled.errors, []);
				const ir = compiled.ir;
				a.assert(ir);
				const calls = [...ir.matchAll(/call i32 @gb\.fn\.\d+\(i32 (\d+)\)/g)];
				a.equalValues(calls.map(call => Number(call[1])), [...marks]);
				const output = ir.indexOf(`sext i32 ${result} to i64`);
				const use = count === result ? output : ir.indexOf(`icmp eq i32 ${count}, ${count}`);
				a.ok(use > (calls.at(-1)?.index ?? -1) && output >= use);
			}
		}
	});

	s.test('LLVM mixed records use source positions for numeric access', (a: TestApi) => {
		const source = 'show = (r: [name: Int32, Int32]) { (r.1 + 1) >> out }; main { show([name = 3, 41]) }';
		const interleaved = 'show = (r: [Int32, name: Int32, Int32]) { r.0 >> out; r.1 >> out; r.name >> out; r.2 >> out }; main { show([3, name = 5, 41]) }';
		const labeled = 'show = (r: [x: Int32, Infinity: Int32, y: Int32]) { r.1 >> out }; main { show([x = 3, Infinity = 41, y = 5]) }';
		for (const target of ['llvm', 'llvm-wasm'] as const) {
			for (const [program, expected] of [[source, [41]], [trailingMixedRecord, [41]], [interleaved, [3, 5, 5, 41]], [labeled, [41]]] as const) {
				const { errors, ir } = Program().compile(program, { target });
				a.equalValues(errors, []);
				a.assert(ir);
				const stores = new Map<string, number>();
				const loads: string[] = [];
				for (const [, slot, value] of ir.matchAll(/getelementptr \{ i32, i32(?:, i32)? \}, ptr %\w+, i32 0, i32 (\d+)\s+(?:store i32 (\d+),|%\w+ = load i32,)/g)) {
					if (slot === undefined) continue;
					if (value === undefined) loads.push(slot);
					else stores.set(slot, Number(value));
				}
				a.equalValues(loads.map(slot => stores.get(slot)), [...expected]);
				if (program === source) a.ok(/add i32 %\w+, 1\b/.test(ir));
			}
			const invalid = Program().compile(source.replace('r.1', 'r.2'), { target });
			a.ok(invalid.errors.length > 0);
			a.equal(invalid.ir, undefined);
		}
	});

	s.test('LLVM target validates its bounded native subset', (a: TestApi) => {
		const program = Program();
		const source = 'main { 42 >> out; -2147483648 >> out; 2147483647 >> out; 0 >> out }';
		const native = program.compile(source, { target: 'llvm' });
		a.equal(native.errors.length, 0);
		a.equal(native.bytes, undefined);
		a.assert(native.ir);
		a.ok(native.ir.includes('sext i32 42 to i64'));
		a.ok(native.ir.includes('sext i32 -2147483648 to i64'));
		a.ok(native.ir.includes('sext i32 2147483647 to i64'));
		a.ok(native.ir.includes('sext i32 0 to i64'));
		for (const invalid of [
			'main {',
			'main { missing >> out }',
			'main { 18446744073709551616 >> out }',
			'export value = (): Int32 { 42 }',
		]) {
			const result = program.compile(invalid, { target: 'llvm' });
			a.ok(result.errors.length > 0, invalid);
			a.equal(result.ir, undefined);
			a.equal(result.bytes, undefined);
			a.equal(result.errors[0]?.position.source, invalid);
		}
		const empty = program.compile('main {}', { target: 'llvm' });
		a.equal(empty.errors.length, 0);
		a.ok(empty.ir?.includes('ret i32 0'));
		a.ok(!empty.ir?.includes('%out'));
		const wasm = program.compile(source);
		a.equal(wasm.errors.length, 0);
		a.ok(wasm.bytes);
		a.equal(wasm.ir, undefined);
		const debug = Program({ debug: true }).compile('main {}', { target: 'llvm' });
		a.equalValues(debug.errors, []);
		a.ok(debug.ir);
		const files = Program({ sys: {
			readFile: () => 'main {}',
			readBytes: () => new Uint8Array(),
		} });
		const file = files.compileFile('/main.gb', { target: 'llvm' });
		a.equal(file.errors.length, 0);
		a.equal(file.ir, empty.ir);
		const test = files.compileFile('/main.gb', { target: 'llvm', testMode: true });
		a.equalValues(test.errors, []);
		a.ok(test.ir);
	});
	s.test('LLVM standard output selects the Float64 String arm', (a: TestApi) => {
		const program = Program();
		const calls = /call ptr @gb\.fn\.\d+\(double [^,\n)]+\)/g;
		const fallback = /call i32 @(gb\.format\.float|ftoa)\(/g;
		for (const target of ['llvm', 'llvm-wasm'] as const) {
			for (const source of [
				'main { out(3.0) }',
				'main { 4.0 >> out }',
				'pick = (b: Bool): Float64 | Bool { b ? 3.0 : false }; main { pick(true) >> out }',
			]) {
				const result = program.compile(source, { target });
				a.assert(result.ir);
				a.equal(result.ir.match(calls)?.length, 1);
				a.equal(result.ir.match(fallback), null);
			}
			const mixed = program.compile('main { Float32(1.5) >> out; 7 >> out; IoError() >> out; out(3.0) }', { target });
			a.assert(mixed.ir);
			a.equal(mixed.ir.match(fallback)?.length, 1);
			a.equal(mixed.ir.match(calls)?.length, 1);
		}
		const files = Program({ sys: {
			readFile: () => '#test { out(3.0); 4.0 >> out } export target = (): Int32 { 5 }',
			readBytes: () => new Uint8Array(),
		} });
		const test = files.compileFile('/main.gb', { target: 'llvm', testMode: true });
		a.assert(test.ir);
		a.equal(test.ir.match(calls)?.length, 2);
		a.equal(test.ir.match(/call void @gb\.test\.output\(/g)?.length, 2);
	});

	s.test('LLVM Float64 output without a standard String arm uses defaults or host formatting', (a: TestApi) => {
		const index = 'export out = (f: Float64) { out_buffer(String(f)) };';
		const bundle = buildStdlibBundle('/index.gb', '/test.gb', {
			readFile: path => path === '/index.gb' ? index : 'export verify = (n: Int32) { n };',
			readBytes(path) { throw new Error(path); },
		});
		try {
			const arm = "extend String (f: Float64): own String { 'value=${f == 3.0}' };";
			const program = createCompiler(bundle).Program();
			const fallback = /call i32 @(gb\.format\.float|ftoa)\(/g;
			for (const target of ['llvm', 'llvm-wasm'] as const) {
				const custom = program.compile(arm + 'main { out(3.0); 4.0 >> out }', { target });
				a.assert(custom.ir);
				a.equal(custom.ir.match(/call ptr @gb\.fn\.\d+\(double /g)?.length, 2);
				a.equal(custom.ir.match(fallback), null);
				const defaults = program.compile(`extend String (f: Float64, n: Int32 = 7): own String { String(n) };
					main { out(3.0); 4.0 >> out }`, { target });
				a.assert(defaults.ir);
				a.equal(defaults.ir.match(/call ptr @gb\.fn\.\d+\(double [^,]+, i32 7\)/g)?.length, 2);
				const plain = program.compile('main { out(3.0); 4.0 >> out }', { target });
				a.assert(plain.ir);
				a.equal(plain.ir.match(fallback)?.length, 2);
			}
		} finally {
			createCompiler(packagedStdlib);
		}
	});

	s.test('Bundled Float64 String arm handles standard output but not raw strings', (a: TestApi) => {
		const index = `extend String (f: Float64): own String { f == 3.0 ? 'special' : 'other' };
			export out = (f: Float64) { out_buffer(String(f)) };
			export raw = () { out_buffer('raw') };`;
		const bundle = buildStdlibBundle('/index.gb', '/test.gb', {
			readFile: path => path === '/index.gb' ? index : 'export verify = (n: Int32) { n };',
			readBytes(path) { throw new Error(path); },
		});
		try {
			const program = createCompiler(bundle).Program();
			const source = 'main { raw(); out(3.0); 4.0 >> out }';
			const direct = program.compile(source);
			a.assert(direct.bytes);
			const output: string[] = [];
			runWasm(direct.bytes, text => output.push(text));
			a.equal(output.join(''), 'rawspecialother');
			for (const target of ['llvm', 'llvm-wasm'] as const) {
				const result = program.compile(source, { target });
				a.assert(result.ir);
				a.equal(result.ir.match(/call ptr @gb\.fn\.\d+\(double /g)?.length, 2);
				a.equal(result.ir.match(/call void @out_buffer\(/g)?.length, 3);
			}
		} finally {
			createCompiler(packagedStdlib);
		}
	});

	s.test('LLVM prepares global initialization and host entries from the checked source', (a: TestApi) => {
		let source = 'value = 42; export read = (): Int32 { value }';
		const program = Program({ sys: { readFile: () => source, readBytes: () => new Uint8Array() } });
		const library = program.compileFile('/entry.gb', { target: 'llvm' });
		a.equalValues(library.errors, []);
		a.assert(library.ir);
		a.ok(library.ir.includes('define i32 @"read"()'));
		a.ok(!library.ir.includes('define i32 @main'));
		source = 'export generic = <T>(value: T): T { value }';
		const generic = program.compileFile('/entry.gb', { target: 'llvm' });
		a.equal(generic.ir, undefined);
		a.ok(generic.errors[0]?.message.includes('no single wasm signature'));
		a.equal(generic.errors[0]?.position.source, source);
		const tests = program.compileTest('#test { equal(target(), 5) } export target = (): Int32 { 5 }', { target: 'llvm' });
		a.equalValues(tests.errors, []);
		a.ok(tests.ir);
		source = 'main {';
		const malformed = program.compileFile('/entry.gb', { target: 'llvm' });
		a.ok(malformed.errors.length);
		a.equal(malformed.errors[0]?.position.source, source);
		a.equal(malformed.ir, undefined);
		source = 'value = 42; main { value >> out }';
		const executable = program.compileFile('/entry.gb', { target: 'llvm', requireMain: true });
		a.equalValues(executable.errors, []);
		a.assert(executable.ir);
		a.equal(compileLlvm(executable.ast), executable.ir);
	});
	s.test('named stages and callbacks retain the declared error origin', (a: TestApi) => {
		const source = `type Pair<T> = { T, T };
twice = (n: Int32): Pair<Int32> {
	1 / n >> Int32 { String($) } | Error { origin($).fn } >> out;
	next n; next n + 1
};
apply = (cb: (Int32): Pair<Int32>, n: Int32): Pair<Int32> { cb(n) };
main { apply(twice, 0) >> out; twice(0) >> out; 0 >> twice >> out }`;
		for (const debug of [false, true]) {
			const { bytes, errors } = Program({ debug }).compile(source);
			a.equalValues(errors, []);
			a.assert(bytes);
			const output: string[] = [];
			runWasm(bytes, chunk => output.push(chunk));
			a.equalValues(output, ['twice', '0', '1', 'twice', '0', '1', 'twice', '0', '1']);
		}
	});
	s.test('integer division preserves its error origin and overflow payload', (a: TestApi) => {
		const source = `divide = (n: Int32, d: Int32): Int32 | DivByZero | NumericOverflow { n / d };
main {
	divide(1, 0) >> Int32 { String($) } | DivByZero { String($) } | NumericOverflow { $.operation } >> out;
	divide(-2147483648, -1) >> Int32 { String($) } | DivByZero { String($) } | NumericOverflow { $.operation } >> out
}`;
		for (const debug of [false, true]) {
			const { bytes, errors } = Program({ debug }).compile(source);
			a.equalValues(errors, []);
			a.assert(bytes);
			const output: string[] = [];
			runWasm(bytes, chunk => output.push(chunk));
			a.equalValues(output, ['DivByZero at divide:1', 'Int32 division']);
		}
	});
	s.test('LLVM numeric diagnostics and file builds use the checked source', (a: TestApi) => {
		let source = 'main { 6 / 0 >> out }';
		const program = Program({ sys: {
			readFile: () => source,
			readBytes: () => new Uint8Array(),
		} });
		const wasm = program.compile(source);
		const native = program.compileFile('/main.gb', { target: 'llvm' });
		a.equal(wasm.errors[0]?.message, 'division by zero');
		a.equal(native.errors[0]?.message, wasm.errors[0]?.message);
		a.equal(native.errors[0]?.position.start, 11);
		a.equal(native.errors[0]?.position.end, 12);
		a.equal(native.ir, undefined);

		source = `divide = (a: Int32, b: Int32): Int32 | DivByZero | NumericOverflow { a / b };
main {
	(6 / 2) >> out; sqrt(Float32(9.0)) >> out;
	divide(1, 0) >> Int32 { $ } | Error { 7 } >> out
}`;
		const compile = program.compile(source, { target: 'llvm' });
		a.equal(compile.errors.length, 0);
		a.ok(compile.ir?.includes('sdiv i32 6, 2'));
		const unchanged = snapshotGraph(compile.ast);
		a.equal(compileLlvm(compile.ast), compile.ir);
		a.equalValues(unchanged(), []);
		const file = program.compileFile('/main.gb', { target: 'llvm' });
		const { checked } = compile.ast;
		a.assert(checked?.entry);
		const entry = { ...checked.entry, sourcePaths: new Map([[source, 'main.gb']]) };
		a.equal(file.ir, compileLlvm({ ...compile.ast, checked: { ...checked, entry } }));
	});
	s.test('LLVM direct calls specialize untyped parameters by argument type', (a: TestApi) => {
		for (const target of ['llvm', 'llvm-wasm'] as const) {
			for (const calls of ["show(42); show('hello')", "show('hello'); show(42); show(43)"]) {
				const result = Program().compile('show=(s) { s >> out }; main { ' + calls + ' }', { target });
				a.equalValues(result.errors, []);
				a.assert(result.ir);
				const integer = /define internal void (@gb\.fn\.\d+)\(i32 /.exec(result.ir)?.[1];
				const string = /define internal void (@gb\.fn\.\d+)\(ptr /.exec(result.ir)?.[1];
				a.assert(integer && string && integer !== string);
				a.ok(result.ir.includes('call void ' + integer + '(i32 42)'));
				a.ok(result.ir.includes('call void ' + string + '(ptr '));
				if (calls.includes('43')) a.ok(result.ir.includes('call void ' + integer + '(i32 43)'));
			}
		}
	});
	s.test('LLVM specialization retries are deterministic after a source-spanned failure', (a: TestApi) => {
		const definitions = 'twice = <T>(n: T): T { n + n }; wrap = <T>(n: T): T { result = twice(n); twice(result) };';
		const valid = `${definitions} main { wrap(7) >> out; wrap(0.5) >> out }`;
		const invalid = `${definitions} main { wrap(7) >> out; missing >> out }`;
		let source = valid;
		const program = Program({ sys: { readFile: () => source, readBytes: () => new Uint8Array() } });
		const first = program.compileFile('/main.gb', { target: 'llvm' });
		a.equalValues(first.errors, []);
		a.assert(first.ir);
		source = invalid;
		const failed = program.compileFile('/main.gb', { target: 'llvm' });
		a.equal(failed.ir, undefined);
		const error = failed.errors[0];
		a.assert(error);
		a.equal(error.position.source.slice(error.position.start, error.position.end), "missing");
		source = valid;
		a.equal(program.compileFile('/main.gb', { target: 'llvm' }).ir, first.ir);
		const wasm = program.compile(valid);
		a.assert(wasm.bytes);
		const output: string[] = [];
		runWasm(wasm.bytes, chunk => output.push(chunk));
		a.equalValues(output, ['28', '2.0']);
		const unchanged = snapshotGraph(first.ast);
		a.equal(compileLlvm(first.ast), first.ir);
		a.equalValues(unchanged(), []);
	});
	s.test('LLVM preserves heap diagnostics and re-emits checked file inputs after an edit', (a: TestApi) => {
		const definitions = `eat = (value: own String): Int32 { length(value) };`;
		const valid = `${definitions} main { value = 'n\${3}'; eat(value) >> out }`;
		let source = valid;
		const program = Program({ sys: {
			readFile: () => source,
			readBytes: () => new Uint8Array(),
		} });
		const { ir, ast, errors } = program.compileFile('/main.gb', { target: 'llvm' });
		a.equalValues(errors, []);
		a.assert(ir);
		source = `${definitions} main { value = 'n\${3}'; alias = value; eat(value) >> out; length(alias) >> out }`;
		const expected = program.compile(source).errors[0];
		a.assert(expected);
		const failed = program.compileFile('/main.gb', { target: 'llvm' });
		const actual = failed.errors[0];
		a.assert(actual);
		a.equal(failed.ir, undefined);
		a.equal(actual.message, expected.message);
		a.equal(actual.position.start, expected.position.start);
		a.equal(actual.position.end, expected.position.end);
		a.equal(source.slice(actual.position.start, actual.position.end), 'alias');
		source = valid;
		a.equal(program.compileFile('/main.gb', { target: 'llvm' }).ir, ir);
		a.equal(compileLlvm(ast), ir);
	});
	s.test('shared semantic infrastructure compatibility', a => {
		const definition: NodeMap['label'] = {
			kind: 'label',
			start: 0,
			end: 5,
			line: 0,
			source: 'value',
		};
		const value: Symbol = {
			kind: 'variable',
			name: 'value',
			definition,
			flags: SdkFlags.Variable,
			type: BaseTypes.Int32,
			ownership: 'own',
			typeParams: [BaseTypes.Int32],
		};
		const shared: SdkSymbol<Node, Type> = value;
		const table = SymbolTable({ value });
		const empty = SymbolTable();
		empty.set('value', value);
		const inferred: Symbol | undefined = empty.get('value');
		a.equal(inferred?.kind, 'variable');
		a.equal(Flags, SdkFlags);
		a.equal(table.getWithReference('value', definition) === shared, true);
		a.equal(value.references?.[0], definition);
		a.equal(table.get('value')?.ownership, 'own');
		a.equal(table.get('value')?.type, BaseTypes.Int32);
	});

	s.test('public highlighting contract', it => {
		it.test('marks fold boundaries without folding literal delimiters', a => {
			const cases: [string, [string, number, number][]][] = [
				[
					'var x = [{ value: (1) }]',
					[
						['[', 1, 0],
						['{', 1, 0],
						['}', 0, 1],
						[']', 0, 1],
					],
				],
				['\'hello ${value} again ${other}\'', [['\'hello ${', 1, 0], ['} again ${', 1, 1], ['}\'', 0, 1]]],
				['\'{}\'', []],
				['var f = (x: Int32) { x }; f(1)', [['{', 1, 0], ['}', 0, 1]]],
				['{ 0xg }', [['{', 1, 0], ['}', 0, 1]]],
			];
			for (const [source, expected] of cases) {
				const tokens = [...highlight.resume({ source: highlightSource(source) })];
				a.equalValues(
					tokens.filter(token => token.foldStart || token.foldEnd)
						.map(token => [source.slice(token.start, token.end), token.foldStart, token.foldEnd]),
					expected,
				);
				const iterator = highlight.resume({ source: highlightSource(source) });
				const first = iterator.next();
				if (!first.done) {
					const snapshot = { ...first.value };
					const other = highlight.resume({ source: highlightSource(source) });
					other.next();
					a.equalValues([first.value, ...iterator], tokens);
					a.equalValues(first.value, snapshot);
					a.equalValues([...other], tokens.slice(1));
				}
				a.equalValues([...highlight.resume({ source: highlightSource(source) })], tokens);
			}
		});
		it.test('normalizes categories and omits EOF', a => {
			a.equalValues(
				[...highlight.resume({ source: highlightSource('var value = 42') })].map(token => token.highlight),
				['keyword', 'identifier', 'operator', 'number'],
			);
			a.equalValues([...highlight.resume({ source: highlightSource('') })], []);
		});
		it.test('preserves original source positions and independent calls', a => {
			const source = 'first\nsecond';
			const tokens = [...highlight.resume({ source: highlightSource(source) })];
			a.equalValues(
				tokens
					.filter(token => token.highlight === 'identifier' || token.highlight === 'text')
					.map(token => [source.slice(token.start, token.end), token.line]),
				 [['first', 0], ['second', 1]],
			);
			a.equal(tokens.every(token => token.source === source), true);
			a.equalValues([...highlight.resume({ source: highlightSource(source) })], tokens);
		});
	});

	const { h } = s;

	s.test('formats conditional expressions', it => {
		it.should('use case-style layout for conditional chains', a => {
			const source = `choose = (a: Bool, b: Bool): Int32 {
	next a?1:b ? 2 : 3
};`;
			const expected = `choose = (a: Bool, b: Bool): Int32 {
	next a ? 1
	: b ? 2
	: 3
};`;
			const formatted = Program().format(source);
			a.equal(formatted.errors.length, 0);
			a.equal(formatted.changed, true);
			a.equal(formatted.source, expected);
			const stable = Program().format(formatted.source);
			a.equal(stable.changed, false);
			a.equal(stable.source, expected);
		});

		it.should('break and indent a conditional that exceeds the line width', a => {
			const source = `choose = (condition: Bool): Int32 {
	next condition ? 1 : 2
};`;
			const expected = `choose = (condition: Bool): Int32 {
	next condition ?
		1
	: 2
};`;
			a.equal(Program().format(source, { lineWidth: 16 }).source, expected);
		});

		it.should('preserve CRLF line endings', a => {
			const source = 'value = true?1:false?2:3;\r\n';
			const expected = 'value = true ? 1\r\n: false ? 2\r\n: 3;\r\n';
			a.equal(Program().format(source).source, expected);
		});

		it.should('preserve grouped conditional branches', a => {
			const source = `choose = (a: Bool, b: Bool): Int32 {
	next a ? (b?1:2) : (b ? 3 : 4)
};`;
			const expected = `choose = (a: Bool, b: Bool): Int32 {
	next a ? (b ? 1 : 2) : (b ? 3 : 4)
};`;
			a.equal(Program().format(source).source, expected);
		});

		it.should('preserve invalid source', (a: TestApi) => {
			const source = 'value = true ?;';
			const formatted = Program().format(source);
			a.assert(formatted.errors.length > 0);
			a.equal(formatted.source, source);
		});

		it.should('return errors that remain stable across format calls', a => {
			const program = Program();
			const formatted = program.format('value = (flag: Bool) { flag ? 1 : 2 };');
			program.format('value = true ?;');
			a.equal(formatted.errors.length, 0);
		});

		it.should('format prelude definitions but reject compiling them', (a: TestApi) => {
			const source = 'out = 1;';
			const program = Program();
			a.equal(program.format(source).errors.length, 0);
			a.assert(
				program
					.compile(source)
					.errors.some(error => error.message.includes('"out" is a built-in')),
			);
		});
	});

	s.test('builds the stdlib from an ordinary index module closure', a => {
		const files: Record<string, string> = {
			'/stdlib/index.gb': `export utility = @.support; internalUtility = (): Int32 { 7 }; export seven = (): Int32 { internalUtility() };`,
			'/stdlib/support.gb': `export value = (): Int32 { 42 };`,
			'/stdlib/test.gb': `export verify = (condition: Bool) { condition };`,
		};
		const bundle = buildStdlibBundle('/stdlib/index.gb', '/stdlib/test.gb', {
			readFile(path) {
				const source = files[path];
				if (source === undefined) throw new Error(`ENOENT: ${path}`);
				return source;
			},
			readBytes(path) {
				throw new Error(`ENOENT: ${path}`);
			},
		});
		const decoded = decodeBundle(bundle);
		a.equal(decoded.entry, 'index.gb');
		a.equal(decoded.test, 'test.gb');
		a.equal(
			[...decoded.modules.keys()].join(','),
			'support.gb,index.gb,test.gb',
		);
		try {
			const compiler = createCompiler(bundle);
			a.ok(compiler.Program().symbolTable.get('internalUtility'));
		} finally {
			createCompiler(packagedStdlib);
		}
	});

	s.test('library modules cannot print stored opaque handles', (a: TestApi) => {
		const build = (field: string) => Program({
			sys: {
				readFile: () => `type Row = [handle:NativeHandle,key:Int32];
					export inspect = (b:Buffer<Row>) { get(b,0).${field} >> out }`,
				readBytes: path => { throw new Error(`ENOENT: ${path}`); },
			},
		}).buildLibrary('/lib.gb');
		a.equalValues(build('key').errors, []);
		a.ok(build('handle').errors.some(e => e.message.includes('cannot inspect')));
	});

	s.test('GBM imports preserve numeric returns and signed branches', (a: TestApi) => {
		for (const [type, literal, expected] of [
			['Int64', '-4503599627370497', 'ret i64 -4503599627370497'],
			['Float64', '-1e100', 'ret double 0xD4B249AD2594C37D'],
			['Float64', '-0.0', 'ret double 0x8000000000000000'],
		] as const) {
			const lib = `export read = (): ${type} { ${literal} };`;
			const built = Program({
				sys: {
					readFile: () => lib,
					readBytes: path => { throw new Error(`ENOENT: ${path}`); },
				},
			}).buildLibrary('/lib.gb');
			a.equalValues(built.errors, []);
			const bundle = built.bundle;
			a.assert(bundle);
			for (const ext of ['gb', 'gbm']) {
				const map = `#importmap { @fixture = './lib.${ext}'; }`;
				const program = Program({
					sys: {
						readFile(path) {
							if (path === '/lib.gb') return lib;
							if (path === '/branch.gb') return `${map}
								choose = (): Int32 { @fixture.read() < 0 ? 11 : 22 };
								main { choose() >> out }`;
							return `${map}
								main { @fixture.read() >> out }`;
						},
						readBytes: () => bundle,
					},
				});
				for (const target of ['llvm', 'llvm-wasm'] as const) {
					const result = program.compileFile('/main.gb', { target });
					a.equalValues(result.errors, []);
					a.ok(result.ir?.includes(expected));
					if (type !== 'Int64') continue;
					const branch = program.compileFile('/branch.gb', { target });
					a.equalValues(branch.errors, []);
					a.assert(branch.ir);
					a.ok(branch.ir.includes(expected));
					a.ok(/icmp slt i64 .*\s+br i1 .*label %return.true\d+, label %return.false\d+\s+return.true\d+:\s+ret i32 11\s+return.false\d+:\s+ret i32 22/.test(branch.ir));
				}
				if (type !== 'Int64') continue;
				const wasm = program.compileFile('/main.gb');
				a.equalValues(wasm.errors, []);
				a.assert(wasm.bytes);
				a.ok(WebAssembly.validate(wasm.bytes));
				let output = '';
				runWasm(wasm.bytes, value => output += value);
				a.equal(output, literal);
			}
		}
	});

	s.test('omits module source text from gbm bundles', (a: TestApi) => {
		const source = `export identity = (value: Int32): Int32 {
			value
		}`;
		const built = Program({
			sys: {
				readFile: path => {
					if (path === '/lib.gb') return source;
					throw new Error(`ENOENT: ${path}`);
				},
				readBytes: path => {
					throw new Error(`ENOENT: ${path}`);
				},
			},
		}).buildLibrary('/lib.gb');
		a.equal(built.errors.length, 0);
		const bundle = built.bundle;
		a.assert(bundle, 'Bundle build failed');
		const decoded = decodeBundle(bundle);
		a.equalValues([...encodeModuleBundle(decoded)], [...bundle]);
		const [module] = resolveModuleInterfaces(bundle);
		const identity = module?.exports.get('identity');
		a.assert(identity?.signature);
		a.equal(identity.signature.parameters[0]?.type.family, 'int');
		a.equal(identity.signature.result?.type.size, 4);
		a.equal(identity.artifact?.target, 'wasm');
		a.equal(
			decoded.objects.some(object => object.name === 'identity'),
			true,
		);
		for (const graph of decoded.modules.values()) {
			const { nodes } = materializeModuleGraph(graph, graph.path, ref => ({ name: ref.s }));
			for (const node of nodes) {
				a.equal(node.source, graph.path);
				a.equalValues([node.start, node.end, node.line], [0, 0, 0]);
				if (node.kind === 'def' || node.kind === 'fn') {
					const symbol = node.symbol;
					a.equal(!!symbol && typeof symbol === 'object' && Object.hasOwn(symbol, 'definition'), false);
				}
			}
		}
		const sourceBytes = [...source].map(ch => ch.charCodeAt(0));
		const includesSource = bundle.some((_, start) =>
			sourceBytes.every((byte, offset) => bundle[start + offset] === byte),
		);
		a.equal(includesSource, false);
	});

	s.test('retains checked function bodies alongside their wasm objects', (a: TestApi) => {
		const source = `touch = (value: Int32): Void { done };
export stored = (value: Int32): Int32 { touch(value); next value + 1 };
export inline = (value: Int32): Int32 { value + 1 };`;
		const checked = Program({
			sys: {
				readFile: () => source,
				readBytes: path => {
					throw new Error(`ENOENT: ${path}`);
				},
			},
		}).compileFile('/lib.gb');
		const sourceDefinitions = checked.ast.children.filter(
			(node): node is NodeMap['def'] => node.kind === 'def',
		);
		const root: NodeMap['root'] = {
			...checked.ast,
			children: sourceDefinitions,
		};
		const objects: LibraryObject[] = [];
		const direct = compileWasm({ root, objectSink: objects });
		const external = new Set(['Int32', 'Void']);
		const decoded = decodeBundle(
			encodeBundle(
				'lib.gb',
				[{ path: 'lib.gb', hash: 'fixture', root }],
				name => external.has(name),
				objects,
			),
		);
		const module = decoded.modules.get('lib.gb');
		a.assert(module, 'Missing fixture module');

		const types = new Map<string, Type>();
		const symbols = new Map<string, Symbol>();
		for (const definition of sourceDefinitions) {
			const fn = definition.value;
			a.equal(fn.kind, 'fn');
			if (fn.kind !== 'fn') continue;
			const returnType = fn.symbol.returnType;
			if (returnType?.name) types.set(returnType.name, returnType);
			if (fn.returnType?.kind === 'typeident' && fn.returnType.symbol.name)
				symbols.set(fn.returnType.symbol.name, fn.returnType.symbol);
			for (const parameter of fn.parameters ?? []) {
				const type = parameter.symbol.type;
				if (type?.name) types.set(type.name, type);
				if (
					parameter.type?.kind === 'typeident' &&
					parameter.type.symbol.name
				)
					symbols.set(parameter.type.symbol.name, parameter.type.symbol);
			}
		}
		const materialized = materializeModule(
			module,
			'lib.gb',
			name => {
				const symbol = symbols.get(name);
				if (!symbol) throw new Error(`Missing external symbol ${name}`);
				return symbol;
			},
			name => {
				const type = types.get(name);
				if (!type) throw new Error(`Missing external type ${name}`);
				return type;
			},
			() => {
				throw new Error('Unexpected module symbol');
			},
			() => {
				throw new Error('Unexpected module type');
			},
		);
		a.assert(materialized.kind === 'root');
		const definitions = new Map<string, NodeMap['def']>(
			materialized.children
				.filter((node): node is NodeMap['def'] => node.kind === 'def')
				.map(definition => [definition.symbol.name, definition]),
		);
		const stored = definitions.get('stored')?.value;
		const inline = definitions.get('inline')?.value;
		a.assert(
			stored?.kind === 'fn' && inline?.kind === 'fn',
			'Missing fixture functions',
		);
		a.equal(stored.objectBacked, true);
		a.assert(stored.statements);
		a.assert(stored.statements.length > 0);
		a.assert(stored.children.length > 0);
		a.equal(inline.objectBacked, undefined);
		a.assert(inline.statements);
		a.equal(inline.statements.length > 0, true);

		const objectMap = new Map<Symbol, (typeof decoded.objects)[number]>();
		for (const object of decoded.objects) {
			const symbol = definitions.get(object.name)?.symbol;
			a.assert(symbol, `Missing object symbol ${object.name}`);
			objectMap.set(symbol, object);
		}
		const spliced = compileWasm({
			root: materialized,
			splice: {
				objects: objectMap,
				resolveRef: ref => {
					const symbol = definitions.get(ref.name)?.symbol;
					if (!symbol) throw new Error(`Missing relocation ${ref.name}`);
					return symbol;
				},
			},
		});
		a.equalValues([...spliced], [...direct]);
	});

	s.test('tokenizes editor input through the SDK', a => {
		const source = "export value = 1\n'line\n${value}' \" export";
		const tokens = [...tokenize(scan, source)];
		a.equalValues(
			tokens.map(token => token.kind),
			[
				'export',
				'ident',
				'=',
				'number',
				'strhead',
				'ident',
				'strtail',
				'tokenizer-error',
				'export',
			],
		);
		a.equal(tokens[4]?.line, 1);
		a.equal(tokens[5]?.line, 2);
	});

	s.test('runtime arguments are shared through typed dispatch', (a: TestApi) => {
		for (const arm of [
			"Array<String> { set($, 0, 'bad') }",
			"(items: Array<String>) { set(items, 0, 'bad') }",
			'Array<String> { takeItems($) }',
			'Array<String> { takeItems([$]) }',
			'Array<String> { $ >> takeItems }',
			'(items: Array<String>) { takeItems(items) }',
		]) {
			const take = arm.includes('takeItems') ? 'takeItems = (a: own Array<String>): Void { length(a) >> out };' : '';
			const source = `${take} main { runtime.args() >> ${arm} | Error { 'failed' >> out } }`;
			const { errors } = Program().compile(source);
			a.ok(errors.some(error => /borrow|mutable binding/.test(error.message)), arm);
		}
		for (const mode of ['var ', 'own ', '']) {
			const body = mode === 'var ' ? "set(a, 0, 'bad')" : 'length(a) >> out';
			const result = Program().compile(`change = (a: ${mode}Array<String>) { ${body} } | (n: Int32) { n >> out };
				main { runtime.args() >> Array<String> { $ >> change } | Error { 'error' >> out } }`);
			if (mode) a.ok(result.errors.some(error => /mutable access|shared borrow/.test(error.message)), mode);
			else a.equalValues(result.errors, []);
		}
		for (const value of ['$', 'Array<String>(1)']) {
			const result = Program().compile(`emit = (n: Int32): Void { n >> out };
				main { runtime.args() >> Array<String> {
					alias = emit(7) ?? ${value}; set(alias, 0, 'bad'); next 1
				} | Error { 0 } >> out }`);
			if (value === '$') a.ok(result.errors.some(error => error.message.includes('borrow')));
			else a.equalValues(result.errors, []);
		}
		for (const pipeline of [
			"Array<String> { alias = [$]; set(alias, 0, 'bad'); next 1 } | Error { 0 } >> out",
			"Array<String> { alias = [$]; next alias -> set(0, 'bad') -> length() } | Error { 0 } >> out",
			'Array<String> { a = $; b = [a]; takeItems(b); next 1 } | Error { 0 } >> out',
			'Array<String> { $ } | Error { Array<String>(0) } >> takeItems',
			'Array<String> { box = [items = $]; next length(box.items) } | Error { 0 } >> out',
			'Array<String> { [items = $] } | Error { [items = Array<String>(0)] } >> (box) { length(box.items) >> out }',
		]) {
			const take = pipeline.includes('takeItems') ? 'takeItems = (a: own Array<String>): Void { length(a) >> out };' : '';
			const result = Program().compile(`${take} main { runtime.args() >> ${pipeline} }`);
			a.ok(result.errors.some(error => /borrow|mutable carrier/.test(error.message)), pipeline);
		}
		for (const [type, value] of [
			['Array<String>', '[a]'], ['Array<String>', '[[a]]'], ['String', '[get(a, 0)]'],
			['[item: String]', '[item = get(a, 0)]'],
			['[items: Array<String>]', '[[items = a]]'],
			['[items: Array<String>]', '[[[items = [a]]]]'],
		]) {
			const source = `claim = (a: Array<String>): own ${type} { ${value} };
				main { runtime.args() >> Array<String> { length(claim($)) >> out } | Error { 'error' >> out } }`;
			a.ok(Program().compile(source).errors.some(error => error.message.includes('borrow')), source);
		}
		for (const value of ['[items = a]', '[[items = a]]', '[items = Array<String>(1)]']) {
			const source = `claim = (a: Array<String>, flag: Bool): own [items: Array<String>] {
				flag ? ${value} : [items = Array<String>(0)]
			};
			main { runtime.args() >> Array<String> { length(claim($, true)) >> out } | Error { 'error' >> out } }`;
			const result = Program().compile(source);
			if (value.includes('= a')) a.ok(result.errors.some(e => e.message.includes('cannot embed borrowed')), source);
			else a.equalValues(result.errors, []);
		}
		const local = Program().compile(`main {
			runtime.args() >> Array<String> { a = Array<Int32>(1); next a -> set(0, length($)) -> get(0) }
				| Error { 0 } >> out
		}`);
		a.assert(local.bytes, local.errors.map(e => e.message).join('; '));
		let output = '';
		runWasm(local.bytes, chunk => { output += chunk; }, { args: ['one'] });
		a.equal(output, '1');
		for (const op of ['argumentCountHost()', 'internalProcessArgs()', 'length(argumentSnapshot)'])
			a.ok(Program().compile(`main { ${op} >> out }`).errors.length > 0);
	});

	s.test('argument snapshots are lazy and local to each instance', (a: TestApi) => {
		const program = Program();
		a.equal(program.symbolTable.get('argumentSnapshot'), undefined);
		const result = program.compile(`main {
			'start' >> out;
			runtime.args() >> Array<String> { get($, 0) >> out } | Error { 'failed' >> out }
		}`);
		a.assert(result.bytes, result.errors.map(e => e.message).join('; '));
		const bytes = withAllocationProbe(result.bytes);
		const output: string[] = [];
		function instance(value: string) {
			const args = [value];
			const { exports: { main, memory } } = instantiateWasm(bytes, chunk => {
				if (chunk === 'start' && args[0] === value)
					a.equal(new Uint32Array(memory.buffer, probeOffset, 4)[1], 0);
				output.push(chunk);
			}, { args });
			a.assert(typeof main === 'function');
			main();
			args[0] = 'changed';
			return main;
		}
		const first = instance('one');
		const second = instance('two');
		first();
		second();
		a.equalValues(output, ['start', 'one', 'start', 'two', 'start', 'one', 'start', 'two']);
	});

	s.test('runtime providers deny by default and recover without publishing partial arguments', (a: TestApi) => {
		const args = `runtime.args() >> Array<String> { get($, 1) >> out } | Unsupported { 'U' >> out } | IoError { 'E' >> out };`;
		const env = `runtime.env('key') >> String { $ >> out } | Unsupported { 'U' >> out } | IoError { 'E' >> out }
			| InvalidRange { 'I' >> out } | NotFound { 'N' >> out };`;
		const source = `main { ${args.repeat(3)} ${env.repeat(2)} 'ok' >> out }`;
		const result = Program().compile(source);
		const { ir } = Program().compile(source, { target: 'llvm-wasm' });
		a.assert(ir);
		for (const [name, signature] of [
			['argumentCountHost', ''],
			['argumentHost', 'i32, ptr, ptr'],
			['environmentHost', 'ptr, ptr, ptr, ptr'],
		] as const) {
			a.ok(ir.includes(`declare i32 @${name}(${signature}) "wasm-import-module"="env" "wasm-import-name"="${name}"`));
		}
		a.assert(result.bytes, result.errors.map(e => e.message).join('; '));
		a.equalValues(WebAssembly.Module.imports(new WebAssembly.Module(result.bytes))
			.map(i => i.module + '.' + i.name).sort(),
			['env.argumentCountHost', 'env.argumentHost', 'env.environmentHost', 'env.out_buffer']);
		let output = '';
		const write = (chunk: string) => { output += chunk; };
		runWasm(result.bytes, write);
		a.equal(output, 'UUUUUok');
		output = '';
		let reads = 0, lookups = 0;
		runWasm(result.bytes, write, {
			args: ['one', 'two'],
			env(name) {
				if (!lookups++) throw new Error('retry');
				return name;
			},
		});
		a.equal(output, 'twotwotwoEkeyok');
		output = '';
		const values = ['one', 'two'];
		Object.defineProperty(values, 1, { get() {
			if (!reads++) throw new Error('retry');
			return 'two';
		} });
		runWasm(result.bytes, chunk => {
			write(chunk);
			if (chunk === 'two') values.length = 0;
		}, { args: values });
		a.equal(output, 'EtwotwoUUok');
	});

	s.test('environment lookup checks memory and imports no argument operations', (a: TestApi) => {
		const source = `export lookup = (name: String): Int32 {
			runtime.env(name) >> String { length($) } | NotFound { -4 } | InvalidRange { -2 } | Unsupported { -1 } | IoError { -3 }
		};`;
		const result = Program({ sys: {
			readFile: () => source, readBytes: () => new Uint8Array(),
		} }).compileFile('env.gb');
		a.assert(result.bytes, result.errors.map(e => e.message).join('; '));
		a.equalValues(WebAssembly.Module.imports(new WebAssembly.Module(result.bytes)).map(i => i.name), ['environmentHost']);
		let calls = 0;
		const { memory, lookup } = instantiateWasm(result.bytes, undefined, {
			env(name) { calls++; return name; },
		}).exports;
		a.assert(typeof lookup === 'function');
		const p = memory.buffer.byteLength - 12;
		const header = new DataView(memory.buffer, p);
		header.setUint32(0, 5, true);
		a.equal(lookup(p), -2);
		a.equal(lookup(-1), -2);
		header.setUint32(0, 1, true);
		header.setUint8(8, 0);
		a.equal(lookup(p), -2);
		a.equal(calls, 0);
		header.setUint8(8, 97);
		a.equal(lookup(p), 1);
	});

	s.test('byte stream operations stay private and writer results must be consumed', (a: TestApi) => {
		for (const source of [
			"@fs.readFileHost('p', Buffer<Uint8>(1)) >> out",
			"@fs.writeFileHost('p', Buffer<Uint8>(1)) >> out",
			'randomHost(Buffer<Uint8>(1)) >> out',
			'stdinHost(Buffer<Uint8>(1)) >> out',
			'streamResult(1) >> out',
			'Buffer<Uint8>(1) >> stdout',
			'stdin() >> stderr',
		]) a.ok(Program().compile(`main { ${source} }`).errors.length > 0, source);
	});

	s.test('nested union branches can both tail-call', (a: TestApi) => {
		const result = Program().compile(`spin = (n: Int32): Int32 | String {
			n <= 0 ? 'ok' : n > 2 ? spin(n - 2) : spin(n - 1)
		};
		main { spin(50000) >> Int32 { $ >> out } | String { $ >> out } }`);
		a.assert(result.bytes, result.errors.map(e => e.message).join('; '));
		const output: string[] = [];
		runWasm(result.bytes, chunk => output.push(chunk));
		a.equalValues(output, ['ok']);
	});

	s.test('file pipes isolate buffers, bypass failed reads and recover', (a: TestApi) => {
		const copy = `['π', 3] >> @fs.read
			>> Buffer<Uint8> { ['out', $] >> @fs.write >> Int32 { $ } | Error { -4 } }
			| Unsupported { -1 } | InvalidRange { -2 } | IoError { -3 } >> out`;
		const result = Program().compile(`main {
			${copy}; ${copy}; ${copy};
			@fs.write('empty', Buffer<Uint8>(0)) >> Int32 { $ } | Unsupported { -1 } | InvalidRange { -2 } | IoError { -3 } >> out;
			'ok' >> out
		}`);
		a.assert(result.bytes, result.errors.map(e => e.message).join('; '));
		const text: string[] = [];
		runWasm(result.bytes, chunk => text.push(chunk));
		a.equalValues(text, ['-1', '-1', '-1', '-1', 'ok']);
		for (const failure of [-2, -1, NaN, 4, 0.5, 'throw', 'grow'] as const) {
			const writes: string[] = [];
			let reads = 0;
			text.length = 0;
			const instance = instantiateWasm(result.bytes, chunk => text.push(chunk), {
				readFile(path, bytes) {
					a.equal(path, 'π');
					a.equal(bytes.length, 3);
					bytes.set([255, 0, 99]);
					if (++reads !== 1) return 2;
					if (failure === 'throw') throw new Error('denied');
					if (failure === 'grow') {
						(instance.exports.memory as WebAssembly.Memory).grow(1);
						return 2;
					}
					return failure;
				},
				writeFile(path, bytes) {
					writes.push(path + ':' + bytes);
					return writes.length === 1 ? 1 : bytes.length;
				},
			});
			instance.exports.main?.();
			a.equalValues(writes, ['out:255,0', 'out:255,0', 'empty:']);
			a.equalValues(text, [failure === -2 ? '-2' : '-3', '-4', '2', '0', 'ok']);
		}
	});

	s.test('releases owned file results after positional pipe dispatch', (a: TestApi) => {
		const result = Program().compile(`step = (path: String): Void {
			[path, 4096] >> @fs.read >> Buffer<Uint8> { ['out', $] >> @fs.write >> out }
				| Error { 'E' >> out }
		};
		main { loop >> (i: Int32) { i >= 200 ? break; step('input') } }`);
		a.assert(result.bytes, result.errors.map(e => e.message).join('; '));
		let calls = 0, output = '';
		const run = runWasm(result.bytes, chunk => output += chunk, {
			readFile: (_, bytes) => ++calls % 2 ? -2 : bytes.length,
			writeFile: (_, bytes) => bytes.length,
		});
		a.equal(output, 'E4096'.repeat(100));
		a.equal(run.pages, 1);
	});

	s.test('file bounds are checked before calling providers', (a: TestApi) => {
		const source = `export send = (path: String, bytes: Buffer<Uint8>): Int32 {
			@fs.write(path, bytes) >> Int32 { $ } | InvalidRange { -2 } | Unsupported { -1 } | IoError { -3 }
		};`;
		const result = Program({ sys: {
			readFile: () => source, readBytes: () => new Uint8Array(),
		} }).compileFile('files.gb');
		a.assert(result.bytes, result.errors.map(e => e.message).join('; '));
		const imports = WebAssembly.Module.imports(new WebAssembly.Module(result.bytes));
		a.equalValues(imports.map(i => i.name), ['writeFileHost']);
		let calls = 0;
		const { memory, send } = instantiateWasm(result.bytes, undefined, {
			writeFile(path, bytes) {
				calls++;
				a.equal(path, 'x');
				bytes.fill(0);
				return bytes.length;
			},
		}).exports;
		a.assert(typeof send === 'function');
		const pointer = memory.buffer.byteLength - 12;
		const header = new DataView(memory.buffer, pointer);
		header.setUint32(0, 1, true);
		header.setUint32(4, 1, true);
		a.equal(send(pointer, pointer), -2);
		header.setUint8(8, 120);
		a.equal(send(-1, pointer), -2);
		a.equal(send(pointer, pointer + 8), -2);
		header.setUint32(4, 5, true);
		a.equal(send(pointer, pointer), -2);
		a.equal(calls, 0);
		header.setUint32(4, 1, true);
		a.equal(send(pointer, pointer), 1);
		a.equal(header.getUint8(8), 120);
	});

	s.test('random bytes require a secure provider and publish only complete fills', (a: TestApi) => {
		const read = `randomBytes(3) >> Buffer<Uint8> {
			Int32(get($, 0)) >> out; Int32(get($, 1)) >> out; Int32(get($, 2)) >> out
		} | Unsupported { 'absent' >> out } | InvalidRange { 'invalid' >> out } | IoError { 'failed' >> out }`;
		const result = Program().compile(`main {
			randomBytes(0) >> Buffer<Uint8> { length($) >> out } | Error { 'unexpected' >> out };
			${read}; ${read}; 'ok' >> out
		}`);
		a.assert(result.bytes, result.errors.map(e => e.message).join('; '));
		const imports = WebAssembly.Module.imports(new WebAssembly.Module(result.bytes));
		a.ok(imports.some(entry => entry.name === 'randomHost'));
		const text: string[] = [];
		runWasm(result.bytes, chunk => text.push(chunk));
		a.equalValues(text, ['0', 'absent', 'absent', 'ok']);
		for (const failure of [0, -1, 3, 0.5, NaN, 'throw', 'grow'] as const) {
			let calls = 0;
			text.length = 0;
			const instance = instantiateWasm(result.bytes, chunk => text.push(chunk), {
				random(bytes) {
					calls++;
					if (calls === 2) {
						if (failure === 'throw') throw new Error('denied');
						if (failure === 'grow') {
							(instance.exports.memory as WebAssembly.Memory).grow(1);
							return bytes.length;
						}
						return failure;
					}
					bytes[0] = calls === 1 ? 255 : calls;
					return 1;
				},
			});
			instance.exports.main?.();
			a.equalValues(text, ['0', 'failed', '3', '4', '5', 'ok']);
		}
	});

	s.test('formatted output preserves leading U+FEFF in each callback', (a: TestApi) => {
		const expected = ['prefix', '\uFEFFabc', '\uFEFF', 'a\uFEFFb'];
		const { bytes, errors } = Program().compile(
			"main { 'prefix' >> out; '\uFEFFabc' >> out; '\uFEFF' >> out; 'a\uFEFFb' >> out }",
		);
		a.equalValues(errors, []);
		a.assert(bytes);
		const chunks: string[] = [];
		const text = runWasm(bytes, chunk => chunks.push(chunk));
		const output: number[] = [];
		const binary = runWasm(bytes, undefined, {
			stdout(chunk) {
				output.push(...chunk);
				return chunk.length;
			},
		});
		for (const result of [text, binary]) {
			a.ok(result.completed);
			a.equal(result.exitCode, 0);
		}
		a.equalValues(chunks, expected);
		a.equalValues([...new TextEncoder().encode(chunks.join(''))], output);
	});

	s.test('formatted output requires complete writes', (a: TestApi) => {
		const { bytes } = Program().compile("main { 'abcd' >> out }");
		a.assert(bytes);
		let calls = 0;
		for (const stdout of [
			() => { throw new Error('write failed'); },
			() => 0,
			() => ++calls === 1 ? 2 : 0,
		]) {
			a.throws(() => runWasm(bytes, undefined, { stdout }), { message: 'Failed to write to stdout' });
		}
		a.equal(calls, 2);
		const output: number[] = [];
		const result = runWasm(bytes, undefined, {
			stdout(chunk) {
				output.push(...chunk.subarray(0, 1));
				return 1;
			},
		});
		a.ok(result.completed);
		a.equalValues(output, [97, 98, 99, 100]);
		let text = '';
		a.ok(runWasm(bytes, chunk => text += chunk).completed);
		a.equal(text, 'abcd');
	});

	s.test('streams isolated binary chunks, completes short writes and stops on break', (a: TestApi) => {
		const result = Program().compile(`consume = (chunk: own Buffer<Uint8>): Void {
			stdout(chunk) >> Int32 { $ != 3 ? 'bad' >> out } | Error { 'failed' >> out }
		};
		main {
			stdin() >> Buffer<Uint8> { consume($) } | Error { 'failed' >> out };
			stdin() >> { break };
			'ok' >> out
		}`);
		a.assert(result.bytes, result.errors.map(e => e.message).join('; '));
		const imports = WebAssembly.Module.imports(new WebAssembly.Module(result.bytes));
		a.equalValues(imports.map(entry => entry.name).sort(), ['out_buffer', 'stdinHost', 'stdoutHost']);
		const chunks: Uint8Array[] = [];
		const output: number[] = [];
		let calls = 0;
		const run = runWasm(result.bytes, () => a.assert(false), {
			stdin(bytes) {
				calls++;
				if (calls === 201) return 0;
				bytes.set([calls, 0, 255]);
				return 3;
			},
			stdout(bytes) {
				if (bytes.length === 3) chunks.push(bytes);
				output.push(bytes[0] ?? -1);
				return 1;
			},
		});
		a.equal(calls, 202);
		a.equalValues([...chunks[0] ?? []], [1, 0, 255]);
		a.equalValues(output, [...Array.from({ length: 200 }, (_, i) => [i + 1, 0, 255]).flat(), 111, 107]);
		a.equal(run.pages, 1);
	});

	s.test('inlined calls consume concrete union dispatch arguments before emitting', (a: TestApi) => {
		checkBorrowedCall(a, `type Choice = Unsupported | OutOfMemory;
make = (n: Int32): own Choice | Int32 { n == 1 ? Unsupported() : n == 2 ? OutOfMemory() : 3 };
value = (x: Int32): Int32 { x };
direct = (n: Int32): Int32 {
	value(n >> make >> Unsupported { 1 } | OutOfMemory { 2 } | (i: Int32) { i })
};
main { direct(1) >> out; direct(2) >> out; direct(3) >> out }`, ['1', '2', '3']);
	});

	s.test('passes union dispatch results to calls across stdout failure and retry', (a: TestApi) => {
		const result = Program().compile(`expect = (ok: Bool) { ok >> Bool { !$ ? 'bad' } >> out };
		main { b = Buffer<Uint8>(1); expect(stdout(b) >> Int32 { $ == 1 } | Error { false }) }`);
		a.assert(result.bytes, result.errors.map(e => e.message).join('; '));
		let writes = 0;
		const output: string[] = [];
		const { main } = instantiateWasm(result.bytes, undefined, {
			stdout(bytes) {
				if (bytes.length === 1) {
					if (++writes === 2) throw new Error('write failed');
				} else output.push(new TextDecoder().decode(bytes));
				return bytes.length;
			},
		}).exports;
		a.assert(main);
		main();
		a.equalValues(output, []);
		main();
		a.equalValues(output, ['bad']);
		main();
		a.equalValues(output, ['bad']);
		a.equal(writes, 3);
	});

	s.test('stages named pipeline arguments without changing subsequent statement dispatch', (a: TestApi) => {
		const result = Program().compile(`check = (ok: Bool, expected: Bool = true) {
			ok >> Bool { $ != expected ? 'bad' } >> out
		};
		main {
			b = Buffer<Uint8>(1);
			check(ok = stdout(b) >> Int32 { $ == 1 } | Error { false });
			empty = Buffer<Uint8>(0);
			check(stdout(empty) >> Int32 { $ == 1 } | Error { true }, false);
			stdout(empty) >> Int32 { 'done' >> out } | Error { 'failed' >> out }
		}`);
		a.assert(result.bytes, result.errors.map(e => e.message).join('; '));
		const output: string[] = [];
		runWasm(result.bytes, undefined, {
			stdout(bytes) {
				output.push(new TextDecoder().decode(bytes));
				return bytes.length;
			},
		});
		a.equalValues(output, ['\0', 'done']);
	});

	s.test('transfers loop ownership to direct and overloaded writer stages', (a: TestApi) => {
		for (const extra of ['', " | (n: Int32): Void { n >> out }"]) {
			const result = Program().compile(`consume = (chunk: own Buffer<Uint8>): Void {
				stdout(chunk) >> Int32 { $ != 1 ? 'bad' >> out } | Error { 'failed' >> out }
			}${extra};
			main { stdin() >> Buffer<Uint8> { $ >> consume } | Error { 'failed' >> out } }`);
			a.assert(result.bytes, result.errors.map(e => e.message).join('; '));
			let reads = 0;
			const output: number[] = [];
			const run = runWasm(result.bytes, undefined, {
				stdin(bytes) {
					bytes[0] = reads++;
					return reads > 100 ? 0 : 1;
				},
				stdout(bytes) {
					output.push(...bytes);
					return bytes.length;
				},
			});
			a.equalValues(output, Array.from({ length: 100 }, (_, i) => i));
			a.equal(run.pages, 1);
		}
	});

	s.test('retained GB chunks survive subsequent reads and EOF', (a: TestApi) => {
		const result = Program().compile(`type Chunk = Buffer<Uint8>;
		main {
			chunks = Array<Chunk>(2);
			stdin() >> Buffer<Uint8> {
				set(chunks, length(chunks), $);
				length(chunks) >> out
			} | Error { 0 >> out };
			stdout(get(chunks, 0)) >> Int32 { $ } | Error { -1 } >> out;
			stdout(get(chunks, 1)) >> Int32 { $ } | Error { -1 } >> out
		}`);
		a.assert(result.bytes, result.errors.map(e => e.message).join('; '));
		const output: number[] = [];
		let calls = 0;
		runWasm(result.bytes, () => a.assert(false), {
			stdin(bytes) {
				bytes.set([++calls, 255]);
				return calls > 2 ? 0 : calls;
			},
			stdout(bytes) {
				output.push(...bytes);
				return bytes.length;
			},
		});
		a.equalValues(output, [49, 50, 1, 49, 2, 255, 50]);
	});

	s.test('reports unavailable streams and failed reads once, then recovers', (a: TestApi) => {
		const read = `stdin() >> Buffer<Uint8> { Int32(get($, 0)) } | Unsupported { -1 } | InvalidRange { -2 } | IoError { -3 } >> out`;
		const result = Program().compile(`main {
			${read}; ${read}; ${read};
			stderr(Buffer<Uint8>(1)) >> Int32 { $ } | Unsupported { -1 } | InvalidRange { -2 } | IoError { -3 } >> out;
			'ok' >> out
		}`);
		a.assert(result.bytes, result.errors.map(e => e.message).join('; '));
		const text: string[] = [];
		runWasm(result.bytes, chunk => text.push(chunk));
		a.equalValues(text, ['-1', '-1', '-1', '-1', 'ok']);
		text.length = 0;
		let calls = 0;
		runWasm(result.bytes, chunk => text.push(chunk), {
			stdin(bytes) {
				calls++;
				if (calls === 1) throw new Error('read failed');
				if (calls === 2) return bytes.length + 1;
				bytes[0] = 254;
				return calls === 3 ? 1 : 0;
			},
		});
		a.equal(calls, 4);
		a.equalValues(text, ['-3', '-3', '254', '-1', 'ok']);
	});

	s.test('rejects invalid byte ranges and provider counts before a successful retry', (a: TestApi) => {
		const source = `export send = (bytes: Buffer<Uint8>): Int32 {
			stdout(bytes) >> Int32 { $ } | Unsupported { -1 } | InvalidRange { -2 } | IoError { -3 }
		};`;
		const result = Program({ sys: {
			readFile: () => source, readBytes: () => new Uint8Array(),
		} }).compileFile('streams.gb');
		a.assert(result.bytes, result.errors.map(e => e.message).join('; '));
		let calls = 0;
		const instance = instantiateWasm(result.bytes, undefined, {
			stdout(bytes) {
				calls++;
				bytes.fill(0);
				if (calls === 1) throw new Error('write failed');
				return [0, 0, 0, -1, 2, 0.5][calls] ?? bytes.length;
			},
		});
		const { memory, send } = instance.exports;
		a.assert(typeof send === 'function');
		const end = memory.buffer.byteLength;
		const header = new DataView(memory.buffer, end - 12);
		for (const pointer of [-1, end - 3, end, 2147483647]) a.equal(send(pointer), -2);
		header.setUint32(0, 5, true);
		header.setUint32(4, 5, true);
		a.equal(send(end - 12), -2);
		header.setUint32(4, 1, true);
		a.equal(send(end - 12), -2);
		header.setUint32(0, 0, true);
		a.equal(send(end - 12), 0);
		a.equal(calls, 0);
		header.setUint32(0, 1, true);
		header.setUint8(8, 255);
		for (let i = 0; i < 5; i++) a.equal(send(end - 12), -3);
		a.equal(send(end - 12), 1);
		a.equal(header.getUint8(8), 255);
	});

	s.test('recursive pipe forwarding preserves ordinary host Buffer exports', (a: TestApi) => {
		const source = 'pixels = Buffer<Uint8>(4); recur = (b:Buffer<Uint8>,n:Int32):Buffer<Uint8> { n == 0 ? b : (b -> recur(n-1)) }; export frame = (): Buffer<Uint8> { recur(pixels,1) };';
		const result = Program({ sys: { readFile: () => source, readBytes: () => new Uint8Array() } }).compileFile('frame.gb');
		a.assert(result.bytes);
		const instance = instantiateWasm(result.bytes);
		const frame = instance.exports.frame;
		a.assert(typeof frame === 'function');
		a.equal(bufferView(instance, Number(frame()), Uint8Array).length, 4);
	});

	s.test('host exports return ordinary Buffer elements read through windows', (a: TestApi) => {
		for (const source of [
			'rows = Buffer<Buffer<Uint8> >(1); export init = () { set(rows,0,Buffer<Uint8>(4)) }; export frame = ():Buffer<Uint8> { get(window(rows,0,1),0) };',
			'rows = Buffer<Buffer<Uint8> >(1); export init = () { set(rows,0,Buffer<Uint8>(4)) }; first = (b:Buffer<Buffer<Uint8> >):Buffer<Uint8> { get(b,0) }; export frame = ():Buffer<Uint8> { first(window(rows,0,1)) };',
			'rows = Buffer<Buffer<Uint8> >(1); export init = () { set(rows,0,Buffer<Uint8>(4)) }; first = (b:Buffer<Buffer<Uint8> >, x:Buffer<Uint8> = get(b,0)):Buffer<Uint8> { x }; export frame = ():Buffer<Uint8> { first(window(rows,0,1)) };',
		]) {
			const result = Program({ sys: { readFile: () => source, readBytes: () => new Uint8Array() } }).compileFile('frame.gb');
			a.assert(result.bytes);
			const instance = instantiateWasm(result.bytes);
			const { frame, init } = instance.exports;
			a.assert(typeof frame === 'function' && typeof init === 'function');
			init();
			a.equal(bufferView(instance, Number(frame()), Uint8Array).length, 4);
		}
	});

	s.test('complementary conditional writes fill a resource window', (a: TestApi) => {
		const source = 'export valid = (i:Int32,h:own NativeHandle):Int32 { b=Buffer<NativeHandle>(3); set(b,i,h); next length(window(b,i,i+1)) }; export size = (flag:Bool,h:own NativeHandle,k:own NativeHandle):Int32 { b=Buffer<NativeHandle>(2); flag ? set(b,0,h) : set(b,1,h); flag ? set(b,1,k) : set(b,0,k); next length(window(b,0,2)) }';
		const result = Program({ sys: { readFile: () => source, readBytes: () => new Uint8Array() } }).compileFile('slots.gb');
		a.assert(result.bytes, result.errors.map(e => e.message).join('; '));
	});

	s.test('host exports cannot return internal Buffer window descriptors', (a: TestApi) => {
		for (const target of ['wasm', 'llvm'] as const)
			for (const value of ['window(pixels,1,3)', 'tail(pixels)', 'pixels -> window(1,3)']) {
				const source = `pixels = Buffer<Uint8>(4);
${value === 'tail(pixels)' ? 'tail = (b:Buffer<Uint8>):Buffer<Uint8> { window(b,1,3) };' : ''}
export frame = ():Buffer<Uint8> { ${value} };`;
				const result = Program({ sys: { readFile: () => source, readBytes: () => new Uint8Array() } }).compileFile('frame.gb', { target, requireMain: false });
				a.assert(result.errors.some(e => e.message.includes('borrowed Buffer window through the host ABI')));
			}
	});

	s.test(
		'should expose a borrowed Uint8 buffer to the host',
		(a: TestApi) => {
			const source = `pixels = Buffer<Uint8>(4);
export init = () {
	set(pixels, 3, Uint8(4))
};
export frame = (): Buffer<Uint8> { pixels };`;
			const compiled = Program({
				sys: {
					readFile: () => source,
					readBytes: () => new Uint8Array(),
				},
			}).compileFile('life.gb');
			a.equal(
				compiled.errors.length,
				0,
				compiled.errors.map(error => error.message).join('; '),
			);
			a.assert(compiled.bytes);

			const instance = instantiateWasm(compiled.bytes);
			const init = instance.exports.init;
			const frame = instance.exports.frame;
			a.assert(typeof init === 'function');
			a.assert(typeof frame === 'function');
			init();

			a.equalValues(
				bufferView(instance, Number(frame()), Uint8Array),
				Uint8Array.of(0, 0, 0, 4),
			);
		},
	);

	s.test(
		'stores explicit float conversions at their declared width',
		(a: TestApi) => {
			const source = `records = Buffer<Float32>(25);
wide = Buffer<Float64>(2);
integers = Buffer<Int64>(2);
write = (index: Int32) {
	set(records, index, Float32(index + 1))
};
dropSmall = (): Int32 { b = Buffer<Uint8>(5); next length(b) };
export writeFloat32 = (index: Int32, value: Float32) {
	set(records, index, value)
};
export init = () {
	loop >> (index: Int32) {
		index >= 25 ? break : write(index)
	};
	set(wide, 0, Float64(7));
	set(wide, 1, Float64(9));
	set(integers, 0, Int64(11));
	set(integers, 1, Int64(13))
};
export growMemory = (): own Buffer<Uint8> { Buffer<Uint8>(65536) };
export recycled = (): own Buffer<Float64> {
	b = Buffer<Float64>(dropSmall() - 4);
	set(b, 0, Float64(3.5));
	next b
};
export floats = (): Buffer<Float32> { records };
export doubles = (): Buffer<Float64> { wide };
export int64s = (): Buffer<Int64> { integers };`;
			const compiled = Program({
				sys: {
					readFile: () => source,
					readBytes: () => new Uint8Array(),
				},
			}).compileFile('float-buffer.gb');
			a.equal(
				compiled.errors.length,
				0,
				compiled.errors.map(error => error.message).join('; '),
			);
			a.assert(compiled.bytes);

			const instance = instantiateWasm(compiled.bytes);
			const init = instance.exports.init;
			const writeFloat32 = instance.exports.writeFloat32;
			const growMemory = instance.exports.growMemory;
			const recycled = instance.exports.recycled;
			const floats = instance.exports.floats;
			const doubles = instance.exports.doubles;
			const int64s = instance.exports.int64s;
			a.assert(typeof init === 'function');
			a.assert(typeof writeFloat32 === 'function');
			a.assert(typeof growMemory === 'function');
			a.assert(typeof recycled === 'function');
			a.assert(typeof floats === 'function');
			a.assert(typeof doubles === 'function');
			a.assert(typeof int64s === 'function');
			init();
			writeFloat32(1, 6.25);

			const floatPointer = Number(floats());
			const floatsBeforeGrowth = bufferView(
				instance,
				floatPointer,
				Float32Array,
			);
			a.equalValues(Array.from(floatsBeforeGrowth), [
				1,
				6.25,
				...Array.from({ length: 23 }, (_, index) => index + 3),
			]);
			growMemory();
			const floatsAfterGrowth = bufferView(
				instance,
				floatPointer,
				Float32Array,
			);
			a.assert(floatsAfterGrowth.buffer !== floatsBeforeGrowth.buffer);
			a.equalValues(Array.from(floatsAfterGrowth), [
				1,
				6.25,
				...Array.from({ length: 23 }, (_, index) => index + 3),
			]);

			const doublePointer = Number(doubles());
			a.equalValues(
				Array.from(bufferView(instance, doublePointer, Float64Array)),
				[7, 9],
			);
			a.equalValues(
				Array.from(
					bufferView(instance, Number(int64s()), BigInt64Array),
				),
				[11n, 13n],
			);
			a.equalValues(
				Array.from(
					bufferView(instance, Number(recycled()), Float64Array),
				),
				[3.5],
			);
			a.throws(() => bufferView(instance, -1, Float32Array), {
				message: 'Invalid GB buffer pointer',
			});
			a.throws(
				() => bufferView(instance, floatPointer + 2, Float32Array),
				{
					message: 'Invalid GB buffer alignment',
				},
			);
			new DataView(instance.exports.memory.buffer).setUint32(
				floatPointer,
				0xffffffff,
				true,
			);
			a.throws(() => bufferView(instance, floatPointer, Float32Array), {
				message: 'Invalid GB buffer length',
			});
		},
	);

	s.test('direct, bound and threaded conversions preserve origins through overflow and allocation failures', (a: TestApi) => {
		for (const from of ['Float32', 'Float64']) for (const sign of ['Int', 'Uint'])
		for (const bits of [8, 16, 32, 64])
		for (const mode of ['bound', 'direct', 'thread']) {
			const target = sign + bits;
			const limit = 2 ** (bits - (sign === 'Int' ? 1 : 0));
			const source = `convert = (value: ${from}): own ${target} | NumericOverflow | OutOfMemory {
	${mode === 'thread' ? `value -> ${target}()` : `${target}(value)`}
};
export probe = (value: ${from}) {
	${mode !== 'bound' ? 'convert(value)' : 'result = convert(value); result'} >> ${target} { ($ == ${target}(1) ? 'one' : 'invalid') >> out }
		| NumericOverflow {
			(origin($).file == 'conversion.gb' && origin($).fn == 'convert' && origin($).line == 2 ? $.operation : 'bad origin') >> out
		}
		| OutOfMemory {
			(origin($).file == 'conversion.gb' && origin($).fn == 'convert' && origin($).line == 2 && frames($) == 1 ? 'oom' : 'bad origin') >> out
		};
	'marker' >> out
};`;
			for (const debug of [false, true]) {
				const { bytes, errors } = Program({
					debug,
					sys: { readFile: () => source, readBytes: () => new Uint8Array() },
				}).compileFile('/conversion.gb');
				a.equalValues(errors, []);
				a.assert(bytes);
				const output: string[] = [];
				const { exports: { memory, probe, __alloc } } = instantiateWasm(
					withAllocationProbe(bytes), value => output.push(value),
				);
				a.assert(typeof probe === 'function' && typeof __alloc === 'function');
				const counters = new Uint32Array(memory.buffer, probeOffset, 4);
				const live = Number(__alloc(16));
				a.assert(live > 0 && live + 16 < probeOffset);
				counters[3] = live;
				const words = new Uint32Array(memory.buffer);
				words[live / 4] = 123456;
				const low = words.slice(0, 8);
				const call = (value: number, fault: number, expected: string) => {
					counters.set([fault, 0, 0]);
					probe(value);
					a.equalValues(output.splice(0), [expected, 'marker']);
					a.equalValues(words.slice(0, 8), low);
					a.equal(words[live / 4], 123456);
					const attempts = fault || (value === 1 ? 0 : debug ? 2 : 1);
					a.equal(counters[1], attempts);
					a.equal(counters[2], attempts - (fault ? 1 : 0));
				};
				const normal = () => {
					call(1, 0, 'one');
					call(limit, 0, target + ' conversion');
				};
				normal();
				for (let i = 0; i < 4; i++) {
					call(limit, 1, 'oom');
					if (debug) call(limit, 2, 'oom');
				}
				normal();
			}
		}
	});

	s.test('recursive record pipes transfer matching literals once', (a: TestApi) => {
		const record = '[i=[x=42,y=7],z=p.z+1]';
		for (const step of [`show(${record})`, `${record} >> show`]) {
			const { bytes, errors } = Program().compile(`
type Inner=[x:Int32,y:Int32];
type Outer=[i:Inner,z:Int32];
show=(p:own Outer):Int32 { p.z < 100000 ? (${step}) : p.z };
main { show([i=[x=1,y=2],z=0]) >> out }`);
			a.equalValues(errors, []);
			a.assert(bytes);
			for (const wasm of [withAllocationProbe(bytes, false, true), bytes]) {
				let output = '';
				runWasm(wasm, chunk => { output += chunk; });
				a.equal(output, '100000');
			}
		}
	});

	s.test('sparse slots and dense buffers evaluate shared guard aliases once per assumption', (a: TestApi) => {
		const chain = Array.from({ length: 30 }, (_, i) =>
			`x${i+1}=x${i} && x${i}; x${i+1} >> out;`).join(' ');
		for (const type of ['Slots', 'Buffer']) {
			const result = Program().compile(`run=(flag:Bool) {
				b=${type}<Int32>(1); x0=flag; x0 >> out; ${chain}
				x30 ? set(b,0,1) : set(b,0,2); get(b,0) >> out
			}; main { run(true) }`);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
		}
	});

	s.test('sparse slots transfer nested owners and release only live elements', (a: TestApi) => {
		const { bytes, errors } = Program().compile(slotOwners);
		a.equalValues(errors, []);
		a.assert(bytes);
		let output = '';
		const { exports: { memory, main, __alloc } } = instantiateWasm(withAllocationProbe(bytes, false, true), chunk => { output += chunk; });
		a.assert(typeof main === 'function' && typeof __alloc === 'function');
		const counters = new Uint32Array(memory.buffer, probeOffset, 4);
		counters[3] = Number(__alloc(16));
		counters[1] = 0;
		main();
		a.equal(output, 'key3falsekey3key4');
		a.equal(counters[2], counters[1]);
	});

	s.test('record pipe stages move array owners once and drop the remaining fields', (a: TestApi) => {
		for (const { source, expected } of recordPipeCases(true)) {
			const body = source.replace('main {', 'exercise = ():Void {') + '; main { exercise() }';
			const { bytes, errors } = Program().compile(body);
			a.equalValues(errors, []);
			a.assert(bytes);
			let output = '';
			const { exports: { memory, main, __alloc } } = instantiateWasm(withAllocationProbe(bytes, false, true), chunk => { output += chunk; });
			a.assert(typeof main === 'function' && typeof __alloc === 'function');
			const counters = new Uint32Array(memory.buffer, probeOffset, 4);
			counters[3] = Number(__alloc(16));
			counters[1] = 0;
			main();
			a.equal(output, expected);
			a.equal(counters[2], counters[1]);
		}
		const chain = recordPipeCases(true).find(({ source }) =>
			source.includes('growPair = <T>') && source.includes('a >> growPair >> growPair'));
		a.assert(chain);
		const invalid = chain.source.replace('get(get(b.x,0),0)', 'get(get(b.x,0),0) + 1');
		a.ok(Program().compile(invalid).errors.some(error => error.message.includes('cannot be applied to types "String" and "Int32"')));
		const single = recordPipeCases(true)[0];
		a.assert(single);
		const inspect = single.source.replace('main {', 'inspect = (p:Pair<String>):Void { get(get(p.x,0),0) >> out }; main {')
			.replace(/b=expand\(a\);[^]*$/, 'inspect(length(a.x)==1 ? a : expand(a)) }');
		a.equalValues(Program().compile(inspect).errors, []);
		const conditional = recordPipeCases(true).find(test => test.source.includes('>> choose'));
		a.assert(conditional);
		for (const name of ['a', 'b']) {
			const reuse = conditional.source.replace('>> choose', `>> choose; get(${name}.y,0) >> out`);
			a.ok(Program().compile(reuse).errors.some(error => error.message.includes('used after move')));
		}
		for (const { source } of recordPipeCases(true).filter(test => test.source.includes('?? a) >> mixed') || test.source.includes('show()) >> mixed'))) {
			const reuse = source.replace('>> mixed', '>> mixed; get(a.y,0) >> out');
			a.ok(Program().compile(reuse).errors.some(error => error.message.includes('used after move')));
		}
		const mixed = recordPipeCases(true).at(-1);
		a.assert(mixed);
		const defaulted = mixed.source.replace('y:Array<Int32>):Void', 'y:Array<Int32>,z:own Array<Int32> =Array<Int32>(1)):Void');
		a.equalValues(Program().compile(defaulted).errors, []);
		const { errors } = Program().compile(mixed.source.replace('a >> mixed', 'a >> mixed; get(a.y,0) >> out'));
		a.ok(errors.some(error => error.message.includes('used after move')));
		const nested = mixed.source.replace('):Void {\n\tz=', '):Int32 {\n\tz=')
			.replace('get(get(z,0),0) >> out', 'get(get(z,0),0) >> out; next get(y,0)')
			.replace('main {', 'both = (a:Int32,b:Int32):Int32 { a+b }; main {');
		const members = nested.replace('a >> mixed', 'r=[p=a,n=(a >> mixed)]; both(get(r.p.y,0),r.n) >> out');
		a.ok(Program().compile(members).errors.some(error => error.message.includes('used after move')));
		const twice = nested.replace('a >> mixed', 'both(a >> mixed,a >> mixed) >> out');
		a.ok(Program().compile(twice).errors.some(error => error.message.includes('used after move')));
		const ordinaryFirst = twice.replace('main {', 'consume = (p:own Pair<String>):Int32 { get(p.y,0) }; main {')
			.replace('both(a >> mixed', 'both(consume(a)');
		a.ok(Program().compile(ordinaryFirst).errors.some(error => error.message.includes('used after move')));
		const outer = twice.replace('a:Int32,b:Int32', 'a:own Pair<String>,b:Int32')
			.replace('a+b', 'get(a.y,0)+b').replace('both(a >> mixed', 'both(a');
		a.ok(Program().compile(outer).errors.some(error => error.message.includes('used after move')));
		const wrapped = outer.replace('a:own Pair<String>', 'a:own [p:Pair<String>]')
			.replace('get(a.y,0)+b', 'get(a.p.y,0)+b').replace('both(a,a >> mixed)', 'both([p=a],a >> mixed)');
		const carried = wrapped.replace('both([p=a],a >> mixed)', '[p=a] -> both(a >> mixed)');
		for (const source of [wrapped, carried])
			a.ok(Program().compile(source).errors.some(error => error.message.includes('used after move')));
		const projected = outer.replace('a:own Pair<String>', 'a:Array<Array<String> >')
			.replace('get(a.y,0)+b', 'length(a)+b').replace('both(a,a >> mixed)', 'both(a.x,a >> mixed)');
		a.ok(Program().compile(projected).errors.some(error => error.message.includes('used after move')));
		const fallback = projected.replace('main {', 'emit = (n:Int32):Void { n >> out }; main {')
			.replace('both(a.x,', 'both(emit(7) ?? a.x,');
		a.ok(Program().compile(fallback).errors.some(error => error.message.includes('used after move')));
		const threaded = projected.replace('both(a.x,a >> mixed)', 'a.x -> both(a >> mixed)');
		a.ok(Program().compile(threaded).errors.some(error => error.message.includes('used after move')));
		const constructed = recordPipeCases(true).find(test => test.source.includes('Pair<String>([x=xs'));
		a.assert(constructed);
		const embedded = constructed.source.replace('>> mixed', '>> mixed; get(get(xs,0),0) >> out');
		a.ok(Program().compile(embedded).errors.some(error => error.message.includes('used after move')));
		const either = nested.replace('a >> mixed', 'both(1,get(a.y,0)==7 ? (a >> mixed) : (a >> mixed)) >> out');
		a.equalValues(Program().compile(either).errors, []);
		const borrowed = mixed.source.replace('a >> mixed', 'borrow(a)')
			.replace('main {', 'borrow = (a:Pair<String>):Void { a >> mixed }; main {');
		a.ok(Program().compile(borrowed).errors.some(error => error.message.includes('cannot move shared borrow')));
	});

	s.test('direct Wasm checked conversion dispatch restores the live heap at each marker', (a: TestApi) => {
		for (const debug of [false, true]) for (const imported of [true, false]) {
			const { expected, sys } = conversionCases(debug, imported);
			const { bytes, errors } = Program({ debug, sys }).compileFile('/main.gb');
			a.equalValues(errors, []);
			a.assert(bytes);
			let output = '';
			const { exports: { memory, main, __alloc } } = instantiateWasm(withAllocationProbe(bytes), chunk => {
				if (/^[ABC]$/.test(chunk)) counters.set(['ABC'.indexOf(chunk), 0, 0]);
				else if (chunk === '!') {
					const attempts = counters[1] ?? 0;
					a.equal(counters[2], attempts - (counters[0] ? 1 : 0));
					a.equalValues(words.slice(0, 8), low);
					a.equal(words[live / 4], 123456);
					output += '!' + attempts;
				} else output += chunk;
			});
			a.assert(typeof main === 'function' && typeof __alloc === 'function');
			const counters = new Uint32Array(memory.buffer, probeOffset, 4);
			const words = new Uint32Array(memory.buffer);
			const live = Number(__alloc(16));
			counters[3] = live;
			words[live / 4] = 123456;
			const low = words.slice(0, 8);
			main();
			a.equal(output, expected);
		}
	});

	s.test('inlined dispatch distinguishes a local alias from a fresh String with the same tag', (a: TestApi) => {
		const source = `make = (n: String): own String { 'item\${n}' };
choose = (n: Int32): own String | Int32 {
	text = make('1'); next n > 0 ? n : (n < 0 ? text : make('2'))
};
export consume = (n: Int32) { choose(n) >> String { $ } | Int32 { 'scalar' } >> out };`;
		const { bytes, errors } = Program({ sys: { readFile: () => source, readBytes: () => new Uint8Array() } }).compileFile('/alias.gb');
		a.equalValues(errors, []);
		a.assert(bytes);
		const output: string[] = [];
		const { exports: { memory, consume, __alloc } } = instantiateWasm(withAllocationProbe(bytes), chunk => output.push(chunk));
		a.assert(typeof consume === 'function' && typeof __alloc === 'function');
		const counters = new Uint32Array(memory.buffer, probeOffset, 4);
		counters[3] = Number(__alloc(16));
		for (const [n, expected, count] of [[-1, 'item1', 1], [0, 'item2', 2], [1, 'scalar', 1]] as const) {
			counters.set([0, 0, 0]);
			consume(n);
			a.equalValues(output.splice(0), [expected]);
			a.equal(counters[1], count);
			a.equal(counters[2], count);
		}
	});

	s.test('direct dispatch releases only consumed conversion errors, once', (a: TestApi) => {
		const producers = ['implicit', 'local', 'forwardLocal', 'intermediate', 'conditional', 'mixed'];
		const source = `convert = (value: Float64): own Int8 | NumericOverflow | OutOfMemory { Int8(value) };
wrapped = (v: Float64): own Int8 | NumericOverflow | OutOfMemory { r = convert(v); next r };
export consume = (v: Float64) {
	wrapped(v) >> Int8 { 'ok' >> out } | NumericOverflow { $.operation >> out } | OutOfMemory { 'oom' >> out }
};
export repeat = (v: Float64) {
	loop >> (i: Int32) {
		i >= 3 ? break;
		convert(v) >> Int8 { 'ok' >> out } | NumericOverflow { $.operation >> out } | OutOfMemory { 'oom' >> out }
	}
};
implicit = (v: Float64): Int8 | NumericOverflow | OutOfMemory { Int8(v) };
local = (v: Float64): Int8 | NumericOverflow | OutOfMemory { r = Int8(v); next r };
mixed = (v: Float64): Int8 | NumericOverflow | OutOfMemory { v > 0.0 ? Int8(v) : Int8(0) };
conditional = (v: Float64): Int8 | NumericOverflow | OutOfMemory {
	v > 1.0 ? Int8(v) : Int8(v + 0.0)
};
export selectLocal = (flag: Bool, a: Float64, b: Float64): Int8 | NumericOverflow | OutOfMemory {
	r = implicit(a); s = implicit(b); next flag ? r : s
};
export forwardLocal = (v: Float64): Int8 | NumericOverflow | OutOfMemory {
	r = implicit(v); next r >> Int8 { $ } | NumericOverflow { $ } | OutOfMemory { $ }
};
export intermediate = (v: Float64): Int8 | NumericOverflow | OutOfMemory {
	r = implicit(v);
	p = r >> Int8 { $ } | NumericOverflow { $ } | OutOfMemory { $ };
	next p
};
export consumeIntermediate = (v: Float64) {
	intermediate(v) >> Int8 { 'ok' } | NumericOverflow { $.operation } | OutOfMemory { 'oom' } >> out
};
${producers.map(name => `export bound_${name} = (v: Float64): Int32 {
	result = ${name}(v) >> Int8 { 1 } | NumericOverflow { 0 } | OutOfMemory { 2 };
	(result == 1 ? '1' : '0') >> out; next result
};`).join('\n')}
export replace = (v: Float64): Int8 | NumericOverflow | OutOfMemory {
	r = implicit(v); next r >> Int8 { $ } | NumericOverflow { Int8(0) } | OutOfMemory { $ }
};
export inspect = (r: NumericOverflow) { r.operation >> out };
export forward = (value: Float64): Int8 | NumericOverflow | OutOfMemory {
	convert(value) >> Int8 { $ } | NumericOverflow { $ } | OutOfMemory { $ }
};`;
		for (const debug of [false, true]) {
			const compiled = Program({
				debug,
				sys: { readFile: () => source, readBytes: () => new Uint8Array() },
			}).compileFile('/forward.gb');
			a.assert(!compiled.errors.length, compiled.errors.map(e => e.message).join('; '));
			a.assert(compiled.bytes);
			const output: string[] = [];
			const { exports } = instantiateWasm(withAllocationProbe(compiled.bytes), value => output.push(value));
			const { memory, forward, inspect, consume, repeat, forwardLocal, intermediate, consumeIntermediate, replace, __alloc } = exports;
			a.assert(typeof inspect === 'function' && typeof __alloc === 'function');
			const counters = new Uint32Array(memory.buffer, probeOffset, 4);
			counters[3] = Number(__alloc(16));
			const allocations = debug ? 2 : 1;
			const live = [forward, forwardLocal, intermediate].map(run => {
				a.assert(typeof run === 'function');
				counters.set([0, 0, 0]);
				const result = run(128);
				a.equal(counters[1], allocations);
				a.equal(counters[2], 0);
				a.assert(Array.isArray(result) && typeof result[0] === 'number');
				return result[0];
			});
			for (const [run, count] of [[repeat, 3], [consume, 1], [consumeIntermediate, 1]] as const) {
				a.assert(typeof run === 'function');
				counters.set([0, 0, 0]);
				run(128);
				a.equalValues(output.splice(0), Array(count).fill('Int8 conversion'));
				a.equal(counters[1], count * allocations);
				a.equal(counters[2], count * allocations);
			}
			for (const name of producers) {
				const run = exports['bound_' + name];
				a.assert(typeof run === 'function');
				for (const value of [128, 128, 1, 0]) {
					counters.set([0, 0, 0]);
					a.equal(run(value), value <= 1 ? 1 : 0);
					a.equal(output.shift(), value <= 1 ? '1' : '0');
					a.equal(counters[1], value <= 1 ? 0 : allocations);
					a.equal(counters[2], counters[1]);
				}
			}
			const { selectLocal } = exports;
			a.assert(typeof selectLocal === 'function');
			for (const flag of [0, 1]) {
				counters.set([0, 0, 0]);
				const result = selectLocal(flag, 128, 129);
				a.equal(counters[1], 2 * allocations);
				a.equal(counters[2], allocations);
				a.assert(Array.isArray(result) && typeof result[0] === 'number');
				live.push(result[0]);
			}
			a.assert(typeof replace === 'function');
			counters.set([0, 0, 0]);
			replace(128);
			a.equal(counters[1], allocations);
			a.equal(counters[2], allocations);
			counters.set([0, 0, 0]);
			for (const pointer of live) inspect(pointer);
			a.equalValues(output, Array(live.length).fill('Int8 conversion'));
			a.equal(counters[1], 0);
			a.equal(counters[2], 0);
		}
	});

	s.test('emits stack-valid numeric conversions and stores', (a: TestApi) => {
		const numericTypes = [
			'Int8',
			'Int16',
			'Int32',
			'Int64',
			'Uint8',
			'Uint16',
			'Uint32',
			'Uint64',
			'Float32',
			'Float64',
		] as const;

		for (const sourceType of numericTypes) {
			for (const targetType of numericTypes) {
				const pair = `${sourceType} -> ${targetType}`;
				const checkedConversion =
					(sourceType === 'Float32' || sourceType === 'Float64') &&
					!targetType.startsWith('Float');
				const source = `buffer = Buffer<${targetType}>(1);
export write = (value: ${sourceType})${checkedConversion ? ': Void | NumericOverflow | OutOfMemory' : ''} {
	${
		checkedConversion
			? `${targetType}(value) >> ${targetType} { set(buffer, 0, $) } | NumericOverflow { $ } | OutOfMemory { $ }`
			: `set(buffer, 0, ${targetType}(value))`
	}
};`;
				const compiled = Program({
					sys: {
						readFile: () => source,
						readBytes: () => new Uint8Array(),
					},
				}).compileFile('numeric-stack.gb');
				a.assert(
					compiled.errors.length === 0,
					`${pair}: ${compiled.errors.map(error => error.message).join('; ')}`,
				);
				a.assert(compiled.bytes, `${pair}: no WebAssembly output`);
				try {
					new WebAssembly.Module(compiled.bytes);
				} catch (error) {
					a.assert(false, `${pair}: ${String(error)}`);
				}
			}
		}
	});

	s.test(
		'should infer arithmetic through a top-level scalar binding',
		(a: TestApi) => {
			const source = `cols = 320;

export seed = (index: Int32): Uint8 {
	((index % cols) * 17 + (index / cols) * 31) % 23 < 5
		? Uint8(1)
		: Uint8(0)
};`;
			const compiled = Program({
				sys: {
					readFile: () => source,
					readBytes: () => new Uint8Array(),
				},
			}).compileFile('case.gb');
			a.equal(
				compiled.errors.length,
				0,
				compiled.errors.map(error => error.message).join('; '),
			);
			a.assert(compiled.bytes);

			const instance = instantiateWasm(compiled.bytes);
			const seed = instance.exports.seed;
			a.assert(typeof seed === 'function');
			a.equalValues(
				[0, 4, 320, 321].map(index => Number(seed(index))),
				[1, 0, 0, 1],
			);
		},
	);

	s.test('should reject an uncalled function in a conditional branch', a => {
		const source = `export init = () {
	loop >> (index: Int32) {
		index >= 1 ? break : { value = 1; value }
	}
};`;
		const compiled = Program({
			sys: {
				readFile: () => source,
				readBytes: () => new Uint8Array(),
			},
		}).compileFile('case.gb');
		a.equalValues(
			compiled.errors.map(error => error.message),
			[
				'Anonymous function value is not consumed. `{ ... }` creates a function but does not call it; move these statements into a function and call it here.',
			],
		);
	});

	s.test(
		'should instantiate a loop with a Void helper branch',
		(a: TestApi) => {
			const source = `pixels = Buffer<Uint8>(4);
initializeCell = (index: Int32) {
	set(pixels, index, Uint8(index + 1))
};
export init = () {
	loop >> (index: Int32) {
		index >= 4 ? break : initializeCell(index)
	}
};`;
			const compiled = Program({
				sys: {
					readFile: () => source,
					readBytes: () => new Uint8Array(),
				},
			}).compileFile('life.gb');
			a.equal(compiled.errors.length, 0);
			a.assert(compiled.bytes);

			const init = instantiateWasm(compiled.bytes).exports.init;
			a.assert(typeof init === 'function');
			init();
		},
	);

	s.test('should report invalid arithmetic without Unknown cascades', a => {
		const source = `export seed = (index: Int32, cols: Int32): Bool {
	x = index % cols;
	next x * 17 < 5
};`;
		const compiled = Program({
			sys: {
				readFile: () => source,
				readBytes: () => new Uint8Array(),
			},
		}).compileFile('case.gb');
		a.equalValues(
			compiled.errors.map(error => error.message),
			[
				'Operator "*" cannot be applied to types "Int32 | DivByZero" and "Int32".',
			],
		);
	});

	s.test('should defer unresolved local binding inference', (a: TestApi) => {
		const compiled = Program().compile(`type Buffers = [ source: Buffer<Float32>, target: Buffer<Float32> ];
captured = (buffers: var Buffers, index: Int32): Void {
	offset = index * 2;
	value = get(buffers.source, offset);
	loop >> { $ >= 1 ? break : set(buffers.target, $, value) }
};
direct = (buffers: var Buffers, index: Int32): Void {
	offset = index * 2;
	loop >> { $ >= 1 ? break : set(buffers.target, $, get(buffers.source, offset)) }
};
standalone = (source: Buffer<Float32>, target: var Buffer<Float32>): Void {
	value = get(source, 0);
	loop >> { $ >= 1 ? break : set(target, $, value) }
};
main {
	buffers = [ source = Buffer<Float32>(2), target = Buffer<Float32>(1) ];
	captured(buffers, 0);
	direct(buffers, 0);
	standaloneSource = Buffer<Float32>(1);
	standaloneTarget = Buffer<Float32>(1);
	standalone(standaloneSource, standaloneTarget)
}`);
		a.equal(compiled.errors.length, 0);
		a.assert(compiled.bytes);
	});

	s.test(
		'should infer fixed and conditional emission sequence types',
		(a: TestApi) => {
			const compiled = Program().compile(`scalar = () { 1 };
pair = () { (1, true) };
base = () { (2, false) };
forward = () { base() };
conditional = (flag: Bool) { flag ? (1, true) : (2, false) };
choice = (flag: Bool) { flag ? 1 : true };
main { scalar() >> out; pair() >> out; forward() >> out; conditional(true) >> out; choice(true) >> out }`);
			a.equal(compiled.errors.length, 0);
			a.assert(compiled.bytes);
			const emission = (name: string) => {
				const definition = compiled.ast.children.find(
					node => node.kind === 'def' && node.symbol.name === name,
				);
				if (
					definition?.kind !== 'def' ||
					definition.value.kind !== 'fn'
				)
					throw new Error(`Missing function ${name}`);
				const type = definition.value.symbol.emissionType;
				a.equal(type?.family, 'emission');
				if (type?.family !== 'emission')
					throw new Error(`Missing emission type for ${name}`);
				return type;
			};
			a.equalValues(
				emission('scalar').elements.map(type => type.name),
				['Int32'],
			);
			for (const name of ['pair', 'forward', 'conditional'])
				a.equalValues(
					emission(name).elements.map(type => type.name),
					['Int32', 'Bool'],
				);
			const choice = emission('choice').elements[0];
			a.equal(choice?.kind, 'type');
			a.equal(choice?.name, 'Int32 | Bool');
		},
	);

	s.test(
		'should infer forwarded and dynamic rest emission types',
		(a: TestApi) => {
			const compiled = Program()
				.compile(`strings = (): { ...own String } { next 'a'; next 'b' };
forward = () { strings() };
ints = (): { ...Int32 } { next 1; next 2 };
bools = (): { ...Bool } { next true; next false };
choose = (flag: Bool) { flag ? ints() : bools() };
until = (n: Int32) { loop >> { $ >= n ? break : $ } };
mapped = (n: Int32) { until(n) >> { $ + 1 } };
main { forward() >> String { out($) }; choose(true) >> Int32 { out($) } | Bool { out($) }; mapped(2) >> Int32 { out($) } }`);
			a.equal(compiled.errors.length, 0);
			a.assert(compiled.bytes);
			const emission = (name: string) => {
				const definition = compiled.ast.children.find(
					node => node.kind === 'def' && node.symbol.name === name,
				);
				if (
					definition?.kind !== 'def' ||
					definition.value.kind !== 'fn'
				)
					throw new Error(`Missing function ${name}`);
				const type = definition.value.symbol.emissionType;
				if (type?.family !== 'emission')
					throw new Error(`Missing emission type for ${name}`);
				return type;
			};
			a.equal(emission('forward').rest?.name, 'String');
			a.equal(emission('forward').restOwnership, 'own');
			a.equal(emission('choose').rest?.name, 'Int32 | Bool');
			a.equal(emission('until').rest?.name, 'Int32');
			a.equal(emission('mapped').rest?.name, 'Int32');
		},
	);

	s.test(
		'should defer unresolved recursive and generic emission inference',
		(a: TestApi) => {
			const compiled = Program()
				.compile(`recursive = (n: Int32) { n == 0 ? 0 : recursive(n - 1) };
generic = <T>(value: T) { value };
main { recursive(2) >> out; generic(2) >> out }`);
			a.equal(compiled.errors.length, 0);
			a.assert(compiled.bytes);
			for (const name of ['recursive', 'generic']) {
				const definition = compiled.ast.children.find(
					node => node.kind === 'def' && node.symbol.name === name,
				);
				if (
					definition?.kind !== 'def' ||
					definition.value.kind !== 'fn'
				) {
					a.assert(false, `Missing function ${name}`);
				}
				a.equal(definition.value.symbol.emissionType, undefined);
				a.equal(definition.value.symbol.returnType?.kind, 'type');
			}
		},
	);

	const runEmissionProgram = (a: TestApi, source: string): string[] => {
		const compiled = Program().compile(source);
		a.equal(compiled.errors.length, 0);
		a.assert(compiled.bytes);
		const out: string[] = [];
		const instance = instantiateWasm(compiled.bytes, value =>
			out.push(value),
		);
		const main = instance.exports.main;
		a.equal(typeof main, 'function');
		if (typeof main === 'function') main();
		return out;
	};

	s.test('direct Wasm calls GB module functions as pipe stages', (a: TestApi) => {
		for (const port of ['@tcp.localPort(h)', 'h >> @tcp.localPort']) {
			const result = Program().compile(`main {
				@tcp.listen('127.0.0.1',0,1) >> (h: own Listener) {
					${port} >> Int32 { 'ok' >> out } | Error { 'error' >> out }
				} | Error { 'error' >> out }
			}`);
			a.assert(result.bytes, result.errors.map(e => e.message).join('; '));
			const imports = WebAssembly.Module.imports(new WebAssembly.Module(result.bytes));
			a.ok(!imports.some(i => i.name.includes('localPort')));
			const output: string[] = [];
			runWasm(result.bytes, value => output.push(value));
			a.equal(output.join(''), 'error');
		}
		a.equalValues(runEmissionProgram(a, 'main { 0.0 >> @math.cos >> out }'), ['1.0']);
	});

	s.test('Child and TCP roles are opaque, distinct and preserved through ownership and dispatch', (a: TestApi) => {
		const program = Program();
		const reject = (source: string, reason: string) =>
			a.ok(program.compile(source).errors.some(e => e.message.includes(reason)), source);
		for (const role of ['Listener', 'Pending', 'Child']) {
			reject(`main { close(${role}()) >> out }`, 'opaque');
			for (const op of ['writeFrom', 'readInto'])
				reject(`export use = (h: ${role}, b: var Buffer<Uint8>) { ${op}(h,b,0,1) >> out }; main {}`,
					`"${role}" is not assignable to parameter of type "NativeHandle"`);
			reject(`main { b = Buffer<${role}>(1); c = Buffer<Buffer<${role}>>(1); set(c,0,b); length(b) >> out }`, 'used after move');
		}
		reject('take = (c: own Child) { done }; export bad = (c: own Child) { take(c); take(c) }; main {}', 'used after move');
		reject('export copy = (c: Child): own Child { c }; main {}', 'borrowed');
		for (const [op, target, source] of [
			['accept', 'Listener', 'Pending'], ['accept', 'Listener', 'NativeHandle'],
			['finishConnect', 'Pending', 'Listener'], ['finishConnect', 'Pending', 'NativeHandle'],
		])
			reject(`export use = (h: ${source}) { @${op === 'accept' ? 'socket' : 'tcp'}.${op}(h) >> NativeHandle { 'bad' >> out } | Error { 'error' >> out } }; main {}`,
				`"${source}" is not assignable to parameter of type "${target}"`);
		const invalid = `forward = <T>(h: own T): own T { h };
			main {
				@tcp.connect('127.0.0.1',1) >> (h: own Pending) {
					@socket.accept(forward(h)) >> NativeHandle { 'bad' >> out } | Error { 'error' >> out }
				} | Error { 'error' >> out }
			}`;
		reject(invalid, '"Pending" is not assignable to parameter of type "Listener"');
		reject("export use = (h: Pending) { h >> @tcp.localPort >> Int32 { $ >> out } | Error { 'error' >> out } }; main {}",
			'pipe stage does not consume "Pending"');
		reject("main { 1 >> @tcp.localPortHost >> out }", 'Property "localPortHost" does not exist');
		reject("main { @unix.unixBindHost('x') >> out }", 'unixBindHost');
		reject("main { @unix.unixConnectHost('x') >> out }", 'unixConnectHost');
		for (const module of ['socket', 'tcp'])
			for (const name of ['stream', 'streamFailure'])
				reject(`main { @${module}.${name}(1) >> out }`, `Property "${name}" does not exist`);
		reject("main { @socket.acceptHost(1) >> out }", 'acceptHost');
		reject("main { @tcp.accept(1) >> out }", 'accept');
		reject(`main {
			@unix.listen('x',1) >> (l: own Listener) {
				b = Buffer<PollEntry>(1);
				set(b,0,[handle=l,events=pollRead,ready=0]);
				@socket.accept(l) >> NativeHandle { 'bad' >> out } | Error { 'error' >> out }
			} | Error { 'error' >> out }
		}`, 'used after move');
		reject("main { @tcp.connectedHost(1) >> out }", 'connectedHost');
	});

	s.test('user externals cannot impersonate resource hosts', (a: TestApi) => {
		for (const name of Object.keys(resourceResults)) {
			const source = `external ${name}: (): Int32; main { ${name}() >> out }`;
			const direct = Program().compile(source);
			a.assert(direct.bytes);
			a.ok(WebAssembly.Module.imports(new WebAssembly.Module(direct.bytes)).some(i => i.name === name), name);
			a.ok(Program().compile(source, { target: 'llvm', nativeOS: 'linux' }).errors.length > 0, name);
		}
	});

	s.test('disabled resource operations evaluate arguments once in order and return scalar -1', (a: TestApi) => {
		const names = ['checkHost', 'closeHost', 'nonblockingHost', 'readIntoHost', 'writeFromHost', 'pollHost'];
		const index = `export out = (n: Int32) { out_buffer(n == -1 ? 'U' : n == 1 ? 'A' : 'B') };` + names.map(name => `
			external ${name}: (h: Int32, n: Int32): Int32;
			export ${name}Probe = (h: Int32, n: Int32): Int32 { ${name}(h, n) };`).join('');
		const bundle = buildStdlibBundle('/index.gb', '/test.gb', {
			readFile: path => path === '/index.gb' ? index : 'export verify = (n: Int32) { n };',
			readBytes(path) { throw new Error(path); },
		});
		try {
			const program = createCompiler(bundle).Program();
			const source = `arg = (x: Int32): Int32 { x >> out; next x };
				main { ${names.map(name => name + 'Probe(arg(1), arg(2)) >> out').join('; ')} }`;
			const direct = program.compile(source);
			a.assert(direct.bytes);
			const output: string[] = [];
			runWasm(direct.bytes, text => output.push(text));
			a.equal(output.join(''), 'ABU'.repeat(names.length));
			for (const target of ['llvm', 'llvm-wasm'] as const) {
				const result = program.compile(source, { target });
				a.assert(result.ir);
				a.equal(result.ir.match(/ret i32 -1\b/g)?.length, names.length);
			}
		} finally {
			createCompiler(packagedStdlib);
		}
	});

	s.test('mutable buffer diagnostics across call and pipe forms', (a: TestApi) => {
		const failures: string[] = [];
		const shared = 'cannot mutably borrow shared binding "b"';
		for (const { name, element, args, result } of [
			{ name: 'set', element: 'Int32', args: '0,1', result: '' },
			{ name: 'unset', element: 'NativeHandle', args: '0', result: '' },
			{ name: 'poll', element: 'PollEntry', args: '0', result: ' >> out' },
		]) {
			const call = (buffer: string) => `${name}(${buffer},${args})${result}`;
			for (const mode of ['var ', '']) {
				const entry = (body: string) =>
					`export f = (b: ${mode}Buffer<${element}>) { ${body} }; main { }`;
				const thread = `b -> ${name}(${args})${result || ' -> length() >> out'}`;
				for (const [form, source, diagnostic] of [
					['direct', entry(call('b')), shared],
					['threaded', entry(thread), 'a `var` thread stage requires a mutable carrier'],
					['inline', entry(`b >> { ${call('$')}; done }`), 'a `var` parameter requires a mutable binding'],
					['specialized', `probe = <T>(b: ${mode}T) { ${call('b')} }; ${entry('probe(b)')}`, shared],
				] as const) {
					const expected = mode ? 'Wasm without diagnostics' : diagnostic;
					const label = `${name}/${form}/${mode ? 'mutable' : 'shared'}: expected ${expected}`;
					try {
						const { bytes, errors } = Program().compile(source);
						const messages = errors.map(e => e.message);
						if (mode ? bytes && !errors.length : !bytes && messages.length === 1 && messages[0] === diagnostic)
							continue;
						const output = bytes ? 'Wasm' : 'no Wasm';
						failures.push(`${label}; got ${output}: ${messages.join('; ') || 'no diagnostics'}`);
					} catch (error) {
						failures.push(`${label}; threw ${String(error)}`);
					}
				}
			}
		}
		a.ok(!failures.length, failures.join('\n'));
	});

	s.test('poll needs no disabled resource imports', (a: TestApi) => {
		const program = Program();
		const source = 'main { b = Buffer<PollEntry>(1); poll(b,0) >> out; length(b) >> out }';
		const direct = program.compile(source);
		a.assert(direct.bytes);
		a.equalValues(WebAssembly.Module.imports(new WebAssembly.Module(direct.bytes)).map(i => i.name), ['out_buffer']);
		for (const nativeOS of [undefined, 'darwin'] as const) {
			for (const target of ['llvm', 'llvm-wasm'] as const) {
				const result = program.compile(source, { target, nativeOS });
				a.equalValues(result.errors, []);
				a.assert(result.ir);
				a.ok(!result.ir.includes('@poll(') && !result.ir.includes('@gb.poll('));
			}
		}
	});

	s.test('native resources are available only through trusted stdlib calls', (a: TestApi) => {
		const program = Program();
		for (const call of ["tryLockHost('x')", 'pipe()', 'check(1)', 'pipeHost()', 'checkHost(1)', 'closeHost(1)', 'handleStatus(0)',
			'nonblockingHost(1)', 'readIntoHost(1)', 'writeFromHost(1)', 'pollHost(1)', 'transferStatus(0)'])
			a.ok(program.compile(`main { ${call} >> out }`).errors.some(e => e.message.includes('Identifier not defined')), call);
		a.ok(program.compile('main { close(NativeHandle()) >> out }').errors.some(e => e.message.includes('opaque')));
		const test = (body: string) => `#test { ${body} } export target = (): Int32 { 1 };`;
		for (const [body, message] of [
			['pipeHost() >> out', 'Identifier not defined'],
			['pipe() >> Pair { a = $.reader; h = [item = a]; done } | Error { ok(false) }', 'cannot embed borrowed'],
			['pipe() >> (p: own Pair) { h = p.reader; p >> (q: own Pair) { check(q.reader) >> out; done }; close(h) >> out; done } | Error { ok(false) }', 'used after move'],
		] as const)
			a.ok(program.compileTest(test(body)).errors.some(e => e.message.includes(message)), body);
		const immutable = program.compile(`export read = (h: NativeHandle, b: Buffer<Uint8>) {
			readInto(h, b, 0, 1) >> out
		}; main { }`);
		a.ok(immutable.errors.some(e => e.message.includes('cannot mutably borrow shared binding')));
		const source = test(`pipe() >> (p: Pair) {
				b = Buffer<Uint8>(1);
				check(p.reader) >> out;
				p.reader -> setNonblocking() >> out;
				readInto(p.reader, b, 0, 1) >> out;
				writeFrom(p.writer, b, 0, 1) >> out;
				p.writer -> close() >> out; done
			}
			| Unsupported { 'unsupported' >> out } | IoError { ok(false) } | OutOfMemory { ok(false) };
			'after' >> out`);
		for (const debug of [false, true]) {
			const result = Program({ debug }).compileTest(source);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			const imports = WebAssembly.Module.imports(new WebAssembly.Module(result.bytes));
			a.equalValues(imports.map(entry => entry.name), ['out_buffer']);
			const output: string[] = [];
			runWasm(result.bytes, text => output.push(text));
			a.equalValues(output, ['unsupported', 'after']);
		}
		for (const nativeOS of [undefined, 'darwin', 'linux'] as const) {
			const result = program.compileTest(source, { target: 'llvm', nativeOS });
			a.equalValues(result.errors, []);
			a.assert(result.ir);
			for (const name of ['pipe2', 'close', 'fcntl', 'read', 'gb.read.once', 'gb.write.once', 'pthread_sigmask', '__errno_location'])
				a.equal(result.ir.includes(`@${name}(`), nativeOS === 'linux');
		}
	});

	s.test('only native Linux links file locking', (a: TestApi) => {
		const source = `path = (): String { 'path' >> out; next 'file' };
			main {
				@fs.tryLock(path()) >> NativeHandle { close($) >> out }
					| Unsupported { 'unsupported' >> out } | Busy { 'failed' >> out } | InvalidRange { 'failed' >> out } | IoError { 'failed' >> out } | OutOfMemory { 'failed' >> out };
				'after' >> out
			}`;
		const program = Program();
		const direct = program.compile(source);
		a.equalValues(direct.errors, []);
		a.assert(direct.bytes);
		const imports = WebAssembly.Module.imports(new WebAssembly.Module(direct.bytes));
		a.equalValues(imports.map(entry => entry.name), ['out_buffer']);
		const output: string[] = [];
		runWasm(direct.bytes, text => output.push(text));
		a.equalValues(output, ['path', 'unsupported', 'after']);
		for (const nativeOS of [undefined, 'darwin', 'linux'] as const) {
			const result = program.compile(source, { target: 'llvm', nativeOS });
			a.equalValues(result.errors, []);
			a.assert(result.ir);
			for (const name of ['open', 'flock', 'close', '__errno_location'])
				a.equal(result.ir.includes(`@${name}(`), nativeOS === 'linux');
		}
	});

	s.test('buffer slots consume inline pipe indices once', (a: TestApi) => {
		const unset = (body: string) =>
			`main { b=Buffer<NativeHandle>(1); unset(b,(0 >> { ${body} })) }`;
		checkBorrowedCall(a, unset('next $'), []);
		checkBorrowedCall(a, unset('$'), []);
		checkBorrowedCall(a, unset('7 >> out; next $'), ['7']);
		checkBorrowedCall(a, 'main { b=Buffer<Int32>(2); set(b,1,42); get(b,(1 >> { $ })) >> out }', ['42']);
	});

	s.test('Buffer set consumes inline pipe indices once', (a: TestApi) => {
		const write = (body: string) =>
			`main { b = Buffer<Int32>(1); set(b, (0 >> { ${body} }), 42); get(b, 0) >> out }`;
		checkBorrowedCall(a, write('$'), ['42']);
		checkBorrowedCall(a, write('7 >> out; next $'), ['7', '42']);
	});

	s.test('Buffer set traps when the inline pipe yields the fixed length', (a: TestApi) => {
		const { bytes, errors } = Program().compile(`
			write = (i:Int32) { b = Buffer<Int32>(1); set(b, (i >> { $ }), 42) };
			main { write(1) }
		`);
		a.equalValues(errors, []);
		a.assert(bytes);
		a.ok(WebAssembly.validate(bytes));
		a.throws(() => runWasm(bytes), { message: 'unreachable' });
	});

	s.test('unset checks the parameter type through an identity pipe', (a: TestApi) => {
		const clear = (type: string, value: string) =>
			`clear = (i:${type}) { b=Buffer<NativeHandle>(1); unset(b,(i >> { next $ })) }; main { clear(${value}) }`;
		checkBorrowedCall(a, clear('Int32', '0'), []);
		const { errors } = Program().compile(clear('Bool', 'false'));
		a.equalValues(errors.map(e => e.message), [
			'Argument of type "Bool" is not assignable to parameter of type "Int32".',
		]);
	});

	s.test('unset checks the emitted index against the buffer length', (a: TestApi) => {
		const { bytes, errors } = Program().compile(`
			clear = (i:Int32) { b=Buffer<NativeHandle>(1); unset(b,(0 >> { next i })) };
			main { clear(1) }
		`);
		a.equalValues(errors, []);
		a.assert(bytes);
		a.ok(WebAssembly.validate(bytes));
		a.throws(() => runWasm(bytes), { message: 'unreachable' });
	});

	s.test('unset resource slots do not produce handles', (a: TestApi) => {
		const program = Program();
		for (const [element, read] of [
			['NativeHandle', 'close(get(b,0))'],
			['Row', 'close(get(b,0).handle)'],
			['Inner', 'length(get(b,0))'],
			['Holder', 'length(get(b,0).items)'],
		] as const) {
			const { bytes, errors } = program.compile(`type Row = [key: Int32, handle: NativeHandle];
type Inner = Buffer<NativeHandle>;
type Holder = [key: Int32, items: Inner];
main { b = Buffer<${element}>(1); ${read} >> out }`);
			a.equalValues(errors, []);
			a.assert(bytes);
			a.throws(() => runWasm(bytes), { message: 'unreachable' });
		}
	});

	s.test('tail calls preserve borrowed resource storage without blocking unchanged recursion', (a: TestApi) => {
		const result = Program().compile(`type Row = [handles:Buffer<NativeHandle>,payload:Buffer<Int32>];
		read = (x: Buffer<Int32>): Int32 {
			b = Buffer<Int32>(1); set(b,0,99); next get(x,0) + get(b,0)
		};
		loan = (x: own Row): Int32 { read(x.payload) };
		type Holder = [key:Int32,handles:Buffer<NativeHandle>];
		check = (x: Holder): Int32 {
			v = Holder([key=99,handles=Buffer<NativeHandle>(1)]);
			next x.key + length(x.handles) + v.key
		};
		forward = (x: Holder,flag: Bool): Int32 { check(flag ? x : Holder([key=2,handles=Buffer<NativeHandle>(1)])) };
		project = (a: [item: Holder,key: Int32],b: [key: Int32,item: Holder],flag: Bool): Int32 { check((flag ? a : b).item) };
		views = (flag: Bool): Int32 {
			project([item=Holder([key=1,handles=Buffer<NativeHandle>(1)]),key=3],
				[key=4,item=Holder([key=2,handles=Buffer<NativeHandle>(1)])],flag)
		};
		spin = (n: Int32,acc:Int32):Int32 {
			n == 0 ? acc : spin(n - 1,acc + forward([key=1,handles=Buffer<NativeHandle>(1)],n > 500) + views(n > 500))
		};
		select = (a: Buffer<Int32>,b: Buffer<Int32>,flag: Bool,n: Int32): Int32 {
			n == 0 ? length(a) : select(flag ? a : b,b,flag,n - 1)
		};
		scan = (rows: Buffer<Row>, n: Int32): Int32 { n == 0 ? length(rows) : scan(rows,n - 1) };
		main {
			b = Buffer<Int32>(1);
			set(b,0,1);
			loan([handles=Buffer<NativeHandle>(1),payload=b]) >> out;
			scan(Buffer<Row>(2),200000) >> out; spin(1000,0) >> out;
			select(Buffer<Int32>(1),Buffer<Int32>(2),false,200000) >> out
		}`);
		a.equalValues(result.errors, []);
		a.ok(result.bytes);
		if (result.bytes) {
			const output: string[] = [];
			runWasm(result.bytes, text => output.push(text));
			a.equalValues(output, ['100', '2', '203000', '2']);
		}
	});

	s.test('direct inline scalar records use their named destination layout', (a: TestApi) => {
		const result = Program().compile(`type Payload = [key:Int32,mask:Int32];
		type Holder = [handles:Buffer<NativeHandle>,payload:Payload];
		main {
			b = [mask=8,key=4];
			r = Holder([handles=Buffer<NativeHandle>(1),payload=b]);
			s = Holder([handles=Buffer<NativeHandle>(1),payload=[mask=9,key=5]]);
			r.payload.key >> out; s.payload.key >> out
		}`);
		a.equalValues(result.errors, []);
		a.ok(result.bytes);
		if (result.bytes) {
			const output: string[] = [];
			runWasm(result.bytes, text => output.push(text));
			a.equalValues(output, ['4', '5']);
		}
	});

	s.test('inline scalar views preserve field order across nested choices', (a: TestApi) => {
		const result = Program().compile(`step = (flag:Bool):Int32 {
			a = [key=3,mask=7]; b = [mask=8,key=4];
			r = [handles=Buffer<NativeHandle>(1),payload=(flag ? a : (flag ? a : b))];
			next r.payload.key
		};
		main { step(true) >> out; step(false) >> out }`);
		a.equalValues(result.errors, []);
		a.ok(result.bytes);
		if (result.bytes) {
			const output: string[] = [];
			runWasm(result.bytes, text => output.push(text));
			a.equalValues(output, ['3', '4']);
		}
	});

	s.test('inline conditional transfers reclaim the selected record wrapper', (a: TestApi) => {
		const result = Program().compile(`step = (flag:Bool):Int32 {
			a = [key=3,items=Buffer<Int32>(1)]; b = [items=Buffer<Int32>(2),key=4];
			r = [handles=Buffer<NativeHandle>(1),payload=(flag ? a : (flag ? a : b))];
			next r.payload.key + length(r.payload.items)
		};
		main {
			loop >> (i:Int32) { i >= 20000 ? break; step(i > 10000) > 6 ? break };
			step(true) >> out; step(false) >> out
		}`);
		a.equalValues(result.errors, []);
		a.ok(result.bytes);
		if (result.bytes) {
			const output: string[] = [];
			const { pages } = runWasm(result.bytes, text => output.push(text));
			a.equalValues(output, ['4', '6']);
			a.ok(pages <= 3);
		}
	});

	s.test('resource records take only the selected ordinary buffer', (a: TestApi) => {
		const result = Program().compile(`step = (flag:Bool):Int32 {
			a = Buffer<Int32>(1); b = Buffer<Int32>(1);
			set(a,0,3); set(b,0,4);
			r = [handles=Buffer<NativeHandle>(1),payload=(flag ? a : (flag ? a : b))];
			next get(r.payload,0)
		};
		main { step(true) >> out; step(false) >> out; step(true) >> out }`);
		a.equalValues(result.errors, []);
		a.ok(result.bytes);
		if (result.bytes) {
			const output: string[] = [];
			runWasm(result.bytes, text => output.push(text));
			a.equalValues(output, ['3', '4', '3']);
		}
	});

	s.test('one-arm stage moves preserve cleanup when the store is skipped', (a: TestApi) => {
		const result = Program().compile(`type Row = [key:Int32,items:Buffer<NativeHandle>];
		step = (flag:Bool) {
			x = Row([key=3,items=Buffer<NativeHandle>(10)]);
			rows = Buffer<Row>(1);
			flag >> { $ ? set(rows,0,x); done }
		};
		main { loop >> (i:Int32) { i >= 10000 ? break; step(i > 5000) }; 'ok' >> out }`);
		a.equalValues(result.errors, []);
		a.ok(result.bytes);
		if (result.bytes) {
			const output: string[] = [];
			const { pages } = runWasm(result.bytes, text => output.push(text));
			a.equalValues(output, ['ok']);
			a.ok(pages <= 3);
		}
	});

	s.test('conditional borrowed record views release only on the allocating iteration', (a: TestApi) => {
		for (const debug of [false, true]) {
			const result = Program({ debug }).compile(`views = (a: [key:Int32,items:Buffer<NativeHandle>],b: [items:Buffer<NativeHandle>,key:Int32]) {
				loop >> (i:Int32) {
					i >= 2 ? break;
					r = i != 0 ? a : b;
					r.key >> out; length(r.items) >> out
				};
				x = Buffer<Int32>(1); y = Buffer<Int32>(1);
				set(x,0,4); set(y,0,5); get(x,0) >> out; get(y,0) >> out
			};
			main { views([key=1,items=Buffer<NativeHandle>(1)],[items=Buffer<NativeHandle>(2),key=2]) }`);
			a.equalValues(result.errors, []);
			a.ok(result.bytes);
			if (result.bytes) {
				const output: string[] = [];
				runWasm(result.bytes, text => output.push(text));
				a.equalValues(output, ['2', '2', '1', '1', '4', '5']);
			}
		}
	});

	s.test('resource constructors and mixed fresh loans reclaim temporary storage', (a: TestApi) => {
		const result = Program().compile(`type Holder = [key:Int32,handles:Buffer<NativeHandle>];
		step = (flag: Bool): Int32 {
			c = Holder([key=3,handles=Buffer<NativeHandle>(1)]);
			a = [key=1,handles=Buffer<NativeHandle>(1)];
			r = flag ? a : [handles=Buffer<NativeHandle>(2),key=2];
			folded = length([1,2]) == 1 ? a : [key=2,handles=Buffer<NativeHandle>(2)];
			next c.key + r.key + a.key + folded.key
		};
		spin = (n:Int32,acc:Int32):Int32 {n == 0 ? acc : spin(n - 1,acc + step(n > 5000))};
		main {spin(10000,0) >> out}`);
		a.equalValues(result.errors, []);
		a.ok(result.bytes);
		if (result.bytes) {
			const output: string[] = [];
			const { pages } = runWasm(result.bytes, text => output.push(text));
			a.equalValues(output, ['75000']);
			a.ok(pages <= 3);
		}
	});

	s.test('owned handles move through data and collections without transferring loans', (a: TestApi) => {
		const program = Program();
		const compile = (source: string) => program.compile(`type Row = [handle: NativeHandle, key: Int32, mask: Int32];
export use = (h: NativeHandle) { done };
export drain = (b: own Buffer<Row>) { done };
type Other = [handle: NativeHandle, key: Int32, mask: Int32];
export consume = (mixed: own Row | Buffer<Int32>) { done };
type Box = [handle: NativeHandle, payload: Buffer<Int32>];
type MixedBox = [items:Buffer<NativeHandle>,value:Buffer<Int32> | Bool];
export make = (h: own NativeHandle): own Row { [handle = h, key = 1, mask = 2] };
${source};
main { }`).errors.map(error => error.message);
		for (const source of [
			"export f = (n:Int32):Int32 { m='x${n}'; r=[msg=m,id=n]; next length(m)+r.id }",
			'export f = (h:own NativeHandle,b:own Buffer<Int32>):Int32 { r=Box([handle=h,payload=b]); next length(b)+length(r.payload) }',
			'export f = (p: own Buffer<Int32> | Bool): own MixedBox { MixedBox([items=Buffer<NativeHandle>(1),value=p]) }',
			'type Maybe = Row | Bool; export f = () { b = Array<Maybe>(3); loop >> (i: Int32) { i >= 2 ? break; i == 1 ? unset(b,0); set(b,0,false) } }',
			'type Maybe = Row | Bool; export f = () { (0,1) >> { b = Array<Maybe>(3); loop >> (i:Int32) { i >= 2 ? break; i == 1 ? unset(b,0); set(b,0,false) }; done } }',
			'type Maybe = Row | Bool; export f = (flag: Bool) { b = Array<Maybe>(3); flag >> { !$ ? done; set(b,0,false); done }; i = length(b); set(b,0,false); unset(b,i) }',
			'type Maybe = Row | Bool; export f = () { b = Array<Maybe>(3); b >> { set($,0,false); done }; unset(b,0) }',
			'type Maybe = Row | Bool; export f = (flag: Bool) { b = Array<Maybe>(3); (flag ? (1,2) : (3,4)) >> (i:Int32) { i >> out; set(b,length(b),false); done }; unset(b,1) }',
			'export f = () { b = Buffer<Row>(1); 0 >> (i:Int32) { i >> (j:Int32) { unset(b,j); done }; done } }',
			'type Maybe = Row | Bool; export f = (flag: Bool) { b = Array<Maybe>(3); flag >> { !$ ? done; next 0 } >> { set(b,0,false); done }; i = length(b); set(b,0,false); unset(b,i) }',
			'type Maybe = Row | Bool; export f = () { b = Array<Maybe>(2); limits = [index=length(b)]; set(b,0,false); unset(b,limits.index) }',
			'type Maybe = Row | Bool; export f = () { a = Array<Int32>(2); b = Array<Maybe>(2); (0,1) >> { set(b,length(a),false); set(a,0,7); done }; unset(b,1) }',
			'export f = () { a = Array<Int32>(2); b = Buffer<Row>(1); a -> set(0,7) >> { unset(b,length($) - 1); done } }',
			'export f = () { a = Buffer<Int32>(1); b = Buffer<Row>(1); a >> capacity >> (i:Int32) { unset(b,i - 1); done } }',
			'export f = () { a = Buffer<Int32>(1); b = Buffer<Row>(1); a >> length >> (i:Int32) { unset(b,i - 1); done } }',
			'export f = () { b = Buffer<Row>(1); [0,0] >> (i:Int32,j:Int32) { unset(b,i+j); done } }',
			'export f = () { b = Buffer<Row>(1); [0,0,0] >> (i,j) { unset(b,i+j.0+j.1); done } }',
			'export f = () { b = Buffer<Row>(1); [j=1,i=0] >> (i:Int32,j:Int32) { j >> out; unset(b,i); done } }',
			'export f = () { b = Buffer<Row>(1); [x=0,i=1] >> (i:Int32,j:Int32) { j >> out; unset(b,i); done } }',
			'type Point = [x:Int32,y:Int32]; export f = () { b = Buffer<Row>(1); Point([y=1,x=0]) >> (x,j) { j >> out; unset(b,x); done } }',
			'type Point = [x:Int32,y:Int32]; export f = () { b = Buffer<Row>(1); p = Point([x=0,y=0]); p >> (x:Int32,y:Int32) { x >> out; unset(b,y); done } }',
			"export f = () { b = Buffer<Row>(2); unset(b,length('a')) }",
			"export f = () { b = Buffer<Row>(2); unset(b,length(void)) }",
			"export f = () { b = Buffer<Row>(2); unset(b,length(5)) }",
			"export f = () { b = Buffer<Row>(2); unset(b,length([1])) }",
			"export f = () { b = Buffer<Row>(2); unset(b,length([x='hi'])) }",
			"export f = () { b = Buffer<Row>(2); unset(b,length(['a'])) }",
			'export f = (i:Int32,r:own Row,s:own Row) { b = Array<Row>(3); set(b,i,r); set(b,i+1,s); unset(b,1) }',
			'export f = (i:Int32,r:own Row) { b = Array<Row>(3); set(b,i,r); unset(b,0) }',
			'export f = (i:Int32) { a = Array<Int32>(3); set(a,i,7); b = Buffer<Row>(1); unset(b,length(a) - 1) }',
			'export f = (i:Int32) { a = Array<Int32>(3); set(a,0,7); set(a,i,8); b = Buffer<Row>(2); unset(b,length(a)) }',
			'export f = (i:Int32) { a = Array<Int32>(3); set(a,0,7); set(a,i,8); c = Buffer<Int32>(length(a)); b = Buffer<Row>(capacity(c)); unset(b,1) }',
			'export f = (i:Int32) { a = Array<Int32>(3); set(a,0,7); set(a,i,8); c = Buffer<Int32>(length(a)); b = Buffer<Row>(length(c)); unset(b,1) }',
			'export f = (i:Int32) { a = Array<Int32>(3); set(a,0,7); set(a,i,8); b = Buffer<Row>(length(a)); unset(b,1) }',
			'export f = (i:Int32) { a = Array<Int32>(1); set(a,0,7); set(a,i,8); b = Buffer<Row>(length(a)+1); unset(b,1) }',
			'export f = (i:Int32) { a = Array<Int32>(3); set(a,0,7); set(a,i,8); b = Buffer<Row>(length(a)/2); unset(b,0) }',
			'export f = (i:Int32) { a = Array<Int32>(3); set(a,0,7); set(a,i,8); b = Buffer<Row>(length(a)*2); unset(b,3) }',
			'export f = (i:Int32) { a = Array<Int32>(3); set(a,0,7); set(a,i,8); b = Buffer<Row>(4 - length(a)); unset(b,2) }',
			'export f = (i:Int32) { a = Array<Int32>(3); set(a,0,7); set(a,i,8); b = Buffer<Row>(length(a)+1); unset(b,2) }',
			'export f = (i:Int32) { a = Array<Int32>(3); set(a,0,7); set(a,i,8); b = Buffer<Row>(1); unset(b,1 - length(a)) }',
			'export f = (i:Int32) { a = Array<Int32>(3); set(a,0,7); set(a,i,8); b = Buffer<Row>(1); unset(b,-(-length(a)) - 1) }',
			'export f = (b: var Buffer<Row>) { unset(b,length(b) - 1) }',
			'export f = (b: var Buffer<Row>) { unset(b,capacity(b) - 1) }',
			'export f = (b: var Buffer<Row>) { unset(b,2147483646) }',
			'export f = () { a = Array<Int32>(2); n = a -> set(0,7) >> length; b = Buffer<Row>(1); unset(b,n - 1) }',
			'export f = () { b = Buffer<Row>(1); (0,1) >> { a = Array<Int32>(2); set(a,0,7); unset(b,length(a) - 1); done } }',
			'export f = () { a = Array<Int32>(2); b = Buffer<Row>(1); (0,1) >> (i:Int32) { i == 1 ? unset(b,length(a) - 1); set(a,0,7); done } }',
			'export f = () { a = Array<Int32>(2); set(a,0,7); b = Buffer<Row>(1); unset(b,length(a) - 1) }',
			'type Maybe = Row | Bool; export f = () { a = Array<Int32>(2); set(a,0,7); b = Array<Maybe>(2); set(b,0,false); set(b,length(a),false); unset(b,1) }',
			'export f = () { b = Buffer<Row>(2); limits = [index=length(b)]; unset(b,limits.index - 1) }',
			'export f = () { b = Buffer<Row>(2); i = Uint32(1) -> Int32(); limits = [index=i]; i >> out; unset(b,limits.index) }',
			'export f = () { limits = [size=2,1]; b = Buffer<Row>(limits.size); unset(b,limits.1) }',
			'export f = () { limits = [size=2,index=1]; b = Buffer<Row>(limits.size); unset(b,limits.index) }',
			'type Maybe = Row | Bool; put = (b: var Buffer<Maybe>) { set(b,0,false) }; export f = () { b = Array<Maybe>(3); 0 >> { b >> put; done }; unset(b,0) }',
			'type Maybe = Row | Bool; export f = () { b = Array<Maybe>(3); loop >> (i: Int32) { i >= 2 ? break; set(b,length(b),false) }; unset(b,1) }',
			'type Maybe = Row | Bool; export f = () { b = Array<Maybe>(3); (0,1) >> { i = length(b); set(b,i,false); done }; unset(b,1) }',
			'type Maybe = Row | Bool; export f = () { b = Array<Maybe>(3); 0 >> { set(b,$,false); done }; unset(b,0) }',
			'type Maybe = Row | Bool; export f = () { b = Array<Maybe>(3); 0 >> { b -> set($,false) >> length >> out; done }; unset(b,0) }',
			'export f = (r: own Row) { b = Array<Row>(3); set(b,0,r); state = [items=b]; unset(state.items,0) }',
			'export f = (r: own Row) { b = Array<Row>(3); state = [items=b]; set(state.items,0,r); unset(state.items,0) }',
			'export f = (r: own Row) { s = [items=Array<Row>(3)]; set(s.items,0,r); t = [inner=s]; unset(t.inner.items,0) }',
			'export f = (r: own Row,s: own Row) { b = Array<Row>(3); set(b,0,r); i = length(b); set(b,1,s); unset(b,i) }',
			'put = (s: var [items:Buffer<Row>],r: own Row) { set(s.items,0,r) }; export f = (r: own Row) { state = [items=Array<Row>(3)]; put(state,r); unset(state.items,0) }',
			'export f = (state: var [a:Buffer<Row>,b:Buffer<Row>]) { unset(state.a,length(state.b)) }',
			'export f = (r: own Row) { state = [items=Array<Row>(3)]; i = length(state.items); set(state.items,i,r); unset(state.items,i) }',
			'export f = (r: own Row) { b = Array<Row>(3); i = length(b); b -> set(i,r) -> unset(i) >> length >> out }',
			'export f = (b: var Buffer<Row>,r: own Row) { i = length(b); b -> set(i,r) -> unset(i) >> length >> out }',
			'export f = (b: var Buffer<Row>,r: own Row) { i = length(b); set(b,i,r); unset(b,i) }',
			'export f = () { b = Buffer<Row>(2); unset(b,Int32(1.9)); unset(b,Int32(Float64(Uint8(256)))); unset(b,4 :> Uint32(34)) }',
			'export f = (r: own Row) { b = Array<Row>(3); b -> set(0,r) -> unset(0) >> length >> out }',
			'clear = <T>(b: var Buffer<Buffer<T> >) { unset(b,0) }; export f = (b: var Buffer<Buffer<NativeHandle> >) { clear(b) }',
			'export f = (b: Buffer<[key:Int32,h:NativeHandle]>) { use(get(b,0).h) }',
			'export f = (r: own Row,b: own Buffer<Int32>,flag: Bool) { consume(flag ? r : b) }',
			'export f = (h: own NativeHandle, b: own Buffer<Int32>): own Box { Box([handle = h,payload = b]) }',
			'export f = (h: own NativeHandle) { b = Buffer<Row>(1); set(b,0,make(h)); use(get(b,0).handle); drain(b) }',
			'export f = (h: own NativeHandle, k: own NativeHandle) { b = Buffer<NativeHandle>(1); set(b,0,h); use(get(b,0)); set(b,0,k); use(get(b,0)) }',
			'export f = (h: own NativeHandle) { b = push(Array<Row>(0),make(h)); use(get(b,0).handle) }',
		]) a.equalValues(compile(source), []);
		for (const [source, expected] of [
			['eat = (x:own Box):Int32 { 1 }; export f = (h:own NativeHandle,b:own Buffer<Int32>):Int32 { r=Box([handle=h,payload=b]); next eat(r)+get(b,0) }', 'used after move'],
			['eat = (x:own Box):Int32 { 1 }; export f = (h:own NativeHandle,b:own Buffer<Int32>):Int32 { eat([handle=h,payload=b]) + get(b,0) }', 'used after move'],
			['eat = (x:own Box):Int32 { 1 }; export f = (h:own NativeHandle,b:own Buffer<Int32>):Int32 { v=b; next eat([handle=h,payload=b]) + get(v,0) }', 'used after move'],
			['wrap = (p: own Buffer<Int32> | Bool): own MixedBox { MixedBox([items=Buffer<NativeHandle>(1),value=p]) }; pair = (a: own MixedBox,b: own MixedBox) { done }; export f = (p: own Buffer<Int32> | Bool) { pair(wrap(p),wrap(p)) }', 'used after move'],
			['wrap = (p: own Buffer<Int32> | Bool): own MixedBox { MixedBox([items=Buffer<NativeHandle>(1),value=p]) }; export f = (p: Buffer<Int32> | Bool): own MixedBox { wrap(p) }', 'cannot move borrowed'],
			['export f = (p: Buffer<Int32> | Bool): own Buffer<Int32> | Bool { p }', 'emits a borrowed value'],
			['export f = (p: Buffer<Int32> | Bool): own MixedBox { MixedBox([items=Buffer<NativeHandle>(1),value=p]) }', 'cannot embed borrowed'],
			['export f = (p: own Buffer<Int32> | Bool) { x = [items=Buffer<NativeHandle>(1),a=p,b=p]; length(x.items) >> out }', 'embedded twice'],
			['export f = (r: own Row,b: Buffer<Int32>,flag: Bool) { consume(flag ? r : b) }', 'cannot move borrowed'],
			['export f = (r: own Row,b: var Buffer<Int32>,flag: Bool) { consume(flag ? b : r) }', 'cannot move borrowed'],
			['export f = (r: own Row,b: own Buffer<Int32>,flag: Bool) { consume(flag ? b : r); length(b) >> out }', 'used after move'],
			['export f = (r: own Row,b: own Buffer<Int32>,flag: Bool) { v = b; consume(flag ? r : b); length(v) >> out }', 'used after move'],
			['write = (b: var Buffer<[key:Int32]>) { set(b,0,[key=1]) }; export f = (b: var Buffer<Row>) { write(b) }', 'not assignable'],
			['write = (b: var Array<[key:Int32]>) { set(b,0,[key=1]) }; export f = (b: var Array<Row>) { write(b) }', 'not assignable'],
			['write = (b: var Buffer<[key:Int32,h:NativeHandle]>) { done }; export f = (b: var Buffer<[h:NativeHandle,key:Int32]>) { write(b) }', 'not assignable'],
			['pair = (v: own Box,x: own Row | Buffer<Int32>) { done }; export f = (h: own NativeHandle,r: own Row,b: own Buffer<Int32>,flag: Bool) { pair(Box([handle=h,payload=b]),flag ? r : b) }', 'used after move'],
			['pair = (v: own Buffer<Int32>,x: own Row | Buffer<Int32>) { done }; export f = (r: own Row,b: own Buffer<Int32>,flag: Bool) { pair(b,flag ? r : b) }', 'used after move'],
			['pair = (v: Buffer<Int32>,x: own Row | Buffer<Int32>) { done }; export f = (r: own Row,b: own Buffer<Int32>,flag: Bool) { pair(b,flag ? r : b) }', 'conflicting move'],
			['export f = (a: own Row,b: own Other,choose: Bool): own [item: Row] { r = choose ? [item = a] : [item = b]; 1 >> out; next r }', 'not assignable'],
			['type Wrap = [item: Row]; export f = (a: own Row,b: own Other,choose: Bool): own [nested: Wrap] { r = choose ? [nested = [item = a]] : [nested = [item = b]]; 1 >> out; next r }', 'not assignable'],
			['external other: (): own Other; export f = (h: own NativeHandle, choose: Bool): own Row { r = choose ? make(h) : other(); 1 >> out; next r }', 'not assignable'],
			['export f = (a: own Row, b: own Other, choose: Bool): own Row { choose ? a : b }', 'Type "Other" is not assignable'],
			['export f = (a: own Row, b: own Other, choose: Bool): own Row { 1 >> out; next choose ? b : a }', 'Type "Other" is not assignable'],
			['export f = (a: own Row, b: own Other, choose: Bool, rows: var Buffer<Row>) { set(rows,0,choose ? a : b) }', 'not assignable'],
			['export f = (h: own NativeHandle, b: Buffer<Int32>): own Box { Box([handle = h,payload = b]) }', 'cannot embed borrowed'],
			['export f = (h: own NativeHandle, b: var Buffer<Int32>) { use(Box([handle = h,payload = b]).handle) }', 'cannot embed borrowed'],
			['export f = (h: NativeHandle): own Row { [handle = h,key = 1,mask = 2] }', 'cannot store'],
			['export f = (h: own NativeHandle) { r = [a = h,b = h]; use(r.a) }', 'used after move'],
			['export f = (h: own NativeHandle) { b = Buffer<Row>(1); set(b,0,make(h)); use(h) }', 'used after move'],
			['export f = (b: own Buffer<Row>) { v = get(b,0).handle; drain(b); use(v) }', 'used after move'],
			['type Maybe = Row | Bool; export f = () { b = Array<Maybe>(3); 0 >> { set(b,0,false); i = length(b); set(b,0,false); unset(b,i); done } }', 'less than buffer length'],
			['type Maybe = Row | Bool; export f = () { b = Array<Maybe>(3); 0 >> { set(b,0,false); done }; i = length(b); set(b,0,false); unset(b,i) }', 'less than buffer length'],
			['export f = () { b = Buffer<Row>(1); 1 >> (i:Int32) { i >> (j:Int32) { unset(b,j); done }; done } }', 'less than buffer capacity 1'],
			['export f = () { b = Buffer<Row>(1); 1 >> (i:Int32) { i >> { $ >> (j:Int32) { unset(b,j); done }; done }; done } }', 'less than buffer capacity 1'],
			['export f = () { b = Buffer<Row>(1); 1 >> (i:Int32) { unset(b,i); done } }', 'less than buffer capacity 1'],
			['type Maybe = Row | Bool; export f = () { b = Buffer<Maybe>(2); limits = [index=length(b)]; set(b,0,false); unset(b,limits.index) }', 'less than buffer length'],
			['type Maybe = Row | Bool; export f = () { b = Array<Maybe>(2); limits = [index=length(b)]; set(b,0,false); unset(b,limits.index + 1) }', 'less than buffer length'],
			['export f = () { b = Buffer<Row>(2); limits = [index=length(b)]; unset(b,limits.index + 1) }', 'less than buffer capacity 2'],
			['export f = () { b = Buffer<Row>(2); i = Uint32(2) -> Int32(); limits = [index=i]; i >> out; unset(b,limits.index) }', 'less than buffer capacity 2'],
			['export f = () { b = Buffer<Row>(2); limits = [index=2]; unset(b,limits.index) }', 'less than buffer capacity 2'],
			['export f = () { limits = [size=2,2]; b = Buffer<Row>(limits.size); unset(b,limits.1) }', 'less than buffer capacity 2'],
			['export f = () { limits = [size=2,nested=[index=1]]; b = Buffer<Row>(limits.size); unset(b,limits.nested.index + 1) }', 'less than buffer capacity 2'],
			['export f = () { b = Buffer<Row>(1); 1 >> { unset(b,$); done } }', 'less than buffer capacity 1'],
			['export f = () { b = Buffer<Row>(1); 0 >> { unset(b,$ - 1); done } }', 'index must be non-negative'],
			['type Maybe = Row | Bool; export f = () { b = Array<Maybe>(3); set(b,0,false); i = length(b); 0 >> { set(b,$,false); done }; unset(b,i) }', 'less than buffer length'],
			['export f = () { b = Array<Row>(3); b >> { unset($,0); done } }', 'cannot unset an empty buffer'],
			['export f = () { b = Array<Row>(3); 0 >> { b >> length >> out; done }; unset(b,0) }', 'cannot unset an empty buffer'],
			['type Maybe = Row | Bool; export f = () { (0,1) >> { loop >> (i:Int32) { i >= 2 ? break; b = Array<Maybe>(3); unset(b,0); set(b,0,false) }; done } }', 'cannot unset an empty buffer'],
			['type Maybe = Row | Bool; export f = () { loop >> (i: Int32) { i >= 2 ? break; b = Array<Maybe>(3); unset(b,0); set(b,0,false) } }', 'cannot unset an empty buffer'],
			['type Maybe = Row | Bool; export f = () { b = Array<Maybe>(3); loop >> (i: Int32) { i >= 2 ? break; set(b,0,false) }; unset(b,1) }', 'less than buffer length'],
			['export f = () { b = Buffer<Int32>(1); 0 >> { unset(b,$); done } }', 'element containing NativeHandle'],
			['export f = () { b = Buffer<Row>(1); 0 >> { unset(b,1); done } }', 'less than buffer capacity 1'],
			['export f = (b: Buffer<Row>) { 0 >> { unset(b,$); done } }', 'cannot mutably borrow shared binding'],
			['export f = (b: var Buffer<Int32>) { unset(b,0) }', 'element containing NativeHandle'],
			['clear = <T>(b: var Buffer<T>) { unset(b,0) }; export f = (b: var Buffer<String>) { clear(b) }', 'element containing NativeHandle'],
			['clear = <T>(b: T) { unset(b,0) }; export f = (b: var Buffer<Row>) { clear(b) }', 'cannot mutably borrow shared binding'],
			['export f = (b: Buffer<Row>) { unset(b,0) }', 'cannot mutably borrow shared binding'],
			['export f = (b: own Buffer<Row>) { drain(b); unset(b,0) }', 'used after move'],
			['clear = <T>(b: var Buffer<T>) { unset(b,0) }; export f = (b: var Buffer<Row>) { h = get(b,0).handle; clear(b); use(h) }', 'used after move'],
			['export f = (b: var Buffer<Row>) { get(b,0) >> { unset(b,0); use($.handle); done } }', 'used after move'],
			['export f = (state: var [buffer:Buffer<Row>]) { unset(state.buffer,length(state.buffer)) }', 'less than buffer length'],
			['type Inner = [items: Buffer<Row>]; export f = (state: var [inner:Inner]) { i = capacity(state.inner.items); unset(state.inner.items,i) }', 'less than buffer length'],
			['export f = (r: own Row) { b = Array<Row>(3); set(b,0,r); i = length(b); state = [items=b]; unset(state.items,i) }', 'less than buffer length'],
			['export f = (r: own Row,s: own Row) { b = Array<Row>(3); j = length(b); set(b,j,r); i = length(b); set(b,j,s); unset(b,i) }', 'less than buffer length'],
			['export f = (r: own Row,s: own Row) { b = Array<Row>(3); b -> set(0,r) -> length() >> out; i = length(b); set(b,0,s); unset(b,i) }', 'less than buffer length'],
			['export f = (r: own Row,s: own Row) { b = Array<Row>(3); i = b -> set(0,r) -> length(); set(b,0,s); unset(b,i) }', 'less than buffer length'],
			['export f = (r: own Row,s: own Row) { b = Array<Row>(3); set(b,0,r); i = length(b); set(b,0,s); unset(b,i) }', 'less than buffer length'],
			['export f = (r: own Row) { s = [items=Array<Row>(3),other=Array<Row>(3)]; set(s.items,0,r); t = [inner=s]; unset(t.inner.other,0) }', 'cannot unset an empty buffer'],
			['export f = () { b = Array<Row>(3); state = [items=b]; unset(state.items,0) }', 'cannot unset an empty buffer'],
			['export f = (r: own Row) { b = Array<Row>(3); i = length(b); set(b,i,r); unset(b,1) }', 'less than buffer length'],
			['export f = (r: own Row) { b = Array<Row>(3); i = length(b); set(b,i,r); state = [items=b]; unset(state.items,1) }', 'less than buffer length'],
			['export f = () { state = [items=Array<Row>(3),key=1]; state.key >> out; unset(state.items,0) }', 'cannot unset an empty buffer'],
			['export f = (n:Int32,r: own Row) { b = Array<Row>(n); set(b,0,r); unset(b,n) }', 'less than buffer length'],
			['export f = () { state = [items=Array<Row>(3)]; unset(state.items,0) }', 'cannot unset an empty buffer'],
			['export f = () { state = [items=Buffer<Row>(2)]; unset(state.items,2) }', 'less than buffer capacity 2'],
			['export f = (b: var Buffer<Row>) { i = capacity(b); unset(b,i) }', 'less than buffer length'],
			['export f = (b: var Buffer<Row>) { i = b -> unset(0) -> capacity(); unset(b,i) }', 'less than buffer length'],
			['export f = (b: var Buffer<Row>) { i = b -> unset(0) >> length; unset(b,i) }', 'less than buffer length'],
			['export f = (b: var Buffer<Row>) { i = b -> capacity(); unset(b,i) }', 'less than buffer length'],
			['export f = (b: var Buffer<Row>) { i = b >> capacity; unset(b,i) }', 'less than buffer length'],
			['export f = (b: var Buffer<Row>) { i = length(b); unset(b,i) }', 'less than buffer length'],
			['export f = () { b = Buffer<Row>(2); i = Uint32(2) -> Int32(); unset(b,i) }', 'less than buffer capacity 2'],
			['export f = () { b = Buffer<Row>(2); i = 2.5 -> Int32(); unset(b,i) }', 'less than buffer capacity 2'],
			['export f = (b: var Buffer<Row>) { unset(b,length(b)) }', 'less than buffer length'],
			['export f = () { a = Array<Int32>(2); b = Buffer<Row>(1); a -> set(0,7) >> { unset(b,length($)); done } }', 'less than buffer capacity'],
			['export f = () { a = Buffer<Int32>(1); b = Buffer<Row>(1); a >> capacity >> (i:Int32) { unset(b,i); done } }', 'less than buffer capacity'],
			['export f = () { a = Buffer<Int32>(1); b = Buffer<Row>(1); a >> length >> (i:Int32) { unset(b,i); done } }', 'less than buffer capacity'],
			['export f = () { b = Buffer<Row>(1); [1,0] >> (i:Int32,j:Int32) { unset(b,i+j); done } }', 'less than buffer capacity'],
			['export f = () { b = Buffer<Row>(1); [0,0,1] >> (i,j) { unset(b,i+j.0+j.1); done } }', 'less than buffer capacity'],
			['export f = () { b = Buffer<Row>(1); [j=0,i=1] >> (i:Int32,j:Int32) { j >> out; unset(b,i); done } }', 'less than buffer capacity'],
			['export f = () { b = Buffer<Row>(1); [x=1,i=0] >> (i:Int32,j:Int32) { j >> out; unset(b,i); done } }', 'less than buffer capacity'],
			['type Point = [x:Int32,y:Int32]; export f = () { b = Buffer<Row>(1); Point([y=0,x=1]) >> (x,j) { j >> out; unset(b,x); done } }', 'less than buffer capacity'],
			['type Point = [x:Int32,y:Int32]; export f = () { b = Buffer<Row>(1); p = Point([x=0,y=1]); p >> (x:Int32,y:Int32) { x >> out; unset(b,y); done } }', 'less than buffer capacity'],
			["export f = () { b = Buffer<Row>(2); unset(b,length([x=1,y=2])) }", 'less than buffer capacity'],
			["export f = () { b = Buffer<Row>(2); unset(b,length('é')) }", 'less than buffer capacity'],
			["export f = () { b = Buffer<Row>(2); unset(b,length([1,2])) }", 'less than buffer capacity'],
			["export f = () { b = Buffer<Row>(2); unset(b,length([['hi']])) }", 'less than buffer capacity'],
			["export f = () { b = Buffer<Row>(2); unset(b,length(['hi'])) }", 'less than buffer capacity'],
			['export f = (i:Int32,r:own Row,s:own Row) { b = Array<Row>(3); set(b,i,r); set(b,i+1,s); unset(b,2) }', 'less than buffer length'],
			['export f = (i:Int32,r:own Row) { b = Array<Row>(3); set(b,i,r); unset(b,1) }', 'less than buffer length'],
			['export f = (i:Int32) { a = Array<Int32>(3); set(a,i,7); b = Buffer<Row>(1); unset(b,length(a)) }', 'less than buffer capacity'],
			['export f = (i:Int32) { a = Array<Int32>(3); set(a,0,7); set(a,i,8); b = Buffer<Row>(1); unset(b,length(a)) }', 'less than buffer capacity'],
			['export f = (i:Int32) { a = Array<Int32>(3); set(a,0,7); set(a,i,8); c = Buffer<Int32>(length(a)); b = Buffer<Row>(capacity(c)); unset(b,2) }', 'less than buffer capacity'],
			['export f = (i:Int32) { a = Array<Int32>(3); set(a,0,7); set(a,i,8); c = Buffer<Int32>(length(a)); b = Buffer<Row>(length(c)); unset(b,2) }', 'less than buffer capacity'],
			['export f = (i:Int32) { a = Array<Int32>(3); set(a,0,7); set(a,i,8); b = Buffer<Row>(length(a)); unset(b,2) }', 'less than buffer capacity'],
			['export f = (i:Int32) { a = Array<Int32>(1); set(a,0,7); set(a,i,8); b = Buffer<Row>(length(a)+1); unset(b,2) }', 'less than buffer capacity'],
			['export f = (i:Int32) { a = Array<Int32>(3); set(a,0,7); set(a,i,8); b = Buffer<Row>(length(a)/2); unset(b,1) }', 'less than buffer capacity'],
			['export f = (i:Int32) { a = Array<Int32>(3); set(a,0,7); set(a,i,8); b = Buffer<Row>(length(a)*2); unset(b,4) }', 'less than buffer capacity'],
			['export f = (i:Int32) { a = Array<Int32>(3); set(a,0,7); set(a,i,8); b = Buffer<Row>(4 - length(a)); unset(b,3) }', 'less than buffer capacity'],
			['export f = (i:Int32) { a = Array<Int32>(3); set(a,0,7); set(a,i,8); b = Buffer<Row>(length(a)+1); unset(b,3) }', 'less than buffer capacity'],
			['export f = (i:Int32) { a = Array<Int32>(3); set(a,0,7); set(a,i,8); b = Buffer<Row>(1); unset(b,-length(a)) }', 'index must be non-negative'],
			['export f = (i:Int32) { a = Array<Int32>(3); set(a,0,7); set(a,i,8); b = Buffer<Row>(1); unset(b,~length(a)) }', 'index must be non-negative'],
			['export f = (b: var Buffer<Row>) { unset(b,~length(b)) }', 'index must be non-negative'],
			['export f = (b: var Buffer<Row>) { unset(b,~capacity(b)) }', 'index must be non-negative'],
			['export f = (b: var Buffer<Row>) { unset(b,2147483647) }', 'less than buffer length'],
			['export f = () { a = Array<Int32>(2); n = a -> set(0,7) >> length; b = Buffer<Row>(1); unset(b,n) }', 'less than buffer capacity'],
			['type Maybe = Row | Bool; export f = () { b = Array<Maybe>(2); b -> unset(0) -> set(0,false) >> length >> out }', 'cannot unset an empty buffer'],
			['type Maybe = Row | Bool; export f = () { b = Array<Maybe>(2); b -> set(0,false) -> unset(1) -> set(1,false) >> length >> out }', 'less than buffer length'],
			['type Maybe = Row | Bool; export f = () { a = Array<Int32>(2); b = Array<Maybe>(2); (0,1) >> { set(b,length(a),false); done }; unset(b,1) }', 'less than buffer length'],
			['export f = () { a = Array<Int32>(2); b = Buffer<Row>(1); (0,1) >> { unset(b,length(a) - 1); done } }', 'index must be non-negative'],
			['export f = () { a = Array<Int32>(2); set(a,0,7); b = Buffer<Row>(1); (0,1) >> { unset(b,length(a)); done } }', 'less than buffer capacity'],
			['export f = () { b = Buffer<Row>(1); (0,1) >> { a = Array<Int32>(2); unset(b,length(a) - 1); done } }', 'index must be non-negative'],
			['export f = () { a = Array<Int32>(2); b = Buffer<Row>(1); unset(b,length(a) - 1) }', 'index must be non-negative'],
			['export f = () { a = Array<Int32>(2); set(a,0,7); b = Buffer<Row>(1); unset(b,length(a)) }', 'index must be less than buffer capacity'],
			['export f = (b: var Buffer<Row>) { unset(b,-1) }', 'index must be non-negative'],
			['export f = (n:Int32) { b = Buffer<Row>(n); unset(b,[n]) }', 'less than buffer length'],
			['export f = (n:Int32) { s = [x=n]; b = Buffer<Row>([s.x]); unset(b,n) }', 'less than buffer length'],
			['export f = (n: Int32) { b = Buffer<Row>(n); unset(b,n) }', 'less than buffer length'],
			['export f = () { b = Buffer<Row>(2); i = length(b); unset(b,i) }', 'less than buffer length'],
			['export f = () { b = Buffer<Row>(2); unset(b,4 :> Uint32(1)) }', 'less than buffer capacity 2'],
			['export f = () { b = Buffer<Row>(2); unset(b,Int32(2.5)) }', 'less than buffer capacity 2'],
			['export f = () { b = Buffer<Row>(2); unset(b,Int32(Uint32(4294967295))) }', 'index must be non-negative'],
			['export f = () { b = Buffer<Row>(2); unset(b,4 / 2) }', 'less than buffer capacity 2'],
			['export f = () { b = Buffer<Row>(2); unset(b,5 % 3) }', 'less than buffer capacity 2'],
			['export f = () { b = Buffer<Row>(2); unset(b,1 <: 1) }', 'less than buffer capacity 2'],
			['export f = (b: var Buffer<Row>) { unset(b,~0) }', 'index must be non-negative'],
			['export f = () { n = 2; b = Buffer<Row>(n); unset(b,1 + 1) }', 'less than buffer capacity 2'],
			['export f = () { b = Array<Row>(3); b >> capacity >> out; unset(b,0) }', 'cannot unset an empty buffer'],
			['export f = () { b = Array<Row>(3); b >> length >> out; unset(b,0) }', 'cannot unset an empty buffer'],
			['read = (i:Int32,b:Buffer<Row>) { i >> out }; export f = () { b = Array<Row>(3); read(1,b); unset(b,0) }', 'cannot unset an empty buffer'],
			['export f = () { b = Array<Row>(3); capacity(b) >> out; unset(b,0) }', 'cannot unset an empty buffer'],
			['export f = (r: own Row) { b = Array<Row>(3); set(b,0,r); unset(b,1) }', 'less than buffer length'],
			['export f = () { b = Array<Row>(3); unset(b,0) }', 'cannot unset an empty buffer'],
			['export f = (b: var Buffer<Row>, k: own Row) { v = get(b,0); set(b,0,k); use(v.handle) }', 'used after move'],
			['export f = (b: var Buffer<NativeHandle>, k: own NativeHandle) { get(b,0) >> { set(b,0,k); use($); done } }', 'used after move'],
			['export f = (b: Buffer<Row>): own NativeHandle { get(b,0).handle }', 'cannot move borrowed'],
			['export f = (b: var Buffer<Row>) { set(b,0,get(b,0)) }', 'overlaps'],
			['put = <T>(b: var Buffer<T>, t: T) { set(b,0,t) }; export f = (h: own NativeHandle) { b = Buffer<NativeHandle>(1); put(b,h) }', 'cannot move borrowed'],
			['export f = (p: Row | Bool,b: var Buffer<Row>) { p >> Row { set(b,0,$) } | Bool { 1 >> out } }', 'cannot move borrowed'],
			['export f = (): own Row { [handle = [fake = 0],key = 1,mask = 2] }', 'not assignable'],
			['export f = (): own NativeHandle { 1 >> out; next [fake = 1] }', 'not assignable'],
			['export f = (b: Buffer<Row>) { length(get(b,0).handle) >> out }', 'cannot inspect'],
			['export f = (b: Buffer<Row>) { get(b,0).handle >> out }', 'cannot inspect'],
			['export f = (b: Buffer<Row>) { get(b,0).handle.0 >> out }', 'cannot inspect'],
		] as const) {
			const errors = compile(source);
			a.assert(errors.some(error => error.includes(expected)), source + ': ' + errors.join('; '));
		}
	});

	s.test('NativeHandle ownership follows union dispatch arms', (a: TestApi) => {
		const program = Program();
		const compile = (body: string) => program.compile(`type Named = [h: NativeHandle, name: String];
export sink = (h: own NativeHandle): Int32 { 1 };
export probe = (h: NativeHandle): Int32 { 1 };
export f = (v: NativeHandle | Bool, h: own NativeHandle, p: own Named): Int32 { ${body} };
main { }`).errors.map(error => error.message);
		for (const [body, expected] of [
			['v >> NativeHandle { sink($) } | Bool { 0 }', 'cannot move borrowed'],
			['v >> NativeHandle { Int32($) } | Bool { 0 }', 'opaque'],
			['v >> NativeHandle { sink(h) } | Bool { 0 } >> { probe(h) + $ }', 'used after move'],
			['x = v >> NativeHandle { p.name } | Bool { false }; n = x >> String { 0 } | Bool { sink(h) }; next probe(h) + n', 'used after move'],
			['v >> NativeHandle { sink(h) } | Bool { false } >> (x: Int32 | Bool) { x } >> Int32 { probe(h) } | Bool { 0 }', 'used after move'],
			['n = v >> NativeHandle { sink(h) } | Bool { 0 }; next probe(h) + n', 'used after move'],
		] as const) {
			const errors = compile(body);
			a.assert(errors.some(message => message.includes(expected)), body + ': ' + errors.join('; '));
		}
		a.equalValues(compile('1 >> { 2 >> { probe(h) } }'), []);
		a.equalValues(compile('v >> NativeHandle { sink(h) } | Bool { false } >> (x: Int32 | Bool) { x } | String { false } >> Int32 { 0 } | Bool { probe(h) }'), []);
		a.equalValues(compile('(probe(h) > 0 ? v : false) >> (x: NativeHandle | Bool) { x >> NativeHandle { probe($) } | Bool { 0 } } | String { 0 }'), []);
		for (const stage of ['(x: Int32 | Bool) { x }', '{ $ }', '(x: Int32 | Bool) { y = x; next y }'])
			a.equalValues(compile(`v >> NativeHandle { sink(h) } | Bool { false } >> ${stage} >> Int32 { 0 } | Bool { probe(h) }`), []);
		a.equalValues(compile('v >> NativeHandle { sink(h) } | Bool { false } >> Int32 { 0 } | Bool { probe(h) }'), []);
		a.equalValues(compile('v >> NativeHandle { sink(h) } | Bool { sink(h) }'), []);
		a.equalValues(compile('v >> NativeHandle { probe($) } | Bool { $ ? 1 : 0 }'), []);
	});

	s.test('NativeHandle keeps whole owners distinct from field and call borrows', (a: TestApi) => {
		const program = Program();
		const prelude = `type Pair = [reader: NativeHandle, writer: NativeHandle];
export use = (h: NativeHandle) { done };
export sink = (p: own Pair) { done };
export pass = (p: own Pair): own Pair { p };
export probe = (h: NativeHandle): Int32 { 1 };
external pickh: (a: NativeHandle, b: NativeHandle): NativeHandle;
external make: (): own Pair;
`;
		const compile = (source: string) => program.compile(prelude + source + '; main { }').errors.map(e => e.message);
		const valid = [
			'export f = (p: own Pair): own Pair { q = pass(p); use(q.reader); next pass(q) }',
			'export f = (p: Pair) { h = p.reader; use(h); use(h); use(p.writer) }',
			'export f = (p: Pair,q: Pair) { h = (p.reader,q.writer) -> pickh(); use(h) }',
			'joiner = (x: Int32,q: own Pair): Int32 { x }; export f = (p: own Pair) { (probe(p.reader),pass(p)) -> joiner() }',
			'export f = (p: Pair) { h = p.reader -> use() -> use(); use(h); p.writer >> { use($) } }',
			'export f = (p: own Pair,q: Pair) { h = pickh(p.reader,q.writer); use(h); sink(p) }',
			'export f = (p: own Pair,b: Bool) { b ? sink(p) : sink(p) }',
			'export f = (b: Bool): own Pair { (b ? 1 : 2) >> (i: Int32): own Pair { make() } }',
			'export f = (p: Pair,q: Pair,b: Bool): Int32 { (b ? p : q) >> (v: Pair): Int32 { 1 } }',
			'export f = (p: own Pair,b: Bool) { 1 >> (i: Int32) { b ? 1 : 2 } >> (j: Int32) { sink(p) } }',
			'export f = (p: own Pair,b: Bool) { 1 >> (i: Int32) { b ? (1,2) : (3,4) } >> (j: Int32) { sink(p); break } }',
			'export f = (p: own Pair) { p >> (x: own Pair): own Pair { x } >> (y: own Pair) { sink(y) } }',
			'export f = (p: own Pair) { loop >> (i: Int32) { sink(p); break } }',
			'export f = () { loop >> (i: Int32) { p = make(); sink(p); i > 0 ? break } }',
			'export f = () { { next 1; next 2 } >> (i: Int32) { p = make(); sink(p) } }',
			'export f = () { { next 1; next 2 } >> (i: Int32): own Pair { make() } >> (p: own Pair) { sink(p) } }',
			'joiner = (x: Int32, q: own Pair) { done }; export f = (p: own Pair) { joiner(probe(p.reader), p) }',
			'rec = <T>(x: T,n: Int32): Void { n > 0 ? rec(x,n - 1) : done }; export f = (p: Pair) { rec(p.reader,2) }',
			'rec = <T>(x: own T,n: Int32): own T { n > 0 ? rec(x,n - 1) : x }; export f = (p: own Pair) { sink(rec(p,2)) }',
			'export f = (s: String): String { s }',
			'readBoth = (first: NativeHandle, second: NativeHandle = first) { use(first); use(second) }; export f = (p: Pair) { readBoth(p.reader) }',
			'export f = (p: Pair) { p >> (reader: NativeHandle,writer: NativeHandle) { use(reader); use(writer) } }',
			'export f = (p: own Pair) { p >> pickh >> { use($); done }; sink(p) }',
			'type Named = [h: NativeHandle,name: String]; consumeBoth = (s: Int32,p: own Named) { done }; export f = (p: own Named) { consumeBoth(length(p.name),p) }',
		] as const;
		for (const source of valid) {
			const errors = compile(source);
			a.assert(!errors.length, source + ': ' + errors.join('; '));
		}
		const invalid = [
			['export f = () { use(NativeHandle()) }', 'opaque'],
			['export f = (p: own Pair,q: own Pair) { h = (p.reader,q.writer) -> pickh(); sink(q); use(h) }', 'used after move'],
			['joiner = (q: own Pair,x: Int32): Int32 { x }; export f = (p: own Pair) { (pass(p),probe(p.reader)) -> joiner() }', 'used after move'],
			['export f = (b: Bool): Pair { (b ? 1 : 2) >> (i: Int32): own Pair { make() } }', 'explicit own result required'],
			['export f = () { use([x=1]) }', 'not assignable'],
			['export f = (p: Pair) { Int32(p.reader) }', 'opaque'],
			['export f = (p: Pair) { p.reader.0 }', 'cannot inspect'],
			['export f = (p: Pair) { p.reader == p.writer }', 'opaque'],
			['export f = (p: Pair) { p.reader >> { use($); done }; sink(p) }', 'cannot move borrowed'],
			['export f = (p: Pair) { sink(p) }', 'cannot move borrowed'],
			['export f = (p: own Pair) { q = p; sink(q) }', 'cannot move borrowed'],
			['export f = (p: own Pair): own NativeHandle { p.reader }', 'cannot move borrowed'],
			['export f = (p: Pair) { p.reader }', 'cannot return a borrowed'],
			['export f = (p: Pair) { p.reader -> use() }', 'cannot return a borrowed'],
			['export f = (p: Pair) { a = { use(p.reader) }; a() }', 'cannot capture'],
			['export f = (p: Pair) { q = p; q = p; use(q.reader) }', 'Cannot reassign'],
			['export f = (p: own Pair) { pass(p); done }', 'not consumed'],
			['export f = (p: own Pair) { h = p.reader; q = pass(p); use(h); sink(q) }', 'used after move'],
			['export f = (p: own Pair,b: Bool) { b ? sink(p) : use(p.reader); use(p.writer) }', 'used after move'],
			['export f = (p: own Pair,q: own Pair,b: Bool) { h = b ? p.reader : q.writer; sink(q); use(h) }', 'used after move'],
			['export f = (p: own Pair,q: own Pair) { h = pickh(p.reader,q.reader); sink(p); use(h) }', 'used after move'],
			['export f = (p: own Pair,q: own Pair) { h = pickh(p.reader,q.reader); sink(q); use(h) }', 'used after move'],
			['export f = (p: own Pair) { loop >> (i: Int32) { sink(p); i > 1 ? break } }', 'used after move'],
			['export f = (p: own Pair) { loop >> (i: Int32) { sink(p); break }; use(p.reader) }', 'used after move'],
			['external unknown: (): NativeHandle; export f = () { use(unknown()) }', 'unknown NativeHandle borrow'],
			['joiner = (h: NativeHandle, q: own Pair) { done }; export f = (p: own Pair) { joiner(p.reader,p) }', 'conflicting move'],
			['joiner = (q: own Pair, x: Int32) { done }; export f = (p: own Pair) { joiner(pass(p),probe(p.reader)) }', 'used after move'],
			['rec = <T>(x: T,n: Int32): T { n > 0 ? rec(x,n - 1) : x }; export f = (p: Pair) { use(rec(p.reader,2)) }', 'cannot return a borrowed'],
			['stash = <T>(x: T) { [value = x] }; export f = (p: Pair) { h = stash(p.reader); use(h.value) }', 'cannot store'],
			['export f = (p: own Pair) { p.reader >> { sink(p); use($); done } }', 'used after move'],
			['export f = (p: own Pair,b: Bool) { 1 >> (i: Int32) { b ? (1,2) : (3,4) } >> (j: Int32) { sink(p) } }', 'used after move'],
			['export f = (p: own Pair,b: Bool) { (b ? (1,2) : (3,4)) >> (j: Int32) { sink(p) } }', 'used after move'],
			['export f = (p: own Pair) { { next 1; next 2 } >> (i: Int32) { sink(p) } }', 'used after move'],
			['export f = (p: own Pair) { p >> (reader: NativeHandle, writer: own NativeHandle) { use(reader) } }', 'cannot move borrowed'],
			['eat = (reader: NativeHandle, writer: own NativeHandle): Void { done }; export f = (p: own Pair) { p >> eat }', 'cannot move borrowed'],
			['type Named = [h: NativeHandle, name: String]; drain = (p: own Named) { done }; export f = (p: own Named) { s = p.name; drain(p); length(s) >> out }', 'used after move'],
			['twice = (): {Int32,Int32} { next 1; next 2 }; export f = (p: own Pair) { twice() >> (i: Int32) { sink(p) } }', 'used after move'],
			['rec = <T>(x: T,n: Int32) { h = [value = x]; n > 0 ? rec(h.value,n - 1) : done }; export f = (p: Pair) { rec(p.reader,2) }', 'cannot store'],
			['export f = (p: own Pair) { p >> pickh >> { sink(p); use($); done } }', 'used after move'],
			['type Named = [h: NativeHandle,name: String]; consumeBoth = (s: String,p: own Named) { done }; export f = (p: own Named) { s = p.name; consumeBoth(s,p) }', 'conflicting move'],
			['type Named = [h: NativeHandle,name: String]; consumeBoth = (s: String,p: own Named) { done }; export f = (p: own Named) { consumeBoth(p.name,p) }', 'conflicting move'],
		] as const;
		for (const [source, expected] of invalid) {
			const errors = compile(source);
			a.assert(errors.some(message => message.includes(expected)), source + ': ' + errors.join('; '));
		}
		a.equalValues(compile(valid[0]), []);
	});

	s.test('non-copy fields keep their owner across inline stages without becoming opaque', (a: TestApi) => {
		const program = Program();
		const compile = (body: string) => program.compile(`type Named = [h: NativeHandle, name: String];
export drain = (p: own Named) { done };
export consumeBoth = (s: String, p: own Named) { done };
export f = (p: own Named, q: own Named, b: Bool) { ${body} };
main { }`).errors.map(error => error.message);
		for (const source of [
			'1 >> (i: Int32) { next (b ? p.name); drain(p); length(p.name) >> out; done } >> { break }',
			'1 >> (i: Int32): String { p.name } >> { drain(p); length($) >> out; done }',
			'1 >> (i: Int32): String { next p.name; done } >> { drain(p); length($) >> out; done }',
			'1 >> (i: Int32): String { next p.name; length(p.name) >> out; done } >> { drain(p); done }',
			'q.name >> (s: String): String { p.name } >> { drain(p); length($) >> out; done }',
			'1 >> (i: Int32): String { b ? p.name : q.name } >> { drain(q); length($) >> out; done }',
			'p.name >> { drain(p); length($) >> out; done }',
			'p.name >> (s: String) { drain(p); length(s) >> out }',
			'p >> { s = $.name; drain(p); length(s) >> out; done }',
			's = p.name; s >> { drain(p); length($) >> out; done }',
		]) a.assert(compile(source).some(message => message.includes('used after move')), source);
		for (const source of [
			'1 >> (i: Int32): String { p.name } >> { consumeBoth($,p); done }',
			'p >> { consumeBoth($.name,p); done }',
			'p.name >> { consumeBoth($,p); done }',
			'p.name >> { s = $; consumeBoth(s,p); done }',
		]) a.assert(compile(source).some(message => message.includes('conflicting move')), source);
		a.equalValues(compile('1 >> (i: Int32) { next (b ? p.name); drain(p); done } >> { drain(p); break }'), []);
		a.equalValues(compile('1 >> (i: Int32): String { next p.name; drain(p); done } >> { length($) >> out }'), []);
		a.equalValues(compile('1 >> (i: Int32): String { next p.name; length(p.name) >> out; done } >> { drain(p); break }'), []);
		a.equalValues(compile('q.name >> (s: String): String { p.name } >> { drain(q); length($) >> out; done }'), []);
		a.equalValues(compile('1 >> (i: Int32): String { p.name } >> { length($) >> out }; drain(p)'), []);
		a.equalValues(compile('p.name >> { length($) >> out }; drain(p)'), []);
		a.equalValues(compile("p.name >> { ($ == 'yes') >> out }; drain(p)"), []);
		a.equalValues(compile('p >> { s = $.name; length(s) >> out; done }; drain(p)'), []);
	});

	s.test('call binding agrees across named mutable and intrinsic generic calls', (a: TestApi) => {
		const sources = [
			`main { a = Buffer<Int32>(1); b = Array<Int32>(1); transfer(destination = b, source = a) >> length >> out }`,
			`main { a = Buffer<Int32>(1); b = Array<Int32>(1); transfer([a, b]) >> length >> out }`,
			`choose = (left: var Buffer<Int32>, right: var Buffer<Int32>): var Buffer<Int32> { left };
main { a = Buffer<Int32>(1); b = Buffer<Int32>(2); choose(right = b, left = a) >> length >> out }`,
		];
		for (const source of sources)
			for (const debug of [false, true]) {
				const program = Program({ debug });
				for (let attempt = 0; attempt < 2; attempt++) {
					const compiled = program.compile(source);
					a.equalValues(compiled.errors.map(error => error.message), []);
					a.assert(compiled.bytes);
					const output: string[] = [];
					a.equal(runWasm(compiled.bytes, value => output.push(value)).exitCode, 0);
					a.equalValues(output, ['1']);
				}
			}
	});

	s.test('call validation rejects invalid bindings before lowering and supports retry', (a: TestApi) => {
		const cases = [
			['sub(a = 1, a = 2)', 'duplicate argument'],
			['sub(a = 1, unknown = 2)', 'unknown argument'],
			['sub(a = a, b = 2)', 'self-shadowing'],
			['sub(a = 1)', 'missing argument'],
			['sub(1, b = 2)', 'cannot mix positional and named'],
			['sub(1, 2, 3)', 'too many arguments'],
		] as const;
		const program = Program();
		for (const [call, diagnostic] of cases) {
			const parsed = program.parse(`sub = (a: Int32, b: Int32): Int32 { a - b }; main { ${call} >> out }`);
			checker(parsed).run();
			a.assert(parsed.errors.some(error => error.message.includes(diagnostic)));
			const valid = program.compile(`sub = (a: Int32, b: Int32): Int32 { a - b }; main { sub(b = 2, a = 1) >> out }`);
			a.equalValues(valid.errors, []);
			a.assert(valid.bytes);
		}
	});

	s.test('bare pipe stages reject incompatible input counts before lowering and allow retry', (a: TestApi) => {
		const program = Program();
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			const binary = '(x: Int32, y: Int32): Int32 { x + y }';
			const missing = 'no match: missing argument for parameter "y"';
			for (const [fn, input, message] of [
				['(): Int32 { 42 }', '1', 'too many arguments'],
				[binary, '1', missing],
				[binary, '[x = 1]', missing],
				['(x: Int32, y: Int32 = 2): Int32 { x + y } | (b: Bool): Int32 { b ? 1 : 0 }', '1', 'No matching overload — expected 2 argument(s)'],
				[`${binary} | (a: Bool, b: Int32, c: Int32, d: Int32): Int32 { b + c + d }`, '[1, 2, 3]', 'too many arguments'],
				['(a: Int32, b: Int32, c: Int32): Int32 { c } | (x, y: Bool): Int32 { y ? 1 : 0 }', '[1, 2]', 'no match: missing argument for parameter "c"'],
				[`${binary} | (b: Bool): Int32 { b ? 1 : 0 }`, '1', missing],
				[`${binary} | (b: Bool): Int32 { 1 } | (s: String): Int32 { 2 }`, '1', missing],
				[`${binary} | (b: Bool, y: Int32): Int32 { b ? y : 0 }`, '1', missing],
			] as const) {
				const source = `f = ${fn}; main { ${input} >> f >> out }`;
				const bad = program.compile(source, { target });
				a.equalValues(bad.errors.map(e => e.message), [message]);
				const error = bad.errors[0];
				a.assert(error);
				a.equal(error.position.source, source);
				a.equal(error.position.start, source.lastIndexOf('f'));
				a.equal(bad.bytes, undefined);
				a.equal(bad.ir, undefined);

				const valid = program.compile('f = (x: Int32): Int32 { x }; main { 1 >> f >> out }', { target });
				a.equalValues(valid.errors, []);
				if (target === 'wasm') {
					a.assert(valid.bytes);
					const output: string[] = [];
					a.equal(runWasm(valid.bytes, value => output.push(value)).exitCode, 0);
					a.equalValues(output, ['1']);
				} else a.assert(valid.ir);
			}
		}
	});

	s.test('stored data blocks bind like literals and bare pipes', (a: TestApi) => {
		const program = Program();
		const use = 'use = (a: Int32, b: Int32) { a + b >> out };';
		for (const [fields, message] of [
			['a = 1', 'missing argument for parameter "b"'],
			['a = 1, b = true', 'not assignable'],
		] as const) {
			const bad = program.compile(`${use} main { o = [${fields}]; use(o) }`);
			a.assert(bad.errors.some(e => e.message.includes(message)));
			a.equal(bad.bytes, undefined);
		}
		const result = program.compile(`${use}
			sub = (a: Int32, b: Int32): Int32 { a - b };
			read = (r: [a: Int32, b: Int32]): Int32 { r.b };
			type Box<T> = [x: T, y: Int32];
			unbox = <T>(b: Box<T>, n: Int32 = 0): T { b.x };
			nested = <T>(r: [b: Box<T>, z: Int32], n: Int32 = 0): T { r.b.x };
			offset = (r: [a: Int32, b: Int32], n: Int32 = 6): Int32 { r.a + n };
			pick = (a: Int32, b: Int32): Int32 { a + b } | (r: [a: Int32, b: Int32]): Int32 { r.a };
			main {
				o = [a = 1, b = 2]; use([a = 1, b = 2]); use(o); o >> use;
				read(o) >> out; pick(o) >> out; offset(o) >> out;
				box: Box<Int32> = [x = 9, y = 2]; unbox(box) >> out;
				wrapped = [b = box, z = 3]; nested(wrapped) >> out;
				r = [b = 2, a = 5]; sub([b = 2, a = 5]) >> out; sub(r) >> out; r >> sub >> out;
				t = [7, 3]; sub([7, 3]) >> out; sub(t) >> out; t >> sub >> out; pick(t) >> out
			}`);
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		const output: string[] = [];
		a.equal(runWasm(result.bytes, value => output.push(value)).exitCode, 0);
		a.equalValues(output, ['3', '3', '3', '2', '1', '7', '9', '9', '3', '3', '3', '4', '4', '4', '10']);
	});

	s.test('bare pipe stages check record field types and allow retry', (a: TestApi) => {
		const program = Program();
		const f = 'f = (x: Int32, y: Int32): Int32 { x - y };';
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			for (const [input, type] of [
				['[1, 2.5]', 'Float64'],
				['[y = true, x = 1]', 'Bool'],
				['r = [1, true]; r', 'Bool'],
			] as const) {
				const source = `${f} main { ${input} >> f >> out }`;
				const bad = program.compile(source, { target });
				a.equalValues(bad.errors.map(e => e.message), [
					`Argument of type "${type}" is not assignable to parameter of type "Int32".`,
				]);
				a.equal(bad.errors[0]?.position.source, source);
				a.equal(bad.errors[0]?.position.start, source.lastIndexOf('f'));
				a.equal(bad.bytes, undefined);
				a.equal(bad.ir, undefined);
			}

			const valid = program.compile(`${f} main { [y = 2, x = 5] >> f >> out }`, { target });
			a.equalValues(valid.errors, []);
			if (target === 'wasm') {
				a.assert(valid.bytes);
				a.ok(WebAssembly.validate(valid.bytes));
				const output: string[] = [];
				a.equal(runWasm(valid.bytes, value => output.push(value)).exitCode, 0);
				a.equalValues(output, ['3']);
			} else a.assert(valid.ir);

			const mixed = program.compile('g = (x: Int32, y: Bool): Int32 { y ? x : 0 }; main { [y = true, x = 3] >> g >> out }', { target });
			a.equalValues(mixed.errors, []);
		}
	});

	s.test('bare pipe field checks use concrete types and allow valid trailing defaults', (a: TestApi) => {
		const program = Program();
		for (const wrap of [
			'f = (x: Int32, y: Int32): Int32 { x - y }; wrap = <T>(v: T) { [v, 1] >> f >> out };',
			'f = <U>(x: U, y: Int32): Int32 { y }; wrap = <T>(v: T) { [1, v] >> f >> out };',
		]) {
			for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
				const bad = program.compile(`${wrap} main { wrap(true) }`, { target });
				a.equalValues(bad.errors.map(e => e.message), [
					'Argument of type "Bool" is not assignable to parameter of type "Int32".',
				]);
				a.equalValues(program.compile(`${wrap} main { wrap(2) }`, { target }).errors, []);
			}
		}
		const stored = program.compile('f = (x: Int32, y: Int32, z: Int32 = 3): Int32 { x + y + z }; main { r = [1, 2]; r >> f >> out }');
		a.equalValues(stored.errors, []);
	});

	s.test('bare pipe overloads consume the full stored or returned tuple', (a: TestApi) => {
		const program = Program();
		const f = 'f = (x: Bool, y: Int32): Int32 { y } | (x: Int32, y: Int32, z: Int32): Int32 { z };';
		const source = `${f}
g = (x: Int64, y: Int32): Int32 { y } | (x: Int32, y: Int32, z: Int32): Int32 { z };
make = () { 9 >> out; next [3, 4, 5] };
main { v = [1, 2, 8]; v >> f >> out; make() >> g >> out; w = [3, 7]; w >> min >> out }`;
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			const bad = program.compile(`${f} main { v = [1, 2, 3, 4]; v >> f >> out }`, { target });
			a.assert(bad.errors.some(error => error.message.includes('too many arguments')));
			a.equal(bad.bytes, undefined);
			a.equal(bad.ir, undefined);
			const result = program.compile(source, { target });
			a.equalValues(result.errors, []);
			if (target === 'wasm') {
				a.assert(result.bytes);
				const output: string[] = [];
				a.equal(runWasm(result.bytes, value => output.push(value)).exitCode, 0);
				a.equalValues(output, ['8', '9', '5', '3']);
			} else {
				a.assert(result.ir);
				a.equal(result.ir.match(/call i32 @gb\.fn\.\d+\(i32 %\w+(, i32 %\w+){2}\)/g)?.length, 2);
				a.assert(result.ir.includes('call i32 @llvm.smin.i32('));
				a.equal(result.ir.match(/ret i32 %arg2\b/g)?.length, 2);
				a.equal(result.ir.match(/call ptr @gb\.fn\.\d+\(\)/g)?.length, 1);
			}
		}
	});

	s.test('tuple pipes reject type-incompatible equal-arity overloads before lowering and allow retry', (a: TestApi) => {
		const program = Program();
		const source = (tuple: string) =>
			`f = (x: Bool, y: Int32): Int32 { y } | (x: Int32, y: Bool): Int32 { x }; main { v = ${tuple}; v >> f >> out }`;
		const invalid = source('[1,2]');
		const checkErrors = (errors: readonly CompilerError[]) => {
			a.equalValues(errors.map(e => e.message), ['No matching overload for this pipeline stage']);
			a.equal(errors[0]?.position.start, invalid.lastIndexOf('f'));
		};
		const parsed = program.parse(invalid);
		checker(parsed).run();
		checkErrors(parsed.errors);
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			const bad = program.compile(invalid, { target });
			checkErrors(bad.errors);
			a.equal(bad.bytes, undefined);
			a.equal(bad.ir, undefined);
			for (const [tuple, expected, call] of [
				['[true,2]', '2', /call i32 @gb\.fn\.\d+\(i1 %\w+, i32 %\w+\)/],
				['[1,true]', '1', /call i32 @gb\.fn\.\d+\(i32 %\w+, i1 %\w+\)/],
			] as const) {
				const result = program.compile(source(tuple), { target });
				a.equalValues(result.errors, []);
				if (target === 'wasm') {
					a.assert(result.bytes);
					const output: string[] = [];
					a.equal(runWasm(result.bytes, value => output.push(value)).exitCode, 0);
					a.equalValues(output, [expected]);
				} else {
					a.assert(result.ir && call.test(result.ir));
				}
			}
		}
	});

	s.test('direct Wasm widens tuple fields for the selected pipe overload', (a: TestApi) => {
		const result = Program().compile(`f = (x: Int32, y: Int32, z: Int32): Int32 { x - y + z } | (x: Int64, y: Int32): Int32 { y };
g = (x: Int64): Int64 { x } | (x: Int32, y: Int64): Int64 { y - x };
h = (x: Int32, y: Int32, z: Int32): Int32 { z } | (x: Int64, y: Int32 | Bool): Int32 { 1 };
main { [5,2] >> f >> out; v = [5,2]; v >> f >> out; [3,-5] >> g >> out; v >> h >> out }`, { target: 'wasm' });
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		const output: string[] = [];
		a.equal(runWasm(result.bytes, value => output.push(value)).exitCode, 0);
		a.equalValues(output, ['2', '2', '-8', '1']);
	});

	s.test('tuple pipes widen supplied fields before applying overload defaults', (a: TestApi) => {
		const program = Program();
		const f = 'f = (x: Bool, y: Int32): Int32 { y } | (x: Int64, y: Int32, z: Int32 = 8): Int32 { y + z };';
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			for (const source of [
				`${f.replace('= 8', '= true')} main { v = [5,2]; v >> f >> out }`,
				`${f} main { v = [5,true]; v >> f >> out }`,
			]) {
				const bad = program.compile(source, { target });
				a.assert(bad.errors.length > 0);
				a.equal(bad.bytes, undefined);
				a.equal(bad.ir, undefined);
			}
			const result = program.compile(`${f} make = () { [5,2] };
main { [5,2] >> f >> out; v = [5,2]; v >> f >> out; make() >> f >> out }`, { target });
			a.equalValues(result.errors, []);
			if (target === 'wasm') {
				a.assert(result.bytes);
				const output: string[] = [];
				a.equal(runWasm(result.bytes, value => output.push(value)).exitCode, 0);
				a.equalValues(output, ['10', '10', '10']);
			} else {
				a.equal(result.ir?.match(/call i32 @gb\.fn\.\d+\(i64 %\w+, i32 (?:2|%\w+), i32 8\)/g)?.length, 3);
			}
		}
	});

	s.test('overloaded tuple pipes bind trailing defaults only when needed', (a: TestApi) => {
		const program = Program();
		const f = 'f = (x: Bool, y: Int32): Int32 { y } | (x: Int32, y: Int32, z: Int32 = 8): Int32 { x - y + z };';
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			const result = program.compile(`${f} make = () { [5,2] };
main { [5,2] >> f >> out; v = [5,2]; v >> f >> out; make() >> f >> out; [5,2,4] >> f >> out }`, { target });
			a.equalValues(result.errors, []);
			if (target === 'wasm') {
				a.assert(result.bytes);
				const output: string[] = [];
				a.equal(runWasm(result.bytes, value => output.push(value)).exitCode, 0);
				a.equalValues(output, ['11', '11', '11', '7']);
			} else {
				a.assert(result.ir);
				const calls = result.ir.matchAll(/call i32 @gb\.fn\.(\d+)\(i32 (?:5|%\w+), i32 (?:2|%\w+), i32 (\d+)\)/g);
				const operands = Array.from(calls, match => [match[1], match[2]]);
				a.equalValues(operands, ['8', '8', '8', '4'].map(value => [operands[0]?.[0], value]));
			}
			for (const [source, message] of [
				[`${f} main { [5] >> f >> out }`, 'missing argument for parameter "y"'],
				[`${f.replace('= 8', '= true')} main { v = [5,2]; v >> f >> out }`, 'Argument of type "Bool" is not assignable'],
			] as const) {
				const bad = program.compile(source, { target });
				a.assert(bad.errors.some(error => error.message.includes(message)));
				a.equal(bad.bytes, undefined);
				a.equal(bad.ir, undefined);
			}
		}
	});

	s.test('stored projections check reordered typed initializers by label', (a: TestApi) => {
		const program = Program();
		const source = (fields: string) => `type Range = [s:String,start:Int32,end:Int32];
main { r:Range = [s='abc',${fields}]; slice(r) >> out }`;
		const bad = program.compile(source('end=1,start=2'));
		a.equalValues(bad.errors.map(e => e.message), ['slice start must not exceed end']);
		a.equal(bad.bytes, undefined);
		const result = program.compile(source('end=2,start=1'));
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		const output: string[] = [];
		a.equal(runWasm(result.bytes, value => output.push(value)).exitCode, 0);
		a.equalValues(output, ['b']);
	});

	s.test('stored record constructors prefer an intact argument over spreading', (a: TestApi) => {
		for (const extra of ['', ', n:Int32=0']) {
			const result = Program().compile(`extend Int32 (a:Int32,b:Int32):Int32 { a + b };
extend Int32 (r:[a:Int32,b:Int32]${extra}):Int32 { 42 };
main { o = [a=1,b=2]; Int32(o) >> out; t = [5,2]; Int32(t) >> out }`);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
			const output: string[] = [];
			a.equal(runWasm(result.bytes, value => output.push(value)).exitCode, 0);
			a.equalValues(output, ['42', '7']);
		}
	});

	s.test('intact record constructors retain declaration order with defaults', (a: TestApi) => {
		const result = Program().compile(`extend Int32 (r:[a:Int32,b:Int32], n:Int32=0):Int32 { 42 };
extend Int32 (r:[a:Int32,b:Int32]):Int32 { 7 };
main { o = [a=1,b=2]; Int32(o) >> out }`);
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		const output: string[] = [];
		a.equal(runWasm(result.bytes, value => output.push(value)).exitCode, 0);
		a.equalValues(output, ['42']);
	});

	s.test('stored tuple calls preserve unary arms and prefer exact arity over defaults', (a: TestApi) => {
		const result = Program().compile(`f = (a: Int32, b: Int32): Int32 { a + b } | (r): Int32 { 42 };
g = (x: Int32, y: Int32, z: Int32 = 8): Int32 { z } | (x: Int64, y: Int32): Int32 { y };
main { v = [5,2]; f(v) >> out; v >> f >> out; g(v) >> out; v >> g >> out }`);
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		const output: string[] = [];
		a.equal(runWasm(result.bytes, value => output.push(value)).exitCode, 0);
		a.equalValues(output, ['42', '42', '2', '2']);
	});

	s.test('overloaded tuple pipes prefer unary and exact arms to trailing defaults', (a: TestApi) => {
		const result = Program().compile(`f = (x: Int32, y: Int32, z: Int32 = 8): Int32 { z } | (v: [Int32, Int32]): Int32 { 42 };
g = (x: Int64, y: Int32, z: Int32 = 8): Int32 { z } | (x: Int32, y: Int32): Int32 { x - y };
main { [5,2] >> f >> out; v = [5,2]; v >> f >> out; [5,2] >> g >> out; v >> g >> out }`);
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		const output: string[] = [];
		a.equal(runWasm(result.bytes, value => output.push(value)).exitCode, 0);
		a.equalValues(output, ['42', '42', '3', '3']);
	});

	s.test('bare pipe stages check only consumed defaults before lowering', (a: TestApi) => {
		const program = Program();
		const source = (fallback: string, input: string) =>
			`${fallback === "g(true)" ? "g = (n: Int32): Int32 { n }; " : ""}f = (x: Int32, y: Int32 = ${fallback}): Int32 { y }; main { ${input} >> f >> out }`;
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			for (const [fallback, type] of [['1.5', 'Float64'], ['true', 'Bool'], ['g(true)', 'Bool']] as const) {
				for (const input of ['1', 'v = [1]; v']) {
					const bad = program.compile(source(fallback, input), { target });
					a.equalValues(bad.errors.map(e => e.message), [
						`Argument of type "${type}" is not assignable to parameter of type "Int32".`,
					]);
					a.equal(bad.bytes, undefined);
					a.equal(bad.ir, undefined);
					for (const valid of [source('x + 1', input), source(fallback, 'v = [1, 2]; v')]) {
						const result = program.compile(valid, { target });
						a.equalValues(result.errors, []);
						if (target === 'wasm') {
							a.assert(result.bytes);
							const output: string[] = [];
							a.equal(runWasm(result.bytes, value => output.push(value)).exitCode, 0);
							a.equalValues(output, ['2']);
						} else a.assert(result.ir);
					}
				}
			}
		}
	});

	s.test('overloaded tuple defaults preserve widening of supplied arguments', (a: TestApi) => {
		const program = Program();
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			const result = program.compile(`f = (x: Bool, y: Int32): Int32 { y } | (x: Int64, y: Int32 = 8): Int32 { y };
main { n = 5; [n,void] >> f >> out; v = [n,void]; v >> f >> out }`, { target });
			a.equalValues(result.errors, []);
			if (target === 'wasm') {
				a.assert(result.bytes);
				const output: string[] = [];
				a.equal(runWasm(result.bytes, value => output.push(value)).exitCode, 0);
				a.equalValues(output, ['8', '8']);
			} else {
				a.assert(result.ir);
				a.equal(result.ir.match(/call i32 @gb\.fn\.\d+\(i64 [^,]+, i32 8\)/g)?.length, 2);
			}
		}
	});

	s.test('overloaded tuple pipes bind explicit void slots before lowering', (a: TestApi) => {
		const program = Program();
		const source = (fallback: string, value = 'void') =>
			`f = (x: Bool, y: Int32): Int32 { y } | (x: Int32, y: Int32${fallback}): Int32 { x - y };
g = (x: Bool, y: Int32, z: Int32): Int32 { y } | (x: Int32, y: Int32 = 3, z: Int32): Int32 { x - y + z };
make = () { 6 >> out; next [5,${value}] };
main { [5,${value}] >> f >> out; v = [5,${value}]; v >> f >> out; make() >> f >> out; [1,void,9] >> g >> out }`;
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			for (const [fallback, message] of [['', 'No matching overload'], [' = true', 'Argument of type "Bool" is not assignable']] as const) {
				const bad = program.compile(source(fallback), { target });
				a.assert(bad.errors.some(error => error.message.includes(message)));
				a.equal(bad.bytes, undefined);
				a.equal(bad.ir, undefined);
			}
			for (const [code, expected] of [[source(' = 8'), '-3'], [source(' = true', '2'), '3']] as const) {
				const result = program.compile(code, { target });
				a.equalValues(result.errors, []);
				if (target === 'wasm') {
					a.assert(result.bytes);
					const output: string[] = [];
					a.equal(runWasm(result.bytes, value => output.push(value)).exitCode, 0);
					a.equalValues(output, [expected, expected, '6', expected, '7']);
				} else {
					a.assert(result.ir);
					if (expected === '-3') a.equal(result.ir.match(/call i32 @gb\.fn\.\d+\(i32 [^,]+, i32 8\)/g)?.length, 3);
				}
			}
		}
	});

	s.test('tuple pipes preserve explicit void default slots', (a: TestApi) => {
		const program = Program();
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			for (const input of ['[1, void, 9]', 'v = [1, void, 9]; v', 'make()']) {
				const source = (fallback: string, value = 'void') =>
					`f = (x: Int32, y: Int32${fallback}, z: Int32 = 4): Int32 { x - y + z };
${input === 'make()' ? 'make = () { 6 >> out; next [1, void, 9] };' : ''}
main { ${input} >> f >> out }`.replaceAll('void', value);
				for (const [fallback, type] of [['', 'Void'], [' = true', 'Bool']] as const) {
					const bad = program.compile(source(fallback), { target });
					a.equalValues(bad.errors.map(e => e.message), [
						`Argument of type "${type}" is not assignable to parameter of type "Int32".`,
					]);
					a.equal(bad.bytes, undefined);
					a.equal(bad.ir, undefined);
				}
				for (const [code, expected] of [[source(' = 3'), '7'], [source(' = true', '2'), '8']] as const) {
					const result = program.compile(code, { target });
					a.equalValues(result.errors, []);
					if (target === 'wasm') {
						a.assert(result.bytes);
						const output: string[] = [];
						a.equal(runWasm(result.bytes, value => output.push(value)).exitCode, 0);
						a.equalValues(output, input === 'make()' ? ['6', expected] : [expected]);
					} else {
						a.assert(result.ir);
						if (expected === '7') a.assert(/call i32 @gb\.fn\.\d+\(i32 [^,]+, i32 3, i32 [^)]+\)/.test(result.ir));
					}
				}
			}
		}
	});

	s.test('bare pipe stages apply trailing defaults to carried values', (a: TestApi) => {
		const program = Program();
		const source = `f = (x: Int32, y: Int32 = 7): Int32 { x + y };
g = (x: Int32, y: Int32, z: Int32 = x + y, w: Int32 = z + 1): Int32 { w };
make = () { 9 >> out; next [2, 3] };
main { v = [1]; v >> f >> out; [1] >> f >> out; r = [1, 2]; r >> g >> out; make() >> g >> out }`;
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			const bad = program.compile('f = (x: Int32, y: Int32): Int32 { x + y }; main { v = [1]; v >> f >> out }', { target });
			a.assert(bad.errors.some(error => error.message.includes('missing argument')));
			a.equal(bad.bytes, undefined);
			a.equal(bad.ir, undefined);
			const result = program.compile(source, { target });
			a.equalValues(result.errors, []);
			if (target === 'wasm') {
				a.assert(result.bytes);
				const output: string[] = [];
				a.equal(runWasm(result.bytes, value => output.push(value)).exitCode, 0);
				a.equalValues(output, ['8', '8', '4', '9', '6']);
			} else {
				a.assert(result.ir);
				a.equal(result.ir.match(/call i32 @gb\.fn\.\d+\(i32 1, i32 7\)/g)?.length, 2);
				a.equal(result.ir.match(/call i32 @gb\.fn\.\d+\(i32 %\w+(, i32 %\w+){3}\)/g)?.length, 2);
			}
		}
	});

	s.test('bare pipe defaults bind before multiple emissions and release borrowed temporaries', (a: TestApi) => {
		const program = Program();
		const bad = program.compile('f = (x: Int32, y: Int32 = 2, z: Int32 = 3): Int32 { x + y + z }; main { true >> f >> out }');
		a.assert(bad.errors.some(error => error.message.includes('not assignable')));
		a.equal(bad.bytes, undefined);
		const result = program.compile(`pair = (x: Int32, y: Int32 = 7): { Int32, Int32 } { next x; next y };
size = (x: Int32, b: Buffer<Int32> = Buffer<Int32>(1)): Int32 { x + length(b) };
sizes = (x: Int32, b: Buffer<Int32> = Buffer<Int32>(1)): { Int32, Int32 } { next x; next length(b) };
main { v = [1]; v >> pair >> out; v >> size >> out; v >> sizes >> out; v >> sizes >> out }`);
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		const output: string[] = [];
		const { exports: { main, memory } } = instantiateWasm(withAllocationProbe(result.bytes), value => output.push(value));
		a.assert(typeof main === 'function');
		main();
		a.equalValues(output, ['1', '7', '2', '1', '1', '1', '1']);
		const counters = new Uint32Array(memory.buffer, probeOffset, 4);
		a.equal(counters[1], counters[2]);
	});

	s.test('bare pipe stages reject excess stored and returned tuple fields and allow retry', (a: TestApi) => {
		const program = Program();
		const f = 'f = (x: Int32, y: Int32): Int32 { x + y };';
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			for (const source of [
				`${f} main { v = [1, 2, 3]; v >> f >> out }`,
				`${f} make = () { [1, 2, 3] }; main { make() >> f >> out }`,
			]) {
				const bad = program.compile(source, { target });
				a.equalValues(bad.errors.map(e => e.message), ['too many arguments']);
				const error = bad.errors[0];
				a.assert(error);
				a.equal(error.position.source, source);
				a.equal(error.position.start, source.lastIndexOf('f'));
				a.equal(bad.bytes, undefined);
				a.equal(bad.ir, undefined);
			}

			const valid = program.compile(`${f} main { v = [1, 2]; v >> f >> out }`, { target });
			a.equalValues(valid.errors, []);
			if (target === 'wasm') {
				a.assert(valid.bytes);
				const output: string[] = [];
				a.equal(runWasm(valid.bytes, value => output.push(value)).exitCode, 0);
				a.equalValues(output, ['3']);
			} else a.assert(valid.ir);
		}
	});

	s.test('untyped output parameters use the concrete Wasm argument type', (a: TestApi) => {
		for (const debug of [false, true]) {
			const program = Program({ debug });
			for (const [parameter, body, expected] of [
				['s', "show('hello')", ['hello']],
				['s:String', "show('hello')", ['hello']],
				['s', "show(42); show('hello')", ['42', 'hello']],
				['x, s:Int64', 'show(1, 5)', ['5']],
				['s', "'hello' >> show", ['hello']],
			] as const) {
				const result = program.compile(`show=(${parameter}) { s >> out }; main { ${body} }`);
				a.equalValues(result.errors, []);
				a.assert(result.bytes);
				const output: string[] = [];
				a.equal(runWasm(result.bytes, value => output.push(value)).exitCode, 0);
				a.equalValues(output, [...expected]);
			}
			const invalid = program.compile('show=(s:String) { s >> out }; main { show(42) }');
			a.assert(invalid.errors.some(error => error.message.includes('not assignable to parameter of type "String"')));
			a.equal(invalid.bytes, undefined);
		}
	});

	s.test('untyped parameters preserve callback binding and tail recursion', (a: TestApi) => {
		const result = Program().compile(`
			identity=(x):Int32 { x };
			apply=(f:(Int32):Int32):Int32 { f(41) };
			countdown=(x,n:Int32):Int32 { n == 0 ? 0 : countdown(x,n-1) };
			forward=(x,s:String,n:Int32):Int32 { n == 0 ? 0 : forward(x,s,n-1) };
			main {
				apply(identity) >> out;
				apply((x):Int32 { x }) >> out;
				countdown(1,1000000) >> out;
				forward(1,'hello',1000000) >> out;
				forward('world','hello',1000000) >> out
			}
		`);
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		const output: string[] = [];
		a.equal(runWasm(result.bytes, value => output.push(value)).exitCode, 0);
		a.equalValues(output, ['41', '41', '0', '0', '0']);
	});

	s.test('untyped host exports retain their ABI alongside specialized GB calls', (a: TestApi) => {
		const program = Program({ sys: {
			readFile: () => "export show=(s) { s >> out }; export go=() { show('hello') }",
			readBytes: () => new Uint8Array(),
		} });
		const result = program.compileFile('/entry.gb');
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		const output: string[] = [];
		const { show, go } = instantiateWasm(result.bytes, value => output.push(value)).exports;
		a.assert(typeof show === 'function' && typeof go === 'function');
		show(42);
		go();
		a.equalValues(output, ['42', 'hello']);
	});

	s.test('direct calls and bare pipes prefer typed matches to an untyped unary fallback', (a: TestApi) => {
		const result = Program().compile('f = (b: Bool): Int32 { 1 } | (x): Int32 { 2 }; main { f(true) >> out; f(3) >> out; true >> f >> out; 3 >> f >> out }');
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		const output: string[] = [];
		a.equal(runWasm(result.bytes, value => output.push(value)).exitCode, 0);
		a.equalValues(output, ['1', '2', '1', '2']);
	});

	s.test('bare pipe stages preserve named fields across omitted middle defaults', (a: TestApi) => {
		const program = Program();
		const f = 'f = (x: Int32, y: Int32 = 3, z: Int32 = 4): Int32 { x - y + z };';
		const record = '[x = 7, z = 9]';
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			for (const body of ['[y = 2]', 'v = [y = 2]; v', 'make()']) {
				const bad = program.compile(`${f} make = () { [y = 2] }; main { ${body} >> f >> out }`, { target });
				a.assert(bad.errors.some(error => error.message.includes('missing argument for parameter "x"')));
				a.equal(bad.bytes, undefined);
				a.equal(bad.ir, undefined);
			}
			const result = program.compile(`${f} make = () { ${record} };
main { ${record} >> f >> out; v = ${record}; v >> f >> out; make() >> f >> out }`, { target });
			a.equalValues(result.errors, []);
			if (target === 'wasm') {
				a.assert(result.bytes);
				const output: string[] = [];
				a.equal(runWasm(result.bytes, value => output.push(value)).exitCode, 0);
				a.equalValues(output, ['13', '13', '13']);
			} else {
				a.assert(result.ir);
				a.assert(/call i32 @gb\.fn\.\d+\(i32 7, i32 3, i32 9\)/.test(result.ir));
				a.equal(result.ir.match(/call i32 @gb\.fn\.\d+\(i32 %\w+, i32 3, i32 %\w+\)/g)?.length, 2);
			}
		}
	});

	s.test('bare pipe stages bind named fields before applying defaults', (a: TestApi) => {
		const result = Program().compile('f = (x: Int32 = 2, y: Int32): Int32 { x + y }; main { [y = 1] >> f >> out }');
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		const output: string[] = [];
		a.equal(runWasm(result.bytes, value => output.push(value)).exitCode, 0);
		a.equalValues(output, ['3']);
	});

	s.test('mixed record pipes use source order for positional fallback', (a: TestApi) => {
		const program = Program();
		const source = (params: string) =>
			`show = (${params}) { a >> out; b >> out }; main { r = [s = 'ok', 41]; r >> show }`;
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			const bad = program.compile(source('a: Int32, b: String'), { target });
			a.equal(bad.errors.filter(error => error.message.includes('is not assignable')).length, 2);
			a.equal(bad.bytes, undefined);
			a.equal(bad.ir, undefined);

			const result = program.compile(source('a: String, b: Int32'), { target });
			a.equalValues(result.errors, []);
			if (target === 'wasm') {
				a.assert(result.bytes);
				const output: string[] = [];
				a.equal(runWasm(result.bytes, value => output.push(value)).exitCode, 0);
				a.equalValues(output, ['ok', '41']);
			} else a.assert(result.ir);
		}
	});

	s.test('equal-arity record pipes never bind the same field twice', (a: TestApi) => {
		const program = Program();
		const f = 'f = (x: Int32, y: Int32): Int32 { x - y };';
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			for (const record of ['[y = 2, a = 5]', '[y = 2, a = true]']) {
				for (const source of [
					`main { ${record} >> f >> out }`,
					`main { v = ${record}; v >> f >> out }`,
					`make = () { ${record} }; main { make() >> f >> out }`,
				]) {
					const bad = program.compile(`${f} ${source}`, { target });
					a.assert(bad.errors.some(error => error.message.includes('unknown argument "a"')));
					a.equal(bad.bytes, undefined);
					a.equal(bad.ir, undefined);
				}
			}
			for (const record of ['[y = 2, x = 5]', '[5, 2]']) {
				const result = program.compile(`${f} make = () { ${record} };
main { ${record} >> f >> out; v = ${record}; v >> f >> out; make() >> f >> out }`, { target });
				a.equalValues(result.errors, []);
				if (target === 'wasm') {
					a.assert(result.bytes);
					const output: string[] = [];
					a.equal(runWasm(result.bytes, value => output.push(value)).exitCode, 0);
					a.equalValues(output, ['3', '3', '3']);
				} else {
					a.assert(result.ir);
					a.assert(/call i32 @gb\.fn\.\d+\(i32 5, i32 2\)/.test(result.ir));
					const loads = result.ir.matchAll(/getelementptr \{ i32, i32 \}, ptr %\w+, i32 0, i32 (\d)\s+%\w+ = load i32/g);
					const calls = result.ir.matchAll(/call i32 @gb\.fn\.\d+\(i32 (%\w+), i32 (%\w+)\)/g);
					a.equalValues(Array.from(calls, match => match[1] !== match[2]), [true, true]);
					const order = record.includes('=') ? ['1', '0'] : ['0', '1'];
					a.equalValues(Array.from(loads, match => match[1]), [...order, ...order]);
				}
			}
		}
	});

	s.test('record pipes skip partially matching overloads', (a: TestApi) => {
		const source = `f = (x: Bool, y: Int32): Int32 { y } | (a: Int32, y: Int32): Int32 { a - y };
main { v = [y = 2, a = 5]; v >> f >> out }`;
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			const result = Program().compile(source, { target });
			a.equalValues(result.errors, []);
			if (target === 'wasm') {
				a.assert(result.bytes);
				const output: string[] = [];
				a.equal(runWasm(result.bytes, value => output.push(value)).exitCode, 0);
				a.equalValues(output, ['3']);
			} else {
				a.assert(result.ir);
				a.assert(/call i32 @gb\.fn\.\d+\(i32 %\w+, i32 %\w+\)/.test(result.ir));
			}
		}
	});

	s.test('bare pipe stages spread each record in a union', (a: TestApi) => {
		const result = Program().compile(`type A = [x: Int32, y: Int32];
type B = [a: Int32, b: Int32];
f = (x: Int32, y: Int32): Int32 { x + y };
g = (flag: Bool): A | B { flag ? A([x = 1, y = 2]) : B([a = 3, b = 4]) };
main { g(true) >> f >> out; g(false) >> f >> out }`);
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		const output: string[] = [];
		a.equal(runWasm(result.bytes, value => output.push(value)).exitCode, 0);
		a.equalValues(output, ['3', '7']);
	});

	s.test('explicit zero-parameter calls reject extra arguments before lowering and allow retry', (a: TestApi) => {
		const program = Program();
		const f = 'f = (): Int32 { 42 };';
		const mark = 'mark = (i: Int32): Int32 { i >> out; next i };';
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			for (const body of [
				'f(7) >> out',
				'f(mark(7)) >> out',
				'f(mark(7), mark(8)) >> out',
				'b = Buffer<Int32>(f(mark(7))); length(b) >> out',
			]) {
				const source = `${body.includes('mark') ? mark : ''} ${f} main { ${body} }`;
				const bad = program.compile(source, { target });
				const error = bad.errors.find(e => e.message.includes('too many arguments'));
				a.assert(error);
				a.equal(error.position.source, source);
				a.equal(error.position.start, source.indexOf('f(') + 2);
				a.equal(bad.bytes, undefined);
				a.equal(bad.ir, undefined);

				const valid = program.compile(`${f} main { f() >> out }`, { target });
				a.equalValues(valid.errors, []);
				if (target === 'wasm') {
					a.assert(valid.bytes);
					const output: string[] = [];
					a.equal(runWasm(valid.bytes, value => output.push(value)).exitCode, 0);
					a.equalValues(output, ['42']);
				} else a.assert(valid.ir);
			}
		}
	});

	s.test('threads reject explicit zero-parameter stages before lowering and allow retry', (a: TestApi) => {
		const program = Program();
		const f = 'f = (): Int32 { 42 };';
		const mark = 'mark = (i: Int32): Int32 { i >> out; next i };';
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			for (const source of [
				`${mark} ${f} main { mark(7) -> f() >> out }`,
				`${f} main { (7, 8) -> f() >> out }`,
				`${f} g = (x: Int32): Int32 { x }; main { true -> f() -> g() >> out }`,
				`${f} main { b = Buffer<Int32>(7 -> f()); length(b) >> out }`,
				`${f} wrap = <T>(x: T) { x -> f() >> out }; main { wrap(7); wrap(8) }`,
				`${f} export wrap = <T>(x: T) { x -> f() >> out }; main { 1 >> out }`,
			]) {
				const bad = program.compile(source, { target });
				a.equalValues(bad.errors.map(error => error.message), ['too many arguments']);
				a.equal(bad.bytes, undefined);
				a.equal(bad.ir, undefined);
			}
			const valid = program.compile(`${mark} ${f} id = { $ }; main { f() -> mark() >> id >> out }`, { target });
			a.equalValues(valid.errors, []);
			if (target === 'wasm') {
				a.assert(valid.bytes);
				const output: string[] = [];
				a.equal(runWasm(valid.bytes, value => output.push(value)).exitCode, 0);
				a.equalValues(output, ['42', '42']);
			} else a.assert(valid.ir);
		}
	});

	s.test('bound calls preserve move and mutable-overlap diagnostics', (a: TestApi) => {
		for (const call of ['transfer(destination = b, source = a)', 'transfer([a, b])']) {
			const compiled = Program().compile(`main { a = Buffer<Int32>(1); b = Array<Int32>(1); ${call} >> length >> out; length(a) >> out }`);
			a.assert(compiled.errors.some(error => error.message.includes('used after move')));
		}
		const borrowed = Program().compile(`consume = (input: own Buffer<Int32>): Void { length(input) >> out };
inspect = (value: Buffer<Int32>): Void { consume(input = value) };
main { inspect(Buffer<Int32>(1)) }`);
		a.assert(borrowed.errors.some(error => error.message.includes('cannot move borrowed')));
		const overlap = Program().compile(`choose = (left: var Buffer<Int32>, right: var Buffer<Int32>): var Buffer<Int32> { left };
main { a = Buffer<Int32>(1); choose(right = a, left = a) >> length >> out }`);
		a.assert(overlap.errors.some(error => error.message.includes('overlaps')));
	});

	s.test('shared call binding preserves effectful argument evaluation', (a: TestApi) => {
		const source = `mark = (n: Int32): Int32 { n >> out; next n };
sub = (a: Int32, b: Int32 = mark(9)): Int32 { a - b };
main {
	sub(b = mark(2), a = mark(1)) >> out;
	sub(mark(3), void) >> out;
	[mark(4), mark(5)] >> sub >> out
}`;
		for (const debug of [false, true]) {
			const program = Program({ debug });
			for (let attempt = 0; attempt < 2; attempt++) {
				const compiled = program.compile(source);
				a.equalValues(compiled.errors, []);
				a.assert(compiled.bytes);
				const output: string[] = [];
				runWasm(compiled.bytes, value => output.push(value));
				a.equalValues(output, ['2', '1', '-1', '3', '9', '-6', '4', '5', '-1']);
				const unchanged = snapshotGraph(compiled.ast);
				const astOutput: string[] = [];
				runWasm(program.compileAst(compiled.ast), value => astOutput.push(value));
				a.equalValues(astOutput, output);
				a.equalValues(unchanged(), []);
			}
		}
	});

	s.test('shared binding covers nested validation, defaults, overloads and tail evaluation', (a: TestApi) => {
		const invalid = Program().compile(`sub = (a: Int32, b: Int32): Int32 { a - b };
identity = (n: Int32): Int32 { n };
main { identity(sub(a = 1, a = 2)) >> out }`);
		a.assert(invalid.errors.some(error => error.message.includes('duplicate argument')));
		const source = `mark = (n: Int32): Int32 { n >> out; next n };
sub = (a: Int32, b: Int32 = a + 1): Int32 { a - b };
forward = (): Int32 { sub(b = mark(2), a = mark(1)) };
pick = <T, U>(left: T, right: U): T { left };
main {
	forward() >> out;
	sub(b = void, a = mark(3)) >> out;
	pick(right = 1.5, left = 7) >> out;
	max(y = mark(4), x = mark(5)) >> out
}`;
		for (const debug of [false, true]) {
			const program = Program({ debug });
			const compiled = program.compile(source);
			a.equalValues(compiled.errors.map(error => error.message), []);
			a.assert(compiled.bytes);
			for (const bytes of [compiled.bytes, program.compileAst(compiled.ast)]) {
				const output: string[] = [];
				runWasm(bytes, value => output.push(value));
				a.equalValues(output, ['2', '1', '-1', '3', '-1', '7', '4', '5', '5']);
			}
		}
	});

	s.test('non-inlined borrowed records preserve scalar union tags across source and GBM imports', (a: TestApi) => {
		const library = `export type Opt = [value: Int32 | String];
export scalar = (o: Opt): Int32 { o.value >> String { 1 } | Int32 { 0 } };`;
		for (const bundled of [false, true])
			a.modules({
				bundles: bundled ? { '/lib.gbm': { entry: '/lib.gb', files: { '/lib.gb': library } } } : undefined,
				files: {
					'/lib.gb': library,
					'/main.gb': `#importmap { @lib = '${bundled ? './lib.gbm' : './lib.gb'}'; }
main {
	@lib.scalar([value='foo']) >> out;
	@lib.scalar([value=7]) >> out
}`,
				},
				entry: '/main.gb',
				out: ['1', '0'],
			});
	});

	s.test('inline record arguments preserve union tags across source and GBM imports', (a: TestApi) => {
		const library = `export type Other = [v: Bool];
export type Route = NativeHandle | Other;
export type Opt = [value: Route];
export other = (): own Other { [v=true] };
export mode = (r: Route): Int32 { r >> Other { 1 } | NativeHandle { 0 } };
export use = (o: Opt): Int32 { mode(o.value) };
export type Scalar = [value: Int32 | String];
scalarMode = (r: Int32 | String): Int32 { r >> String { 1 } | Int32 { 0 } };
export scalar = (o: Scalar): Int32 { scalarMode(o.value) };`;
		for (const bundled of [false, true])
			a.modules({
				bundles: bundled ? { '/lib.gbm': { entry: '/lib.gb', files: { '/lib.gb': library } } } : undefined,
				files: {
					'/lib.gb': library,
					'/main.gb': `#importmap { @lib = '${bundled ? './lib.gbm' : './lib.gb'}'; }
main {
	@lib.use([value=@lib.other()]) >> out;
	@lib.mode(@lib.other()) >> out;
	result = @lib.use([value=@lib.other()]);
	result >> out;
	@lib.scalar([value='foo']) >> out
}`,
				},
				entry: '/main.gb',
				out: ['1', '1', '1', '1'],
			});
	});

	s.test('generic structural returns check literal fields with concrete bindings', (a: TestApi) => {
		const source = (view: string) => `wrap = <T>(value:T,n:Int32):own [view:${view},taken:Int32] { [taken=n,view=value] };
main { r=wrap(1,2); r.view >> out }`;
		const result = Program().compile(source('T'));
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		const output: string[] = [];
		a.equal(runWasm(result.bytes, text => output.push(text)).exitCode, 0);
		a.equalValues(output, ['1']);
		const mismatch = Program().compile(source('Bool'));
		a.ok(mismatch.errors.some(e => e.message.includes('not assignable to return type')));
	});

	s.test('generic record fields retain their types across source and GBM imports', (a: TestApi) => {
		for (const bundled of [false, true])
			for (const value of ['37', 'true']) {
				const library = `export type Box<T> = [x:Array<T>,count:Int32];
extend Box <T>():own Box<T> { [x=Array<T>(0),count=${value}] };`;
				const files = { '/box.gb': library };
				a.modules({
					bundles: bundled ? { '/box.gbm': { entry: '/box.gb', files } } : undefined,
					files: {
						...(bundled ? {} : files),
						'/main.gb': `#importmap { @lib = './${bundled ? 'box.gbm' : 'box.gb'}'; }
(Box) = @lib;
main { b=Box<Int32>(); b.count >> out }`,
					},
					entry: '/main.gb',
					...(value === '37' ? { out: ['37'] } : { errors: 'not assignable to return type "Box"' }),
				});
			}
	});

	s.test('bound call facts survive source and GBM imports', (a: TestApi) => {
		const library = `export sub = (left: Int32, right: Int32): Int32 { left - right };
export pick = <T, U>(left: T, right: U): T { left };
export choose = (left: var Buffer<Int32>, right: var Buffer<Int32>): var Buffer<Int32> { left };
export forward = (a: var Buffer<Int32>, b: var Buffer<Int32>): var Buffer<Int32> { choose(right = b, left = a) };`;
		for (const bundled of [false, true])
			a.modules({
				bundles: bundled ? { '/vendor/binding.gbm': { entry: '/lib.gb', files: { '/lib.gb': library } } } : undefined,
				files: {
					'/lib.gb': library,
					'/main.gb': `#importmap { @binding = '${bundled ? './vendor/binding.gbm' : './lib.gb'}'; }
(sub, pick, forward) = @binding;
mark = (n: Int32): Int32 { n >> out; next n };
main {
	sub(right = mark(2), left = mark(1)) >> out;
	pick(right = 1.5, left = 7) >> out;
	first = Buffer<Int32>(1); second = Buffer<Int32>(2);
	forward(b = second, a = first) >> length >> out
}`,
				},
				entry: '/main.gb',
				out: ['2', '1', '-1', '7', '1'],
			});
	});

	s.test('named labels reject self-shadowing without changing record scope', (a: TestApi) => {
		const invalid = Program().compile(`main { source = Buffer<Int32>(1); target = Array<Int32>(1); transfer(source = source, destination = target) >> length >> out }`);
		a.assert(invalid.errors.some(error => error.message.includes('self-shadowing argument "source"')));
		a.equalValues(runEmissionProgram(a, `main { source = 7; source >> out; value = [source = source]; value.source >> out }`), ['7', '7']);
	});

	s.test('bound defaults reference supplied parameters in non-inline calls', (a: TestApi) => {
		const source = `sub = (a: Int32, b: Int32 = a + 1): Int32 { a - b };
export target = (): Int32 { sub(b = void, a = 3) }`;
		const compiled = Program({ sys: { readFile: () => source, readBytes: () => new Uint8Array() } }).compileFile('/defaults.gb');
		a.equalValues(compiled.errors.map(error => error.message), []);
		a.assert(compiled.bytes);
		const target = instantiateWasm(compiled.bytes).exports.target;
		a.assert(typeof target === 'function');
		a.equal(target(), -1);
	});

	s.test('named intrinsic temporaries execute once in source order', (a: TestApi) => {
		const source = `makeSource = (): own Buffer<Int32> { 1 >> out; next Buffer<Int32>(1) };
makeDestination = (): own Buffer<Int32> { 2 >> out; next Array<Int32>(1) };
main { transfer(destination = makeDestination(), source = makeSource()) >> length >> out }`;
		for (const debug of [false, true]) {
			const compiled = Program({ debug }).compile(source);
			a.equalValues(compiled.errors, []);
			a.assert(compiled.bytes);
			const output: string[] = [];
			runWasm(compiled.bytes, value => output.push(value));
			a.equalValues(output, ['2', '1', '1']);
		}
	});

	s.test('reordered owned intrinsic arguments retain bounded cleanup', (a: TestApi) => {
		const source = `make = (n: Int32): own Buffer<String> {
	b = Buffer<String>(1); set(b, 0, 'item\${n}'); next b
};
main {
	loop >> (i: Int32) {
		i >= 20000 ? break;
		b = transfer(destination = Array<String>(1), source = make(i));
		length(b) != 1 ? break
	};
	'done' >> out
}`;
		for (const debug of [false, true]) {
			const compiled = Program({ debug }).compile(source);
			a.equalValues(compiled.errors, []);
			a.assert(compiled.bytes);
			const output: string[] = [];
			const result = runWasm(compiled.bytes, value => output.push(value));
			a.equalValues(output, ['done']);
			a.ok(result.pages <= 4);
		}
	});

	s.test('declined self-loop optimization evaluates bound arguments once', (a: TestApi) => {
		const source = `mark = (n: Int32): Int32 { n >> out; next n };
repeat = (n: Int32, payload: Int32): Int32 | String { n <= 0 ? 'done' : repeat(payload = mark(0), n = mark(payload - 1)) };
main { repeat(1, 2) >> out }`;
		for (const debug of [false, true]) {
			const compiled = Program({ debug }).compile(source);
			a.equalValues(compiled.errors, []);
			a.assert(compiled.bytes);
			const output: string[] = [];
			runWasm(compiled.bytes, value => output.push(value));
			a.equalValues(output, ['0', '1', '0', '-1', 'done']);
		}
	});

	s.test('specializations accept read-only generic parameter types', (a: TestApi) => {
		const program = Program();
		const compiled = program.compile(`identity = <T>(value: T): T { value };
main { integer = identity(7); integer >> out; identity(1.5) >> out; identity('ok') >> out }`);
		a.equalValues(compiled.errors, []);
		const definition = compiled.ast.children.find(node => node.kind === 'def' && node.symbol.name === 'identity');
		a.assert(definition?.kind === 'def' && definition.value.kind === 'fn');
		const template = definition.value;
		for (const parameter of [...(template.parameters ?? []), ...(template.typeParameters ?? [])]) {
			Object.defineProperty(parameter.symbol, 'type', { writable: false });
			if (parameter.symbol.type?.kind === 'type' && parameter.symbol.type.family === 'unknown')
				Object.freeze(parameter.symbol.type);
		}
		const tail = template.statements?.[0];
		a.assert(tail?.kind === 'next' && tail.children?.[0]);
		const original = tail.children[0];
		tail.children[0] = { ...original, kind: '@' };
		a.throws(() => program.compileAst(compiled.ast));
		tail.children[0] = original;
		for (let attempt = 0; attempt < 2; attempt++) {
			const output: string[] = [];
			runWasm(program.compileAst(compiled.ast), value => output.push(value));
			a.equalValues(output, ['7', '1.5', 'ok']);
		}
	});

	s.test('nested recursive specializations retain concrete owned results', (a: TestApi) => {
		const source = `type Item = [ id: Int32, text: String ];
repeat = <T>(value: own T, n: Int32): own T { n <= 0 ? value : repeat(value, n - 1) };
wrap = <T>(value: own T): own T { repeat(value, 3) };
main {
	i = wrap(7); i >> out;
	d = wrap(1.5); d >> out;
	s = wrap('value\${7}'); s >> out;
	b = Buffer<Float64>(1); set(b, 0, 2.5);
	r = wrap(b); get(r, 0) >> out;
	item: Item = [ id = 9, text = 'record\${9}' ];
	result = wrap(item); result.id >> out; result.text >> out;
	wrap(11) >> out
}`;
		for (const debug of [false, true]) {
			const programs = [Program({ debug }), Program({ debug })];
			for (let attempt = 0; attempt < 2; attempt++)
				for (const program of programs) {
					const compiled = program.compile(source);
					a.equalValues(compiled.errors, []);
					a.assert(compiled.bytes);
					for (const bytes of [compiled.bytes, program.compileAst(compiled.ast)]) {
						const output: string[] = [];
						runWasm(bytes, value => output.push(value));
						a.equalValues(output, ['7', '1.5', 'value7', '2.5', '9', 'record9', '11']);
					}
				}
		}
	});

	s.test('specialization caches distinguish record field identities', (a: TestApi) => {
		const compiled = Program().compile(`identity = <T>(value: own T): own T { value };
main {
	first = identity([ id = 7, text = 'first\${7}' ]);
	second = identity([ code = 9, text = 'second\${9}' ]);
	first.id >> out; second.code >> out; first.text >> out; second.text >> out
}`);
		a.equalValues(compiled.errors, []);
		a.assert(compiled.bytes);
		const output: string[] = [];
		runWasm(compiled.bytes, value => output.push(value));
		a.equalValues(output, ['7', '9', 'first7', 'second9']);
	});

	s.test('higher-order specialization preserves emissions and cleanup', (a: TestApi) => {
		const source = `apply = <T, U>(value: T, f: (T): U): U { f(value) };
twice = <T>(value: T) { value, value };
main {
	apply(3, (n: Int32): Float64 { Float64(n) + 0.5 }) >> out;
	apply(1.5, (n: Float64): String { 'float\${n}' }) >> out;
	apply('text', (s: String): Int32 { length(s) }) >> out;
	twice(2) >> out; twice(2.5) >> out;
	loop >> (i: Int32) {
		i >= 20000 ? break;
		b = map(push(Array<String>(1), 'item\${i}'), (s: String): own Int32 { length(s) });
		get(b, 0) == 0 ? break
	};
	'done' >> out
}`;
		for (const debug of [false, true]) {
			const compiled = Program({ debug }).compile(source);
			a.equalValues(compiled.errors, []);
			a.assert(compiled.bytes);
			const output: string[] = [];
			const result = runWasm(compiled.bytes, value => output.push(value));
			a.equalValues(output, ['3.5', 'float1.5', '4', '2', '2', '2.5', '2.5', 'done']);
			a.ok(result.pages <= 4);
		}
	});

	s.test('aliased String constructors keep temporary cleanup', (a: TestApi) => {
		const compiled = Program().compile(`type Text = String;
size = (value: String): Int32 { length(value) };
main {
	loop >> (i: Int32) { i >= 30000 ? break; size(Text(i)) > 10 ? break };
	Text(42) >> out
}`);
		a.equalValues(compiled.errors, []);
		a.assert(compiled.bytes);
		const output: string[] = [];
		const result = runWasm(compiled.bytes, value => output.push(value));
		a.equalValues(output, ['42']);
		a.ok(result.pages <= 4);
	});

	s.test('specialization supports file and test retries with concrete exports', (a: TestApi) => {
		let source = `identity = <T>(value: T): T { value }; export target = (): Float64 { identity(2.5) }`;
		const program = Program({ sys: { readFile: () => source, readBytes: () => new Uint8Array() } });
		for (let attempt = 0; attempt < 2; attempt++) {
			const compiled = program.compileFile('/entry.gb');
			a.equalValues(compiled.errors, []);
			a.assert(compiled.bytes);
			const target = instantiateWasm(compiled.bytes).exports.target;
			a.assert(typeof target === 'function');
			a.equal(target(), 2.5);
			source = `identity = <T>(value: T): T { value }; export target = (): Int32 { identity('bad') }`;
			a.ok(program.compileFile('/entry.gb').errors.length > 0);
			source = `identity = <T>(value: T): T { value }; export target = (): Float64 { identity(2.5) }`;
		}
		const tested = program.compileTest(`export identity = <T>(value: T): T { value };
#test { equal(identity(7), 7); equal(identity(1.5), 1.5); equal(identity('ok'), 'ok') }
export target = (): Int32 { 0 }`);
		a.equalValues(tested.errors, []);
		a.assert(tested.bytes);
		a.equal(runWasm(tested.bytes, () => undefined).exitCode, 0);
	});

	s.test('semantic contexts recover after diagnostics without retaining types', (a: TestApi) => {
		const program = Program();
		const invalid = `f = (n: Int32): Int32 { n }; main { f('bad') >> out }`;
		const valid = `f = <T>(n: T): T { n }; main { f(1.5) >> out; f('ok') >> out; f(7) >> out }`;
		for (let attempt = 0; attempt < 2; attempt++) {
			const failed = program.compile(invalid);
			a.equal(failed.bytes, undefined);
			const diagnostic = failed.errors.find(error => error.message.includes('not assignable'));
			a.assert(diagnostic);
			a.equal(diagnostic.position.source, invalid);
			a.equal(diagnostic.position.start, invalid.indexOf("f('bad')"));
			a.equal(diagnostic.position.end, invalid.indexOf("f('bad')") + "f('bad')".length);
			for (const current of [program, Program()]) {
				const compiled = current.compile(valid);
				a.equalValues(compiled.errors, []);
				a.assert(compiled.bytes);
				const output: string[] = [];
				runWasm(compiled.bytes, value => output.push(value));
				a.equalValues(output, ['1.5', 'ok', '7']);
			}
		}
	});

	s.test('shared semantic resolution supports file exports and test retries', (a: TestApi) => {
		let source = `export target = (a: Float64, b: Float64 = 0.5): Float64 { a + b }`;
		const program = Program({ sys: {
			readFile: () => source,
			readBytes: () => new Uint8Array(),
		} });
		for (let attempt = 0; attempt < 2; attempt++) {
			const compiled = program.compileFile('/entry.gb');
			a.equalValues(compiled.errors, []);
			a.assert(compiled.bytes);
			const target = instantiateWasm(compiled.bytes).exports.target;
			a.assert(typeof target === 'function');
			a.equal(target(1.5, 2.5), 4);
		}
		source = `export target = (n: Int32): Int32 { 'bad' }`;
		a.ok(program.compileFile('/entry.gb').errors.length > 0);
		source = `export target = (n: Int32): Int32 { n + 1 }`;
		a.equalValues(program.compileFile('/entry.gb').errors, []);
		a.ok(program.compileTest(`#test { equal(target(), 0) } export target = (): Int32 { 'bad' }`).errors.length > 0);
		const tested = program.compileTest(`#test { equal(target(void), 42) } export target = (n: Int32 = 41): Int32 { n + 1 }`);
		a.equalValues(tested.errors, []);
		a.assert(tested.bytes);
		a.equal(runWasm(tested.bytes, () => undefined).exitCode, 0);
	});

	s.test('generic specialization survives library sealing and consumption', (a: TestApi) => {
		a.modules({
			bundles: { '/vendor/generic.gbm': {
				entry: '/lib/index.gb',
				files: { '/lib/index.gb': `export identity = <T>(value: own T): own T { value };
export apply = <T, U>(value: T, f: (T): U): U { f(value) }` },
			} },
			files: { '/main.gb': `#importmap { @generic = './vendor/generic.gbm'; }
(identity, apply) = @generic;
main {
	integer = identity(7); integer >> out;
	decimal = identity(1.5); decimal >> out;
	text = identity('text\${7}'); text >> out;
	apply(3, (n: Int32): Int32 { n + 1 }) >> out
}` },
			entry: '/main.gb',
			out: ['7', '1.5', 'text7', '4'],
		});
	});

	s.test('specialization permits a reentrant independent compilation', (a: TestApi) => {
		const program = Program();
		const nested = Program();
		const compiled = program.compile(`measure = <T>(value: T): Int32 { length(value) + 7 };
main { measure('abcd') >> out; measure([1, 2]) >> out }`);
		a.equalValues(compiled.errors, []);
		const definition = compiled.ast.children.find(node => node.kind === 'def' && node.symbol.name === 'measure');
		a.assert(definition?.kind === 'def' && definition.value.kind === 'fn');
		const tail = definition.value.statements?.[0];
		a.assert(tail?.kind === 'next' && tail.children?.[0]?.kind === '+');
		const constant = childNodes(tail.children[0])[1];
		a.assert(constant?.kind === 'number');
		let entered = false;
		Object.defineProperty(constant, 'value', { get: () => {
			if (!entered) {
				entered = true;
				const result = nested.compile(`identity = <T>(value: T): T { value }; main { identity(2.5) >> out }`);
				a.equalValues(result.errors, []);
				a.assert(result.bytes);
				const output: string[] = [];
				runWasm(result.bytes, value => output.push(value));
				a.equalValues(output, ['2.5']);
			}
			return 7;
		} });
		const output: string[] = [];
		runWasm(program.compileAst(compiled.ast), value => output.push(value));
		a.equalValues(output, ['11', '9']);
		a.ok(entered);
	});

	s.test('shared call resolution survives library sealing and consumption', (a: TestApi) => {
		a.modules({
			bundles: { '/vendor/calls.gbm': {
				entry: '/lib/index.gb',
				files: { '/lib/index.gb': `export sub = (a: Int32, b: Int32 = 2): Int32 { a - b }` },
			} },
			files: { '/main.gb': `#importmap { @calls = './vendor/calls.gbm'; }
callModule = @calls;
main { callModule.sub(b = 1, a = 4) >> out; callModule.sub(5, void) >> out }` },
			entry: '/main.gb',
			out: ['3', '3'],
		});
	});

	s.test(
		'lowers fixed emission types to direct or fused Wasm calls',
		(a: TestApi) => {
			const out = runEmissionProgram(
				a,
				`scalar = () { 7 };
pair = () { (1, true) };
other = () { (2, false) };
forward = () { pair() };
choose = (flag: Bool) { flag ? pair() : other() };
main {
	scalar() >> out;
	forward() >> Int32 { out($) } | Bool { out($) };
	choose(false) >> Int32 { out($) } | Bool { out($) }
}`,
			);
			a.equalValues(out, ['7', '1', 'true', '2', 'false']);
		},
	);

	s.test('partial inline pipe labels bind by position', (a: TestApi) => {
		const source = "main { [a=41,b='ok'] >> (b: Int32,x: String) { b >> out; x >> out } }";
		checkBorrowedCall(a, source, ['41', 'ok']);
		const bad = Program().compile(source.replace('b: Int32', 'b: String'));
		a.equalValues(bad.errors.map(e => e.message), [
			'stage parameter of type "String" is not assignable from "Int32"',
		]);
	});

	s.test('inline pipe slots bind reordered record types by label', (a: TestApi) => {
		const program = Program();
		const source = (params: string) =>
			`main { [b = 41, a = 'ok'] >> (${params}) { a >> out; b >> out } }`;
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
			const bad = program.compile(source('a: Int32, b: String'), { target });
			a.equalValues(bad.errors.map(e => e.message).sort(), [
				`stage parameter of type "Int32" is not assignable from "'ok'"`,
				'stage parameter of type "String" is not assignable from "Int32"',
			]);
			a.equal(bad.bytes, undefined);
			a.equal(bad.ir, undefined);

			for (const params of ['a, b', 'a: String, b: Int32']) {
				const result = program.compile(source(params), { target });
				a.equalValues(result.errors, []);
				if (target === 'wasm') {
					a.assert(result.bytes);
					const output: string[] = [];
					a.equal(runWasm(result.bytes, text => output.push(text)).exitCode, 0);
					a.equalValues(output, ['ok', '41']);
				} else a.assert(result.ir);
			}
		}
	});
	s.test('fuses rest emission types through Wasm pipelines', (a: TestApi) => {
		const out = runEmissionProgram(
			a,
			`strings = (): { ...own String } { next 'a'; next 'bb' };
otherStrings = (): { ...own String } { next 'ccc'; done };
forward = () { strings() };
stringChoice = (flag: Bool) { flag ? strings() : otherStrings() };
ints = (): { ...Int32 } { next 1; next 2 };
bools = (): { ...Bool } { next true; next false };
choose = (flag: Bool) { flag ? ints() : bools() };
until = (n: Int32) { loop >> { $ >= n ? break : $ } };
mapped = (n: Int32) { until(n) >> { $ + 10 } };
main {
	forward() >> String { length($) } >> out;
	stringChoice(false) >> String { length($) } >> out;
	choose(false) >> Int32 { out($) } | Bool { out($) };
	mapped(3) >> out
}`,
		);
		a.equalValues(out, ['1', '2', '3', 'true', 'false', '10', '11', '12']);
	});

	s.test(
		'specializes higher-order fixed Wasm emissions before forwarding',
		(a: TestApi) => {
			const out = runEmissionProgram(
				a,
				`type Pair<T> = { T, T };
twice = (n: Int32): Pair<Int32> { next n; next n + 1 };
apply = (cb: (Int32): Pair<Int32>, n: Int32): Pair<Int32> { cb(n) };
main { apply(twice, 5) >> out }`,
			);
			a.equalValues(out, ['5', '6']);
		},
	);
	h('Hello World', ({ p }) => {
		p(
			`
		 This is a sample of a simple "Hello World" program. The _main_ block is our entry point.
		 No code is allowed outside of it other than type and function definitions.
		 The standard-library entry exports the symbols available globally and unqualified.
		 The pipe \`>>\` operator will call the \`out\` function passing its left value as an argument.
		`,
			({ rule }) => {
				rule({
					src: `main { 'Hello World' >> out }`,
					ast: `(root (main (>> 'Hello World' :out)))`,
					out: ['Hello World'],
				});
			},
		);
	});

	h('Directives', ({ p }) => {
		p(
			'`#` is the directive sigil, not a comment marker. Free-text comments do not exist: every `#`-form is a registered, parsed directive (`#test`, `#importmap`), so nothing in a source file can silently rot — an example must compile, a map must resolve. Unknown directives and prose after `#` are scan errors.',
			({ compileError }) => {
				compileError({
					src: '# just a note\nmain { }',
					expected: 'free-text comments do not exist',
				});
				compileError({
					src: '#note { }\nmain { }',
					expected: 'known directives',
				});
			},
		);
	});

	s.test('destructuring a legacy module validates the imported value name', (a: TestApi) => {
		const parsed = Program().parse('(Timeout) = @legacy;', {
			loader: {
				load: () => ({
					symbol: { kind: 'variable', name: 'legacy', flags: 0 },
					exports: { Timeout: { kind: 'variable', name: 'Timeout', flags: 0 } },
					types: {},
				}),
				setMap() {},
			},
		});
		a.equal(parsed.errors[0]?.message, 'Value name "Timeout" must start with a lowercase letter');
	});

	h('Identifiers', ({ p, compileError, modules }) => {
		for (const src of [
			'Timeout = -1; main { Timeout >> out }',
			'export Timeout = (): Int32 { 1 };',
			'main { Timeout: Int32 = 1 }',
			'f = (Timeout: Int32) { Timeout };',
			'main { 1 >> (Timeout: Int32) { Timeout >> out } }',
			'external Timeout: (): Int32;',
			'external f: (Timeout: Int32): Int32;',
			'Timeout = @event;',
		])
			compileError({
				src,
				expected: 'Value name "Timeout" must start with a lowercase letter',
			});

		modules({
			files: {
				'/lib.gb': 'export Timeout = -1;',
				'/main.gb': 'lib = @.lib; main {}',
			},
			entry: '/main.gb',
			errors: 'module "/lib.gb" line 1: Value name "Timeout" must start with a lowercase letter',
		});
		modules({
			files: {
				'/lib.gb': 'export type Delay = [ms: Int32]; export timeout = -1;',
				'/main.gb': '(Delay, timeout) = @.lib; main { d: Delay = [ms = timeout]; d.ms >> out }',
			},
			entry: '/main.gb',
			out: ['-1'],
		});

		p(
			'Identifiers must begin with a letter and can include alphanumeric characters or underscores. Lowercase identifiers (`x`, `count`) name values; uppercase identifiers (`Int`, `Point`) name types.',
			({ match, throws }) => {
				match('ident', { kind: 'ident' });
				match('ident_2', { kind: 'ident' });
				match('ident_', { kind: 'ident' });
				match('Type', { kind: 'ident' });

				throws(() => match('_under'), {
					position: { start: 0, end: 1 },
				});
			},
		);
	});

	h('Operators', ({ h, token, expr, match, rule, compileError }) => {
		rule({
			p: '`&&`/`||` short-circuit: the right operand is evaluated only when the left does not decide the result.',
			src: `hit = (): Bool { 'hit' >> out; next true };
main {
	false && hit() >> out;
	true || hit() >> out;
	true && hit() >> out;
}`,
			ast: `(root (def :hit ? (fn typeident (>> 'hit' :out) (next :true))) (main (>> (&& :false (call :hit ?)) :out) (>> (|| :true (call :hit ?)) :out) (>> (&& :true (call :hit ?)) :out)))`,
			out: ['false', 'true', 'hit', 'true'],
		});
		token('!', 'Boolean NOT', '!');
		token('~', 'Bitwise NOT', '~');
		token('&', 'Bitwise AND', '&');
		token('&&', 'Short-circuiting logical AND', '&&');
		token('*', 'Arithmetic multiplication', '*');
		token('+', 'Addition', '+');
		token('-', 'Arithmetic Negation (Unary)', '-');
		token('-', 'Arithmetic Substraction', '-');
		token('.', 'Member access', '.');
		token('...', 'Rest emission', '...');
		token('/', 'Arithmetic division', '/');
		token('<', 'Less than comparison', '<');
		token('<=', 'Less than or equal comparison', '<=');
		token('=', 'Assignment', '=');
		token('==', 'Equality comparison', '==');
		token('>', 'Greater than comparison', '>');
		token('>=', 'Greater than or equal comparison', '>=');
		token('>>', 'Pipe Operator', '>>');
		token('->', 'Thread-first Operator', '->');
		token('|', 'Bitwise OR', '|');
		token('||', 'Short-circuiting logical OR', '||');
		token('?', 'Conditional Ternary Operator', '?');
		token(':>', 'Bitwise Shift Right', ':>');
		token('<:', 'Bitwise Shift Left', '<:');

		expr({
			p: 'Binding from tightest: call/member (`f(x)`, `.`), unary (`!` `~` `-`), `*` `/` `%`, `+` `-`, `<:` `:>`, comparisons, `==` `!=`, `&`, `^`, `|`, `&&`, `||`, ternary `?`, thread/pipe (`->` `>>`), then `,`. Comma emits each value in order and binds looser than thread/pipe: `a, b >> f` emits `a` followed by `b >> f`; use `(a, b) >> f` to pipe both emissions. Note `&`/`^`/`|` bind looser than `==` — `1 & 3 == 3` is `1 & (3 == 3)`.',
			src: '1 + 2 * 3',
			ast: '(+ 1 (* 2 3))',
			out: ['7'],
		});
		rule({
			src: `inc = (n: Int32): Int32 { n + 10 };
main { 1, 2 >> inc >> out }`,
			ast: `(root (def :inc ? (fn (parameter :n typeident ?) typeident (next (+ :n 10)))) (main (, 1 (>> 2 :inc :out))))`,
			out: ['12'],
		});
		rule({
			src: `inc = (n: Int32): Int32 { n + 10 };
main { (1, 2) >> inc >> out }`,
			ast: `(root (def :inc ? (fn (parameter :n typeident ?) typeident (next (+ :n 10)))) (main (>> (, 1 2) :inc :out)))`,
			out: ['11', '12'],
		});
		rule({
			src: `inc = (n: Int32): Int32 { n + 10 };
main { 1 >> inc >> out, 2 >> out }`,
			ast: `(root (def :inc ? (fn (parameter :n typeident ?) typeident (next (+ :n 10)))) (main (, (>> 1 :inc :out) (>> 2 :out))))`,
			out: ['11', '2'],
		});
		rule({
			p: '`->` is the thread-first operator: the value on its left is prepended to the call arguments on its right. Chains are left-associative and reuse ordinary call typing and evaluation.',
			src: `add = (a: Int32, b: Int32): Int32 { a + b };
multiply = (a: Int32, b: Int32): Int32 { a * b };
main { 2 -> add(3) -> multiply(4) >> out }`,
			ast: `(root (def :add ? (fn (parameter :a typeident ?) (parameter :b typeident ?) typeident (next (+ :a :b)))) (def :multiply ? (fn (parameter :a typeident ?) (parameter :b typeident ?) typeident (next (* :a :b)))) (main (>> (-> 2 (call :add 3) (call :multiply 4)) :out)))`,
			out: ['20'],
		});
		rule({
			p: 'A parenthesized comma list supplies multiple leading arguments in order; arithmetic binds before `->`, while comma remains looser.',
			src: `sum3 = (a: Int32, b: Int32, c: Int32): Int32 { a + b + c };
main { (1 + 1, 3) -> sum3(4) >> out }`,
			ast: `(root (def :sum3 ? (fn (parameter :a typeident ?) (parameter :b typeident ?) (parameter :c typeident ?) typeident (next (+ (+ :a :b) :c)))) (main (>> (-> (, (+ 1 1) 3) (call :sum3 4)) :out)))`,
			out: ['9'],
		});
		rule({
			p: 'Thread-first calls use normal generic and overload resolution.',
			src: `measure = <T>(value: T, extra: Int32): Int32 { length(value) + extra };
choose = (n: Int32, offset: Int32): Int32 { n + offset } | (b: Bool, offset: Int32): Int32 { b ? offset : 0 };
main { 7 -> measure(3) >> out; 5 -> choose(2) >> out; true -> choose(9) >> out }`,
			ast: `(root (def :measure ? (fn (, (parameter :T ? ?)) (parameter :value typeident ?) (parameter :extra typeident ?) typeident (next (+ (call :length @intrinsic :value) :extra)))) (def :choose ? (| (fn (parameter :n typeident ?) (parameter :offset typeident ?) typeident (next (+ :n :offset))) (fn (parameter :b typeident ?) (parameter :offset typeident ?) typeident (next (? :b :offset 0))))) (main (>> (-> 7 (call :measure 3)) :out) (>> (-> 5 (call :choose 2)) :out) (>> (-> :true (call :choose 9)) :out)))`,
			out: ['4', '7', '9'],
		});
		compileError({
			p: 'The right side of `->` must be a function call.',
			src: `main { 1 -> out }`,
			expected: '`->` requires a function call on the right',
		});
		rule({
			src: `sum = (a: Int32, b: Int32): Int32 { a + b };
main { sum([1, 2] >> length, 2) >> out }`,
			ast: `(root (def :sum ? (fn (parameter :a typeident ?) (parameter :b typeident ?) typeident (next (+ :a :b)))) (main (>> (call :sum (, (>> (data (, 1 2)) :length @intrinsic) 2)) :out)))`,
			out: ['4'],
		});
		expr({
			src: '1 + 2 < 4 <: 1',
			ast: '(< (+ 1 2) (<: 4 1))',
			out: ['true'],
		});
		expr({
			src: '1 & 2 ^ 4 | 8',
			ast: '(| (^ (& 1 2) 4) 8)',
			out: ['12'],
		});
		expr({ src: '1 == 2 | 4', ast: '(| (== 1 2) 4)' });
		expr({
			src: 'true || false ? 1 : 2',
			ast: '(? (|| :true :false) 1 2)',
			out: ['1'],
		});
		rule({
			p: 'Nested conditional expressions associate to the right.',
			src: 'main { a = true; b = false; a ? b : b ? true : true >> out }',
			ast: '(root (main (def :a ? :true) (def :b ? :false) (>> (? :a :b (? :b :true :true)) :out)))',
			out: ['false'],
		});
		expr({
			src: '[1, 2].0 + 1',
			ast: '(+ (. (data (, 1 2)) 0) 1)',
			out: ['2'],
		});
		expr({
			src: '!true && false',
			ast: '(&& (! :true) :false)',
			out: ['false'],
		});
		expr({ src: '1 > 0 || 2 > 0', ast: '(|| (> 1 0) (> 2 0))' });
		expr({
			src: 'true || false && false',
			ast: '(|| :true (&& :false :false))',
		});
		expr({
			src: 'false || 3 == 4',
			ast: '(|| :false (== 3 4))',
		});
		expr({
			src: '10 + 5.5 * 20',
			ast: '(+ 10 (* 5.5 20))',
		});

		// Integer arithmetic via WASM
		expr({ src: '1 + 2', ast: '(+ 1 2)', out: ['3'] });
		expr({ src: '10 - 3', ast: '(- 10 3)', out: ['7'] });
		expr({ src: '6 * 7', ast: '(* 6 7)', out: ['42'] });
		expr({ src: '100 / 4', ast: '(/ 100 4)', out: ['25'] });
		expr({
			src: '(10 + 5) * 2',
			ast: '(* (+ 10 5) 2)',
			out: ['30'],
		});

		match(
			'-10 -10_000 -10.53_3',
			'-',
			'number',
			'-',
			'number',
			'-',
			'float',
		);
		match('~0b100100, ~0xff', '~', 'number', ',', '~', 'number');
		expr({
			src: '(!false, !true, !!!!false)',
			ast: '(, (! :false) (! :true) (! (! (! (! :false)))))',
		});

		expr({
			src: '(true || false) && false',
			ast: '(&& (|| :true :false) :false)',
		});
		expr({
			src: '(10 + (10 * 2.4) / (10))',
			ast: '(+ 10 (/ (* 10 2.4) 10))',
		});

		h('Bitwise', ({ expr, diagnostics }) => {
			diagnostics({
				src: 'main { ~1.5 >> out }',
				expected: [
					{ message: 'Operator "~" requires an integer operand', start: 8, end: 11 },
				],
			});
			expr({
				src: `[ ~0, 1 <: (32 - 1), 0xF0 | 0xCC ^ 0xAA & 0xFD ]`,
				ast: `(data (, -1 (<: 1 (- 32 1)) (| 240 (^ 204 (& 170 253)))))`,
				out: ['-1', '-2147483648', '244'],
			});
		});

		h('64-bit arithmetic & bitwise', ({ expr }) => {
			expr({
				src: `(Int64(1) <: 32) + 5`,
				ast: `(+ (<: (call typeident 1) 32) 5)`,
				out: ['4294967301'],
			});
			expr({
				src: `(Int64(1) <: 20) * (Int64(1) <: 20)`,
				ast: `(* (<: (call typeident 1) 20) (<: (call typeident 1) 20))`,
				out: ['1099511627776'],
			});
			expr({
				src: `Int64(1) <: 40`,
				ast: `(<: (call typeident 1) 40)`,
				out: ['1099511627776'],
			});
			expr({
				src: `(Int64(1) <: 40) :> 8`,
				ast: `(:> (<: (call typeident 1) 40) 8)`,
				out: ['4294967296'],
			});
			expr({
				src: `(Int64(255) <: 32) & (Int64(15) <: 32)`,
				ast: `(& (<: (call typeident 255) 32) (<: (call typeident 15) 32))`,
				out: ['64424509440'],
			});
			expr({
				src: `(Int64(1) <: 40) | 5`,
				ast: `(| (<: (call typeident 1) 40) 5)`,
				out: ['1099511627781'],
			});
			expr({
				src: `(Int64(3) <: 40) ^ (Int64(1) <: 40)`,
				ast: `(^ (<: (call typeident 3) 40) (<: (call typeident 1) 40))`,
				out: ['2199023255552'],
			});
			expr({
				src: `~4294967296`,
				ast: '-4294967297',
				out: ['-4294967297'],
			});
			expr({
				src: `~1099511627776`,
				ast: '-1099511627777',
				out: ['-1099511627777'],
			});
			expr({
				src: `~(Int64(1) <: 40)`,
				ast: `(~ (<: (call typeident 1) 40))`,
				out: ['-1099511627777'],
			});
		});

		h('String(Float64)', ({ expr }) => {
			expr({
				src: `String(1.5)`,
				ast: `(call typeident 1.5)`,
				out: ['1.5'],
			});
			expr({
				src: `String(0.5)`,
				ast: `(call typeident 0.5)`,
				out: ['0.5'],
			});
			expr({
				src: "'v=${0.5}'",
				ast: '(interp 0.5)',
				out: ['v=0.5'],
			});
		});

		h('Numeric promotion', ({ expr }) => {
			expr({
				src: `1 + 1.5`,
				ast: `(+ 1 1.5)`,
				out: ['2.5'],
			});
			expr({
				pre: `a = 1; b = 1.5`,
				src: `a + b`,
				ast: `(+ :a :b)`,
				out: ['2.5'],
			});
			// A literal with a decimal point or exponent is Float64 by
			// syntax even when its value is integral, so `9.0 / 2` is float
			// division (4.5), not integer division (4).
			expr({
				src: `9.0 / 2`,
				ast: `(/ 9 2)`,
				out: ['4.5'],
			});
			expr({
				src: `1.5e1 / 2`,
				ast: `(/ 15 2)`,
				out: ['7.5'],
			});
			expr({
				src: `9 / 2`,
				ast: `(/ 9 2)`,
				out: ['4'],
			});
		});

		h('Conditional operator', ({ expr, rule, compileError }) => {
			compileError({
				src: `identity = (n: Int32): Int32 { n };
main {
	condition = false;
	value = 1;
	finiteValue = 2;
	condition ? value :
		finiteValue >> identity
}`,
				expected: 'Parenthesize the pipe in the ternary branch',
			});
			rule({
				src: `identity = (n: Int32): Int32 { n };
main {
	condition = false;
	value = 1;
	finiteValue = 2;
	condition ? value : (finiteValue >> identity) >> out
}`,
				ast: `(root (def :identity ? (fn (parameter :n typeident ?) typeident (next :n))) (main (def :condition ? :false) (def :value ? 1) (def :finiteValue ? 2) (>> (? :condition :value (>> :finiteValue :identity)) :out)))`,
				out: ['2'],
			});
			compileError({
				src: `main { (1 ? 2 : 3) >> out }`,
				expected: 'compile-time constant',
			});
			compileError({
				src: `main { (1 < 2 ? 5 : 10) >> out }`,
				expected: 'compile-time constant',
			});
			compileError({
				src: `main { (true ? 5 : 10) >> out }`,
				expected: 'compile-time constant',
			});
			expr({
				src: `loop >> { $ >= 3 ? break : $ }`,
				ast: `(>> loop (fn (next (? (>= $ 3) break $))))`,
				out: ['0', '1', '2'],
			});
			expr({
				pre: `pick = (b: Bool): Int32 { b ? 10 : 20 }`,
				src: `pick(true)`,
				ast: `(call :pick :true)`,
				out: ['10'],
			});
			compileError({
				src: `main { 1 > 10 ? 'big' >> out }`,
				expected: 'requires both branches',
			});
			expr({
				src: `[1, 2, 3] >> each >> Int32 { $ * 2 }`,
				ast: `(>> (data (, 1 2 3)) :each (fn (parameter ? typeident ?) (next (* $ 2))))`,
				out: ['2', '4', '6'],
			});
			expr({
				src: `[1, 2, 3] >> each >> Int32 { $ > 1 ? $ }`,
				ast: `(>> (data (, 1 2 3)) :each (fn (parameter ? typeident ?) (next (? (> $ 1) $))))`,
				out: ['2', '3'],
			});
			compileError({
				src: `main { 5 >> Int32 { void } }`,
				expected: 'cannot be emitted',
			});
			compileError({
				src: `main { 5 ? next 1 : next 2 >> out }`,
				expected: '`next` is not allowed',
			});
		});
	});

	h('Keywords', ({ p }) => {
		p('The following keywords are reserved.', ({ token }) => {
			token('break', 'Stop the enclosing pipeline chain', 'break');
			token(
				'done',
				"End the enclosing function's emission sequence",
				'done',
			);
			token('export', 'Export module symbol', 'export');
			token(
				'loop',
				'Infinite emitter primitive (yields 0, 1, 2, ...)',
				'loop',
			);
			token('main', 'Source file entry point', 'main');
			token('next', 'Emit the next value from a function', 'next');
			token('type', 'Define a type alias or structure', 'type');
		});
	});

	h('Number Literals', ({ expr, match, throws }) => {
		match('42 4_2 0600 0_600', 'number', 'number', 'number', 'number');
		expr({ src: 'nan', ast: ':nan' });
		expr({ src: 'infinity', ast: ':infinity' });

		match(`0b101010110101010 0b_0001101010_101`, 'number', 'number');

		expr({
			src: `0xBadFace; 0xBad_Face; 0x_67_7a_2f_cc_40_c6`,
			ast: '195951310 195951310 113774485586118',
		});
		expr({
			src: '72.40; 072.40; 2.71828',
			ast: '72.4 72.4 2.71828',
		});
		expr({
			src: `1.5e2; 6.67428e-11; 1E6; 0.15e+0_2`,
			ast: '150 6.67428e-11 1000000 15',
		});

		throws(() => match('0.'), {
			position: { start: 0, end: 2 },
		});
		throws(() => match('0x3h 10'), {
			position: { start: 0, end: 4 },
		});
		throws(() => match('0b12'), {
			position: { start: 0, end: 4 },
		});
		throws(() => match('  12f2'), {
			position: { start: 2, end: 5 },
		});
		throws(() => match('1_.5'));
		throws(() => match('1.5e_1'));
		throws(() => match('1.5e1_'));
		throws(() => match('42_'));
		throws(() => match('4__2'));
		throws(() => match('0_xBadFace'));
	});

	h('parseInteger', ({ compileError }) => {
		for (const [args, type] of [['1,0,1', 'String'], ["'1',false,1", 'Int32'], ["'1',0,1.5", 'Int32']])
			compileError({ src: `main { parseInteger(${args}) >> out }`, expected: `parameter of type "${type}"` });
	});

	s.test('parseInteger keeps unchecked scanner helpers private', a => {
		const program = Program();
		for (const name of ['integerDigit', 'integerNext', 'skipIntegerDigits', 'integerDigits', 'integerMagnitude'])
			a.equal(program.symbolTable.get(name), undefined);
		a.ok(program.compile('main { integerDigit(50) >> out }').errors.length > 0);
		a.ok(Program().compile('main { x: IntegerResult = 0; x >> out }').errors.length > 0);
	});

	s.test('Float64 parses complete strings and prints round-tripping GB literals', (a: TestApi) => {
		const { main, cases, expected } = floatCases();
		const sys = {
			readFile: (path: string) => path.endsWith('cases.gb') ? cases : main,
			readBytes: () => new Uint8Array(),
		};
		const result = Program({ sys }).compileFile('/main.gb');
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		let output = '';
		runWasm(result.bytes, text => output += text);
		a.equal(output, expected);
	});

	s.test('parseInteger parses complete byte ranges and round trips exact tagged values', (a: TestApi) => {
		const { sys, expected } = integerCases();
		const result = Program({ sys }).compileFile('/main.gb');
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		let output = '';
		runWasm(result.bytes, text => output += text);
		a.equal(output, expected);
	});

	s.test('binary fields preserve wire bytes and recover after errors', (a: TestApi) => {
		const { source, expected } = binaryCases();
		const result = Program().compile(source);
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		let output = '';
		runWasm(result.bytes, text => output += text);
		a.equal(output, expected);
	});

	s.test('binary fields reject wrong types and shared writes', (a: TestApi) => {
		for (const [body, message] of [
			['@binary.writeByte(b,0,1.5)', 'Argument of type "Float64" is not assignable to parameter of type "Uint8".'],
			['@binary.readFloat64(b,1.5)', 'Argument of type "Float64" is not assignable to parameter of type "Int32".'],
			['@binary.writeFloat64(b,0,1.5)', 'cannot mutably borrow shared binding "b"'],
			['0 >> { @binary.writeVarint(b,$,Uint64(1)) }', 'cannot mutably borrow shared binding "b"'],
		] as const) {
			const sys = {
				readFile: (path: string) => path.endsWith('bad.gb')
					? `export run = (b: Buffer<Uint8>) { ${body} >> out };`
					: 'bad = @.bad; main { bad.run(Buffer<Uint8>(8)) }',
				readBytes: () => new Uint8Array(),
			};
			a.throws(() => Program({ sys }).compileFile('/main.gb'), {
				message: `module "/bad.gb" line 1: ${message}`,
			});
		}
	});

	([
		['Float64', floatBenchmark, floatIterations, floatTokens, 'parses', floatAllocations],
		['parseInteger', integerBenchmark, iterations, literals, 'parses'],
		['binary fields', binaryBenchmark, binaryIterations, binaryLabels, 'fields'],
	] as const).forEach(([name, source, count, labels, unit, allocations]) => s.test(`${name} direct Wasm benchmark`, (a: TestApi) => {
		const result = Program().compile(source);
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		let start = 0, index = 0, output = '';
		const { exports } = instantiateWasm(withAllocationProbe(result.bytes), text => {
			output += text;
			if (text === '<') {
				counters[1] = 0;
				start = performance.now();
			} else if (text === '>') {
				const rate = Math.round(count * 1000 / (performance.now() - start));
				const report = `wasm ${labels[index++]}: ${rate} ${unit}/s, ${counters[1]} allocations`;
				console.log(report);
				a.equal(counters[1], count * (allocations?.[index - 1] ?? 0), report);
			}
		});
		const counters = new Uint32Array(exports.memory.buffer, probeOffset, 4);
		a.assert(typeof exports.main === 'function');
		exports.main();
		a.equal(output, 'true<>true'.repeat(labels.length));
	}));

	h('Boolean Literals', ({ expr }) => {
		expr({ src: 'true', ast: ':true' });
		expr({ src: 'false', ast: ':false' });
	});

	h('UTF-8 strings', ({ compileError }) => {
		compileError({
			src: "extend String (b:Buffer<Uint8>): own String | InvalidRange { InvalidRange() }; main {}",
			expected: 'constructor arm must return String',
		});
		for (const [expression, expected] of [
			["slice('abc',-1,0)", 'non-negative'],
			["slice('abc',2,1)", 'start must not exceed end'],
			["slice('',0,1)", 'byte length 0'],
			["slice('x',false,1)", 'Int32 start and end'],
			["'é' -> slice(0,1)", 'scalar boundary'],
			["['🙂',1,4] >> slice", 'scalar boundary'],
			["slice('\\u{1f642}',0,3)", 'scalar boundary'],
			["String(Array<Int32>(1))", 'Buffer<Uint8>'],
			["String(Buffer<Int32>(1))", 'Buffer<Uint8>'],
			["Buffer<Int32>(1) -> String()", 'Buffer<Uint8>'],
			["'${Buffer<Uint8>(1)}'", 'handle InvalidUtf8'],
		] as const)
			compileError({ src: `main { ${expression} >> out }`, expected });
	});

	s.test('UTF-8 strings preserve bytes independently and reject malformed input and invalid spans', (a: TestApi) => {
		a.equal(runBorrowedCall(a, utf8Cases).join(''), utf8Expected);
	});

	s.test('UTF-8 benchmark: direct Wasm', (a: TestApi) => {
		const { bytes, errors } = Program().compile(utf8Benchmark);
		a.equalValues(errors, []);
		a.assert(bytes);
		const rows: number[][] = [];
		let start = 0;
		const instance = instantiateWasm(withAllocationProbe(bytes), marker => {
			const end = performance.now();
			const counters = new Uint32Array(instance.exports.memory.buffer, probeOffset, 4);
			if (marker !== 'v') {
				a.equal(counters[1], counters[2]);
				rows.push([end - start, counters[1] ?? -1]);
			}
			counters.fill(0);
			start = performance.now();
		});
		a.assert(instance.exports.main);
		instance.exports.main();
		reportUtf8('direct Wasm', rows, a.ok);
	});

	h('String byte reads', ({ expr, compileError }) => {
		expr({
			p: 'get(String, Int32) returns a Uint8 at a zero-based UTF-8 byte offset.',
			src: "get('é',1)",
			ast: "(call :get (, 'é' 1))",
			out: ['169'],
		});
		for (const [read, expected] of [
			["get('x',0,1)", 'too many arguments'],
			["['x',0,1] >> get", 'too many arguments'],
			["get('x')", 'missing argument'],
			["get(s='x',i=1,i=0)", 'duplicate argument'],
			["get('x',false)", 'Int32 byte index'],
			["get(['x',false])", 'Int32 byte index'],
			["['x',false] >> get", 'Int32 byte index'],
			["get('x',-1)", 'non-negative'],
			["get('',0)", 'byte length 0'],
			["get('\\u{1f642}',4)", 'byte length 4'],
			["'é' -> get(3)", 'byte length 2'],
			["['é',2] >> get", 'byte length 2'],
			["['é',Uint8(0)] >> get", 'parameter of type "Int32"'],
			["get(s,length(s))", 'less than String byte length'],
			["get(s,-1)", 'non-negative'],
			["get('',i)", 'byte length 0'],
			["get('é',1+1)", 'byte length 2'],
		] as const)
			compileError({ src: `export read = (s:String,i:Int32) { ${read} >> out }`, expected });
		compileError({ src: "main { 'é' >> { get($,2) >> out } }", expected: 'byte length 2' });
		compileError({ src: "main { 1 >> { ['é',2] >> get >> out } }", expected: 'byte length 2' });
		compileError({ src: "main { pair = ['é',Uint8(0)]; get(pair) >> out }", expected: 'parameter of type "Int32"' });
		compileError({ src: "main { pair = ['é',2]; pair >> get >> out }", expected: 'byte length 2' });
		compileError({ src: "main { pair = [text='é',offset=2]; pair >> get >> out }", expected: 'byte length 2' });
		compileError({ src: "export f = (s:'é'):Uint8 { get(s,2) }", expected: 'byte length 2' });
		compileError({ src: "main { s = 'x'; set(s,0,Uint8(1)) }", expected: 'Buffer<Uint8>' });
		compileError({ src: "extend get (s:String,i:Int32):Uint8 { Uint8(1) }; main {}", expected: 'ambiguous overload' });
	});

	s.test('Tuple get preserves borrowed buffer elements across allocation', (a: TestApi) => {
		const output = runBorrowedCall(a, `main {
			b = Buffer<Int32>(1); set(b,0,65);
			[b,0] >> get >> out;
			t = Buffer<Int32>(1); set(t,0,99);
			get(b,0) >> out
		}`);
		a.equalValues(output, ['65','65']);
	});

	s.test('String byte reads release temporaries without consuming the borrowed source', (a: TestApi) => {
		const output = runBorrowedCall(a, `
			make = (s:String): own String { 'x\${s}' };
			spin = (s:String,i:Int32): Uint8 {
				i == 0 ? get(s,0) : get(make(s),2) == get(i=2,s=make('xé')) ? spin(s,i-1) : Uint8(0)
			};
			main { spin(make('é'),100000) >> out }`);
		a.equalValues(output, ['120']);
	});

	h('String Literals', ({ h, match, expr }) => {
		match(`'variable length \\'string\\''`, 'string');
		match(
			`'
        Multiline
        String
    '`,
			'string',
		);
		expr({
			p: 'A literal may span lines; every source line break (LF, CRLF, lone CR) becomes exactly `\\n`, so content is independent of the file’s line-ending style. Normalization precedes escape decoding — an explicit `\\r` survives. Continuation-line indentation is kept as written.',
			src: "'a\nb' == 'a\r\nb'",
			ast: "(== 'a\nb' 'a\r\nb')",
			out: ['true'],
		});
		expr({
			src: "length('a\r\nb')",
			ast: "(call :length @intrinsic 'a\r\nb')",
			out: ['3'],
		});
		match(
			"'${1}+${1}=${1+1}'",
			'strhead',
			'number',
			'strmid',
			'number',
			'strmid',
			'number',
			'+',
			'number',
			'strtail',
		);
		match("'no holes'", 'string');

		h('Escape Sequences', ({ expr, compileError }) => {
			expr({
				src: `'line\\nA\\u{42}'`,
				ast: "'line\\nA\\u{42}'",
				out: ['line\nAB'],
			});
			expr({
				src: `'a\\nb\\rc\\td\\'e\\00f'`,
				ast: `'a\\nb\\rc\\td\\'e\\00f'`,
				out: ["a\nb\rc\td'e\0f"],
			});
			expr({
				src: `'\\41\\30\\"'`,
				ast: `'\\41\\30\\"'`,
				out: ['A0"'],
			});
			compileError({
				src: `main { '\\q' >> out }`,
				expected: 'Invalid string escape',
			});
		});

		h('Interpolation', ({ expr, compileError }) => {
			expr({
				src: "'${Char(65)}'",
				ast: `(interp (call typeident 65))`,
				out: ['A'],
			});
			expr({
				src: "'n=${5}'",
				ast: `(interp 5)`,
				out: ['n=5'],
			});
			expr({
				src: "'${Uint8(65)}'",
				ast: `(interp (call typeident 65))`,
				out: ['65'],
			});
			expr({
				src: "'${'x'}${'y'}'",
				ast: `(interp 'x' 'y')`,
				out: ['xy'],
			});
			expr({
				src: "'pre-${'mid'}-post'",
				ast: `(interp 'mid')`,
				out: ['pre-mid-post'],
			});
			expr({
				src: "'${'a'}${Char(66)}${'c'}'",
				ast: `(interp 'a' (call typeident 66) 'c')`,
				out: ['aBc'],
			});
			expr({
				src: "'a${'b${'c'}d'}e'",
				ast: `(interp (interp 'c'))`,
				out: ['abcde'],
			});
			expr({
				pre: "g: String = 'hi'",
				src: "'${g}!'",
				ast: `(interp :g)`,
				out: ['hi!'],
			});
			expr({
				src: "'${'ab'}${'c'}' == 'abc'",
				ast: `(== (interp 'ab' 'c') 'abc')`,
				out: ['true'],
			});
			expr({
				src: "'\\${x}'",
				ast: "'\\${x}'",
				out: ['${x}'],
			});
			compileError({
				src: "main { '${[1, 2]}' >> out }",
				expected: 'cannot convert',
			});
		});
	});

	h('Char', ({ expr, compileError }) => {
		expr({
			src: `String(Char(65))`,
			ast: `(call typeident (call typeident 65))`,
			out: ['A'],
		});
		expr({
			src: `String(Char(Uint8(66)))`,
			ast: `(call typeident (call typeident (call typeident 66)))`,
			out: ['B'],
		});
		compileError({
			src: `main { Char(65) + Char(66) >> out }`,
			expected: 'cannot be applied',
		});
		expr({
			src: `Char(0x110000) == Char(65533)`,
			ast: `(== (call typeident 1114112) (call typeident 65533))`,
			out: ['true'],
		});
		expr({
			src: `Char(0xD800) == Char(65533)`,
			ast: `(== (call typeident 55296) (call typeident 65533))`,
			out: ['true'],
		});
		expr({
			src: `Char(233)`,
			ast: `(call typeident 233)`,
			out: ['é'],
		});
		expr({
			src: `Char(8364)`,
			ast: `(call typeident 8364)`,
			out: ['€'],
		});
		expr({
			src: `Char(128512)`,
			ast: `(call typeident 128512)`,
			out: ['😀'],
		});
		expr({
			src: `Char(0x110000)`,
			ast: `(call typeident 1114112)`,
			out: ['�'],
		});
		expr({
			src: `length(String(Char(8364)))`,
			ast: `(call :length @intrinsic (call typeident (call typeident 8364)))`,
			out: ['3'],
		});
	});

	h('Function overloads', ({ expr, compileError }) => {
		expr({
			p: 'An overloaded name is a set of arms; a call selects the single arm whose parameter type accepts the argument. Dispatch is forward — the argument type chooses the arm — and never depends on the type expected of the result.',
			pre: 'size = (n: Int32): Int32 { n } | (s: String): Int32 { length(s) }',
			src: 'size(5)',
			ast: '(call :size 5)',
			out: ['5'],
		});
		expr({
			p: 'A different argument type selects a different arm of the same overload.',
			pre: 'size = (n: Int32): Int32 { n } | (s: String): Int32 { length(s) }',
			src: "size('abc')",
			ast: "(call :size 'abc')",
			out: ['3'],
		});
		expr({
			p: 'A narrower integer argument adopts a wider integer arm: `5` selects the `Int64` arm when no exact `Int32` arm exists — no `Int64(5)` needed.',
			pre: 'g = (n: Int64): Int64 { n + 1 } | (b: Bool): Int64 { 99 }',
			src: 'g(5)',
			ast: '(call :g 5)',
			out: ['6'],
		});
		expr({
			p: 'An exact arm still wins over an integer-widening one — `5` binds the `Int32` arm even when an `Int64` arm is present.',
			pre: 'h = (n: Int32): Int32 { n } | (n: Int64): Int32 { 0 }',
			src: 'h(5)',
			ast: '(call :h 5)',
			out: ['5'],
		});
		expr({
			pre: 'g2 = (b: Bool): Int64 { 99 } | (n: Int64): Int64 { n + 1 }',
			src: 'g2(5)',
			ast: '(call :g2 5)',
			out: ['6'],
		});
		compileError({
			p: 'Apart from mutable Void arms, overloads may preserve each first input type instead of sharing a result type. This permits width-preserving scalar operations without allowing unrelated functions to share a name.',
			src: 'f = (n: Int32): Int32 { n } | (s: String): Bool { length(s) == 0 }; main { f(5) >> out }',
			expected: 'must return the same type',
		});
		expr({
			p: 'A scalar overload may preserve the selected input width in its return type.',
			pre: 'same = (x: Float32): Float32 { x } | (x: Float64): Float64 { x }',
			src: 'same(Float32(1.5))',
			ast: '(call :same (call typeident 1.5))',
			out: ['1.5'],
		});
		const mutate = '(b: var Buffer<Int32>): Void { set(b,0,7) }';
		const preserve = '(n: Int32): Int32 { n }';
		for (const pre of [
			`keep = ${mutate} | ${preserve}`,
			`keep = ${preserve} | ${mutate}`,
			`keep = ${preserve}; extend keep ${mutate}`,
			`keep = ${mutate}; extend keep ${preserve}`,
		]) {
			expr({
				p: 'A mutable Void arm can accompany a receiver-preserving arm in either order.',
				pre,
				src: 'keep(5)',
				ast: '(call :keep 5)',
				out: ['5'],
			});
		}
		compileError({
			p: 'A mutable Void arm cannot overlap a receiver-preserving arm.',
			src: `keep = ${mutate} | (b: own Buffer<Int32>): own Buffer<Int32> { b }; main {}`,
			expected: 'ambiguous overload',
		});
		compileError({
			p: 'Two arms may not accept the same input type. Overload resolution must have a single answer, so a dispatch with two arms for one parameter type is rejected as ambiguous rather than silently preferring one.',
			src: 'f = (n: Int32): Int32 { n } | (m: Int32): Int32 { m }; main { f(5) >> out }',
			expected: 'ambiguous overload',
		});
		expr({
			p: '`extend name (param: T): R { … }` adds an arm to an existing overload, dispatched by `T` like any other arm — how an overload defined in one place gains new input types elsewhere.',
			pre: 'size = (n: Int32): Int32 { n }; extend size (s: String): Int32 { length(s) }',
			src: "size('abc')",
			ast: "(call :size 'abc')",
			out: ['3'],
		});
			expr({
				p: 'A built-in function may gain a user-defined arm while retaining its intrinsic behavior for existing inputs.',
				pre: `extend get (s: Int32, i: Int32): Int32 { s + i };
b = Buffer<Int32>(1)`,
				src: "(set(b, 0, 7) ?? (get(b, 0) >> Int32 { get(3, 2) + $ } | Error { $ }))",
				ast: "(?? (call :set @intrinsic (, :b 0 7)) (>> (call :get (, :b 0)) (| (fn (parameter ? typeident ?) (next (+ (call :get (, 3 2)) $))) (fn (parameter ? typeident ?) (next $)))))",
			out: ['12'],
		});
			expr({
				p: 'An extended mutating built-in dispatches to the user arm without replacing its intrinsic arm.',
				pre: `extend set (s: String, i: Int32, value: Int32): Void { value >> out };
b = Buffer<Int32>(1)`,
				src: "(set(b, 0, 3) ?? set('abc', 0, 9) ?? (get(b, 0) >> Int32 { $ } | Error { $ }))",
				ast: "(?? (call :set (, :b 0 3)) (?? (call :set (, 'abc' 0 9)) (>> (call :get (, :b 0)) (| (fn (parameter ? typeident ?) (next $)) (fn (parameter ? typeident ?) (next $))))))",
			out: ['9', '3'],
		});
		compileError({
			p: '`extend` may only add to a name that is already an overload. Extending an undefined name is an error, so a misspelling cannot silently create a new one-arm function.',
			src: 'extend nope (n: Int32): Int32 { n }; main { }',
			expected: 'not a dispatch',
		});
		compileError({
			p: 'An extension must follow the same result rules as the original arms.',
			src: 'size = (n: Int32): Int32 { n }; extend size (s: String): Bool { true }; main { size(5) >> out }',
			expected: 'must return the same type',
		});
		compileError({
			p: 'A built-in extension must preserve the built-in dispatch return contract.',
			src: "extend set (s: String, i: Int32, value: Int32): Int32 { value }; main { }",
			expected: 'must return the same type',
		});
		compileError({
			p: 'An `extend` arm may not accept an input type an existing arm already handles; overlapping arms are rejected as ambiguous, exactly as within a single definition.',
			src: 'size = (n: Int32): Int32 { n }; extend size (m: Int32): Int32 { m }; main { size(5) >> out }',
			expected: 'ambiguous overload',
		});
		compileError({
			p: 'A built-in extension may not overlap the intrinsic arm.',
			src: 'extend get (b: Buffer<Int32>, i: Int32): Int32 { 0 }; main { }',
			expected: 'ambiguous overload',
		});
	});

	h('Type constructors', ({ expr, compileError }) => {
		compileError({
			p: 'A constructor must change or establish a type; constructing a value already typed as the target is redundant.',
			src: 'main { Int32(123) >> out }',
			expected:
				'Redundant type constructor `Int32`; the argument is already `Int32`.',
		});
		compileError({
			src: 'main { n: Int64 = 123; Int64(n) >> out }',
			expected:
				'Redundant type constructor `Int64`; the argument is already `Int64`.',
		});
		compileError({
			src: "main { s: String = '${1}'; String(s) >> out }",
			expected:
				'Redundant type constructor `String`; the argument is already `String`.',
		});
		expr({
			p: 'A constructor remains valid when it converts a value from a distinct type.',
			pre: 'widen = (n: Int32): Int64 { Int64(n) }',
			src: 'widen(123)',
			ast: '(call :widen 123)',
			out: ['123'],
		});
		expr({
			p: 'A type used as a call is its constructor — an overload keyed by the type whose success type is the constructed type. `String(x)` converts a value to its textual form by dispatching on the input type (the former `toString`, now retired).',
			src: 'String(true)',
			ast: '(call typeident :true)',
			out: ['true'],
		});
		expr({
			p: 'A narrower int widens to a wider int arm, the dispatch rule.',
			src: 'String(Uint8(200))',
			ast: '(call typeident (call typeident 200))',
			out: ['200'],
		});
		expr({
			p: 'A string literal may establish `String`; its literal type is distinct from an existing `String` value.',
			src: "String('already')",
			ast: "(call typeident 'already')",
			out: ['already'],
		});
		expr({
			p: 'A type’s default constructor takes its own structural value — the explicit spelling of the structural-to-nominal re-brand. A field-less error constructs with `Boom()` (the trace slot gives it existence); a plain type with no structure cannot even be declared.',
			pre: 'type Point = [ x: Int32, y: Int32 ]; dist = (p: Point): Int32 { p.x + p.y }',
			src: 'dist(Point([ x = 3, y = 4 ]))',
			ast: '(call :dist (call typeident (data (, (propdef :x ? 3) (propdef :y ? 4)))))',
			out: ['7'],
		});
		compileError({
			p: 'A structureless type is Void itself (`[]` is Void) — it has no values, so the declaration is rejected, not just its construction.',
			src: 'type Unit = []; main { }',
			expected: 'has no structure',
		});
		compileError({
			src: 'type Unit = Void; main { }',
			expected: 'has no structure',
		});
		compileError({
			src: 'type Point = [ x: Int32, y: Int32 ]; main { p = Point([ z = 1 ]); p.x >> out }',
			expected: 'not assignable to "Point"',
		});
		expr({
			p: '`extend String (…): String` adds a to-text arm for a new input type: this is how a user type gains a `String(x)` conversion, and how the built-in `Int32`/`Bool` arms are themselves defined.',
			pre: "type Celsius = Int32; extend String (c: Celsius): String { 'cold' }",
			src: 'String(Celsius(5))',
			ast: '(call typeident (call typeident 5))',
			out: ['cold'],
		});
		compileError({
			p: 'A constructor must return its target on success. UTF-8 decoding also reports InvalidUtf8; unrelated result types are rejected.',
			src: 'type Celsius = Int32; extend String (c: Celsius): Int32 { 0 }; main { String(Celsius(5)) >> out }',
			expected: 'must return String',
		});
	});

	h('Data Blocks', ({ expr, compileError, rule }) => {
		expr({
			p: 'A data block is fixed-shape tuple or record storage. Labels use `name = value`, are unique compile-time aliases for positions, and disappear during iteration. Labeled and positional members may be mixed; every member remains accessible through the single `.` operator by label or constant numeric position.',
			src: `[ 'string', 2, true, 4.5 ]`,
			ast: `(data (, 'string' 2 :true 4.5))`,
		});
		expr({
			src: `[ 10 ] == 10`,
			ast: `(== (data 10) 10)`,
			out: ['true'],
		});
		expr({
			src: `[ label = 'string', 2 ]`,
			ast: `(data (, (propdef :label ? 'string') 2))`,
		});
		expr({
			src: `[name = 3, 41, last = 5]`,
			ast: `(data (, (propdef :name ? 3) 41 (propdef :last ? 5)))`,
		});
		expr({
			src: `[name = 3, [40, 41], last = 5]`,
			ast: `(data (, (propdef :name ? 3) (data (, 40 41)) (propdef :last ? 5)))`,
		});
		expr({
			src: `[ first = 'a', second = 'b' ].first`,
			ast: `(. (data (, (propdef :first ? 'a') (propdef :second ? 'b'))) :first)`,
			out: ['a'],
		});
		expr({
			src: `[ 10, 20, 30 ].1`,
			ast: `(. (data (, 10 20 30)) 1)`,
			out: ['20'],
		});
		expr({
			src: `[ x = 10, y = 20 ].0`,
			ast: `(. (data (, (propdef :x ? 10) (propdef :y ? 20))) 0)`,
			out: ['10'],
		});
		expr({
			pre: `double = (n: Int32): Int32 { n + n }; ops = [ d = double ]`,
			src: `ops.d(5)`,
			ast: `(call (. :ops :d) 5)`,
			out: ['10'],
		});
		expr({
			src: `[ 1, x = 2, 3 ]`,
			ast: `(data (, 1 (propdef :x ? 2) 3))`,
		});
		compileError({
			src: `main { [ x = 1, x = 2 ] >> out }`,
			expected: 'Duplicate label "x"',
		});
		compileError({
			src: `main { [ name: var = 'Alice' ] >> out }`,
			expected: '`var` is valid only',
		});
		rule({
			p: 'Positional members type like labeled ones wherever they appear \u2014 `d.0` is the member, not a fallback scalar.',
			src: `main { d = [ 'abcd\${7}', 42 ]; length(d.0) >> out; d.1 >> out }`,
			ast: `(root (main (def :d ? (data (, (interp 7) 42))) (>> (call :length @intrinsic (. :d 0)) :out) (>> (. :d 1) :out)))`,
			out: ['5', '42'],
		});
		rule({
			p: 'Positional access chains: `d.1.0` reads member 1 then member 0 — a `.N` right after a member dot is another index, not a decimal, so `d.1.0` is `(d.1).0`.',
			src: `main { d = [ 9, [ 7, 8 ] ]; d.1.0 >> out }`,
			ast: `(root (main (def :d ? (data (, 9 (data (, 7 8))))) (>> (. (. :d 1) 0) :out)))`,
			out: ['7'],
		});
		rule({
			src: `main { g = [ [ 1, 2 ], [ 3, 4 ] ]; g.0.1 >> out; g.1.0 >> out }`,
			ast: `(root (main (def :g ? (data (, (data (, 1 2)) (data (, 3 4))))) (>> (. (. :g 0) 1) :out) (>> (. (. :g 1) 0) :out)))`,
			out: ['2', '3'],
		});
		rule({
			p: 'A decimal is still a float except right after a member dot — `3.14` is one float token; only the `.N` following a member access is an index.',
			src: `main { 3.14 >> out; x = [ 5, 6 ]; x.1 >> out }`,
			ast: `(root (main (>> 3.14 :out) (def :x ? (data (, 5 6))) (>> (. :x 1) :out)))`,
			out: ['3.14', '6'],
		});
		rule({
			p: 'A one-element block collapses to its element \u2014 as a value (`[x]` is `x`) and as a type (`[T]` is `T`); `[\u2026]` is a fixed product, not a variable-length collection. So a `[String]` parameter is a `String`.',
			src: `wrap = (t: [String]): Int32 { length(t) };
main { wrap('hello') >> out }`,
			ast: `(root (def :wrap ? (fn (parameter :t (data (propdef ? typeident ?)) ?) typeident (next (call :length @intrinsic :t)))) (main (>> (call :wrap 'hello') :out)))`,
			out: ['5'],
		});
		rule({
			src: `bump = (n: [Int32]): Int32 { n + 1 };
main { bump(41) >> out }`,
			ast: `(root (def :bump ? (fn (parameter :n (data (propdef ? typeident ?)) ?) typeident (next (+ :n 1)))) (main (>> (call :bump 41) :out)))`,
			out: ['42'],
		});
		compileError({
			p: 'Because `[String]` is `String`, a multi-element block is a distinct product type and is rejected \u2014 not silently misread as a one-element collection.',
			src: `wrap = (t: [String]): Int32 { length(t) };
main { wrap([ 'p', 'q' ]) >> out }`,
			expected: 'not assignable',
		});
		expr({
			p: 'Piping passes a data block as one value. Iteration is explicit through `each`, which emits the member values without their labels.',
			src: `[ 1, 2 ] >> each`,
			ast: `(>> (data (, 1 2)) :each)`,
			out: ['1', '2'],
		});
		// Streaming non-Int32 elements: the scalar-lift slot must use the
		// element's wasm type (e.g. f64), not a hardcoded i32.
		expr({
			src: `[ 1.5, 2.5, 3.5 ] >> each`,
			ast: `(>> (data (, 1.5 2.5 3.5)) :each)`,
			out: ['1.5', '2.5', '3.5'],
		});
		expr({
			src: `reverse([ 1.5, 2.5, 3.5 ])`,
			ast: `(call :reverse (data (, 1.5 2.5 3.5)))`,
			out: ['3.5', '2.5', '1.5'],
		});
		expr({
			pre: `sum = (b) { b.0 + b.1 }`,
			src: `[ 10, 20 ] >> sum`,
			ast: `(>> (data (, 10 20)) :sum)`,
			out: ['30'],
		});
		expr({
			src: `[ x = 1, y = 2 ] >> each`,
			ast: `(>> (data (, (propdef :x ? 1) (propdef :y ? 2))) :each)`,
			out: ['1', '2'],
		});
		expr({
			src: `([ [1, 2], [3, 4] ].1).0`,
			ast: `(. (. (data (, (data (, 1 2)) (data (, 3 4)))) 1) 0)`,
			out: ['3'],
		});
		expr({
			src: `[ [1, 2], [3, 4] ] >> each >> each`,
			ast: `(>> (data (, (data (, 1 2)) (data (, 3 4)))) :each :each)`,
			out: ['1', '2', '3', '4'],
		});
		rule({
			src: `main { [ [1, 2], [3, 4] ] >> each >> (p) { p.0 * p.1 } >> out }`,
			ast: `(root (main (>> (data (, (data (, 1 2)) (data (, 3 4)))) :each (fn (parameter :p ? ?) (next (* (. :p 0) (. :p 1)))) :out)))`,
			out: ['2', '12'],
		});
		compileError({
			src: `main { [1, 2] >> each >> Int32:Int32 { 'oops' } >> out }`,
			expected: 'is not assignable',
		});
		rule({
			p: 'A block never splices: its items are its elements, labeled or not. `each` over record elements yields each element as a unit — a borrow of the block — so collections of records stream, index, and zip as written.',
			src: `type Point = [ x: Int32, y: Int32 ];
main { ps = [ [ x = 1, y = 2 ], [ x = 3, y = 4 ] ]; length(ps) >> out; ps >> each >> (p: Point) { p.x + p.y } >> out }`,
			ast: `(root (type :Point (data (, (propdef :x typeident ?) (propdef :y typeident ?)))) (main (def :ps ? (data (, (data (, (propdef :x ? 1) (propdef :y ? 2))) (data (, (propdef :x ? 3) (propdef :y ? 4)))))) (>> (call :length @intrinsic :ps) :out) (>> :ps :each (fn (parameter :p typeident ?) (next (+ (. :p :x) (. :p :y)))) :out)))`,
			out: ['2', '3', '7'],
		});
	});

	h('Code Blocks', ({ expr, ast, h, compileError }) => {
		expr({
			p: 'A call uses parentheses and passes one argument value. Multiple arguments form one data block that the parameter list destructures; juxtaposition is never a call.',
			src: `(a) { a }`,
			ast: `(fn (parameter :a ? ?) (next :a))`,
		});
		expr({
			src: `(a: Int32, b: Int32) { a + b }`,
			ast: `(fn (parameter :a typeident ?) (parameter :b typeident ?) (next (+ :a :b)))`,
		});
		ast({
			src: `helper = (f: Fn) { { f() } }`,
			ast: `(def :helper ? (fn (parameter :f typeident ?) (next (fn (next (call :f ?))))))`,
		});
		expr({
			src: `[value = 5] >> { 10 + $.value }`,
			ast: `(>> (data (propdef :value ? 5)) (fn (next (+ 10 (. $ :value)))))`,
			out: ['15'],
		});
		expr({
			src: `{ 1 + 2 }`,
			ast: `(fn (next (+ 1 2)))`,
			out: ['3'],
		});
		expr({
			src: `{ 1, 2, 3 }`,
			ast: `(fn (next (, 1 2 3)))`,
			out: ['1', '2', '3'],
		});
		expr({
			src: `{ }`,
			ast: `(fn)`,
			out: [],
		});
		compileError({
			src: `main { () { } >> out }`,
			expected: 'Empty `() { }`',
		});
		compileError({
			src: `main { { next 1 } >> out }`,
			expected: '`next` is not allowed',
		});
		compileError({
			src: `main { { done } >> out }`,
			expected: '`done`',
		});
		compileError({
			src: `main { { break } >> out }`,
			expected: '`break`',
		});
		compileError({
			src: `f = { next next 1; }; main { f() >> out }`,
			expected: 'Expected expression',
		});
		compileError({
			src: `f = (x: Int32) { x }; main { f(next 1) >> out }`,
			expected: 'Expected ")"',
		});
		expr({
			pre: `x = { $ }`,
			src: `x(1, 2, 3)`,
			ast: `(call :x (, 1 2 3))`,
			out: ['1', '2', '3'],
		});
		expr({
			pre: `add = (a: Int32, b: Int32): Int32 { a + b }`,
			src: `add(b = 1, a = 2)`,
			ast: `(call :add (, (propdef :b ? 1) (propdef :a ? 2)))`,
			out: ['3'],
		});
		expr({
			pre: `addOne = (n: Int32 = 41): Int32 { n + 1 }`,
			src: `addOne(void)`,
			ast: `(call :addOne :void)`,
			out: ['42'],
		});

		h('Inline pipe functions', ({ testBlock }) => {
			testBlock({
				p: 'An inline pipe function may pass captured Copy-valued parameters to a named function.',
				src: `g = (a: Int32, b: Int32): Int32 { a + b };
f = (a: Int32, b: Int32): Int32 {
	g(a, b) >> (n: Int32): Int32 { n + g(a, b) }
};
#test { equal(target(), 6) }
export target = (): Int32 { f(1, 2) }`,
				out: [],
			});
			testBlock({
				p: 'The result of an inline pipe function remains available to a local binding.',
				src: `g = (a: Int32, b: Int32): Int32 { a + b };
f = (a: Int32, b: Int32) {
	value = g(a, b) >> (n: Int32): Int32 { n + g(a, b) };
	out(a);
	value >> out
};
#test { target() }
export target = () { f(1, 2) }`,
				out: ['1', '6'],
			});
			testBlock({
				p: 'A life-like inline pipe function may call a named function with captured arguments.',
				src: `neighbours = (index: Int32, current: Buffer<Uint8>): Int32 { 2 };
cell = (index: Int32, current: Buffer<Uint8>): Uint8 { Uint8(1) };
nextCell = (index: Int32, current: Buffer<Uint8>): Uint8 {
	neighbours(index, current) >> (count: Int32): Uint8 {
		count == 3 ||
		(count == 2 && cell(index, current) == Uint8(1))
			? Uint8(1)
			: Uint8(0)
	}
};
#test { equal(target(), Uint8(1)) }
export target = (): Uint8 { nextCell(0, Buffer<Uint8>(1)) }`,
				out: [],
			});
		});

		h('Recursion', ({ rule }) => {
			rule({
				src: `factorial = (n: Int32): Int32 { (n <= 1) ? 1 : n * factorial(n - 1) }; main { factorial(0) >> out; factorial(1) >> out; factorial(2) >> out; factorial(3) >> out; factorial(4) >> out; factorial(5) >> out; }`,
				ast: '(root (def :factorial ? (fn (parameter :n typeident ?) typeident (next (? (<= :n 1) 1 (* :n (call :factorial (- :n 1))))))) (main (>> (call :factorial 0) :out) (>> (call :factorial 1) :out) (>> (call :factorial 2) :out) (>> (call :factorial 3) :out) (>> (call :factorial 4) :out) (>> (call :factorial 5) :out)))',
				out: ['1', '1', '2', '6', '24', '120'],
			});

			rule({
				src: `fib = (n: Int32): Int32 { n <= 1 ? n : fib(n - 1) + fib(n - 2) }; main { fib(0) >> out; fib(1) >> out; fib(2) >> out; fib(3) >> out; fib(4) >> out; fib(5) >> out; fib(6) >> out; }`,
				ast: '(root (def :fib ? (fn (parameter :n typeident ?) typeident (next (? (<= :n 1) :n (+ (call :fib (- :n 1)) (call :fib (- :n 2))))))) (main (>> (call :fib 0) :out) (>> (call :fib 1) :out) (>> (call :fib 2) :out) (>> (call :fib 3) :out) (>> (call :fib 4) :out) (>> (call :fib 5) :out) (>> (call :fib 6) :out)))',
				out: ['0', '1', '1', '2', '3', '5', '8'],
			});

			rule({
				src: `ackermann = (m: Int32, n: Int32): Int32 { m == 0 ? n + 1 : (n == 0 ? ackermann(m - 1, 1) : (ackermann(m - 1, ackermann(m, n - 1)))) }; main { ackermann(1, 3) >> out; ackermann(2, 3) >> out; ackermann(3, 3) >> out; ackermann(1, 5) >> out; ackermann(2, 5) >> out; ackermann(3, 5) >> out; }`,
				ast: `(root (def :ackermann ? (fn (parameter :m typeident ?) (parameter :n typeident ?) typeident (next (? (== :m 0) (+ :n 1) (? (== :n 0) (call :ackermann (, (- :m 1) 1)) (call :ackermann (, (- :m 1) (call :ackermann (, :m (- :n 1)))))))))) (main (>> (call :ackermann (, 1 3)) :out) (>> (call :ackermann (, 2 3)) :out) (>> (call :ackermann (, 3 3)) :out) (>> (call :ackermann (, 1 5)) :out) (>> (call :ackermann (, 2 5)) :out) (>> (call :ackermann (, 3 5)) :out)))`,
				out: ['5', '9', '61', '7', '13', '253'],
			});

			// A function used as its OWN pipe stage (`(n - 1) >> f` inside `f`)
			// must compile — the stage inliner emits a real recursive call on
			// self-reference instead of inlining its own body forever (which
			// overflowed the compiler). No `out`: this fn has no base case, so we
			// only assert the compiler terminates and produces a module.
			rule({
				src: `f = (n: Int32): Int32 { (n - 1) >> f }; main { f(3) >> out }`,
				ast: `(root (def :f ? (fn (parameter :n typeident ?) typeident (next (>> (- :n 1) :f)))) (main (>> (call :f 3) :out)))`,
			});

			// Self-pipe recursion with a base case runs and returns a value: the
			// recursive `(n - 1) >> f` stage is a real call, the ternary branch
			// leaves its value (it does not emit into the outer `>> out`).
			rule({
				src: `f = (n: Int32): Int32 { n <= 0 ? 100 : ((n - 1) >> f) }; main { f(3) >> out }`,
				ast: `(root (def :f ? (fn (parameter :n typeident ?) typeident (next (? (<= :n 0) 100 (>> (- :n 1) :f))))) (main (>> (call :f 3) :out)))`,
				out: ['100'],
			});

			// The final self stage of a pipe lowers to the function loop backedge,
			// so self-pipe recursion stays flat — 1M deep does not grow the stack.
			rule({
				src: `f = (n: Int32): Int32 { n <= 0 ? 100 : ((n - 1) >> f) }; main { f(1000000) >> out }`,
				ast: `(root (def :f ? (fn (parameter :n typeident ?) typeident (next (? (<= :n 0) 100 (>> (- :n 1) :f))))) (main (>> (call :f 1000000) :out)))`,
				out: ['100'],
				wasm: {
					fn: 'f',
					loop: true,
					tailCalls: 0,
					selfTailCalls: 0,
					locals: [0x7f],
				},
			});
		});

		h('Emitting Values', ({ expr }) => {
			expr({
				pre: `emitValues = { next(1, 2, 3); done; }`,
				src: `emitValues()`,
				ast: `(call :emitValues ?)`,
				out: ['1', '2', '3'],
			});
			expr({
				pre: `emit = { next(1, 2); done; }`,
				src: `emit() >> { $ + 1 }`,
				ast: `(>> (call :emit ?) (fn (next (+ $ 1))))`,
				out: ['2', '3'],
			});
			expr({
				pre: `emit = { done }`,
				src: `emit() >> { $ + 1 }`,
				ast: `(>> (call :emit ?) (fn (next (+ $ 1))))`,
				out: [],
			});
			expr({
				pre: `emit = { next(1, 2); done; }`,
				src: `emit() >> { $, $ + 10 }`,
				ast: `(>> (call :emit ?) (fn (next (, $ (+ $ 10)))))`,
				out: ['1', '11', '2', '12'],
			});
		});

		h('Completion', ({ expr }) => {
			expr({
				pre: 'demo = { next(1); done; next(2); }',
				src: 'demo()',
				ast: '(call :demo ?)',
				out: ['1'],
			});
		});

		h('Chaining', ({ expr }) => {
			expr({
				pre: `
a = {
	add4 = (a: Int32) { a + 4 };
	times2 = (a: Int32) { a * 2 };
	add4times2 = { $ >> add4 >> times2 };
	next(10 >> add4times2);
}`,
				src: `a()`,
				ast: '(call :a ?)',
				out: ['28'],
			});
		});

		h('Re-emission & propagation', ({ rule, compileError }) => {
			compileError({
				src: `inner = { next(1, 2); done; }; outer = { inner(); next(99); done; }; main { outer() >> out }`,
				expected: 'value is not consumed',
			});
			rule({
				src: `inner = { next(1, 2); done; }; outer = { next inner(); next(99); done; }; main { outer() >> out }`,
				ast: `(root (def :inner ? (fn (next (, 1 2)) done)) (def :outer ? (fn (next (call :inner ?)) (next 99) done)) (main (>> (call :outer ?) :out)))`,
				out: ['1', '2', '99'],
			});
			rule({
				src: `inner = { next(1, 2); done; }; outer = { inner() }; main { outer() >> out }`,
				ast: `(root (def :inner ? (fn (next (, 1 2)) done)) (def :outer ? (fn (next (call :inner ?)))) (main (>> (call :outer ?) :out)))`,
				out: ['1', '2'],
			});
			compileError({
				src: `outer = { { next(1, 2); done; }; next(99); done; }; main { outer() >> out }`,
				expected: 'value is not consumed',
			});
		});
	});

	h('Anonymous Blocks (Shape 1: untyped `{ body }`)', ({ p }) => {
		p(
			`Anonymous blocks \`{ body }\` are first-class function values. The body has two forms:
			 (1) auto-emit — value-expressions separated by \`,\` (no \`;\`), each auto-emits;
			 (2) statement body — statements separated by \`;\`, using \`next\` to emit.
			 Inside the block, \`$\` is the upstream value or call argument.`,
			({ expr, compileError }) => {
				expr({
					src: `{ }`,
					ast: `(fn)`,
					out: [],
				});
				expr({
					src: `{ 5 }`,
					ast: `(fn (next 5))`,
					out: ['5'],
				});
				expr({
					src: `{ 1, 2, 3 }`,
					ast: `(fn (next (, 1 2 3)))`,
					out: ['1', '2', '3'],
				});
				expr({
					src: `5 >> { $ + 1 }`,
					ast: `(>> 5 (fn (next (+ $ 1))))`,
					out: ['6'],
				});
				expr({
					src: `[x = 10] >> { $.x }`,
					ast: `(>> (data (propdef :x ? 10)) (fn (next (. $ :x))))`,
					out: ['10'],
				});
				expr({
					src: `{ next 5; next 6; }`,
					ast: `(fn (next 5) (next 6))`,
					out: ['5', '6'],
				});
				expr({
					src: `loop >> { break }`,
					ast: `(>> loop (fn break))`,
					out: [],
				});
				compileError({
					src: `main { { next 5 } >> out }`,
					expected: '`next` is not allowed',
				});
				compileError({
					src: `identity = (n: Int32): Int32 { next n }; main { identity(5) >> out }`,
					expected: '`next` is not allowed',
				});
				compileError({
					src: `main { { done } >> out }`,
					expected: '`done`',
				});
				compileError({
					src: `main { { 5; 6; } >> out }`,
					expected: 'no emission',
				});
			},
		);
	});

	h('Anonymous Blocks (Shape 2: type-prefix `T { body }`)', ({ p }) => {
		p(
			`A type expression followed by \`{ body }\` annotates the implicit \`$\` parameter
			 with type \`T\`. The body is auto-emit; emitted values determine the return type.
			 The type prefix may be: a simple typeident (\`Int32\`), a union (\`Int32 | String\`),
			 a tuple (\`[Int32, String]\`), or a labeled record (\`[a: Int32, b: Int32]\`).`,
			({ expr, compileError }) => {
				expr({
					src: `5 >> Int32 { $ + 1 }`,
					ast: `(>> 5 (fn (parameter ? typeident ?) (next (+ $ 1))))`,
					out: ['6'],
				});
				expr({
					src: `5 >> Int32 { 1, 2, 3 }`,
					ast: `(>> 5 (fn (parameter ? typeident ?) (next (, 1 2 3))))`,
					out: ['1', '2', '3'],
				});
				expr({
					pre: `type Fail = Error & [ code: Int32 ]; fail = (): Fail { [ code = 7 ] }; risky = (n: Int32): Int32 | Fail { n > 0 ? n : fail() }`,
					src: `risky(0) >> Int32 { $ + 1 } | Error { 99 }`,
					ast: `(>> (call :risky 0) (| (fn (parameter ? typeident ?) (next (+ $ 1))) (fn (parameter ? typeident ?) (next 99))))`,
					out: ['99'],
				});
				expr({
					src: `true >> Bool { $ }`,
					ast: `(>> :true (fn (parameter ? typeident ?) (next $)))`,
					out: ['true'],
				});
				expr({
					pre: `mixed = (): Int32 | String { 42 }`,
					src: `mixed() >> Int32 | String { $ }`,
					ast: `(>> (call :mixed ?) (fn (parameter ? typeident ?) (next $)))`,
					out: ['42'],
				});
				expr({
					src: `[1, 'hi'] >> [Int32, String] { $.0 }`,
					ast: `(>> (data (, 1 'hi')) (fn (parameter ? (data (, (propdef ? typeident ?) (propdef ? typeident ?))) ?) (next (. $ 0))))`,
					out: ['1'],
				});
				expr({
					src: `[a = 10, b = 20] >> [a: Int32, b: Int32] { $.a + $.b }`,
					ast: `(>> (data (, (propdef :a ? 10) (propdef :b ? 20))) (fn (parameter ? (data (, (propdef :a typeident ?) (propdef :b typeident ?))) ?) (next (+ (. $ :a) (. $ :b)))))`,
					out: ['30'],
				});
				compileError({
					src: `main { 5 >> Int32 { } >> out }`,
					expected: 'empty',
				});
				compileError({
					src: `main { 5 >> Int32 { done } }`,
					expected: 'done-only',
				});
				compileError({
					src: `main { 5 >> [1, 2] { $ } >> out }`,
					expected: 'expected type',
				});
			},
		);
	});

	h(
		'Anonymous Blocks (Shape 3: type-prefix with return `T:R { body }`)',
		({ p }) => {
			p(
				`A type-prefix block may assert its output via \`T:R\`; the body
			 (auto-emit or statement body) must produce exactly that signature.
			 \`T:Void\` explicitly describes a terminal stage that emits nothing.`,
				({ expr, compileError, rule }) => {
					expr({
						src: `5 >> Int32:Int32 { $ * 2 }`,
						ast: `(>> 5 (fn (parameter ? typeident typeident) (next (* $ 2))))`,
						out: ['10'],
					});
					expr({
						src: `5 >> Int32:Bool { $ > 0 }`,
						ast: `(>> 5 (fn (parameter ? typeident typeident) (next (> $ 0))))`,
						out: ['true'],
					});
					rule({
						src: `main { 5 >> Int32 { out($) } }`,
						ast: `(root (main (>> 5 (fn (parameter ? typeident ?) (next (call :out $))))))`,
						out: ['5'],
					});
					rule({
						src: `main { [1, 2, 3] >> each >> Int32 { out($) } }`,
						ast: `(root (main (>> (data (, 1 2 3)) :each (fn (parameter ? typeident ?) (next (call :out $))))))`,
						out: ['1', '2', '3'],
					});
					expr({
						src: `5 >> Int32:Int32 { next $; next $ + 1; }`,
						ast: `(>> 5 (fn (parameter ? typeident typeident) (next $) (next (+ $ 1))))`,
						out: ['5', '6'],
					});
					compileError({
						src: `main { 5 >> Int32:Int32 { 'oops' } >> out }`,
						expected: 'is not assignable',
					});
					compileError({
						src: `main { 5 >> Int32 { out($) } >> Int32 { $ + 1 } >> out }`,
						expected: 'unreachable',
					});
					rule({
						src: `main { 5 >> Int32:Void { out($) } }`,
						ast: `(root (main (>> 5 (fn (parameter ? typeident typeident) (next (call :out $))))))`,
						out: ['5'],
					});
				},
			);
		},
	);

	h(
		'Anonymous Blocks (Shape 4: literal-type prefix `:T { body }`)',
		({ p }) => {
			p(
				`A leading colon followed by a literal type creates an anonymous-slot block matching that literal type.
			 Use this for matching literal values (\`true\`, \`false\`, \`0\`, \`'on'\`, etc.).
			 Uppercase/named types use Shape 2 (\`T { body }\`) without the leading colon —
			 \`:Int32 { ... }\` is a compile error. Parens around a single anonymous slot
			 (\`(:T) { ... }\`) are likewise an error; the bare \`:T { ... }\` is canonical.`,
				({ expr, compileError }) => {
					expr({
						src: `true >> :true { 1 }`,
						ast: `(>> :true (fn (parameter ? typeident ?) (next 1)))`,
						out: ['1'],
					});
					expr({
						src: `false >> :false { 0 }`,
						ast: `(>> :false (fn (parameter ? typeident ?) (next 0)))`,
						out: ['0'],
					});
					expr({
						pre: `check = (n: Int32): Bool { n > 0 }`,
						src: `check(5) >> :true { 'positive' } | :false { 'non-positive' }`,
						ast: `(>> (call :check 5) (| (fn (parameter ? typeident ?) (next 'positive')) (fn (parameter ? typeident ?) (next 'non-positive'))))`,
						out: ['positive'],
					});
					compileError({
						src: `main { loop >> :true { break } >> out }`,
						expected: 'does not consume',
					});
					expr({
						pre: `mode = (): 'on' | 'off' { 'on' }`,
						src: `mode() >> :'on' { 'enabled' } | :'off' { 'disabled' }`,
						ast: `(>> (call :mode ?) (| (fn (parameter ? typeident ?) (next 'enabled')) (fn (parameter ? typeident ?) (next 'disabled'))))`,
						out: ['enabled'],
					});
					expr({
						src: `0 >> :0 | false | '' { 'falsy' }`,
						ast: `(>> 0 (fn (parameter ? typeident ?) (next 'falsy')))`,
						out: ['falsy'],
					});
					compileError({
						src: `main { 5 >> :Int32 { $ } >> out; }`,
						expected: 'use `Int32`',
					});
					compileError({
						src: `main { 5 >> (:Int32) { $ } >> out }`,
						expected: 'Parens',
					});
					compileError({
						pre: `check = (n: Int32): Bool { n > 0 }`,
						src: `main { check(5) >> :true { 1 } >> out }`,
						expected: 'does not consume',
					});
				},
			);
		},
	);

	h(
		'Anonymous Blocks (Shape 6: single-named slot `(name: T) { body }`)',
		({ p }) => {
			p(
				`\`(name: T) { body }\` is a single-slot pattern that matches by type and binds the
			 whole upstream value to a local name. Match rule: if upstream type equals/conforms
			 to \`T\`, bind. There is no field projection — to access one field of a multi-field
			 record, use Shape 2 (\`[a: T, b: T] { $.b }\`).

			 Body forms follow Shape 1: a single value-expression auto-emits; a statement body
			 (with \`;\`) uses \`next\` for emissions. A statement body whose only statements are
			 \`next\` of value-expressions is reducible — the compiler forces the shorter comma form.`,
				({ expr, compileError }) => {
					expr({
						src: `5 >> (n: Int32) { n + 1 }`,
						ast: `(>> 5 (fn (parameter :n typeident ?) (next (+ :n 1))))`,
						out: ['6'],
					});
					expr({
						pre: `type Fail = Error & [ code: Int32 ]; fail = (): Fail { [ code = 7 ] }; risky = (n: Int32): Int32 | Fail { n > 0 ? n : fail() }`,
						src: `risky(0) >> Int32 { $ } | (e: Fail) { e.code }`,
						ast: `(>> (call :risky 0) (| (fn (parameter ? typeident ?) (next $)) (fn (parameter :e typeident ?) (next (. :e :code)))))`,
						out: ['7'],
					});
					expr({
						pre: `type Point = [x: Int32, y: Int32]; p: Point = [x = 3, y = 4]`,
						src: `p >> (q: Point) { q.x + q.y }`,
						ast: `(>> :p (fn (parameter :q typeident ?) (next (+ (. :q :x) (. :q :y)))))`,
						out: ['7'],
					});
					expr({
						pre: `double = (n: Int32) { n * 2 }`,
						src: `double(5)`,
						ast: `(call :double 5)`,
						out: ['10'],
					});
					expr({
						pre: `double = (n: Int32) { n * 2 }`,
						src: `double(n = 5)`,
						ast: `(call :double (propdef :n ? 5))`,
						out: ['10'],
					});
					expr({
						src: `5 >> (n: Int32) { doubled = n * 2; next doubled; next doubled + 1; }`,
						ast: `(>> 5 (fn (parameter :n typeident ?) (def :doubled ? (* :n 2)) (next :doubled) (next (+ :doubled 1))))`,
						out: ['10', '11'],
					});
					compileError({
						src: `main { 5 >> (n: Int32) { next n; next n + 1; } >> out }`,
						expected: 'reducible',
					});
					compileError({
						src: `main { [10, 20] >> (n: Int32) { n } >> out }`,
						expected: 'not assignable',
					});
					compileError({
						src: `main { 5 >> (n: Int32) { next n } >> out }`,
						expected: '`next` is not allowed',
					});
				},
			);
		},
	);

	h(
		'Anonymous Blocks (Shape 7: single-named slot with return `(name: T): R { body }`)',
		({ p }) => {
			p(
				`Shape 7 extends Shape 6 with an explicit return type \`R\`. Every emission from the body
			 (auto-emit or via \`next\`) must produce a value compatible with \`R\`. Without \`:R\`,
			 the return type is inferred; with \`:R\`, it is asserted and checked.`,
				({ expr, compileError, rule }) => {
					expr({
						pre: `double = (n: Int32): Int32 { n * 2 }`,
						src: `double(5)`,
						ast: `(call :double 5)`,
						out: ['10'],
					});
					expr({
						pre: `isPositive = (n: Int32): Bool { n > 0 }`,
						src: `isPositive(5)`,
						ast: `(call :isPositive 5)`,
						out: ['true'],
					});
					expr({
						pre: `type ParseErr = Error & [ code: Int32 ]; parseErr = (): ParseErr { [ code = 0 ] }; parseInt = (s: String): Int32 | Error { length(s) == 0 ? parseErr() : 42 }`,
						src: `parseInt('42')`,
						ast: `(call :parseInt '42')`,
						out: ['42'],
					});
					expr({
						pre: `square = (n: Int32): Int32 { n / 2 >> Int32 { $ * 2 } }`,
						src: `square(6)`,
						ast: `(call :square 6)`,
						out: ['6'],
					});
					rule({
						src: `print = (n: Int32) { out(n) }; main { 5 >> print }`,
						ast: `(root (def :print ? (fn (parameter :n typeident ?) (next (call :out :n)))) (main (>> 5 :print)))`,
						out: ['5'],
					});
					expr({
						pre: `factorial = (n: Int32): Int32 { n <= 1 ? 1 : n * factorial(n - 1) }`,
						src: `factorial(5)`,
						ast: `(call :factorial 5)`,
						out: ['120'],
					});
					expr({
						pre: `pair = (n: Int32): [Int32, Int32] { [n, n + 1] }`,
						src: `pair(5) >> { $.0 + $.1 }`,
						ast: `(>> (call :pair 5) (fn (next (+ (. $ 0) (. $ 1)))))`,
						out: ['11'],
					});
					expr({
						pre: `spread = (n: Int32): { Int32, Int32 } { half = n / 2; next half; next n - half; }`,
						src: `spread(10)`,
						ast: `(call :spread 10)`,
						out: ['5', '5'],
					});
					expr({
						pre: `pair = (n: Int32): { Int32, Bool } { next n; next true }`,
						src: `pair(7)`,
						ast: `(call :pair 7)`,
						out: ['7', 'true'],
					});
					expr({
						pre: `pair = (n: Int32) { next n; next true }`,
						src: `pair(7)`,
						ast: `(call :pair 7)`,
						out: ['7', 'true'],
					});
					expr({
						pre: `pair = (n: Int32): { Int32, Bool } { next n; next true }; triple = (n: Int32): { Int32, Bool, Int32 } { next pair(n); next n + 1 }`,
						src: `triple(7)`,
						ast: `(call :triple 7)`,
						out: ['7', 'true', '8'],
					});
					compileError({
						src: `main { pair = (n: Int32): { Bool, Int32 } { next n; next true }; pair(7) >> out }`,
						expected: 'emission 1',
					});
					compileError({
						src: `main { pair = (n: Int32): { Int32, Bool } { n }; pair(7) >> out }`,
						expected: 'declares 2 emissions but produces 1',
					});
					compileError({
						src: `main { none = (): {} { done }; none() }`,
						expected: 'Use `Void`',
					});
					compileError({
						src: `main { one = (): { Int32 } { 1 }; one() >> out }`,
						expected: 'Use the element type directly',
					});
					compileError({
						src: `main { double = (n: Int32): Int32 { 'oops' }; double(5) >> out; }`,
						expected: 'is not assignable',
					});
				},
			);
		},
	);

	h(
		'Anonymous Blocks (Shape 8: multi-slot destructure `(a, b) { body }`)',
		({ p }) => {
			p(
				`Multi-slot patterns destructure their input into named slots. The fn's parameter
			 names define labels for \`$\`. Calls and chain piping conform to those labels:
			 positional args bind by slot order, labeled args reorder to match the fn's labels.
			 Mixing positional and labeled args in the same call is forbidden. Labels that don't
			 match the fn's parameter names are a compile error.`,
				({ expr, compileError }) => {
					expr({
						src: `[1, 2] >> (a, b) { a + b }`,
						ast: `(>> (data (, 1 2)) (fn (parameter :a ? ?) (parameter :b ? ?) (next (+ :a :b))))`,
						out: ['3'],
					});
					expr({
						src: `[1, 2] >> (a: Int32, b: Int32) { a + b }`,
						ast: `(>> (data (, 1 2)) (fn (parameter :a typeident ?) (parameter :b typeident ?) (next (+ :a :b))))`,
						out: ['3'],
					});
					expr({
						pre: `sub = (a: Int32, b: Int32) { a - b }`,
						src: `[b = 2, a = 1] >> sub`,
						ast: `(>> (data (, (propdef :b ? 2) (propdef :a ? 1))) :sub)`,
						out: ['-1'],
					});
					expr({
						src: `[10, 20] >> (a, b) { a + b }`,
						ast: `(>> (data (, 10 20)) (fn (parameter :a ? ?) (parameter :b ? ?) (next (+ :a :b))))`,
						out: ['30'],
					});
					expr({
						pre: `add = (a: Int32, b: Int32) { a + b }`,
						src: `add(1, 2)`,
						ast: `(call :add (, 1 2))`,
						out: ['3'],
					});
					expr({
						pre: `sub = (a: Int32, b: Int32) { a - b }`,
						src: `sub(b = 1, a = 2)`,
						ast: `(call :sub (, (propdef :b ? 1) (propdef :a ? 2)))`,
						out: ['1'],
					});
					expr({
						pre: `add3 = (a: Int32, b: Int32, c: Int32) { a + b >> Int32 { $ + c } }`,
						src: `add3(1, 2, 3)`,
						ast: `(call :add3 (, 1 2 3))`,
						out: ['6'],
					});
					expr({
						src: `[1, 2, 3] >> (a, b, c) { a + b + c }`,
						ast: `(>> (data (, 1 2 3)) (fn (parameter :a ? ?) (parameter :b ? ?) (parameter :c ? ?) (next (+ (+ :a :b) :c))))`,
						out: ['6'],
					});
					expr({
						src: `[1, 2, 3] >> (a, b) { a + b.0 + b.1 }`,
						ast: `(>> (data (, 1 2 3)) (fn (parameter :a ? ?) (parameter :b ? ?) (next (+ (+ :a (. :b 0)) (. :b 1)))))`,
						out: ['6'],
					});
					expr({
						src: `[1, 2, 3, 4] >> (a, b, c) { a + b + c.0 + c.1 }`,
						ast: `(>> (data (, 1 2 3 4)) (fn (parameter :a ? ?) (parameter :b ? ?) (parameter :c ? ?) (next (+ (+ (+ :a :b) (. :c 0)) (. :c 1)))))`,
						out: ['10'],
					});
					expr({
						src: `[1, 2] >> (a, b) { a + b }`,
						ast: `(>> (data (, 1 2)) (fn (parameter :a ? ?) (parameter :b ? ?) (next (+ :a :b))))`,
						out: ['3'],
					});
					compileError({
						src: `main { 5 >> (a, b) { a + b } >> out }`,
						expected: 'numeric operands',
					});
					compileError({
						src: `main { [1, 2, 3] >> (a, b) { a + b } >> out }`,
						expected: 'numeric operands',
					});
					compileError({
						src: `main { [1, 2, 3] >> (a: Int32, b: Int32) { a + b } >> out }`,
						expected: 'not assignable',
					});
					compileError({
						pre: `add = (a: Int32, b: Int32) { a + b }`,
						src: `main { add(x = 1, y = 2) >> out }`,
						expected: 'no match',
					});
					compileError({
						pre: `add = (a: Int32, b: Int32) { a + b }`,
						src: `main { add(1, b = 2) >> out }`,
						expected: 'cannot mix',
					});
				},
			);
		},
	);

	h(
		'Anonymous Blocks (Shape 9: multi-slot destructure with return `(a, b): R { body }`)',
		({ p }) => {
			p(
				`Shape 9 extends Shape 8 with an explicit return type \`R\`. Every emission from
			 the body must produce a value compatible with \`R\`. Same rules as Shape 7 (single
			 slot + return), but with multiple destructured parameters.`,
				({ expr, compileError }) => {
					expr({
						pre: `add = (a: Int32, b: Int32): Int32 { a + b }`,
						src: `add(1, 2)`,
						ast: `(call :add (, 1 2))`,
						out: ['3'],
					});
					expr({
						pre: `eq = (a: Int32, b: Int32): Bool { a == b }`,
						src: `eq(3, 3)`,
						ast: `(call :eq (, 3 3))`,
						out: ['true'],
					});
					expr({
						pre: `type DivErr = Error & [ code: Int32 ]; divErr = (): DivErr { [ code = 0 ] }; divide = (a: Int32, b: Int32): Int32 | Error { b == 0 ? divErr() : a / b }`,
						src: `divide(10, 2)`,
						ast: `(call :divide (, 10 2))`,
						out: ['5'],
					});
					expr({
						pre: `mid = (a: Int32, b: Int32, c: Int32): Int32 { a + b + c >> Int32 { $ / 3 } }`,
						src: `mid(2, 4, 6)`,
						ast: `(call :mid (, 2 4 6))`,
						out: ['4'],
					});
					expr({
						pre: `printPair = (a: Int32, b: Int32) { out(a); out(b); }`,
						src: `printPair(1, 2)`,
						ast: `(call :printPair (, 1 2))`,
						out: ['1', '2'],
					});
					expr({
						pre: `swap = (a: Int32, b: Int32): [Int32, Int32] { [b, a] }`,
						src: `swap(1, 2) >> { $.0 - $.1 }`,
						ast: `(>> (call :swap (, 1 2)) (fn (next (- (. $ 0) (. $ 1)))))`,
						out: ['1'],
					});
					expr({
						pre: `spread = (a: Int32, b: Int32): { Int32, Int32 } { next a; next b; }`,
						src: `spread(7, 11)`,
						ast: `(call :spread (, 7 11))`,
						out: ['7', '11'],
					});
					expr({
						pre: `ack = (m: Int32, n: Int32): Int32 { m == 0 ? n + 1 : (n == 0 ? ack(m - 1, 1) : ack(m - 1, ack(m, n - 1))) }`,
						src: `ack(2, 3)`,
						ast: `(call :ack (, 2 3))`,
						out: ['9'],
					});
					compileError({
						src: `main { bad = (a: Int32, b: Int32): Int32 { 'oops' }; bad(1, 2) >> out; }`,
						expected: 'is not assignable',
					});
				},
			);
		},
	);

	h(
		'Anonymous Blocks (Shape 12: parameter defaults `(name: T = expr) { body }`)',
		({ p }) => {
			p(
				`A parameter may declare a default expression via \`= expr\`. The signature's type
			 is effectively \`T | Void\` for callers (they may pass \`void\` to use the default);
			 the body sees the narrowed concrete type \`T\` because the default substitution
			 happens at the param-binding step. Default expressions may reference earlier params.

			 Call rules:
			 - Positional: every slot must be specified. Pass \`void\` to use a defaulted slot's default.
			 - Named: only mention overrides; omitted slots use their defaults.
			 - Empty call \`f()\` requires a 0-param fn (no sugar for "all defaults"; use named or void).`,
				({ expr, compileError }) => {
					expr({
						pre: `addOne = (n: Int32 = 41): Int32 { n + 1 }`,
						src: `addOne(void)`,
						ast: `(call :addOne :void)`,
						out: ['42'],
					});
					expr({
						pre: `addOne = (n: Int32 = 41): Int32 { n + 1 }`,
						src: `addOne(5)`,
						ast: `(call :addOne 5)`,
						out: ['6'],
					});
					expr({
						pre: `pair = (a: Int32 = 1, b: Int32 = 2): Int32 { a + b }`,
						src: `pair(void, void)`,
						ast: `(call :pair (, :void :void))`,
						out: ['3'],
					});
					expr({
						pre: `pair = (a: Int32 = 1, b: Int32 = 2): Int32 { a + b }`,
						src: `pair(10, void)`,
						ast: `(call :pair (, 10 :void))`,
						out: ['12'],
					});
					expr({
						pre: `pair = (a: Int32 = 1, b: Int32 = 2): Int32 { a + b }`,
						src: `pair(b = 99)`,
						ast: `(call :pair (propdef :b ? 99))`,
						out: ['100'],
					});
					expr({
						pre: `addOne = (n: Int32 = 41): Int32 { n + 1 }`,
						src: `addOne(n = void)`,
						ast: `(call :addOne (propdef :n ? :void))`,
						out: ['42'],
					});
					expr({
						pre: `relate = (a: Int32, b: Int32 = a + 1): Int32 { a + b }`,
						src: `relate(3, void)`,
						ast: `(call :relate (, 3 :void))`,
						out: ['7'],
					});
					compileError({
						pre: `f = (a: Int32, b: Int32): Int32 { a + b }`,
						src: `main { f(void, 2) >> out }`,
						expected: 'not assignable',
					});
					compileError({
						pre: `addOne = (n: Int32 = 41): Int32 { n + 1 }`,
						src: `main { addOne() >> out }`,
						expected: 'No matching overload',
					});
				},
			);
		},
	);

	h('Assignment', ({ ast, rule, compileError, testBlock, p }) => {
		compileError({
			p: 'An immutable Copy local is redundant when every reference occurs in the immediately following statement and its other inputs are Copy values; repeated references in that statement use one piped value.',
			src: `double = (n: Int32): Int32 {
	value = n * 2;
	next value + value
};
main { double(3) >> out }`,
			expected:
				'Redundant intermediate binding "value"; pipe its initializer into the following statement.',
		});
		testBlock({
			p: 'Top-level bindings, mutable-capability bindings, locals retained across an intervening statement, and calculations involving non-Copy locals are not adjacent intermediates.',
			src: `export top = 2;
export keepVar = (n: Int32): Int32 { value: var = n * 2; next value };
export keepLater = (n: Int32): Int32 { value = n * 2; out(n); next value };
export keepHeap = (): Int32 { value = 'x\${1}'; next length(value) };
keepOwner = (a: own Buffer<Int32>): own Buffer<Int32> { size = length(a); next size > 0 ? a : a };
export keepOwnerSize = (): Int32 { length(keepOwner(Buffer<Int32>(1))) };
export keepDollar = (): Int32 { Buffer<Int32>(1) >> Buffer<Int32>:Int32 { size = length($); next size + length($) } };
#test { equal(top, 2); equal(keepVar(3), 6); equal(keepLater(4), 8); equal(keepHeap(), 2); equal(keepOwnerSize(), 1); equal(keepDollar(), 2) }
export target = (): Int32 { 0 }`,
			out: ['4'],
		});
		compileError({
			p: 'A binding type annotation is redundant when the initializer already establishes exactly that type.',
			src: 'cols: Int32 = 10; main { cols >> out }',
			expected:
				'Redundant type annotation `Int32`; the initializer is already `Int32`.',
		});
		compileError({
			src: 'main { ratio: Float64 = 1.5; ratio >> out }',
			expected:
				'Redundant type annotation `Float64`; the initializer is already `Float64`.',
		});
		compileError({
			src: 'main { bytes: Buffer<Uint8> = Buffer<Uint8>(4); length(bytes) >> out }',
			expected:
				'Redundant type annotation `Buffer<Uint8>`; the initializer is already `Buffer<Uint8>`.',
		});
		ast({
			src: `host = 'localhost'`,
			ast: `(def :host ? 'localhost')`,
		});
		ast({
			src: `port = 8080`,
			ast: `(def :port ? 8080)`,
		});
		ast({
			src: `enabled = true`,
			ast: `(def :enabled ? :true)`,
		});
		ast({
			src: `retries: var = 0`,
			ast: `(def @variable :retries ? 0)`,
		});
		rule({
			p: 'Binding identities are immutable. An owning binding can be borrowed mutably without making the binding reassignable.',
			src: `main { buffer = Buffer<Int32>(1); set(buffer, 0, 10); get(buffer, 0) >> out }`,
			ast: `(root (main (def :buffer ? (call typeident 1)) (call :set @intrinsic (, :buffer 0 10)) (>> (call :get (, :buffer 0)) :out)))`,
			out: ['10'],
		});
		rule({
			p: '`var T` parameters borrow an owner exclusively for the call without moving it; the caller can use the owner afterward.',
			src: `write = (b: var Buffer<Int32>, n: Int32) { set(b, 0, n) }; main { b = Buffer<Int32>(1); write(b, 7); get(b, 0) >> out }`,
			ast: `(root (def :write ? (fn (parameter :b typeident ?) (parameter :n typeident ?) (next (call :set @intrinsic (, :b 0 :n))))) (main (def :b ? (call typeident 1)) (call :write (, :b 7)) (>> (call :get (, :b 0)) :out)))`,
			out: ['7'],
		});
		for (const [call, expected] of [
			['Grid(b)', 'cannot mutably borrow shared binding "b"'],
			['b -> Grid()', 'a `var` thread stage requires a mutable carrier'],
		] as const)
			compileError({
				src: `type Grid = [ cells: Buffer<Float32> ];
extend Grid (a: var Buffer<Float32>): own Grid { [ cells = Buffer<Float32>(length(a)) ] };
wrap = <T>(b: T) { m = ${call}; length(m.cells) >> out };
main { b = Buffer<Float32>(3); wrap(b) }`,
				expected,
			});
		compileError({
			p: 'A shared generic parameter cannot be mutated through set.',
			src: `clear = <T>(b: T) { set(b, 0, 1) };
main { b = Buffer<Int32>(1); clear(b) }`,
			expected: 'cannot mutably borrow shared binding "b"',
		});
		compileError({
			p: 'A shared generic parameter cannot be passed to a user-defined mutable parameter.',
			src: `write = (x: var Buffer<Int32>) { set(x, 0, 1) };
clear = <T>(b: T) { write(b) };
main { b = Buffer<Int32>(1); clear(b) }`,
			expected: 'cannot mutably borrow shared binding "b"',
		});
		compileError({
			p: 'A specialized mutable overload cannot borrow a shared generic argument.',
			src: `write = (x: var Buffer<Int32>): Void { set(x, 0, 1) } | (x): Void { };
clear = <T>(b: T) { write(b) };
main { b = Buffer<Int32>(1); clear(b) }`,
			expected: 'cannot mutably borrow shared binding "b"',
		});
		compileError({
			p: 'A specialized mutable overload cannot borrow a shared generic thread carrier.',
			src: `write = (x: var Buffer<Int32>): Void { set(x, 0, 1) } | (x): Void { };
clear = <T>(b: T) { b -> write() -> length() >> out };
main { b = Buffer<Int32>(1); clear(b) }`,
			expected: 'a `var` thread stage requires a mutable carrier',
		});
		compileError({
			p: 'A shared generic carrier cannot enter a mutable thread stage.',
			src: `clear = <T>(b: T) { b -> set(0, 1) -> length() >> out };
main { b = Buffer<Int32>(1); clear(b) }`,
			expected: 'a `var` thread stage requires a mutable carrier',
		});
		compileError({
			p: 'A shared generic result replaces mutable input access in a thread.',
			src: `share = <U>(x: var U): U { x };
clear = <T>(x: var T) { x -> share() -> set(0, 1) -> get(0) >> out };
main { b = Buffer<Int32>(1); clear(b) }`,
			expected: 'a `var` thread stage requires a mutable carrier',
		});
		testBlock({
			p: 'An owned result replaces shared generic input access in a thread.',
			src: `fresh = <U>(x: U): own Buffer<Int32> { Buffer<Int32>(length(x)) };
clear = <T>(x: T) { x -> fresh() -> set(0, 1) -> get(0) >> out };
#test { target() }
export target = () { b = Buffer<Int32>(1); clear(b) }`,
			out: ['1'],
		});
		for (const input of ['b -> pick()', 'pick(b)']) {
			compileError({
				p: `A shared result from ${input} cannot inherit the fallback arm’s owned access.`,
				src: `pick = (x: Buffer<Int32>): Buffer<Int32> { x } | (x): own Buffer<Int32> { Buffer<Int32>(1) };
clear = <T>(b: T) { ${input} -> set(0, 1) -> get(0) >> out };
main { b = Buffer<Int32>(1); clear(b) }`,
				expected: 'a `var` thread stage requires a mutable carrier',
			});
			testBlock({
				p: `An owned result from ${input} can be mutated even if the fallback shares its input.`,
				src: `pick = (x: Buffer<Int32>): own Buffer<Int32> { Buffer<Int32>(1) } | (x): Buffer<Int32> { x };
clear = <T>(b: T) { ${input} -> set(0, 1) -> get(0) >> out };
#test { target() }
export target = () { b = Buffer<Int32>(1); clear(b) }`,
				out: ['1'],
				});
		}
		testBlock({
			p: 'A mutable generic write is visible to a shared generic reader.',
			src: `clear = <T>(b: var T) { set(b, 0, 1) };
readFirst = <T>(b: T): Int32 { get(b, 0) };
#test { target() }
export target = () { b = Buffer<Int32>(1); clear(b); readFirst(b) >> out }`,
			out: ['1'],
		});
		compileError({
			p: 'A shared alias cannot be upgraded to mutable access.',
			src: `main { owner = Buffer<Int32>(1); alias = owner; set(alias, 0, 7) }`,
			expected: 'cannot mutably borrow shared binding',
		});
		compileError({
			p: 'A local `var` annotation cannot upgrade a shared alias.',
			src: `main { owner = Buffer<Int32>(1); alias: var Buffer<Int32> = owner; set(alias, 0, 7) }`,
			expected: 'cannot mutably borrow shared binding',
		});
		testBlock({
			p: 'A Copy-valued argument may be computed from the owner before it is borrowed mutably for the call.',
			src: `type State = [ buffer: Buffer<Int32> ];
write = (state: var State, index: Int32, condition: Bool, value: Int32): Void {
	set(state.buffer, index, condition ? get(state.buffer, length(state.buffer) - 1) : value)
};
#test { equal(target(), 9) }
export target = (): Int32 {
	state: State = [ buffer = Buffer<Int32>(2) ];
	set(state.buffer, 1, 9);
	write(state, 0, true, 7);
	next get(state.buffer, 0)
}`,
			out: [],
		});
		p('Later interpolation holes cannot invalidate an earlier borrowed String.', a => {
			const source = (mutation: string) => `change = (b: var Buffer<String>): own String { set(b, 0, 'new'); next 'changed!\${1}' };
main {
	b = Buffer<String>(1); set(b, 0, 'original\${1}');
	other = Buffer<String>(1); set(other, 0, 'old');
	('\${get(b, 0)}:\${${mutation}}') >> out
}`;
			for (const [same, other] of [['change(b)', 'change(other)'], ['b >> change', 'other >> change']] as const) {
				const invalid = source(same);
				const result = Program().compile(invalid);
				a.equal(result.bytes, undefined);
				a.equalValues(result.errors.map(e => e.message), ['mutable borrow of "b" overlaps interpolation hole 1']);
				a.equal(result.errors[0]?.position.start, invalid.lastIndexOf('change'));
				checkBorrowedCall(a, source(other), ['original1:changed!1']);
				checkBorrowedCall(a, `change = (b: var Buffer<Int32>): own String { set(b, 0, 99); next 'changed!\${1}' };
main { b = Buffer<Int32>(1); set(b, 0, 42); ('\${get(b, 0)}:\${${same}}') >> out }`, ['42:changed!1']);
			}
		});
		p('An owned interpolation conversion releases its input before the next hole.', a => {
			checkBorrowedCall(a, `extend String (b: Buffer<Int32>): own String { 'n\${capacity(b)}' };
change = (b: var Buffer<Int32>): Int32 { set(b, 0, 99); next 1 };
main { b = Buffer<Int32>(1); ('\${b}:\${change(b)}') >> out }`, ['n1:1']);
		});
		p('Interpolation retains a conversion result only when it borrows the input.', a => {
			const source = (body: string) => `extend String (b: Buffer<String>): String { ${body} };
change = (b: var Buffer<String>): Int32 { set(b, 0, 'new'); next 1 };
main { b = Buffer<String>(1); set(b, 0, 'original\${1}'); ('\${b}:\${change(b)}') >> out }`;
			const result = Program().compile(source('get(b, 0)'));
			a.equal(result.bytes, undefined);
			a.equalValues(result.errors.map(e => e.message), ['mutable borrow of "b" overlaps interpolation hole 1']);
			checkBorrowedCall(a, source("'safe'"), ['safe:1']);
		});
		p('Interpolation uses the linked String constructor in source and bundled modules.', a => {
			const caller = `change = (b: var Buffer<String>): own String { set(b, 0, 'new'); next 'changed!\${1}' };
export show = (b: var Buffer<String>): own String { '\${b}:\${change(b)}' }`;
			for (const bundled of [false, true]) {
				for (const borrowed of [false, true]) {
					const conversion = `extend String (b: Buffer<String>): String { ${borrowed ? 'get(b, 0)' : "'safe'"} };`;
					for (const [library, entry] of [
						[caller, `${conversion}
main { b = Buffer<String>(1); set(b, 0, 'original\${1}'); m.show(b) >> out }`],
						[`${conversion}
export x = (): Int32 { 1 }`, `change = (b: var Buffer<String>): own String { set(b, 0, 'new'); next 'changed!\${m.x()}' };
main { b = Buffer<String>(1); set(b, 0, 'original\${1}'); ('\${b}:\${change(b)}') >> out }`],
					] as const) {
						a.modules({
							bundles: bundled ? { '/lib.gbm': { entry: '/lib.gb', files: { '/lib.gb': library } } } : undefined,
							files: {
								'/lib.gb': library,
								'/main.gb': `#importmap { @lib = '${bundled ? './lib.gbm' : './lib.gb'}'; }
m = @lib;
${entry}`,
							},
							entry: '/main.gb',
							...(borrowed ? { errors: 'mutable borrow of "b" overlaps interpolation hole 1' } : { out: ['safe:changed!1'] }),
						});
					}
				}
			}
		});
		p('Imported generic interpolation checks the concrete borrowed element type.', a => {
			for (const mutation of ['replace(b, x)', 'b -> replace(x)', '0 >> { replace(b, x) }', 'b >> { replace($, x) }']) {
				const library = `replace = <T>(b: var Buffer<T>, x: T): Int32 { set(b, 0, x); next 1 };
export wrap = <T>(b: var Buffer<T>, x: T): own String { '\${get(b, 0)}:\${${mutation}}' }`;
				for (const bundled of [false, true])
					for (const copy of [false, true])
						a.modules({
							bundles: bundled ? { '/lib.gbm': { entry: '/lib.gb', files: { '/lib.gb': library } } } : undefined,
							files: {
								'/lib.gb': library,
								'/main.gb': `#importmap { @lib = '${bundled ? './lib.gbm' : './lib.gb'}'; }
m = @lib;
main { b = Buffer<${copy ? 'Int32' : 'String'}>(1); set(b, 0, ${copy ? '42' : "'original${1}'"}); m.wrap(b, ${copy ? '99' : "'new'"}) >> out }`,
							},
							entry: '/main.gb',
							...(copy ? { out: ['42:1'] } : { errors: 'mutable borrow of "b" overlaps interpolation hole 1' }),
						});
			}
		});
		p('Later arguments cannot mutate the owner of an earlier borrowed result.', a => {
			const allocate = "t = 'changed!${n}'; s >> out; t >> out";
			const source = (call: string, body = allocate) => `replace = (b: var Buffer<String>): Int32 { set(b, 0, 'new'); next 1 };
show = (s: String, n: Int32) { ${body} };
main { b = Buffer<String>(1); set(b, 0, 'original\${1}'); ${call} }`;
			for (const [same, other] of [
				['replace(b)', 'replace(other)'],
				['b -> replace()', 'other -> replace()'],
				['b >> replace', 'other >> replace'],
				['0 >> { next replace(b) }', '0 >> { next replace(other) }'],
				['b >> { next replace($) }', 'other >> { next replace($) }'],
			] as const) {
				for (const body of [allocate, 's >> out; n >> out']) {
					const result = Program().compile(source(`show(get(b, 0), ${same}); get(b, 0) >> out`, body));
					a.equal(result.bytes, undefined);
					a.equalValues(result.errors.map(e => e.message), ['mutable borrow of "b" overlaps argument 1 of the outer call']);
				}
				checkBorrowedCall(a, source(`other = Buffer<String>(1); set(other, 0, 'old'); show(get(b, 0), ${other}); get(b, 0) >> out`), ['original1', 'changed!1', 'original1']);
				checkBorrowedCall(a, `replace = (b: var Buffer<Int32>): Int32 { set(b, 0, 9); next 1 };
show = (s: Int32, n: Int32) { t = 'changed!\${n}'; s >> out; t >> out };
main { b = Buffer<Int32>(1); set(b, 0, 7); show(get(b, 0), ${same}); get(b, 0) >> out }`, ['7', 'changed!1', '9']);
			}
			const expanded = Program().compile(source('show([s = get(b, 0), n = replace(b)])'));
			a.equalValues(expanded.errors.map(e => e.message), ['mutable borrow of "b" overlaps argument 1 of the outer call']);
			checkBorrowedCall(a, source('show(n = replace(b), s = get(b, 0))'), ['new', 'changed!1']);
		});
		p('An inline pipe argument borrows from its emitted value.', a => {
			const source = (first: string, owner: string, copy = false) => {
				const type = copy ? 'Int32' : 'String';
				return `replace = (b: var Buffer<${type}>): Int32 { set(b, 0, ${copy ? '9' : "'new'"}); next 1 };
show = (s: ${type}, n: Int32) { t = 'changed!\${n}'; s >> out; t >> out };
main {
	b = Buffer<${type}>(1); set(b, 0, ${copy ? '7' : "'original${1}'"});
	other = Buffer<${type}>(1); set(other, 0, ${copy ? '8' : "'old'"});
	show(${first}, replace(${owner}))
}`;
			};
			for (const first of [
				'get(b, 0)',
				'b >> { next get($, 0) }',
				'get(b, 0) >> { next $ }',
				'0 >> { next get(b, 0) }',
				'get(b, 0) >> (s: String): String { next s }',
				'b >> { s = get($, 0); next (other >> { next s }) }',
			]) {
				const result = Program().compile(source(first, 'b'));
				a.equal(result.bytes, undefined);
				a.equalValues(result.errors.map(e => e.message), ['mutable borrow of "b" overlaps argument 1 of the outer call']);
				checkBorrowedCall(a, source(first, 'other'), ['original1', 'changed!1']);
			}
			checkBorrowedCall(a, source('b >> { next get($, 0) }', 'b', true), ['7', 'changed!1']);
			checkBorrowedCall(a, source('other >> { next get(b, 0) }', 'other'), ['original1', 'changed!1']);
		});
		p('Chained inline stages preserve String arguments to generic calls.', a => {
			const source = (first: string, owner: string) => `replace = (b: var Buffer<String>): Int32 { set(b, 0, 'new'); next 1 };
show = <T>(s: T, n: Int32) { s >> out; n >> out };
main {
	buf = Buffer<String>(1); set(buf, 0, 'original\${1}');
	other = Buffer<String>(1); set(other, 0, 'old');
	show(${first}, replace(${owner}))
}`;
			const single = 'buf >> { next get($, 0) }';
			const chained = `${single} >> { next $ }`;
			for (const first of ['get(buf, 0)', single, chained])
				checkBorrowedCall(a, source(first, 'other'), ['original1', '1']);
			const result = Program().compile(source(chained, 'buf'));
			a.equal(result.bytes, undefined);
			a.equalValues(result.errors.map(e => e.message), ['mutable borrow of "buf" overlaps argument 1 of the outer call']);
		});
		p('Inline stages mutate only during evaluation of their containing expression.', a => {
			const source = (definition: string, expression: string) => `replace = (b: var Buffer<String>): Int32 { set(b, 0, 'new'); next 1 };
${definition};
main {
	b = Buffer<String>(1); set(b, 0, 'original\${1}');
	other = Buffer<String>(1); set(other, 0, 'old');
	${expression}
}`;
			const show = "show = (s: String, n: Int32): String { t = 'changed!${n}'; s >> out; next t }";
			const argument = 'argument 1 of the outer call';
			for (const [definition, expression, earlier, output] of [
				[show, 'get(b, 0) -> show(X) >> out', argument, ['original1', 'changed!1']],
				['show = <T>(s: T, n: Int32) { s >> out; n >> out }', 'show(get(b, 0), X)', argument, ['original1', '1']],
				['show = (r: [s: String, n: Int32]) { r.s >> out; r.n >> out }', 'show([s = get(b, 0), n = (X)])', 'record field 1', ['original1', '1']],
				["value = (n: Int32): String { n >> out; next 'original1' }", '(get(b, 0) == value(X)) >> out', 'the left operand of ==', ['1', 'true']],
			] as const) {
				const program = (owner: string) => source(definition, expression.replace('X', `${owner} >> { next replace($) }`));
				const result = Program().compile(program('b'));
				a.equal(result.bytes, undefined);
				a.equalValues(result.errors.map(e => e.message), [`mutable borrow of "b" overlaps ${earlier}`]);
				checkBorrowedCall(a, program('other'), [...output]);
			}
			checkBorrowedCall(a, source(show, 'show(n = (b >> { next replace($) }), s = get(b, 0)) >> out'), ['new', 'changed!1']);
			const parsed = Program().parse(source('ignore = (s: String, f: (): Int32) { s >> out }',
				'ignore(get(b, 0), (): Int32 { replace(b) })'));
			checker(parsed).run();
			a.equalValues(parsed.errors, []);
		});
		p('Nested inline pipe inputs preserve the buffer owner across arguments.', a => {
			for (const [read, write] of [['b', '$'], ['$', 'b']] as const) {
				const source = (input: string, type = 'String') => {
					const copy = type === 'Int32';
					return `replace = (b: var Buffer<${type}>): Int32 { set(b, 0, ${copy ? 9 : "'new'"}); next 1 };
show = (s: ${type}, n: Int32) { t = 'changed!\${n}'; s >> out; t >> out };
f = (b: var Buffer<${type}>) {
	other = Buffer<${type}>(1); set(other, 0, ${copy ? 8 : "'other'"});
	${input} >> { $ >> { show(get(${read}, 0), replace(${write})); done }; done }
};
main { b = Buffer<${type}>(1); set(b, 0, ${copy ? 7 : "'original${1}'"}); f(b); get(b, 0) >> out }`;
				};
				const result = Program().compile(source('b'));
				a.equal(result.bytes, undefined);
				a.equalValues(result.errors.map(e => e.message), [`mutable borrow of "${write}" overlaps argument 1 of the outer call`]);
				checkBorrowedCall(a, source('other'), read === 'b'
					? ['original1', 'changed!1', 'original1']
					: ['other', 'changed!1', 'new']);
				checkBorrowedCall(a, source('b', 'Int32'), ['7', 'changed!1', '9']);
			}
		});
		p('A later argument cannot invalidate a borrowed thread-first carrier.', a => {
			const source = (owner: string) => `replace = (b: var Buffer<String>): Int32 { set(b, 0, 'new'); next 1 };
show = (s: String, n: Int32): String { t = 'changed!\${n}'; s >> out; next t };
main {
	other = Buffer<String>(1); set(other, 0, 'old');
	b = Buffer<String>(1); set(b, 0, 'original\${1}');
	get(b, 0) -> show(replace(${owner})) >> out
}`;
			const result = Program().compile(source('b'));
			a.equal(result.bytes, undefined);
			a.equalValues(result.errors.map(e => e.message), ['mutable borrow of "b" overlaps argument 1 of the outer call']);
			checkBorrowedCall(a, source('other'), ['original1', 'changed!1']);
			checkBorrowedCall(a, `replace = (b: var Buffer<Int32>): Int32 { set(b, 0, 9); next 1 };
show = (s: Int32, n: Int32): Int32 { s >> out; next n };
main { b = Buffer<Int32>(1); set(b, 0, 7); get(b, 0) -> show(replace(b)) >> out; get(b, 0) >> out }`, ['7', '1', '9']);
		});
		p('Later mutation respects borrows inside record arguments.', a => {
			const source = (type: string, initial: string, replacement: string, owner: string) => `replace = (b: var Buffer<${type}>): Int32 { set(b, 0, ${replacement}); next 1 };
show = (r: [s: ${type}, n: Int32], n: Int32) { r.s >> out; n >> out };
main {
	b = Buffer<${type}>(1); set(b, 0, ${initial});
	other = Buffer<${type}>(1); set(other, 0, ${initial});
	show([s = get(b, 0), n = 1], replace(${owner}))
}`;
			const strings = (owner: string) => source('String', "'original${1}'", "'new'", owner);
			const result = Program().compile(strings('b'));
			a.equal(result.bytes, undefined);
			a.equalValues(result.errors.map(e => e.message), ['mutable borrow of "b" overlaps argument 1 of the outer call']);
			checkBorrowedCall(a, strings('other'), ['original1', '1']);
			checkBorrowedCall(a, source('Int32', '7', '9', 'b'), ['7', '1']);
		});
		p('A projection borrows only the selected literal member across later arguments and fields.', a => {
			for (const field of [false, true]) {
				const source = (owner: string, extra = 'n = 1') => {
					const value = `[s = get(b, 0), ${extra}].s`;
					const mutation = `replace(${owner})`;
					return `replace = (b: var Buffer<String>): Int32 { set(b, 0, 'new'); next 1 };
show = (s: String, n: Int32) { t = 'changed!\${n}'; s >> out; t >> out };
${field ? 'display = (r: [s: String, n: Int32]) { show(r.s, r.n) };' : ''}
f = (b: var Buffer<String>, c: var Buffer<String>) {
	${field ? `display([s = ${value}, n = ${mutation}])` : `show(${value}, ${mutation})`}
};
main {
	b = Buffer<String>(1); set(b, 0, 'original\${1}');
	c = Buffer<String>(1); set(c, 0, 'old');
	f(b, c)
}`;
				};
				const result = Program().compile(source('b'));
				a.equal(result.bytes, undefined);
				const earlier = field ? 'record field 1' : 'argument 1 of the outer call';
				a.equalValues(result.errors.map(e => e.message), [`mutable borrow of "b" overlaps ${earlier}`]);
				checkBorrowedCall(a, source('c'), ['original1', 'changed!1']);
				checkBorrowedCall(a, source('c', 'other = get(c, 0)'), ['original1', 'changed!1']);
			}
			checkBorrowedCall(a, `replace = (b: var Buffer<Int32>): Int32 { set(b, 0, 9); next 1 };
show = (s: Int32, n: Int32) { s >> out; n >> out };
main { b = Buffer<Int32>(1); set(b, 0, 7); show([s = get(b, 0), n = 1].s, replace(b)) }`, ['7', '1']);
		});
		p('Equality keeps the left operand borrowed until the right operand is evaluated.', a => {
			for (const op of ['==', '!=']) {
				const expected = op === '==' ? 'true' : 'false';
				const strings = (owner: string, temporary: boolean) => `replace = (b: var Buffer<String>): String {
	set(b, 0, 'new'); ${temporary ? "t = 'changed!${1}'; t >> out;" : ''} next 'original1'
};
main {
	b = Buffer<String>(1); set(b, 0, 'original\${1}');
	c = Buffer<String>(1); set(c, 0, 'old');
	(get(b, 0) ${op} replace(${owner})) >> out
}`;
				for (const temporary of [false, true]) {
					const result = Program().compile(strings('b', temporary));
					a.equal(result.bytes, undefined);
					a.equalValues(result.errors.map(e => e.message), [`mutable borrow of "b" overlaps the left operand of ${op}`]);
				}
				checkBorrowedCall(a, strings('c', true), ['changed!1', expected]);
				checkBorrowedCall(a, `replace = (b: var Buffer<Int32>): Int32 { set(b, 0, 9); next 7 };
main { b = Buffer<Int32>(1); set(b, 0, 7); (get(b, 0) ${op} replace(b)) >> out; get(b, 0) >> out }`, [expected, '9']);
			}
		});
		p('Named pipe stages respect the left operand borrow of equality comparisons.', a => {
			for (const op of ['==', '!=']) {
				const source = (left: string, right: string) => `change = (b: var Buffer<String>): String { set(b, 0, 'new'); next 'original1' };
main {
	b = Buffer<String>(1); set(b, 0, 'original\${1}');
	c = Buffer<String>(1); set(c, 0, 'old');
	(${left} ${op} ${right}) >> out
}`;
				const invalid = source('get(b, 0)', '(b >> change)');
				for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
					const result = Program().compile(invalid, { target });
					a.equalValues(result.errors.map(e => e.message), [`mutable borrow of "b" overlaps the left operand of ${op}`]);
					a.equal(result.errors[0]?.position.start, invalid.lastIndexOf('change'));
					a.equal(result.bytes, undefined);
					a.equal(result.ir, undefined);
				}
				checkBorrowedCall(a, source('get(b, 0)', '(c >> change)'), [String(op === '==')]);
				checkBorrowedCall(a, source('(b >> change)', 'get(b, 0)'), [String(op === '!=')]);
			}
		});
		p('Later record fields cannot mutate the owner of an earlier borrowed field.', a => {
			const strings = (mutation: string, nominal: boolean) => {
				const fields = `[s = get(b, 0), n = ${mutation}]`;
				const row = '[s: String, n: Int32]';
				return `${nominal ? `type Row = ${row};` : ''}
replace = (b: var Buffer<String>): Int32 { set(b, 0, 'new'); next 1 };
show = (r: ${nominal ? 'Row' : row}) { t = 'changed!\${r.n}'; r.s >> out; t >> out };
main {
	b = Buffer<String>(1); set(b, 0, 'original\${1}');
	other = Buffer<String>(1); set(other, 0, 'old');
	${nominal ? `Row(${fields}) >> show` : `show(${fields})`};
	get(b, 0) >> out
}`;
			};
			for (const [same, other, nominal] of [
				['replace(b)', 'replace(other)', false],
				['replace(b)', 'replace(other)', true],
				['(b >> replace)', '(other >> replace)', false],
			] as const) {
				const result = Program().compile(strings(same, nominal));
				a.equal(result.bytes, undefined);
				a.equalValues(result.errors.map(e => e.message), ['mutable borrow of "b" overlaps record field 1']);
				checkBorrowedCall(a, strings(other, nominal), ['original1', 'changed!1', 'original1']);
			}
			for (const mutation of ['replace(b)', '(b >> replace)'])
				checkBorrowedCall(a, `replace = (b: var Buffer<Int32>): Int32 { set(b, 0, 9); next 1 };
show = (r: [s: Int32, n: Int32]) { r.s >> out };
main { b = Buffer<Int32>(1); set(b, 0, 7); show([s = get(b, 0), n = ${mutation}]); get(b, 0) >> out }`, ['7', '9']);
		});
		p('Threading a carrier keeps a separate record argument intact.', a => {
			const source = (owner: string) => `replace = (b: var Buffer<String>): Int32 { set(b, 0, 'new'); next 1 };
show = (i: Int32, r: [s: String, n: Int32]) { r.s >> out; next i };
main {
	b = Buffer<String>(1); set(b, 0, 'original\${1}');
	other = Buffer<String>(1); set(other, 0, 'old');
	1 -> show([s = get(b, 0), n = replace(${owner})]) >> out
}`;
			const result = Program().compile(source('b'));
			a.equal(result.bytes, undefined);
			a.equalValues(result.errors.map(e => e.message), ['mutable borrow of "b" overlaps record field 1']);
			checkBorrowedCall(a, source('other'), ['original1', '1']);
		});
		p('Copy projections evaluate record initializers in order around the snapshot.', a => {
			const source = (expr: string) => `replace = (b: var Buffer<Int32>): Int32 { set(b, 0, 9); next 1 };
f = (b: var Buffer<Int32>) { b >> { ${expr} >> out; get($, 0) >> out; done } };
main { b = Buffer<Int32>(1); set(b, 0, 7); f(b) }`;
			const snapshot = '[s = get($, 0), n = replace($)].s';
			checkBorrowedCall(a, source(snapshot), ['7', '9']);
			checkBorrowedCall(a, source('[n = replace($), s = get($, 0)].s'), ['9', '9']);
			checkBorrowedCall(a, source(`(${snapshot} == 7)`), ['true', '9']);
		});
		p('Copy projections run record initializers once and preserve positional tuple selection.', a => {
			const source = (expr: string) => `mark = (n: Int32): Int32 { n >> out; next n };
main { ${expr} >> out }`;
			const record = '[a = mark(1), b = mark(2), c = mark(3)]';
			checkBorrowedCall(a, source(`${record}.b`), ['1', '2', '3', '2']);
			checkBorrowedCall(a, source(`${record}.1`), ['1', '2', '3', '2']);
			checkBorrowedCall(a, source('[mark(1), mark(2)].1'), ['2', '2']);
			checkBorrowedCall(a, 'main { [s = 7, void].s >> out }', ['7']);
			checkBorrowedCall(a, 'f = (x: Int32): Int32 { x >> out; next x }; main { [s = 7, callback = f, n = f(1)].s >> out }', ['1', '7']);
			checkBorrowedCall(a, 'mark = () { 1 >> out }; main { [s = 7, void, mark()].s >> out }', ['1', '7']);
		});
		p('A later initializer can exit before the projected value is printed.', (a: TestApi) => {
			const { bytes, errors } = Program().compile(`stop = (): Int32 { runtime.exit(3); next 1 };
main { [s = 7, n = stop()].s >> out }`);
			a.equalValues(errors, []);
			a.assert(bytes);
			a.ok(WebAssembly.validate(bytes));
			const output: string[] = [];
			a.equal(runWasm(bytes, text => output.push(text)).exitCode, 3);
			a.equalValues(output, []);
		});
		p('Owned String projections evaluate later initializers before output and equality.', a => {
			const projection = '[x = make(7), y = replace(c)].x';
			const source = (expr: string) => `make = (i: Int32): own String { i >> out; next 'v\${i}' };
replace = (c: var Buffer<Int32>): Int32 { 'marker' >> out; set(c, 0, 9); next 1 };
main { c = Buffer<Int32>(1); set(c, 0, 3); ${expr} >> out; get(c, 0) >> out }`;
			checkBorrowedCall(a, source(projection), ['7', 'marker', 'v7', '9']);
			checkBorrowedCall(a, source(`(${projection} == 'v7')`), ['7', 'marker', 'true', '9']);
		});
		p('Projecting a record field still evaluates later initializers.', a => {
			const source = (owner: string, direct = false) => {
				const projection = `[s = get(b, 0), n = replace(${owner})].s`;
				return `replace = (b: var Buffer<String>): Int32 { ${direct ? "'marker' >> out;" : ''} set(b, 0, 'new'); next 1 };
main {
	b = Buffer<String>(1); set(b, 0, 'original\${1}');
	other = Buffer<String>(1); set(other, 0, 'old');
	${direct ? projection : `(${projection} == 'original1')`} >> out;
	get(other, 0) >> out
}`;
			};
			const result = Program().compile(source('b'));
			a.equal(result.bytes, undefined);
			a.equalValues(result.errors.map(e => e.message), ['mutable borrow of "b" overlaps record field 1']);
			checkBorrowedCall(a, source('other'), ['true', 'new']);
			checkBorrowedCall(a, source('other', true), ['marker', 'original1', 'new']);
		});
		p('A projected initializer still mutates the earlier field’s owner.', a => {
			const result = Program().compile(`replace = (b: var Buffer<String>): [v: Int32] { set(b, 0, 'new'); next [v = 1] };
main {
	b = Buffer<String>(1); set(b, 0, 'original\${1}');
	r = [s = get(b, 0), n = replace(b).v];
	r.s >> out; r.n >> out
}`);
			a.equal(result.bytes, undefined);
			a.ok(result.errors.some(e => e.message === 'mutable borrow of "b" overlaps record field 1'));
		});
		p('Named fields of a local record use the specialized element type.', a => {
			const source = (type: string, initial: string, replacement: string) => `replace = <T>(b: var Buffer<T>, x: T): Int32 { set(b, 0, x); next 1 };
wrap = <T>(b: var Buffer<T>, x: T): Int32 {
	r = [s = get(b, 0), n = replace(b, x)];
	r.s >> out; next r.n
};
main { b = Buffer<${type}>(1); set(b, 0, ${initial}); wrap(b, ${replacement}) >> out; get(b, 0) >> out }`;
			const result = Program().compile(source('String', "'old'", "'new'"));
			a.equal(result.bytes, undefined);
			a.equalValues(result.errors.map(e => e.message), ['mutable borrow of "b" overlaps record field 1']);
			checkBorrowedCall(a, source('Int32', '7', '9'), ['7', '1', '9']);
		});
		p('Nested mutation checks use the specialized element type.', a => {
			for (const call of ['show(get(b, 0), replace(b, x))', 'get(b, 0) -> show(replace(b, x))']) {
				const generic = `replace = <T>(b: var Buffer<T>, x: T): Int32 { set(b, 0, x); next 1 };
show = <T>(s: T, n: Int32): T { s };
wrap = <T>(b: var Buffer<T>, x: T): T { ${call} };`;
				const copy = 'b = Buffer<Int32>(1); set(b, 0, 7); wrap(b, 9) >> out; get(b, 0) >> out';
				checkBorrowedCall(a, `${generic} main { ${copy} }`, ['7', '9']);
				const borrow = "s = Buffer<String>(1); set(s, 0, 'old'); wrap(s, 'new') >> out";
				for (const body of [copy + '; ' + borrow, borrow + '; ' + copy]) {
					const result = Program().compile(`${generic} main { ${body} }`);
					a.equal(result.bytes, undefined);
					a.ok(result.errors.some(e => e.message.includes('mutable borrow of "b" overlaps argument 1')));
				}
			}
		});
		p('Direct generic calls check mutable overlap for each concrete specialization.', a => {
			const source = (main: string, distinct = false) => `
inspect = <T>(b: var Buffer<T>, value: T) { set(b,0,value) };
wrap = <T>(b: var Buffer<T>${distinct ? ', other: Buffer<T>' : ''}) { inspect(b,get(${distinct ? 'other' : 'b'},0)) };
main { ${main} }`;
			const strings = "b = Buffer<String>(1); set(b,0,'old'); wrap(b)";
			const ints = 'nums = Buffer<Int32>(1); set(nums,0,1); wrap(nums)';
			for (const src of [
				source(ints),
				source("b = Buffer<String>(1); other = Buffer<String>(1); set(other,0,'old'); wrap(b,other)", true),
			]) {
				const result = Program().compile(src);
				a.equal(result.errors.length, 0);
				a.ok(result.bytes);
			}
			for (const main of [strings, `${ints}; ${strings}`]) {
				const result = Program().compile(source(main));
				a.equal(result.bytes, undefined);
				a.ok(result.errors.some(e => e.message.includes('mutable borrow of "b" overlaps argument 2')));
			}
		});

		p('Imported generic wrappers check direct mutable overlap in source and bundles.', a => {
			const library = `
inspect = <T>(b: var Buffer<T>, value: T) { set(b,0,value) };
export wrap = <T>(b: var Buffer<T>) { inspect(b,get(b,0)) };
export pipe = <T>(b: var Buffer<T>, x: T) { b >> { inspect($,x); done } };`;
			for (const bundled of [false, true]) {
				for (const copy of [false, true]) {
					a.modules({
						bundles: bundled ? { '/lib.gbm': { entry: '/lib.gb', files: { '/lib.gb': library } } } : undefined,
						files: {
							'/lib.gb': library,
							'/main.gb': `#importmap { @lib = '${bundled ? './lib.gbm' : './lib.gb'}'; }
(wrap,pipe) = @lib;
main { b = Buffer<${copy ? 'Int32' : 'String'}>(1); pipe(b,${copy ? '1' : "'old'"}); wrap(b) }`,
						},
						entry: '/main.gb',
						...(copy ? { out: [] } : { errors: 'mutable borrow of "b" overlaps argument 2' }),
					});
				}
			}
		});

		p('A live heap element borrow excludes mutable access to its buffer until last use.', a => {
			const setup = "b = Buffer<String>(1); set(b, 0, 'original${1}'); alias = get(b, 0)";
			const replace = "set(b, 0, 'new')";
			for (const src of [
				`main { ${setup}; ${replace}; alias >> out }`,
				`main { ${setup}; ${replace}; t = 'changed!\${2}'; alias >> out; t >> out }`,
				`main { ${setup}; b -> set(0, 'new') -> length() >> out; alias >> out }`,
				`replace = (x: var Buffer<String>) { set(x, 0, 'new') };
main { ${setup}; replace(b); alias >> out }`,
			]) {
				const result = Program().compile(src);
				a.equal(result.bytes, undefined);
				a.ok(result.errors.some(e => e.message.includes('mutable borrow of "b" overlaps live element borrow "alias"')), src);
			}
			checkBorrowedCall(a, `main { ${setup}; alias >> out; ${replace} }`, ['original1']);
			checkBorrowedCall(a, `main { ${setup}; c = Buffer<String>(1); set(c, 0, 'new'); alias >> out }`, ['original1']);
			checkBorrowedCall(a, 'main { b = Buffer<Int32>(1); set(b, 0, 7); snapshot = get(b, 0); set(b, 0, 8); snapshot >> out }', ['7']);
		});
		p('A live element alias in a later argument excludes earlier mutation.', a => {
			const source = (body: string) => `replace = (x: var Buffer<String>) { set(x,0,'new'); next 1 };
show = (n: Int32, s: String) { t = 'changed!\${n}'; s >> out; t >> out };
main { b = Buffer<String>(1); set(b,0,'original\${1}'); ${body} }`;
			for (const call of ['show(replace(b),alias)', 'n = replace(b); show(n,alias)']) {
				const result = Program().compile(source(`alias = get(b,0); ${call}`));
				a.equal(result.bytes, undefined);
				a.ok(result.errors.some(e => e.message.includes('mutable borrow of "b" overlaps live element borrow "alias"')), call);
			}
			checkBorrowedCall(a, source('alias = get(b,0); c = Buffer<String>(1); show(replace(c),alias)'), ['original1', 'changed!1']);
			checkBorrowedCall(a, source('show(replace(b),get(b,0))'), ['new', 'changed!1']);
		});
		p('A live element alias in a later record field excludes earlier mutation.', a => {
			const source = (body: string) => `replace = (x: var Buffer<String>) { set(x,0,'new'); next 1 };
show = (r: [n: Int32, s: String]) { t = 'changed!\${r.n}'; r.s >> out; t >> out };
main { b = Buffer<String>(1); set(b,0,'original\${1}'); ${body} }`;
			for (const call of ['show([n=replace(b),s=alias])', 'n = replace(b); show([n=n,s=alias])']) {
				const result = Program().compile(source(`alias = get(b,0); ${call}`));
				a.equal(result.bytes, undefined);
				a.ok(result.errors.some(e => e.message.includes('mutable borrow of "b" overlaps live element borrow "alias"')), call);
			}
			checkBorrowedCall(a, source('alias = get(b,0); c = Buffer<String>(1); show([n=replace(c),s=alias])'), ['original1', 'changed!1']);
			checkBorrowedCall(a, source('show([n=replace(b),s=get(b,0)])'), ['new', 'changed!1']);
		});
		p('A later operand, record field or interpolation hole keeps an element alias live.', a => {
			const source = (body: string) => `replace = (x: var Buffer<String>) { set(x,0,'new'); next 1 };
read = (s: String): Int32 { t = 'changed!\${1}'; s >> out; t >> out; next 2 };
main { b = Buffer<String>(1); set(b,0,'original\${1}'); alias = get(b,0); ${body} }`;
			for (const body of [
				'(replace(b) + read(alias)) >> out',
				'r = [n = replace(b), s = read(alias)]; r.n >> out; r.s >> out',
			]) {
				const result = Program().compile(source(body));
				a.equal(result.bytes, undefined);
				a.ok(result.errors.some(e => e.message.includes('mutable borrow of "b" overlaps live element borrow "alias"')), body);
			}
			for (const debug of [false, true]) {
				for (const body of [
					"('${replace(b)}:${read(alias)}') >> out",
					'(replace(b) == 1 && read(alias) == 2) >> out',
					'(replace(b) == 0 || read(alias) == 2) >> out',
					'(replace(b) == 1 ? read(alias) : 0) >> out',
					'(replace(b) == 0 ? 0 : read(alias)) >> out',
				]) {
					const invalid = source(body);
					const result = Program({ debug }).compile(invalid);
					a.equal(result.bytes, undefined);
					a.equalValues(result.errors.map(e => e.message), ['mutable borrow of "b" overlaps live element borrow "alias"']);
					a.equal(result.errors[0]?.position.start, invalid.lastIndexOf('replace'));
				}
				const run = (body: string) => runBorrowedCall(a, source(body), { debug });
				a.equalValues(run('(length(b) == 0 ? replace(b) : read(alias)) >> out'), ['original1', 'changed!1', '2']);
				a.equalValues(run('(read(alias) == 2 && replace(b) == 1) >> out'), ['original1', 'changed!1', 'true']);
				a.equalValues(run('c = Buffer<String>(1); (replace(c) == 0 || read(alias) == 2) >> out'), ['original1', 'changed!1', 'true']);
			}
			checkBorrowedCall(a, source('(read(alias) == 2 ? replace(b) : 0) >> out'), ['original1', 'changed!1', '1']);
			checkBorrowedCall(a, source('(length(b) == 1 ? replace(b) : read(alias)) >> out'), ['1']);
			checkBorrowedCall(a, source("('${read(alias)}:${replace(b)}') >> out"), ['original1', 'changed!1', '2:1']);
			checkBorrowedCall(a, source("c = Buffer<String>(1); set(c,0,'old'); ('${replace(c)}:${read(alias)}') >> out"), ['original1', 'changed!1', '1:2']);
			const output = ['original1', 'changed!1', '3'];
			checkBorrowedCall(a, source('(read(alias) + replace(b)) >> out'), output);
			checkBorrowedCall(a, source('r = [s = read(alias), n = replace(b)]; (r.s + r.n) >> out'), output);
			checkBorrowedCall(a, source('c = Buffer<String>(1); (replace(c) + read(alias)) >> out'), output);
		});
		p('Buffer windows borrow half-open ranges and use relative indices without allocating.', (a: TestApi) => {
			const src = `sub = <T>(b: Buffer<T>, i: Int32): Buffer<T> { window(b,i,length(b)) };
check = (): Bool {
	b = Buffer<Int32>(4); set(b,1,7); set(b,2,8);
	w = sub(b,1); e = window(w,3,3); one = window(w,1,2);
	valid = length(e) == 0 && length(w) == 3 && length(one) == 1 &&
		get(one,0) == 8 && get(w,0) == 7 && get(w,1) == 8;
	set(b,2,9); next valid && get(b,2) == 9
};
main { (check() ? 'ok' : 'bad') >> out }`;
			const sparse = `sub = <T>(b: Slots<T>, i: Int32): Buffer<T> { window(b,i,i+2) };
check = (): Bool {
	b = Slots<Int32>(4); set(b,1,7); set(b,2,8);
	w = sub(b,1); e = window(b,4,4); one = window(w,1,2);
	valid = length(e) == 0 && length(w) == 2 && length(one) == 1 &&
		get(one,0) == 8 && get(w,0) == 7 && get(w,1) == 8;
	unset(b,2); next valid && !occupied(b,2)
};
main { (check() ? 'ok' : 'bad') >> out }`;
			for (const source of [src, sparse]) for (const debug of [false, true]) {
				const result = Program({ debug }).compile(source);
				a.equalValues(result.errors, []);
				a.assert(result.bytes);
				const output: string[] = [];
				const { exports: { main, memory } } = instantiateWasm(withAllocationProbe(result.bytes), value => output.push(value));
				a.assert(typeof main === 'function');
				main();
				a.equalValues(output, ['ok']);
				const counters = new Uint32Array(memory.buffer, probeOffset, 4);
				a.equal(counters[1], 1);
				a.equal(counters[2], 1);
			}
		});
		p('Buffer windows retain each active range across recursive calls.', a => {
			checkBorrowedCall(a, `sum = (b:Buffer<Int32>, n:Int32): Int32 {
	w = window(b,n,n+1);
	next n == 0 ? get(w,0) : sum(b,n-1) + get(w,0)
};
main { b = Buffer<Int32>(501); set(b,0,1); set(b,500,20); sum(b,500) >> out }`, ['21']);
		});
		p('Buffer windows reject known range, initialization and relative index violations.', a => {
			for (const [body, expected] of [
				['length(window(b,-1,0))', 'start must be non-negative'],
				['length(window(b,2,1))', 'start must not exceed end'],
				['length(window(b,0,2147483647))', 'exceeds buffer length'],
				['length(window(window(b,1,2),0,2))', 'exceeds buffer length'],
				['get(window(b,2,2),0)', 'less than window length'],
				['get(window(b,1,2),-1)', 'index must be non-negative'],
				['w = b -> window(0,1); get(w,length(w))', 'less than window length'],
				['w = [b,1,2] >> window; [w,1] >> get', 'less than window length'],
			] as const) a.compileError({ src: `main { b = Buffer<Int32>(2); ${body} >> out }`, expected });
			a.compileError({ src: 'export read = (i:Int32):Int32 { b=Buffer<Int32>(2); next get(window(b,0,i),i) }', expected: 'less than window length' });
			a.compileError({ src: 'export size = (i:Int32,h:own NativeHandle):Int32 { b=Buffer<NativeHandle>(2); set(b,i,h); next length(window(b,0,2)) }', expected: 'vacant slot' });
			a.compileError({ src: 'sub = (b:Buffer<Int32>,n:Int32):Buffer<Int32> { window(b,0,n) }; export read = (i:Int32):Int32 { b=Buffer<Int32>(2); next get(sub(b,i),i) }', expected: 'less than window length' });
			a.compileError({ src: 'export size = (i:Int32,h:own NativeHandle):Int32 { b=Buffer<NativeHandle>(1); set(b,i,h); unset(b,0); next length(window(b,0,1)) }', expected: 'vacant slot' });
			a.compileError({ src: 'sub = (b:Buffer<Int32>,n:Int32):Buffer<Int32> { window(b,0,n) }; export read = (i:Int32):Int32 { b=Buffer<Int32>(2); w=[b,i] >> sub; next get(w,i) }', expected: 'less than window length' });
			a.compileError({ src: 'export size = (i:Int32,h:own NativeHandle,k:own NativeHandle):Int32 { b=Buffer<NativeHandle>(2); set(b,0,h); set(b,1,k); unset(b,i); next length(window(b,0,2)) }', expected: 'vacant slot' });
			a.compileError({ src: 'export read = (flag:Bool,i:Int32):Int32 { b=Buffer<Int32>(2); w=flag ? window(b,0,i) : window(b,1,i); next get(w,i) }', expected: 'less than window length' });
			a.compileError({ src: 'export size = (i:Int32,h:own NativeHandle,k:own NativeHandle):Int32 { b=Buffer<NativeHandle>(2); set(b,i,h); unset(b,i); set(b,0,k); next length(window(b,0,2)) }', expected: 'vacant slot' });
			a.compileError({ src: 'id = (b:Buffer<Int32>):Buffer<Int32> { b }; export read = ():Int32 { b=Buffer<Int32>(2); next get(id(window(b,0,1)),1) }', expected: 'less than window length' });
			a.compileError({ src: 'export size = (i:Int32,j:Int32,h:own NativeHandle,k:own NativeHandle):Int32 { b=Buffer<NativeHandle>(2); set(b,i,h); unset(b,0); unset(b,1); set(b,j,k); next length(window(b,0,2)) }', expected: 'vacant slot' });
			a.compileError({ src: 'id = (b:Buffer<Int32>):Buffer<Int32> { b }; export read = ():Int32 { b=Buffer<Int32>(2); next length(window(id(b),0,3)) }', expected: 'exceeds buffer length' });
			a.compileError({ src: 'export size = (i:Int32,j:Int32,h:own NativeHandle,k:own NativeHandle,l:own NativeHandle):Int32 { b=Buffer<NativeHandle>(2); set(b,i,h); unset(b,0); unset(b,1); set(b,j,k); set(b,j,l); next length(window(b,0,2)) }', expected: 'vacant slot' });
			a.compileError({ src: 'pick = (a:Buffer<Int32>,b:Buffer<Int32>,f:Bool):Buffer<Int32> { f ? a : b }; export read = (f:Bool):Int32 { x=Buffer<Int32>(2); y=Buffer<Int32>(2); next length(window(pick(x,y,f),0,3)) }', expected: 'exceeds buffer length' });
			a.compileError({ src: 'export size = (i:Int32,h:own NativeHandle,k:own NativeHandle):Int32 { b=Buffer<NativeHandle>(2); set(b,i+1,h); set(b,i+1,k); next length(window(b,0,2)) }', expected: 'vacant slot' });
			a.compileError({ src: 'sub = (b:Buffer<Int32>,n:Int32):Buffer<Int32> { window(b,0,n+1) }; export read = ():Int32 { b=Buffer<Int32>(4); next get(sub(b,1),2) }', expected: 'less than window length' });
			a.compileError({ src: 'export size = (h:own NativeHandle):Int32 { b=Buffer<NativeHandle>(1); set(b,0,h); [b,0] >> unset; next length(window(b,0,1)) }', expected: 'vacant slot' });
			checkBorrowedCall(a, 'sub = (b:Buffer<Int32>):Buffer<Int32> { window(b,0,length(b)) }; main { a=Array<Int32>(1); set(a,0,7); get(sub(a),0) >> out }', ['7']);
			a.compileError({ src: 'export size = (flag:Bool,h:own NativeHandle,k:own NativeHandle):Int32 { b=Buffer<NativeHandle>(2); set(b,0,h); set(b,1,k); flag ? unset(b,0) : unset(b,1); next length(window(b,0,2)) }', expected: 'vacant slot' });
			a.compileError({ src: 'sub = (b:Buffer<Int32>):Buffer<Int32> { w=window(b,1,length(b)); next window(w,0,length(w)) }; export read = ():Int32 { b=Buffer<Int32>(2); next get(sub(b),1) }', expected: 'less than window length' });
			a.compileError({ src: 'export size = (flag:Bool,i:Int32,h:own NativeHandle,k:own NativeHandle,l:own NativeHandle,m:own NativeHandle):Int32 { b=Buffer<NativeHandle>(3); set(b,0,h); set(b,1,k); set(b,2,l); flag ? unset(b,0) : unset(b,1); unset(b,2); set(b,i,m); next length(window(b,0,3)) }', expected: 'vacant slot' });
			a.compileError({ src: 'sub = (b:Buffer<Int32>):Buffer<Int32> { window(b,1,length(b)) }; export read = ():Int32 { b=Buffer<Int32>(3); next get(sub(sub(b)),1) }', expected: 'less than window length' });
			a.compileError({ src: 'export size = (flag:Bool,h:own NativeHandle):Int32 { b=Buffer<NativeHandle>(3); flag ? set(b,0,h) : set(b,2,h); next length(window(b,1,2)) }', expected: 'vacant slot' });
			a.compileError({ src: 'sub = (b:Buffer<Int32>,n:Int32):Buffer<Int32> { window(b,0,n) }; export read = ():Int32 { b=Buffer<Int32>(3); next get(sub(b,length(sub(b,1))),1) }', expected: 'less than window length' });
			a.compileError({ src: 'export size = (flag:Bool,h:own NativeHandle):Int32 { b=Buffer<NativeHandle>(3); set(b,flag ? 0 : 2,h); next length(window(b,1,2)) }', expected: 'vacant slot' });
			a.compileError({ src: 'sub = (b:Buffer<Int32>,n:Int32):Buffer<Int32> { window(b,0,n+1) }; export read = (flag:Bool,i:Int32):Int32 { a=Buffer<Int32>(3); b=Buffer<Int32>(4); w=flag ? sub(a,i) : sub(b,i); next get(w,i+1) }', expected: 'less than window length' });
			a.compileError({ src: 'export size = (flag:Bool,h:own NativeHandle):Int32 { b=Buffer<NativeHandle>(4); j=flag ? 0 : 2; set(b,j+1,h); next length(window(b,2,3)) }', expected: 'vacant slot' });
			a.compileError({ src: 'export read = (flag:Bool):Int32 { b=Buffer<Int32>(3); j=flag ? 0 : 2; next get(window(b,0,1),j-1) }', expected: 'less than window length' });
			a.compileError({ src: 'export size = (flag:Bool,h:own NativeHandle):Int32 { b=Buffer<NativeHandle>(3); j=flag ? 0 : 1; set(b,j+j,h); next length(window(b,1,2)) }', expected: 'vacant slot' });
			checkBorrowedCall(a, 'read = (flag:Bool):Int32 { b=Buffer<Int32>(4096); x0=flag ? 0 : 1; x1=x0+x0; x2=x1+x1; x3=x2+x2; x4=x3+x3; x5=x4+x4; next length(window(b,0,x5))+x0+x1+x2+x3+x4 }; main { read(true) >> out; read(false) >> out }', ['0','63']);
			a.compileError({ src: 'export read = (flag:Bool):Int32 { b=Buffer<Int32>(2); j=flag ? 0 : 4; next length(window(b,0,j-1)) }', expected: 'window range must satisfy' });
			a.compileError({ src: 'export size = (flag:Bool,h:own NativeHandle):Int32 { b=Buffer<NativeHandle>(2); j=flag ? 0 : 1; set(b,j+(1-j),h); next length(window(b,0,1)) }', expected: 'vacant slot' });
			a.compileError({ src: 'export read = (flag:Bool):Int32 { b=Buffer<Int32>(4); j=flag ? 1 : 2; next length(window(window(b,0,j),0,j+1)) }', expected: 'window range must satisfy' });
			a.compileError({ src: 'export size = (flag:Bool):Int32 { b=Buffer<NativeHandle>(2); j=flag ? 0 : 1; next length(window(b,j,j+1)) }', expected: 'vacant slot' });
			checkBorrowedCall(a, 'sub = (b:Buffer<Int32>,n:Int32):Buffer<Int32> { window(b,0,n == 0 ? 2 : 1) }; main { b=Buffer<Int32>(2); set(b,1,7); get(sub(b,0),length(sub(b,1))) >> out }', ['7']);
			a.compileError({ src: 'export size = (flag:Bool,h:own NativeHandle,k:own NativeHandle):Int32 { b=Buffer<NativeHandle>(2); j=flag ? 0 : 1; set(b,j,h); set(b,j+0,k); next length(window(b,0,2)) }', expected: 'vacant slot' });
			a.compileError({ src: 'sub = (b:Buffer<Int32>,f:Bool):Buffer<Int32> { window(b,0,f ? 1 : 2) }; main { b=Buffer<Int32>(2); get(sub(b,true),1) >> out }', expected: 'less than window length' });
			a.compileError({ src: 'export size = (i:Int32,h:own NativeHandle,k:own NativeHandle):Int32 { b=Buffer<NativeHandle>(2); set(b,i,h); set(b,i+0,k); next length(window(b,0,2)) }', expected: 'vacant slot' });
			a.compileError({ src: 'export read = (flag:Bool):Int32 { b=Buffer<Int32>(1); w=flag ? window(b,0,1) : b; next get(w,1) }', expected: 'less than window length' });
			a.compileError({ src: 'main { b=Buffer<Int32>(2); w=window(b,0,1); length(window(w,0,capacity(w)+1)) >> out }', expected: 'exceeds buffer length' });
			a.compileError({ src: 'export size = (flag:Bool,i:Int32,h:own NativeHandle,k:own NativeHandle):Int32 { b=Buffer<NativeHandle>(2); flag ? set(b,i,h) : set(b,i,h); set(b,i,k); next length(window(b,0,2)) }', expected: 'vacant slot' });
			a.compileError({ src: 'export read = (b:Buffer<Int32>,n:Int32):Int32 { w=window(b,0,n); next get(w,length(w)+0) }', expected: 'less than window length' });
			a.compileError({ src: 'export size = (flag:Bool,i:Int32,j:Int32,h:own NativeHandle,k:own NativeHandle):Int32 { b=Buffer<NativeHandle>(2); flag ? set(b,i,h) : set(b,j,h); flag ? set(b,i,k) : set(b,j,k); next length(window(b,0,2)) }', expected: 'vacant slot' });
			a.compileError({ src: 'export read = (n:Int32):Int32 { b=Buffer<Int32>(2); w=window(b,0,n); next get(w,length(w)+1) }', expected: 'less than window length' });
			a.compileError({ src: 'export size = (flag:Bool,i:Int32,k:Int32,h:own NativeHandle,l:own NativeHandle):Int32 { b=Buffer<NativeHandle>(2); j=flag ? i : k; set(b,j,h); set(b,j+0,l); next length(window(b,0,2)) }', expected: 'vacant slot' });
			a.compileError({ src: 'export read = (b:Buffer<Int32>,n:Int32):Int32 { w=window(b,0,n); next length(window(w,0,1+capacity(w))) }', expected: 'exceeds buffer length' });
			a.compileError({ src: 'export read = (n:Int32):Int32 { b=Buffer<Int32>(2); w=window(b,0,n); next length(window(w,0,n+1)) }', expected: 'exceeds buffer length' });
			a.compileError({ src: 'export size = (i:Int32):Int32 { b=Buffer<NativeHandle>(2); next length(window(b,i,i+1)) }', expected: 'vacant slot' });
			a.compileError({ src: 'export read = (b:Buffer<Int32>,i:Int32):Int32 { next get(window(b,i,i+1),1) }', expected: 'less than window length' });
			a.compileError({ src: 'export read = (n:Int32):Int32 { b=Buffer<Int32>(2); w=window(b,n+1,n+2); next get(w,1) }', expected: 'less than window length' });
			a.compileError({ src: 'export size = (i:Int32):Int32 { b=Buffer<NativeHandle>(3); next length(window(b,i+1,i+2)) }', expected: 'vacant slot' });
			a.compileError({ src: 'export read = (b:Buffer<Int32>,i:Int32,n:Int32):Int32 { next get(window(b,i,n),n-i) }', expected: 'less than window length' });
			a.compileError({ src: 'export read = (n:Int32):Int32 { b=Buffer<Int32>(n); next length(window(b,0,n+1)) }', expected: 'exceeds buffer length' });
			a.compileError({ src: 'export size = (i:Int32,h:own NativeHandle):Int32 { b=Buffer<NativeHandle>(3); set(b,i,h); next length(window(b,i+1,i+2)) }', expected: 'vacant slot' });
			a.compileError({ src: 'export size = (i:Int32,h:own NativeHandle):Int32 { b=Buffer<NativeHandle>(3); set(b,i+1,h); next length(window(b,i,i+1)) }', expected: 'vacant slot' });
			a.compileError({ src: 'main { b=Buffer<Int32>(2); b >> { get(window($,0,1),1) } >> out }', expected: 'less than window length' });
			a.compileError({ src: 'main { b=Buffer<Int32>(2); b >> { length(window($,0,3)) } >> out }', expected: 'exceeds buffer length' });
			a.compileError({ src: 'main { b=Buffer<Int32>(2); w=window(b,0,1); w >> { get($,1) } >> out }', expected: 'less than window length' });
			checkBorrowedCall(a, 'main { b=Buffer<Int32>(2); set(b,1,7); b >> { get(window($,1,2),0) } >> out }', ['7']);
			a.compileError({ src: 'main { b=Buffer<Int32>(2); b >> { window($,0,1) } >> { get($,1) } >> out }', expected: 'less than window length' });
			a.compileError({ src: 'main { b=Buffer<Int32>(2); b >> { window($,0,1) } >> { $ } >> { get($,1) } >> out }', expected: 'less than window length' });
			a.compileError({ src: 'main { b=Buffer<Int32>(2); b >> { window($,0,1) } >> { length(window($,0,2)) } >> out }', expected: 'exceeds buffer length' });
			checkBorrowedCall(a, 'main { b=Buffer<Int32>(2); set(b,1,7); b >> { window($,1,2) } >> { get($,0) } >> out }', ['7']);
			a.compileError({ src: 'sub=(b:Buffer<Int32>):Buffer<Int32> { window(b,0,1) }; main { b=Buffer<Int32>(2); b >> sub >> { get($,1) } >> out }', expected: 'less than window length' });
			a.compileError({ src: 'main { b=Buffer<Int32>(2); w=b >> { window($,0,1) } >> { $ }; get(w,1) >> out }', expected: 'less than window length' });
			const shared = Array.from({ length: 30 }, (_, i) => `x${i+1}=x${i}+(x${i}-0);`);
			checkBorrowedCall(a, `read = (flag:Bool):Int32 { b=Buffer<Int32>(1); x0=flag ? 0 : 1;
				${shared.join(' ')} next length(window(b,x30,x30))+${shared.map((_, i) => 'x'+i).join('+')} };
				main { read(true) >> out }`, ['0']);
			const chain = Array.from({ length: 30 }, (_, i) => `x${i+1}=x${i}+x${i}; y${i+1}=y${i}+y${i};`);
			checkBorrowedCall(a, `read = (seed:Int32):Int32 { b=Buffer<Int32>(1); x0=seed; y0=seed;
				${chain.join(' ')} next length(window(window(b,x30,y30),0,0))+${chain.map((_, i) => `x${i}+y${i}`).join('+')} };
				main { read(0) >> out }`, ['0']);
			a.compileError({ src: 'export read = (flag:Bool):Int32 { b=Buffer<Int32>(4); a=flag ? 1 : 2; e=flag ? 2 : 3; next length(window(window(b,0,a),0,e)) }', expected: 'window range must satisfy' });
			a.compileError({ src: 'export size = (flag:Bool):Int32 { b=Buffer<NativeHandle>(flag ? 1 : 2); next length(window(b,0,1)) }', expected: 'vacant slot' });
			const aliases = Array.from({ length: 12 }, (_, i) => `x${i+1}=flag ? x${i} : x${i};`);
			checkBorrowedCall(a, `read = (flag:Bool):Int32 { b=Buffer<Int32>(1); x0=flag ? 0 : 1; ${aliases.join(' ')} next length(window(b,0,x12))+${aliases.map((_, i) => 'x'+i).join('+')} }; main { read(true) >> out; read(false) >> out }`, ['0','13']);
			a.compileError({ src: 'read = (i:Int32):Int32 { b=Buffer<Int32>(2); next get(window(b,0,i),2) }; main { read(1) >> out }', expected: 'less than window length' });
			checkBorrowedCall(a, 'type Row = [items: Buffer<NativeHandle>,key: Int32]; main { b = Buffer<Row>(2); set(b,1,[items=Buffer<NativeHandle>(1),key=99]); state = [values=b]; w = window(state.values,1,2); get(w,0).key >> out }', ['99']);
			a.compileError({ src: 'main { b = Buffer<Uint8>(17); v = window(b,1,16); equalMask(Vector<Uint8>(v,0),Vector<Uint8>(0)) >> out }', expected: 'requires 16 bytes' });
			a.compileError({ src: 'main { b = Array<Int32>(2); length(window(b,0,1)) >> out }', expected: 'exceeds buffer length' });
			a.compileError({ src: 'main { b = Buffer<NativeHandle>(2); length(window(b,1,2)) >> out }', expected: 'vacant slot' });
		});
		p('Buffer windows and their elements cannot escape, move or outlive exclusive access.', a => {
			const source = (body: string) => `main { b = Buffer<String>(2); set(b,1,'old'); w = window(b,1,2); ${body} }`;
			for (const body of [
				"set(b,1,'new'); length(w) >> out",
				"x = get(w,0); set(b,1,'new'); x >> out",
				"v = window(w,0,1); [b,1,'new'] >> set; get(v,0) >> out",
			]) a.compileError({ src: source(body), expected: 'overlaps live element borrow' });
			a.compileError({ src: source("set(w,0,'new')"), expected: 'cannot mutably borrow' });
			a.compileError({ src: source('set(b,0,get(w,0))'), expected: 'cannot move borrowed' });
			a.compileError({ src: source('transfer(w,Array<String>(2)) >> length >> out'), expected: 'cannot move borrowed' });
			a.compileError({ src: 'export leak = (): Buffer<Int32> { b = Buffer<Int32>(1); next window(b,0,1) }', expected: 'dies with this block' });
			a.compileError({ src: `sub = <T>(b: Buffer<T>): Buffer<T> { window(b,0,1) };
main { b = Buffer<Int32>(2); w = sub(b); set(b,0,2); get(w,0) >> out }`, expected: 'overlaps live element borrow' });
			checkBorrowedCall(a, source("x = get(w,0); x >> out; set(b,1,'new'); get(b,1) >> out"), ['old','new']);
		});
		p('Element loans track the buffer field and concrete specialization.', a => {
			const fields = (field: string, read = 'state') => `type State = [buffer: Buffer<String>, other: Buffer<String>];
main { state: State = [buffer = Buffer<String>(1), other = Buffer<String>(1)];
set(state.buffer,0,'original\${1}'); view = state; alias = get(${read}.buffer,0); set(state.${field},0,'new'); alias >> out }`;
			a.compileError({ src: fields('buffer'), expected: 'mutable borrow of "state.buffer" overlaps live element borrow "alias"' });
			a.compileError({ src: fields('buffer', 'view'), expected: 'mutable borrow of "state.buffer" overlaps live element borrow "alias"' });
			const identity = (field: string) => fields(field, 'view')
				.replace('main {', 'identity = (s: State): State { s }; main {')
				.replace('view = state', 'view = identity(state)');
			a.compileError({ src: identity('buffer'), expected: 'mutable borrow of "state.buffer" overlaps live element borrow "alias"' });
			const read = (field: string) => fields(field)
				.replace('main {', 'read = (s: State): String { get(s.buffer,0) }; main {')
				.replace('view = state; alias = get(state.buffer,0)', 'alias = read(state)');
			a.compileError({ src: read('buffer'), expected: 'mutable borrow of "state.buffer" overlaps live element borrow "alias"' });
			checkBorrowedCall(a, read('other'), ['original1']);
			checkBorrowedCall(a, identity('other'), ['original1']);
			checkBorrowedCall(a, fields('other', 'view'), ['original1']);
			a.compileError({
				src: "main { b = Buffer<String>(1); set(b,0,'old'); state = [buffer = b]; alias = get(b,0); set(state.buffer,0,'new'); alias >> out }",
				expected: 'mutable borrow of "state.buffer" overlaps live element borrow "alias"',
			});
			const forwarded = (field: string) => `borrow = (b: var Buffer<String>): var Buffer<String> { b };
main { state = [buffer = Buffer<String>(1), other = Buffer<String>(1)]; set(state.buffer,0,'old');
alias = get(state.buffer,0); borrow(state.${field}) -> set(0,'new') -> length() >> out; alias >> out }`;
			checkBorrowedCall(a, forwarded('other'), ['1', 'old']);
			a.compileError({ src: forwarded('buffer'), expected: 'mutable borrow of "state.buffer" overlaps live element borrow "alias"' });
			const change = 'change = <T>(b: var Buffer<T>, v: own T) { alias = get(b,0); set(b,0,v); alias >> out };';
			checkBorrowedCall(a, change + 'main { b = Buffer<Int32>(1); set(b,0,7); change(b,8) }', ['7']);
			a.compileError({
				src: change + "main { b = Buffer<String>(1); set(b,0,'old'); change(b,'new') }",
				expected: 'mutable borrow of "b" overlaps live element borrow "alias"',
			});
		});
		p('Returned subrecords preserve the path to the borrowed buffer.', a => {
			const source = (field: string) => `type Inner = [buffer: Buffer<String>];
type State = [left: Inner, right: Inner]; pick = (s: State): Inner { s.left };
main { state: State = [left = [buffer = Buffer<String>(1)], right = [buffer = Buffer<String>(1)]];
set(state.left.buffer,0,'old'); view = pick(state); alias = get(view.buffer,0);
set(state.${field}.buffer,0,'new'); alias >> out }`;
			a.compileError({ src: source('left'), expected: 'mutable borrow of "state.left.buffer" overlaps live element borrow "alias"' });
			checkBorrowedCall(a, source('right'), ['old']);
		});
		p('Embedded buffer names and every possible owning field share element loans.', a => {
			const setup = "b = Buffer<String>(1); c = Buffer<String>(1); set(b,0,'old'); state = length(b) == 1 ? [x = b, y = c] : [x = c, y = b]";
			for (const field of ['x', 'y'])
				a.compileError({
					src: `main { ${setup}; alias = get(b,0); set(state.${field},0,'new'); alias >> out }`,
					expected: `mutable borrow of "state.${field}" overlaps live element borrow "alias"`,
				});
			for (const read of ['b', 'state.x'])
				a.compileError({
					src: `main { ${setup}; length(state.x) >> out; alias = get(${read},0); set(b,0,'new'); alias >> out }`,
					expected: 'mutable borrow of "b" overlaps live element borrow "alias"',
				});
		});
		p('Conditional record views retain both owners across statements.', a => {
			for (const owner of ['left', 'right'])
				a.compileError({
					src: `main { left = [buffer = Buffer<String>(1)]; right = [buffer = Buffer<String>(1)];
view = length(left.buffer) == 1 ? left : right; alias = get(view.buffer,0);
set(${owner}.buffer,0,'new'); alias >> out }`,
					expected: `mutable borrow of "${owner}.buffer" overlaps live element borrow "alias"`,
				});
		});
		p('Tuple mutations respect live element loans and allow retry after the last read.', (a: TestApi) => {
			const program = Program();
			const source = (body: string) => `main { b = Buffer<String>(2); set(b,0,'s\${2}'); x = get(b,0); ${body} }`;
			const write = "[b,0,'new'] >> set";
			for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
				const result = program.compile(source(`${write}; x >> out`), { target });
				a.equalValues(result.errors.map(e => e.message), ['mutable borrow of "b" overlaps live element borrow "x"']);
				a.equal(result.bytes, undefined);
				a.equal(result.ir, undefined);
			}
			const valid = program.compile(source(`x >> out; ${write}; get(b,0) >> out`));
			a.equalValues(valid.errors, []);
			a.assert(valid.bytes);
			const output: string[] = [];
			a.equal(runWasm(valid.bytes, text => output.push(text)).exitCode, 0);
			a.equalValues(output, ['s2', 'new']);
			checkBorrowedCall(a, source("c = Buffer<String>(1); [c,0,'new'] >> set; x >> out; get(c,0) >> out"), ['s2', 'new']);
		});
		p('Tuple stages check the selected mutable argument at its bound position.', a => {
			const source = (tuple: string) => `replace = (i: Int32, buf: var Buffer<String>) { set(buf,i,'new') }
| (i: Bool, buf: Buffer<String>) { length(buf) >> out };
main { b = Buffer<String>(1); set(b,0,'old'); x = get(b,0); ${tuple} >> replace; x >> out }`;
			for (const tuple of ['[0,b]', '[idx=0,items=b]', '[buf=b,i=0]'])
				a.compileError({ src: source(tuple), expected: 'mutable borrow of "b" overlaps live element borrow "x"' });
			for (const tuple of ['[true,b]', '[idx=true,items=b]'])
				checkBorrowedCall(a, source(tuple), ['1', 'old']);
			a.compileError({
				src: "f = (b: Buffer<String>) { [b,0,'new'] >> set }; main { b = Buffer<String>(1); f(b) }",
				expected: 'cannot mutably borrow shared binding "b"',
			});
			a.compileError({
				src: `main { b = Buffer<String>(1); set(b,0,'old'); x = get(b,0);
[items=b,i=0] >> (dst: var Buffer<String>, i: Int32) { set(dst,i,'new') }; x >> out }`,
				expected: 'mutable borrow of "b" overlaps live element borrow "x"',
			});
			const omitted = (body: string) => `replace = (i: Int32 = 0, buf: var Buffer<String>) { set(buf,i,'new') };
main { b = Buffer<String>(1); set(b,0,'old'); ${body} }`;
			checkBorrowedCall(a, omitted('[buf=b] >> replace; get(b,0) >> out'), ['new']);
			a.compileError({
				src: omitted('x = get(b,0); [buf=b] >> replace; x >> out'),
				expected: 'mutable borrow of "b" overlaps live element borrow "x"',
			});
			const rest = (last: string) => `main { b = Buffer<String>(1);
[b,0,${last}] >> (dst: var Buffer<String>, tail) { length(tail.1) >> out; set(dst,0,'new') } }`;
			a.compileError({ src: rest('b'), expected: 'mutable borrow of "b" overlaps argument 2' });
			checkBorrowedCall(a, rest('Buffer<String>(2)'), ['2']);
			for (const call of ['copy(b,b)', '[b,b] >> copy'])
				a.compileError({
					src: `copy = (dst: var Buffer<String>, src: Buffer<String>) { length(src) >> out; set(dst,0,'new') };
main { b = Buffer<String>(1); ${call} }`,
					expected: 'mutable borrow of "b" overlaps argument 2',
				});
		});
		p('Inline and named mutable stages respect live element loans.', a => {
			for (const stage of ["{ set($,0,'new'); done }", 'replace']) {
				const helper = stage === 'replace' ? "replace = (x: var Buffer<String>) { set(x,0,'new') };" : '';
				const source = (input: string) => `${helper}
main { b = Buffer<String>(1); ${input === 'c' ? 'c = Buffer<String>(1);' : ''} set(b,0,'old'); alias = get(b,0);
${input} >> ${stage}; alias >> out }`;
				a.compileError({ src: source('b'), expected: 'mutable borrow of "b" overlaps live element borrow "alias"' });
				checkBorrowedCall(a, source('c'), ['old']);
			}
		});
		p('Captured element loans last through their final read inside an inline stage.', a => {
			for (const [input, target] of [['1', 'b'], ['b', '$']]) {
				const source = (body: string, setup = '') => `main { b = Buffer<String>(1); ${setup}
set(b,0,'original\${1}'); alias = get(b,0); ${input} >> { ${body}; done } }`;
				const write = `set(${target},0,'new')`;
				for (const read of ['alias >> out', "t = 'changed!${2}'; alias >> out; t >> out"]) {
					const src = source(`${write}; ${read}`);
					const result = Program().compile(src);
					a.equal(result.bytes, undefined);
					a.ok(result.errors.some(e => e.message.includes('mutable borrow of "b" overlaps live element borrow "alias"')), src);
				}
				checkBorrowedCall(a, source(`alias >> out; ${write}`), ['original1']);
				checkBorrowedCall(a, source("set(c,0,'new'); alias >> out", 'c = Buffer<String>(1);'), ['original1']);
			}
		});
		p('Captured element loans span inline stages through the last read.', a => {
			const source = (first: string, second: string, setup = '') => `main { b = Buffer<String>(1); ${setup}
set(b,0,'original\${1}'); alias = get(b,0); 1 >> { ${first}; next $ } >> { ${second}; done } }`;
			const write = "set(b,0,'new')";
			const read = 'alias >> out';
			for (const body of [read, "t = 'changed!${2}'; alias >> out; t >> out"]) {
				const src = source(write, body);
				const result = Program().compile(src);
				a.equal(result.bytes, undefined);
				a.ok(result.errors.some(e => e.message.includes('mutable borrow of "b" overlaps live element borrow "alias"')), src);
			}
			checkBorrowedCall(a, source(read, write), ['original1']);
			checkBorrowedCall(a, source("set(c,0,'new')", read, 'c = Buffer<String>(1);'), ['original1']);
		});
		p('Element loans follow inline inputs and only the emitted borrow.', a => {
			a.compileError({
				src: "main { b = Buffer<String>(1); set(b,0,'old'); b >> { alias = get($,0); set($,0,'new'); alias >> out; done } }",
				expected: 'mutable borrow of "b" overlaps live element borrow "alias"',
			});
			for (const [read, write] of [['$', 'b'], ['b', '$']])
				a.compileError({
					src: `main { b = Buffer<String>(1); set(b,0,'old'); b >> { alias = get(${read},0); set(${write},0,'new'); alias >> out; done } }`,
					expected: 'mutable borrow of "b" overlaps live element borrow "alias"',
				});
			const source = (owner: string) => `main { b = Buffer<String>(1); other = Buffer<String>(1);
set(b,0,'old'); alias = other >> { get(b,0) }; set(${owner},0,'new'); alias >> out }`;
			a.compileError({ src: source('b'), expected: 'mutable borrow of "b" overlaps live element borrow "alias"' });
			checkBorrowedCall(a, source('other'), ['old']);
		});
		p('Test blocks enforce the same live element loans as main.', a => {
			for (const write of ["set(b,0,'new')", "[b,0,'new'] >> set"]) {
				const result = Program().compileTest(`#test { b = Buffer<String>(1); set(b,0,'old');
alias = get(b,0); ${write}; alias >> out } export target = (): Int32 { 1 }`);
				a.equal(result.bytes, undefined);
				a.ok(result.errors.some(e => e.message.includes('mutable borrow of "b" overlaps live element borrow "alias"')));
			}
		});
		p('Numeric field access and non-Copy element projections retain the buffer loan.', a => {
			a.compileError({
				src: "main { b = Buffer<String>(1); set(b,0,'old'); state = [buffer = b]; alias = get(b,0); set(state.0,0,'new'); alias >> out }",
				expected: 'mutable borrow of "state.buffer" overlaps live element borrow "alias"',
			});
			const source = (field: string) => `type Item = [s: String, n: Int32];
main { b = Buffer<Item>(1); set(b,0,[s = 'old', n = 1]); alias = get(b,0).${field};
set(b,0,[s = 'new', n = 2]); alias >> out }`;
			a.compileError({ src: source('s'), expected: 'mutable borrow of "b" overlaps live element borrow "alias"' });
			checkBorrowedCall(a, source('n'), ['1']);
		});
		p('Overload specialization order cannot hide a live element borrow.', a => {
			const source = (calls: string) => `write = (tag: Int32, x: var Buffer<String>, y: Buffer<String>) { set(x,0,'new') }
| (tag, x: Buffer<String>, y: var Buffer<String>) { set(y,0,'new') };
wrap = <T>(tag: T) { b = Buffer<String>(1); c = Buffer<String>(1); set(b,0,'old'); alias = get(b,0); write(tag,b,c); alias >> out };
main { ${calls} }`;
			checkBorrowedCall(a, source('wrap(true)'), ['old']);
			for (const calls of ['wrap(1); wrap(true)', 'wrap(true); wrap(1)'])
				a.compileError({ src: source(calls), expected: 'mutable borrow of "b" overlaps live element borrow "alias"' });
		});
		p('Mutable arguments cannot overlap non-Copy borrows in ordinary or threaded calls.', a => {
			const inspect = (call: string, stage = 'inspect = (b: var Buffer<String>, value: String) { value >> out }') => `${stage};
main { b = Buffer<String>(1); set(b, 0, 'original\${1}'); ${call} }`;
			for (const call of [
				'inspect(b, get(b, 0))',
				'b -> inspect(get(b, 0)) -> length() >> out',
				"b -> set(0, 'new') -> inspect(get(b, 0)) -> length() >> out",
			]) {
				const result = Program().compile(inspect(call));
				a.equal(result.bytes, undefined);
				a.ok(result.errors.some(e => e.message.includes('mutable borrow of "b" overlaps argument 2')), call);
			}
			checkBorrowedCall(a, inspect("b -> inspect('safe') -> length() >> out"), ['safe', '1']);
			checkBorrowedCall(a, inspect("b -> set(0, 'new') -> inspect('safe') -> length() >> out"), ['safe', '1']);
			const replace = "inspect = (b: var Buffer<String>, value: String) { set(b, 0, 'new'); value >> out }";
			const id = 'id = (s: String): String { s };';
			const forward = `${id} ${replace}`;
			const allocate = `inspect = (b: var Buffer<String>, value: String) {
	set(b, 0, 'new'); t = 'changed!\${2}'; value >> out; t >> out
}`;
			for (const [call, expected, stage] of [
				['inspect(b, alias)', ['original1'], replace],
				['b -> inspect(alias) -> length() >> out', ['original1', '1'], replace],
				['inspect(b, id(alias))', ['original1'], forward],
				['b -> inspect(id(alias)) -> length() >> out', ['original1', '1'], forward],
				['inspect(b, alias -> id())', ['original1', 'changed!2'], `${id} ${allocate}`],
				['b -> inspect(alias -> id()) -> length() >> out', ['original1', 'changed!2', '1'], `${id} ${allocate}`],
			] as const) {
				const result = Program().compile(inspect(`alias = get(b, 0); ${call}`, stage));
				a.equal(result.bytes, undefined);
				a.ok(result.errors.some(e => e.message.includes('mutable borrow of "b" overlaps argument 2')), call);
				checkBorrowedCall(a, inspect(`other = Buffer<String>(1); set(other, 0, 'original\${1}'); alias = get(other, 0); ${call}`, stage),
					[...expected]);
			}
			for (const threaded of [false, true]) {
				const call = (value: string) => threaded
					? `b -> inspect(${value}) -> length() >> out`
					: `inspect(b, ${value})`;
				const flag = 'flag = length(b) > 0;';
				const selected = call("flag ? alias : 'safe'");
				for (const invocation of [selected, call("flag ? 'safe' : alias")]) {
					const result = Program().compile(inspect(`${flag} alias = get(b, 0); ${invocation}`, allocate));
					a.equal(result.bytes, undefined);
					a.ok(result.errors.some(e => e.message.includes('mutable borrow of "b" overlaps argument 2')), invocation);
				}
				checkBorrowedCall(a, inspect(`${flag} other = Buffer<String>(1); set(other, 0, 'original\${1}'); alias = get(other, 0); ${selected}`, allocate),
					threaded ? ['original1', 'changed!2', '1'] : ['original1', 'changed!2']);
			}
			const first = `first = (x: String, y: String): String { y >> out; next x }; ${replace}`;
			checkBorrowedCall(a, inspect("alias = get(b, 0); inspect(b, first('safe', alias))", first), ['original1', 'safe']);
			checkBorrowedCall(a, inspect("alias = get(b, 0); b -> inspect(first('safe', alias)) -> length() >> out", first),
				['original1', 'safe', '1']);
			checkBorrowedCall(a, inspect("alias = get(b, 0); inspect(b, 'safe' -> first(alias))", first), ['original1', 'safe']);
			const size = 'size = (n: Int32, b: var Buffer<String>, value: String): Int32 { length(value) + n }';
			a.compileError({
				src: inspect('(1, b) -> size(get(b, 0)) >> out', size),
				expected: 'mutable borrow of "b" overlaps argument 3',
			});
			checkBorrowedCall(a, inspect("(1, b) -> size('safe') >> out", size), ['5']);
		});
		p('Record literal arguments retain the borrow of aliased buffer elements.', a => {
			for (const threaded of [false, true]) {
				const source = (owner?: string) => {
					const item = `[s = ${owner ? 'alias' : 'get(b, 0)'}, n = 1]`;
					return `type Item = [s: String, n: Int32];
inspect = (b: var Buffer<String>, value: Item) {
	set(b, 0, 'new'); t = 'changed!\${2}'; value.s >> out; t >> out
};
main {
	b = Buffer<String>(1); set(b, 0, 'original\${1}');
	other = Buffer<String>(1); set(other, 0, 'original\${1}');
	${owner ? `alias = get(${owner}, 0);` : ''}
	${threaded ? `b -> inspect(${item}) -> length() >> out` : `inspect(b, ${item})`}
}`;
				};
				for (const src of [source('b'), source()]) {
					const result = Program().compile(src);
					a.equal(result.bytes, undefined);
					a.equalValues(result.errors.map(e => e.message), ['mutable borrow of "b" overlaps argument 2']);
				}
				checkBorrowedCall(a, source('other'), ['original1', 'changed!2', ...(threaded ? ['1'] : [])]);
			}
		});
		p('Field arguments retain the borrow of their buffer element unless copied.', a => {
			const source = (call: string, owner: string, type: string) => `type Item = [s: String, n: Int32];
inspect = (b: var Buffer<Item>, value: ${type}) { set(b, 0, [s = 'new', n = 2]); value >> out };
main {
	b = Buffer<Item>(1); set(b, 0, [s = 'old', n = 1]);
	other = Buffer<Item>(1); set(other, 0, [s = 'other', n = 3]);
	alias = get(${owner}, 0); ${call}
}`;
			for (const threaded of [false, true]) {
				const call = (field: string) => threaded
					? `b -> inspect(alias.${field}) -> length() >> out`
					: `inspect(b, alias.${field})`;
				const result = Program().compile(source(call('s'), 'b', 'String'));
				a.equal(result.bytes, undefined);
				a.ok(result.errors.some(e => e.message.includes('mutable borrow of "b" overlaps argument 2')), call('s'));
				const tail = threaded ? ['1'] : [];
				checkBorrowedCall(a, source(call('s'), 'other', 'String'), ['other', ...tail]);
				checkBorrowedCall(a, source(call('n'), 'b', 'Int32'), ['1', ...tail]);
			}
		});
		p('A var result carries the returned binding into subsequent mutable overlap checks.', a => {
			const borrow = 'borrow = (b: var Buffer<String>): var Buffer<String> { b };';
			const inspect = (stage: string, value: string, init = "Buffer<String>(1); set(b, 0, 'value')") => `${stage ? borrow : ''}
inspect = (b: var Buffer<String>, value: String) { set(b, 0, 'new'); value >> out };
main { b = ${init}; b -> ${stage}inspect(${value}) -> length() >> out }`;
			for (const [stage, init] of [
				[''], ['borrow() -> '], ['borrow() -> borrow() -> '],
				['borrow() -> ', "Buffer<String>(1) -> set(0, 'value')"],
			] as const) {
				const result = Program().compile(inspect(stage, 'get(b, 0)', init));
				a.equal(result.bytes, undefined);
				a.ok(result.errors.some(e => e.message.includes('mutable borrow of "b" overlaps argument 2')), stage);
			}
			checkBorrowedCall(a, inspect('borrow() -> ', "'safe'"), ['safe', '1']);
			checkBorrowedCall(a, `second = (a: var Buffer<String>, b: var Buffer<String>): var Buffer<String> { set(a, 0, 'first'); next b };
inspect = (b: var Buffer<String>, value: String) { set(b, 0, 'new'); value >> out };
main { a = Buffer<String>(1); b = Buffer<String>(1); a -> second(b) -> inspect(get(a, 0)) -> length() >> out }`, ['first', '1']);
		});
		p('Specialized mutable stages check only the returned binding of a preceding var stage.', a => {
			const source = (other: string) => `second = (a: var Buffer<Int32>, b: var Buffer<Int32>): var Buffer<Int32> { set(a, 0, 1); next b };
write = (x: var Buffer<Int32>, y: var Buffer<Int32>, tag: Int32) { set(x,0,tag); set(y,0,2) } | (x,y,tag) { };
wrap = <T>(tag: T) { a = Buffer<Int32>(1); b = Buffer<Int32>(1); a -> second(b) -> write(${other}, tag) -> get(0) >> out };
main { wrap(7) }`;
			checkBorrowedCall(a, source('a'), ['7']);
			a.compileError({ src: source('b'), expected: 'mutable borrow of "b" overlaps another argument' });
		});
		p('A specialized forwarding overload selects the mutable binding returned by its concrete arm.', a => {
			const source = (other: string, fallback: string) => `second = (a: var Buffer<Int32>, b: var Buffer<Int32>, n: Int32): var Buffer<Int32> { set(a, 0, 1); next b } | <A,B>(a: var A, b: var B, n): var A { a };
write = (x: var Buffer<Int32>, y: var Buffer<Int32>, tag: Int32) { set(x,0,tag); set(y,0,2) }${fallback};
wrap = <T>(tag: T) { a = Buffer<Int32>(1); b = Buffer<Int32>(1); a -> second(b,tag) -> write(${other}, tag) -> get(0) >> out };
main { wrap(7) }`;
			for (const fallback of ['', ' | (x,y,tag) { }']) {
				checkBorrowedCall(a, source('a', fallback), ['7']);
				a.compileError({ src: source('b', fallback), expected: 'mutable borrow of "b" overlaps another argument' });
			}
		});
		p('A packed mutable input uses the forwarding overload selected at specialization.', a => {
			const source = (other: string) => `second = (a: var Buffer<Int32>, b: var Buffer<Int32>, n: Int32): var Buffer<Int32> { set(a, 0, 1); next b } | <A,B>(a: var A, b: var B, n): var A { a };
write = (i: Int32, x: var Buffer<Int32>, y: var Buffer<Int32>, tag: Int32): Int32 { set(x,0,tag); set(y,0,i); next get(x,0) };
wrap = <T>(tag: T) { a = Buffer<Int32>(1); b = Buffer<Int32>(1); (1, second(a,b,tag)) -> write(${other}, tag) >> out };
main { wrap(7) }`;
			checkBorrowedCall(a, source('a'), ['7']);
			a.compileError({ src: source('b'), expected: 'mutable borrow of "b" overlaps another argument' });
		});
		compileError({
			p: 'Deferring a packed forwarding overload preserves independent mutable argument checks.',
			src: `second = (a: var Buffer<Int32>, b: var Buffer<Int32>, n: Int32): var Buffer<Int32> { set(a, 0, 1); next b } | <A,B>(a: var A, b: var B, n): var A { a };
write = (i: Int32, x: var Buffer<Int32>, c: var Buffer<String>, v: String): Int32 { set(c,0,'new'); v >> out; set(x,0,i); next get(x,0) };
wrap = <T>(tag: T) { a = Buffer<Int32>(1); b = Buffer<Int32>(1); c = Buffer<String>(1); set(c,0,'old'); (1, second(a,b,tag)) -> write(c,get(c,0)) >> out };
main { wrap(7) }`,
			expected: 'mutable borrow of "c" overlaps argument 4',
		});
		p('Copy arguments read the pre-mutation value in ordinary and threaded calls.', a => {
			for (const call of [
				'write(b, get(b, 0)); get(b, 0)',
				'b -> write(get(b, 0)) -> get(0)',
				'b -> borrow() -> write(get(b, 0)) -> get(0)',
				'alias = get(b, 0); write(b, alias); get(b, 0)',
				'alias = get(b, 0); b -> write(alias) -> get(0)',
			])
				checkBorrowedCall(a, `${call.includes('borrow') ? 'borrow = (b: var Buffer<Int32>): var Buffer<Int32> { b };' : ''}
write = (b: var Buffer<Int32>, value: Int32) { set(b, 0, 9); value >> out };
main { b = Buffer<Int32>(1); set(b, 0, 3); ${call} >> out }`, ['3', '9']);
		});
		p('Mutable thread inputs must be distinct from other mutable arguments.', a => {
			const pair = (other: string) => `write = (a: var Buffer<Int32>, b: var Buffer<Int32>) { set(a, 0, 1); set(b, 0, 2) };
main { a = Buffer<Int32>(1); b = Buffer<Int32>(1); a -> write(${other}) -> get(0) >> out; get(b, 0) >> out }`;
			a.compileError({ src: pair('a'), expected: 'mutable borrow of "a" overlaps another argument' });
			checkBorrowedCall(a, pair('b'), ['1', '2']);
			checkBorrowedCall(a, 'main { Buffer<Int32>(1) -> set(0, 7) -> get(0) >> out }', ['7']);
		});
		testBlock({
			p: 'An explicit `var` result preserves mutable access derived from any mutable parameter.',
			src: `borrow = (b: var Buffer<Int32>): var Buffer<Int32> { b };
choose = (a: var Buffer<Int32>, b: var Buffer<Int32>, first: Bool): var Buffer<Int32> { first ? a : b };
write = (b: var Buffer<Int32>) { set(b, 0, 7) };
#test { equal(target(), 14) }
export target = (): Int32 {
	a = Buffer<Int32>(1);
	b = Buffer<Int32>(1);
	set(a, 0, 1);
	set(b, 0, 2);
	borrow(a) >> write;
	choose(a, b, false) >> write;
	next get(a, 0) + get(b, 0)
}`,
			out: [],
		});
		compileError({
			p: 'A `var` result must originate from a mutable parameter.',
			src: `borrow = (b: Buffer<Int32>): var Buffer<Int32> { b }; main { }`,
			expected: '`var` result must originate from a `var` parameter',
		});
		testBlock({
			p: 'A mutable borrow emitted through a pipeline may be reborrowed mutably or shared without transferring ownership.',
			src: `forward = (a: var Array<Int32>) { a };
write = (a: var Array<Int32>) { set(a, 0, 7) };
read = (a: Array<Int32>): Int32 { get(a, 0) };
#test { equal(target(), 7) }
export target = (): Int32 {
	a = Array<Int32>(1);
	a >> forward >> write;
	a >> forward >> read >> out;
	next get(a, 0)
}`,
			out: ['7'],
		});
		compileError({
			p: 'A mutable borrow emitted through a pipeline cannot move into an owning stage.',
			src: `consume = (a: own Array<Int32>) { length(a) >> out };
forwardThenWrite = (a: var Array<Int32>) { next a; set(a, 0, 99) };
main { a = Array<Int32>(1); set(a, 0, 7); a >> forwardThenWrite >> consume }`,
			expected: 'cannot move mutable borrow',
		});
		compileError({
			p: 'A shared borrow emitted through a pipeline cannot move into an owning stage.',
			src: `consume = (a: own Array<Int32>) { length(a) >> out };
forward = (a: Array<Int32>) { a };
main { a = Array<Int32>(1); a >> forward >> consume }`,
			expected: 'cannot move shared borrow',
		});
		testBlock({
			p: 'Thread-first stages preserve ownership through explicit own input and own output contracts.',
			src: `write = (a: own Buffer<Int32>, n: Int32): own Buffer<Int32> { set(a, 0, n); next a };
consume = (a: own Buffer<Int32>): Int32 { get(a, 0) };
#test { equal(target(), 9) }
export target = (): Int32 {
	Buffer<Int32>(1) -> write(7) -> write(9) -> consume()
}`,
			out: [],
		});
		compileError({
			p: 'An immediate thread-first chain cannot recover ownership from an identical shared result.',
			src: `forward = (a: Buffer<Int32>): Buffer<Int32> { a };
consume = (a: own Buffer<Int32>): Int32 { length(a) };
main { Buffer<Int32>(1) -> forward() -> consume() >> out }`,
			expected: 'cannot move borrowed',
		});
		compileError({
			p: 'An immediate thread-first chain cannot recover ownership from an identical mutable result.',
			src: `forward = (a: var Buffer<Int32>): var Buffer<Int32> { a };
consume = (a: own Buffer<Int32>): Int32 { length(a) };
main { a = Buffer<Int32>(1); a -> forward() -> consume() >> out }`,
			expected: 'cannot move borrowed',
		});
		compileError({
			p: 'Repeated mutable emissions cannot supply ownership to consuming pipeline stages.',
			src: `forward = (a: var Array<Int32>) { next a; next a };
consume = (a: own Array<Int32>): Int32 { length(a) };
main { a = Array<Int32>(1); a >> forward >> consume >> out }`,
			expected: 'cannot move mutable borrow',
		});
		compileError({
			src: `main { count = 1; count = 2 >> out; }`,
			expected: 'Cannot reassign binding',
		});
		compileError({
			src: `main { count: var = 1; count = 2 }`,
			expected: 'Cannot reassign binding',
		});
		compileError({
			p: 'Binding reassignment is rejected inside pipe-stage bodies too.',
			src: `main { count: var = 0; loop >> (i: Int32) { i >= 1 ? break; count = count + 1 } }`,
			expected: 'Cannot reassign binding',
		});
		compileError({
			src: `main { a: Int32 >> out }`,
			expected: 'declaration without value',
		});
		compileError({
			src: `main { x = 1; demo = { x: Int32 = 2; next x; }; demo() >> out; }`,
			expected: 'Cannot redeclare block-scoped variable',
		});
		compileError({
			src: `main { unused = 42 >> out }`,
			expected: 'is declared but never used',
		});
	});

	h('Types', ({ expr, rule, compileError }) => {
		rule({
			p: 'Type names begin uppercase and storage widths are explicit: signed and unsigned integers use `Int8`…`Int64` and `Uint8`…`Uint64`; floats use `Float32` or `Float64`. Other built-ins include `String`, `Bool`, `Void`, `Error`, and `Fn`. Value names and special values are lowercase.',
			src: `count: Int64 = 42; main { count >> out }`,
			ast: `(root (def :count typeident 42) (main (>> :count :out)))`,
			out: ['42'],
		});
		rule({
			src: `pi = 3.14159; main { pi >> out }`,
			ast: `(root (def :pi ? 3.14159) (main (>> :pi :out)))`,
			out: ['3.14159'],
		});
		rule({
			src: `name: String = 'Alice'; main { name >> out }`,
			ast: `(root (def :name typeident 'Alice') (main (>> :name :out)))`,
			out: ['Alice'],
		});
		expr({
			src: "'${Char(72)}${Char(105)}'",
			ast: `(interp (call typeident 72) (call typeident 105))`,
			out: ['Hi'],
		});
		expr({
			src: "'${'foo'}${'bar'}'",
			ast: `(interp 'foo' 'bar')`,
			out: ['foobar'],
		});
		expr({
			src: "'${'Hi'}${Char(33)}'",
			ast: `(interp 'Hi' (call typeident 33))`,
			out: ['Hi!'],
		});
		expr({
			src: `String(Char(72))`,
			ast: `(call typeident (call typeident 72))`,
			out: ['H'],
		});
		expr({
			src: "'${Uint16(233)}'",
			ast: `(interp (call typeident 233))`,
			out: ['233'],
		});
		expr({
			src: `Int32(2.5)`,
			ast: `(call typeident 2.5)`,
			out: ['2'],
		});
		compileError({
			src: `main { 'foo' -> Int32() >> out }`,
			expected: 'Cannot convert',
		});
		compileError({
			src: `main { 1 -> Int32(1.5) >> out }`,
			expected: 'takes a single numeric value',
		});
		compileError({
			src: `main { Int64('hello') >> out }`,
			expected: 'Cannot convert',
		});
		compileError({
			src: `main { Uint8([1, 2]) >> out }`,
			expected: 'Cannot convert',
		});
		compileError({
			src: `main { Float64(false) >> out }`,
			expected: 'Cannot convert',
		});
		expr({
			src: `[Uint8(72), Uint8(105)].1`,
			ast: `(. (data (, (call typeident 72) (call typeident 105))) 1)`,
			out: ['105'],
		});
		compileError({
			src: `s: String = [Uint8(72), Uint8(105)]`,
			expected: 'not assignable',
		});
		expr({
			src: `'abc' == 'abc'`,
			ast: `(== 'abc' 'abc')`,
			out: ['true'],
		});
		expr({
			src: `'abc' == 'abd'`,
			ast: `(== 'abc' 'abd')`,
			out: ['false'],
		});
		expr({
			src: `'ab' == 'abc'`,
			ast: `(== 'ab' 'abc')`,
			out: ['false'],
		});
		expr({
			src: "'${Char(104)}${Char(105)}' == 'hi'",
			ast: `(== (interp (call typeident 104) (call typeident 105)) 'hi')`,
			out: ['true'],
		});
		expr({
			src: `'abc' != 'abd'`,
			ast: `(!= 'abc' 'abd')`,
			out: ['true'],
		});
		rule({
			src: `flag = true; main { flag >> out }`,
			ast: `(root (def :flag ? :true) (main (>> :flag :out)))`,
			out: ['true'],
		});
		rule({
			src: `mode: 'on' | 'off' = 'on'; main { mode >> out }`,
			ast: `(root (def :mode typeident 'on') (main (>> :mode :out)))`,
			out: ['on'],
		});
		compileError({
			src: `mode: 'on' | 'off' = 'invalid'`,
			expected: 'is not assignable',
		});
		rule({
			src: `n: Int32 | String = 42; main { n >> out }`,
			ast: `(root (def :n typeident 42) (main (>> :n :out)))`,
			out: ['42'],
		});
		rule({
			src: `type Point = [ x: Int32, y: Int32 ]; p: Point = [ x = 10, y = 20 ]; main { p.x >> out }`,
			ast: `(root (type :Point (data (, (propdef :x typeident ?) (propdef :y typeident ?)))) (def :p typeident (data (, (propdef :x ? 10) (propdef :y ? 20)))) (main (>> (. :p :x) :out)))`,
			out: ['10'],
		});
		compileError({
			src: `type Celsius = [ deg: Int32 ]; type Fahrenheit = [ deg: Int32 ]; freezing = (): Celsius { [ deg = 0 ] }; f: Fahrenheit = freezing();`,
			expected: 'not assignable',
		});
		rule({
			src: `type Named = [ name: String ]; type Aged = [ age: Int32 ]; type Person = Named & Aged; person: Person = [ name = 'Alice', age = 30 ]; main { person.name >> out }`,
			ast: `(root (type :Named (data (propdef :name typeident ?))) (type :Aged (data (propdef :age typeident ?))) (type :Person (& typeident typeident)) (def :person typeident (data (, (propdef :name ? 'Alice') (propdef :age ? 30)))) (main (>> (. :person :name) :out)))`,
			out: ['Alice'],
		});
		rule({
			src: `type Named = [ name: String ]; type Stamped = Named & [ id: Int32 ]; mk = (): Stamped { [ name = 'Ada', id = 7 ] }; nameOf = (n: Named): String { n.name }; main { nameOf(mk()) >> out }`,
			ast: `(root (type :Named (data (propdef :name typeident ?))) (type :Stamped (& typeident (data (propdef :id typeident ?)))) (def :mk ? (fn typeident (next (data (, (propdef :name ? 'Ada') (propdef :id ? 7)))))) (def :nameOf ? (fn (parameter :n typeident ?) typeident (next (. :n :name)))) (main (>> (call :nameOf (call :mk ?)) :out)))`,
			out: ['Ada'],
		});
		rule({
			src: `type Point = [ x: Int32 ]; type Circle = [ r: Int32 ]; mp = (): Point { [ x = 1 ] }; mc = (): Circle { [ r = 9 ] }; shape = (n: Int32): Point | Circle { n > 0 ? mp() : mc() }; main { shape(0 - 1) >> Point { 1 } | Circle { 2 } >> out }`,
			ast: `(root (type :Point (data (propdef :x typeident ?))) (type :Circle (data (propdef :r typeident ?))) (def :mp ? (fn typeident (next (data (propdef :x ? 1))))) (def :mc ? (fn typeident (next (data (propdef :r ? 9))))) (def :shape ? (fn (parameter :n typeident ?) typeident (next (? (> :n 0) (call :mp ?) (call :mc ?))))) (main (>> (call :shape (- 0 1)) (| (fn (parameter ? typeident ?) (next 1)) (fn (parameter ? typeident ?) (next 2))) :out)))`,
			out: ['2'],
		});
		rule({
			src: `pick = (n: Int32): own Int32 | String { n > 0 ? 42 : 'hi' }; main { pick(1) >> Int32 { 0 - 1 } | String { 99 } >> out; pick(0) >> Int32 { 0 - 1 } | String { 99 } >> out; }`,
			ast: `(root (def :pick ? (fn (parameter :n typeident ?) typeident (next (? (> :n 0) 42 'hi')))) (main (>> (call :pick 1) (| (fn (parameter ? typeident ?) (next (- 0 1))) (fn (parameter ? typeident ?) (next 99))) :out) (>> (call :pick 0) (| (fn (parameter ? typeident ?) (next (- 0 1))) (fn (parameter ? typeident ?) (next 99))) :out)))`,
			out: ['-1', '99'],
		});
		rule({
			src: `d = (n: Int32): own Int32 | DivByZero | NumericOverflow { 10 / n }; f = (u: Int32 | DivByZero | NumericOverflow): Int32 { u >> Int32 { $ } | Error { 0 - 1 } }; main { f(d(2)) >> out; f(d(0)) >> out; }`,
			ast: `(root (def :d ? (fn (parameter :n typeident ?) typeident (next (/ 10 :n)))) (def :f ? (fn (parameter :u typeident ?) typeident (next (>> :u (| (fn (parameter ? typeident ?) (next $)) (fn (parameter ? typeident ?) (next (- 0 1)))))))) (main (>> (call :f (call :d 2)) :out) (>> (call :f (call :d 0)) :out)))`,
			out: ['5', '-1'],
		});
		rule({
			src: `d = (n: Int32): Int32 | DivByZero | NumericOverflow { 10 / n }; id = (u: Int32 | DivByZero | NumericOverflow): Int32 | DivByZero | NumericOverflow { u }; main { id(d(2)) >> Int32 { $ } | Error { 0 } >> out; id(d(0)) >> Int32 { $ } | Error { 0 } >> out; }`,
			ast: `(root (def :d ? (fn (parameter :n typeident ?) typeident (next (/ 10 :n)))) (def :id ? (fn (parameter :u typeident ?) typeident (next :u))) (main (>> (call :id (call :d 2)) (| (fn (parameter ? typeident ?) (next $)) (fn (parameter ? typeident ?) (next 0))) :out) (>> (call :id (call :d 0)) (| (fn (parameter ? typeident ?) (next $)) (fn (parameter ? typeident ?) (next 0))) :out)))`,
			out: ['5', '0'],
		});
		rule({
			src: `pick = (n: Int32): own Int32 | String | Bool { n > 5 ? 1 : (n > 0 ? 'mid' : true) }; main { pick(9) >> Int32 { 100 } | String { 200 } | Bool { 300 } >> out; pick(3) >> Int32 { 100 } | String { 200 } | Bool { 300 } >> out; pick(0) >> Int32 { 100 } | String { 200 } | Bool { 300 } >> out; }`,
			ast: `(root (def :pick ? (fn (parameter :n typeident ?) typeident (next (? (> :n 5) 1 (? (> :n 0) 'mid' :true))))) (main (>> (call :pick 9) (| (| (fn (parameter ? typeident ?) (next 100)) (fn (parameter ? typeident ?) (next 200))) (fn (parameter ? typeident ?) (next 300))) :out) (>> (call :pick 3) (| (| (fn (parameter ? typeident ?) (next 100)) (fn (parameter ? typeident ?) (next 200))) (fn (parameter ? typeident ?) (next 300))) :out) (>> (call :pick 0) (| (| (fn (parameter ? typeident ?) (next 100)) (fn (parameter ? typeident ?) (next 200))) (fn (parameter ? typeident ?) (next 300))) :out)))`,
			out: ['100', '200', '300'],
		});
		rule({
			src: `mixed = (n: Int32): own Float64 | String { n > 0 ? 3.14 : 'hi' }; main { mixed(1) >> Float64 { $ } | String { 0.0 } >> out; mixed(0) >> Float64 { 1.5 } | String { 2.5 } >> out; }`,
			ast: `(root (def :mixed ? (fn (parameter :n typeident ?) typeident (next (? (> :n 0) 3.14 'hi')))) (main (>> (call :mixed 1) (| (fn (parameter ? typeident ?) (next $)) (fn (parameter ? typeident ?) (next 0))) :out) (>> (call :mixed 0) (| (fn (parameter ? typeident ?) (next 1.5)) (fn (parameter ? typeident ?) (next 2.5))) :out)))`,
			out: ['3.14', '2.5'],
		});
		rule({
			src: `mixed = (n: Int32): own Float64 | String { n > 0 ? 3.14 : 'hello' }; main { mixed(1) >> out; mixed(0) >> out; }`,
			ast: `(root (def :mixed ? (fn (parameter :n typeident ?) typeident (next (? (> :n 0) 3.14 'hello')))) (main (>> (call :mixed 1) :out) (>> (call :mixed 0) :out)))`,
			out: ['3.14', 'hello'],
		});
		rule({
			src: `log = (n: Int32) { out(n) }; main { 7 >> log }`,
			ast: `(root (def :log ? (fn (parameter :n typeident ?) (next (call :out :n)))) (main (>> 7 :log)))`,
			out: ['7'],
		});
		rule({
			p: '`Void` is the explicit empty emission signature. A function annotated `Void` must emit nothing.',
			src: `log = (n: Int32): Void { out(n) }; main { 7 >> log }`,
			ast: `(root (def :log ? (fn (parameter :n typeident ?) typeident (next (call :out :n)))) (main (>> 7 :log)))`,
			out: ['7'],
		});
		compileError({
			src: `main { bad = (): Void { 1 }; bad() >> out }`,
			expected: 'declares no emissions but produces 1',
		});
		expr({
			pre: `emit = (n: Int32): Int32 | Void { n }`,
			src: `(emit(7) ?? 9)`,
			ast: `(?? (call :emit 7) 9)`,
			out: ['7'],
		});
		compileError({
			src: `emit = (n: Int32): Int32 | { Bool, Int32 } { n }; main { emit(7) >> out }`,
			expected: 'one fixed emission layout',
		});
	});

	h('Int64', ({ rule, compileError }) => {
		rule({
			p: 'An integer literal is typed by its value: `Int32` when it fits, `Int64` otherwise (the analog of float-by-syntax).',
			src: `main { 5000000000 >> out }`,
			ast: `(root (main (>> 5000000000 :out)))`,
			out: ['5000000000'],
		});
		rule({
			p: 'A literal adopts any integer type whose range holds its value in declarations, parameters, and returns. Non-literal values still convert explicitly (`Int64(x)`).',
			src: `n: Int64 = 5;
f = (a: Int64): Int64 { n > 0 ? a + a : 5000000000 };
main {
	f(7) >> out;
	b: Uint8 = 200;
	b >> out;
}`,
			ast: `(root (def :n typeident 5) (def :f ? (fn (parameter :a typeident ?) typeident (next (? (> :n 0) (+ :a :a) 5000000000)))) (main (>> (call :f 7) :out) (def :b typeident 200) (>> :b :out)))`,
			out: ['14', '200'],
		});
		compileError({
			p: 'A literal outside the target range does not adopt.',
			src: `main { b: Uint8 = 300; b >> out }`,
			expected: 'not assignable to declared type "Uint8"',
		});
		compileError({
			p: 'Int literals never adopt float types — a float is written with a point or exponent.',
			src: `main { x: Float64 = 5; x >> out }`,
			expected: 'not assignable to declared type "Float64"',
		});
		rule({
			p: 'Integer literals are exact across the full 64-bit range (parsed as a BigInt past the safe-integer range); only values above 2^64-1 are rejected.',
			src: `main { 9007199254740993 >> out; 18446744073709551615 >> out }`,
			ast: `(root (main (>> 9007199254740993 :out) (>> 18446744073709551615 :out)))`,
			out: ['9007199254740993', '18446744073709551615'],
		});
		compileError({
			src: `main { 20000000000000000000 >> out }`,
			expected: 'Integer literal is too large',
		});
		rule({
			src: `f = (a: Int64, b: Int64): Int64 { a + b };
main {
	f(Int64(5), Int64(7)) >> out
}`,
			ast: `(root (def :f ? (fn (parameter :a typeident ?) (parameter :b typeident ?) typeident (next (+ :a :b)))) (main (>> (call :f (, (call typeident 5) (call typeident 7))) :out)))`,
			out: ['12'],
		});
		rule({
			src: `main {
	Int64(1000000) * Int64(1000000) >> out
}`,
			ast: `(root (main (>> (* (call typeident 1000000) (call typeident 1000000)) :out)))`,
			out: ['1000000000000'],
		});
		rule({
			src: `f = (a: Int64, b: Int64): Int64 | DivByZero | NumericOverflow { a / b };
main {
	f(Int64(20), Int64(4)) >> Int64 { $ } | Error { Int64(0) } >> out;
	f(Int64(20), Int64(0)) >> Int64 { $ } | Error { Int64(0 - 1) } >> out;
}`,
			ast: `(root (def :f ? (fn (parameter :a typeident ?) (parameter :b typeident ?) typeident (next (/ :a :b)))) (main (>> (call :f (, (call typeident 20) (call typeident 4))) (| (fn (parameter ? typeident ?) (next $)) (fn (parameter ? typeident ?) (next (call typeident 0)))) :out) (>> (call :f (, (call typeident 20) (call typeident 0))) (| (fn (parameter ? typeident ?) (next $)) (fn (parameter ? typeident ?) (next (call typeident (- 0 1))))) :out)))`,
			out: ['5', '-1'],
		});
		rule({
			src: `main {
	Int64(10) + 3 >> out
}`,
			ast: `(root (main (>> (+ (call typeident 10) 3) :out)))`,
			out: ['13'],
		});
		rule({
			src: `main {
	Int64(5) < Int64(7) >> out
}`,
			ast: `(root (main (>> (< (call typeident 5) (call typeident 7)) :out)))`,
			out: ['true'],
		});
		rule({
			src: `main {
	Int64(5) + 2.5 >> out
}`,
			ast: `(root (main (>> (+ (call typeident 5) 2.5) :out)))`,
			out: ['7.5'],
		});
	});

	h('Unsigned integers', ({ rule }) => {
		rule({
			p: 'Unsigned types use unsigned arithmetic, comparison, and formatting — a value with the high bit set is not misread as negative. `String`/`out` and the usual arithmetic conversions preserve unsignedness.',
			src: `main { Uint32(4000000000) >> out }`,
			ast: `(root (main (>> (call typeident 4000000000) :out)))`,
			out: ['4000000000'],
		});
		rule({
			src: `main { Uint32(4294967295) >> out }`,
			ast: `(root (main (>> (call typeident 4294967295) :out)))`,
			out: ['4294967295'],
		});
		rule({
			src: `main { (Uint64(9000000000) * Uint64(2000000000)) >> out }`,
			ast: `(root (main (>> (* (call typeident 9000000000) (call typeident 2000000000)) :out)))`,
			out: ['18000000000000000000'],
		});
		rule({
			src: `main { (Uint32(4000000000) / Uint32(10)) >> out }`,
			ast: `(root (main (>> (/ (call typeident 4000000000) (call typeident 10)) :out)))`,
			out: ['400000000'],
		});
		rule({
			src: `main { (Uint32(4000000000) < Uint32(10) ? 'lt' : 'ge') >> out }`,
			ast: `(root (main (>> (? (< (call typeident 4000000000) (call typeident 10)) 'lt' 'ge') :out)))`,
			out: ['ge'],
		});
		rule({
			p: 'Dispatch prefers an exact type match over an int-widening one, so a `Uint32` argument binds the `Uint32` arm rather than a signed `Int32` arm listed before it.',
			src: `classify = (n: Int32): String { 'signed' } | (n: Uint32): String { 'unsigned' };
main { classify(Uint32(5)) >> out; classify(5) >> out }`,
			ast: `(root (def :classify ? (| (fn (parameter :n typeident ?) typeident (next 'signed')) (fn (parameter :n typeident ?) typeident (next 'unsigned')))) (main (>> (call :classify (call typeident 5)) :out) (>> (call :classify 5) :out)))`,
			out: ['unsigned', 'signed'],
		});
	});

	h('Program exit', ({ rule }) => {
		rule({
			p: '`runtime.exit(code)` ends the program immediately; the host receives the code (the CLI exits with it). `main` itself is Void — completion is exit 0.',
			src: `main {
	'bye' >> out;
	runtime.exit(3);
	'unreachable' >> out;
}`,
			ast: `(root (main (>> 'bye' :out) (call (. :runtime :exit) 3) (>> 'unreachable' :out)))`,
			out: ['bye'],
			exit: 3,
		});
	});

	h('Heap', ({ rule }) => {
		rule({
			p: 'The heap grows on demand — allocation is not bounded by the initial 64KB memory page. Freed neighbors coalesce and oversized blocks split on reuse, so even a monotonically growing buffer plateaus near its final size instead of retaining every intermediate copy.',
			src: `growString = (n: Int32): own String { n == 0 ? '' : '\${growString(n - 1)}xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx' };
main { length(growString(1200)) >> out }`,
			ast: `(root (def :growString ? (fn (parameter :n typeident ?) typeident (next (? (== :n 0) '' (interp (call :growString (- :n 1))))))) (main (>> (call :length @intrinsic (call :growString 1200)) :out)))`,
			out: ['76800'],
			maxPages: 8,
		});
	});

	h('Heap limit', ({ memoryLimit }) => {
		memoryLimit(
			`growString = (n: Int32): own String { n == 0 ? '' : '\${growString(n - 1)}xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx' };
main { length(growString(1200)) >> out }`,
			2,
		);
	});

	h('Heap — churn shapes', ({ rule }) => {
		rule({
			p: 'Multiple scalar tail-recursive accumulators stay flat while dynamic strings created during iteration are reclaimed.',
			src: `spin = (i: Int32, total: Int32): Int32 { i >= 200000 ? total : spin(i + 1, total + length('v\${i}')) };
main { spin(0, 0) >> out }`,
			ast: `(root (def :spin ? (fn (parameter :i typeident ?) (parameter :total typeident ?) typeident (next (? (>= :i 200000) :total (call :spin (, (+ :i 1) (+ :total (call :length @intrinsic (interp :i))))))))) (main (>> (call :spin (, 0 0)) :out)))`,
			out: ['1288890'],
			maxPages: 3,
		});
		rule({
			p: 'Churn runs flat across allocation shapes: sizes that never repeat still reuse (coalesced neighbors, split blocks, sub-word frees).',
			src: `step = (n: Int32): Int32 { m = 'x\${n}\${n * 7}\${n * 13}'; next length(m) };
spin = (n: Int32, acc: Int32): Int32 { n == 0 ? acc : spin(n - 1, acc + step(n)) };
main { spin(400000, 0) >> out }`,
			ast: `(root (def :step ? (fn (parameter :n typeident ?) typeident (def :m ? (interp :n (* :n 7) (* :n 13))) (next (call :length @intrinsic :m)))) (def :spin ? (fn (parameter :n typeident ?) (parameter :acc typeident ?) typeident (next (? (== :n 0) :acc (call :spin (, (- :n 1) (+ :acc (call :step :n)))))))) (main (>> (call :spin (, 400000 0)) :out)))`,
			out: ['8044701'],
			maxPages: 3,
		});
	});

	h('Heap — churn shapes (tail recursion)', ({ rule }) => {
		rule({
			p: 'A scalar tail-recursive accumulator can mutate an owned Buffer without moving or reallocating it.',
			src: `writeAll = (b: var Buffer<Int32>, i: Int32): Int32 | IndexOutOfBounds | OutOfMemory {
	set(b, i, i) ?? (i == 99 ? 100 : writeAll(b, i + 1))
};
main {
	b = Buffer<Int32>(100);
	writeAll(b, 0) >> Int32 {
		count = $;
		next get(b, 99) >> Int32 { count + $ } | IndexOutOfBounds { 0 - 1 } | OutOfMemory { 0 - 1 }
	} | IndexOutOfBounds { 0 - 1 } | OutOfMemory { 0 - 1 } >> out
}`,
			ast: `(root (def :writeAll ? (fn (parameter :b typeident ?) (parameter :i typeident ?) typeident (next (?? (call :set @intrinsic (, :b :i :i)) (? (== :i 99) 100 (call :writeAll (, :b (+ :i 1)))))))) (main (def :b ? (call typeident 100)) (>> (call :writeAll (, :b 0)) (| (| (fn (parameter ? typeident ?) (def :count ? $) (next (>> (call :get (, :b 99)) (| (| (fn (parameter ? typeident ?) (next (+ :count $))) (fn (parameter ? typeident ?) (next (- 0 1)))) (fn (parameter ? typeident ?) (next (- 0 1))))))) (fn (parameter ? typeident ?) (next (- 0 1)))) (fn (parameter ? typeident ?) (next (- 0 1)))) :out)))`,
			out: ['199'],
			maxPages: 2,
		});
		rule({
			p: 'Scalar tail recursion runs flat without allocating aggregate state.',
			src: `spin = (i: Int32, total: Int32): Int32 { i >= 100000 ? total : spin(i + 1, total + 6) };
main { spin(0, 0) >> out }`,
			ast: `(root (def :spin ? (fn (parameter :i typeident ?) (parameter :total typeident ?) typeident (next (? (>= :i 100000) :total (call :spin (, (+ :i 1) (+ :total 6))))))) (main (>> (call :spin (, 0 0)) :out)))`,
			out: ['600000'],
			maxPages: 3,
			wasm: {
				fn: 'spin',
				loop: true,
				tailCalls: 0,
				selfTailCalls: 0,
				locals: [0x7f, 0x7f],
			},
		});
		rule({
			p: 'Recursive arguments are evaluated into typed temporaries before parameter locals update, preserving simultaneous swaps.',
			src: `rotate = (n: Int32, a: Int32, b: Int32): Int32 { n == 0 ? a * 100 + b : rotate(n - 1, b, a + b) };
main { rotate(3, 1, 2) >> out }`,
			ast: `(root (def :rotate ? (fn (parameter :n typeident ?) (parameter :a typeident ?) (parameter :b typeident ?) typeident (next (? (== :n 0) (+ (* :a 100) :b) (call :rotate (, (- :n 1) :b (+ :a :b))))))) (main (>> (call :rotate (, 3 1 2)) :out)))`,
			out: ['508'],
			wasm: {
				fn: 'rotate',
				loop: true,
				tailCalls: 0,
				selfTailCalls: 0,
				locals: [0x7f, 0x7f, 0x7f],
			},
		});
		rule({
			p: 'Loop-carried parameter locals retain their concrete WASM widths.',
			src: `wide = (n: Int32, total: Int64): Int64 { n == 0 ? total : wide(n - 1, total + n) };
main { wide(100000, 0) >> out }`,
			ast: `(root (def :wide ? (fn (parameter :n typeident ?) (parameter :total typeident ?) typeident (next (? (== :n 0) :total (call :wide (, (- :n 1) (+ :total :n))))))) (main (>> (call :wide (, 100000 0)) :out)))`,
			out: ['5000050000'],
			wasm: {
				fn: 'wide',
				loop: true,
				tailCalls: 0,
				selfTailCalls: 0,
				locals: [0x7f, 0x7e],
			},
		});
	});

	s.test('mutable captures in inline pipe calls reject overlapping non-copy arguments', (a: TestApi) => {
		const inspect = "inspect = (b: var Buffer<String>, value: String) { set(b,0,'new'); value >> out };";
		const init = "b = Buffer<String>(1); set(b,0,'old');";
		for (const [setup, value] of [['', 'get(b,$)'], ['alias = get(b,0);', 'alias']] as const) {
			const call = `inspect(b,${value})`;
			for (const body of [call.replace('$', '0'), `0 >> { ${call}; done }`]) {
				const result = Program().compile(`${inspect} main { ${init} ${setup} ${body} }`);
				a.equalValues(result.errors.map(e => e.message), ['mutable borrow of "b" overlaps argument 2']);
				a.equal(result.bytes, undefined);
			}
		}
		for (const source of [
			`${inspect} main { ${init} c = Buffer<String>(1); set(c,0,'other'); 0 >> { inspect(b,get(c,$)); done } }`,
			`inspect = (b: var Buffer<Int32>, value: Int32) { set(b,0,2); value >> out };
main { b = Buffer<Int32>(1); set(b,0,1); 0 >> { inspect(b,get(b,$)); done } }`,
		]) {
			const result = Program().compile(source);
			a.equalValues(result.errors, []);
			a.assert(result.bytes);
		}
	});

	s.test('uninstantiated generic pipe blocks still reject shared captures', a => {
		const result = Program().compile('export wrap = <T>(b: Buffer<T>, x: T) { 0 >> { set(b,0,x); done } }; main { }');
		a.equalValues(result.errors.map(e => e.message), ['cannot mutably borrow shared binding "b"']);
		a.equal(result.bytes, undefined);
	});

	s.test('inline capture overlap uses the specialized element type', a => {
		for (const [type, value] of [['Int32', '1'], ['String', "'old'"]] as const) {
			const result = Program().compile(`inspect = <T>(b: var Buffer<T>, value: T) { set(b,0,value) };
wrap = <T>(b: var Buffer<T>) { 0 >> { inspect(b,get(b,$)); done } };
main { b = Buffer<${type}>(1); set(b,0,${value}); wrap(b) }`);
			a.equalValues(result.errors.map(e => e.message), type === 'Int32' ? [] : ['mutable borrow of "b" overlaps argument 2']);
			a.equal(!!result.bytes, type === 'Int32');
		}
	});

	s.test('inline input borrows overlap later mutations of the same stage input', (a: TestApi) => {
		const prefix = `replace = (b: var Buffer<String>): Int32 { set(b,0,'new'); next 1 };
export show = (s: String, n: Int32) { s >> out; n >> out };`;
		for (const [type, input] of [['Buffer<String>', '$'], ['[buf: Buffer<String>]', '$.buf']] as const) {
			for (const [body, earlier] of [
				[`show(get(${input},0),replace(${input}))`, 'argument 1 of the outer call'],
				[`show([s = get(${input},0), n = replace(${input})])`, 'argument 1 of the outer call'],
				[`([s = get(${input},0), n = replace(${input})].s == 'old') >> out`, 'record field 1'],
			] as const) {
				const result = Program().compile(`${prefix}
export f = (b: var ${type}) { b >> { ${body}; done } }; main { }`);
				a.equalValues(result.errors.map(e => e.message), [`mutable borrow of "$" overlaps ${earlier}`]);
				a.equal(result.bytes, undefined);
			}
		}
		const independent = Program().compile(`${prefix}
export f = (b: var Buffer<String>, other: var Buffer<String>) {
	b >> { show(get($,0),replace(other)); done };
	other >> { replace($) >> out; done }
}; main { }`);
		a.equalValues(independent.errors, []);
		a.assert(independent.bytes);
		const shared = Program().compile('export f = (b: Buffer<Int32>) { b >> { set($,0,1); done } }; main { }');
		a.equalValues(shared.errors.map(e => e.message), ['a `var` parameter requires a mutable binding']);
	});

	s.test('inline input and captured source share a borrow root', a => {
		const source = (read: string, write: string, record: boolean, copy = false) => {
			const type = copy ? 'Int32' : 'String';
			const value = `get(${read},0)`;
			const mutation = `replace(${write})`;
			const body = record ? `pair([s = ${value}, n = ${mutation}])` : `show(${value},${mutation})`;
			return `replace = (b: var Buffer<${type}>): Int32 { set(b,0,${copy ? '9' : "'new'"}); next 1 };
show = (s: ${type}, n: Int32) { t = 'changed!\${n}'; s >> out; t >> out };
export pair = (r: [s: ${type}, n: Int32]) { show(r.s,r.n) };
f = (b: var Buffer<${type}>, c: var Buffer<${type}>) { b >> { ${body}; done } };
main {
	b = Buffer<${type}>(1); set(b,0,${copy ? '7' : "'original${1}'"});
	c = Buffer<${type}>(1); set(c,0,${copy ? '8' : "'other'"});
	f(b,c)
}`;
		};
		for (const record of [false, true]) {
			const earlier = record ? 'record field 1' : 'argument 1 of the outer call';
			for (const [read, write] of [['$', 'b'], ['b', '$']] as const) {
				const result = Program().compile(source(read, write, record));
				a.equal(result.bytes, undefined);
				a.equalValues(result.errors.map(e => e.message), [`mutable borrow of "${write}" overlaps ${earlier}`]);
				checkBorrowedCall(a, source(read, write, record, true), ['7', 'changed!1']);
			}
			checkBorrowedCall(a, source('$', 'c', record), ['original1', 'changed!1']);
			checkBorrowedCall(a, source('c', '$', record), ['other', 'changed!1']);
		}
	});

	s.test('generic inline input overlap depends on the concrete element type', a => {
		const source = (type: string, old: string, value: string) => `replace = <T>(b: var Buffer<T>, v: T): Int32 { set(b,0,v); next 1 };
show = <T>(s: T, n: Int32) { n >> out; next s };
f = <T>(b: var Buffer<T>, v: T) { b >> { show(get($,0),replace($,v)) >> out; done } };
main { b = Buffer<${type}>(1); set(b,0,${old}); f(b,${value}) }`;
		const result = Program().compile(source('String', "'old'", "'new'"));
		a.equalValues(result.errors.map(e => e.message), ['mutable borrow of "$" overlaps argument 1 of the outer call']);
		a.equal(result.bytes, undefined);
		checkBorrowedCall(a, source('Int32', '7', '9'), ['1', '7']);
	});

	s.test('Copy arguments and fields snapshot mutable inline inputs before mutation', a => {
		for (const mode of ['var', 'own'])
			checkBorrowedCall(a, `replace = (b: var Buffer<Int32>): Int32 { set(b,0,9); next 1 };
show = (s: Int32, n: Int32) { s >> out; n >> out };
pair = (r: [s: Int32, n: Int32]) { show(r.s,r.n) };
f = (b: ${mode} Buffer<Int32>) {
	b >> {
		show(get($,0),replace($)); get($,0) >> out;
		set($,0,7);
		pair([s = get($,0), n = replace($)]); get($,0) >> out;
		done
	}
};
main { b = Buffer<Int32>(1); set(b,0,7); f(b) }`, ['7', '1', '9', '7', '1', '9']);
	});

	s.test('inline pipe calls check captured buffers independently of the input', (a: TestApi) => {
		const read = Program().compile('export f = (b: Buffer<Int32>) { 0 >> { length(b) >> out; done } }; main { }');
		a.equalValues(read.errors, []);
		a.assert(read.bytes);
		for (const mode of ['var', 'own']) {
			const input = Program().compile(`export f = (b: ${mode} Buffer<Int32>) { b >> { set($,0,1); done } }; main { }`);
			a.equalValues(input.errors, []);
			a.assert(input.bytes);
			const projected = Program().compile(`replace = (b: var Buffer<Int32>): Int32 { set(b, 0, 9); next 1 };
export f = (b: ${mode} Buffer<Int32>) { b >> { [s = 7, n = replace($)].n >> out; done } };
main { }`);
			a.equalValues(projected.errors, []);
			a.assert(projected.bytes);
		}
		for (const [element, call, prefix] of [
			['Int32', 'set(b,$,1)', ''],
			['PollEntry', 'poll(b,$) >> out', ''],
			['Int32', 'write(b,$)', 'write = (x: var Buffer<Int32>, i: Int32) { set(x,i,1) };'],
		] as const) {
			const block = `0 >> { ${call}; done }`;
			const source = `{ ${call.replace('$', '0')}; next 1 } >> out`;
			for (const [mode, body, valid] of [
				['', call.replace('$', '0'), false],
				['', source, false],
				['var ', source, true],
				['own ', source, true],
				['', block, false],
				['var ', block, true],
				['own ', block, true],
			] as const) {
				const result = Program().compile(`${prefix} export f = (b: ${mode}Buffer<${element}>) { ${body} }; main { }`);
				a.equalValues(result.errors.map(e => e.message), valid ? [] : ['cannot mutably borrow shared binding "b"']);
				a.equal(!!result.bytes, valid);
			}
		}
	});

	s.test('inline capture checks respect specialization and nested thread calls', a => {
		const shared = ['cannot mutably borrow shared binding "b"'];
		for (const value of ['1', 'true']) {
			const result = Program().compile(`use = (n: Int32, b: Buffer<Int32>): Int32 { length(b) + n } | (n, b: var Buffer<Int32>): Int32 { set(b,0,1); next 2 };
probe = <T>(b: Buffer<Int32>, x: T) { 0 >> { use(x,b) >> out; done } };
main { probe(Buffer<Int32>(1),${value}) }`);
			a.equalValues(result.errors.map(e => e.message), value === '1' ? [] : shared);
		}
		for (const body of ['touch(b) -> plus(1)', '1 -> plus(touch(b))']) {
			const result = Program().compile(`touch = (b: var Buffer<Int32>): Int32 { set(b,0,1); next 2 };
plus = (x: Int32, y: Int32): Int32 { x+y };
export f = (b: Buffer<Int32>) { 0 >> { ${body} >> out; done } }; main { }`);
			a.equalValues(result.errors.map(e => e.message), shared);
		}
	});

	s.test('direct var arguments use the local initializer overload selected per specialization', a => {
		const borrowed = '(x: Buffer<Int32>): Buffer<Int32> { x } | (x): own Buffer<Int32> { Buffer<Int32>(1) }';
		const owned = '(x: Buffer<Int32>): own Buffer<Int32> { Buffer<Int32>(1) } | (x): Buffer<Int32> { x }';
		const shared = ['cannot mutably borrow shared binding "alias"'];
		const buffer = 'clear(Buffer<Int32>(1))';
		for (const [use, writer] of [
			['set(alias,0,1)', ''],
			['write(alias)', 'write = (target: var Buffer<Int32>) { set(target,0,1) };'],
			['0 -> write(alias) >> out', 'write = (n: Int32, target: var Buffer<Int32>) { set(target,0,n) };'],
		] as const) {
			function check(pick: string, calls: string, expected: string[], signature = '<T>(b:T)') {
				const source = `pick = ${pick}; ${writer}
clear = ${signature} { alias = pick(b); ${use} };
main { ${calls} }`;
				for (const target of ['wasm', 'llvm'] as const) {
					const result = Program().compile(source, { target });
					a.equalValues(result.errors.map(e => e.message), expected);
				}
			}
			check(borrowed, buffer, shared);
			check(owned, buffer, []);
			check(borrowed, 'clear(1)', []);
			check(borrowed, `clear(1); ${buffer}`, shared);
			check(borrowed, `${buffer}; clear(1)`, shared);
			check(borrowed, buffer, shared, '(b: Buffer<Int32>)');
			check(owned, buffer, [], '(b: Buffer<Int32>)');
			check(borrowed, buffer, shared, '<T>(b: Buffer<T>)');
			check(owned, buffer, [], '<T>(b: Buffer<T>)');
			for (const pick of [borrowed, owned]) {
				const lib = `pick = ${pick}; ${writer}
export clear = <T>(b:T) { alias = pick(b); ${use} };`;
				const main = `#importmap { @fixture = './lib.gb'; } main { @fixture.${buffer} }`;
				const sys = {
					readFile: (path: string) => path === '/lib.gb' ? lib : main,
					readBytes: () => new Uint8Array(),
				};
				for (const target of ['wasm', 'llvm'] as const) {
					const result = Program({ sys }).compileFile('/main.gb', { target });
					a.equalValues(result.errors.map(e => e.message), pick === borrowed ? shared : []);
				}
			}
		}
	});

	s.test('var field arguments use the record initializer overload selected per specialization', a => {
		const borrowed = '(x: State): State { x } | (x): own State { [buffer = Buffer<Int32>(1)] }';
		const owned = '(x: State): own State { [buffer = Buffer<Int32>(1)] } | (x): State { x }';
		const shared = ['cannot mutably borrow shared binding "alias"'];
		for (const [use, writer] of [
			['set(alias.buffer,0,7)', ''],
			['write(alias.buffer)', 'write = (target: var Buffer<Int32>) { set(target,0,7) };'],
		] as const) {
			function check(pick: string, calls: string, expected: string[], signature = '<T>(b:T)') {
				const source = `type State = [buffer: Buffer<Int32>];
pick = ${pick}; ${writer}
clear = ${signature} { alias = pick(b); ${use} };
main { state: State = [buffer = Buffer<Int32>(1)]; ${calls}; get(state.buffer,0) >> out }`;
				for (const target of ['wasm', 'llvm'] as const) {
					const result = Program().compile(source, { target });
					a.equalValues(result.errors.map(e => e.message), expected);
				}
			}
			check(borrowed, 'clear(state)', shared);
			check(owned, 'clear(state)', []);
			check(borrowed, 'clear(state)', shared, '(b: State)');
			check(owned, 'clear(state)', [], '(b: State)');
			check(borrowed, 'clear(1)', []);
			check(borrowed, 'clear(1); clear(state)', shared);
			check(borrowed, 'clear(state); clear(1)', shared);
		}
	});

	s.test('emits typed WebAssembly SIMD operations', (a: TestApi) => {
	const source = `twice = (value: Vector<Float32>): Vector<Float32> { value + value };
identity = <T>(value: T): T { value };
main {
	buffer = Buffer<Float32>(8);
	set(buffer, 0, Float32(1));
	set(buffer, 1, Float32(2));
	set(buffer, 2, Float32(3));
	set(buffer, 3, Float32(4));
	value = Vector<Float32>(buffer, 0);
	one = Vector<Float32>(Float32(1));
	two = Vector<Float32>(Float32(2));
	simd.sum(value + one) >> out;
	simd.sum(value - one) >> out;
	simd.sum(value * two) >> out;
	simd.sum(value / two) >> out;
	simd.sum(identity(twice(one))) >> out;
	simd.store(buffer, 4, value);
	get(buffer, 7) >> out;
	vectors = Buffer<Vector<Float32> >(1);
	set(vectors, 0, Vector<Float32>(Float32(3)));
	simd.sum(get(vectors, 0)) >> out
}`;
		const compiled = Program().compile(source);
		a.equal(compiled.errors.length, 0);
		a.assert(compiled.bytes);
		const output: string[] = [];
		const instance = instantiateWasm(compiled.bytes, value => output.push(value));
		instance.exports.main?.();
		a.equalValues(output, ['14', '6', '20', '5', '8', '4', '12']);
		const native = Program().compile(source, { target: 'llvm' });
		a.equalValues(native.errors, []);
		a.assert(native.ir);
		a.equal(compileLlvm(native.ast), native.ir);
		a.equal(native.bytes, undefined);
		const includes = (...sequence: number[]) =>
			compiled.bytes?.some((_, index) =>
				sequence.every((byte, offset) => compiled.bytes?.[index + offset] === byte),
			) ?? false;
		a.assert(includes(0xfd, 0x13));
		a.assert(includes(0xfd, 0x00, 0x02, 0x00));
		a.assert(includes(0xfd, 0x0b, 0x02, 0x00));
		a.assert(includes(0xfd, 0xe4, 0x01));
		a.assert(includes(0xfd, 0xe5, 0x01));
		a.assert(includes(0xfd, 0xe6, 0x01));
		a.assert(includes(0xfd, 0xe7, 0x01));
	});

	s.test('rejects Vector values at the host ABI boundary', (a: TestApi) => {
		const entry = '/vector-export.gb';
		let source = `export vector = (): Vector<Float32> { Vector<Float32>(Float32(1)) }`;
		const program = Program({
			sys: {
				readFile: path => {
					if (path === entry) return source;
					throw new Error(`ENOENT: ${path}`);
				},
				readBytes: path => {
					throw new Error(`ENOENT: ${path}`);
				},
			},
		});
		for (const signature of [
			source,
			`export vector = (value: Vector<Float32>): Float32 { simd.sum(value) }`,
		]) {
			source = signature;
			const { errors } = program.compileFile(entry, { requireMain: false });
			const { errors: native, ir } = program.compileFile(entry, { requireMain: false, target: 'llvm' });
			a.equal(errors.length, 1);
			a.equal(errors[0]?.message, '"vector" cannot expose Vector values through the host ABI');
			const diagnostic = ({ message, position: { start, end } }: CompilerError) => [message, start, end];
			a.equalValues(native.map(diagnostic), errors.map(diagnostic));
			a.equal(errors[0]?.position.start, source.indexOf("vector"));
			a.equal(errors[0]?.position.end, source.length);
			a.equal(ir, undefined);
		}
		source += `; main { Vector<Float32>(2) >> vector >> out }`;
		const { errors, ir } = program.compileFile(entry, { target: 'llvm' });
		a.equalValues(errors, []);
		a.assert(ir);
	});

	s.test('LLVM and Wasm share vector checker diagnostics', a => {
		const program = Program();
		for (const source of [
			'main { Vector<Int32>(1) }',
			'main { Vector<Float32>(true) }',
			'main { Vector<Float32>(1) + Float32(2) }',
			'main { b = Buffer<Int32>(4); Vector<Float32>(b, 0) }',
			'main { b = Buffer<Int32>(4); simd.store(b, 0, Vector<Float32>(1)) }',
		]) {
			const wasm = program.compile(source);
			const native = program.compile(source, { target: 'llvm' });
			a.ok(wasm.errors.length);
			const diagnostic = ({ message, position: { start, end } }: CompilerError) => [message, start, end];
			a.equalValues(native.errors.map(diagnostic), wasm.errors.map(diagnostic));
			a.equal(native.ir, undefined);
		}
	});

	s.test('defines pairwise Float32 vector reduction order', (a: TestApi) => {
		const source = `main {
	buffer = Buffer<Float32>(4);
	set(buffer, 0, Float32(100000000000000000000.0));
	set(buffer, 1, Float32(1));
	set(buffer, 2, Float32(0.0 - 100000000000000000000.0));
	set(buffer, 3, Float32(1));
	simd.sum(Vector<Float32>(buffer, 0)) >> out
}`;
		const compiled = Program().compile(source);
		a.equal(compiled.errors.length, 0);
		a.assert(compiled.bytes);
		const output: string[] = [];
		const instance = instantiateWasm(compiled.bytes, value => output.push(value));
		instance.exports.main?.();
		a.equalValues(output, ['0']);
	});

	s.test('lowers byte equality masks to SIMD', (a: TestApi) => {
		const source = `match = (b: Buffer<Uint8>, i: Int32, byte: Uint8): Uint32 {
	equalMask(Vector<Uint8>(b, i), Vector<Uint8>(byte))
};
main { b = Buffer<Uint8>(17); match(b, 1, 255) >> out }`;
		const { bytes } = Program().compile(source);
		a.assert(bytes);
		for (const opcode of [0x0f, 0x23, 0x64])
			a.ok(bytes.some((byte, i) => byte === 0xfd && bytes[i + 1] === opcode));
		for (const target of ['llvm', 'llvm-wasm'] as const) {
			const { ir } = Program().compile(source, { target });
			a.assert(ir);
			a.ok(ir.includes('icmp eq <16 x i8>'));
			a.ok(ir.includes('bitcast <16 x i1>'));
		}
	});

	h('SIMD vectors', ({ compileError, runtimeTrap, testBlock }) => {
		testBlock({
			p: 'equalMask sets bit i for equal Uint8 lanes starting at byte offset zero.',
			src: `#test {
	b = Buffer<Uint8>(16);
	set(b, 0, Uint8(255)); set(b, 15, Uint8(255));
	v = Vector<Uint8>(b, 0);
	equal(mask(b, 255), Uint32(32769));
	equal(equalMask(v, v), Uint32(65535));
	equal(mask(b, 1), Uint32(0))
}
export mask = (b: Buffer<Uint8>, byte: Uint8): Uint32 { equalMask(Vector<Uint8>(b, 0), Vector<Uint8>(byte)) }`,
			out: [],
		});
		for (const [expr, expected] of [
			['Vector<Uint8>(true ? Uint8(1) : Float32(1))', 'splat requires a Uint8 scalar'],
			['Vector<Uint8>(b, true ? 0 : Int64(1))', 'index must be an Int32'],
			['Vector<Uint8>(256)', 'splat requires a Uint8 scalar'],
			['Vector<Uint8>(Float32(1))', 'splat requires a Uint8 scalar'],
			['Vector<Uint8>(Buffer<Int32>(16), 0)', 'load requires Buffer<Uint8>'],
			['Vector<Uint8>(b, Int64(0))', 'Vector load index must be an Int32'],
			['Vector<Uint8>(b, -1)', 'index must be non-negative'],
			['Vector<Uint8>(b, length(b) - 15)', 'requires 16 bytes'],
			['Vector<Uint8>(Buffer<Uint8>(15), 0)', 'requires 16 bytes'],
			['Vector<Float32>(1)', 'not assignable'],
			['v + v', 'cannot be applied'],
		] as const) compileError({
			src: `main { b = Buffer<Uint8>(16); v = Vector<Uint8>(b, 0); equalMask(${expr}, v) >> out }`,
			expected,
		});
		compileError({
			src: `f = (flag: Bool): Uint32 {
	a = [v = Vector<Uint8>(1), n = 0];
	b = [x = Float32(1), n = 0];
	r = flag ? a : b;
	next equalMask(r.v, Vector<Uint8>(1))
};
main { f(false) >> out }`,
			expected: 'not assignable',
		});
		compileError({
			src: `f = (flag: Bool, other: Bool): Uint32 {
	r = flag ? [x = Uint8(1), y = Uint8(1)] : [x = Uint8(1), y = Float32(1)];
	next equalMask(Vector<Uint8>(other ? r.x : r.y), Vector<Uint8>(1))
};
main { f(false, false) >> out }`,
			expected: 'splat requires a Uint8 scalar',
		});
		compileError({
			src: `f = (flag: Bool): Uint32 {
 r = flag ? [x = Uint8(1), n = 0] : [x = (flag ? Uint8(1) : Float32(1)), n = 0];
 next equalMask(Vector<Uint8>(r.x), Vector<Uint8>(1))
};
main { f(false) >> out }`,
			expected: 'splat requires a Uint8 scalar',
		});
		compileError({
			src: `f = (flag: Bool): Uint32 {
 r = flag ? [x = Uint8(1), n = 0] : [x = Float32(1), n = 0];
 next equalMask(Vector<Uint8>(r.x), Vector<Uint8>(1))
};
main { f(false) >> out }`,
			expected: 'splat requires a Uint8 scalar',
		});
		compileError({
			src: `type Box<T> = [v:T,n:Int32];
f = (flag: Bool): Uint32 {
 a: Box<Vector<Uint8> > = [v = Vector<Uint8>(1), n = 0];
 b: Box<Vector<Float32> > = [v = Vector<Float32>(1), n = 0];
 r = flag ? a : b;
 next equalMask(r.v, Vector<Uint8>(1))
};
main { f(false) >> out }`,
			expected: 'not assignable',
		});
		compileError({
			src: `f = (flag: Bool): Uint32 {
	r = flag ? [v = Vector<Uint8>(1), n = 0] : [v = Vector<Float32>(1), n = 0];
	next equalMask(r.v, Vector<Uint8>(1))
};
main { f(false) >> out }`,
			expected: 'not assignable',
		});
		compileError({
			src: 'f = (flag: Bool): Uint32 { equalMask(flag ? Vector<Uint8>(1) : Vector<Float32>(1), Vector<Uint8>(1)) }; main { f(false) >> out }',
			expected: 'not assignable',
		});
		compileError({
			src: 'f = (b: Buffer<Uint8>): Vector<Uint8> { Vector<Uint8>(b, length(b) + 1) }; main { b = Buffer<Uint8>(16); equalMask(f(b), f(b)) >> out }',
			expected: 'requires 16 bytes',
		});
		compileError({
			src: 'f = (b: Buffer<Uint8>): Void { simd.store(b, 1 + length(b), Vector<Uint8>(1)) }; main { b = Buffer<Uint8>(16); f(b) }',
			expected: 'requires 16 bytes',
		});
		compileError({
			src: 'f = (b: Buffer<Uint8>): Vector<Uint8> { Vector<Uint8>(b, length(b) - 15) }; main { b = Buffer<Uint8>(16); equalMask(f(b), f(b)) >> out }',
			expected: 'requires 16 bytes',
		});
		compileError({
			src: 'main { b = Buffer<Uint8>(16); simd.store(b, 1, Vector<Uint8>(1)) }',
			expected: 'requires 16 bytes',
		});
		compileError({
			src: 'main { simd.sum(Vector<Uint8>(1)) >> out }',
			expected: 'not assignable',
		});
		compileError({
			src: 'f = <T>(x: T): Uint32 { equalMask(x, x) }; main { f(1) >> out }',
			expected: 'not assignable',
		});
		compileError({
			src: `main { Vector<Int32>(1) }`,
			expected: 'does not satisfy Vector element constraint',
		});
		compileError({
			src: `main { Vector<Float32>(true) }`,
			expected: 'splat requires a numeric scalar',
		});
		compileError({
			src: `main { Vector<Float32>(Float32(1)) + Float32(2) }`,
			expected: 'cannot be applied',
		});
		compileError({
			src: `main { buffer = Buffer<Int32>(4); Vector<Float32>(buffer, 0) }`,
			expected: 'load requires Buffer<Float32>',
		});
		compileError({
			src: `main { buffer = Buffer<Int32>(4); simd.store(buffer, 0, Vector<Float32>(Float32(1))) }`,
			expected: 'Vector<Int32>',
		});
		runtimeTrap({
			src: `main { buffer = Buffer<Float32>(4); simd.sum(Vector<Float32>(buffer, 1)) >> out }`,
		});
		runtimeTrap({
			src: `main { buffer = Buffer<Float32>(4); simd.store(buffer, 1, Vector<Float32>(Float32(1))) }`,
		});
		runtimeTrap({
			src: `main { buffer = Buffer<Float32>(4); simd.sum(Vector<Float32>(buffer, 0 - 1)) >> out }`,
		});
	});

	h('Matrix', ({ compileError, rule, runtimeTrap, testBlock }) => {
		rule({
			p: '`@matrix.Matrix` `get` and `set` use column-major Float32 storage while the existing Buffer arms remain available.',
			src: `main {
	cells = Buffer<Float32>(6);
	set(cells, 2, Float32(9));
	matrix: @matrix.Matrix = [ rows = 2, columns = 3, values = cells ];
	@matrix.get(matrix, 0, 1) >> out;
	@matrix.set(matrix, 1, 2, Float32(4));
	@matrix.get(matrix, 1, 2) >> out;
	buffer = Buffer<Int32>(1);
	set(buffer, 0, 7);
	get(buffer, 0) >> out
}`,
			ast: `(root (main (def :cells ? (call typeident 6)) (call :set @intrinsic (, :cells 2 (call typeident 9))) (def :matrix typeident @export (data (, (propdef :rows ? 2) (propdef :columns ? 3) (propdef :values ? :cells)))) (>> (call (. :@matrix @module :get) (, :matrix 0 1)) :out) (call (. :@matrix @module :set) (, :matrix 1 2 (call typeident 4))) (>> (call (. :@matrix @module :get) (, :matrix 1 2)) :out) (def :buffer ? (call typeident 1)) (call :set @intrinsic (, :buffer 0 7)) (>> (call :get (, :buffer 0)) :out)))`,
			out: ['9', '4', '7'],
		});
		testBlock({
			src: `#test {
	matrix = @matrix.identity(3);
	equal(matrix.rows, 3);
	equal(matrix.columns, 3);
	equal(length(matrix.values), 9);
	get(matrix.values, 0) >> out;
	get(matrix.values, 1) >> out;
	get(matrix.values, 4) >> out;
	get(matrix.values, 8) >> out;
	empty = @matrix.identity(0);
	equal(empty.rows, 0);
	equal(length(empty.values), 0)
}
export target = (): Int32 { 0 }`,
			out: ['1', '0', '1', '1'],
		});
		testBlock({
			p: '`compose2d` lowers Float32 arithmetic without widening its Matrix storage.',
			src: `#test {
	parent = @matrix.identity(4);
	outputMatrix = @matrix.identity(4);
	@matrix.compose2d(
		outputMatrix,
		parent,
		Float32(10),
		Float32(20),
		Float32(2),
		Float32(3),
		Float32(1),
		Float32(0),
		Float32(0),
		Float32(0)
	);
	@matrix.get(outputMatrix, 0, 0) >> out;
	@matrix.get(outputMatrix, 1, 1) >> out;
	@matrix.get(outputMatrix, 0, 3) >> out;
	@matrix.get(outputMatrix, 1, 3) >> out
}
export target = (): Int32 { 0 }`,
			out: ['2', '3', '10', '20'],
		});
		runtimeTrap({
			p: 'Matrix coordinates are checked independently before column-major indexing.',
			src: `main {
	cells = Buffer<Float32>(4);
	matrix: @matrix.Matrix = [ rows = 2, columns = 2, values = cells ];
	@matrix.get(matrix, 0, 2) >> out
}`,
		});
		runtimeTrap({
			src: `main {
	cells = Buffer<Float32>(4);
	matrix: @matrix.Matrix = [ rows = 2, columns = 2, values = cells ];
	@matrix.get(matrix, 0 - 1, 2) >> out
}`,
		});
		runtimeTrap({
			src: `main {
	cells = Buffer<Float32>(4);
	matrix: @matrix.Matrix = [ rows = 2, columns = 2, values = cells ];
	@matrix.set(matrix, 0, 2, Float32(1))
}`,
		});
		runtimeTrap({
			p: 'Matrix identity rejects negative dimensions.',
			src: `main { matrix = @matrix.identity(0 - 1); matrix.rows >> out }`,
		});
		runtimeTrap({
			p: 'Matrix identity rejects dimensions whose cell count overflows Int32.',
			src: `main { matrix = @matrix.identity(46341); matrix.rows >> out }`,
		});
		compileError({
			p: 'Matrix types remain namespaced.',
			src: `main { cells = Buffer<Float32>(1); matrix: Matrix = [ rows = 1, columns = 1, values = cells ] }`,
			expected: 'Type not defined',
		});
	});

	s.test('clock errors do not prevent retry or output', (a: TestApi) => {
		const result = Program().compile(`main {
			@time.monotonicMilliseconds() >> Float64 { 'M' >> out } | Unsupported { 'U' >> out } | IoError { 'E' >> out };
			@time.unixMilliseconds() >> Float64 { 'W' >> out } | Unsupported { 'U' >> out } | IoError { 'E' >> out };
			'!' >> out
		}`);
		a.assert(result.bytes, result.errors.map(e => e.message).join('; '));
		const output: string[] = [];
		const { main } = instantiateWasm(result.bytes, chunk => output.push(chunk)).exports;
		a.assert(main);
		const original = Date.now;
		const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'performance');
		try {
			for (const now of [undefined, () => { throw Error(); }, () => NaN, () => Infinity, () => -1]) {
				Object.defineProperty(globalThis, 'performance', { configurable: true, value: { now } });
				Reflect.set(Date, 'now', now);
				main();
			}
		} finally {
			Date.now = original;
			if (descriptor) Object.defineProperty(globalThis, 'performance', descriptor);
			else Reflect.deleteProperty(globalThis, 'performance');
		}
		main();
		a.equal(output.join(''), 'UU!EE!EE!EE!EE!MW!');
	});

	s.test('clock imports stay lazy and native clock IDs follow the target', (a: TestApi) => {
		const source = `main { @time.monotonicMilliseconds() >> Float64 { 'ok' >> out } | Error { 'err' >> out } }`;
		const direct = Program().compile(source);
		a.assert(direct.bytes, direct.errors.map(e => e.message).join('; '));
		const module = new WebAssembly.Module(direct.bytes);
		a.equalValues(WebAssembly.Module.imports(module).map(i => i.name).sort(), ['monotonicMilliseconds', 'out_buffer']);
		let reads = 0;
		new WebAssembly.Instance(module, { env: { monotonicMilliseconds: () => ++reads, out_buffer() {} } }).exports.main();
		a.equal(reads, 1);
		const custom = `external monotonicHost: (): Float64; main { monotonicHost() >> out }`;
		const user = Program().compile(custom);
		a.assert(user.bytes);
		a.ok(WebAssembly.Module.imports(new WebAssembly.Module(user.bytes)).some(i => i.name === 'monotonicHost'));
		a.ok(Program().compile(custom, { target: 'llvm', nativeOS: 'linux' }).errors.length > 0);
		for (const nativeOS of ['linux', 'darwin', undefined] as const) {
			const result = Program().compile(source, { target: 'llvm', nativeOS });
			a.assert(result.ir, result.errors.map(e => e.message).join('; '));
			if (nativeOS) a.ok(result.ir.includes(`call double @gb.clock(i32 ${nativeOS === 'linux' ? 1 : 6})`));
			else a.ok(!result.ir.includes('@clock_gettime'));
		}
	});

	h('Time', ({ testBlock, compileError }) => {
		testBlock({
			p: '`monotonicMilliseconds` reads a clock that does not move backward.',
			src: `#test {
	@time.monotonicMilliseconds() >> Float64 {
		start = $;
		@time.monotonicMilliseconds() >> Float64 { ok($ >= start) } | Error { ok(false) }
	} | Error { ok(false) }
}
export target = (): Int32 { 0 }`,
			out: [],
		});
		compileError({
			p: 'Standard modules expose names through their top-level namespace only.',
			src: `main { time.monotonicMilliseconds() }`,
			expected: 'not defined',
		});
	});

	s.test('implements accurate trigonometry in GB source', (a: TestApi) => {
			const source = `
export sine = (x: Float64): Float64 { @math.sin(x) };
export cosine = (x: Float64): Float64 { @math.cos(x) };
export tangent = (x: Float64): Float64 { @math.tan(x) };
export arctangent = (x: Float64): Float64 { @math.atan(x) };
export arctangent2 = (y: Float64, x: Float64): Float64 { @math.atan2(y, x) };
export arcsine = (x: Float64): Float64 { @math.asin(x) };
export arccosine = (x: Float64): Float64 { @math.acos(x) };
export sine32 = (x: Float32): Float32 { @math.sin(x) };
export cosine32 = (x: Float32): Float32 { @math.cos(x) };
export tangent32 = (x: Float32): Float32 { @math.tan(x) };
export arctangent32 = (x: Float32): Float32 { @math.atan(x) };
export arctangent232 = (y: Float32, x: Float32): Float32 { @math.atan2(y, x) };
export arcsine32 = (x: Float32): Float32 { @math.asin(x) };
export arccosine32 = (x: Float32): Float32 { @math.acos(x) };
`;
			const compiled = Program({
				sys: {
					readFile: () => source,
					readBytes: () => new Uint8Array(),
				},
			}).compileFile('trig.gb');
			a.equal(compiled.errors.length, 0);
			a.assert(compiled.bytes);
			const exports = instantiateWasm(compiled.bytes).exports;
			const sine = exports.sine;
			const cosine = exports.cosine;
			const tangent = exports.tangent;
			const arctangent = exports.arctangent;
			const arctangent2 = exports.arctangent2;
			const arcsine = exports.arcsine;
			const arccosine = exports.arccosine;
			const sine32 = exports.sine32;
			const cosine32 = exports.cosine32;
			const tangent32 = exports.tangent32;
			const arctangent32 = exports.arctangent32;
			const arctangent232 = exports.arctangent232;
			const arcsine32 = exports.arcsine32;
			const arccosine32 = exports.arccosine32;
			a.assert(typeof sine === 'function');
			a.assert(typeof cosine === 'function');
			a.assert(typeof tangent === 'function');
			a.assert(typeof arctangent === 'function');
			a.assert(typeof arctangent2 === 'function');
			a.assert(typeof arcsine === 'function');
			a.assert(typeof arccosine === 'function');
			a.assert(typeof sine32 === 'function');
			a.assert(typeof cosine32 === 'function');
			a.assert(typeof tangent32 === 'function');
			a.assert(typeof arctangent32 === 'function');
			a.assert(typeof arctangent232 === 'function');
			a.assert(typeof arcsine32 === 'function');
			a.assert(typeof arccosine32 === 'function');
			const close = (actual: number, expected: number, tolerance: number) =>
				a.assert(Math.abs(actual - expected) <= tolerance);
			for (const value of [
				0,
				-0,
				Math.PI / 6,
				-Math.PI / 4,
				1000000,
				1e20,
				-1e100,
				Number.MAX_VALUE,
			]) {
				close(Number(sine(value)), Math.sin(value), 2e-15);
				close(Number(cosine(value)), Math.cos(value), 2e-15);
				close(Number(tangent(value)), Math.tan(value), 1e-13);
			}
			a.equal(Object.is(Number(sine(-0)), -0), true);
			for (const value of [
				-Infinity,
				-10,
				-1,
				-0.25,
				0,
				0.25,
				1,
				10,
				Infinity,
			])
				close(Number(arctangent(value)), Math.atan(value), 2e-15);
			const quadrants: [number, number][] = [
				[1, 1],
				[1, -1],
				[-1, -1],
				[-1, 1],
				[Infinity, Infinity],
				[-Infinity, Infinity],
				[Infinity, -Infinity],
				[-Infinity, -Infinity],
			];
			for (const [y, x] of quadrants)
				close(Number(arctangent2(y, x)), Math.atan2(y, x), 3e-15);
			for (const value of [-1, -0.9, -0.25, 0, 0.25, 0.9, 1]) {
				close(Number(arcsine(value)), Math.asin(value), 3e-15);
				close(Number(arccosine(value)), Math.acos(value), 3e-15);
			}
			a.equal(Object.is(Number(arctangent(-0)), -0), true);
			a.equal(Object.is(Number(arctangent2(-0, 1)), -0), true);
			a.equal(Number(arctangent2(0, -0)), Math.PI);
			a.equal(Number(arctangent2(-0, -0)), -Math.PI);
			a.equal(Number.isNaN(Number(arcsine(1.01))), true);
			a.equal(Number.isNaN(Number(arccosine(-1.01))), true);
			for (const value of [0.25, -3.5, 100000]) {
				const x = Math.fround(value);
				a.equal(Number(sine32(x)), Math.fround(Math.sin(x)));
				a.equal(Number(cosine32(x)), Math.fround(Math.cos(x)));
				a.equal(Number(tangent32(x)), Math.fround(Math.tan(x)));
				a.equal(Number(arctangent32(x)), Math.fround(Math.atan(x)));
			}
			for (const value of [-0.9, -0.25, 0, 0.25, 0.9]) {
				const x = Math.fround(value);
				a.equal(Number(arcsine32(x)), Math.fround(Math.asin(x)));
				a.equal(Number(arccosine32(x)), Math.fround(Math.acos(x)));
			}
			a.equal(
				Number(arctangent232(Math.fround(-1), Math.fround(-1))),
				Math.fround(Math.atan2(-1, -1)),
			);
		});

	s.test('provides stable hypot and namespaced math constants', (a: TestApi) => {
		const source = `
export distance = (x: Float64, y: Float64): Float64 { @math.hypot(x, y) };
export distance32 = (x: Float32, y: Float32): Float32 { @math.hypot(x, y) };
export pi = (): Float64 { @math.pi };
export tau = (): Float64 { @math.tau };
`;
		const compiled = Program({
			sys: {
				readFile: () => source,
				readBytes: () => new Uint8Array(),
			},
		}).compileFile('math.gb');
		a.equal(compiled.errors.length, 0);
		a.assert(compiled.bytes);
		const exports = instantiateWasm(compiled.bytes).exports;
		const distance = exports.distance;
		const distance32 = exports.distance32;
		const pi = exports.pi;
		const tau = exports.tau;
		a.assert(typeof distance === 'function');
		a.assert(typeof distance32 === 'function');
		a.assert(typeof pi === 'function');
		a.assert(typeof tau === 'function');
		a.equal(Number(distance(3, 4)), 5);
		a.equal(Number(distance32(Math.fround(3), Math.fround(4))), 5);
		a.equal(Number.isFinite(Number(distance(1e308, 1e308))), true);
		a.equal(Number(distance(1e-308, 1e-308)) > 0, true);
		a.equal(Number(distance(Infinity, 1)), Infinity);
		a.equal(Number(distance(Infinity, NaN)), Infinity);
		a.equal(Number(distance(NaN, Infinity)), Infinity);
		a.equal(Number.isNaN(Number(distance(NaN, 1))), true);
		a.equal(Number(pi()), Math.PI);
		a.equal(Number(tau()), Math.PI * 2);
		const bare = Program().compile('main { math.pi >> out }');
		a.equal(
			bare.errors.some(error => error.message.includes('not defined')),
			true,
		);
	});

	s.test('provides width-preserving fast trigonometry under math', (a: TestApi) => {
		const source = `
export sine = (x: Float64): Float64 { @math.fastSin(x) };
export cosine = (x: Float64): Float64 { @math.fastCos(x) };
export tangent = (x: Float64): Float64 { @math.fastTan(x) };
export sine32 = (x: Float32): Float32 { @math.fastSin(x) };
`;
		const compiled = Program({
			sys: {
				readFile: () => source,
				readBytes: () => new Uint8Array(),
			},
		}).compileFile('fast-math.gb');
		a.equal(compiled.errors.length, 0);
		a.assert(compiled.bytes);
		const exports = instantiateWasm(compiled.bytes).exports;
		const sine = exports.sine;
		const cosine = exports.cosine;
		const tangent = exports.tangent;
		const sine32 = exports.sine32;
		a.assert(typeof sine === 'function');
		a.assert(typeof cosine === 'function');
		a.assert(typeof tangent === 'function');
		a.assert(typeof sine32 === 'function');
		for (const x of [-1000, -3, -1, -0, 0.25, 1, 3, 1000]) {
			a.assert(Math.abs(Number(sine(x)) - Math.sin(x)) <= 4e-8);
			a.assert(Math.abs(Number(cosine(x)) - Math.cos(x)) <= 4e-8);
			if (Math.abs(Math.cos(x)) > 0.1)
				a.assert(Math.abs(Number(tangent(x)) - Math.tan(x)) <= 5e-7);
		}
		a.equal(Object.is(Number(sine(-0)), -0), true);
		const x32 = Math.fround(0.75);
		a.assert(
			Math.abs(Number(sine32(x32)) - Math.fround(Math.sin(x32))) <= 1e-7,
		);
		const bare = Program().compile('main { math.fastSin(1.0) >> out }');
		a.equal(
			bare.errors.some(error => error.message.includes('not defined')),
			true,
		);
	});

	s.test('removes unreachable functions from emitted Wasm', (a: TestApi) => {
		const plain = Program().compile('main { }');
		const dead = Program().compile(
			'export unused = (x: Float64): Float64 { @math.sin(x) }; main { }',
		);
		const used = Program().compile('main { @math.sin(1.0) >> out }');
		a.equal(plain.errors.length, 0);
		a.equal(dead.errors.length, 0);
		a.equal(used.errors.length, 0);
		a.assert(plain.bytes);
		a.assert(dead.bytes);
		a.assert(used.bytes);
		a.equal(dead.bytes.length, plain.bytes.length);
		a.assert(used.bytes.length > plain.bytes.length);
	});

	h('Direct math', ({ testBlock, compileError }) => {
		testBlock({
			p: 'Direct math operations preserve Float32 and Float64 widths.',
			src: `export accept32 = (value: Float32): Float32 { value };
#test {
	equal(sqrt(9.0), 3.0);
	accept32(sqrt(Float32(16.0))) >> out;
	equal(abs(0.0 - 2.5), 2.5);
	accept32(abs(Float32(0.0 - 2.5))) >> out;
	equal(floor(2.75), 2.0);
	equal(ceil(2.25), 3.0);
	equal(trunc(0.0 - 2.75), 0.0 - 2.0);
	equal(nearest(2.5), 2.0);
	equal(nearest(3.5), 4.0);
	equal(copysign(2.5, 0.0 - 1.0), 0.0 - 2.5);
	equal(min(3.0, 7.0), 3.0);
	accept32(max(Float32(3.0), Float32(7.0))) >> out;
	accept32(nearest(Float32(2.5))) >> out;
	accept32(copysign(Float32(2.5), Float32(0.0 - 1.0))) >> out
}
export target = (): Int32 { 0 }`,
			out: ['4', '2.5', '7', '2', '-2.5'],
		});
		testBlock({
			p: 'Direct min, max, and abs preserve Wasm NaN and signed-zero behavior.',
			src: `#test {
	negativeZero = 0.0 / (0.0 - 1.0);
	ok(min(nan, 1.0) != min(nan, 1.0));
	equal(1.0 / min(0.0, negativeZero), 0.0 - infinity);
	equal(1.0 / max(0.0, negativeZero), infinity);
	equal(1.0 / abs(negativeZero), infinity);
	equal(1.0 / copysign(0.0, negativeZero), 0.0 - infinity)
}
export target = (): Int32 { 0 }`,
			out: [],
		});
		testBlock({
			p: 'Direct integer min and max preserve width and signedness.',
			src: `export i8 = (value: Int8): Int8 { value };
export i16 = (value: Int16): Int16 { value };
export i32 = (value: Int32): Int32 { value };
export i64 = (value: Int64): Int64 { value };
export u8 = (value: Uint8): Uint8 { value };
export u16 = (value: Uint16): Uint16 { value };
export u32 = (value: Uint32): Uint32 { value };
export u64 = (value: Uint64): Uint64 { value };
#test {
	i8(min(Int8(0 - 4), Int8(3))) >> out;
	i8(max(Int8(0 - 4), Int8(3))) >> out;
	i16(min(Int16(0 - 300), Int16(200))) >> out;
	i16(max(Int16(0 - 300), Int16(200))) >> out;
	i32(min(0 - 4, 3)) >> out;
	i32(max(0 - 4, 3)) >> out;
	i64(min(Int64(0 - 5000000000), Int64(2))) >> out;
	i64(max(Int64(0 - 5000000000), Int64(2))) >> out;
	u8(min(Uint8(250), Uint8(3))) >> out;
	u8(max(Uint8(250), Uint8(3))) >> out;
	u16(min(Uint16(60000), Uint16(2))) >> out;
	u16(max(Uint16(60000), Uint16(2))) >> out;
	u32(min(Uint32(4294967295), Uint32(1))) >> out;
	u32(max(Uint32(4294967295), Uint32(1))) >> out;
	u64(min(Uint64(18446744073709551615), Uint64(1))) >> out;
	u64(max(Uint64(18446744073709551615), Uint64(1))) >> out
}
export target = (): Int32 { 0 }`,
			out: [
				'-4',
				'3',
				'-300',
				'200',
				'-4',
				'3',
				'-5000000000',
				'2',
				'3',
				'250',
				'2',
				'60000',
				'1',
				'4294967295',
				'1',
				'18446744073709551615',
			],
		});
		compileError({
			p: 'Direct float operations reject non-float arguments.',
			src: `main { sqrt(4) }`,
			expected: 'No matching overload',
		});
	});

	h('Sparse slots', ({ testBlock, compileError, runtimeTrap, memoryLimit, modules }) => {
		modules({
			p: 'Borrowed window elements retain the sparse owner across generic module returns.',
			files: {
				'/read.gb': 'export view=<T>(s:Slots<T>,i:Int32):Buffer<T> { window(s,i,i+1) };',
				'/main.gb': `(view) = @.read;
main { b=Slots<String>(2); set(b,1,'x'); x=get(view(b,1),0); unset(b,1); x >> out }`,
			},
			entry: '/main.gb',
			errors: 'overlaps live element borrow',
		});
		compileError({
			src: 'export leak=(): Buffer<Int32> { b=Slots<Int32>(1); next window(b,1,1) }',
			expected: 'dies with this block',
		});
		compileError({
			src: 'export read=(b:var Slots<Int32>):Int32 { unset(b,1); next length(window(b,0,2)) }',
			expected: 'vacant slot',
		});
		for (const expression of [
			'occupied(b,1) ? 0 : length(window(b,0,2))',
			'occupied(b,0) && !occupied(b,1) ? length(window(b,0,2)) : 0',
			'occupied(b,0) && occupied(b,1) ? 0 : length(window(b,0,2))',
			'!occupied(b,0) || !occupied(b,1) ? length(window(b,0,2)) : 0',
		]) compileError({
			src: `export read=(b:Slots<Int32>):Int32 { ${expression} }`,
			expected: 'vacant slot',
		});
		compileError({
			src: 'export read=(n:Int32):Int32 { b=Slots<Int64>(n); next length(window(b,300000000,300000000)) }',
			expected: 'exceeds slot capacity',
		});
		testBlock({
			p: 'A previous vacancy outside the range or refilled before borrowing does not invalidate a window.',
			src: `#test { b=Slots<Int32>(3); equal(read(b),7) }
export read=(b:var Slots<Int32>):Int32 {
	empty = !occupied(b,1);
	set(b,1,7);
	next empty && !occupied(b,2) ? get(window(b,1,2),0) : 0
};`, out: [],
		});
		for (const [body, expected] of [
			["set(w,0,'bad')", 'cannot mutably borrow'],
			['consume(b); get(w,0) >> out', 'used after its value moved'],
			['unset(b,1); length(w) >> out', 'overlaps live element borrow'],
			["x=get(window(w,0,1),0); set(b,1,'bad'); x >> out", 'overlaps live element borrow'],
			['extract(b,1) >> out; get(w,0) >> out', 'overlaps live element borrow'],
		] as const) compileError({
			src: `consume=(s:own Slots<String>) { capacity(s) >> out };
main { b=Slots<String>(2); set(b,1,'x'); w=window(b,1,2); ${body} }`, expected,
		});
		modules({
			p: 'Borrow origins survive recursive generic slot reads across modules.',
			files: {
				'/read.gb': 'export read=<T>(b:Slots<T>,i:Int32):T { i==0 ? get(b,0) : read(b,i-1) };',
				'/main.gb': `(read) = @.read;
main { b=Slots<String>(3); set(b,0,'a'); v=read(b,2); unset(b,0); v >> out }`,
			},
			entry: '/main.gb',
			errors: 'overlaps live element borrow',
		});
		compileError({
			src: "main { b=Slots<String>(1); set(b,0,'a'); a=Slots<String>(1); set(a,0,get(b,0)) }",
			expected: 'cannot move borrowed result',
		});
		memoryLimit('main { b=Slots<Int64>(32768); capacity(b) >> out }', 2);
		for (const [element, actual] of [['V', 'Int32'], ['Slots<V> ', 'Slots<Int32> ']]) compileError({
			src: `type V=Int32 | String; f=(b:Slots<${element}>) { capacity(b) >> out };
main { b=Slots<${actual}>(1); f(b) }`,
			expected: 'not assignable',
		});
		compileError({
			src: 'main { r=[b=Slots<Int32>(1)]; get(r.b,0) >> out }',
			expected: 'requires a live slot',
		});
		testBlock({
			p: 'Slots start vacant. Occupancy is independent of the value, and extraction leaves a reusable vacancy.',
			src: `#test {
	b = Slots<Int32>(17);
	equal(capacity(b),17);
	equal(occupied(b,8),false);
	set(b,8,0);
	set(b,9,7);
	equal(occupied(b,8),true);
	equal(extract(b,8),0);
	equal(occupied(b,8),false);
	unset(b,8);
	set(b,8,42);
	equal(get(b,8),42);
	equal(get(b,9),7)
}
export target = (): Int32 { 0 }`,
			out: [],
		});
		for (const [body, expected] of [
			['length(window(b,3,4)) >> out', 'exceeds slot capacity'],
			['length(window(b,2,1)) >> out', 'start must not exceed end'],
			['length(window(b,-1,0)) >> out', 'start must be non-negative'],
			['[b,1,2] >> window >> length >> out', 'vacant slot'],
			['set(b,0,1); set(b,2,3); length(window(b,0,3)) >> out', 'vacant slot'],
			['set(b,1,1); unset(b,1); length(window(b,1,2)) >> out', 'vacant slot'],
			['set(b,1,1); extract(b,1) >> out; length(window(b,1,2)) >> out', 'vacant slot'],
			['set(b,1,1); get(window(b,1,2),1) >> out', 'less than window length'],
			['get(b,0) >> out', 'requires a live slot'],
			['set(b,0,7); x=false || extract(b,0)==7; x >> out; get(b,0) >> out', 'requires a live slot'],
			['set(b,0,7); x=true && extract(b,0)==7; x >> out; get(b,0) >> out', 'requires a live slot'],
			['set(b,0,7); x=false ? 0 : extract(b,0); x >> out; get(b,0) >> out', 'requires a live slot'],
			['occupied(b,0) ? set(b,0,7) : set(b,1,7); get(b,0) >> out', 'requires a live slot'],
			['set(b,0,7); occupied(b,0) ? unset(b,0) : unset(b,1); get(b,0) >> out', 'requires a live slot'],
			['x=[b,0] >> occupied; x ? set(b,0,7) : set(b,1,7); get(b,0) >> out', 'requires a live slot'],
			['capacity(b)==0 ? set(b,0,7) : set(b,1,7); get(b,0) >> out', 'requires a live slot'],
			['capacity(b)>0 ? set(b,1,7) : set(b,0,7); get(b,0) >> out', 'requires a live slot'],
			['set(b,0,7); x=extract(b,0)+1; x >> out; get(b,0) >> out', 'requires a live slot'],
			['set(b,0,7); x=[n=1+extract(b,0)]; x.n >> out; get(b,0) >> out', 'requires a live slot'],
			['set(b,1,1); get(b,0) >> out', 'requires a live slot'],
			['set(b,0,1); extract(b,0) >> out; get(b,0) >> out', 'requires a live slot'],
			['set(b,0,1); unset(b,0); extract(b,0) >> out', 'requires a live slot'],
			['set(b,0,1); [b,0] >> extract >> out; get(b,0) >> out', 'requires a live slot'],
			['set(b,0,1); a=Slots<Int32>(1); set(a,0,extract(b,0)); get(b,0) >> out', 'requires a live slot'],
			['set(b,capacity(b),0)', 'less than slot capacity'],
			['[b,3] >> get >> out', 'less than slot capacity'],
			['r=[pair=[items=Slots<Int32>(1),offset=3]]; r.pair >> occupied >> out', 'less than slot capacity'],
			['r=[pair=[items=Slots<Int32>(1),offset=0]]; r.pair >> get >> out', 'requires a live slot'],
			['p=[items=Slots<Int32>(2),offset=1,value=7]; p >> set; get(p.items,0) >> out', 'requires a live slot'],
			['pair=[b,3]; pair >> occupied >> out', 'less than slot capacity'],
			['pair=[b,0]; pair >> get >> out', 'requires a live slot'],
			['pair=[b,3]; pair >> extract >> out', 'less than slot capacity'],
			['occupied(b,0-1) >> out', 'non-negative'],
			["set(b,1,'bad')", 'not assignable'],
			['dense(b)', 'not assignable'],
			['length(b) >> out', 'no dense length'],
			['b >> length >> out', 'no dense length'],
		] as const) compileError({
			src: `dense = (a:Buffer<Int32>) { length(a) >> out }; main { b=Slots<Int32>(3); ${body} }`, expected,
		});
		for (const mutation of ["set(b,0,'b')", 'unset(b,0)', 'extract(b,0) >> out', '[b,0] >> extract >> out'])
			compileError({
				src: `main { b=Slots<String>(3); set(b,0,'a'); v=get(b,0); ${mutation}; v >> out }`,
				expected: 'overlaps live element borrow',
			});
		compileError({
			src: "main { b=Slots<String>(2); set(b,0,'x'); v=[b,0] >> get; unset(b,0); v >> out }",
			expected: 'overlaps live element borrow',
		});
		compileError({
			src: "f=(b:Slots<String>) { [b,0] >> extract >> out }; main { b=Slots<String>(1); set(b,0,'x'); f(b) }",
			expected: 'cannot mutably borrow shared binding',
		});
		compileError({
			src: 'make=<T>(x:T):own Slots<T> { Slots<T>(300000000) }; main { make(Int64(1)) >> capacity >> out }',
			expected: 'Slots capacity',
		});
		compileError({
			src: "main { b=Slots<String>(1); set(b,0,'hi'); pair=[b,0]; v=pair >> get; pair >> extract >> out; v >> out }",
			expected: 'overlaps live element borrow',
		});
		compileError({
			src: 'main { b=Slots<Int64>(1); pair=[b,300000000]; pair >> occupied >> out }',
			expected: 'less than slot capacity',
		});
		compileError({
			src: `clear=(i:Int32,b:var Slots<String>):Void { unset(b,i) }; main { p=[1,Slots<String>(2)]; set(p.1,1,'a'); v=get(p.1,1); p >> clear; v >> out }`,
			expected: 'overlaps live element borrow',
		});
		compileError({
			src: `main { p=[1,Slots<String>(2)]; set(p.1,1,'a'); v=get(p.1,1); p >> (i:Int32,b:var Slots<String>) { unset(b,i) }; v >> out }`,
			expected: 'overlaps live element borrow',
		});
		compileError({
			src: `main { p=[i=1,items=Slots<String>(2),b=Slots<String>(2)]; set(p.items,1,'a'); v=get(p.items,1); p >> (i:Int32,b:var Slots<String>,c:Slots<String>) { unset(b,i) }; v >> out }`,
			expected: 'overlaps live element borrow',
		});
		compileError({
			src: `move=(a:var Slots<Int32>,b:var Slots<Int32>) { set(b,0,extract(a,0)) }; main { p=[a=Slots<Int32>(1),b=Slots<Int32>(1)]; set(p.a,0,7); move(p.a,p.a) }`,
			expected: 'overlaps another argument',
		});
		for (const condition of ['1<2', '2<=2', '2>1', '2>=2', '1==1', '1!=2', 'true==true', 'capacity(b)==1', '(b >> capacity)+1==2'])
			compileError({
				src: `main { b=Slots<Int32>(1); set(b,0,7); x=(${condition}) && extract(b,0)==7; x >> out; get(b,0) >> out }`,
				expected: 'requires a live slot',
			});
		compileError({
			src: 'main { b=Slots<Int32>(1); set(b,0,7); a=Array<Int32>(1); set(a,0,1); x=(length(a)==1) && extract(b,0)==7; x >> out; get(b,0) >> out }',
			expected: 'requires a live slot',
		});
		for (const choice of [
			'occupied(b,0) ? extract(b,0) : 0',
			'!occupied(b,0) ? 0 : extract(b,0)',
			'(occupied(b,0)==true) ? extract(b,0) : 0',
			'(false!=occupied(b,0)) ? extract(b,0) : 0',
			'(occupied(b,0) && true) ? extract(b,0) : 0',
			'(occupied(b,0) ? false : true) ? 0 : extract(b,0)',
		])
			compileError({
				src: `read=(b:var Slots<Int32>):Int32 { x=${choice}; next x+get(b,0) }; main { b=Slots<Int32>(1); read(b) >> out }`,
				expected: 'requires a live slot',
			});
		compileError({
			src: `read=(b:var Slots<Int32>):Int32 { unset(b,1); x=(occupied(b,0) && !occupied(b,1)) ? extract(b,0) : 0; next x+get(b,0) }; main { b=Slots<Int32>(2); read(b) >> out }`,
			expected: 'requires a live slot',
		});
		for (const signature of ['(b:Slots<Int64>)', '<T>(b:Slots<T>)'])
			compileError({
				src: `f=${signature}:Bool { occupied(b,264305676) }; main { f(Slots<Int64>(1)) >> out }`,
				expected: 'less than slot capacity',
			});
		compileError({ src: 'main { Slots<Int64>(2147483647) >> capacity >> out }', expected: 'Slots capacity' });
		runtimeTrap({ src: 'read = (b:Slots<Int32>,i:Int32):Int32 { get(b,i) }; main { read(Slots<Int32>(1),0) >> out }' });
	});

	h(
		'Buffer & Array (push)',
		({ rule, testBlock, compileError, runtimeTrap, modules }) => {
			compileError({
				p: 'The unspecialized Buffer constructor requires an element type.',
				src: `main { Buffer(1) }`,
				expected: 'Buffer requires a type argument',
			});
			testBlock({
				p: '`Buffer<T>(size)` constructs zero-initialized fixed-length storage, so every index through the final index is writable before returning it through the ABI.',
				src: `export ints = (): own Buffer<Int32> {
	b = Buffer<Int32>(4);
	set(b, 3, 9);
	next b
};
export strings = (): own Buffer<String> {
	b = Buffer<String>(2);
	set(b, 1, 'right');
	set(b, 0, 'left');
	next b
};
#test {
	equal(length(ints()), 4);
	equal(capacity(ints()), 4);
	equal(get(ints(), 0), 0);
	equal(get(ints(), 3), 9);
	equal(length(strings()), 2);
	equal(get(strings(), 0), 'left');
	equal(get(strings(), 1), 'right')
}
export target = (): Int32 { 0 }`,
				out: [],
			});
			compileError({
				p: '`push` accepts growable Arrays, not fixed-length Buffers.',
				src: `main { push(Buffer<Int32>(1), 7) }`,
				expected: 'not assignable',
			});
			testBlock({
				p: '`findIndex` returns the first element accepted by a predicate and preserves the specialized Buffer element type.',
				src: `export strings = (): own Buffer<String> {
	push(push(Array<String>(0), 'left'), 'right')
};
#test {
	equal(findIndex(range(3, 7), (n: Int32): Bool { n == 5 }), 2);
	equal(findIndex(range(3, 7), (n: Int32): Bool { n == 9 }), 0 - 1);
	equal(findIndex(range(0, 0), (n: Int32): Bool { n == 0 }), 0 - 1);
	equal(findIndex(strings(), (s: String): Bool { s == 'right' }), 1)
}
export target = (): Int32 { 0 }`,
				out: [],
			});
			rule({
				p: '`fill` replaces every existing element from an indexed producer and returns the same mutable borrow for chaining.',
				src: `main {
	a = range(0, 4);
	fill(a, { 7 }) >> values >> out;
	b = range(0, 4);
	fill(b, { $ * 2 }) >> values >> out
}`,
				ast: `(root (main (def :a ? (call :range (, 0 4))) (>> (call :fill (, :a (fn (parameter ? ? ?) (next 7)))) :values :out) (def :b ? (call :range (, 0 4))) (>> (call :fill (, :b (fn (parameter ? ? ?) (next (* $ 2))))) :values :out)))`,
				out: ['7', '7', '7', '7', '0', '2', '4', '6'],
			});
			testBlock({
				p: '`Array<T>` is a GB-defined growable collection backed by Buffer storage. `Array<T>(capacity)` constructs an empty Array, zero-capacity push grows to one, and set mutates through exclusive access.',
				src: `export empty = (): own Array<Int32> { Array<Int32>(0) };
export ints = (): own Array<Int32> { push(push(empty(), 3), 5) };
export changed = (): own Array<Int32> { a = empty() -> push(3) -> push(5); set(a, 0, 7); next a };
#test {
	equal(length(empty()), 0);
	equal(length(ints()), 2);
	equal(capacity(ints()), 2);
	equal(get(ints(), 0), 3);
	equal(get(changed(), 0), 7);
	equal(get(changed(), 1), 5)
}
export target = (): Int32 { 0 }`,
				out: [],
			});
			testBlock({
				p: '`reserveCapacity(array, minimumCapacity)` consumes and returns an Array whose total capacity is at least the requested minimum. It preserves length and values, never shrinks, and composes through `->`.',
				src: `export reserved = (): own Array<Int32> {
	Array<Int32>(0) -> reserveCapacity(8) -> push(3) -> push(5)
};
export unchanged = (): own Array<Int32> {
	Array<Int32>(4) -> push(7) -> reserveCapacity(2)
};
export strings = (): own Array<String> {
	Array<String>(1) -> push('left') -> reserveCapacity(8) -> push('right')
};
#test {
	equal(length(reserved()), 2);
	equal(capacity(reserved()), 8);
	equal(get(reserved(), 0), 3);
	equal(get(reserved(), 1), 5);
	equal(length(unchanged()), 1);
	equal(capacity(unchanged()), 4);
	equal(get(unchanged(), 0), 7);
	equal(length(strings()), 2);
	equal(capacity(strings()), 8);
	equal(get(strings(), 0), 'left');
	equal(get(strings(), 1), 'right')
}
export target = (): Int32 { 0 }`,
				out: [],
			});
			testBlock({
				p: '`values` and `slice` emit borrowed elements without consuming the Array. Slice is start-inclusive/end-exclusive, clamps a negative start to zero and stops at length.',
				src: `export ints = (): own Array<Int32> { push(push(push(Array<Int32>(3), 2), 4), 6) };
export sumValues = (a: Array<Int32>): Int32 {
	reduce(a, 0, (total: own Int32, n: Int32): own Int32 { total + n }) + length(a)
};
sumSliceAt = (a: Array<Int32>, i: Int32, end: Int32, total: Int32): Int32 {
	i >= end || i >= length(a)
		? total + length(a)
		: sumSliceAt(a, i + 1, end, total + get(a, i))
};
export sumSlice = (a: Array<Int32>, start: Int32, end: Int32): Int32 {
	sumSliceAt(a, start < 0 ? 0 : start, end, 0)
};
#test {
	equal(sumValues(ints()), 15);
	equal(sumSlice(ints(), 1, 3), 13);
	equal(sumSlice(ints(), 3, 8), 3);
	equal(sumSlice(ints(), 0 - 2, 1), 5);
	equal(sumSlice(ints(), 2, 1), 3)
}
export target = (): Int32 { 0 }`,
				out: [],
			});
			testBlock({
				p: 'Array algorithms support heap-owning strings, inline records, nested Arrays, empty inputs, mapping, reduction, search, and borrowed slices.',
				src: `type Item = [ id: Int32, name: String ];
export strings = (): own Array<String> { push(push(Array<String>(2), 'a'), 'bb') };
export records = (): own Array<Item> { push(push(Array<Item>(2), [ id = 1, name = 'one' ]), [ id = 2, name = 'two' ]) };
export nested = (): own Array<Array<Int32> > { push(Array<Array<Int32> >(1), push(Array<Int32>(1), 9)) };
export stringLengths = (): own Array<Int32> { map(strings(), (s: String): own Int32 { length(s) }) };
export recordIds = (): own Array<Int32> { map(records(), (item: Item): own Int32 { item.id }) };
sliceTextAt = (a: Array<String>, i: Int32, total: Int32): Int32 {
	i >= 2 || i >= length(a)
		? total + length(a)
		: sliceTextAt(a, i + 1, total + length(get(a, i)))
};
export slicedText = (a: Array<String>): Int32 {
	sliceTextAt(a, 0, 0)
};
#test {
	equal(length(map(Array<Int32>(0), (n: Int32): own Int32 { n + 1 })), 0);
	equal(reduce(strings(), 0, (n: own Int32, s: String): own Int32 { n + length(s) }), 3);
	equal(get(stringLengths(), 1), 2);
	equal(get(recordIds(), 1), 2);
	equal(length(get(nested(), 0)), 1);
	equal(get(get(nested(), 0), 0), 9);
	equal(slicedText(strings()), 5);
	ok(contains(strings(), 'bb'));
	equal(indexOf(strings(), 'z'), 0 - 1)
}
export target = (): Int32 { 0 }`,
				out: [],
			});
			testBlock({
				p: 'Array set borrows mutably and leaves the owner usable.',
				src: `export changed = (): own Array<Int32> { a = push(Array<Int32>(1), 7); set(a, 0, 8); next a };
#test { equal(length(changed()), 1); equal(get(changed(), 0), 8) }
export target = (): Int32 { 0 }`,
				out: [],
			});
			compileError({
				p: 'Array capacity reservation consumes its input even when the current capacity is already sufficient.',
				src: `main { a = Array<Int32>(4); b = a -> reserveCapacity(2); length(a) >> out; length(b) >> out }`,
				expected: 'used after move',
			});
			compileError({
				p: 'An overloaded thread stage applies the ownership contract of its selected arm.',
				src: `consume = (a: own Array<Int32>): own Array<Int32> { a } | (n: Int32): Int32 { n };
main { a = Array<Int32>(1); b = a -> consume(); length(a) >> out; length(b) >> out }`,
				expected: 'used after move',
			});
			modules({
				p: 'Exported Array contracts preserve borrowing and ownership transfer across module boundaries.',
				files: {
					'/arrays.gb': `export make = (n: Int32): own Array<String> {
	push(push(Array<String>(2), 'left\${n}'), 'right\${n}')
};
export size = (a: Array<String>): Int32 { length(a) };
export replace = (a: own Array<String>, value: own String): own Array<String> {
	set(a, 0, value); next a
};`,
					'/main.gb': `(make, size, replace) = @.arrays;
main {
	a = make(7);
	size(a) >> out;
	size(a) >> out;
	b = replace(a, 'new');
	get(b, 0) >> out;
	get(b, 1) >> out
}`,
				},
				entry: '/main.gb',
				out: ['2', '2', 'new', 'right7'],
			});
			modules({
				p: 'An imported consuming Array function moves its argument in the caller.',
				files: {
					'/arrays.gb': `export replace = (a: own Array<String>): own Array<String> {
	set(a, 0, 'new'); next a
};`,
					'/main.gb': `(replace) = @.arrays;
main {
	a = push(Array<String>(1), 'old');
	b = replace(a);
	length(a) >> out;
	length(b) >> out
}`,
				},
				entry: '/main.gb',
				errors: 'used after move',
			});
			runtimeTrap({
				p: 'Array set replaces a live index or appends at length when capacity remains; it rejects gaps, while push is the automatic-growth operation.',
				src: `main { a = push(Array<Int32>(2), 7); set(a, 2, 8) }`,
			});
			runtimeTrap({
				p: 'Array capacity reservation rejects negative and impossible capacities consistently with construction.',
				src: `main { Array<Int32>(0) -> reserveCapacity(0 - 1) >> length >> out }`,
			});
			runtimeTrap({
				src: `main { Array<Int64>(0) -> reserveCapacity(536870911) >> length >> out }`,
			});
			testBlock({
				p: '`Buffer<T>` is fixed-length storage. `set(buffer: var Buffer<T>, index, value: own T)` mutates any existing index without ownership transfer and returns Void.',
				src: `export mk = (): own Buffer<Int32> { b = Buffer<Int32>(2); set(b, 0, 10); set(b, 1, 20); next b };
#test {
	equal(length(mk()), 2);
	equal(capacity(mk()), 2);
	equal(get(mk(), 0), 10);
	equal(get(mk(), 1), 20)
}
export target = (): Int32 { 0 }`,
				out: [],
			});
			testBlock({
				p: 'Intrinsics are ordinary function symbols: call syntax and pipe syntax use the same signature, data-block argument spreading, type checking, and backend lowering. Their names have no parser or pipe-stage grammar special case.',
				src: `type Boom = Error & [ id: Int32 ];
boom = (): own Boom { [ id = 1 ] };
export one = (): own Buffer<Int32> { b = Buffer<Int32>(1); set(b, 0, 7); next b };
export pipeLength = (): Int32 { b = one(); next b >> length };
export pipeCapacity = (): Int32 { b = one(); next b >> capacity };
export pipeGet = (): Int32 { [ one(), 0 ] >> get };
export pipeSet = (): Int32 { b = Buffer<Int32>(1); set(b, 0, 9); next length(b) };
export pipeTransfer = (): Int32 { [ one(), Array<Int32>(2) ] >> transfer >> length };
export pipeOrigin = (): Int32 { b = boom(); next (b >> origin).line };
export callOrigin = (): Int32 { b = boom(); next origin(b).line };
export pipeFrameAt = (): Int32 { b = boom(); next ([ b, 0 ] >> frameAt).line };
export callFrameAt = (): Int32 { b = boom(); next frameAt(b, 0).line };
export pipeFrames = (): Int32 { b = boom(); next b >> frames };
export pipeStack = (): Int32 { b = boom(); next b >> runtime.stack >> length };
#test {
	equal(length(one()), pipeLength());
	equal(capacity(one()), pipeCapacity());
	equal(get(one(), 0), pipeGet());
	equal(pipeSet(), 1);
	equal(pipeTransfer(), 1);
	equal(pipeOrigin(), callOrigin());
	equal(pipeFrameAt(), callFrameAt());
	equal(pipeFrames(), frames(boom()));
	equal(pipeStack(), length(runtime.stack(boom())))
}
export target = (): Int32 { 0 }`,
				out: [],
			});
			testBlock({
				p: '`push` grows full storage internally, preserving live elements and length without exposing reallocation as an Array operation.',
				src: `export grow4 = (): own Array<Int32> { push(push(push(Array<Int32>(2), 7), 8), 9) };
#test { equal(get(grow4(), 0), 7); equal(get(grow4(), 1), 8); equal(get(grow4(), 2), 9); equal(length(grow4()), 3); equal(capacity(grow4()), 4) }
export target = (): Int32 { 0 }`,
				out: [],
			});
			testBlock({
				p: '`transfer` moves a buffer payload into a distinct empty destination, preserving owned elements and adopting the destination capacity.',
				src: `export moved = (): own Buffer<String> { s = Buffer<String>(2); set(s, 0, 'a'); set(s, 1, 'b'); next transfer(s, Array<String>(4)) };
#test { equal(get(moved(), 0), 'a'); equal(get(moved(), 1), 'b'); equal(length(moved()), 2); equal(capacity(moved()), 4) }
export target = (): Int32 { 0 }`,
				out: [],
			});
			compileError({
				p: '`transfer` requires source and destination buffers with the same element type.',
				src: `main { source = Buffer<Int32>(1); destination = Array<String>(1); transfer(source, destination) >> length >> out }`,
				expected: 'not assignable',
			});
			compileError({
				p: '`transfer` consumes both buffers, so neither input can be used afterward.',
				src: `main { source = Buffer<Int32>(1); destination = Array<Int32>(1); moved = transfer(source, destination); length(source) >> out; length(moved) >> out }`,
				expected: 'used after move',
			});
			runtimeTrap({
				p: 'Buffer capacity is nonnegative and its byte size must fit signed runtime allocation arithmetic.',
				src: `main { Buffer<Int32>(0 - 1) >> length >> out }`,
			});
			runtimeTrap({
				src: `main { Buffer<Int64>(268435455) >> length >> out }`,
			});
			runtimeTrap({
				p: '`get` requires `0 <= index < length`.',
				src: `main { b = Buffer<Int32>(1); set(b, 0, 7); get(b, 1) >> out }`,
			});
			runtimeTrap({
				src: `main { b = Buffer<Int32>(1); set(b, 0, 7); get(b, 0 - 1) >> out }`,
			});
			runtimeTrap({
				p: '`set` overwrites a live slot or appends exactly at `length`; it rejects negative indices, gaps, and appends at capacity.',
				src: `main { b = Buffer<Int32>(1); set(b, 0 - 1, 7) }`,
			});
			runtimeTrap({
				src: `main { b = Array<Int32>(2); set(b, 1, 7) }`,
			});
			runtimeTrap({
				src: `main { b = Buffer<Int32>(1); set(b, 0, 7); set(b, 1, 8) }`,
			});
			compileError({
				p: '`transfer` requires distinct buffers, an empty destination, and destination capacity at least the source length.',
				src: `main { b = Buffer<Int32>(1); transfer(b, b) >> length >> out }`,
				expected: 'conflicting ownership slots',
			});
			runtimeTrap({
				src: `main { source = Buffer<Int32>(1); destination = Array<Int32>(1); set(source, 0, 7); set(destination, 0, 8); transfer(source, destination) >> length >> out }`,
			});
			runtimeTrap({
				src: `main { source = Buffer<Int32>(2); set(source, 0, 7); set(source, 1, 8); transfer(source, Array<Int32>(1)) >> length >> out }`,
			});
			testBlock({
				p: 'push grows a scalar Array flat: building and dropping an Array every iteration reuses the heap — internal doubling frees the old block and owned-in threads the accumulator through `push` without a caller temp.',
				src: `export build = (b: own Array<Int32>, n: Int32): own Array<Int32> { n == 0 ? b : build(push(b, n), n - 1) };
export step = (n: Int32): Int32 { b = build(Array<Int32>(0), 8); next length(b) };
#test { equal(spin(50000, 0), 400000) }
export spin = (n: Int32, acc: Int32): Int32 { n == 0 ? acc : spin(n - 1, acc + step(n)) }`,
				out: [],
				maxPages: 3,
			});
			testBlock({
				p: 'push of heap elements (`Array<String>`) stays flat: the value element is moved into the Array (single owner), so per-iteration build-and-drop is bounded.',
				src: `export buildS = (b: own Array<String>, n: Int32): own Array<String> { n == 0 ? b : buildS(push(b, '\${n}'), n - 1) };
export stepS = (n: Int32): Int32 { b = buildS(Array<String>(0), 6); next length(b) };
#test { equal(spinS(30000, 0), 180000) }
export spinS = (n: Int32, acc: Int32): Int32 { n == 0 ? acc : spinS(n - 1, acc + stepS(n)) }`,
				out: [],
				maxPages: 3,
			});
			testBlock({
				p: 'Repeated capacity reservation and drop with heap elements reuses memory and remains bounded.',
				src: `export stepReserved = (n: Int32): Int32 {
	a = Array<String>(0) -> reserveCapacity(32) -> push('\${n}');
	next length(a) + capacity(a)
};
#test { equal(spinReserved(30000, 0), 990000) }
export spinReserved = (n: Int32, acc: Int32): Int32 {
	n == 0 ? acc : spinReserved(n - 1, acc + stepReserved(n))
}`,
				out: [],
				maxPages: 3,
			});
			testBlock({
				p: '`range(start, end)` is GB source that produces an ascending, start-inclusive and end-exclusive `Array<Int32>`. Its recursive chain threads the owner returned by the intrinsic `set` stage; equal or descending endpoints produce an empty Array.',
				src: `#test {
	equal(length(range(3, 7)), 4);
	equal(get(range(3, 7), 0), 3);
	equal(get(range(3, 7), 3), 6);
	equal(reduce(range(3, 7), 0, (total: own Int32, n: Int32): own Int32 { total + n }), 18);
	equal(length(range(5, 5)), 0);
	equal(length(range(7, 3)), 0);
	equal(length(range(0, 100000)), 100000)
}
export target = (): Int32 { 0 }`,
				out: [],
				maxPages: 8,
			});
			testBlock({
				p: 'The standard-library entry’s `indexOf` returns the first matching index (`-1` if absent) and `contains` reports membership, comparing elements with `==`; both read the buffer by borrow, so the source survives (`length` still `3`).',
				src: `export ints = (): own Buffer<Int32> { b = Buffer<Int32>(3); set(b, 0, 3); set(b, 1, 5); set(b, 2, 7); next b };
export strs = (): own Buffer<String> { s0 = Array<String>(2); s1 = push(s0, 'a'); next push(s1, 'b') };
#test {
	equal(indexOf(ints(), 5), 1);
	equal(indexOf(ints(), 9), 0 - 1);
	ok(contains(ints(), 7));
	ok(!contains(ints(), 8));
	equal(length(ints()), 3);
	equal(indexOf(strs(), 'b'), 1);
	equal(indexOf(strs(), 'z'), 0 - 1);
	ok(contains(strs(), 'a'))
}
export target = (): Int32 { 0 }`,
				out: [],
			});
		},
	);

	h('Tail calls', ({ rule }) => {
		rule({
			p: 'Calls in tail position do not grow the stack. Tail positions include a function’s final emitted expression, either branch of a tail-position ternary, and the final stage of a tail-position pipe.',
			src: `sum = (n: Int32, acc: Int32): Int32 { n == 0 ? acc : sum(n - 1, acc + n) };
main {
	sum(100, 0) >> out
}`,
			ast: `(root (def :sum ? (fn (parameter :n typeident ?) (parameter :acc typeident ?) typeident (next (? (== :n 0) :acc (call :sum (, (- :n 1) (+ :acc :n))))))) (main (>> (call :sum (, 100 0)) :out)))`,
			out: ['5050'],
		});
		rule({
			debug: true,
			src: `countdown = (n: Int32): Int32 { n == 0 ? 0 : countdown(n - 1) };
main {
	countdown(1000000) >> out
}`,
			ast: `(root (def :countdown ? (fn (parameter :n typeident ?) typeident (next (? (== :n 0) 0 (call :countdown (- :n 1)))))) (main (>> (call :countdown 1000000) :out)))`,
			out: ['0'],
		});
		rule({
			src: `f = (n: Int32, d: Int32): Int32 | DivByZero | NumericOverflow { n == 0 ? 10 / d : f(n - 1, d) };
main {
	f(1000000, 2) >> Int32 { $ } | Error { 0 - 1 } >> out;
	f(1000000, 0) >> Int32 { $ } | Error { 0 - 1 } >> out;
}`,
			ast: `(root (def :f ? (fn (parameter :n typeident ?) (parameter :d typeident ?) typeident (next (? (== :n 0) (/ 10 :d) (call :f (, (- :n 1) :d)))))) (main (>> (call :f (, 1000000 2)) (| (fn (parameter ? typeident ?) (next $)) (fn (parameter ? typeident ?) (next (- 0 1)))) :out) (>> (call :f (, 1000000 0)) (| (fn (parameter ? typeident ?) (next $)) (fn (parameter ? typeident ?) (next (- 0 1)))) :out)))`,
			out: ['5', '-1'],
		});
	});

	h(
		'Forward references & mutual recursion',
		({ rule, compileError, testBlock }) => {
			rule({
				p: 'Module-scope definitions are order-independent from a function body, `main`, or `#test`. Mutual tail recursion compiles to `return_call`, so cycles run at any depth.',
				src: `isEven = (n: Int32): Bool { n == 0 ? true : isOdd(n - 1) };
isOdd = (n: Int32): Bool { n == 0 ? false : isEven(n - 1) };
main {
	isEven(10) >> out;
	isEven(1000001) >> out;
}`,
				ast: `(root (def :isEven ? (fn (parameter :n typeident ?) typeident (next (? (== :n 0) :true (call :isOdd (- :n 1)))))) (def :isOdd ? (fn (parameter :n typeident ?) typeident (next (? (== :n 0) :false (call :isEven (- :n 1)))))) (main (>> (call :isEven 10) :out) (>> (call :isEven 1000001) :out)))`,
				out: ['true', 'false'],
				wasm: {
					fn: 'isEven',
					loop: false,
					tailCalls: 1,
					selfTailCalls: 0,
				},
			});
			rule({
				p: '`main` may precede the definitions it calls.',
				src: `main { half(84) >> out }
half = (n: Int32): Int32 { n / 2 };`,
				ast: `(root (main (>> (call :half 84) :out)) (def :half ? (fn (parameter :n typeident ?) typeident (next (/ :n 2)))))`,
				out: ['42'],
			});
			rule({
				p: 'Forward references resolve through `|`-dispatch definitions.',
				src: `pick = (n: Int32): Int32 { later(n) };
later = (n: Int32): Int32 { n + 1 } | (b: Bool): Int32 { 0 };
main { pick(4) >> out }`,
				ast: `(root (def :pick ? (fn (parameter :n typeident ?) typeident (next (call :later :n)))) (def :later ? (| (fn (parameter :n typeident ?) typeident (next (+ :n 1))) (fn (parameter :b typeident ?) typeident (next 0)))) (main (>> (call :pick 4) :out)))`,
				out: ['5'],
			});
			compileError({
				p: 'Top-level initializers evaluate in source order and may only reference earlier definitions.',
				src: `y = x + 1; x = 5; main { y >> out }`,
				expected: 'Identifier not defined',
			});
			compileError({
				p: 'A local cannot be used before its declaration.',
				src: `main { a = b + 1; b = 2; a >> out }`,
				expected: 'Identifier not defined',
			});
			compileError({
				src: `main { missing(1) >> out }`,
				expected: 'Identifier not defined',
			});
			testBlock({
				p: '`#test` may call the definition it precedes.',
				src: `#test { equal(dbl(2), 4); equal(dbl(3), 7) }
export dbl = (n: Int32): Int32 { n * 2 };`,
				out: ['6 != 7'],
			});
		},
	);

	h('Data block layout', ({ rule }) => {
		rule({
			p: 'Data blocks use headerless, per-field layout. Field offsets and arity are compile-time facts; each field retains its full aligned representation, and union fields carry a compiler-owned discriminant separate from their payload.',
			src: `type Point = [ x: Int32, y: Float64 ];
mk = (): Point { [ x = 7, y = 3.5 ] };
main {
	p = mk();
	p.x >> out;
	p.y >> out;
}`,
			ast: `(root (type :Point (data (, (propdef :x typeident ?) (propdef :y typeident ?)))) (def :mk ? (fn typeident (next (data (, (propdef :x ? 7) (propdef :y ? 3.5)))))) (main (def :p ? (call :mk ?)) (>> (. :p :x) :out) (>> (. :p :y) :out)))`,
			out: ['7', '3.5'],
		});
		rule({
			src: `main {
	p = [ 1, 3.14 ];
	p.0 >> out;
	p.1 >> out;
}`,
			ast: `(root (main (def :p ? (data (, 1 3.14))) (>> (. :p 0) :out) (>> (. :p 1) :out)))`,
			out: ['1', '3.14'],
		});
		rule({
			src: `d = (n: Int32): Int32 | DivByZero | NumericOverflow { 10 / n };
main {
	pair = [ d(2), d(0) ];
	pair.0 >> Int32 { $ } | Error { 0 - 9 } >> out;
	pair.1 >> Int32 { $ } | Error { 0 - 9 } >> out;
}`,
			ast: `(root (def :d ? (fn (parameter :n typeident ?) typeident (next (/ 10 :n)))) (main (def :pair ? (data (, (call :d 2) (call :d 0)))) (>> (. :pair 0) (| (fn (parameter ? typeident ?) (next $)) (fn (parameter ? typeident ?) (next (- 0 9)))) :out) (>> (. :pair 1) (| (fn (parameter ? typeident ?) (next $)) (fn (parameter ? typeident ?) (next (- 0 9)))) :out)))`,
			out: ['5', '-9'],
		});
		rule({
			src: `type Named = [ name: String ];
type Wide = Named & [ score: Float64 ];
mk = (): Wide { [ name = 'Ada', score = 9.5 ] };
nameOf = (n: Named): String { n.name };
main {
	nameOf(mk()) >> out
}`,
			ast: `(root (type :Named (data (propdef :name typeident ?))) (type :Wide (& typeident (data (propdef :score typeident ?)))) (def :mk ? (fn typeident (next (data (, (propdef :name ? 'Ada') (propdef :score ? 9.5)))))) (def :nameOf ? (fn (parameter :n typeident ?) typeident (next (. :n :name)))) (main (>> (call :nameOf (call :mk ?)) :out)))`,
			out: ['Ada'],
		});
		rule({
			src: `type Named = [ name: String ];
type Tag = [ id: Int32 ];
type Good = Named & Tag;
mk = (): Good { [ name = 'Ada', id = 1 ] };
nameOf = (n: Named): String { n.name };
main {
	nameOf(mk()) >> out
}`,
			ast: `(root (type :Named (data (propdef :name typeident ?))) (type :Tag (data (propdef :id typeident ?))) (type :Good (& typeident typeident)) (def :mk ? (fn typeident (next (data (, (propdef :name ? 'Ada') (propdef :id ? 1)))))) (def :nameOf ? (fn (parameter :n typeident ?) typeident (next (. :n :name)))) (main (>> (call :nameOf (call :mk ?)) :out)))`,
			out: ['Ada'],
		});
		rule({
			src: `type Named = [ name: String ];
type Tag = [ id: Int32 ];
type Bad = Tag & Named;
mk = (): Bad { [ id = 1, name = 'Ada' ] };
nameOf = (n: Named): String { n.name };
main {
	nameOf(mk()) >> out
}`,
			ast: `(root (type :Named (data (propdef :name typeident ?))) (type :Tag (data (propdef :id typeident ?))) (type :Bad (& typeident typeident)) (def :mk ? (fn typeident (next (data (, (propdef :id ? 1) (propdef :name ? 'Ada')))))) (def :nameOf ? (fn (parameter :n typeident ?) typeident (next (. :n :name)))) (main (>> (call :nameOf (call :mk ?)) :out)))`,
			out: ['Ada'],
		});
		rule({
			src: `main {
	[ 1, 3.14 ] >> (a: Int32, b: Float64) { b } >> out
}`,
			ast: `(root (main (>> (data (, 1 3.14)) (fn (parameter :a typeident ?) (parameter :b typeident ?) (next :b)) :out)))`,
			out: ['3.14'],
		});
		rule({
			src: `type T = [ flag: Bool, val: Float64, n: Int32 ];
mk = (): T { [ flag = true, val = 2.5, n = 9 ] };
main {
	p = mk();
	p.flag >> out;
	p.val >> out;
	p.n >> out;
}`,
			ast: `(root (type :T (data (, (propdef :flag typeident ?) (propdef :val typeident ?) (propdef :n typeident ?)))) (def :mk ? (fn typeident (next (data (, (propdef :flag ? :true) (propdef :val ? 2.5) (propdef :n ? 9)))))) (main (def :p ? (call :mk ?)) (>> (. :p :flag) :out) (>> (. :p :val) :out) (>> (. :p :n) :out)))`,
			out: ['true', '2.5', '9'],
		});
		rule({
			src: `d = (n: Int32): Int32 | DivByZero | NumericOverflow { 10 / n };
main {
	[ d(2), d(0) ] >> (a: Int32 | DivByZero | NumericOverflow, b: Int32 | DivByZero | NumericOverflow) { a } >> Int32 { $ } | Error { 0 - 9 } >> out
}`,
			ast: `(root (def :d ? (fn (parameter :n typeident ?) typeident (next (/ 10 :n)))) (main (>> (data (, (call :d 2) (call :d 0))) (fn (parameter :a typeident ?) (parameter :b typeident ?) (next :a)) (| (fn (parameter ? typeident ?) (next $)) (fn (parameter ? typeident ?) (next (- 0 9)))) :out)))`,
			out: ['5'],
		});
		rule({
			src: `score = 5;
main {
	[ score, score ] >> (a: Int32, b: Int32) { a + b } >> out
}`,
			ast: `(root (def :score ? 5) (main (>> (data (, :score :score)) (fn (parameter :a typeident ?) (parameter :b typeident ?) (next (+ :a :b))) :out)))`,
			out: ['10'],
		});
		rule({
			src: `type Point = [ x: Int32, y: Int32 ];
type Line = [ from: Point, to: Point ];
mk = (): Line { [ from = [ x = 0, y = 0 ], to = [ x = 3, y = 4 ] ] };
main {
	p = mk();
	p.from.y >> out;
	p.to.x >> out;
}`,
			ast: `(root (type :Point (data (, (propdef :x typeident ?) (propdef :y typeident ?)))) (type :Line (data (, (propdef :from typeident ?) (propdef :to typeident ?)))) (def :mk ? (fn typeident (next (data (, (propdef :from ? (data (, (propdef :x ? 0) (propdef :y ? 0)))) (propdef :to ? (data (, (propdef :x ? 3) (propdef :y ? 4))))))))) (main (def :p ? (call :mk ?)) (>> (. (. :p :from) :y) :out) (>> (. (. :p :to) :x) :out)))`,
			out: ['0', '3'],
		});
		rule({
			src: `main {
	length([ [ 1, 2 ], [ 3, 4 ] ]) >> out
}`,
			ast: `(root (main (>> (call :length @intrinsic (data (, (data (, 1 2)) (data (, 3 4))))) :out)))`,
			out: ['2'],
		});
		rule({
			src: `main {
	b = [ 1, 2 ];
	c = [ 3, 4 ];
	[ b, c ] >> out;
}`,
			ast: `(root (main (def :b ? (data (, 1 2))) (def :c ? (data (, 3 4))) (>> (data (, :b :c)) :out)))`,
			out: ['1', '2', '3', '4'],
		});
	});

	h('Errors', ({ rule, compileError }) => {
		rule({
			p: 'Every error carries a lazy origin trace: `Error = Trace`, one hidden word filled at construction with a static frame pointer — nothing is walked or copied until read. `String(e)`/`out` render it.',
			src: `type NotFound = Error & [ resource: String ];
nf = (r: own String): own NotFound { [ resource = r ] };
main { nf('/etc') >> out }`,
			ast: `(root (type :NotFound (& typeident (data (propdef :resource typeident ?)))) (def :nf ? (fn (parameter :r typeident ?) typeident (next (data (propdef :resource ? :r))))) (main (>> (call :nf '/etc') :out)))`,
			out: ['NotFound at nf:2'],
		});
		rule({
			p: 'A field-less error’s structure is `[]` — Void — so its default constructor is `Boom()`: the compiler fills the trace, the slot that gives the value existence. An error with fields constructs from its labeled block (`NotFound([ resource = r ])`) or by declared-return coercion.',
			src: `type Boom = Error;
guard = (n: Int32): own Int32 | Boom { n > 0 ? n : Boom() };
main { guard(0) >> Int32 { 'ok' } | Boom { String($) } >> out }`,
			ast: `(root (type :Boom typeident) (def :guard ? (fn (parameter :n typeident ?) typeident (next (? (> :n 0) :n (call typeident ?))))) (main (>> (call :guard 0) (| (fn (parameter ? typeident ?) (next 'ok')) (fn (parameter ? typeident ?) (next (call typeident $)))) :out)))`,
			out: ['Boom at guard:2'],
		});
		rule({
			p: 'Debug builds maintain a shadow call stack; construction snapshots it, and the trace renders the physical chain innermost-first. Release builds carry only the origin (same handle, `frames(e)` = 1).',
			debug: true,
			src: `type NotFound = Error & [ resource: String ];
nf = (r: own String): own NotFound { [ resource = r ] };
inner = (r: own String): own NotFound { b = nf(r); next b };
outer = (r: own String): own NotFound { b = inner(r); next b };
main { String(outer('/x')) >> out }`,
			ast: `(root (type :NotFound (& typeident (data (propdef :resource typeident ?)))) (def :nf ? (fn (parameter :r typeident ?) typeident (next (data (propdef :resource ? :r))))) (def :inner ? (fn (parameter :r typeident ?) typeident (def :b ? (call :nf :r)) (next :b))) (def :outer ? (fn (parameter :r typeident ?) typeident (def :b ? (call :inner :r)) (next :b))) (main (>> (call typeident (call :outer '/x')) :out)))`,
			out: ['NotFound at nf:2 <- nf:2 <- inner:3 <- outer:4'],
		});
		rule({
			p: 'A tail call replaces its shadow frame exactly as it replaces the physical one, so TCO chains collapse instead of growing — deep recursion stays flat even in debug builds.',
			debug: true,
			src: `type Boom = Error & [ at: Int32 ];
mk = (n: Int32): own Boom { [ at = n ] };
spin = (n: Int32): own Int32 | Boom { n == 0 ? mk(n) : spin(n - 1) };
main { spin(200000) >> Int32 { 'ok' } | Error { String($) } >> out }`,
			ast: `(root (type :Boom (& typeident (data (propdef :at typeident ?)))) (def :mk ? (fn (parameter :n typeident ?) typeident (next (data (propdef :at ? :n))))) (def :spin ? (fn (parameter :n typeident ?) typeident (next (? (== :n 0) (call :mk :n) (call :spin (- :n 1)))))) (main (>> (call :spin 200000) (| (fn (parameter ? typeident ?) (next 'ok')) (fn (parameter ? typeident ?) (next (call typeident $)))) :out)))`,
			out: ['Boom at mk:2 <- mk:2 <- spin:3'],
		});
		rule({
			p: '`origin(e)` reads the trace as a `Frame [name, fn, line]`; payload fields are untouched by the hidden slot, and the origin survives upcast to `Error`.',
			src: `type NotFound = Error & [ resource: String ];
nf = (r: own String): own NotFound { [ resource = r ] };
check = (n: Int32): own Int32 | NotFound { n > 0 ? n : nf('/y') };
main {
	e = nf('/x');
	'\${origin(e).fn}:\${origin(e).line} \${e.resource}' >> out;
	check(0) >> Int32 { 'ok' } | Error { String($) } >> out;
}`,
			ast: `(root (type :NotFound (& typeident (data (propdef :resource typeident ?)))) (def :nf ? (fn (parameter :r typeident ?) typeident (next (data (propdef :resource ? :r))))) (def :check ? (fn (parameter :n typeident ?) typeident (next (? (> :n 0) :n (call :nf '/y'))))) (main (def :e ? (call :nf '/x')) (>> (interp (. (call :origin @intrinsic :e) :fn) (. (call :origin @intrinsic :e) :line) (. :e :resource)) :out) (>> (call :check 0) (| (fn (parameter ? typeident ?) (next 'ok')) (fn (parameter ? typeident ?) (next (call typeident $)))) :out)))`,
			out: ['nf:2 /x', 'NotFound at nf:2'],
		});
		rule({
			src: `type NotFound = Error & [ resource: String ]; notFound = (r: own String): own NotFound { [ resource = r ] }; main { notFound('/x') >> Error { 1 } >> out }`,
			ast: `(root (type :NotFound (& typeident (data (propdef :resource typeident ?)))) (def :notFound ? (fn (parameter :r typeident ?) typeident (next (data (propdef :resource ? :r))))) (main (>> (call :notFound '/x') (fn (parameter ? typeident ?) (next 1)) :out)))`,
			out: ['1'],
		});
		rule({
			src: `type NotFound = Error & [ resource: String ]; nf = (): own NotFound { [ resource = 'x' ] }; lookup = (n: Int32): own Int32 | NotFound { n > 0 ? n : nf() }; main { lookup(5) >> Int32 { $ } | NotFound { 0 } >> out }`,
			ast: `(root (type :NotFound (& typeident (data (propdef :resource typeident ?)))) (def :nf ? (fn typeident (next (data (propdef :resource ? 'x'))))) (def :lookup ? (fn (parameter :n typeident ?) typeident (next (? (> :n 0) :n (call :nf ?))))) (main (>> (call :lookup 5) (| (fn (parameter ? typeident ?) (next $)) (fn (parameter ? typeident ?) (next 0))) :out)))`,
			out: ['5'],
		});
		rule({
			src: `type NotFound = Error & [ resource: String ]; type Forbidden = Error & [ resource: String ]; nf = (): own NotFound { [ resource = 'x' ] }; fb = (): own Forbidden { [ resource = 'y' ] }; pick = (n: Int32): own Int32 | NotFound | Forbidden { n > 0 ? nf() : fb() }; main { pick(0 - 1) >> Int32 { 1 } | NotFound { 2 } | Forbidden { 3 } >> out }`,
			ast: `(root (type :NotFound (& typeident (data (propdef :resource typeident ?)))) (type :Forbidden (& typeident (data (propdef :resource typeident ?)))) (def :nf ? (fn typeident (next (data (propdef :resource ? 'x'))))) (def :fb ? (fn typeident (next (data (propdef :resource ? 'y'))))) (def :pick ? (fn (parameter :n typeident ?) typeident (next (? (> :n 0) (call :nf ?) (call :fb ?))))) (main (>> (call :pick (- 0 1)) (| (| (fn (parameter ? typeident ?) (next 1)) (fn (parameter ? typeident ?) (next 2))) (fn (parameter ? typeident ?) (next 3))) :out)))`,
			out: ['3'],
		});
		rule({
			src: `type NotFound = Error & [ resource: String ]; nf = (): own NotFound { [ resource = 'x' ] }; lookup = (n: Int32): own Int32 | NotFound { n > 0 ? n : nf() }; main { lookup(0) >> Int32 { 1 } | Error { 9 } >> out }`,
			ast: `(root (type :NotFound (& typeident (data (propdef :resource typeident ?)))) (def :nf ? (fn typeident (next (data (propdef :resource ? 'x'))))) (def :lookup ? (fn (parameter :n typeident ?) typeident (next (? (> :n 0) :n (call :nf ?))))) (main (>> (call :lookup 0) (| (fn (parameter ? typeident ?) (next 1)) (fn (parameter ? typeident ?) (next 9))) :out)))`,
			out: ['9'],
		});
		compileError({
			src: `type NotFound = Error & [ resource: String ]; type Forbidden = Error & [ resource: String ]; fb = (): Forbidden { [ resource = 'y' ] }; n: NotFound = fb();`,
			expected: 'not assignable',
		});
		compileError({
			src: `type NotFound = Error & [ resource: String ]; nf = (): own NotFound { [ resource = 'x' ] }; lookup = (n: Int32): own Int32 | NotFound { n > 0 ? n : nf() }; main { lookup(5) >> Int32 { $ } >> out }`,
			expected: 'does not consume',
		});
		compileError({
			src: `main { randomBytes(-1) >> Buffer<Uint8> { 1 } | Error { $ } >> Int32 { $ >> out } }`,
			expected: 'does not consume "Error" of "Int32 | Error"',
		});
		compileError({
			src: `type NotFound = Error & [ resource: String ]; type Forbidden = Error & [ resource: String ]; nf = (): own NotFound { [ resource = 'x' ] }; fb = (): own Forbidden { [ resource = 'y' ] }; pick = (n: Int32): own Int32 | NotFound | Forbidden { n > 0 ? nf() : fb() }; main { pick(1) >> Int32 { 1 } | NotFound { 2 } >> out }`,
			expected: 'does not consume "Forbidden"',
		});
		rule({
			p: '`runtime.stack(e)` materializes the whole trace as a collection of `Frame`s — `[count][frame…]`, elements inline — so source-level collection algorithms read it through the Buffer primitives. Outside debug builds it holds the single origin frame.',
			src: `type Boom = Error & [ id: Int32 ];
mk = (n: Int32): own Boom { [ id = n ] };
renderFrame = (text: own String, f: Frame): own String { '\${text}\${f.fn}:\${f.line};' };
main { b = mk(5); length(runtime.stack(b)) >> out; reduce(runtime.stack(b), '', renderFrame) >> out }`,
			ast: `(root (type :Boom (& typeident (data (propdef :id typeident ?)))) (def :mk ? (fn (parameter :n typeident ?) typeident (next (data (propdef :id ? :n))))) (def :renderFrame ? (fn (parameter :text typeident ?) (parameter :f typeident ?) typeident (next (interp :text (. :f :fn) (. :f :line))))) (main (def :b ? (call :mk 5)) (>> (call :length @intrinsic (call (. :runtime :stack) :b)) :out) (>> (call :reduce (, (call (. :runtime :stack) :b) '' :renderFrame)) :out)))`,
			out: ['1', 'mk:2;'],
		});
		rule({
			p: 'In debug builds the collection carries the captured chain \u2014 the same frames `frameAt` reads, origin first \u2014 and reading it churns flat: the collection is fresh, owned by its consumer, block-freed (its words are static frames).',
			debug: true,
			src: `type Boom = Error & [ id: Int32 ];
mk = (n: Int32): own Boom { [ id = n ] };
step = (n: Int32): Int32 { b = mk(n); next reduce(runtime.stack(b), 0, (k: own Int32, f: Frame): own Int32 { k + f.line }) + length(runtime.stack(b)) };
spin = (n: Int32, acc: Int32): Int32 { n == 0 ? acc : spin(n - 1, acc + step(n)) };
main { spin(100000, 0) >> out }`,
			ast: `(root (type :Boom (& typeident (data (propdef :id typeident ?)))) (def :mk ? (fn (parameter :n typeident ?) typeident (next (data (propdef :id ? :n))))) (def :step ? (fn (parameter :n typeident ?) typeident (def :b ? (call :mk :n)) (next (+ (call :reduce (, (call (. :runtime :stack) :b) 0 (fn (parameter :k typeident ?) (parameter :f typeident ?) typeident (next (+ :k (. :f :line)))))) (call :length @intrinsic (call (. :runtime :stack) :b)))))) (def :spin ? (fn (parameter :n typeident ?) (parameter :acc typeident ?) typeident (next (? (== :n 0) :acc (call :spin (, (- :n 1) (+ :acc (call :step :n)))))))) (main (>> (call :spin (, 100000 0)) :out)))`,
			out: ['1499995'],
			maxPages: 3,
		});
		rule({
			src: `type Boom = Error & [ id: Int32 ];
mk = (n: Int32): own Boom { [ id = n ] };
step = (n: Int32): Int32 { b = mk(n); next reduce(runtime.stack(b), 0, (k: own Int32, f: Frame): own Int32 { k + f.line }) + length(runtime.stack(b)) };
spin = (n: Int32, acc: Int32): Int32 { n == 0 ? acc : spin(n - 1, acc + step(n)) };
main { spin(100000, 0) >> out }`,
			ast: `(root (type :Boom (& typeident (data (propdef :id typeident ?)))) (def :mk ? (fn (parameter :n typeident ?) typeident (next (data (propdef :id ? :n))))) (def :step ? (fn (parameter :n typeident ?) typeident (def :b ? (call :mk :n)) (next (+ (call :reduce (, (call (. :runtime :stack) :b) 0 (fn (parameter :k typeident ?) (parameter :f typeident ?) typeident (next (+ :k (. :f :line)))))) (call :length @intrinsic (call (. :runtime :stack) :b)))))) (def :spin ? (fn (parameter :n typeident ?) (parameter :acc typeident ?) typeident (next (? (== :n 0) :acc (call :spin (, (- :n 1) (+ :acc (call :step :n)))))))) (main (>> (call :spin (, 100000 0)) :out)))`,
			out: ['300000'],
			maxPages: 3,
		});
		rule({
			debug: true,
			src: `type Boom = Error & [ id: Int32 ];
mk = (n: Int32): own Boom { [ id = n ] };
appendName = (text: own String, f: Frame): own String { '\${text}\${f.fn},' };
main { b = mk(9); s = runtime.stack(b); length(s) >> out; reduce(s, '', appendName) >> out }`,
			ast: `(root (type :Boom (& typeident (data (propdef :id typeident ?)))) (def :mk ? (fn (parameter :n typeident ?) typeident (next (data (propdef :id ? :n))))) (def :appendName ? (fn (parameter :text typeident ?) (parameter :f typeident ?) typeident (next (interp :text (. :f :fn))))) (main (def :b ? (call :mk 9)) (def :s ? (call (. :runtime :stack) :b)) (>> (call :length @intrinsic :s) :out) (>> (call :reduce (, :s '' :appendName)) :out)))`,
			out: ['2', 'mk,mk,'],
		});
	});

	h('Nominal vs structural', ({ rule, compileError }) => {
		rule({
			p: 'Every named type has declaration identity; unnamed literals and parameter lists are structural. A structural value may acquire a named type at a typed boundary, but one named type is not assignable to a different same-shaped named type. Composition with `&` supplies the language’s subtype relationship.',
			src: `type A = [ v: Int32 ]; f = (x: A): Int32 { x.v }; main { f([ v = 5 ]) >> out }`,
			ast: `(root (type :A (data (propdef :v typeident ?))) (def :f ? (fn (parameter :x typeident ?) typeident (next (. :x :v)))) (main (>> (call :f (data (propdef :v ? 5))) :out)))`,
			out: ['5'],
		});
		rule({
			src: `type A = [ v: Int32 ]; n: A = [ v = 7 ]; main { n.v >> out }`,
			ast: `(root (type :A (data (propdef :v typeident ?))) (def :n typeident (data (propdef :v ? 7))) (main (>> (. :n :v) :out)))`,
			out: ['7'],
		});
		rule({
			src: `type A = [ v: Int32 ]; type B = [ v: Int32 ]; af = (): A { [ v = 1 ] }; bf = (): B { [ v = 2 ] }; pick = (n: Int32): A | B { n > 0 ? af() : bf() }; main { pick(0 - 1) >> A { 10 } | B { 20 } >> out }`,
			ast: `(root (type :A (data (propdef :v typeident ?))) (type :B (data (propdef :v typeident ?))) (def :af ? (fn typeident (next (data (propdef :v ? 1))))) (def :bf ? (fn typeident (next (data (propdef :v ? 2))))) (def :pick ? (fn (parameter :n typeident ?) typeident (next (? (> :n 0) (call :af ?) (call :bf ?))))) (main (>> (call :pick (- 0 1)) (| (fn (parameter ? typeident ?) (next 10)) (fn (parameter ? typeident ?) (next 20))) :out)))`,
			out: ['20'],
		});
		compileError({
			src: `type A = [ v: Int32 ]; type B = [ v: Int32 ]; bf = (): B { [ v = 1 ] }; n: A = bf();`,
			expected: 'not assignable',
		});
	});

	h('Grouping', ({ rule }) => {
		rule({
			src: `main { ((2 + 3) * 4) >> out }`,
			ast: `(root (main (>> (* (+ 2 3) 4) :out)))`,
			out: ['20'],
		});
		rule({
			src: `main { ((1 + 2) * (3 + 4)) >> out }`,
			ast: `(root (main (>> (* (+ 1 2) (+ 3 4)) :out)))`,
			out: ['21'],
		});
	});

	h('String-literal types', ({ rule, compileError }) => {
		rule({
			src: `type Mode = 'on'; m: Mode = 'on'; main { m >> out }`,
			ast: `(root (type :Mode typeident) (def :m typeident 'on') (main (>> :m :out)))`,
			out: ['on'],
		});
		rule({
			src: `type Toggle = 'on' | 'off'; t: Toggle = 'off'; main { t >> out }`,
			ast: `(root (type :Toggle typeident) (def :t typeident 'off') (main (>> :t :out)))`,
			out: ['off'],
		});
		compileError({
			src: `type Mode = 'on'; m: Mode = 'off';`,
			expected: 'not assignable',
		});
	});

	h('External declarations', ({ rule, ast }) => {
		rule({
			src: `external host_log: (n: Int32); main { host_log(5) }`,
			ast: `(root (external @external :host_log (fn (parameter :n typeident ?))) (main (call :host_log @external 5)))`,
		});
		ast({
			src: `export external host_time: (): Float64`,
			ast: `(external @export @external :host_time (fn typeident))`,
		});
	});

	h('Operator & condition typing', ({ rule, compileError }) => {
		compileError({
			src: `f = (n: Int32): Int32 { n ? 1 : 2 }; main { f(5) >> out }`,
			expected: 'condition must be',
		});
		compileError({
			src: `main { (1 == 1 == 1) >> out }`,
			expected: 'cannot compare',
		});
		rule({
			src: `main { (5 & 3) >> out }`,
			ast: `(root (main (>> (& 5 3) :out)))`,
			out: ['1'],
		});
		compileError({
			src: `main { (2.5 & 1) >> out }`,
			expected: 'requires integer',
		});
		rule({
			src: `main { (5 | 2) >> out }`,
			ast: `(root (main (>> (| 5 2) :out)))`,
			out: ['7'],
		});
		compileError({
			src: `main { (2.5 | 1) >> out }`,
			expected: 'requires integer',
		});
		rule({
			src: `main { ('ab' == 'ab') >> out }`,
			ast: `(root (main (>> (== 'ab' 'ab') :out)))`,
			out: ['true'],
		});
		compileError({
			src: `main { ('a' + 'b') >> out }`,
			expected: 'cannot be applied',
		});
		compileError({
			src: `main { [] >> out }`,
			expected: 'not a value',
		});
		compileError({
			src: `main { 1 >> out } main { 2 >> out }`,
			expected: 'multiple `main`',
		});
		compileError({
			p: 'A program requires a `main` block; test-mode compiles are exempt (`#test` blocks are the entry).',
			src: `export f = (n: Int32): Int32 { n };`,
			expected: 'a program requires a `main` block',
		});
		compileError({
			p: 'All bitwise operators require integer operands — `|` included, even though it doubles as the dispatch operator.',
			src: `main { 1 == 2 | 4 >> out }`,
			expected: 'requires integer operands',
		});
		compileError({
			p: 'A bare value in `main` is not consumed — the same rule as everywhere else.',
			src: `main { 3 }`,
			expected: 'value is not consumed',
		});
		compileError({
			p: 'A multi-statement stage body must end in `next`, an assignment, or a Void expression — a dangling value has nowhere to go.',
			src: `main { a = 1; 5 >> Int32 { a = 2; a + $ } >> out }`,
			expected: 'value is not consumed',
		});
		compileError({
			src: `main { 0X1F >> out }`,
			expected: 'Expected digit',
		});
	});

	h(
		'Argument binding (positional / named / spread)',
		({ rule, compileError }) => {
			rule({
				src: `sub = (a: Int32, b: Int32): Int32 { a - b }; main { sub(1, 2) >> out }`,
				ast: `(root (def :sub ? (fn (parameter :a typeident ?) (parameter :b typeident ?) typeident (next (- :a :b)))) (main (>> (call :sub (, 1 2)) :out)))`,
				out: ['-1'],
			});
			rule({
				src: `sub = (a: Int32, b: Int32): Int32 { a - b }; main { sub(b = 1, a = 2) >> out }`,
				ast: `(root (def :sub ? (fn (parameter :a typeident ?) (parameter :b typeident ?) typeident (next (- :a :b)))) (main (>> (call :sub (, (propdef :b ? 1) (propdef :a ? 2))) :out)))`,
				out: ['1'],
			});
			rule({
				src: `sub = (a: Int32, b: Int32): Int32 { a - b }; main { [1, 2] >> sub >> out }`,
				ast: `(root (def :sub ? (fn (parameter :a typeident ?) (parameter :b typeident ?) typeident (next (- :a :b)))) (main (>> (data (, 1 2)) :sub :out)))`,
				out: ['-1'],
			});
			rule({
				src: `sub = (a: Int32, b: Int32): Int32 { a - b }; main { [ b = 2, a = 1 ] >> sub >> out }`,
				ast: `(root (def :sub ? (fn (parameter :a typeident ?) (parameter :b typeident ?) typeident (next (- :a :b)))) (main (>> (data (, (propdef :b ? 2) (propdef :a ? 1))) :sub :out)))`,
				out: ['-1'],
			});
			rule({
				src: `subG = (a: Int32, b: Int32): Int32 { a - b }; main { subG(1, 2) >> out }`,
				ast: `(root (def :subG ? (fn (parameter :a typeident ?) (parameter :b typeident ?) typeident (next (- :a :b)))) (main (>> (call :subG (, 1 2)) :out)))`,
				out: ['-1'],
			});
			rule({
				src: `subG = (a: Int32, b: Int32): Int32 { a - b }; main { subG(b = 1, a = 2) >> out }`,
				ast: `(root (def :subG ? (fn (parameter :a typeident ?) (parameter :b typeident ?) typeident (next (- :a :b)))) (main (>> (call :subG (, (propdef :b ? 1) (propdef :a ? 2))) :out)))`,
				out: ['1'],
			});
			rule({
				src: `subG = (a: Int32, b: Int32): Int32 { a - b }; main { [1, 2] >> subG >> out }`,
				ast: `(root (def :subG ? (fn (parameter :a typeident ?) (parameter :b typeident ?) typeident (next (- :a :b)))) (main (>> (data (, 1 2)) :subG :out)))`,
				out: ['-1'],
			});
			rule({
				src: `subG = (a: Int32, b: Int32): Int32 { a - b }; main { [ b = 2, a = 1 ] >> subG >> out }`,
				ast: `(root (def :subG ? (fn (parameter :a typeident ?) (parameter :b typeident ?) typeident (next (- :a :b)))) (main (>> (data (, (propdef :b ? 2) (propdef :a ? 1))) :subG :out)))`,
				out: ['-1'],
			});
			compileError({
				src: `sub = (a: Int32, b: Int32): Int32 { a - b }; main { sub(1, b = 2) >> out }`,
				expected: 'cannot mix positional and named',
			});
			compileError({
				src: `sub = (a: Int32, b: Int32): Int32 { a - b }; main { sub(a = 1) >> out }`,
				expected: 'missing argument',
			});
		},
	);

	h('Arithmetic safety', ({ expr, rule, compileError }) => {
		expr({
			pre: `half = (n: Int32): Int32 { n / 2 }`,
			src: `half(10)`,
			ast: `(call :half 10)`,
			out: ['5'],
		});
		compileError({
			src: `main { 10 / 0 >> out }`,
			expected: 'zero',
		});
		compileError({
			src: `bad = (n: Int32): Int32 { 10 / n }; main { bad(2) >> out }`,
			expected: 'not assignable',
		});
		rule({
			src: `d = (n: Int32): Int32 | DivByZero | NumericOverflow { 10 / n }; main { d(2) >> Int32 { $ } | Error { 0 } >> out; d(0) >> Int32 { $ } | Error { 0 } >> out; }`,
			ast: `(root (def :d ? (fn (parameter :n typeident ?) typeident (next (/ 10 :n)))) (main (>> (call :d 2) (| (fn (parameter ? typeident ?) (next $)) (fn (parameter ? typeident ?) (next 0))) :out) (>> (call :d 0) (| (fn (parameter ? typeident ?) (next $)) (fn (parameter ? typeident ?) (next 0))) :out)))`,
			out: ['5', '0'],
		});
		rule({
			src: `d = (n: Int32): Int32 | DivByZero | NumericOverflow { 10 / n }; main { x = d(2); y = d(0); x >> Int32 { $ } | Error { 0 } >> out; y >> Int32 { $ } | Error { 0 } >> out; }`,
			ast: `(root (def :d ? (fn (parameter :n typeident ?) typeident (next (/ 10 :n)))) (main (def :x ? (call :d 2)) (def :y ? (call :d 0)) (>> :x (| (fn (parameter ? typeident ?) (next $)) (fn (parameter ? typeident ?) (next 0))) :out) (>> :y (| (fn (parameter ? typeident ?) (next $)) (fn (parameter ? typeident ?) (next 0))) :out)))`,
			out: ['5', '0'],
		});
		rule({
			src: `recip = (n: Int32): Int32 { 10 / n >> Int32 { $ } | Error { 0 } }; main { recip(5) >> out; recip(0) >> out; }`,
			ast: `(root (def :recip ? (fn (parameter :n typeident ?) typeident (next (>> (/ 10 :n) (| (fn (parameter ? typeident ?) (next $)) (fn (parameter ? typeident ?) (next 0))))))) (main (>> (call :recip 5) :out) (>> (call :recip 0) :out)))`,
			out: ['2', '0'],
		});
		expr({
			pre: `fdiv = (a: Float64, b: Float64): Float64 { a / b }`,
			src: `fdiv(7.5, 2.5)`,
			ast: `(call :fdiv (, 7.5 2.5))`,
			out: ['3.0'],
		});
		compileError({
			src: `f = (n: Int32): Int32 { n + 1; next 2; }; main { f(3) >> out }`,
			expected: 'not consumed',
		});
		expr({
			pre: `mod10 = (n: Int32): Int32 { n % 10 }`,
			src: `mod10(43)`,
			ast: `(call :mod10 43)`,
			out: ['3'],
		});
		compileError({
			src: `main { 10 % 0 >> out }`,
			expected: 'zero',
		});
		compileError({
			src: `main { 7.5 % 2.5 >> out }`,
			expected: 'integer operands',
		});
		rule({
			src: `m = (n: Int32): Int32 | DivByZero { 10 % n }; main { m(3) >> Int32 { $ } | DivByZero { 99 } >> out; m(0) >> Int32 { $ } | DivByZero { 99 } >> out; }`,
			ast: `(root (def :m ? (fn (parameter :n typeident ?) typeident (next (% 10 :n)))) (main (>> (call :m 3) (| (fn (parameter ? typeident ?) (next $)) (fn (parameter ? typeident ?) (next 99))) :out) (>> (call :m 0) (| (fn (parameter ? typeident ?) (next $)) (fn (parameter ? typeident ?) (next 99))) :out)))`,
			out: ['1', '99'],
		});
		rule({
			src: `nm = (a: Int32, b: Int32): Int32 | DivByZero { a % b }; main { nm(0 - 7, 3) >> Int32 { $ } | DivByZero { 0 } >> out; nm(7, 0 - 3) >> Int32 { $ } | DivByZero { 0 } >> out; }`,
			ast: `(root (def :nm ? (fn (parameter :a typeident ?) (parameter :b typeident ?) typeident (next (% :a :b)))) (main (>> (call :nm (, (- 0 7) 3)) (| (fn (parameter ? typeident ?) (next $)) (fn (parameter ? typeident ?) (next 0))) :out) (>> (call :nm (, 7 (- 0 3))) (| (fn (parameter ? typeident ?) (next $)) (fn (parameter ? typeident ?) (next 0))) :out)))`,
			out: ['-1', '1'],
		});
	});

	h('Function types', ({ p }) => {
		p(
			`Function types are written as function-value signatures *without a body*. The presence of \`{ ... }\` is what distinguishes a function value from a function type. Parameter names in type position are optional — they're documentary; structural equivalence ignores them. Bare \`Fn\` remains the shorthand for "any function" when the signature is not relevant.`,
			({ expr, ast, compileError }) => {
				ast({
					src: `type BinOp = (Int32, Int32): Int32`,
					ast: `(type :BinOp (fn (parameter ? typeident ?) (parameter ? typeident ?) typeident))`,
				});
				ast({
					src: `type T1 = (Int32): Int32; type T2 = (a: Int32): Int32;`,
					ast: `(type :T1 (fn (parameter ? typeident ?) typeident)) (type :T2 (fn (parameter :a typeident ?) typeident))`,
				});
				ast({
					src: `type Pair = { Int32, Bool }`,
					ast: `(type :Pair typeident)`,
				});
				expr({
					p: 'A function-typed parameter may call its argument and return the callback result.',
					pre: `add = (a: Int32, b: Int32): Int32 { a + b }; helper = (cb: (Int32, Int32): Int32): Int32 { cb(5, 10) }`,
					src: `helper(add)`,
					ast: `(call :helper :add)`,
					out: ['15'],
				});
				expr({
					p: 'A function-typed parameter preserves the callback’s complete emission signature.',
					pre: `type Pair<T> = { T, T }; twice = (n: Int32): Pair<Int32> { next n; next n + 1 }; apply = (cb: (Int32): Pair<Int32>, n: Int32): Pair<Int32> { cb(n) }`,
					src: `apply(twice, 5)`,
					ast: `(call :apply (, :twice 5))`,
					out: ['5', '6'],
				});
				compileError({
					pre: `once = (n: Int32): Int32 { n }; apply = (cb: (Int32): Void | Int32, n: Int32): Void | Int32 { cb(n) }`,
					src: `main { apply(once, 5) >> out }`,
					expected: 'not assignable',
				});
				compileError({
					src: `type Bad = { Int32, Bool } | Int32`,
					expected: 'Emission sequences cannot be unioned',
				});
				compileError({
					pre: `type Pair = { Int32, Int32 }; once = (n: Int32): Int32 { n }; apply = (cb: (Int32): Pair, n: Int32): Pair { cb(n) }`,
					src: `main { apply(once, 5) >> out }`,
					expected: 'not assignable',
				});
				compileError({
					pre: `makeAdder = (x: Int32): ((Int32): Int32) { (y: Int32): Int32 { x + y } }`,
					src: `main { makeAdder(7)(10) >> out }`,
					expected: 'capture',
				});
				expr({
					p: 'A function value returned from another function remains callable.',
					pre: `constFn = (): ((Int32): Int32) { (y: Int32): Int32 { y + 1 } }`,
					src: `constFn()(10)`,
					ast: `(call (call :constFn ?) 10)`,
					out: ['11'],
				});
				ast({
					src: `type Handler = [name: String, fn: (Int32): Int32]`,
					ast: `(type :Handler (data (, (propdef :name typeident ?) (propdef :fn (fn (parameter ? typeident ?) typeident) ?))))`,
				});
				compileError({
					pre: `type Adder = (Int32): Int32`,
					src: `main { Adder(5) >> out }`,
					expected: 'not callable',
				});
				compileError({
					src: `add = (a: Int32, b: Int32): Int32`,
					expected: 'Expected "{"',
				});
				compileError({
					src: `external pair: (Int32): { Int32, Int32 }; main { pair(1) >> out }`,
					expected: 'host ABI cannot emit multiple values',
				});
				ast({
					src: `external maybe: (Int32): Void | Int32; main { maybe(1) >> out }`,
					ast: `(external @external :maybe (fn (parameter ? typeident ?) typeident)) (main (>> (call :maybe @external 1) :out))`,
				});
			},
		);
	});

	h('Rest emission types', ({ p }) => {
		p(
			'`{ ...T }` accepts any number of emissions of `T`; fixed elements may precede the rest element, which must be last. A fixed emission sequence is assignable to a compatible rest sequence, but an open rest sequence is not assignable to a fixed sequence.',
			({ ast, compileError, rule }) => {
				ast({
					src: `type Many<T> = { ...T }; type Stream = { Int32, ...String }; type Owned = { ...own String }`,
					ast: `(type :Many (, (parameter :T ? ?)) typeident) (type :Stream typeident) (type :Owned typeident)`,
					test(root) {
						const owned = root.children[2];
						s.equal(owned?.kind, 'type');
						if (
							owned?.kind !== 'type' ||
							owned.symbol.kind !== 'type'
						)
							return;
						const type = owned.symbol.type;
						s.equal(
							type.kind === 'type' && type.family === 'emission',
							true,
						);
						if (type.kind === 'type' && type.family === 'emission')
							s.equal(type.restOwnership, 'own');
					},
				});
				ast({
					src: `type Producer = (): { Int32, ...String }`,
					ast: `(type :Producer (fn typeident typeident))`,
				});
				rule({
					src: `fixed = (): { Int32, Int32 } { next 1; next 2 }; use = <T>(cb: (): { ...T }): { ...T } { cb() }; main { use(fixed) >> Int32 { out($) } }`,
					ast: `(root (def :fixed ? (fn typeident typeident (next 1) (next 2))) (def :use ? (fn (, (parameter :T ? ?)) (parameter :cb (fn typeident) ?) typeident (next (call :cb ?)))) (main (>> (call :use :fixed) (fn (parameter ? typeident ?) (next (call :out $))))))`,
				});
				compileError({
					src: `type Bad = { ...Int32, String }; main {}`,
					expected: 'Rest emission must be the final element',
				});
				compileError({
					src: `type Bad = { ...Int32, ...Int32 }; main {}`,
					expected: 'Rest emission must be the final element',
				});
				compileError({
					src: `type Bad = { ...Void }; main {}`,
					expected: 'Void cannot be a rest emission type',
				});
				compileError({
					src: `type Bad = { ...{ Int32, Bool } }; main {}`,
					expected: 'Nested emission sequences are not allowed',
				});
				compileError({
					src: `type Bad = { ... }; main {}`,
					expected: 'Expected emission type',
				});
				compileError({
					src: `type Many<T> = { ...T }; bad = (): Many<Int32> { next 1; next true }; main { bad() >> Int32 { out($) } }`,
					expected: 'emission 2 has type "Bool", expected "Int32"',
				});
				compileError({
					src: `bad = (): { Int32, ...Bool } { true }; main { bad() >> Bool { out($) } }`,
					expected: 'emission 1 has type "Bool", expected "Int32"',
				});
				compileError({
					src: `rest = (): { ...Int32 } { next 1; next 2 }; fixedUse = (cb: (): { Int32, Int32 }): { Int32, Int32 } { cb() }; main { fixedUse(rest) >> out }`,
					expected: 'not assignable',
				});
				compileError({
					src: `external many: (): { ...Int32 }; main {}`,
					expected: 'host ABI cannot emit multiple values',
				});
			},
		);
	});

	h('Generics', ({ h }) => {
		h('Generic type aliases', ({ ast, rule, compileError }) => {
			compileError({
				src: `type Box<T> = [x:Buffer<T>,n:Int32];
extend Box <U>(n:Int32):own Box<U> { [x=Buffer<Bool>(1),n=n] };
main { b=4 -> Box<Int32>(); b.n >> out }`,
				expected: 'not assignable to return type',
			});
			compileError({
				src: `type Box<T> = [x:Buffer<T>,n:Int32];
extend Box <U>():own Box<U> { a=Buffer<U>(1); get(a,0) >> out; next [x=a,n=0] };
main { a=Box<Int32>(); b=Box<NativeHandle>(); a.n >> out; b.n >> out }`,
				expected: 'cannot inspect an opaque NativeHandle',
			});
			compileError({
				src: `type Pair<T> = [x:T,y:T];
type Box<T> = [x:T,n:Int32];
extend Box <U>(p:Pair<U>):own Box<U> { [x=p.x,n=2] };
main { p=Pair<Int32>([x=4,y=3]); b=Box<Bool>(p); b.x >> out }`,
				expected: 'not assignable',
			});
			compileError({
				src: `type Box<T> = [x:Buffer<T>,n:Int32];
extend Box <U>():own Box<U> { a=Buffer<U>(1); get(a,0) >> out; next [x=a,n=0] };
wrap = <V>(v:Buffer<V>) { b=Box<V>(); b.n >> out; length(v) >> out }; main { wrap(Buffer<NativeHandle>(1)) }`,
				expected: 'cannot inspect an opaque NativeHandle',
			});
			compileError({
				src: `type Box<T> = [x:Int32,n:Int32];
extend Box <U>():own Box<U> { a=Buffer<U>(1); get(a,0) >> out; next [x=0,n=0] };
main { a=Box<Int32>(); b=Box<NativeHandle>(); a.n >> out; b.n >> out }`,
				expected: 'cannot inspect an opaque NativeHandle',
			});
			for (const [parameter, use, argument] of [
				['Tag<V>', 'v.x', 'Tag<NativeHandle>([x=1,y=0])'],
				['Buffer<Tag<V> >', 'length(v)', 'Buffer<Tag<NativeHandle> >(1)'],
			])
				compileError({
					src: `type Tag<T> = [x:Int32,y:Int32];
type Box<T> = [x:Int32,n:Int32];
extend Box <U>():own Box<U> { a=Buffer<U>(1); get(a,0) >> out; next [x=0,n=0] };
wrap = <V>(v:${parameter}) { b=Box<V>(); b.n >> out; ${use} >> out };
main { wrap(${argument}) }`,
					expected: 'cannot inspect an opaque NativeHandle',
				});
			compileError({
				src: `type Box<T> = [x:T,n:Int32];
extend Box <U>():own Box<U> { Box<U>([x=true,n=0]) };
main { b=Box<Int32>(); b.x >> out }`,
				expected: 'not assignable to "Box"',
			});
			const box = 'type Box<T> = [x:T,n:Int32]; extend Box <U>(x:U):own Box<U> { [x=x,n=0] };';
			rule({
				p: 'Explicit record type arguments bind constructor result parameters before value arguments are checked.',
				src: `${box} main { b=4 -> Box<Int32>(); c=Box<Int32>([x=5,n=2]); b.x >> out; c.x >> out }`,
				ast: `(root (type :Box (, (parameter :T ? ?)) (data (, (propdef :x typeident ?) (propdef :n typeident ?)))) (extend :Box (fn (, (parameter :U ? ?)) (parameter :x typeident ?) typeident (next (data (, (propdef :x ? :x) (propdef :n ? 0)))))) (main (def :b ? (-> 4 (call typeident ?))) (def :c ? (call typeident (data (, (propdef :x ? 5) (propdef :n ? 2))))) (>> (. :b :x) :out) (>> (. :c :x) :out)))`,
				out: ['4', '5'],
			});
			compileError({
				src: `${box} main { b=Box<Int32>(true); b.x >> out }`,
				expected: 'not assignable',
			});
			compileError({
				src: 'type Box<T> = [x:T,n:Int32]; extend Box ():own Box<Bool> { [x=true,n=0] }; main { b=Box<Int32>(); b.x >> out }',
				expected: 'requires its structural value',
			});
			ast({
				src: `type Result<T> = T | Error`,
				ast: `(type :Result (, (parameter :T ? ?)) typeident)`,
			});
			rule({
				src: `type Pair<T, U> = [T, U]; p: Pair<Int32, String> = [42, 'hi']; main { p.0 >> out }`,
				ast: `(root (type :Pair (, (parameter :T ? ?) (parameter :U ? ?)) (data (, (propdef ? typeident ?) (propdef ? typeident ?)))) (def :p typeident (data (, 42 'hi'))) (main (>> (. :p 0) :out)))`,
				out: ['42'],
			});
		});

		h('Generic value functions', ({ rule, expr }) => {
			expr({
				pre: `dup = <T>(x: T): { T, T } { next x; next x }`,
				src: `dup(9)`,
				ast: `(call :dup 9)`,
				out: ['9', '9'],
			});
			rule({
				src: `identity = <T>(x: T): T { x }; main { identity(42) >> out; identity(7) >> out; }`,
				ast: `(root (def :identity ? (fn (, (parameter :T ? ?)) (parameter :x typeident ?) typeident (next :x))) (main (>> (call :identity 42) :out) (>> (call :identity 7) :out)))`,
				out: ['42', '7'],
			});
			rule({
				p: 'A generic function may return a value whose type is selected from one type parameter while accepting unrelated parameter types.',
				src: `pick = <T, U>(a: T, b: U): T { a }; main { pick(5, 9) >> out }`,
				ast: `(root (def :pick ? (fn (, (parameter :T ? ?) (parameter :U ? ?)) (parameter :a typeident ?) (parameter :b typeident ?) typeident (next :a))) (main (>> (call :pick (, 5 9)) :out)))`,
				out: ['5'],
			});
			rule({
				p: 'Repeated uses of one type parameter resolve to one concrete type at a call site.',
				src: `first = <T>(a: T, b: T): T { a }; main { first(10, 20) >> out }`,
				ast: `(root (def :first ? (fn (, (parameter :T ? ?)) (parameter :a typeident ?) (parameter :b typeident ?) typeident (next :a))) (main (>> (call :first (, 10 20)) :out)))`,
				out: ['10'],
			});
			expr({
				p: 'A recursive generic may accept a named function argument and preserve the accumulator type through every call.',
				pre: `dfold = <T, A>(t: T, acc: A, f: (A, A): A): A { t >> (h, r) { length(r) == 0 ? f(acc, h) : dfold(r, f(acc, h), f) } }; add = (a: Int32, b: Int32): Int32 { a + b }`,
				src: `dfold([1, 2, 3], 0, add)`,
				ast: `(call :dfold (, (data (, 1 2 3)) 0 :add))`,
				out: ['6'],
			});
			// A higher-order arg may also be an inline function literal, not just a
			// named fn: it is lifted to a real function and bound to the param.
			expr({
				p: 'A recursive generic may accept an inline function argument with the same structural function type.',
				pre: `dfold = <T, A>(t: T, acc: A, f: (A, A): A): A { t >> (h, r) { length(r) == 0 ? f(acc, h) : dfold(r, f(acc, h), f) } }`,
				src: `dfold([1, 2, 3], 0, (a: Int32, b: Int32): Int32 { a + b })`,
				ast: `(call :dfold (, (data (, 1 2 3)) 0 (fn (parameter :a typeident ?) (parameter :b typeident ?) typeident (next (+ :a :b)))))`,
				out: ['6'],
			});
			// A recursive generic monomorphized over a non-Int32 element (Float64):
			// each spec's param must take its concrete arg's wasm type (f64), not
			// the Int32 default left by the in-place type-param placeholder.
			expr({
				p: 'Generic recursion preserves a concrete non-Int32 accumulator and callback signature.',
				pre: `dfold = <T, A>(t: T, acc: A, f: (A, A): A): A { t >> (h, r) { length(r) == 0 ? f(acc, h) : dfold(r, f(acc, h), f) } }; addF = (a: Float64, b: Float64): Float64 { a + b }`,
				src: `dfold([1.5, 2.5, 3.5], 0.5, addF)`,
				ast: `(call :dfold (, (data (, 1.5 2.5 3.5)) 0.5 :addF))`,
				out: ['8.0'],
			});
			rule({
				p: 'A generic may recurse on a value with a fixed type — it monomorphizes once and self-calls, terminating at runtime like any recursion (termination is not proven, mirroring non-generic recursion). Type-reducing recursion (`dfold` above) still unrolls per level.',
				src: `rep = <T>(x: T, n: Int32): String { n <= 0 ? '' : '\${x}\${rep(x, n - 1)}' };
main { rep('ab', 3) >> out }`,
				ast: `(root (def :rep ? (fn (, (parameter :T ? ?)) (parameter :x typeident ?) (parameter :n typeident ?) typeident (next (? (<= :n 0) '' (interp :x (call :rep (, :x (- :n 1)))))))) (main (>> (call :rep (, 'ab' 3)) :out)))`,
				out: ['ababab'],
			});
			rule({
				p: 'A recursive generic may interpolate a concrete non-string argument while retaining its declared string result.',
				src: `rep = <T>(x: T, n: Int32): String { n <= 0 ? '' : '\${x}\${rep(x, n - 1)}' };
main { rep(7, 4) >> out }`,
				ast: `(root (def :rep ? (fn (, (parameter :T ? ?)) (parameter :x typeident ?) (parameter :n typeident ?) typeident (next (? (<= :n 0) '' (interp :x (call :rep (, :x (- :n 1)))))))) (main (>> (call :rep (, 7 4)) :out)))`,
				out: ['7777'],
			});
			rule({
				p: 'A recursive generic may carry an otherwise unused type parameter while returning a fixed scalar type.',
				src: `countDown = <T>(x: T, n: Int32): Int32 { n <= 0 ? 0 : 1 + countDown(x, n - 1) };
main { countDown('z', 5) >> out }`,
				ast: `(root (def :countDown ? (fn (, (parameter :T ? ?)) (parameter :x typeident ?) (parameter :n typeident ?) typeident (next (? (<= :n 0) 0 (+ 1 (call :countDown (, :x (- :n 1)))))))) (main (>> (call :countDown (, 'z' 5)) :out)))`,
				out: ['5'],
			});
			rule({
				p: 'A generic may wrap another generic and return its result: `join<T>` delegates to `fold`, whose type-param return resolves through the wrapper — piped or bound.',
				src: `cat = (a: String, b: String): String { '\${a}\${b}' };
join = <T>(t: T): String { fold(t, '', cat) };
main { join([ 'a', 'b', 'c' ]) >> out }`,
				ast: `(root (def :cat ? (fn (parameter :a typeident ?) (parameter :b typeident ?) typeident (next (interp :a :b)))) (def :join ? (fn (, (parameter :T ? ?)) (parameter :t typeident ?) typeident (next (call :fold (, :t '' :cat))))) (main (>> (call :join (data (, 'a' 'b' 'c'))) :out)))`,
				out: ['abc'],
			});
			rule({
				p: 'A generic wrapper may return the fixed scalar result of another generic function.',
				src: `add = (a: Int32, b: Int32): Int32 { a + b };
sum = <T>(t: T): Int32 { fold(t, 0, add) };
main { sum([ 1, 2, 3, 4 ]) >> out }`,
				ast: `(root (def :add ? (fn (parameter :a typeident ?) (parameter :b typeident ?) typeident (next (+ :a :b)))) (def :sum ? (fn (, (parameter :T ? ?)) (parameter :t typeident ?) typeident (next (call :fold (, :t 0 :add))))) (main (>> (call :sum (data (, 1 2 3 4))) :out)))`,
				out: ['10'],
			});
			rule({
				p: 'A generic wrapper may pass an inline callback to another generic function and return its result.',
				src: `join = <T>(t: T): String { fold(t, '', (a: String, b: String): String { '\${a}\${b}' }) };
main { join([ 'x', 'y', 'z' ]) >> out }`,
				ast: `(root (def :join ? (fn (, (parameter :T ? ?)) (parameter :t typeident ?) typeident (next (call :fold (, :t '' (fn (parameter :a typeident ?) (parameter :b typeident ?) typeident (next (interp :a :b)))))))) (main (>> (call :join (data (, 'x' 'y' 'z'))) :out)))`,
				out: ['xyz'],
			});
			rule({
				p: 'A multi-emit generic composes with another: `triple` re-emits `double`\\u2019s stream then one more, so `triple(3)` yields three values.',
				src: `double = <T>(f: T) { f, f };
triple = <T>(f: T) { double(f), f };
main { triple(3) >> out }`,
				ast: `(root (def :double ? (fn (, (parameter :T ? ?)) (parameter :f typeident ?) (next (, :f :f)))) (def :triple ? (fn (, (parameter :T ? ?)) (parameter :f typeident ?) (next (, (call :double :f) :f)))) (main (>> (call :triple 3) :out)))`,
				out: ['3', '3', '3'],
			});
		});

		h('Generic type scopes', ({ diagnostics, compileError }) => {
			diagnostics({
				src: 'type Box<T> = [x:Array<Array<T>>,n:Int32]; main {}',
				expected: [{ message: 'Expected "[" but got ","', start: 32, end: 33 }],
			});
			diagnostics({
				src: 'type Box<T> = [x:Array<Array<T> >,n:Int32]; main {}',
				expected: [],
			});
			for (const src of ['type Box<T,> = T', 'id = <T,>(x: T) { x }'])
				compileError({ src, expected: 'Expected "ident"' });
			compileError({
				src: 'id = <T>(x: T): T',
				expected: 'Expected "{"',
			});
			compileError({
				src: 'type Bad<T> = T >> [H, R] { Array<T>> }',
				expected: 'Expected "["',
			});
		});

		h('Type-level chain in RHS', ({ ast }) => {
			ast({
				src: `type First<T> = T >> [H, R] { H }`,
				ast: `(type :First (, (parameter :T ? ?)) (>> typeident (fn (parameter ? (data (, (parameter :H ? ?) (parameter :R ? ?))) ?) (next typeident))))`,
			});
		});

		h('Type-level chain reduction', ({ rule }) => {
			rule({
				src: `type First<T> = T >> [H, R] { H }; v: First<[Int32, String]> = 42; main { v >> out }`,
				ast: `(root (type :First (, (parameter :T ? ?)) (>> typeident (fn (parameter ? (data (, (parameter :H ? ?) (parameter :R ? ?))) ?) (next typeident)))) (def :v typeident 42) (main (>> :v :out)))`,
				out: ['42'],
			});
			rule({
				src: `type Each<T> = T >> [H, R] { H | Each<R> }; w: Each<[Int32, Bool]> = 7; main { w >> out }`,
				ast: `(root (type :Each (, (parameter :T ? ?)) (>> typeident (fn (parameter ? (data (, (parameter :H ? ?) (parameter :R ? ?))) ?) (next typeident)))) (def :w typeident 7) (main (>> :w :out)))`,
				out: ['7'],
			});
			rule({
				src: `type First<T> = T >> [H, R] { H }; firstOf = <T>(t: T): First<T> { t.0 }; main { firstOf([42, 99]) >> out }`,
				ast: `(root (type :First (, (parameter :T ? ?)) (>> typeident (fn (parameter ? (data (, (parameter :H ? ?) (parameter :R ? ?))) ?) (next typeident)))) (def :firstOf ? (fn (, (parameter :T ? ?)) (parameter :t typeident ?) typeident (next (. :t 0)))) (main (>> (call :firstOf (data (, 42 99))) :out)))`,
				out: ['42'],
			});
		});

		h(
			'Recursive type definitions with implicit Void termination',
			({ ast }) => {
				ast({
					src: `type Reverse<T> = T >> [H, R] { [Reverse<R>, H] }`,
					ast: `(type :Reverse (, (parameter :T ? ?)) (>> typeident (fn (parameter ? (data (, (parameter :H ? ?) (parameter :R ? ?))) ?) (next (data (, (propdef ? typeident ?) (propdef ? typeident ?)))))))`,
				});
			},
		);

		h('Constraints via unions', ({ rule, compileError }) => {
			rule({
				src: `add = <T: Int32 | Int64>(a: T, b: T): T { a + b }; main { add(3, 4) >> out }`,
				ast: `(root (def :add ? (fn (, (parameter :T typeident ?)) (parameter :a typeident ?) (parameter :b typeident ?) typeident (next (+ :a :b)))) (main (>> (call :add (, 3 4)) :out)))`,
				out: ['7'],
			});
			compileError({
				pre: `numeric = <T: Int32 | Float64>(x: T): T { x }`,
				src: `main { numeric('hi') >> out }`,
				expected: 'does not satisfy constraint',
			});
		});

		h('Compile errors', ({ compileError }) => {
			compileError({
				pre: `type Box<T> = [T, T]`,
				src: `b: Box<Int32, String> = [1, 2]`,
				expected: 'type argument',
			});
			compileError({
				pre: `type Pair<T, U> = [T, U]`,
				src: `p: Pair<Int32> = [42]`,
				expected: 'type argument',
			});
		});
	});

	h('Built-in identifiers', ({ h }) => {
		h('length', ({ expr }) => {
			expr({
				p: '`length` is total and is the canonical basis for emptiness tests: it returns zero for `void`, one for a scalar, the member count for data, and the byte count for `String`.',
				src: `length('hello')`,
				ast: `(call :length @intrinsic 'hello')`,
				out: ['5'],
			});
			expr({
				src: `length([1, 2, 3])`,
				ast: `(call :length @intrinsic (data (, 1 2 3)))`,
				out: ['3'],
			});
			expr({
				src: `length(5)`,
				ast: `(call :length @intrinsic 5)`,
				out: ['1'],
			});
			expr({
				src: `length([3])`,
				ast: `(call :length @intrinsic (data 3))`,
				out: ['1'],
			});
			expr({
				src: `length([ 'hi' ])`,
				ast: `(call :length @intrinsic (data 'hi'))`,
				out: ['2'],
			});
			expr({
				src: `length(void)`,
				ast: `(call :length @intrinsic :void)`,
				out: ['0'],
			});
		});
	});

	h('Modules', ({ p, modules }) => {
		p(
			`A module is a single source file; \`export\` marks its public surface. The standard library entry's symbols (\`out\`, \`each\`, …) are in scope unqualified. \`@.seg.seg\` names a local module relative to the importing file; \`@name\` names a library through the entry's \`#importmap\`. \`(a, b) = @…\` binds exports by name (two or more names); \`m = @…\` binds the whole module as a namespace. A library never sees the program's map — its own \`#importmap\` starts a fresh unit, so published libraries carry no dependencies.`,
			({ ast }) => {
				ast({
					src: `export helper = (x: Int32) { x * 2 }`,
					ast: `(def @export :helper ? (fn (parameter :x typeident ?) (next (* :x 2))))`,
				});
			},
		);
		modules({
			p: 'An imported String result can mix interpolation and a literal in union dispatch.',
			files: {
				'/other.gb': `number = (s: String, i:Int32, end:Int32): own Int64 | Uint64 | InvalidRange | NumericOverflow {
	i < end ? Int64(42) : Uint64(0)
};
export roundTrip = (s: String): own String {
	s -> number(0, length(s)) >> Int64 { 'i\${$}' } | Uint64 { 'u\${$}' } | Error { 'failed' }
};`,
				'/main.gb': `m = @.other;
main { m.roundTrip('42') >> out; m.roundTrip('') >> out }`,
			},
			entry: '/main.gb',
			out: ['i42', 'u0'],
		});
		modules({
			p: 'Local modules, by-name destructuring, and namespace binds.',
			files: {
				'/util.gb': `export double = (n: Int32): Int32 { n * 2 };
export triple = (n: Int32): Int32 { n * 3 };`,
				'/geo.gb': `export area = (w: Int32, h: Int32): Int32 { w * h };`,
				'/main.gb': `(double, triple) = @.util;
geo = @.geo;
main { double(21) >> out; triple(7) >> out; 6 -> geo.area(7) >> out }`,
			},
			entry: '/main.gb',
			out: ['42', '21', '42'],
		});
		modules({
			p: 'Namespace calls specialize an imported generic for each buffer element type.',
			files: {
				'/display.gb': `export show = <T>(b: var Buffer<T>): Void { length(b) >> out }`,
				'/main.gb': `m = @.display;
main {
	b = Buffer<Int32>(1);
	m.show(b);
	c = Buffer<Float64>(3);
	m.show(c)
}`,
			},
			entry: '/main.gb',
			out: ['1', '3'],
		});
		modules({
			p: 'unset follows the resource element type through imported generics, recursive calls and pipes.',
			files: {
				'/clear.gb': `export clear = <T>(b: var Buffer<T>, i: Int32): Void {
	i == 0 ? unset(b,i) : clear(b,i - 1)
};
export count = (b: Buffer<Buffer<NativeHandle> >):Int32 { length(b) };`,
				'/main.gb': `(clear,count) = @.clear;
main {
	b = Buffer<Buffer<NativeHandle> >(1);
	set(b,0,Buffer<NativeHandle>(3));
	1 >> { clear(b,$); done };
	b -> unset(0) >> count >> out
}`,
			},
			entry: '/main.gb',
			out: ['1'],
		});
		modules({
			p: 'An imported function can read a private top-level constant.',
			files: {
				'/constants.gb': `privateValue = 42;
export read = (): Int32 { privateValue };`,
				'/main.gb': `#importmap { @fixture = './constants.gb'; }
constantModule = @fixture;
main { constantModule.read() >> out }`,
			},
			entry: '/main.gb',
			out: ['42'],
		});
		modules({
			p: 'A bundled function can read a private top-level constant.',
			bundles: {
				'/vendor/constants.gbm': {
					entry: '/dev/constants.gb',
					files: {
						'/dev/constants.gb': `privateValue = 42;
export read = (): Int32 { privateValue };`,
					},
				},
			},
			files: {
				'/main.gb': `#importmap { @fixture = './vendor/constants.gbm'; }
constantModule = @fixture;
main { constantModule.read() >> out }`,
			},
			entry: '/main.gb',
			out: ['42'],
		});
		modules({
			p: 'Private top-level constants remain isolated between imported modules.',
			files: {
				'/left.gb': `privateValue = 11;
export readLeft = (): Int32 { privateValue };`,
				'/right.gb': `privateValue = 29;
export readRight = (): Int32 { privateValue };`,
				'/main.gb': `leftModule = @.left;
rightModule = @.right;
main { leftModule.readLeft() >> out; rightModule.readRight() >> out }`,
			},
			entry: '/main.gb',
			out: ['11', '29'],
		});
		modules({
			p: 'Private top-level constants are not exposed through module namespaces.',
			files: {
				'/constants.gb': `privateValue = 42;
export read = (): Int32 { privateValue };`,
				'/main.gb': `constantModule = @.constants;
main { constantModule.privateValue >> out }`,
			},
			entry: '/main.gb',
			errors: 'Property "privateValue" does not exist in "constantModule"',
		});
		modules({
			p: 'Modules may export host functions without emitting a Wasm definition.',
			files: {
				'/clock.gb': `export external hostClock: (): Float64;
export value = (): Int32 { 7 };`,
				'/main.gb': `(hostClock, value) = @.clock;
main { value() >> out }`,
			},
			entry: '/main.gb',
			out: ['7'],
		});
		modules({
			p: 'Imported functions preserve exact finite emission signatures.',
			files: {
				'/pair.gb': `export pair = (n: Int32): { Int32, Bool } { next n; next true }; export id = (n: Int32): Int32 { n };`,
				'/main.gb': `pairModule = @.pair; main { pairModule.pair(4) >> out }`,
			},
			entry: '/main.gb',
			out: ['4', 'true'],
		});
		modules({
			p: 'Bundled functions preserve exact finite emission signatures.',
			bundles: {
				'/vendor/pair.gbm': {
					entry: '/dev/pair/lib.gb',
					files: {
						'/dev/pair/lib.gb': `export pair = (n: Int32): { Int32, Int32 } { next n; next n + 1 }; export id = (n: Int32): Int32 { n };`,
					},
				},
			},
			files: {
				'/main.gb': `#importmap { @pair = './vendor/pair.gbm'; }
(pair, id) = @pair;
main { pair(4) >> out }`,
			},
			entry: '/main.gb',
			out: ['4', '5'],
		});
		modules({
			p: 'A library resolves through the entry\u2019s `#importmap`, uses its own local modules, and its `main`-free exports fuse into the one program wasm.',
			files: {
				'/vendor/math/lib.gb': `(sq, cb) = @.impl;
export square = (n: Int32): Int32 { sq(n) };
export cube = (n: Int32): Int32 { cb(n) };`,
				'/vendor/math/impl.gb': `export sq = (n: Int32): Int32 { n * n };
export cb = (n: Int32): Int32 { n * n * n };`,
				'/main.gb': `#importmap { @math = './vendor/math/lib.gb'; }
(square, cube) = @math;
main { square(6) >> out; cube(3) >> out }`,
			},
			entry: '/main.gb',
			out: ['36', '27'],
		});
		modules({
			p: 'A `.gbm` bundle seals a library\u2019s closure — elaborated, post-check ASTs plus per-module hashes; the map accepts it interchangeably with a directory, and consumers assemble it without re-parsing or re-checking. Two bundles embedding an identical module dedupe by closure hash at assembly.',
			bundles: {
				'/vendor/a.gbm': {
					entry: '/dev/a/lib.gb',
					files: {
						'/dev/a/lib.gb': `(base, basex) = @.shared;
export ten = (n: Int32): Int32 { base(n) };`,
						'/dev/a/shared.gb': `export base = (n: Int32): Int32 { n * 10 };
export basex = (n: Int32): Int32 { n };`,
					},
				},
				'/vendor/b.gbm': {
					entry: '/dev/b/lib.gb',
					files: {
						'/dev/b/lib.gb': `(base, basex) = @.shared;
export eleven = (n: Int32): Int32 { base(n) + n };`,
						'/dev/b/shared.gb': `export base = (n: Int32): Int32 { n * 10 };
export basex = (n: Int32): Int32 { n };`,
					},
				},
			},
			files: {
				'/main.gb': `#importmap {
	@a = './vendor/a.gbm';
	@b = './vendor/b.gbm';
}
a = @a;
b = @b;
main { a.ten(4) >> out; b.eleven(4) >> out }`,
			},
			entry: '/main.gb',
			out: ['40', '44'],
		});
		modules({
			p: 'UTF-8 construction and checked String slices retain recoverable errors across bundle boundaries.',
			bundles: {
				'/text.gbm': {
					entry: '/text.gb',
					files: { '/text.gb': `export decode = (b:Buffer<Uint8>): own String | InvalidUtf8 { String(b) };
export part = (s:String,i:Int32): own String | InvalidRange { slice(s,i,length(s)) };` },
				},
			},
			files: { '/main.gb': `#importmap { @text = './text.gbm'; }
(decode,part) = @text;
main {
	b=Buffer<Uint8>(1); set(b,0,Uint8(65));
	decode(b) >> String { $ >> out } | InvalidUtf8 { 'bad' >> out };
	part('é',1) >> String { $ >> out } | InvalidRange { 'range' >> out }
}` },
			entry: '/main.gb',
			out: ['A','range'],
		});
		modules({
			p: 'Bundled functions can read String bytes through the built-in get overload.',
			bundles: {
				'/bytes.gbm': {
					entry: '/bytes.gb',
					files: { '/bytes.gb': 'export byte = <T>(s:T,i:Int32): Uint8 { get(s,i) };' },
				},
			},
			files: { '/main.gb': `#importmap { @bytes = './bytes.gbm'; }
(byte) = @bytes;
main { byte('é',1) >> out }` },
			entry: '/main.gb',
			out: ['169'],
		});
		modules({
			p: 'Bundled signatures preserve specialized Buffer element types.',
			bundles: {
				'/vendor/buffer.gbm': {
					entry: '/dev/buffer.gb',
					files: {
						'/dev/buffer.gb': `export first = (b: Buffer<Int32>): Int32 { get(b, 0) };`,
					},
				},
			},
			files: {
				'/main.gb': `#importmap { @buffer = './vendor/buffer.gbm'; }
(first) = @buffer;
main { b = Buffer<Int32>(1); set(b, 0, 7); first(b) >> out }`,
			},
			entry: '/main.gb',
			out: ['7'],
		});
		modules({
			p: 'A destructure pattern binds exported values and exported types by the same name rule — the program writes signatures against a library\u2019s nominal types.',
			files: {
				'/items.gb': `export type Item = Error & [ id: Int32 ];
export mk = (n: Int32): Item { [ id = n ] };`,
				'/main.gb': `(Item, mk) = @.items;
report = (i: Item): Int32 { i.id };
main { report(mk(7)) >> out }`,
			},
			entry: '/main.gb',
			out: ['7'],
		});
		modules({
			p: 'A bound module namespace qualifies its exported nominal types.',
			files: {
				'/items.gb': `export type Item = Error & [ id: Int32 ];
export mk = (n: Int32): Item { [ id = n ] };`,
				'/main.gb': `items = @.items;
report = (i: items.Item): Int32 { i.id };
main { report(items.mk(7)) >> out }`,
			},
			entry: '/main.gb',
			out: ['7'],
		});
		modules({
			p: 'A mapped module reference qualifies its exported nominal types directly.',
			files: {
				'/items.gb': `export type Item = Error & [ id: Int32 ];
export mk = (n: Int32): Item { [ id = n ] };`,
				'/main.gb': `#importmap { @items = './items.gb'; }
report = (i: @items.Item): Int32 { i.id };
main { report(@items.mk(7)) >> out }`,
			},
			entry: '/main.gb',
			out: ['7'],
		});
		modules({
			p: 'Closure-hash dedup unifies identical vendored modules across bundles: a value produced against one copy\u2019s nominal type is accepted by the other\u2019s typed consumer, because both copies became one module.',
			bundles: {
				'/vendor/a.gbm': {
					entry: '/dev/a/lib.gb',
					files: {
						'/dev/a/lib.gb': `(Item, mk) = @.shared;
export produce = (n: Int32): Item { mk(n) };
export producex = (n: Int32): Int32 { n };`,
						'/dev/a/shared.gb': `export type Item = Error & [ id: Int32 ];
export mk = (n: Int32): Item { [ id = n ] };
export idOf = (i: Item): Int32 { i.id };`,
					},
				},
				'/vendor/b.gbm': {
					entry: '/dev/b/lib.gb',
					files: {
						'/dev/b/lib.gb': `(Item, idOf) = @.shared;
export consume = (i: Item): Int32 { idOf(i) + 100 };
export consumex = (n: Int32): Int32 { n };`,
						'/dev/b/shared.gb': `export type Item = Error & [ id: Int32 ];
export mk = (n: Int32): Item { [ id = n ] };
export idOf = (i: Item): Int32 { i.id };`,
					},
				},
			},
			files: {
				'/main.gb': `#importmap { @liba = './vendor/a.gbm'; @libb = './vendor/b.gbm'; }
(produce, producex) = @liba;
(consume, consumex) = @libb;
main { consume(produce(7)) >> out }`,
			},
			entry: '/main.gb',
			out: ['107'],
		});
		modules({
			p: 'An error constructed in a module carries its file in the origin frame; single-file programs omit it.',
			files: {
				'/items.gb': `export type Missing = Error & [ what: String ];
export find = (n: Int32): Int32 | Missing { n > 0 ? n : [ what = 'thing' ] };`,
				'/main.gb': `(Missing, find) = @.items;
main { find(0) >> Int32 { 'ok' } | Error { String($) } >> out }`,
			},
			entry: '/main.gb',
			out: ['Missing at find:2 (items.gb)'],
		});
		modules({
			p: 'Import cycles are an error.',
			files: {
				'/a.gb': `(b1, bx) = @.b; export a1 = (n: Int32): Int32 { n };
export ax = (n: Int32): Int32 { n };`,
				'/b.gb': `(a1, ax) = @.a; export b1 = (n: Int32): Int32 { n };
export bx = (n: Int32): Int32 { n };`,
				'/main.gb': `(a1, ax) = @.a;
main { }`,
			},
			entry: '/main.gb',
			errors: 'import cycle',
		});
		modules({
			p: 'A module cannot declare `main` — it belongs to the program entry.',
			files: {
				'/lib.gb': `export f = (n: Int32): Int32 { n }; main { }`,
				'/main.gb': `(f, g) = @.lib;
main { }`,
			},
			entry: '/main.gb',
			errors: 'cannot declare `main`',
		});
		modules({
			p: 'Imported-module diagnostics retain the primary parser error and module location.',
			files: {
				'/lib.gb': `export bad = (value: var): Int32 { value };
export good = (): Int32 { 1 };`,
				'/main.gb': `(good) = @.lib;
main { good() >> out }`,
			},
			entry: '/main.gb',
			errors: 'module "/lib.gb" line 1: Expected type expression',
		});
		modules({
			p: 'An unmapped library name says exactly what to add.',
			files: {
				'/main.gb': `(a, b) = @nope;
main { }`,
			},
			entry: '/main.gb',
			errors: 'not in the import map',
		});
		modules({
			p: 'A single-name destructure `(a) = @…` binds that one export — same rule as `(a, b) = @…`; a module-ref RHS is what distinguishes it from a grouped assignment.',
			files: {
				'/lib.gb': `export foo = (): Int32 { 42 };
export bar = (): Int32 { 7 };`,
				'/main.gb': `(foo) = @.lib;
main { foo() >> out }`,
			},
			entry: '/main.gb',
			out: ['42'],
		});
		modules({
			files: {
				'/lib.gb': `export foo = (): Int32 { 42 };
export bar = (): Int32 { 7 };`,
				'/main.gb': `(bar) = @.lib;
main { bar() >> out }`,
			},
			entry: '/main.gb',
			out: ['7'],
		});
		modules({
			p: 'The single-name form binds an exported type too.',
			files: {
				'/lib.gb': `export type Pt = [ x: Int32 ];
export mk = (n: Int32): Pt { [ x = n ] };`,
				'/main.gb': `(Pt) = @.lib;
(mk) = @.lib;
report = (p: Pt): Int32 { p.x };
main { report(mk(9)) >> out }`,
			},
			entry: '/main.gb',
			out: ['9'],
		});
	});

	h('Statement separators', ({ rule, ast, compileError }) => {
		ast({
			src: `a = 1; b = 2;`,
			ast: '(def :a ? 1) (def :b ? 2)',
		});
		rule({
			src: `helper = (x: Int32) { x + 1 }; main { helper(1) >> out }`,
			ast: '(root (def :helper ? (fn (parameter :x typeident ?) (next (+ :x 1)))) (main (>> (call :helper 1) :out)))',
			out: ['2'],
		});
		compileError({
			src: `count = 1; main { count >> out };`,
			expected: '";" is not allowed after',
		});
		compileError({
			src: `a = 1 b = 2`,
			expected: 'Expected ";"',
		});
		ast({
			src: `a = 1;`,
			ast: '(def :a ? 1)',
		});
		rule({
			p: '`;` separates statements and the trailing `;` is optional — a single statement, or the last statement in a block, may carry one or omit it.',
			src: `main { x = 5; x >> out }`,
			ast: '(root (main (def :x ? 5) (>> :x :out)))',
			out: ['5'],
		});
	});

	h('Statements', ({ h }) => {
		h('loop', ({ rule, compileError }) => {
			rule({
				p: '`loop` is the single infinite emitter and yields `0, 1, 2, …`. `break` stops the nearest pipe chain, while `done` ends the nearest statement-body function.',
				src: `until = (n: Int32) { loop >> { $ >= n ? break : $ } }; main { until(3) >> out }`,
				ast: '(root (def :until ? (fn (parameter :n typeident ?) (next (>> loop (fn (next (? (>= $ :n) break $))))))) (main (>> (call :until 3) :out)))',
				out: ['0', '1', '2'],
			});
			compileError({
				src: `main { 0 >> loop >> (counter: Int32) { counter + 1 } }`,
				expected:
					'`loop` is valid only as a pipe source; use tail recursion for loop-carried state',
			});
		});

		h('break', ({ compileError }) => {
			compileError({
				src: `main { break }`,
				expected: '`break` outside pipe stage',
			});
			compileError({
				src: `f = (): Int32 { break }; main { f() >> out }`,
				expected: '`break` outside pipe stage',
			});
		});
	});

	h('Test blocks', ({ ast, compileError, rule, testBlock }) => {
		compileError({
			src: `main { ok(true) }`,
			expected: 'Identifier not defined',
		});
		ast({
			src: `#test { 5 == 5 } target = (): Int32 { 5 }`,
			ast: `(test (== 5 5)) (def :target ? (fn typeident (next 5)))`,
		});
		rule({
			src: `#test { ok(true) } export dbl = (n: Int32): Int32 { n * 2 }; main { dbl(5) >> out }`,
			ast: `(root (test (call :ok :true)) (def @export :dbl ? (fn (parameter :n typeident ?) typeident (next (* :n 2)))) (main (>> (call :dbl 5) :out)))`,
			out: ['10'],
		});
		compileError({
			src: `#test { missingHelper(1) } target = (): Int32 { 1 }`,
			expected: 'Identifier not defined',
		});
		compileError({
			src: `#test { missingHelper(1) } target = (): Int32 { 1 }`,
			expected: 'Identifier not defined',
			testMode: true,
		});
		compileError({
			src: `#test { ok(true) } main { }`,
			expected: 'must immediately precede a function definition',
		});
		compileError({
			src: `#test { ok(true) } helper = (n: Int32): Int32 { n + 1 }; main { }`,
			expected: 'declared but never used',
		});
		testBlock({
			src: `#test { ok(5 == 5) } export target = (): Int32 { 5 }`,
			out: [],
		});
		testBlock({
			src: `#test { ok(5 == 6) } export target = (): Int32 { 5 }`,
			out: ['assertion failed'],
		});
		testBlock({
			src: `#test { equal(5, 5); equal(1, 2); equal(3, 3); } export target = (): Int32 { 5 }`,
			out: ['1 != 2'],
		});
		testBlock({
			src: "export hi = (): String { '${Char(72)}${Char(105)}' }; #test { equal(hi(), 'Hi') } export target = (): Int32 { 5 };",
			out: [],
		});
		testBlock({
			src: `#test { actual = target(); equal(actual, 5) } export target = (): Int32 { 5 }`,
			out: [],
		});
	});

	h('Ownership', ({ expr, compileError, rule, p }) => {
		p(
			`Ownership belongs to bindings and crosses function boundaries explicitly. A plain parameter \`x: T\` is shared access, \`x: var T\` is exclusive mutable access for the call, and \`x: own T\` moves the value from caller to callee. A plain heap result \`: T\` is borrowed, while \`: own T\` moves ownership to the caller. Every binding identity is immutable; an owned local can be passed to a \`var T\` parameter without a local annotation, and a local \`var\` annotation never upgrades a shared alias. Mutable capability cannot be returned. Copy values (\`Int32\`, \`Float64\`, \`Bool\`, \`Char\`, and static literals) keep their ordinary copy behavior through every mode, so generic contracts such as \`value: own T\` work for both Copy and heap-owning substitutions.

			 \`next\` preserves its input mode: it copies a Copy value, propagates a shared borrow, or moves an owned value. It never upgrades a borrow into an owner. An \`own T\` result therefore accepts only owned or Copy emissions, and a plain heap \`T\` result accepts only borrowed or static emissions; every branch and emission of that result must agree. When result annotations are omitted, type and ownership mode are inferred locally under the same rules.

			 Borrow provenance is part of the function type, not source syntax: a function that emits a borrowed parameter or an element reached through it records that parameter as an origin. Alternative branches may add multiple origins. The summary is serialized with libraries and propagated at calls, so checking never depends on callee names or whole-program call sites. A derived borrow remains valid only while all of its possible owners remain live. Borrow lifetimes end at last use; a temporary passed to a borrow-returning call is retained by the caller until the last derived borrow dies.

			 Binding an owner creates the owner; binding an existing heap name creates a shared alias with the same provenance. An owner cannot move or drop while a shared alias remains live. Passing one owner to two consuming arguments in the same call is rejected. At a control-flow join a value is unavailable if any continuing branch moved it, and borrow origins are the union of the continuing branches.

			 Records and collections own their heap fields and elements. Embedding an owned value moves it to the container; the old name becomes a shared borrow of that container-owned value and becomes invalid when the container moves. A borrowed value cannot be embedded. Element reads produce Copy values for Copy elements and shared borrows tied to the collection for heap elements. Removing a heap element must transfer ownership by consuming the collection and returning both owners.

			 Contracts compose uniformly through generics and recursion: \`set(a: var Buffer<T>, index: Int32, value: own T)\` mutates without moving the Buffer and returns Void; \`push(a: own Array<T>, value: own T): own Array<T>\` consumes and returns the Array ownership thread; \`get(a: Array<T>, index: Int32): T\` borrows an element; and \`take(a: own Array<T>, index: Int32): own [Array<T>, T]\` returns two owners. Recursive calls obey these declared modes, including tail re-passes, without ownership inference from their call sites.

			 Raw host calls are the unsafe lifetime boundary. Plain exported heap parameters borrow host-held module-memory values, and \`own\` parameters transfer such values so the host must not reuse them. Borrowed results retain their recorded host-input origins. Owned heap results are rejected until the host ABI exposes typed destruction; Copy results cross directly. Inside GB, the checker enforces the same contracts on exported functions as on every other call.`,
			({ rule }) => {
				rule({
					src: `id = (s: String): String { s };
main { t = 'q\${1}'; length(id(t)) + length(t) >> out }`,
					ast: `(root (def :id ? (fn (parameter :s typeident ?) typeident (next :s))) (main (def :t ? (interp 1)) (>> (+ (call :length @intrinsic (call :id :t)) (call :length @intrinsic :t)) :out)))`,
					out: ['4'],
				});
			},
		);
		rule({
			p: 'Drop glue: an owned heap value not moved out is freed at its block’s exit, so repeated allocation runs in constant memory (the free list is reused).',
			src: `step = (t: String): Int32 { s = 'xxxxxxxx\${t}yyyyyyyy'; next length(s) };
spin = (n: Int32, acc: Int32): Int32 { n == 0 ? acc : spin(n - 1, acc + step('zzzz')) };
main { spin(50000, 0) >> out }`,
			ast: `(root (def :step ? (fn (parameter :t typeident ?) typeident (def :s ? (interp :t)) (next (call :length @intrinsic :s)))) (def :spin ? (fn (parameter :n typeident ?) (parameter :acc typeident ?) typeident (next (? (== :n 0) :acc (call :spin (, (- :n 1) (+ :acc (call :step 'zzzz')))))))) (main (>> (call :spin (, 50000 0)) :out)))`,
			out: ['1000000'],
			maxPages: 3,
		});
		rule({
			p: 'Expression temporaries — unbound results whose freshness is structural (an interp, a conversion, a call whose every return path is fresh-or-static) — are freed at their consumption point, so formatting in a loop runs in constant memory.',
			src: `spin = (n: Int32, acc: Int32): Int32 { n == 0 ? acc : spin(n - 1, acc + length('v\${n}')) };
main { spin(50000, 0) >> out }`,
			ast: `(root (def :spin ? (fn (parameter :n typeident ?) (parameter :acc typeident ?) typeident (next (? (== :n 0) :acc (call :spin (, (- :n 1) (+ :acc (call :length @intrinsic (interp :n))))))))) (main (>> (call :spin (, 50000 0)) :out)))`,
			out: ['288894'],
			maxPages: 3,
		});
		rule({
			p: 'A binding of an owned call result becomes its owner and frees it at block exit unless it moves again.',
			src: `mkpad = (n: Int32): own String { s = 'p\${n}xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'; next s };
probe = (n: Int32): Int32 { b = mkpad(n); next length(b) };
churn = (n: Int32, acc: Int32): Int32 { n == 0 ? acc : churn(n - 1, acc + probe(n)) };
main { churn(50000, 0) >> out }`,
			ast: `(root (def :mkpad ? (fn (parameter :n typeident ?) typeident (def :s ? (interp :n)) (next :s))) (def :probe ? (fn (parameter :n typeident ?) typeident (def :b ? (call :mkpad :n)) (next (call :length @intrinsic :b)))) (def :churn ? (fn (parameter :n typeident ?) (parameter :acc typeident ?) typeident (next (? (== :n 0) :acc (call :churn (, (- :n 1) (+ :acc (call :probe :n)))))))) (main (>> (call :churn (, 50000 0)) :out)))`,
			out: ['1888894'],
			maxPages: 3,
		});
		rule({
			p: 'Error values, union payloads (branched on the live member\u2019s tag), and record literals are dropped like every owned value — error frees include the trace chain, so debug builds also run flat.',
			debug: true,
			src: `type Miss = Error & [ id: Int32 ];
lookup = (n: Int32): own Int32 | Miss { n > 0 ? n : [ id = n ] };
step = (n: Int32): Int32 { r = lookup(n - 50000); next r >> Int32 { $ } | Miss { 0 } };
spin = (n: Int32, acc: Int32): Int32 { n == 0 ? acc : spin(n - 1, acc + step(n)) };
main { spin(100000, 0) >> out }`,
			ast: `(root (type :Miss (& typeident (data (propdef :id typeident ?)))) (def :lookup ? (fn (parameter :n typeident ?) typeident (next (? (> :n 0) :n (data (propdef :id ? :n)))))) (def :step ? (fn (parameter :n typeident ?) typeident (def :r ? (call :lookup (- :n 50000))) (next (>> :r (| (fn (parameter ? typeident ?) (next $)) (fn (parameter ? typeident ?) (next 0))))))) (def :spin ? (fn (parameter :n typeident ?) (parameter :acc typeident ?) typeident (next (? (== :n 0) :acc (call :spin (, (- :n 1) (+ :acc (call :step :n)))))))) (main (>> (call :spin (, 100000 0)) :out)))`,
			out: ['1250025000'],
			maxPages: 3,
		});
		compileError({
			p: '`var` grants mutable access to a value but never makes its binding reassignable.',
			src: `main { s: var = 'a\${1}'; s = 'b'; s >> out }`,
			expected: 'Cannot reassign binding',
		});
		rule({
			p: 'Embedding an owned local in a labeled record member moves it — the record owns its members and dropping it frees them too (nested inline records included); the source name stays readable, as a borrow, until the record itself moves.',
			src: `step = (n: Int32): Int32 { m = 'x\${n}'; r = [ msg = m, id = n ]; next length(m) + r.id - n };
spin = (n: Int32, acc: Int32): Int32 { n == 0 ? acc : spin(n - 1, acc + step(n)) };
main { spin(100000, 0) >> out }`,
			ast: `(root (def :step ? (fn (parameter :n typeident ?) typeident (def :m ? (interp :n)) (def :r ? (data (, (propdef :msg ? :m) (propdef :id ? :n)))) (next (- (+ (call :length @intrinsic :m) (. :r :id)) :n)))) (def :spin ? (fn (parameter :n typeident ?) (parameter :acc typeident ?) typeident (next (? (== :n 0) :acc (call :spin (, (- :n 1) (+ :acc (call :step :n)))))))) (main (>> (call :spin (, 100000 0)) :out)))`,
			out: ['588895'],
			maxPages: 3,
		});
		compileError({
			src: `gen = (n: Int32) { m = 'x\${n}'; r = [ msg = m ]; next r; next [ msg = 'y\${length(m)}' ] };
main { gen(3) >> each >> out }`,
			expected: 'moved with',
		});
		compileError({
			src: `main { m = 'x\${1}'; r = [ a = m, b = m ]; length(r.a) >> out }`,
			expected: 'embedded twice',
		});
		compileError({
			src: `main { a = 'x\${1}'; b = a; r = [ msg = b ]; r.msg >> out }`,
			expected: 'cannot embed borrowed',
		});
		rule({
			p: 'A fresh value passed to a borrowing parameter remains caller-owned and is freed after its last derived borrow. A tail call demotes to a plain call when caller-owned temporaries must be released; self-recursion can retain a loop backedge when ownership is re-passed.',
			src: `use = (s: String): Int32 { length(s) };
step = (n: Int32): Int32 { use('x\${n}') };
spin = (n: Int32, acc: Int32): Int32 { n == 0 ? acc : spin(n - 1, acc + step(n)) };
main { spin(100000, 0) >> out }`,
			ast: `(root (def :use ? (fn (parameter :s typeident ?) typeident (next (call :length @intrinsic :s)))) (def :step ? (fn (parameter :n typeident ?) typeident (next (call :use (interp :n))))) (def :spin ? (fn (parameter :n typeident ?) (parameter :acc typeident ?) typeident (next (? (== :n 0) :acc (call :spin (, (- :n 1) (+ :acc (call :step :n)))))))) (main (>> (call :spin (, 100000 0)) :out)))`,
			out: ['588895'],
			maxPages: 3,
		});
		rule({
			p: 'A bound borrowed result retains its fresh argument owners until the result’s last use. Emitting a borrow whose recorded owner dies in the current block is rejected.',
			src: `pick = (a: String, b: String, k: Int32): String { k > 0 ? a : b };
step = (n: Int32): Int32 { r = pick('x\${n}', 'y', n); next length(r) };
spin = (n: Int32, acc: Int32): Int32 { n == 0 ? acc : spin(n - 1, acc + step(n)) };
main { spin(100000, 0) >> out }`,
			ast: `(root (def :pick ? (fn (parameter :a typeident ?) (parameter :b typeident ?) (parameter :k typeident ?) typeident (next (? (> :k 0) :a :b)))) (def :step ? (fn (parameter :n typeident ?) typeident (def :r ? (call :pick (, (interp :n) 'y' :n))) (next (call :length @intrinsic :r)))) (def :spin ? (fn (parameter :n typeident ?) (parameter :acc typeident ?) typeident (next (? (== :n 0) :acc (call :spin (, (- :n 1) (+ :acc (call :step :n)))))))) (main (>> (call :spin (, 100000 0)) :out)))`,
			out: ['588895'],
			maxPages: 3,
		});
		compileError({
			src: `f = (): String { a = 'x\${1}'; b = a; next b };
main { f() >> out }`,
			expected: 'dies with this block',
		});
		rule({
			p: 'An `own` recursive accumulator is an explicit ownership thread: each iteration frees or moves the previous accumulator, and a tail re-pass moves it into the next loop iteration.',
			src: `build = (n: Int32, acc: own String): own String { n == 0 ? acc : build(n - 1, '\${acc}x') };
main { length(build(200000, '')) >> out }`,
			ast: `(root (def :build ? (fn (parameter :n typeident ?) (parameter :acc typeident ?) typeident (next (? (== :n 0) :acc (call :build (, (- :n 1) (interp :acc))))))) (main (>> (call :length @intrinsic (call :build (, 200000 ''))) :out)))`,
			out: ['200000'],
			maxPages: 16,
		});
		rule({
			p: 'Tail recursion frees bound values created by each iteration before transferring control, so recursive loops run flat.',
			src: `spin = (i: Int32, total: Int32): Int32 {
	m = 'x\${i}';
	next i >= 50000 ? total : spin(i + 1, total + length(m) - length(m) + 4)
};
main { spin(0, 0) >> out }`,
			ast: `(root (def :spin ? (fn (parameter :i typeident ?) (parameter :total typeident ?) typeident (def :m ? (interp :i)) (next (? (>= :i 50000) :total (call :spin (, (+ :i 1) (+ (- (+ :total (call :length @intrinsic :m)) (call :length @intrinsic :m)) 4))))))) (main (>> (call :spin (, 0 0)) :out)))`,
			out: ['200000'],
			maxPages: 3,
		});
		rule({
			p: 'An owned value emitted through an `own` result moves to the receiver and is not freed by its creating block.',
			src: `mk = (n: Int32): own String { s = 'm\${n}'; next s };
main { a = mk(1); b = mk(2); a >> out; b >> out; }`,
			ast: `(root (def :mk ? (fn (parameter :n typeident ?) typeident (def :s ? (interp :n)) (next :s))) (main (def :a ? (call :mk 1)) (def :b ? (call :mk 2)) (>> :a :out) (>> :b :out)))`,
			out: ['m1', 'm2'],
		});
		rule({
			p: 'A callee never frees what it borrows — the owner’s value stays valid after the call.',
			src: `peek = (s: String): Int32 { length(s) };
main { t = 'q\${1}'; peek(t) >> out; peek(t) >> out; t >> out; }`,
			ast: `(root (def :peek ? (fn (parameter :s typeident ?) typeident (next (call :length @intrinsic :s)))) (main (def :t ? (interp 1)) (>> (call :peek :t) :out) (>> (call :peek :t) :out) (>> :t :out)))`,
			out: ['2', '2', 'q1'],
		});
		rule({
			p: '`own` function contracts consume heap arguments and return ownership without callee-name rules.',
			src: `consume = <T>(value: own T): Int32 { length(value) };
make = (n: Int32): own String { 'v\${n}' };
main { consume(make(1)) >> out }`,
			ast: `(root (def :consume ? (fn (, (parameter :T ? ?)) (parameter :value typeident ?) typeident (next (call :length @intrinsic :value)))) (def :make ? (fn (parameter :n typeident ?) typeident (next (interp :n)))) (main (>> (call :consume (call :make 1)) :out)))`,
			out: ['2'],
		});
		compileError({
			src: `consume = (value: own String): Int32 { length(value) };
main { value = 'v\${1}'; consume(value) >> out; length(value) >> out }`,
			expected: 'used after move',
		});
		compileError({
			src: `consume = (value: own String): Int32 { length(value) };
relay = (value: String): Int32 { consume(value) };
main { relay('v') >> out }`,
			expected: 'cannot move borrowed',
		});
		compileError({
			src: `invalid = (value: String): own String { value };
main { invalid('v') >> out }`,
			expected: 'emits a borrowed value',
		});
		compileError({
			src: `join = (left: own String, right: own String): Int32 { length(left) + length(right) };
main { value = 'v\${1}'; join(value, value) >> out }`,
			expected: 'conflicting ownership slots',
		});
		expr({
			p: 'Scalars (`Int32`, `Float64`, `Bool`, `Char`) and interned string literals are copied, not owned — they may be rebound and read any number of times.',
			pre: 'a = 5; b = a',
			src: 'a + b',
			ast: '(+ :a :b)',
			out: ['10'],
		});
		expr({
			p: 'A heap value (a computed `String`, a data block, …) is owned by the block that creates it and freed at that block’s exit, with its owned fields. Reading it — a field access, `length`, or a plain parameter — borrows it; ownership leaves only through `next` to an `own` result, an `own` parameter, or embedding.',
			pre: 'twice = (s: String): Int32 { length(s) + length(s) }',
			src: "twice('hi')",
			ast: "(call :twice 'hi')",
			out: ['4'],
		});
		expr({
			p: '`next` of a borrowed value — a plain parameter, alias, or heap element — propagates the borrow and its owner provenance, never a move. It may be emitted repeatedly while the owner remains live, which makes `triple(x){x,x,x}` and `filter` expressible.',
			pre: 'triple = (s: String) { next s; next s; next s }',
			src: "triple('hi')",
			ast: "(call :triple 'hi')",
			out: ['hi', 'hi', 'hi'],
		});
		compileError({
			p: '`next` of a value owned here moves it through an `own` result; the block no longer owns it, so later use is an error. Emitting an owned value twice would require an explicit copy operation.',
			src: "g = () { s = '${Char(65)}'; next s; next s }; main { g() >> out }",
			expected: 'used after move',
		});
		compileError({
			src: `type Pair = { String, own String }; main { pair = (s: String): Pair { next s; next s }; pair('x') >> out }`,
			expected: 'declares an `own` result but emits a borrowed value',
		});
		expr({
			p: 'A binding never transfers ownership: `b = a` borrows, so both names read one value that is freed once. Ownership transfers only when `next` crosses an `own` result, an argument crosses an `own` parameter, or a value is embedded in an owning field; none of these implicitly clones.',
			pre: "dup = (): Int32 { s = '${Char(65)}'; b = s; next length(b) + length(s) }",
			src: 'dup()',
			ast: '(call :dup ?)',
			out: ['2'],
		});
		compileError({
			p: 'A binding that is never read is rejected as unused.',
			src: "main { s = 'hi'; b = s }",
			expected: 'never used',
		});
	});

	h('Diagnostics', ({ diagnostics }) => {
		const invalidParameter =
			'bad = (value: var): Int32 { value }; main { missing >> out }';
		diagnostics({
			p: 'Invalid declarations recover at the next statement and preserve independent diagnostics.',
			src: invalidParameter,
			expected: [
				{
					message: 'Expected type expression',
					start: invalidParameter.indexOf('):'),
					end: invalidParameter.indexOf('):') + 1,
				},
				{
					message: 'Identifier not defined',
					start: invalidParameter.indexOf('missing'),
					end: invalidParameter.indexOf('missing') + 7,
				},
			],
		});
		const invalidField = 'type Bad = [value: own String]; main { }';
		diagnostics({
			src: invalidField,
			expected: [
				{
					message:
						'`own` is valid only on function parameters and results',
					start: invalidField.indexOf('own'),
					end: invalidField.indexOf('own') + 3,
				},
			],
		});
		const badArgument =
			'id = (n: Int32): Int32 { n }; main { id(true) >> out }';
		diagnostics({
			src: badArgument,
			expected: [
				{
					message:
						'Argument of type "Bool" is not assignable to parameter of type "Int32".',
					start: badArgument.lastIndexOf('id('),
					end: badArgument.lastIndexOf('id(') + 8,
				},
			],
		});
		const moved =
			'consume = (s: own String) { done }; main { a = String(1); consume(a); length(a) >> out }';
		diagnostics({
			src: moved,
			expected: [
				{
					message:
						'"a" used after move into `own` parameter "s" of "consume" at line 1, column 67',
					start: moved.lastIndexOf('a)'),
					end: moved.lastIndexOf('a)') + 1,
				},
			],
		});
	});
});

function highlightSource(value: string) {
	return { id: {}, version: 1, length: value.length, read: (start: number, end: number) => value.slice(start, end), text: () => value };
}

function drain<Node, Result>(iterator: Generator<Node, Result>) {
	const tokens: Node[] = [];
	for (;;) {
		const next = iterator.next();
		if (next.done) return { tokens, checkpoint: next.value };
		tokens.push(next.value);
	}
}
