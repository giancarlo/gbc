declare class TextDecoder {
	constructor(label?: string);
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
	random?(bytes: Uint8Array): number;
	stdin?(bytes: Uint8Array): number;
	stdout?(bytes: Uint8Array): number;
	stderr?(bytes: Uint8Array): number;
}

const unsupported = -1;
const invalidRange = -2;
const ioError = -3;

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

function hostEnvironment(bound: { memory?: WasmMemory }, write: (chunk: string) => void, streams: ByteStreams = {}) {
	function transfer(name: keyof ByteStreams, pointer: number, data = pointer + 8): number {
		const memory = bound.memory?.buffer;
		if (!memory || pointer < 0 || pointer % 4 || data < pointer + 8 || data > memory.byteLength)
			return invalidRange;
		const header = new DataView(memory, pointer, 8);
		const length = header.getUint32(0, true);
		const capacity = header.getUint32(4, true);
		if (length > capacity || capacity > memory.byteLength - data || capacity > 0x7fffffff)
			return invalidRange;
		const size = name === 'stdin' ? capacity : length;
		if (!size) return 0;
		const provider = streams[name];
		if (!provider) return unsupported;
		try {
			const view = new Uint8Array(memory, data, size);
			if (name === 'stdout' || name === 'stderr') return transferAll(provider, view.slice());
			const bytes = new Uint8Array(size);
			const count = name === 'random' ? transferAll(provider, bytes) : provider(bytes);
			if (!validCount(count, size) || memory !== bound.memory?.buffer)
				return ioError;
			view.set(bytes.subarray(0, count));
			header.setUint32(0, count, true);
			return count;
		} catch {
			return ioError;
		}
	}

	return {
		randomHost: (pointer: number, data?: number) => transfer('random', pointer, data),
		stdinHost: (pointer: number, data?: number) => transfer('stdin', pointer, data),
		stdoutHost: (pointer: number, data?: number) => transfer('stdout', pointer, data),
		stderrHost: (pointer: number, data?: number) => transfer('stderr', pointer, data),
		monotonicMilliseconds: () => readClock('monotonic'),
		wallHost: () => readClock('wall'),
		out_buffer(ptr: number, len: number) {
			if (!bound.memory) throw new Error('memory not bound');
			const buf = new Uint8Array(bound.memory.buffer);
			if (ptr < 0 || len < 0 || len > buf.length - ptr) throw new RangeError('Invalid output range');
			if (streams.stdout) transferAll(streams.stdout, buf.slice(ptr, ptr + len));
			else write(new TextDecoder().decode(buf.subarray(ptr, ptr + len)));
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
	streams?: ByteStreams,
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
	streams?: ByteStreams,
): RunResult {
	const instance = instantiateWasm(bytes, write, streams);
	const memory = instance.exports.memory;
	if (!instance.exports.main)
		throw new Error(
			'module has no `main` export — built as a library? (its exports are host-callable instead)',
		);
	let exitCode = 0;
	try {
		instance.exports.main();
	} catch (e) {
		if (e instanceof ExitSignal) exitCode = e.code;
		else throw e;
	}
	return { pages: memory.buffer.byteLength / 65536, exitCode };
}
