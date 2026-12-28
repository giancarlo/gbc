declare class TextDecoder {
	constructor(label?: string, options?: { ignoreBOM: boolean; fatal: boolean });
	decode(input: Uint8Array): string;
}
declare const performance: {
	now(): number;
};
interface WasmModule {
	readonly bytes?: never;
}
export interface WasmMemory {
	readonly buffer: ArrayBufferLike;
}
export type WasmValue = number | bigint;
export type WasmExportFunction<
	Args extends WasmValue[] = WasmValue[],
	Result extends WasmValue | void = WasmValue | void,
> = (...args: Args) => Result;
export type WasmExports = Record<
	string,
	WasmMemory | WasmExportFunction
>;
export interface WasmInstance<Exports extends WasmExports = WasmExports> {
	readonly exports: Exports & {
		memory: WasmMemory;
		main?: () => void;
	};
}

export interface TypedBufferViewConstructor<View extends ArrayBufferView> {
	readonly BYTES_PER_ELEMENT: number;
	new (
		buffer: ArrayBufferLike,
		byteOffset: number,
		length: number,
	): View;
}
declare const WebAssembly: {
	Module: {
		new (bytes: Uint8Array): WasmModule;
		imports(module: WasmModule): { module: string; name: string; kind: string }[];
		exports(module: WasmModule): { name: string; kind: string }[];
	};
	Instance: new (
		module: WasmModule,
		imports: Record<string, Record<string, unknown>>,
	) => WasmInstance;
};

/**
 * The host runtime for compiled gb modules: the `env` imports the compiler
 * emits (`out_buffer`, `ftoa`), memory binding, and `main`
 * invocation. Each `out` emission arrives as one `write` call.
 */
export interface RunResult {
	completed: boolean;
	/** Memory size in 64KB pages after `main` returned. */
	pages: number;
	/** Code passed to `runtime.exit`; 0 when `main` ran to completion. */
	exitCode: number;
}

export function bufferView<View extends ArrayBufferView>(
	instance: WasmInstance,
	pointer: number,
	View: TypedBufferViewConstructor<View>,
): View {
	const buffer = instance.exports.memory.buffer;
	if (
		!Number.isInteger(pointer) ||
		pointer < 0 ||
		pointer + 8 > buffer.byteLength
	)
		throw new RangeError('Invalid GB buffer pointer');
	const length = new DataView(buffer, pointer, 4).getUint32(0, true);
	const byteOffset = pointer + 8;
	const elementSize = View.BYTES_PER_ELEMENT;
	if (byteOffset % elementSize !== 0)
		throw new RangeError('Invalid GB buffer alignment');
	if (byteOffset + length * elementSize > buffer.byteLength)
		throw new RangeError('Invalid GB buffer length');
	return new View(buffer, byteOffset, length);
}
/** `runtime.exit(code)` unwinds wasm by throwing through the host. */
class ExitSignal {
	constructor(readonly code: number) {}
}

export interface ByteStreams {
	readFile?(path: string, bytes: Uint8Array): number;
	writeFile?(path: string, bytes: Uint8Array): number;
	random?(bytes: Uint8Array): number;
	stdin?(bytes: Uint8Array): number;
	stdout?(bytes: Uint8Array): number;
	stderr?(bytes: Uint8Array): number;
}

export interface HostOptions extends ByteStreams {
	args?: readonly string[];
	env?(name: string): string | undefined;
}

const unsupported = -1;
const invalidRange = -2;
const ioError = -3;
const notFound = -4;

function transferSize(name: keyof ByteStreams, capacity: number, length: number) {
	return name === 'stdin' || name === 'readFile' ? capacity : length;
}

function validCount(count: number, size: number): boolean {
	return Number.isInteger(count) && count >= 0 && count <= size;
}

function transferAll(transfer: (bytes: Uint8Array) => number, bytes: Uint8Array): number {
	let offset = 0;
	const size = bytes.length;
	try {
		while (offset < size) {
			const count = transfer(bytes.subarray(offset));
			if (!count || !validCount(count, size - offset)) return ioError;
			offset += count;
		}
		return offset;
	} catch {
		return ioError;
	}
}

