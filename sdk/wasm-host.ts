declare class TextDecoder {
	constructor(label?: string, options?: { ignoreBOM: boolean; fatal: boolean });
	decode(input: Uint8Array): string;
}
declare class TextEncoder {
	encode(value: string): Uint8Array;
}

export const WASM_HOST_STATUS = {
	unsupported: -1,
	invalidRange: -2,
	ioError: -3,
	notFound: -4,
} as const;

type HostError = (typeof WASM_HOST_STATUS)[keyof typeof WASM_HOST_STATUS];

export function createWasmTransfers(bound: { memory?: { readonly buffer: ArrayBufferLike } }) {
	const { invalidRange, ioError } = WASM_HOST_STATUS;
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

	function readString(pointer: number, data?: number) {
		const input = region(pointer, data, true);
		if (!input) return invalidRange;
		try {
			return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
				.decode(new Uint8Array(input.memory, input.data, input.length));
		} catch {
			return ioError;
		}
	}

	let encoder: TextEncoder | undefined;
	function writeString(pointer: number, data: number | undefined, resolve: () => string | HostError) {
		const output = region(pointer, data);
		if (!output) return invalidRange;
		try {
			const value = resolve();
			if (typeof value !== 'string') return value;
			if (output.memory !== bound.memory?.buffer) return ioError;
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

	return { region, readString, writeString };
}
