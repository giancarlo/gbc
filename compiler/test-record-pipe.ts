export const slotOwners = `type Item = [name:String, id:Int32];
type Row = [n:Int32, item:Item];
make = (i:Int32): own Row { [n=i, item=[name='key\${i}',id=i]] };
move = <T>(b:var Slots<T>,i:Int32):own T { extract(b,i) };
exercise = ():Void {
 a=Slots<Row>(17); b=Slots<Row>(11);
 set(a,16,make(1)); set(a,8,make(2)); set(a,16,make(3));
 get(a,16).item.name >> out;
 x=move(a,16); set(a,9,x);
 occupied(a,16) >> out;
 set(b,10,extract(a,9)); set(a,9,make(4));
 unset(a,8); unset(a,8);
 get(b,10).item.name >> out;
 get(a,9).item.name >> out
};
main { exercise() }
`;

export function recordPipeCases(direct = false) {
	const pair = `
type Pair<T> = [x:Array<Array<T> >,y:Array<Int32>];`;
	const stage = `
growPair = <T>(x:own Array<Array<T> >,y:own Array<Int32>):own Pair<T> {
	Pair<T>([x=transfer(x,Array<Array<T> >(16)),y=transfer(y,Array<Int32>(16))])
};
`;
	const grow = pair + stage;
	const concrete = pair + stage.replace('= <T>', '=').replaceAll('<T>', '<String>');
	const definitions = grow + `expand = <T>(m:own Pair<T>):own Pair<T> { b=m >> growPair; next b };
`;
	const x = "push(Array<Array<String> >(1),push(Array<String>(1),'abc${1}'))";
	const reuse = `
	c=push(Array<Array<String> >(1),push(Array<String>(1),'def\${2}'));
	get(get(c,0),0) >> out;
	get(get(b.x,0),0) >> out`;
	const expand = (call: string, prelude = definitions) => ({
		source: prelude +
			`main { a=Pair<String>([x=${x},y=Array<Int32>(1)]); b=${call}; ${reuse} }`,
		expected: 'def2abc1',
	});
	const mixed = (extra: string, output: string) => ({
		source: pair + `
read = (x:Array<Array<String> >,y:Array<Int32>):Void { get(get(x,0),0) >> out; get(y,0) >> out };
mixed = (y:Array<Int32>,x:own Array<Array<String> >${extra}):Void {
	z=transfer(x,Array<Array<String> >(16));
	${output}get(y,0) >> out; get(get(z,0),0) >> out
};
main {
	a=Pair<String>([x=${x},y=push(Array<Int32>(1),7)]);
	a >> read; get(a.y,0) >> out; a >> mixed
}`, expected: output ? 'abc17787abc1' : 'abc1777abc1',
	});
	const forwarded = (helper: string, value: string) => ({
		source: mixed('', '').source.replace('a=Pair<String>([x=', 'a=[x=').replace('7)]);', '7)];')
			.replace('main {', helper + '; main {').replace('a >> mixed', value + ' >> mixed'),
		expected: 'abc17777abc1',
	});
	const choose = (n: number) => ({
		source: pair + `
choose = (x:own Array<Array<String> >,y:Array<Int32>):Void { get(get(x,0),0) >> out; get(y,0) >> out };
main {
	a=Pair<String>([x=${x},y=push(Array<Int32>(1),7)]);
	b=Pair<String>([x=${x},y=push(Array<Int32>(1),8)]);
	(get(a.y,0)==${n} ? a : b) >> choose
}`, expected: n === 7 ? 'abc17' : 'abc18',
	});
	return [
		expand('expand(a)'),
		expand('expand(expand(expand(expand(expand(a)))))'),
		expand('a >> growPair', grow),
		expand('a >> growPair >> growPair', grow),
		expand('a >> growPair >> growPair', concrete),
		{ source: concrete + `
read = (x:Array<Array<String> >,y:Array<Int32>):Void { get(get(x,0),0) >> out; get(y,0) >> out };
main { a=Pair<String>([x=${x},y=push(Array<Int32>(1),7)]); a >> growPair >> read }`, expected: 'abc17' },
		...[concrete, concrete.replace('y:own Array<Int32>)', 'y:own Array<Int32>,n:Int32=16)').replaceAll('(16)', '(n)')].map(prelude => ({ source: prelude + `
takePair = (m:own Pair<String>):Void { get(get(m.x,0),0) >> out; get(m.y,0) >> out };
main { a=Pair<String>([x=${x},y=push(Array<Int32>(1),7)]); a >> growPair >> takePair }`, expected: 'abc17' })),
		{ source: grow + `main { b=growPair(${x},Array<Int32>(1)); ${reuse} }`, expected: 'def2abc1' },
		{ source: pair + `
selectRight = (x:own Array<Array<String> >,y:own Array<Int32>):own Array<Int32> { get(get(x,0),0) >> out; next y };
main { a=Pair<String>([x=${x},y=push(Array<Int32>(1),7)]); a >> selectRight >> length >> out }`, expected: 'abc11' },
		{ source: pair + `
selectRight = (x:own Array<Array<String> >,y:own Array<Int32>):own Array<Int32> { get(get(x,0),0) >> out; next y };
main { xs=${x}; ys=push(Array<Int32>(1),7); [x=xs,y=ys] >> selectRight >> length >> out }`, expected: 'abc11' },
		{ source: pair + `
selectRight = (x:own Array<Array<String> >,y:own Array<Int32>):own Array<Int32> { get(get(x,0),0) >> out; next y };
finish = (x:own Array<Int32>,n:Int32=1):Void { get(x,0) >> out; n >> out };
main { a=Pair<String>([x=${x},y=push(Array<Int32>(1),7)]); a >> selectRight >> finish }`, expected: 'abc171' },
		{ source: pair + `
mixed = (y:Array<Int32>,x:own Array<Array<String> >):Void {
	z=transfer(x,Array<Array<String> >(16)); get(y,0) >> out; get(get(z,0),0) >> out
};
main { xs=${x}; ys=push(Array<Int32>(1),7); Pair<String>([x=xs,y=ys]) >> mixed }`, expected: '7abc1' },
		choose(7), choose(8),
		...(direct ? [{ source: `
type Pair = [x:Int32,y:Int32];
pass = (p:own Pair):own Pair { p };
read = (p:Pair):Int32 { p.x };
main { [x=42,y=7] >> pass >> read >> out }`, expected: '42' }] : []),
		...['(emit(7) ?? a)', 'v=emit(7) ?? a; v'].map(value => ({
			source: `
emit = (n:Int32):Void { n >> out };
read = (x:Array<Array<String> >,y:Array<Int32>):Void { get(get(x,0),0) >> out; get(y,0) >> out };
main { a=[x=${x},y=push(Array<Int32>(1),7)]; ${value} >> read }`,
			expected: '7abc17',
		})),
		forwarded('emit = (n:Int32):Void { n >> out }', '(emit(7) ?? a)'),
		forwarded('show = (p:Pair<String>):Void { get(p.y,0) >> out }', '(a -> show())'),
		mixed(',n:Int32=8', 'n >> out; '),
		mixed('', ''),
	];
}