function readClock(clock: 'wall' | 'monotonic'): number {
	try {
		const source = clock === 'wall' ? globalThis.Date : typeof performance === 'undefined' ? undefined : performance;
		if (typeof source?.now !== 'function') return unsupported;
		const ms = source.now();
		return Number.isFinite(ms) && ms >= 0 ? ms : ioError;
	} catch {
		return ioError;
	}
}

function hostEnvironment(bound: { memory?: WasmMemory }, write: (chunk: string) => void, streams: HostOptions = {}) {
	function region(pointer: number, data = pointer + 8, string = false) {
		const memory = bound.memory?.buffer;
		if (!memory || !Number.isInteger(pointer) || !Number.isInteger(data) ||
			pointer < 0 || pointer % 4 || data < pointer + 8 || data > memory.byteLength) return;
		const header = new DataView(memory, pointer, 8);
		const length = header.getUint32(0, true);
		const capacity = string ? length : header.getUint32(4, true);
		if (length > capacity || capacity > memory.byteLength - data || capacity > 0x7fffffff) return;
		return { memory, header, length, capacity, data };
	}

	let encoder: TextEncoder | undefined;
	function lookup(index: number | undefined, name: number, pointer: number, nameData?: number, data?: number) {
		const output = region(pointer, data);
		if (!output) return invalidRange;
		try {
			let value: string | undefined;
			if (index !== undefined) {
				const args = streams.args;
				if (!args) return unsupported;
				if (index < 0 || index >= args.length) return invalidRange;
				value = args[index];
			} else {
				if (!streams.env) return unsupported;
				const input = region(name, nameData, true);
				if (!input?.length) return invalidRange;
				const key = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
					.decode(new Uint8Array(input.memory, input.data, input.length));
				if (key.includes('\0') || key.includes('=')) return invalidRange;
				value = streams.env(key);
				if (value === undefined) return notFound;
			}
			if (typeof value !== 'string' || output.memory !== bound.memory?.buffer) return ioError;
			const bytes = (encoder ??= new TextEncoder()).encode(value);
			if (bytes.length > 0x7fffffff - 8) return ioError;
			if (output.capacity) {
				if (output.capacity !== bytes.length || output.length !== bytes.length) return ioError;
				new Uint8Array(output.memory, output.data, bytes.length).set(bytes);
			}
			return bytes.length;
		} catch {
			return ioError;
		}
	}

	function transfer(name: keyof ByteStreams, pointer: number, payload?: number, path = ''): number {
		const buffer = region(pointer, payload);
		if (!buffer) return invalidRange;
		const { memory, header, length, capacity, data } = buffer;
		const size = transferSize(name, capacity, length);
		const file = name === 'readFile' || name === 'writeFile';
		if (!size && !file) return 0;
		try {
			const provider = file ? streams[name]?.bind(streams, path) : streams[name];
			if (!provider) return unsupported;
			const view = new Uint8Array(memory, data, size);
			if (name === 'stdout' || name === 'stderr') return transferAll(provider, view.slice());
			const bytes = name === 'writeFile' ? view.slice() : new Uint8Array(size);
			const count = name === 'random' ? transferAll(provider, bytes) : provider(bytes);
			if (memory !== bound.memory?.buffer) return ioError;
			if (name === 'writeFile') return count === size ? count : ioError;
			if (file && count === invalidRange) return invalidRange;
			if (!validCount(count, size)) return ioError;
			view.set(bytes.subarray(0, count));
			header.setUint32(0, count, true);
			return count;
		} catch {
			return ioError;
		}
	}

	function file(name: 'readFile' | 'writeFile') {
		return (pointer: number, bytes: number, source?: number, data?: number) => {
			const path = region(pointer, source, true);
			if (!path) return invalidRange;
			try {
				const raw = new Uint8Array(path.memory, path.data, path.length);
				if (raw.includes(0)) return invalidRange;
				return transfer(name, bytes, data, new TextDecoder('utf-8', { ignoreBOM: true, fatal: true }).decode(raw));
			} catch {
				return ioError;
			}
		};
	}

	return {
		readFileHost: file('readFile'),
		writeFileHost: file('writeFile'),
		randomHost: (pointer: number, data?: number) => transfer('random', pointer, data),
		argumentCountHost() {
			try {
				const count = streams.args?.length;
				if (count === undefined) return unsupported;
				return validCount(count, (0x7fffffff - 8) / 4) ? count : ioError;
			} catch {
				return ioError;
			}
		},
		argumentHost: (index: number, pointer: number, data?: number) => lookup(index, 0, pointer, undefined, data),
		environmentHost: (name: number, pointer: number, nameData?: number, data?: number) =>
			lookup(undefined, name, pointer, nameData, data),
		stdinHost: (pointer: number, data?: number) => transfer('stdin', pointer, data),
		stdoutHost: (pointer: number, data?: number) => transfer('stdout', pointer, data),
		stderrHost: (pointer: number, data?: number) => transfer('stderr', pointer, data),
		monotonicMilliseconds: () => readClock('monotonic'),
		wallHost: () => readClock('wall'),
		out_buffer(ptr: number, len: number) {
			if (!bound.memory) throw new Error('memory not bound');
			const buf = new Uint8Array(bound.memory.buffer);
			if (ptr < 0 || len < 0 || len > buf.length - ptr) throw new RangeError('Invalid output range');
			if (streams.stdout) {
				if (transferAll(streams.stdout, buf.slice(ptr, ptr + len)) === ioError)
					throw new Error('Failed to write to stdout');
			} else write(new TextDecoder().decode(buf.subarray(ptr, ptr + len)));
		},
		exitHost(code: number) {
			throw new ExitSignal(code | 0);
		},
		ftoa(f: number, ptr: number, max: number): number {
			if (!bound.memory) throw new Error('memory not bound');
			const s = String(f);
			const n = Math.min(s.length, max);
			const buf = new Uint8Array(bound.memory.buffer);
			for (let i = 0; i < n; i++) buf[ptr + i] = s.charCodeAt(i) & 0xff;
			return n;
		},
	};
}

