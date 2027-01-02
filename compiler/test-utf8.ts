const invalid = [
	[128], [191], [192,128], [193,191], [224,159,191], [240,143,191,191],
	[237,160,128], [237,191,191], [244,144,128,128], [245,128,128,128], [255],
	[194], [226,130], [240,159,153], [194,65], [226,130,65], [240,159,153,65],
];

const invalidCalls = invalid.map((bytes, index) => {
	const b = 'b' + index;
	return [`${b} = Buffer<Uint8>(${bytes.length});`,
		...bytes.map((v,i) => `set(${b},${i},Uint8(${v}));`), `checkBad(${b});`].join('\n');
});

export const utf8Cases = `
checkBad = (b: Buffer<Uint8>): Void {
	(validUtf8(b) ? 'accepted' : '') >> out;
	String(b) >> String { 'replaced' >> out } | InvalidUtf8 { '!' >> out }
};
decode = <T>(b: T): own String | InvalidUtf8 { String(b) };
copy = (s: String): own String | InvalidUtf8 {
	b = Buffer<Uint8>(length(s));
	loop >> (i: Int32) { i >= length(s) ? break; set(b,i,get(s,i)) };
	validUtf8(b) >> out;
	r = decode(b);
	loop >> (i: Int32) { i >= length(b) ? break; set(b,i,Uint8(255)) };
	next r
};
roundTrip = (s: String): Void {
	copy(s) >> String { ($ == s) >> out } | InvalidUtf8 { 'bad' >> out }
};
part = <T>(s: T, i: Int32, j: Int32): own String | InvalidRange { slice(s,i,j) };
span = (s: String, i: Int32, j: Int32): Void {
	part(s,i,j) >> String { '<' >> out; $ >> out; '>' >> out } | InvalidRange { 'R' >> out }
};
main {
	${invalidCalls.join('\n')}
	roundTrip('');
	bytes = push(Array<Uint8>(8),Uint8(66));
	validUtf8(bytes) >> out;
	String(bytes) >> String { $ >> out } | InvalidUtf8 { 'bad' >> out };
	x = Buffer<Uint8>(1); set(x,0,Uint8(65));
	String(b=x) >> String { $ >> out } | InvalidUtf8 { 'bad' >> out };
	x -> String() >> String { $ >> out } | InvalidUtf8 { 'bad' >> out };
	roundTrip('\\u{feff}a\\00é€🙂\\u{80}\\u{7ff}\\u{800}\\u{d7ff}\\u{e000}\\u{ffff}\\u{10000}\\u{10ffff}');
	span('aé🙂z',1,7); span('é',2,2); span('',0,0);
	span('é',1,1); span('é',0,1); span('é',1,2);
	span('é',2,0); span('é',-1,2); span('é',0,3);
	['é',0,2] >> slice >> String { $ >> out } | InvalidRange { 'bad' >> out };
	b = Buffer<Int32>(2); set(b,0,1); set(b,1,2); slice(b,-1,3) >> out
}`;
export const utf8Expected = '!'.repeat(invalid.length) + 'truetruetrueBAAtruetrue<é🙂><><>RRRRRRé12';

const samples = ['abcdefgh','aé🙂z'].flatMap(pattern =>
	[128,1024,8192].map(size => ({
		kind: pattern === 'abcdefgh' ? 'ASCII' : 'mixed',
		size, iterations: 1048576 / size, input: pattern.repeat(size / 8),
	})));

export const utf8Benchmark = `
convert = (b: Buffer<Uint8>): Int32 {
	String(b) >> String { length($) } | InvalidUtf8 { -1 }
};
scanText = (s: String, i: Int32, end: Int32, total: Int32): Int32 {
	i == end ? total : scanText(s,i + 1,end,total + Int32(get(s,i)))
};
bench = (s: String, count: Int32): Void {
	b = Buffer<Uint8>(length(s));
	loop >> (i: Int32) { i >= length(s) ? break; set(b,i,get(s,i)) };
	'v' >> out;
	loop >> (i: Int32) { i >= count ? break; !validUtf8(b) ? '!' >> out };
	'c' >> out;
	loop >> (i: Int32) { i >= count ? break; convert(b) != length(s) ? '!' >> out };
	's' >> out;
	loop >> (i: Int32) { i >= count ? break; scanText(s,1,length(s)-1,0) <= 0 ? '!' >> out };
	'e' >> out
};
main { ${samples.map(({input,iterations}) => `bench('${input}',${iterations})`).join('; ')} }`;

export function reportUtf8(target: string, measurements: number[][], check: (ok: boolean, message: string) => void) {
	const operations = ['validate', 'construct', 'scan'];
	if (measurements.length !== samples.length * operations.length) throw new Error('Missing UTF-8 measurements');
	for (const sample of samples) for (const op of operations) {
		const [ms, allocations] = measurements.shift() ?? [];
		if (!ms || ms < 0) throw new Error(`${target} ${op}: invalid sample duration`);
		const bytes = sample.size - (op === 'scan' ? 2 : 0);
		const rate = bytes * sample.iterations * 1000 / ms / 1048576;
		check(allocations === (op === 'construct' ? sample.iterations : 0),
			`${target} ${sample.kind} ${op} ${bytes} B x ${sample.iterations}: ${rate.toFixed(1)} MiB/s, ${allocations} allocations`);
	}
}
