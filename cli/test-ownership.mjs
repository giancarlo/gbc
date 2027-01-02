import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli/package/index.js', import.meta.url));
const dist = fileURLToPath(new URL('../dist/', import.meta.url));

function probe(name, source, expected) {
	for (const mode of ['wasm', 'native', 'llvm-wasm']) {
		const cwd = mkdtempSync(join(dist, 'ownership-'));
		function run(command, args, status = 0) {
			const result = spawnSync(command, args, { cwd, encoding: 'utf8', timeout: 10000 });
			if (result.error) throw result.error;
			assert.equal(result.status, status, result.stderr || result.signal || undefined);
			return result;
		}
		try {
			writeFileSync(join(cwd, 'probe.gb'), source);
			const flags = mode === 'wasm' ? [] : ['--' + mode];
			const reject = expected instanceof RegExp;
			const build = run(process.execPath, [cli, 'build', ...flags, 'probe.gb'], reject ? 1 : 0);
			if (reject) assert.match(build.stderr, expected);
			else {
				const result = mode === 'native'
					? run(join(cwd, 'probe'), [])
					: run(process.execPath, [cli, 'run', 'probe.wasm']);
				assert.equal(result.stdout, expected);
			}
			console.log('PASS', name, mode);
		} catch (error) {
			console.error('FAIL', name, mode, error.message);
			process.exitCode = 1;
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	}
}

const parameters = 'a:[key:Int32,items:Buffer<NativeHandle>],b:[items:Buffer<NativeHandle>,key:Int32]';
const records = '[key=1,items=Buffer<NativeHandle>(7)],[items=Buffer<NativeHandle>(8),key=2]';
const checkReuse = `
	x = Buffer<Int32>(1); y = Buffer<Int32>(1);
	set(x,0,4); set(y,0,5); get(x,0) >> out; get(y,0) >> out
`;

for (const [condition, trace] of [['i == 0', '1728'], ['i != 0', '2817']]) {
	const read = `r = ${condition} ? a : b; r.key >> out; length(r.items) >> out`;
	for (const live of [false, true]) {
		probe(`view ${condition} / break ${live ? 'with live view' : 'on reentry'}`, `
			views = (${parameters}) {
				loop >> (i:Int32) {
					i >= 2 ? break;
					${read}${live ? '; i == 1 ? break' : ''}
				};
				${checkReuse}
			};
			main { views(${records}) }`, trace + '45');
	}

	probe(`view ${condition} / early return`, `
		visit = (i:Int32,${parameters}) {
			${read};
			i == 1 ? done;
			9 >> out
		};
		views = (${parameters}) {
			loop >> (i:Int32) { i >= 2 ? break; visit(i,a,b) };
			${checkReuse}
		};
		main { views(${records}) }`, trace.slice(0, 2) + '9' + trace.slice(2) + '45');
}

const row = 'type Row = [key:Int32,items:Buffer<NativeHandle>];';

probe('owning call', `${row}
	consume = (r:own Row) { r.key >> out; length(r.items) >> out };
	pick = (flag:Bool) {
		a = [key=1,items=Buffer<NativeHandle>(7)];
		b = [items=Buffer<NativeHandle>(8),key=2];
		consume(flag ? a : b)
	};
	main { pick(true); pick(false) }`, '1728');

probe('conditional transfer', `${row}
	pick = (flag:Bool) {
		a = Buffer<Row>(1); b = Buffer<Row>(1);
		set(a,0,Row([key=1,items=Buffer<NativeHandle>(7)]));
		set(b,0,Row([key=2,items=Buffer<NativeHandle>(8)]));
		x = Array<Row>(1); y = Array<Row>(1);
		rows = transfer(destination = flag ? x : y, source = flag ? a : b);
		get(rows,0).key >> out; length(get(rows,0).items) >> out
	};
	main { pick(true); pick(false) }`, '1728');

probe('stale source', `main {
	b = Buffer<NativeHandle>(1);
	moved = transfer(b,Array<NativeHandle>(1));
	length(b) >> out; length(moved) >> out
}`, /NativeHandle used after move/);

const mixedSet = 'extend set <T>(a:own [T,Int32],k:Int32,v:own T):own [T,Int32] { a };';

probe('owned and mutable set', `${mixedSet}
	main {
		m = set([1,2],0,4); m.0 >> out;
		b = Buffer<Int32>(1); set(b,0,7); get(b,0) >> out
	}`, '17');

probe('owned set rejects a borrowed tuple', `${mixedSet}
	export bad = (a:[Buffer<NativeHandle>,Int32]) {
		m = set(a,0,Buffer<NativeHandle>(1)); m.1 >> out
	};
	main {}`, /cannot move borrowed/);

probe('mutable set rejects a shared buffer', `${mixedSet}
	export bad = (b:Buffer<Int32>) { set(b,0,7) };
	main {}`, /cannot mutably borrow shared binding/);

const pipeStages = `
	keep = (x:var Array<Int32>):Void {} | (b:own Buffer<Int32>):own Buffer<Int32> { b };
	mutate = (b:var Buffer<Int32>):Void { set(b,0,7); get(b,0) >> out };
`;

probe('owned overload feeds a mutable stage', `${pipeStages}
	main { Buffer<Int32>(1) >> keep >> mutate }`, '7');

probe('specialized owned overload feeds a mutable stage', `${pipeStages}
	forward = <T>(x:own T):Void { x >> keep >> mutate };
	main { forward(Buffer<Int32>(1)) }`, '7');

probe('specialized owned overload rejects a shared input', `${pipeStages}
	forward = <T>(x:T):Void { x >> keep >> mutate };
	main { forward(Buffer<Int32>(1)) }`, /cannot move shared borrow into .own. stage/);

probe('specialized call source feeds a mutable stage', `${pipeStages}
	forward = <T>(x:own T):Void { keep(x) >> mutate };
	main { forward(Buffer<Int32>(1)) }`, '7');

for (const source of ['[Buffer<Int32>(1),2]', "('s',[Buffer<Int32>(1),2])"])
	probe(`generic pipe arm rejects forwarding a shared field from ${source}`, `${pipeStages}
	forward = (s:String):Void {};
	extend forward <T>(x:[T,Int32]):Void { x.0 >> keep >> mutate };
	main { ${source} >> forward }`, /cannot move shared borrow into .own. stage/);

probe('specialized call source rejects a shared input', `${pipeStages}
	forward = <T>(x:T):Void { keep(x) >> mutate };
	main { forward(Buffer<Int32>(1)) }`, /cannot move borrowed "x"/);

for (const stages of ['keep', 'keep >> keep'])
	probe(`only emitting union arms feed the mutable stage through ${stages}`, `${pipeStages}
	forward = (x:own Array<Int32> | Buffer<Int32>):Void { x >> ${stages} >> mutate };
	main { forward(Array<Int32>(1)); forward(Buffer<Int32>(1)) }`, '7');

probe('union dispatch checks the generic arm for shared transfers', `${pipeStages}
	forward = (s:String):Void {};
	extend forward <T>(x:T):Void { x >> keep >> mutate };
	export checkUnion = (x:String | Buffer<Int32>):Void { x >> forward };
	main {}`, /cannot move shared borrow into .own. stage/);