export function validateWasmProgram(bytes: Uint8Array): void {
	const module = new WebAssembly.Module(bytes);
	const env = hostEnvironment({}, () => {});
	for (const entry of WebAssembly.Module.imports(module)) {
		if (entry.module !== 'env' || entry.kind !== 'function' || !Object.hasOwn(env, entry.name))
			throw new Error(`Unsupported WebAssembly import: ${entry.module}.${entry.name}`);
	}
	const exports = WebAssembly.Module.exports(module);
	if (!exports.some(entry => entry.name === 'main' && entry.kind === 'function') ||
		!exports.some(entry => entry.name === 'memory' && entry.kind === 'memory'))
		throw new Error('Linked WebAssembly program must export main and memory');
}

export function instantiateWasm(
	bytes: Uint8Array,
	write: (chunk: string) => void = () => {},
	streams?: HostOptions,
): WasmInstance {
	const bound: { memory?: WasmMemory } = {};
	const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {
		env: hostEnvironment(bound, write, streams),
	});
	const memory = instance.exports.memory;
	bound.memory = memory;
	return instance;
}

export function runWasm(
	bytes: Uint8Array,
	write: (chunk: string) => void = () => {},
	streams?: HostOptions,
): RunResult {
	const instance = instantiateWasm(bytes, write, streams);
	const memory = instance.exports.memory;
	if (!instance.exports.main)
		throw new Error(
			'module has no `main` export — built as a library? (its exports are host-callable instead)',
		);
	let exitCode: number | undefined;
	try {
		instance.exports.main();
	} catch (e) {
		if (e instanceof ExitSignal) exitCode = e.code;
		else throw e;
	}
	return { pages: memory.buffer.byteLength / 65536, completed: exitCode === undefined, exitCode: exitCode ?? 0 };
}
