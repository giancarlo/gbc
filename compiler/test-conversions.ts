export function conversionCases(debug: boolean, imported: boolean) {
	const file = imported ? 'cases.gb' : 'main.gb';
	const functions: string[] = [], calls: string[] = [];
	let expected = '';
	for (const source of ['Float32', 'Float64']) for (const prefix of ['Int', 'Uint']) for (const width of [8, 16, 32, 64]) {
		const target = prefix + width;
		const name = `convert${source}${target}`;
		const line = functions.length + 1;
		const limit = 2n ** BigInt(width - (prefix === 'Int' ? 1 : 0));
		const origin = `origin($).file >> out; origin($).fn >> out; next origin($).line == ${line}`;
		const location = file + name;
		functions.push(
			`${name} = (value: ${source}): ${target} | NumericOverflow | OutOfMemory { ${target}(value) };`,
			`check${name} = (value: ${source}): Void { ${name}(value) >>`,
			`	${target} { $ == ${target}(1) ? 'one' : 'bad' } |`,
			`	NumericOverflow { ${origin} ? $.operation : 'bad' } |`,
			`	OutOfMemory { ${origin} ? 'oom' : 'bad' } >> out };`,
		);
		function run(value: bigint, fault: number, output: string, attempts = fault) {
			calls.push(`'${'ABC'[fault]}' >> out; check${name}(${source}(${value}.0)); '!' >> out`);
			expected += `${output}!${attempts}`;
		}
		function normal() {
			run(1n, 0, 'one');
			run(limit, 0, `${location}${target} conversion`, debug ? 2 : 1);
		}
		normal();
		for (const fault of debug ? [1, 1, 2, 2] : [1, 1])
			run(limit, fault, location + 'oom');
		normal();
	}
	const cases = `${functions.join('\n')}\nexport run = (): Void { ${calls.join('; ')} };`;
	const main = `${imported ? 'cases = @.cases;' : cases}
type Live = [ text: String ];
main { live: Live = [ text = 'live' ]; ${imported ? 'cases.' : ''}run(); live.text >> out }`;
	return { expected: expected + 'live', sys: {
		readFile: (path: string) => path.endsWith('cases.gb') ? cases : main,
		readBytes: () => new Uint8Array(),
	} };
}
