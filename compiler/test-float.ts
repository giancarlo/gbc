function raw(x: number) {
	const view = new DataView(new ArrayBuffer(8));
	view.setFloat64(0, x);
	return view.getBigUint64(0);
}

export const floatIterations = 1000;
export const floatTokens = ['1.25', '3e2', '2.2250738585072014e-308', '1.7976931348623157e308'];
export const floatAllocations = [0, 0, 2, 2];
export const floatBenchmark = `repeat = (s: String, wanted: Uint64, n: Int32): Bool {
	n == 0 ? true : (Float64(s) >> Float64 { bits($) == wanted } | Error { false })
		? repeat(s,wanted,n - 1) : false
};
main {
	${floatTokens.map(token => {
		const args = `'${token}',Uint64(${raw(Number(token))})`;
		return `repeat(${args},50) >> out; '<' >> out; repeat(${args},${floatIterations}) >> { '>' >> out; next $ } >> out`;
	}).join(';\n\t')}
}`;

export function floatCases() {
	const calls: string[] = [];
	let expected = '';
	function add(token: string, result?: string) {
		calls.push(`cases.show('${token}')`);
		if (!result) {
			const x = Number(token.replaceAll('_', ''));
			const spelling = Object.is(x, -0) ? '-0.0' : /[e.]/.test(String(x)) ? String(x) : x + '.0';
			result = Number.isFinite(x) ? `${raw(x)}:${spelling}:${raw(x)}` : 'overflow';
		}
		expected += result + ';';
	}
	const halfway = '1.00000000000000011102230246251565404236316680908203125';
	const halfMin = 5n ** 1075n;
	for (const token of [
		...floatTokens, '1_2.3_4E+0_2', '-0_1e-0_3', '0.0', '-0.0', '-0e+99999999999999',
		'1e21', '1e20', '1e-6', '-1e-7', '0.1', '0.10000000000000002', '3.141592653589793', '1e-22', '1e22', '1.0000000000000002',
		'999999999999999.0', '1000000000000000.0', '9007199254740993.0', '-9007199254740995.0', halfway, halfway + '0'.repeat(10000) + '1',
		'0.' + '0'.repeat(10000) + '1e10001', '1e-99999999999999999', '-1e-324',
		'9'.repeat(800) + 'e-1123', '2.225073858507201e-308', '5e-324', '1.7976931348623158e308', '1.7976931348623159e308',
		'2e308', '-9.99e308', '1e999', '-1e9999999999999999999', '9'.repeat(10000) + '.0',
		...[-1n, 0n, 1n].flatMap(d => [`-${halfMin + d}e-1075`, `${(1n << 1024n) - (1n << 970n) + d}.0`]),
	]) add(token);
	for (const token of ['', '1', '+1.0', '.5', '-.1', '1.', '1.e3', '1..2', '1e', '1e-', '1e++2',
		'1.0e2e3', '1e1.0', '1e_2', '1_e2', '1e+_3', '_2.0', '1_.0', '1._0', '1.0_', '1e3_',
		'1.2__3', '1__0.0', '1e1__0', '1e999!', '1.0 ', ' 1.0', '1.0é', '0x1.0', '1.0\\u{0}',
		'NaN', 'Infinity', 'nan!', '-infinity!', '1e' + '9'.repeat(10000) + '_']) add(token, 'bad');
	for (const [token, x] of [['infinity', Infinity], ['-infinity', -Infinity]] as const)
		add(token, `${raw(x)}:${token}:${raw(x)}`);
	add('nan', 'nan:nan:nan');
	add('42.0');
	const cases = `report = (x: Float64) { x != x ? out('nan') : out(bits(x)) };
export show = (s: String) {
	s -> Float64() >> Float64 {
		report($); ':' >> out; String($) >> out; ':' >> out;
		Float64(String($)) >> Float64 { report($) } | Error { 'failed' >> out }
	} | InvalidFloat { 'bad' >> out } | NumericOverflow { 'overflow' >> out };
	';' >> out
};
export display = (x: Float64) { out(x); ':\${x}:' >> out; x >> out; ';' >> out }; `;
	const main = `cases = @.cases; main {
		${calls.join('; ')};
		cases.display(300.0); cases.display(-0.0); cases.display(nan); cases.display(infinity); cases.display(-infinity);
		Float32(300) >> out
	}`;
	for (const text of ['300.0', '-0.0', 'nan', 'infinity', '-infinity']) expected += [text, text, text].join(':') + ';';
	return { main, cases, expected: expected + '300' };
}
