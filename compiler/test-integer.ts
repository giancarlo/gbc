export const iterations = 20000;
export const literals = ['0x_f', '0b_1', '127', '-2_147_483_648', '0xFFFF_FFFF', '0b1010_0110',
	'18_446_744_073_709_551_615', '-0x8000000000000000', '0b' + '1'.repeat(64)];

export const integerBenchmark = `check = (s: String, end: Int32, wanted: Uint64): Bool {
	parseInteger(s, 1, end) >> Int64 { Uint64($) == wanted } | Uint64 { $ == wanted } | Error { false }
};
repeat = (s: String, end: Int32, wanted: Uint64, n: Int32): Bool {
	n == 0 ? true : check(s, end, wanted) ? repeat(s, end, wanted, n - 1) : false
};
main {
	${literals.map(token => {
		const expected = BigInt.asUintN(64, (token.startsWith('-') ? -1n : 1n) * BigInt(token.replaceAll('_', '').replace('-', '')));
		const args = `'(${token})', ${token.length + 1}, ${expected < 1n << 63n ? `Uint64(${expected})` : expected}`;
		return `repeat(${args}, 100) >> out; '<' >> out; repeat(${args}, ${iterations}) >> { '>' >> out; next $ } >> out`;
	}).join(';\n\t')}
}`;

export function integerCases() {
	const calls: string[] = [];
	let expected = '';
	function add(token: string, result: string, start = 2, end = start + token.length) {
		calls.push(`cases.show('é${token}!', ${start}, ${end})`);
		expected += (/^[iu]/.test(result) ? result[0] + result : result) + ';';
	}
	const high = 1n << 63n;
	for (const [base, prefix] of [[2, '0b'], [10, ''], [16, '0x'], [2, '0b_'], [16, '0x_']] as const) {
		for (const n of [-high - 1n, -high, -high + 1n, -1n, 0n, 1n, 9007199254740993n,
			high - 1n, high, high + 1n, 2n * high - 1n, 2n * high]) {
			const digits = (n < 0 ? -n : n).toString(base);
			const result = n < -high || n >= 2n * high ? 'overflow' : (n >= high ? 'u' : 'i') + n;
			add((n < 0 ? '-' : '') + prefix + digits.split('').join('_'), result);
		}
	}
	for (const bad of ['', '-', '+1', ' 1', '1 ', '0X1', '0B1', '0x', '-0b', '0b2', '0xg', '_1',
		'1__2', '1_', '-_1', '0x_', '-0b_', '0x__f', '0b__1', '0x_f_', '0b_1_', '0x_g', '0b_2',
		'0x_10000000000000000_', '1.0', '1e2', '12!', '١', '18446744073709551616_']) add(bad, 'bad');
	add('0x_f', 'i15');
	add('0b_1', 'i1');
	add('1\\u{0}2', 'bad', 2, 5);
	add('0xAa_Ff', 'i43775');
	add('-0', 'i0');
	add('0_'.repeat(10000) + '7', 'i7');
	add('9'.repeat(20000), 'overflow');
	add('9'.repeat(20000) + '!', 'bad');
	for (const [start, end] of [[-1, 0], [3, 2], [0, 5], [0, 2147483647]]) add('1', 'range', start, end);
	add('42', 'i42');
	const cases = `export read = <T>(s: T, n: Int32): Int64 {
	n > 0 ? read(s, n - 1) : (parseInteger(s, 0, length(s)) >> Int64 { $ } | Uint64 { Int64(-2) } | Error { Int64(-1) })
};
roundTrip = (s: String) {
	parseInteger(s, 0, length(s)) >> Int64 { 'i' >> out; $ >> out } | Uint64 { 'u' >> out; $ >> out } | Error { 'failed' >> out }
};
export show = (s: String, start: Int32, end: Int32) {
	s -> parseInteger(start, end) >> Int64 { 'i' >> out; roundTrip(String($)) } | Uint64 { 'u' >> out; roundTrip(String($)) }
		| InvalidRange { 'range' >> out } | InvalidInteger { 'bad' >> out } | NumericOverflow { 'overflow' >> out };
	';' >> out
};`;
	expected += '15;1;42';
	const main = `cases = @.cases; main { ${calls.join('; ')}; 0x_f >> out; ';' >> out; 0b_1 >> out; ';' >> out; cases.read('42', 3) >> out }`;
	return { expected, sys: {
		readFile: (path: string) => path.endsWith('cases.gb') ? cases : main,
		readBytes: () => new Uint8Array(),
	} };
}
