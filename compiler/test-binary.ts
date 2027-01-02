export function binaryCases() {
	const steps = ['b = Buffer<Uint8>(24)'];
	let expected = '';
	function show(expr: string, value: string | number | bigint) {
		steps.push(`${expr} >> out`, "';' >> out");
		expected += value + ';';
	}
	const byte = (i: number, n: number) => steps.push(`set(b,${i},Uint8(${n}))`);
	const uint = (n: bigint) => n < 1n << 63n ? `Uint64(${n})` : String(n);
	function checkBytes(i: number, bytes: number[]) {
		bytes.forEach((n, j) => show(`get(b,${i + j})`, n));
	}

	show('bits(Float32(-0.0))', 2 ** 31);
	show('bits(-0.0)', 1n << 63n);
	show('Float64(Uint64(7)) == 7.0', 'true');
	byte(0, 77);
	byte(12, 88);
	show('@binary.writeByte(b,1,Uint8(255))', 2);
	show('@binary.writeVarint(b,2,Uint64(300))', 4);
	show('@binary.writeFloat64(b,4,-1.25)', 12);
	checkBytes(0, [77, 255, 172, 2, 0, 0, 0, 0, 0, 0, 244, 191, 88]);
	show('@binary.readByte(b,1)', 255);
	show('@binary.readVarint(b,2)', 300);
	show('@binary.readFloat64(b,4)', '-1.25');
	for (const raw of [0n, 1n, 1n << 63n, 0x7ff0000000000000n, 0xfff0000000000000n, 0x7ff8000000001234n, 0x7ff0000000000001n]) {
		show(`@binary.writeFloat64(b,3,bits(${uint(raw)}))`, 11);
		checkBytes(3, Array.from({ length: 8 }, (_, j) => Number(raw >> BigInt(j * 8) & 255n)));
		show('(@binary.readFloat64(b,3) >> Float64 { bits($) } | Error { Uint64(42) })', raw);
	}
	for (const n of [0n, 127n, 128n, 16383n, 16384n, (1n << 53n) - 1n, 1n << 63n, (1n << 64n) - 1n]) {
		const bytes = [];
		let x = n;
		while (x >= 128n) {
			bytes.push(Number(x & 127n) + 128);
			x >>= 7n;
		}
		bytes.push(Number(x));
		const i = 24 - bytes.length;
		show(`@binary.varintSize(${uint(n)})`, bytes.length);
		show(`@binary.writeVarint(b,${i},${uint(n)})`, 24);
		checkBytes(i, bytes);
		show(`@binary.readVarint(b,${i})`, n);
	}
	for (const [field, value, end] of [['Byte', 'Uint8(1)', 24], ['Float64', '1.0', 17], ['Varint', 'Uint64(300)', 23]] as const) {
		for (const i of [-1, 2147483647, end]) {
			show(`(@binary.write${field}(b,${i},${value}) >> InvalidRange { 1 } | InsufficientSpace { 2 } | Int32 { 0 })`, i === end ? 2 : 1);
			const offset = i === end && field === 'Varint' ? 24 : i;
			show(`read${field}(b,${offset})`, i === end ? 2 : 1);
		}
	}
	checkBytes(14, [...Array<number>(9).fill(255), 1]);
	byte(23, 128);
	show('readVarint(b,23)', 2);
	byte(23, 0);
	show('readVarint(b,22)', 3);
	show('readVarint(b,14)', 3);
	for (const last of [2, 128, 255]) {
		byte(23, last);
		show('readVarint(b,14)', 4);
	}
	show('@binary.writeVarint(b,22,Uint64(300))', 24);
	show('@binary.readVarint(b,22)', 300);
	const source = `readVarint = (b: Buffer<Uint8>, i: Int32): Int32 {
		@binary.readVarint(b,i) >> InvalidRange { 1 } | TruncatedInput { 2 } | InvalidVarint { 3 } | NumericOverflow { 4 } | Uint64 { 0 }
	};
	readByte = (b: Buffer<Uint8>, i: Int32): Int32 {
		@binary.readByte(b,i) >> InvalidRange { 1 } | TruncatedInput { 2 } | Uint8 { 0 }
	};
	readFloat64 = (b: Buffer<Uint8>, i: Int32): Int32 {
		@binary.readFloat64(b,i) >> InvalidRange { 1 } | TruncatedInput { 2 } | Float64 { 0 }
	};
	main { ${steps.join(';\n')} }`;
	return { source, expected };
}

const fields = [
	['Byte', 'Uint8', 'Uint8(k & 255)', '1'],
	['Varint', 'Uint64', 'Uint64(k * 129)', '@binary.varintSize(x)'],
	['Float64', 'Float64', 'Float64(k)', '8'],
] as const;
export const binaryLabels = fields.flatMap(([field]) => ['write' + field, 'read' + field]);
export const binaryIterations = 4096 * 64;
export const binaryBenchmark = `
${fields.map(([field, type, value, size]) => `
put${field} = (b: var Buffer<Uint8>, k: Int32): Bool {
	i = k * 10 + 1;
	x = ${value};
	next @binary.write${field}(b,i,x) >> Int32 { $ == i + ${size} } | Error { false }
};
write${field} = (b: var Buffer<Uint8>, n: Int32): Bool {
	n == 0 ? true : put${field}(b,n & 4095) ? write${field}(b,n - 1) : false
};
check${field} = (b: Buffer<Uint8>, k: Int32): Bool {
	@binary.read${field}(b,k * 10 + 1) >> ${type} { $ == ${value} } | Error { false }
};
read${field} = (b: Buffer<Uint8>, n: Int32): Bool {
	n == 0 ? true : check${field}(b,n & 4095) ? read${field}(b,n - 1) : false
};`).join('\n')}
main {
	b = Buffer<Uint8>(40961);
	${binaryLabels.map(name => `${name}(b,4096) >> out; '<' >> out;
	${name}(b,${binaryIterations}) >> { '>' >> out; next $ } >> out`).join(';\n')}
}`;
