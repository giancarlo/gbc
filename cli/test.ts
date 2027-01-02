import { wasmRuntime } from './llvm-wasm-runtime.js';
import { floatAllocations, floatBenchmark, floatCases, floatIterations, floatTokens } from '../compiler/test-float.js';
import { binaryBenchmark, binaryCases, binaryIterations, binaryLabels } from '../compiler/test-binary.js';
import { integerBenchmark, integerCases, iterations, literals } from '../compiler/test-integer.js';
import { throws } from 'node:assert/strict';
import { reportUtf8, utf8Benchmark, utf8Cases, utf8Expected } from '../compiler/test-utf8.js';
import { recordPipeCases, slotOwners } from '../compiler/test-record-pipe.js';
import { conversionCases } from '../compiler/test-conversions.js';
import { spec, type TestApi } from '@cxl/spec';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, readlinkSync, realpathSync, statSync, closeSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import cli from './index.js';
import { compileLlvm } from '../sdk/index.js';
import { buildLlvmWasm, buildNative, nativeToolchain, runNativeTests } from './llvm.js';
import { buildStdlibBundle, createCompiler, Program } from '../compiler/program.js';
import { runWasm } from '../compiler/host.js';

const execute = promisify(execFile);
const appleSilicon = process.platform === 'darwin' && process.arch === 'arm64';
const nativeEvents = process.platform === 'linux' || appleSilicon;
const executable = new URL('./package/index.js', import.meta.url).pathname;

type TestMemory = { buffer: ArrayBuffer; grow(pages: number): number };
declare const WebAssembly: {
	Module: { new (bytes: Uint8Array): object; imports(module: object): { name: string }[] };
	Instance: new (module: object, imports: object) => { exports: { memory: TestMemory; main(): void } };
};

function compileObject(input: string, triple: string, object: string, wasm = false) {
	const bitcode = execFileSync('opt', [triple, '-passes=default<O2>', '-o', '-', '-'], { input });
	const flags = wasm ? '-mattr=+simd128,+tail-call' : '-relocation-model=pic';
	execFileSync('llc', [triple, '-O2', '-filetype=obj', flags, '-o', object, '-'], { input: bitcode });
}

function conversionTest(a: TestApi, wasm: boolean) {
	allocationTest(a, wasm, [false, true].flatMap(debug =>
		[false, true].map(imported => ({ debug, ...conversionCases(debug, imported) }))));
}

function allocationTest(a: TestApi, wasm: boolean, cases: (ReturnType<typeof conversionCases> & { debug: boolean })[]) {
	const directory = mkdtempSync(join(process.cwd(), '.gbc-allocation-test-'));
	const object = join(directory, 'case.o'), artifact = join(directory, 'case');
	try {
		const native = nativeToolchain(process.platform, process.arch);
		const triple = `-mtriple=${wasm ? 'wasm32-unknown-unknown' : native.target}`;
		for (const { debug, expected, sys } of cases) {
			const { errors, ir } = Program({ debug, sys }).compileFile('/main.gb', { target: wasm ? 'llvm-wasm' : 'llvm' });
			a.equal(errors.length, 0, errors[0]?.message);
			a.assert(ir);
			const input = ir.replace(/@(calloc|free|write|isatty)\b/g, '@test$1');
			compileObject(input, triple, object, wasm);
			if (!wasm) {
				const wrapper = join(directory, 'host.c');
				writeFileSync(wrapper, `#include <stdio.h>
#include <stdlib.h>
static int fault, attempts, live;
static void *held, *pointers[1024];
__attribute__((destructor)) static void check(void) { if (live) abort(); }
void *testcalloc(size_t count, size_t size) {
	if (++attempts == fault) return NULL;
	void *p = calloc(count, size);
	if (!p || live == 1024) abort();
	if (!held) held = p;
	pointers[live++] = p;
	return p;
}
void testfree(void *p) {
	if (p == held) held = NULL;
	int i = 0;
	while (i < live && pointers[i] != p) i++;
	if (i == live) abort();
	pointers[i] = pointers[--live];
	free(p);
}
int testisatty(int fd) { return 1; }
long testwrite(int fd, const char *bytes, size_t size) {
	if (fd != 1) abort();
	if (size != 1) return fwrite(bytes, 1, size, stdout);
	int c = *bytes;
	if (c >= 'A' && c <= 'C') {
		if (!held || live != 1) abort();
		fault = c - 'A';
		attempts = 0;
	} else if (c == '!') {
		if (!held || live != 1) abort();
		printf("!%d", attempts);
	} else putchar(c);
	return 1;
}`);
				execFileSync(native.command, [...native.args, object, wrapper, '-o', artifact]);
				a.equal(execFileSync(artifact, { encoding: 'utf8' }), expected);
				continue;
			}
			execFileSync('wasm-ld', ['--no-entry', '--export=main', '--allow-undefined', object, '-o', artifact]);
			const live = new Set<number>();
			let held = 0, attempts = 0, fault = 0, output = '';
			const env = {
				fflush: () => 0,
				testcalloc() {
					if (++attempts === fault) return 0;
					const pointer = memory.grow(1) * 65536;
					held ||= pointer;
					live.add(pointer);
					return pointer;
				},
				testfree(pointer: number) { a.ok(live.delete(pointer)); },
				out_buffer(pointer: number, length: number) {
					const chunk = Buffer.from(memory.buffer, pointer, length).toString();
					if (/^[ABC]$/.test(chunk)) {
						fault = 'ABC'.indexOf(chunk);
						attempts = 0;
					} else if (chunk === '!') {
						a.ok(live.size === 1 && live.has(held));
						output += `!${attempts}`;
					} else output += chunk;
				},
			};
			const instance = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(artifact)), { env });
			const memory = instance.exports.memory;
			instance.exports.main();
			a.equal(output, expected);
			a.equal(live.size, 0);
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

function benchmark(a: TestApi, wasm: boolean, source: string, countPerRun: number, labels: string[], unit: string, allocationsPerRun?: number[]) {
	const target = wasm ? 'llvm-wasm' : 'llvm';
	const { errors, ir } = Program().compile(source, { target });
	a.equalValues(errors, []);
	a.assert(ir);
	const directory = mkdtempSync(join(process.cwd(), '.gbc-benchmark-'));
	const object = join(directory, 'case.o'), artifact = join(directory, 'case');
	const results: [number, number][] = [];
	let output = '';
	try {
		const native = nativeToolchain(process.platform, process.arch);
		const triple = wasm ? 'wasm32-unknown-unknown' : native.target;
		compileObject(ir.replace(/@(calloc|write|isatty)\b/g, '@test$1'), `-mtriple=${triple}`, object, wasm);
		if (wasm) {
			const runtime = join(directory, 'runtime.o');
			compileObject(wasmRuntime + `
declare void @allocationProbe()
define ptr @testcalloc(i64 %count, i64 %size) {
  call void @allocationProbe()
  %data = call ptr @calloc(i64 %count, i64 %size)
  ret ptr %data
}`, `-mtriple=${triple}`, runtime, true);
			execFileSync('wasm-ld', ['--no-entry', '--export=main', '--allow-undefined', object, runtime, '-o', artifact]);
			let start = 0, allocations = 0;
			const env = {
				allocationProbe() { allocations++; },
				out_buffer(pointer: number, length: number) {
					const text = Buffer.from(memory.buffer, pointer, length).toString();
					if (text === '<') {
						allocations = 0;
						start = performance.now();
					} else if (text === '>') results.push([performance.now() - start, allocations]);
					else output += text;
				},
			};
			const instance = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(artifact)), { env });
			const memory = instance.exports.memory;
			instance.exports.main();
		} else {
			const wrapper = join(directory, 'host.c');
			writeFileSync(wrapper, `#include <stdio.h>
#include <stdlib.h>
#include <time.h>
static int allocations;
static struct timespec start;
void *testcalloc(size_t count, size_t size) {
	allocations++;
	return calloc(count, size);
}
int testisatty(int fd) { return 1; }
long testwrite(int fd, const char *bytes, size_t size) {
	if (size == 1 && *bytes == '<') {
		allocations = 0;
		clock_gettime(CLOCK_MONOTONIC, &start);
	} else if (size == 1 && *bytes == '>') {
		struct timespec end;
		clock_gettime(CLOCK_MONOTONIC, &end);
		printf("[%f,%d]", (end.tv_sec-start.tv_sec)*1000.0 + (end.tv_nsec-start.tv_nsec)/1e6, allocations);
	} else fwrite(bytes, 1, size, stdout);
	return size;
}`);
			execFileSync(native.command, [...native.args, object, wrapper, '-o', artifact]);
			output = execFileSync(artifact, { encoding: 'utf8' }).replace(/\[[^\]]+\]/g, row => {
				results.push(JSON.parse(row) as [number, number]);
				return '';
			});
		}
		a.equal(output, 'truetrue'.repeat(labels.length));
		a.equal(results.length, labels.length);
		results.forEach(([ms, count], i) => {
			const report = `${target} ${labels[i]}: ${Math.round(countPerRun * 1000 / ms)} ${unit}/s, ${count} allocations`;
			console.log(report);
			a.equal(count, countPerRun * (allocationsPerRun?.[i] ?? 0), report);
		});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

export default spec('gbc', s => {
	function runnerFixture(body: string) {
		const cwd = mkdtempSync(join(process.cwd(), '.gbc-runner-'));
		try {
			writeFileSync(join(cwd, 'test.js'), `
				import { spec } from '@cxl/spec';
				export default spec('fixture', s => { ${body} });
			`);
			return spawnSync(process.execPath, [join(process.cwd(), '../../cli/run-tests.mjs')], {
				cwd, encoding: 'utf8', timeout: 10000,
			});
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	}

	s.test('CLI runner awaits each registration exactly once', a => {
		const result = runnerFixture(`
			for (const name of ['first', 'added']) s.test(name, async t => {
				console.log('start', name);
				await new Promise(resolve => setImmediate(resolve));
				console.log('end', name);
				t.ok(true);
			});
		`);
		a.equal(result.status, 0, result.stderr);
		a.equal(result.stdout.match(/^(start|end) .+$/gm)?.join(','), 'start first,end first,start added,end added');
		a.ok(result.stdout.includes('Executed 2/2'));
	});

	s.test('CLI runner rejects empty and focused suites', a => {
		for (const body of ['', "s.$test.setOnly(s.createTest('focus', t => t.ok(true)));"]) {
			const result = runnerFixture(body);
			a.equal(result.status, 1);
			a.ok(result.stderr.includes('nonempty, unfocused'), result.stderr);
		}
	});

	s.test('CLI runner rejects incomplete tests', a => {
		const result = runnerFixture("s.test('unfinished', () => {});");
		a.equal(result.status, 1);
		a.ok(result.stderr.includes('fixture unfinished'), result.stderr);
	});

	s.test('CLI runner identifies assertion failures and timeouts', a => {
		for (const [body, message, count] of [
			["t.ok(false, 'broken')", 'broken', 2],
			["t.setTimeout(10); return new Promise(resolve => setTimeout(() => { console.log('late'); resolve(); }, 100))", 'timed out after 10ms', 1],
		] as const) {
			const result = runnerFixture(`
				s.test('failure', t => { ${body} });
				s.test('next', t => t.ok(true));
			`);
			a.ok(result.stdout.includes(`Executed ${count}/2`), result.stdout);
			a.equal(result.stdout.includes('fixture next'), count === 2);
			a.ok(!result.stdout.includes('late'));
			a.equal(result.status, 1);
			a.ok(result.stderr.includes('fixture failure') && result.stderr.includes(message), result.stderr);
		}
	});

	const { error: linkerError } = spawnSync('wasm-ld', ['--version']);
	const hasLinker = !(linkerError && 'code' in linkerError && linkerError.code === 'ENOENT');

	for (const [suffix, ...args] of [
		['.wasm', 'build'], ['.gbm', 'library'], ['.js'], ['.d.ts', '--types'],
		['', 'build', '--native'], ['.wasm', 'build', '--llvm-wasm'],
	]) {
		function fixture(cwd: string, a: TestApi) {
			const run = (...params: string[]) => spawnSync(process.execPath, [executable, ...params], {
				cwd, encoding: 'utf8', env: { ...process.env, PATH: cwd },
			});
			const file = (name: string) => join(cwd, name);
			const tool = (name: string, body: string) => writeFileSync(file(name),
				`#!${process.execPath}\n${body}\n`, { mode: 0o755 });
			if (args.length === 2) {
				tool('opt', "import fs from 'node:fs'; fs.appendFileSync('calls', 'opt'); process.stdin.resume()");
				tool('llc', 'process.stdin.resume()');
				const target = (process.arch === 'x64' ? 'x86_64' : 'aarch64') +
					(process.platform === 'linux' ? '-linux-gnu' : '-apple-darwin');
				tool(process.platform === 'linux' ? 'cc' : 'xcrun',
					`import fs from 'node:fs'; if (process.argv.includes('-o')) fs.writeFileSync(process.argv.at(-1), 'binary'); else console.log('${target}')`);
				if (args.includes('--llvm-wasm')) {
					writeFileSync(file('fixture.gb'), 'main { 1 >> out }');
					const direct = run('build', 'fixture.gb');
					a.equal(direct.status, 0, direct.stderr);
					tool('wasm-ld', "import fs from 'node:fs'; fs.copyFileSync('fixture.wasm', process.argv.at(-1))");
				}
			}
			return { file, run };
		}

		if (args[0] === 'build' || args[0] === 'library') s.test(`aliased outputs: ${args.join(' ')}`, a => {
			const cwd = mkdtempSync(join(process.cwd(), '.gbc-alias-'));
			try {
				const { file, run } = fixture(cwd, a);
				const emit = (...entries: string[]) => run(...args, '--outdir', 'out', ...entries);
				const output = (name: string) => file('out/' + name + suffix);
				const direct = suffix === '.wasm' && args.length === 1;
				for (const [name, value] of [['a', 1], ['b', 2]] as const)
					writeFileSync(file(name + '.gb'), suffix === '.gbm'
						? `export ${name} = (): Int32 { ${value} };` : `main { ${value} >> out }`);
				if (direct) {
					a.equal(emit('a.gb', 'b.gb').status, 0);
					a.equal(run('run', output('a')).stdout, '1');
					a.equal(run('run', output('b')).stdout, '2');
					a.equal(emit('a.gb', 'a.gb').status, 0);
					a.equal(run('run', output('a')).stdout, '1');
				}
				for (const [first, second] of [['a', 'b'], ['b', 'a']] as const) {
					if (!direct && first === 'b') break;
					const one = output(first), two = output(second);
					const single = emit(first + '.gb');
					a.equal(single.status, 0, single.stderr);
					const expected = readFileSync(one);
					for (const kind of ['hard', 'symbolic', 'missing']) {
						rmSync(one, { force: true });
						rmSync(two, { force: true });
						if (kind === 'missing') {
							symlinkSync('missing', one);
							symlinkSync('missing', two);
						} else {
							writeFileSync(one, 'seed');
							(kind === 'hard' ? linkSync : symlinkSync)(one, two);
						}
						writeFileSync(file('calls'), '');
						const result = emit(first + '.gb', second + '.gb');
						a.equal(result.status, 1, kind + result.stderr);
						for (const path of [one, two, 'a.gb', 'b.gb'])
							a.ok(result.stderr.includes(path), result.stderr);
						a.equal(result.stdout, single.stdout);
						a.ok(readFileSync(one).equals(expected));
						if (direct) a.equal(run('run', one).stdout, first === 'a' ? '1' : '2');
						if (args.length === 2) a.equal(readFileSync(file('calls'), 'utf8'), 'opt');
						unlinkSync(one);
						unlinkSync(two);
						rmSync(file('out/missing'), { force: true });
					}
				}
			} finally {
				rmSync(cwd, { recursive: true, force: true });
			}
		});

		if (suffix === '.d.ts') for (const [name, alternate] of [['a', 'A'], ['café', 'cafe\u0301']] as const) {
			s.test(`missing type siblings respect filesystem spelling: ${name}`, a => {
				const cwd = mkdtempSync(join(process.cwd(), '.gbc-case-'));
				try {
					const { file, run } = fixture(cwd, a);
					writeFileSync(file(name + '.gb'), 'main { 1 >> out }');
					symlinkSync(alternate + '.js', file(name + '.d.ts'));
					const aliases = existsSync(file(alternate + '.gb'));
					const result = run('--types', '--outdir', '.', name + '.gb');
					a.equal(result.status, aliases ? 1 : 0, result.stderr);
					if (aliases) {
						for (const ext of ['.js', '.d.ts', '.gb']) a.ok(result.stderr.includes(name + ext), result.stderr);
						a.ok(!existsSync(file(name + '.js')));
					} else {
						a.ok(readFileSync(file(name + '.js')).length);
						a.ok(existsSync(file(alternate + '.js')));
					}
				} finally {
					rmSync(cwd, { recursive: true, force: true });
				}
			});
		}

		if (suffix === '.d.ts') s.test('aliased type siblings', a => {
			const cwd = mkdtempSync(join(process.cwd(), '.gbc-types-'));
			try {
				const { file, run } = fixture(cwd, a);
				const js = file('a.js'), types = file('a.d.ts');
				writeFileSync(file('a.gb'), 'main { 1 >> out }');
				for (const kind of ['hard', 'symbolic', 'sibling', 'missing']) {
					const seeded = kind === 'hard' || kind === 'symbolic';
					if (seeded) writeFileSync(js, 'seed');
					if (kind === 'missing') {
						symlinkSync('missing', js);
						symlinkSync('missing', types);
					} else (kind === 'hard' ? linkSync : symlinkSync)(js, types);
					const result = run('--types', '--outdir', '.', 'a.gb');
					a.equal(result.status, 1, kind + result.stderr);
					for (const path of [js, types, 'a.gb']) a.ok(result.stderr.includes(path), result.stderr);
					a.equal(result.stdout, '');
					for (const path of [types, js]) {
						if (seeded) a.equal(readFileSync(path, 'utf8'), 'seed');
						else a.ok(!existsSync(path));
						if (path !== js || kind !== 'sibling') unlinkSync(path);
					}
				}
			} finally {
				rmSync(cwd, { recursive: true, force: true });
			}
		});

		s.test(`same-stem outputs: ${args.join(' ')} ${suffix}`, a => {
			const cwd = mkdtempSync(join(process.cwd(), '.gbc-outputs-'));
			try {
				const entries = ['a/main.gb', 'b/main.gb'] as const;
				for (const [index, dir] of ['a', 'b'].entries()) {
					mkdirSync(join(cwd, dir));
					const main = suffix === '.gbm' ? '' : `main { ${index + 1} >> out }`;
					writeFileSync(join(cwd, dir, 'main.gb'), `export ${dir} = (): Int32 { ${index + 1} }; ${main}`);
				}
				writeFileSync(join(cwd, 'b.gb'), readFileSync(join(cwd, entries[1])));
				const { file, run } = fixture(cwd, a);
				const emit = (...files: string[]) => run(...args, '--outdir', 'out', ...files);
				const distinct = emit(entries[0], 'b.gb');
				a.equal(distinct.status, 0, distinct.stderr);
				a.ok(readFileSync(file('out/b' + suffix)).length);
				const output = file('out/main' + suffix);
				const primary = suffix === '.d.ts' ? file('out/main.js') : output;
				const paths = primary === output ? [output] : [primary, output];
				const snapshot = () => paths.map(path => ({ path, bytes: readFileSync(path) }));
				for (const [first, second, value] of [[...entries, '1'], [entries[1], entries[0], '2']] as const) {
					const before = snapshot();
					const single = emit(first);
					a.equal(single.status, 0, single.stderr);
					if (value === '2' && args.length !== 2)
						for (const { path, bytes } of before) a.ok(!readFileSync(path).equals(bytes));
					const expected = snapshot();
					for (const path of paths) rmSync(path);
					writeFileSync(file('calls'), '');
					const result = emit(first, second);
					a.equal(result.status, 1, result.stderr);
					for (const path of [...entries, primary])
						a.ok(result.stderr.includes(path), result.stderr);
					a.equal(result.stdout, single.stdout);
					for (const { path, bytes } of expected) a.ok(readFileSync(path).equals(bytes));
					if (args.length === 2) a.equal(readFileSync(file('calls'), 'utf8'), 'opt');
					if (suffix === '.wasm' && args.length === 1) a.equal(run('run', output).stdout, value);
				}
			} finally {
				rmSync(cwd, { recursive: true, force: true });
			}
		});

		for (const first of [true, false]) s.test(`cross-entry collision: ${args.join(' ')} ${suffix} first=${first}`, a => {
			const cwd = mkdtempSync(join(process.cwd(), '.gbc-cross-'));
			try {
				const { file, run } = fixture(cwd, a);
				mkdirSync(file('out'));
				writeFileSync(file('dep.gb'), 'export value = (): Int32 { 42 };');
				const bundle = suffix === '.js';
				if (bundle) {
					const result = run('library', 'dep.gb');
					a.equal(result.status, 0, result.stderr);
				}
				const dep = bundle ? 'dep.gbm' : 'dep.gb';
				const entry = (value: string) => suffix === '.gbm'
					? `export readValue = (): Int32 { ${value} };` : `main { ${value} >> out }`;
				writeFileSync(file('a.gb'), entry('1'));
				writeFileSync(file('b.gb'), `#importmap { @lib = './${dep}'; }\nlib = @lib;\n${entry('lib.value()')}`);
				writeFileSync(file('calls'), '');
				const alias = file('out/a' + suffix);
				(bundle || suffix === '.d.ts' ? symlinkSync : linkSync)(file(dep), alias);
				const before = ['a.gb', 'b.gb', dep, 'out/a' + suffix].map(name => [file(name), readFileSync(file(name))] as const);
				const safe = file('out/b' + suffix);
				writeFileSync(safe, 'old');
				const order = first ? ['a.gb', 'b.gb'] : ['b.gb', 'a.gb'];
				const result = run(...args, '--outdir', 'out', ...order);
				a.equal(result.status, 1, result.stderr);
				a.ok(result.stderr.includes('overwrite source'), result.stderr);
				a.ok(result.stderr.includes('--outdir'), result.stderr);
				for (const [path, bytes] of before) a.ok(readFileSync(path).equals(bytes));
				a.equal(readFileSync(safe, 'utf8') === 'old', first);
				if (suffix === '.d.ts') a.ok(!readdirSync(file('out')).includes('a.js'));
				if (first || suffix !== '.d.ts') a.equal(result.stdout, first || bundle ? '' : safe + '\n');
				a.equal(readFileSync(file('calls'), 'utf8'), !first && args.length === 2 ? 'opt' : '');
			} finally {
				rmSync(cwd, { recursive: true, force: true });
			}
		});
	}

	s.test('only bare checks continue emitting after a compile error', a => {
		const cwd = mkdtempSync(join(process.cwd(), '.gbc-order-'));
		try {
			writeFileSync(join(cwd, 'bad.gb'), 'export broken = ;');
			writeFileSync(join(cwd, 'ok.gb'), 'export value = (): Int32 { 1 };');
			for (const args of [['build'], ['library'], []]) {
				const files = ['bad.gb', 'ok.gb'];
				if (args.length) files.push('missing.gb');
				const result = spawnSync(process.execPath, [executable, ...args, '--outdir', 'out', ...files], { cwd, encoding: 'utf8' });
				a.ok(!result.stderr.includes('missing.gb'), result.stderr);
				a.equal(result.status, 1);
				a.ok(result.stderr.includes('Expected value'), result.stderr);
				a.equal(result.stdout, '');
				a.equal(readdirSync(cwd).includes('out'), !args.length);
			}
			a.ok(readFileSync(join(cwd, 'out/ok.js')).length);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	s.test('bare --outdir protects all inputs before writing either artifact', a => {
		const cwd = mkdtempSync(join(process.cwd(), '.gbc-bare-test-'));
		const run = (...args: string[]) => spawnSync(process.execPath, [executable, ...args], { cwd, encoding: 'utf8' });
		const source = join(cwd, 'demo.gb');
		const later = join(cwd, 'later.gb');
		const js = join(cwd, 'demo.js');
		const types = join(cwd, 'demo.d.ts');
		const original = 'main { 42 >> out }';
		const reject = (companion: string, ...files: string[]) => {
			const before = files.map(file => [file, readFileSync(file)] as const);
			const result = run('--outdir', '.', '--types', ...files);
			a.equal(result.status, 1);
			a.ok(result.stderr.includes('overwrite source'), result.stderr);
			a.ok(result.stderr.includes('--outdir'), result.stderr);
			for (const [file, bytes] of before) a.ok(readFileSync(file).equals(bytes));
			a.ok(!readdirSync(cwd).includes(companion));
		};
		try {
			writeFileSync(js, original);
			reject('demo.d.ts', js);
			rmSync(js);

			writeFileSync(source, original);
			writeFileSync(later, 'main { 7 >> out }');
			symlinkSync(later, js);
			reject('demo.d.ts', source, later);
			rmSync(js);
			linkSync(source, types);
			reject('demo.js', source);
			rmSync(types);

			symlinkSync(types, types);
			const loop = run('--outdir', '.', '--types', source);
			a.equal(loop.status, 1);
			a.ok(loop.stderr.includes('ELOOP'), loop.stderr);
			a.equal(loop.stdout, '');
			a.ok(!readdirSync(cwd).includes('demo.js'));
			rmSync(types);

			const check = run('--types', source);
			a.equal(check.status, 0, check.stderr);
			a.equal(readdirSync(cwd).length, 2);
			const out = join(cwd, 'out');
			mkdirSync(out);
			for (const name of ['demo.js', 'demo.d.ts']) writeFileSync(join(out, name), 'old');
			const replace = run('--outdir', out, '--types', source);
			a.equal(replace.status, 0, replace.stderr);
			a.ok(readFileSync(join(out, 'demo.js')).subarray(0, 4).equals(Buffer.from('0061736d', 'hex')));
			a.equal(readFileSync(join(out, 'demo.d.ts'), 'utf8'), '');
			a.equal(readFileSync(source, 'utf8'), original);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	s.test('library protects all source files and replaces unrelated bundles', a => {
		const cwd = mkdtempSync(join(process.cwd(), '.gbc-library-test-'));
		const run = (...args: string[]) => spawnSync(process.execPath, [executable, ...args], { cwd, encoding: 'utf8' });
		const source = join(cwd, 'lib.gb');
		const later = join(cwd, 'later.gb');
		const output = join(cwd, 'lib.gbm');
		const reject = (...files: string[]) => {
			const before = files.map(file => [file, readFileSync(file)] as const);
			const result = run('library', ...files);
			a.equal(result.status, 1);
			a.ok(result.stderr.includes('overwrite source'), result.stderr);
			a.ok(result.stderr.includes('--outdir'), result.stderr);
			a.equal(result.stdout, '');
			for (const [file, bytes] of before) a.ok(readFileSync(file).equals(bytes));
		};
		const consume = (bundle: string, expected: string) => {
			writeFileSync(join(cwd, 'main.gb'), `#importmap { @lib = './${bundle}'; }
lib = @lib;
main { lib.value() >> out }`);
			const result = run('run', 'main.gb');
			a.equal(result.status, 0, result.stderr);
			a.equal(result.stdout.trim(), expected);
		};
		try {
			const original = 'export value = (): Int32 { 42 };';
			writeFileSync(output, original);
			reject(output);
			const separate = run('library', '--outdir', 'out', output);
			a.equal(separate.status, 0, separate.stderr);
			a.equal(readFileSync(output, 'utf8'), original);
			consume('out/lib.gbm', '42');
			rmSync(output);

			writeFileSync(source, 'export value = (): Int32 { 7 };');
			writeFileSync(later, original);
			symlinkSync(source, output);
			reject(source);
			rmSync(output);
			linkSync(later, output);
			reject(source, later);
			rmSync(output);

			symlinkSync(output, output);
			const loop = run('library', source);
			a.equal(loop.status, 1);
			a.ok(loop.stderr.includes('ELOOP'), loop.stderr);
			a.equal(loop.stdout, '');
			rmSync(output);

			const replace = run('library', '--outdir', 'out', source);
			a.equal(replace.status, 0, replace.stderr);
			consume('out/lib.gbm', '7');
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	for (const scenario of ['wasm', 'bare', 'transitive', 'bundle', 'types', 'shared']) {
		s.test(`artifact protects imported inputs: ${scenario}`, a => {
			const cwd = mkdtempSync(join(process.cwd(), '.gbc-import-'));
			const run = (...args: string[]) => spawnSync(process.execPath, [executable, ...args], { cwd, encoding: 'utf8' });
			const leaf = join(cwd, 'dep.gb');
			const inputs = [leaf];
			const js = join(cwd, 'out/app.js');
			try {
				mkdirSync(join(cwd, 'out'));
				writeFileSync(leaf, 'export value = (): Int32 { 42 };');
				let dependency = 'dep.gb';
				if (scenario === 'transitive') {
					dependency = 'middle.gb';
					const middle = join(cwd, dependency);
					writeFileSync(middle, `#importmap { @lib = './dep.gb'; }
lib = @lib;
export value = (): Int32 { lib.value() };`);
					inputs.push(middle);
				} else if (scenario === 'bundle') {
					const build = run('library', 'dep.gb');
					a.equal(build.status, 0, build.stderr);
					dependency = 'dep.gbm';
					inputs.push(join(cwd, dependency));
				}
				const source = `#importmap { @lib = './${dependency}'; }
lib = @lib;
main { lib.value() >> out }`;
				writeFileSync(join(cwd, 'app.gb'), source);
				const args: string[] = [];
				if (scenario === 'shared') {
					writeFileSync(join(cwd, 'first.gb'), source);
					args.push('first.gb');
				}
				if (scenario === 'types') {
					args.push('--types');
					writeFileSync(js, 'untouched');
					linkSync(leaf, join(cwd, 'out/app.d.ts'));
				} else if (scenario === 'bare' || scenario === 'shared') linkSync(leaf, js);
				else {
					args.push('build');
					if (scenario === 'transitive') args.push('--wasm');
					const wasm = join(cwd, 'out/app.wasm');
					if (scenario === 'bundle') symlinkSync(join(cwd, dependency), wasm);
					else linkSync(leaf, wasm);
				}
				const before = inputs.map(file => [file, readFileSync(file)] as const);
				const result = run(...args, '--outdir', 'out', 'app.gb');
				a.equal(result.status, 1, result.stderr);
				a.ok(result.stderr.includes('overwrite source'), result.stderr);
				a.ok(result.stderr.includes('--outdir'), result.stderr);
				a.equal(result.stdout, '');
				for (const [file, bytes] of before) a.ok(readFileSync(file).equals(bytes));
				if (scenario === 'types') a.equal(readFileSync(js, 'utf8'), 'untouched');

				if (scenario === 'wasm') {
					mkdirSync(join(cwd, 'safe'));
					for (let i = 0; i < 2; i++) {
						writeFileSync(join(cwd, 'safe/app.wasm'), 'replace me');
						const build = run('build', '--outdir', 'safe', 'app.gb');
						a.equal(build.status, 0, build.stderr);
						const output = run('run', 'safe/app.wasm');
						a.equal(output.status, 0, output.stderr);
						a.equal(output.stdout.trim(), '42');
					}
				}
			} finally {
				rmSync(cwd, { recursive: true, force: true });
			}
		});
	}

	for (const collision of ['direct', 'symlink', 'hard link']) {
		s.test(`library protects imported inputs: ${collision}`, a => {
			const cwd = mkdtempSync(join(process.cwd(), '.gbc-library-import-'));
			const run = (...args: string[]) => spawnSync(process.execPath, [executable, ...args], { cwd, encoding: 'utf8' });
			const output = join(cwd, 'lib.gbm');
			const base = collision === 'direct' ? 'lib' : 'dep';
			const bundle = join(cwd, base + '.gbm');
			const entry = join(cwd, 'src/lib.gb');
			const leaf = join(cwd, base + '.gb');
			const middle = join(cwd, 'middle.gb');
			try {
				mkdirSync(join(cwd, 'src'));
				writeFileSync(leaf, 'export value = (): Int32 { 42 };');
				const wrapper = (path: string, name: string) => `#importmap { @lib = '${path}'; }
lib = @lib;
export ${name} = (): Int32 { lib.value() };`;
				const inputs = [entry];
				if (collision === 'hard link') {
					writeFileSync(middle, wrapper('./dep.gb', 'value'));
					writeFileSync(entry, wrapper('../middle.gb', 'other'));
					linkSync(leaf, output);
					inputs.push(middle, leaf);
				} else {
					const build = run('library', leaf);
					a.equal(build.status, 0, build.stderr);
					writeFileSync(entry, wrapper(`../${base}.gbm`, 'other'));
					if (collision === 'symlink') symlinkSync(bundle, output);
					inputs.push(bundle);
				}
				const before = inputs.map(file => [file, readFileSync(file)] as const);
				const result = run('library', entry);
				a.equal(result.status, 1);
				a.ok(result.stderr.includes('overwrite source'), result.stderr);
				a.ok(result.stderr.includes('--outdir'), result.stderr);
				a.equal(result.stdout, '');
				for (const [file, bytes] of before) a.ok(readFileSync(file).equals(bytes));

				for (let i = 0; i < 2; i++) {
					const build = run('library', '--outdir', 'out', entry);
					a.equal(build.status, 0, build.stderr);
					for (const [file, bytes] of before) a.ok(readFileSync(file).equals(bytes));
				}
				const dependency = collision !== 'hard link';
				writeFileSync(join(cwd, 'main.gb'), `#importmap {
	${dependency ? `@dep = './${base}.gbm';` : ''}
	@lib = './out/lib.gbm';
}
${dependency ? 'export dep = @dep;' : ''}
lib = @lib;
main { lib.other() >> out }`);
				const consumer = run('run', 'main.gb');
				a.equal(consumer.status, 0, consumer.stderr);
				a.equal(consumer.stdout.trim(), '42');
			} finally {
				rmSync(cwd, { recursive: true, force: true });
			}
		});
	}

	for (const flags of [[], ['--wasm']]) {
		s.test(`build ${flags[0] ?? '(default)'} protects all source files`, a => {
			const cwd = mkdtempSync(join(process.cwd(), '.gbc-wasm-test-'));
			const run = (...args: string[]) => spawnSync(process.execPath, [executable, ...args], { cwd, encoding: 'utf8' });
			const source = join(cwd, 'demo.gb');
			const later = join(cwd, 'later.gb');
			const output = join(cwd, 'demo.wasm');
			const reject = (...files: string[]) => {
				const before = files.map(file => [file, readFileSync(file)] as const);
				const result = run('build', ...flags, ...files);
				a.equal(result.status, 1);
				a.ok(result.stderr.includes('overwrite source'), result.stderr);
				a.equal(result.stdout, '');
				for (const [file, bytes] of before) a.ok(readFileSync(file).equals(bytes));
			};
			try {
				writeFileSync(output, 'main { 42 >> out }');
				reject(output);
				const dir = join(cwd, 'out');
				const separate = run('build', ...flags, '--outdir', dir, output);
				a.equal(separate.status, 0, separate.stderr);
				a.equal(run('run', join(dir, 'demo.wasm')).stdout.trim(), '42');
				rmSync(output);

				writeFileSync(source, 'main { 42 >> out }');
				writeFileSync(later, 'main { 7 >> out }');
				symlinkSync(source, output);
				reject(source);
				rmSync(output);
				linkSync(later, output);
				reject(source, later);
				rmSync(output);

				writeFileSync(output, 'previous artifact');
				const replace = run('build', ...flags, source);
				a.equal(replace.status, 0, replace.stderr);
				a.equal(run('run', output).stdout.trim(), '42');
			} finally {
				rmSync(cwd, { recursive: true, force: true });
			}
		});
	}

	s.test('native builds protect inputs before invoking the toolchain', a => {
		const cwd = mkdtempSync(join(process.cwd(), '.gbc-native-test-'));
		const source = 'main { 42 >> out }';
		const reject = (dir: string, files: string[], ...dependencies: string[]) => {
			const before = [...files, ...dependencies].map(file => {
				const path = join(cwd, file);
				return [path, readFileSync(path)] as const;
			});
			const result = spawnSync(process.execPath, [executable, 'build', '--native', '--outdir', dir, ...files], {
				cwd, encoding: 'utf8', env: { ...process.env, PATH: cwd },
			});
			a.equal(result.status, 1, result.stderr);
			a.ok(result.stderr.includes('overwrite source'), result.stderr);
			a.ok(result.stderr.includes('--outdir'), result.stderr);
			a.equal(result.stdout, '');
			for (const [path, bytes] of before) a.ok(readFileSync(path).equals(bytes));
		};
		try {
			writeFileSync(join(cwd, 'source'), source);
			symlinkSync(cwd, join(cwd, 'alias'), 'dir');
			reject('alias', ['source']);
			writeFileSync(join(cwd, 'source.gb'), source);
			reject('.', ['source.gb', 'source']);

			writeFileSync(join(cwd, 'dep.gb'), 'export value = (): Int32 { 42 };');
			execFileSync(process.execPath, [executable, 'library', 'dep.gb'], { cwd });
			for (const dependency of ['dep.gb', 'dep.gbm']) {
				const entry = dependency + '.gb';
				writeFileSync(join(cwd, entry), `#importmap { @lib = './${dependency}'; }
lib = @lib;
main { lib.value() >> out }`);
				reject('.', [entry], dependency);
			}
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	s.test('native builds can replace an unrelated executable', a => {
		const cwd = mkdtempSync(join(process.cwd(), '.gbc-native-test-'));
		try {
			writeFileSync(join(cwd, 'source'), 'main { 42 >> out }');
			const args = [executable, 'build', '--native', '--outdir', 'safe', 'source'];
			execFileSync(process.execPath, args, { cwd });
			execFileSync(process.execPath, args, { cwd });
			a.equal(execFileSync(join(cwd, 'safe/source'), { encoding: 'utf8' }), '42');
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	s.test('UTF-8 validation, construction, slicing and recovery across targets', a => {
		checkTargets(a, utf8Cases, utf8Expected);
	});

	s.test('UTF-8 compatible conversion preserves exact Array constructor calls and interpolation', a => {
		checkTargets(a, `extend String (a: Array<Uint8>): own String { 'array' };
main {
	a = push(Array<Uint8>(4),Uint8(65));
	String(a) >> out; '\${a}' >> out;
	b = Buffer<Uint8>(1); set(b,0,Uint8(66));
	String(b) >> String { $ >> out } | InvalidUtf8 { 'bad' >> out }
}`, 'arrayarrayB');
	});

	s.test('UTF-8 benchmark: native', (a: TestApi) => {
		const directory = mkdtempSync(join(process.cwd(), '.gbc-utf8-'));
		try {
			const { errors, ir } = Program().compile(utf8Benchmark, { target: 'llvm' });
			a.equalValues(errors, []);
			a.assert(ir);
			const native = nativeToolchain(process.platform, process.arch);
			const object = join(directory, 'program.o'), artifact = join(directory, 'program');
			const wrapper = join(directory, 'benchmark.c');
			compileObject(ir.replace(/@(calloc|free|write|isatty)\b/g, '@test$1'), '-mtriple=' + native.target, object);
			writeFileSync(wrapper, `#include <stdio.h>
#include <stdlib.h>
#include <time.h>
static int allocations, live;
static struct timespec start;
void *testcalloc(size_t n, size_t size) { allocations++; live++; return calloc(n,size); }
void testfree(void *p) { live--; free(p); }
int testisatty(int fd) { return 1; }
long testwrite(int fd, const char *bytes, size_t size) {
	struct timespec end;
	clock_gettime(CLOCK_MONOTONIC, &end);
	if (size != 1 || *bytes == '!') abort();
	if (*bytes != 'v') {
		if (*bytes == 'e' && live) abort();
		printf("%.6f %d\\n", (end.tv_sec-start.tv_sec)*1000.0 + (end.tv_nsec-start.tv_nsec)/1e6, allocations);
	}
	allocations = 0;
	clock_gettime(CLOCK_MONOTONIC, &start);
	return 1;
}`);
			execFileSync(native.command, [...native.args, object, wrapper, '-o', artifact]);
			const rows = execFileSync(artifact, { encoding: 'utf8' }).trim().split('\n');
			reportUtf8('native', rows.map(row => row.split(' ').map(Number)), (ok, message) => {
				a.log(message);
				a.ok(ok, message);
			});
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	s.test('native checked conversions recover from allocation failures', a => conversionTest(a, false));
	function benchmarks(wasm: boolean) {
		const target = wasm ? 'LLVM Wasm' : 'native';
		s.test(`Float64 ${target} benchmark`, a => benchmark(a, wasm, floatBenchmark, floatIterations, floatTokens, 'parses', floatAllocations));
		s.test(`parseInteger ${target} benchmark`, a => benchmark(a, wasm, integerBenchmark, iterations, literals, 'parses'));
		s.test(`binary fields ${target} benchmark`, a => benchmark(a, wasm, binaryBenchmark, binaryIterations, binaryLabels, 'fields'));
	}
	benchmarks(false);
	if (hasLinker) {
		s.test('LLVM Wasm checked conversions recover from allocation failures', a => conversionTest(a, true));
		benchmarks(true);
	}

	s.test('binary fields across targets', a => {
		const { source, expected } = binaryCases();
		checkTargets(a, source, expected);
	});

	function checkTargets(a: TestApi, source: string, expected: string, setup?: (directory: string) => void) {
		const directory = mkdtempSync(join(process.cwd(), '.gbc-values-'));
		try {
			setup?.(directory);
			const file = join(directory, 'values.gb');
			writeFileSync(file, source);
			for (const target of ['', '--native', '--llvm-wasm']) {
				if (target === '--llvm-wasm' && !hasLinker) continue;
				const flags = target ? [target] : [];
				execFileSync(process.execPath, [executable, 'build', ...flags, '--outdir', directory, file]);
				const output = target === '--native'
					? execFileSync(join(directory, 'values'), { encoding: 'utf8' })
					: execFileSync(process.execPath, [executable, 'run', join(directory, 'values.wasm')], { encoding: 'utf8' });
				a.equal(output, expected, target || 'direct Wasm');
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	}

	s.test('Float64 decimal literals and errors across targets', a => {
		const { main, cases, expected } = floatCases();
		checkTargets(a, main, expected, cwd => writeFileSync(join(cwd, 'cases.gb'), cases));
	});

	s.test('parseInteger exact results, errors and recovery across targets', a => {
		const { sys, expected } = integerCases();
		checkTargets(a, sys.readFile('main.gb'), expected, cwd =>
			writeFileSync(join(cwd, 'cases.gb'), sys.readFile('cases.gb')));
	});

	s.test('optional calls evaluate fallback only when absent across targets', a => {
		checkTargets(a, `
emit = (n:Int32):Void { n >> out };
maybe = (n:Int32,s:String):String | Void { n % 2 == 0 ? s : emit(n) };
fallback = (n:Int32):String { n >> out; next 'z' };
main {
	(maybe(1,'a') ?? fallback(5)) >> out;
	(maybe(2,'b') ?? fallback(6)) >> out;
	x=maybe(3,'c') ?? fallback(7); x >> out;
	y=maybe(4,'d') ?? fallback(8); y >> out
}`, '15zb37zd');
	});

	s.test('record pipe array owners survive allocator reuse across targets', a => {
		const cases = recordPipeCases().map(({ source, expected }) => {
			checkTargets(a, source, expected);
			return { expected, debug: false, sys: { readFile: () => source, readBytes: () => new Uint8Array() } };
		});
		allocationTest(a, false, cases);
		if (hasLinker) allocationTest(a, true, cases);
	});

	function windowModuleCase(name: string, library: string, source: string, expected: string) {
		s.test(name, a => {
			for (const dependency of ['lib.gb', 'lib.gbm'])
				checkTargets(a, `#importmap { @lib = './${dependency}'; }
${source}`, expected, cwd => {
					const file = join(cwd, 'lib.gb');
					writeFileSync(file, library);
					if (dependency === 'lib.gbm') {
						execFileSync(process.execPath, [executable, 'library', 'lib.gb'], { cwd });
						unlinkSync(file);
					}
				});
		});
	}

	windowModuleCase('Slots windows preserve borrowed strings through source and standalone modules',
		`export view = <T>(s: Slots<T>, i: Int32): Buffer<T> { window(s,i,i+1) };`,
		`main { s=Slots<String>(4); set(s,2,'name\${2}'); get(@lib.view(s,2),0) >> out; unset(s,2); occupied(s,2) >> out }`, 'name2false');

	windowModuleCase('Buffer windows borrow through source and standalone module boundaries',
		`export sub = <T>(b: Buffer<T>, i: Int32): Buffer<T> { window(b,i,length(b)) };
export read = (b: Buffer<Int32>): Int32 { get(b,0) };`,
		`main { b = Buffer<Int32>(2); set(b,1,7); w = @lib.sub(b,1); @lib.read(w) >> out }`, '7');

	windowModuleCase('window-free library wrappers preserve reordered borrowed windows across calls',
		`first = (a:Buffer<Int32>):Int32 { get(a,0) };
export both = (a:Buffer<Int32>, b:Buffer<Int32>):Int32 { first(a)+length(b) }`,
		`run = (n:Int32):Int32 {
	b=Buffer<Int32>(3); set(b,2,7); x=window(b,0,2); y=window(b,2,3);
	next n==0 ? @lib.both(y,x) : run(n-1)
};
main { run(1) >> out }`, '9');

	s.test('Buffer windows use no LLVM heap allocations and preserve the source owner', a => {
		const src = `sub = <T>(b: Buffer<T>, i: Int32): Buffer<T> { window(b,i,length(b)) };
main {
	b = Buffer<String>(3); set(b,1,'first'); set(b,2,'second');
	'B' >> out; w = sub(b,1); e = window(w,2,2); one = window(w,0,1);
	(length(e) == 0 && length(w) == 2 ? get(one,0) : 'bad') >> out;
	get(w,1) >> out; '!' >> out; get(b,1) >> out
}`;
		const sparse = `sub = <T>(b: Slots<T>, i: Int32): Buffer<T> { window(b,i,i+2) };
main {
	b = Slots<String>(5); set(b,1,'first'); set(b,2,'second');
	'B' >> out; w = sub(b,1); e = window(b,5,5); one = window(w,0,1);
	(length(e) == 0 && length(w) == 2 ? get(one,0) : 'bad') >> out;
	get(w,1) >> out; '!' >> out; get(b,1) >> out
}`;
		const cases = [src, sparse].map(source => ({
			sys: { readFile: () => source, readBytes: () => new Uint8Array() },
			debug: false, expected: 'firstsecond!0first',
		}));
		allocationTest(a, false, cases);
		if (hasLinker) allocationTest(a, true, cases);
	});

	s.test('mutable buffer calls from source and standalone bundles across targets', a => {
		for (const dependency of ['lib.gb', 'lib.gbm'])
			checkTargets(a, `#importmap { @lib = './${dependency}'; }
main { b = Buffer<Int32>(1); @lib.put(b) >> out }`, '5', cwd => {
				const file = join(cwd, 'lib.gb');
				writeFileSync(file, 'export put = (b: var Buffer<Int32>): Int32 { set(b,0,5); next get(b,0) };');
				if (dependency === 'lib.gbm') {
					execFileSync(process.execPath, [executable, 'library', 'lib.gb'], { cwd });
					unlinkSync(file);
				}
			});
	});

	s.test('matrix cell counts reject invalid dimensions across targets', a => {
		const source = readFileSync(new URL('../../compiler/stdlib/matrix.gb', import.meta.url), 'utf8');
		const helper = source.match(/^matrixCellCount = [\s\S]*?^};/m);
		a.ok(helper);
		const cases = [
			[3, 3, 9],
			[2, 3, 6],
			[0, 3, 0],
			[3, 0, 0],
			[-1, 0, -1],
			[0, -1, -1],
			[2147483647, 1, 2147483647],
			[1073741823, 2, 2147483646],
			[1073741824, 2, -1],
			[46341, 46341, -1],
		];
		const calls = cases.map(([rows, columns]) => `matrixCellCount(${rows}, ${columns}) >> out`);
		checkTargets(a, `${helper?.[0]}\nmain { ${calls.join('; ')} }`, cases.map(c => c[2]).join(''));
	});

	const grid = `type Grid = [ cells: Buffer<Float32> ];
extend Grid (r: Int32, c: Int32): own Grid { [ cells = Buffer<Float32>(r*c) ] };`;

	s.test('generic positional parameters drop Void across targets', a => {
		checkTargets(a, 'read = <T>(x:T,b:[Void,T]):T { x }; main { read(1,2) >> out }', '1');
		checkTargets(a, 'read = <T>(x:T,b:[Void,T,Bool]):T { x }; main { read(1,[2,true]) >> out }', '1');
	});

	s.test('implicit generic record results from source and standalone bundles across targets', a => {
		for (const dependency of ['box.gb', 'box.gbm'])
			checkTargets(a, `#importmap { @lib = './${dependency}'; }
(Box) = @lib;
main { b=Box<Int32>(); b.n >> out }`, '0', cwd => {
				const file = join(cwd, 'box.gb');
				writeFileSync(file, `export type Box<T> = [x:Array<T>,n:Int32];
extend Box <T>():own Box<T> { [x=Array<T>(0),n=0] };`);
				if (dependency === 'box.gbm') {
					execFileSync(process.execPath, [executable, 'library', 'box.gb'], { cwd });
					unlinkSync(file);
				}
			});
	});

	s.test('explicit generic record constructors across targets', a => {
		checkTargets(a, `type Box<T> = [x:Array<T>,n:Int32];
extend Box <T>():own Box<T> { [x=Array<T>(0),n=0] };
main { b=Box<Int32>(); b.n >> out }`, '0');
		checkTargets(a, `type Box<T> = [x:T,n:Int32];
extend Box <U>(v:U):own Box<U> { Box<U>([x=v,n=0]) };
main { b=Box<Int32>(7); b.x >> out }`, '7');
		checkTargets(a, `type Pair<T> = [x:T,y:T];
type Box<T> = [x:T,n:Int32];
extend Box <U>(p:Pair<U>):own Box<U> { [x=p.x,n=2] };
main { p=Pair<Int32>([x=4,y=3]); b=Box<Int32>(p); b.x >> out }`, '4');
		checkTargets(a, `type Pair<T> = [x:T,y:T];
type Box<T> = [n:Int32,m:Int32];
extend Box <U>():own Box<Pair<U> > { [n=1,m=2] };
main { b=Box<Pair<Int32> >(); b.n >> out }`, '1');
		checkTargets(a, `type Pair<K,V> = [a:Buffer<K>,b:Buffer<V>];
extend Pair <X,Y>():own Pair<X,Y> { [a=Buffer<X>(2),b=Buffer<Y>(2)] };
main {
	p=Pair<Int32,Float64>(); q=Pair<Float64,Int32>();
	set(p.a,1,7); set(q.a,1,2.5); set(q.b,1,8);
	get(p.a,1) >> out; get(q.a,1) >> out; get(q.b,1) >> out
}`, '72.58');
	});

	s.test('record constructor extensions across targets', a => {
		const source = (call: string) => `${grid}
main { m = ${call}; length(m.cells) >> out }`;
		checkTargets(a, source('Grid(2,3)'), '6');
		checkTargets(a, source('2 -> Grid(3)'), '6');
		checkTargets(a, source('Grid([ cells = Buffer<Float32>(4) ])'), '4');
		for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const)
			for (const call of ['Grid(2,3,4)', '2 -> Grid(3,4)']) {
				const { errors, bytes, ir } = Program().compile(source(call), { target });
				a.ok(errors.some(error => error.message.includes('No matching overload for Grid')));
				a.ok(!bytes && !ir);
			}
	});

	s.test('record constructor extensions enforce moves and returned borrows', a => {
		const pre = `type Grid = [ cells: Buffer<Float32> ];
extend Grid (b: own Buffer<Float32>): own Grid { [ cells = b ] };
extend Grid (g: Grid, n: Int32): Grid { g };
consumeGrid = (g: own Grid): Int32 { length(g.cells) };`;
		for (const [move, borrow] of [['Grid(b)', 'Grid(m,1)'], ['b -> Grid()', 'm -> Grid(1)']]) {
			const source = (body: string) => `${pre}
main { b = Buffer<Float32>(3); m = ${move}; v = ${borrow}; ${body} }`;
			checkTargets(a, source('length(v.cells) >> out; consumeGrid(m) >> out'), '33');
			for (const body of [
				'length(v.cells) >> out; length(b) >> out; consumeGrid(m) >> out',
				'consumeGrid(m) >> out; length(v.cells) >> out',
			]) {
				const { errors } = Program().compile(source(body));
				a.ok(errors.some(error => error.message.includes('used after')));
			}
		}
	});

	s.test('record constructor extensions check nested mutable arguments', a => {
		const source = (call: string) => `type Grid = [ cells: Buffer<Float32> ];
extend Grid (a: var Buffer<Float32>, b: var Buffer<Float32>): own Grid { [ cells = Buffer<Float32>(length(a)+length(b)) ] };
size = (g: Grid): Int32 { length(g.cells) };
main { b = Buffer<Float32>(3); ${call} >> out }`;
		for (const call of ['size(Grid(b,b))', 'x = Buffer<Int32>(size(Grid(b,b))); length(x)']) {
			const { errors } = Program().compile(source(call));
			a.ok(errors.some(error => error.message.includes('mutable borrow of "b" overlaps')));
		}
		checkTargets(a, source('c = Buffer<Float32>(4); size(Grid(b,c))'), '7');
	});

	s.test('record constructor extensions reject redundant calls inside capacity expressions', a => {
		const { errors } = Program().compile(`type Grid = [ cells: Buffer<Float32> ];
extend Grid (g: Grid): Grid { g };
size = (g: Grid): Int32 { length(g.cells) };
main { m = Grid([ cells = Buffer<Float32>(3) ]); x = Buffer<Int32>(size(Grid(m))); length(x) >> out }`);
		a.ok(errors.some(error => error.message.includes('Redundant type constructor')));
	});

	s.test('record constructor extensions validate concrete generic arguments', a => {
		checkTargets(a, `${grid}
wrap = <T>(r: T) { m = Grid(r,3); length(m.cells) >> out; n = r -> Grid(4); length(n.cells) >> out };
main { wrap(2) }`, '68');
		for (const call of ['Grid(r)', 'r -> Grid()']) {
			const { errors } = Program().compile(`type Grid = [ cells: Buffer<Float32> ];
extend Grid (g: Grid): Grid { g };
wrap = <T>(r: T) { m = ${call}; length(m.cells) >> out };
main { g = Grid([ cells = Buffer<Float32>(3) ]); wrap(g) }`);
			a.ok(errors.some(error => error.message.includes('Redundant type constructor')));
		}
	});

	s.test('specialized record constructors enforce concrete ownership contracts', a => {
		const pre = `type Grid = [ cells: Buffer<Float32> ];
extend Grid (b: own Buffer<Float32>, n: Int32): own Grid { [ cells = b ] };
extend Grid (g: Grid, n: Int32): Grid { g };
extend Grid (n: Int32, b: var Buffer<Float32>): own Grid { [ cells = Buffer<Float32>(length(b)+n) ] };
consumeGrid = (g: own Grid): Int32 { length(g.cells) };`;
		for (const [move, borrow] of [['Grid(b,n)', 'Grid(m,n)'], ['b -> Grid(n)', 'm -> Grid(n)']]) {
			const source = (body: string) => `${pre}
wrap = <T>(n: T) { b = Buffer<Float32>(3); m = ${move}; v = ${borrow}; ${body} };
main { wrap(1) }`;
			checkTargets(a, source('length(v.cells) >> out; consumeGrid(m) >> out'), '33');
			for (const [body, message] of [
				['length(v.cells) >> out; length(b) >> out; consumeGrid(m) >> out', 'used after move'],
				['consumeGrid(m) >> out; length(v.cells) >> out', 'used after its value moved'],
			] as const)
				a.ok(Program().compile(source(body)).errors.some(error => error.message.includes(message)));
			const embedded = Program().compile(`${pre}
wrap = <T>(n: T) { b = Buffer<Float32>(3); m = ${move}; box = [item = (${borrow})]; consumeGrid(m) >> out; length(box.item.cells) >> out };
main { wrap(1) }`);
			a.ok(embedded.errors.some(error => error.message.includes('cannot embed borrowed result')));
		}
		for (const call of ['Grid(m,n)', 'm -> Grid(n)']) {
			const { errors } = Program().compile(`${pre}
wrap = <T>(m: Grid, n: T): own Grid { ${call} };
main { m = Grid([ cells = Buffer<Float32>(3) ]); consumeGrid(wrap(m,1)) >> out }`);
			a.ok(errors.some(error => error.message.includes('emits a borrowed value')));
		}
		const { errors } = Program().compile(`${pre}
wrap = <T>(n: T, b: Buffer<Float32>) { m = n -> Grid(b); consumeGrid(m) >> out };
main { b = Buffer<Float32>(3); wrap(1,b) }`);
		a.ok(errors.some(error => error.message.includes('cannot mutably borrow shared binding')));
	});

	s.test('record constructor extensions release owned locals in direct Wasm', (a: TestApi) => {
		const { bytes, errors } = Program().compile(`${grid}
step = (n: Int32): Int32 { m = Grid(n,3); next length(m.cells) };
spin = (n: Int32, acc: Int32): Int32 { n == 0 ? acc : spin(n - 1, acc + step(10)) };
main { spin(10000, 0) >> out }`);
		a.equal(errors.length, 0);
		a.assert(bytes);
		const result = runWasm(bytes, text => a.equal(text, '300000'));
		a.ok(result.pages <= 3);
	});

	s.test('record constructor extensions stay local to the declaring type across targets', a => {
		const library = (offset: number) => `${grid.replace('r*c', `r*c+${offset}`)}
export size = (r: Int32): Int32 { m = Grid(r,3); next length(m.cells) };`;
		checkTargets(a, `#importmap { @a = './a.gb'; @b = './b.gb'; }
main { @a.size(2) >> out; @b.size(2) >> out }`, '78', cwd => {
			writeFileSync(join(cwd, 'a.gb'), library(1));
			writeFileSync(join(cwd, 'b.gb'), library(2));
		});
	});

	s.test('record constructor extensions resolve through nested imports across targets', a => {
		checkTargets(a, '(size) = @.use; main { size(2) >> out }', '6', cwd => {
			writeFileSync(join(cwd, 'model.gb'), `export ${grid}`);
			writeFileSync(join(cwd, 'use.gb'), '(Grid) = @.model; export size = (r: Int32): Int32 { m = Grid(r,3); next length(m.cells) };');
		});
	});

	s.test('inline record pipes reorder only complete label matches across targets', a => {
		checkTargets(a, `main {
	[a=41,b='ok'] >> (b: Int32,x: String) { b >> out; x >> out };
	[a=12,b=34] >> (b,x) { b >> out; x >> out };
	[a=56,b=78] >> (x,a) { x >> out; a >> out };
	[a=90,b='yes'] >> (b,a) { b >> out; a >> out };
	[a=[v=41],b=[v=42]] >> (b,a) { b.v >> out; a.v >> out };
	[a=[v=13],b=[v=24]] >> (x,a) { x.v >> out; a.v >> out }
}`, '41ok12345678yes9042411324');
	});

	s.test('dispatches named subunions in streams and values across targets', a => {
		checkTargets(a, `type Choice = Unsupported | OutOfMemory;
make = (n: Int32): own Choice | Int32 { n == 1 ? Unsupported() : n == 2 ? OutOfMemory() : 3 };
show = (n: Int32) { make(n) >> (e: own Choice) { 'E' >> out } | Int32 { 'N' >> out } };
nested = (n: Int32) { make(n) >> (e: own Choice) { e >> Unsupported { 'U' >> out } | OutOfMemory { 'O' >> out } } | Int32 { 'N' >> out } };
plain = (n: Int32) { make(n) >> Unsupported { 'U' >> out } | OutOfMemory { 'O' >> out } | Int32 { 'N' >> out } };
group = (n: Int32): Int32 { (n >> make >> (e: own Choice) { 1 } | (i: Int32) { i }) };
split = (n: Int32): Int32 { (n >> make >> (e: own Choice) { e >> Unsupported { 1 } | OutOfMemory { 2 } } | (i: Int32) { i }) };
direct = (n: Int32): Int32 { (n >> make >> Unsupported { 1 } | OutOfMemory { 2 } | (i: Int32) { i }) };
main {
	Unsupported() >> (e: own Choice) { 'Y' >> out };
	show(1); show(2); show(3);
	nested(1); nested(2); nested(3);
	plain(1); plain(2); plain(3);
	group(1) >> out; group(2) >> out; group(3) >> out;
	split(1) >> out; split(2) >> out; split(3) >> out;
	direct(1) >> out; direct(2) >> out; direct(3) >> out
}`, 'YEENUONUON113123123');
	});

	s.test('checks grouped string literals in tagged stream and value dispatch', a => {
		checkTargets(a, `type Choice = 'on' | 'off';
make = (n: Int32): 'on' | 'off' | 'other' | Int32 { n == 1 ? 'on' : n == 2 ? 'off' : n == 3 ? 'other' : 0 };
show = (n: Int32) { make(n) >> (e: Choice) { 'E' >> out } | (o: 'other') { 'N' >> out } | Int32 { 'I' >> out } };
read = (n: Int32): Int32 { (n >> make >> (e: Choice) { 1 } | (o: 'other') { 2 } | Int32 { 3 }) };
main { show(1); show(2); show(3); show(4); read(1) >> out; read(3) >> out; read(4) >> out }`, 'EENI123');
	});

	s.test('excludes unrelated strings from literal subunions', a => {
		checkTargets(a, `type Choice = 'on' | 'off';
make = (n: Int32): 'on' | 'off' | 'other' { n == 1 ? 'on' : n == 2 ? 'off' : 'other' };
show = (n: Int32) { make(n) >> (e: Choice) { 'E' >> out } | (o: 'other') { 'N' >> out } };
main { show(1); show(2); show(3) }`, 'EEN');
	});

	s.test('redispatches composed errors through the accepted subunion member', a => {
		checkTargets(a, `type Choice = Error | Int32;
make = (n: Int32): own Unsupported | Int32 | Bool { n == 1 ? Unsupported() : n == 2 ? 3 : true };
show = (n: Int32) { make(n) >> (e: own Choice) { e >> Error { 'E' >> out } | Int32 { 'I' >> out } } | Bool { 'B' >> out } };
main { show(1); show(2); show(3) }`, 'EIB');
	});

	s.test('redispatches a literal widened to a String subunion member', a => {
		checkTargets(a, `type Choice = String | Int32;
make = (n: Int32): 'on' | Int32 | Bool { n == 1 ? 'on' : n == 2 ? 3 : true };
show = (n: Int32) { make(n) >> (e: Choice) { e >> String { 'S' >> out } | Int32 { 'I' >> out } } | Bool { 'B' >> out } };
main { show(1); show(2); show(3) }`, 'SIB');
	});

	s.test('done completes the loop stage while break stops the loop', a => {
		const source = `f = () { loop >> (i:Int32) { i>=3 ? break; i >> out; i==1 ? done; 8 >> out }; 9 >> out }; main { f() }`;
		checkTargets(a, source, '081289');
		checkTargets(a, source.replace('done', 'break'), '0819');
	});

	s.test('forwards inferred generic array streams across targets', a => {
		const source = `items = <T>(a: Buffer<T>) {
	loop >> (i: Int32) { i >= length(a) ? break : get(a, i) }
};
printItem = (s: String): Void { s >> out };
wrap = <T>(a: Buffer<T>) { values(a) };
strings = (a: Buffer<String>) { values(a) };
chain = (a: Buffer<String>) { wrap(a) };
effect = (s: String) { printItem(s) };
main {
	a = Array<String>(2);
	wrap(a) >> out;
	strings(a) >> out;
	values(a) >> out;
	set(a, 0, 'hello');
	values(a) >> out;
	set(a, 1, 'world');
	values(a) >> out;
	values(a) >> (s: String) { s >> out; break };
	'!' >> out;
	items(a) >> printItem;
	values(a) >> (s: String) { s >> out; values(a) >> out };
	wrap(a) >> out;
	strings(a) >> out;
	chain(a) >> (s: String) { s >> out; break };
	effect('!');
	b = Array<Int32>(1);
	set(b, 0, 7);
	wrap(b) >> out
}`;
		const expected = ['hello', 'helloworld', 'hello!', 'helloworld', 'hellohelloworld', 'worldhelloworld',
			'helloworld', 'helloworld', 'hello!', '7'].join('');
		checkTargets(a, source, expected);
	});

	s.test('resource helpers yield to program names without shadowing test assertions', (a: TestApi) => {
		const directory = mkdtempSync(join(process.cwd(), '.gbc-test-names-'));
		try {
			const path = join(directory, 'names.gb');
			writeFileSync(path, `type Pair = [n: Int32];
export pipe = (): Int32 { 42 };
export equal = (n: Int32): Int32 { n };
#test { v: Pair = [n = pipe()]; equal(check(v.n), 42); ok(true) }
export check = (n: Int32): Int32 { n };
export ok = (n: Int32): Int32 { n };`);
			for (const flags of [[], ['--native']])
				a.equal(execFileSync(process.execPath, [executable, 'test', ...flags, path], { encoding: 'utf8' }), 'ok\n');
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	s.test('native matrix identity lowers labeled records from the bundled standard library', a => {
		const cwd = mkdtempSync(join(process.cwd(), '.gbc-matrix-'));
		try {
			writeFileSync(join(cwd, 'matrix.gb'), 'main { m = @matrix.identity(3); length(m.values) >> out }');
			execFileSync(process.execPath, [executable, 'build', '--native', 'matrix.gb'], { cwd });
			a.equal(execFileSync(join(cwd, 'matrix'), [], { cwd, encoding: 'utf8' }), '9');
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});


	s.test('checked Float64 constructors preserve recoverable results across backends', (a: TestApi) => {
		const root = new URL('../../compiler/stdlib/', import.meta.url).pathname;
		const packaged = readFileSync(new URL('./stdlib.gbm', import.meta.url));
		const directory = mkdtempSync(join(process.cwd(), '.gbc-float-'));
		const result = 'own Float64 | InvalidFloat | NumericOverflow';
		const extension = `
export fromSource = (s: String): ${result} { Float64(s) };`;
		const imported = `
export convert = <T>(s: T): ${result} { Float64(s) };
export recurse = (s: String, n: Int32): ${result} {
	n == 0 ? (s -> Float64()) : recurse(s, n - 1)
};`;
		const calls = ['Float64(ARG)', 'ARG -> Float64()', 'ARG >> { Float64($) }', 'fromSource(ARG)', 'lib.convert(ARG)', 'lib.recurse(ARG, 2)'];
		const main = `lib = @.lib;
extend Float64 (b: Bool): Float64 { b ? 3.5 : 0.0 };
main {
	${calls.flatMap(call => ["'1.25'", "'bad'", "'1e999'"].map(value =>
		`${call.replace('ARG', value)} >> Float64 { $ >> out } | InvalidFloat { 'I' >> out } | NumericOverflow { 'O' >> out };`)).join('\n')}
	Float64(2) >> out;
	Float64(true) >> out
}`;
		const sys = {
			readFile: (path: string) => path === '/lib.gb' ? imported : main,
			readBytes: (path: string): never => { throw new Error(path); },
		};
		try {
			const bundle = buildStdlibBundle(join(root, 'index.gb'), join(root, 'test.gb'), {
				readFile: path => readFileSync(path, 'utf8').replace(
					`extend Float64 (s: String): ${result} {`, "$& '!' >> out; next",
				) + (path.endsWith('/index.gb') ? extension : ''),
				readBytes: path => readFileSync(path),
			});
			const compiler = createCompiler(bundle);
			const bare = compiler.Program().compile("f = (): Float64 { Float64('ok') }; main { f() >> out }");
			a.ok(bare.errors.some(e => e.message.includes('InvalidFloat')), bare.errors[0]?.message);
			for (const target of ['wasm', 'llvm', 'llvm-wasm'] as const) {
				if (target === 'llvm-wasm' && !hasLinker) continue;
				const compiled = compiler.Program({ sys }).compileFile('/main.gb', { target });
				a.equalValues(compiled.errors, []);
				const artifact = join(directory, target);
				const expected = '!1.25!I!O'.repeat(calls.length) + '2.03.5';
				if (target === 'llvm') {
					a.assert(compiled.ir);
					buildNative(compiled.ir, artifact);
					a.equal(execFileSync(artifact, { encoding: 'utf8' }), expected);
				} else {
					if (compiled.ir) buildLlvmWasm(compiled.ir, artifact);
					const output: string[] = [];
					runWasm(compiled.bytes ?? readFileSync(artifact), text => output.push(text));
					a.equal(output.join(''), expected);
				}
			}
		} finally {
			createCompiler(packaged);
			rmSync(directory, { recursive: true, force: true });
		}
	});

	s.test('both Wasm backends evaluate transfer arguments and resume after Unsupported', (a: TestApi) => {
		const root = new URL('../../compiler/stdlib/', import.meta.url).pathname;
		const packaged = readFileSync(new URL('./stdlib.gbm', import.meta.url));
		const directory = mkdtempSync(join(process.cwd(), '.gbc-disabled-'));
		try {
			const opaqueTokenBundle = buildStdlibBundle(join(root, 'index.gb'), join(root, 'test.gb'), {
				readFile: path => readFileSync(path, 'utf8').replaceAll('h: NativeHandle', 'h: IoError'),
				readBytes: path => readFileSync(path),
			});
			const compiler = createCompiler(opaqueTokenBundle);
			const source = `
				arg = (i: Int32): Int32 { i >> out; next i };
				main {
					token = IoError();
					b = Buffer<Uint8>(1);
					setNonblocking(token) >> out;
					readInto(token, b, arg(1), arg(2)) >> out;
					writeFrom(token, b, arg(3), arg(4)) >> out;
					'after' >> out
				}`;
			for (const target of ['wasm', 'llvm-wasm'] as const) {
				if (target === 'llvm-wasm' && !hasLinker) continue;
				const result = compiler.Program().compile(source, { target, nativeOS: 'linux' });
				a.equalValues(result.errors, []);
				const linked = join(directory, 'disabled.wasm');
				if (result.ir) buildLlvmWasm(result.ir, linked);
				const output: string[] = [];
				runWasm(result.bytes ?? readFileSync(linked), text => output.push(text.replace(/ at .*/, '')));
				a.equalValues(output, ['Unsupported', '1', '2', 'Unsupported', '3', '4', 'Unsupported', 'after']);
			}
		} finally {
			createCompiler(packaged);
			rmSync(directory, { recursive: true, force: true });
		}
	});

	s.test('Socket accept and TCP completion share stream failure mappings', (a: TestApi) => {
		const stream = readFileSync(new URL('../../compiler/stdlib/stream.gb', import.meta.url), 'utf8');
		const result = Program().compile(`${stream}
			check = (value: own StreamHostResult) {
				stream(value) >> NativeHandle { 'handle' >> out } | Closed { 'closed' >> out }
					| WouldBlock { 'wait' >> out } | Interrupted { 'retry' >> out }
					| IoError { 'io' >> out } | Unsupported { 'unsupported' >> out }
					| OutOfMemory { 'oom' >> out }
			};
			main {
				check(-2); check(-5); check(-6); check(-1); check(42);
				check(Unsupported()); check(OutOfMemory())
			}`);
		a.equalValues(result.errors, []);
		a.assert(result.bytes);
		const output: string[] = [];
		runWasm(result.bytes, text => output.push(text));
		a.equalValues(output, ['closed', 'wait', 'retry', 'io', 'io', 'unsupported', 'oom']);
	});

	s.test('Socket disabled targets evaluate arguments and resume after Unsupported', (a: TestApi) => {
		const source = `arg = (n: Int32): Int32 { n >> out; next n };
			export path = (): String { 'P' >> out; next 'disabled.socket' };
			main {
				@unix.listen(path(),arg(4)) >> Listener { 'bad' >> out } | Unsupported { 'U' >> out }
					| IoError { 'bad' >> out } | InvalidRange { 'bad' >> out } | OutOfMemory { 'bad' >> out };
				@unix.connect(path()) >> NativeHandle { 'bad' >> out } | Unsupported { 'U' >> out } | WouldBlock { 'bad' >> out }
					| IoError { 'bad' >> out } | InvalidRange { 'bad' >> out } | OutOfMemory { 'bad' >> out };
				@tcp.listen('127.0.0.1',arg(1),arg(2)) >> Listener { 'bad' >> out } | Unsupported { 'U' >> out }
					| IoError { 'bad' >> out } | InvalidRange { 'bad' >> out } | OutOfMemory { 'bad' >> out };
				@tcp.connect('127.0.0.1',arg(3)) >> Pending { 'bad' >> out } | Unsupported { 'U' >> out }
					| IoError { 'bad' >> out } | InvalidRange { 'bad' >> out } | OutOfMemory { 'bad' >> out };
				'after' >> out
			}`;
		const program = Program();
		const cwd = mkdtempSync(join(process.cwd(), '.gbc-disabled-tcp-'));
		const artifact = join(cwd, 'disabled');
		const expected = 'P4UPU12U3Uafter';
		try {
			for (const target of ['wasm', 'llvm-wasm'] as const) {
				if (target === 'llvm-wasm' && !hasLinker) continue;
				const result = program.compile(source, { target });
				if (result.ir) buildLlvmWasm(result.ir, artifact);
				const bytes = result.bytes ?? readFileSync(artifact);
				const output: string[] = [];
				runWasm(bytes, chunk => output.push(chunk));
				a.equal(output.join(''), expected);
				a.equalValues(WebAssembly.Module.imports(new WebAssembly.Module(bytes)).map(i => i.name), ['out_buffer']);
			}
			for (const nativeOS of [undefined, 'darwin'] as const) {
				const result = program.compile(source, { target: 'llvm', nativeOS });
				a.assert(result.ir);
				a.ok(!result.ir.includes('@socket('));
				buildNative(result.ir, artifact);
				a.equal(execFileSync(artifact, [], { encoding: 'utf8', timeout: 10000 }), expected);
			}
			const isolated = program.compileTest('export ' + source.replace('main {', '#test {') + ' export target = (): Int32 { 1 };',
				{ target: 'llvm', nativeOS: 'linux' });
			a.assert(isolated.ir);
			a.ok(!isolated.ir.includes('@socket('));
			const output: string[] = [];
			runNativeTests(isolated.ir, chunk => output.push(chunk));
			a.equal(output.join(''), expected);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	s.test('TCP loopback, stream batches and isolated targets through packaged CLI', (a: TestApi) => {
		const cwd = mkdtempSync(join(process.cwd(), '.gbc-tcp-'));
		const options = { cwd, encoding: 'utf8', timeout: 15000 } as const;
		const cli = (...args: string[]) => execFileSync(process.execPath, [executable, ...args], options);
		try {
			writeFileSync(join(cwd, 'tcp.gb'), readFileSync(new URL('../../cli/test-tcp.gb', import.meta.url)));
			a.equal(cli('run', 'tcp.gb'), 'unsupported');
			if (hasLinker) {
				cli('build', '--llvm-wasm', 'tcp.gb');
				a.equal(cli('run', 'tcp.wasm'), 'unsupported');
			}
			cli('build', '--native', 'tcp.gb');
			a.equal(execFileSync(join(cwd, 'tcp'), [], options), process.platform === 'linux' ? '420255eofok' : 'unsupported');
			writeFileSync(join(cwd, 'isolated.gb'), `#test {
				@tcp.listen('127.0.0.1',0,1) >> Listener { ok(false) } | Unsupported { ok(true) }
					| InvalidRange { ok(false) } | OutOfMemory { ok(false) } | IoError { ok(false) };
				@tcp.connect('127.0.0.1',1) >> Pending { ok(false) } | Unsupported { ok(true) }
					| InvalidRange { ok(false) } | OutOfMemory { ok(false) } | IoError { ok(false) }
			}
			export target = (): Int32 { 1 };`);
			a.equal(cli('test', '--native', 'isolated.gb'), 'ok\n');
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	if (process.platform === 'linux') s.test('packaged Unix clients and listeners exchange bytes with Node', (a: TestApi) => {
		const cwd = mkdtempSync(join(process.cwd(), '.gbc-unix-'));
		try {
			writeFileSync(join(cwd, 'unix.gb'), readFileSync(new URL('../../cli/test-unix.gb', import.meta.url)));
			execFileSync(process.execPath, [executable, 'build', '--native', 'unix.gb'], { cwd });
			const peer = new URL('../../cli/test-unix.mjs', import.meta.url).pathname;
			execFileSync(process.execPath, [peer], { cwd, timeout: 15000 });
			a.ok(!existsSync(join(cwd, 'λ')));
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	if (process.platform === 'linux') s.test('TCP faults, mixed readiness, backpressure and leak checks', (a: TestApi) => {
		const cwd = mkdtempSync(join(process.cwd(), '.gbc-tcp-'));
		try {
			const host = nativeToolchain('linux', process.arch);
			const artifact = join(cwd, 'tcp');
			const wrapper = new URL('../../cli/test-tcp.c', import.meta.url).pathname;
			const wrap = 'malloc calloc free socket connect getpeername accept4 close open flock openat listen unlink fcntl'.split(' ').map(name => '-Wl,--wrap=' + name);
			for (const fixture of ['tcp', 'tcp-faults', 'unix-faults']) {
				const faults = fixture === 'tcp-faults';
				const unix = fixture === 'unix-faults';
				const source = readFileSync(new URL(`../../cli/test-${fixture}.gb`, import.meta.url), 'utf8');
				const result = Program().compile(source, { target: 'llvm', nativeOS: 'linux' });
				a.equalValues(result.errors, []);
				a.assert(result.ir);
				const object = artifact + '.o';
				if (process.arch !== 'x64') compileObject(result.ir, '-mtriple=x86_64-linux-gnu', artifact + '.x64.o');
				compileObject(result.ir, '-mtriple=' + host.target, object);
				execFileSync(host.command, [...host.args, wrapper, ...wrap, object, '-o', artifact]);
				const env = { ...process.env, UNIX_FAULTS: unix ? '1' : undefined, TCP_FAULTS: faults ? '1' : undefined };
				a.equal(execFileSync(artifact, [], { cwd, env, encoding: 'utf8', timeout: 15000 }), unix ? 'ok' : faults ? 'resetbrokenok' : '420255eofok');
			}
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	s.test('event step uses existing clock and reports disabled readiness without resource imports', (a: TestApi) => {
		const source = `
			main {
				@event.create(1,0) >> (q: own @event.Loop) {
					@event.rearm(q,pollWrite,0.0) >> InvalidRange { done } | Int64 { 'bad' >> out }
						| Busy { 'bad' >> out } | Closed { 'bad' >> out };
					@event.step(q,0) >> Int64 { $ >> out } | Unsupported { 'unsupported' >> out }
						| Busy { 'bad' >> out } | InvalidRange { 'bad' >> out } | IoError { 'bad' >> out }
						| Closed { 'bad' >> out } | Interrupted { 'bad' >> out } | OutOfMemory { 'bad' >> out }
				} | Error { 'bad' >> out }
			}`;
		const cwd = mkdtempSync(join(process.cwd(), '.gbc-event-'));
		const options = { cwd, encoding: 'utf8', timeout: 10000 } as const;
		const cli = (...args: string[]) => execFileSync(process.execPath, [executable, ...args], options);
		try {
			const program = Program();
			const direct = program.compile(source);
			a.assert(direct.bytes);
			a.equalValues(WebAssembly.Module.imports(new WebAssembly.Module(direct.bytes)).map(i => i.name).sort(),
				['monotonicMilliseconds', 'out_buffer']);
			for (const nativeOS of [undefined, 'darwin'] as const) {
				const result = program.compile(source, { target: 'llvm', nativeOS });
				a.equalValues(result.errors, []);
				a.assert(result.ir);
				a.ok(!result.ir.includes('@poll(') && !result.ir.includes('@gb.poll('));
			}
			writeFileSync(join(cwd, 'probe.gb'), source);
			a.equal(cli('run', 'probe.gb'), 'unsupported');
			if (hasLinker) {
				cli('build', '--llvm-wasm', 'probe.gb');
				a.equal(cli('run', 'probe.wasm'), 'unsupported');
			}
			cli('build', '--native', 'probe.gb');
			a.equal(execFileSync(join(cwd, 'probe'), [], options), nativeEvents ? '0' : 'unsupported');
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	s.test('signal source reports Unsupported on disabled targets', (a: TestApi) => {
		const source = `main {
			@process.signals() >> NativeHandle { @process.readSignal($) >> Int32 { $ >> out } | Error { 'bad' >> out } }
				| Unsupported { 'unsupported' >> out } | Busy { 'busy' >> out }
				| IoError { 'io' >> out } | OutOfMemory { 'oom' >> out }
		}`;
		const cwd = mkdtempSync(join(process.cwd(), '.gbc-signals-'));
		const options = { cwd, encoding: 'utf8', timeout: 10000 } as const;
		const cli = (...args: string[]) => execFileSync(process.execPath, [executable, ...args], options);
		try {
			for (const nativeOS of [undefined, 'darwin'] as const) {
				const result = Program().compile(source, { target: 'llvm', nativeOS });
				a.equalValues(result.errors, []);
				a.assert(result.ir);
				a.ok(!result.ir.includes('@signalfd') && !result.ir.includes('@gb.readSignal'));
			}
			writeFileSync(join(cwd, 'probe.gb'), source);
			a.equal(cli('run', 'probe.gb'), 'unsupported');
			if (hasLinker) {
				cli('build', '--llvm-wasm', 'probe.gb');
				a.equal(cli('run', 'probe.wasm'), 'unsupported');
			}
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	s.test('signal source wakes event waits and restores state after failure, release and drop', (a: TestApi) => {
		if (process.platform !== 'linux') a.ok(true);
		else {
			const cwd = mkdtempSync(join(process.cwd(), '.gbc-signals-'));
			try {
				const source = readFileSync(new URL('../../cli/test-signals.gb', import.meta.url), 'utf8');
				const wrapper = new URL('../../cli/test-signals.c', import.meta.url).pathname;
				const host = nativeToolchain('linux', process.arch);
				const artifact = join(cwd, 'signals');
				const wrap = 'open flock signalfd pthread_sigmask poll'.split(' ').map(name => '-Wl,--wrap=' + name);
				for (const debug of [false, true]) {
					const result = Program({ debug }).compile(source, { target: 'llvm', nativeOS: 'linux' });
					a.equalValues(result.errors, []);
					a.assert(result.ir);
					if (process.arch !== 'x64') compileObject(result.ir, '-mtriple=x86_64-linux-gnu', artifact + '.x64.o');
					compileObject(result.ir, '-mtriple=' + host.target, artifact + '.o');
					execFileSync(host.command, [...host.args, wrapper, ...wrap, artifact + '.o', '-o', artifact]);
					a.equal(execFileSync(artifact, [], { cwd, encoding: 'utf8', timeout: 10000 }), 'ok');
				}
			} finally {
				rmSync(cwd, { recursive: true, force: true });
			}
		}
	});

	s.test('process launch, routed streams, child ownership and terminal status', (a: TestApi) => {
		if (process.platform !== 'linux') a.ok(true);
		else {
			const cwd = mkdtempSync(join(process.cwd(), '.gbc-process-'));
			try {
				const source = readFileSync(new URL('../../cli/test-process.gb', import.meta.url), 'utf8');
				const helper = new URL('../../cli/test-process.c', import.meta.url).pathname;
				const host = nativeToolchain('linux', process.arch);
				const artifact = join(cwd, 'process');
				mkdirSync(join(cwd, 'sub'));
				execFileSync(host.command, [...host.args, '-DPROBE', helper, '-o', join(cwd, 'probe')]);
				for (const debug of [false, true]) {
					const result = Program({ debug }).compile(source, { target: 'llvm', nativeOS: 'linux' });
					a.equalValues(result.errors, []);
					a.assert(result.ir);
					if (process.arch !== 'x64') compileObject(result.ir, '-mtriple=x86_64-linux-gnu', artifact + '.x64.o');
					compileObject(result.ir, '-mtriple=' + host.target, artifact + '.o');
					const fallback = ['-DFALLBACK', '-Wl,--wrap=syscall,--wrap=poll'];
					for (const flags of [[], fallback, [...fallback, '-DNO_GROUP'], [...fallback, '-DNO_PIDFD'], ['-DNO_SOCKET', '-Wl,--wrap=socketpair']]) {
						execFileSync(host.command, [...host.args, helper, artifact + '.o', '-Wl,--wrap=flock,--wrap=calloc,--wrap=read,--wrap=write', ...flags, '-o', artifact]);
						writeFileSync(join(cwd, 'input'), 'z');
						writeFileSync(join(cwd, 'redirect'), '');
						const env = { ...process.env, VALUE: 'parent' };
						a.equal(execFileSync(artifact, [], { cwd, env, encoding: 'utf8', timeout: 10000 }), 'ok');
						a.equal(readFileSync(join(cwd, 'redirect'), 'utf8'), 'xyz');
					}
				}
			} finally {
				rmSync(cwd, { recursive: true, force: true });
			}
		}
	});

	s.test('process launch fails safely without pidfd or group support', (a: TestApi) => {
		if (process.platform !== 'linux') a.ok(true);
		else {
			const cwd = mkdtempSync(join(process.cwd(), '.gbc-process-limited-'));
			try {
				const host = nativeToolchain('linux', process.arch);
				const helper = new URL('../../cli/test-process.c', import.meta.url).pathname;
				const artifact = join(cwd, 'process');
				execFileSync(host.command, [...host.args, '-DPROBE', helper, '-o', join(cwd, 'probe')]);
				for (const missing of ['NO_PIDFD', 'NO_GROUP']) {
					const source = `main {
						args = Buffer<String>(1);
						set(args,0,'marker');
						@process.spawn([managedGroup=true,path='/usr/bin/touch',args=args,cwd='',inheritEnvironment=true,environment=Buffer<String>(0),
							stdin=@process.pipe(),stdout=@process.pipe(),stderr=@process.pipe()])
							>> Child { 'unexpected' >> out } | Unsupported { 'unsupported' >> out } | InvalidRange { 'invalid' >> out } | IoError { 'io' >> out } | OutOfMemory { 'oom' >> out };
						@process.spawn([managedGroup=false,path='/bin/true',args=Buffer<String>(0),cwd='',inheritEnvironment=true,environment=Buffer<String>(0),
							stdin=@process.pipe(),stdout=@process.pipe(),stderr=@process.pipe()])
							>> (child: own Child) {
								${missing === 'NO_PIDFD' ? `
									@process.stop(child,10) >> (r: @process.Exited) { 'exit' >> out } | (r: @process.Signaled) { 'signal' >> out }
									| Unsupported { 'missing' >> out } | InvalidRange { 'invalid' >> out } | IoError { 'io' >> out } | OutOfMemory { 'oom' >> out } | Closed { 'closed' >> out };
									@process.watch(child) >> NativeHandle { 'watch' >> out } | Unsupported { 'missing' >> out } | IoError { 'io' >> out } | OutOfMemory { 'oom' >> out };
									@process.signal(child,15) >> Int32 { 'sent' >> out } | Unsupported { 'missing' >> out } | Closed { 'closed' >> out } | InvalidRange { 'invalid' >> out } | IoError { 'io' >> out };
								` : ''}
								@process.wait(child) >> (r: @process.Exited) { r.code >> out } | (r: @process.Signaled) { 'signal' >> out } | Error { 'error' >> out }
							} | Error { 'failed' >> out }
					}`;
					const result = Program().compile(source, { target: 'llvm', nativeOS: 'linux' });
					a.equalValues(result.errors, []);
					a.assert(result.ir);
					if (process.arch !== 'x64') compileObject(result.ir, '-mtriple=x86_64-linux-gnu', artifact + '.x64.o');
					compileObject(result.ir, '-mtriple=' + host.target, artifact + '.o');
					execFileSync(host.command, [...host.args, helper, artifact + '.o', '-Wl,--wrap=flock,--wrap=calloc,--wrap=read,--wrap=write,--wrap=syscall', '-DFALLBACK', '-DLIMITED', '-D' + missing, '-o', artifact]);
					const env = { ...process.env, VALUE: 'parent' };
					a.equal(execFileSync(artifact, [], { cwd, env, encoding: 'utf8', timeout: 10000 }),
						missing === 'NO_PIDFD' ? 'unsupportedmissingmissingmissing0' : 'unsupported0');
					a.ok(!existsSync(join(cwd, 'marker')));
				}
			} finally {
				rmSync(cwd, { recursive: true, force: true });
			}
		}
	});

	s.test('process supervision on Apple Silicon', (a: TestApi) => {
		const cwd = mkdtempSync(join(process.cwd(), '.gbc-darwin-process-'));
		try {
			const source = readFileSync(new URL('../../cli/test-process.gb', import.meta.url), 'utf8');
			const helper = new URL('../../cli/test-process.c', import.meta.url).pathname;
			const host = appleSilicon ? nativeToolchain('darwin', 'arm64') : undefined;
			const artifact = join(cwd, 'process');
			mkdirSync(join(cwd, 'sub'));
			if (host) execFileSync(host.command, [...host.args, '-DPROBE', helper, '-o', join(cwd, 'probe')]);
			for (const debug of [false, true]) {
				const result = Program({ debug }).compile(source, { target: 'llvm', nativeOS: 'darwin', nativeArch: 'arm64' });
				a.equalValues(result.errors, []);
				a.assert(result.ir);
				for (const name of ['posix_spawn', 'kevent', 'waitid', 'kill']) a.ok(result.ir.includes('@' + name + '('));
				a.ok(!/@(signalfd|syscall|__errno_location|fork|execve)\b/.test(result.ir));
				compileObject(result.ir, '-mtriple=' + (host?.target ?? 'arm64-apple-macos11'), artifact + '.o');
				if (!host) continue;
				execFileSync(host.command, [...host.args, helper, artifact + '.o', '-o', artifact]);
				const env = { ...process.env, VALUE: 'parent', TEST_PIDFD: 'yes', TEST_GROUP: 'yes', TEST_DARWIN: 'yes' };
				a.equal(execFileSync(artifact, [], { cwd, env, encoding: 'utf8', timeout: 15000 }), 'ok');
			}
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	s.test('process operations are disabled on unsupported targets', (a: TestApi) => {
		const source = `main {
			@process.spawn([managedGroup=false,path='/bin/true',args=Buffer<String>(0),cwd='',inheritEnvironment=true,environment=Buffer<String>(0),
				stdin=@process.pipe(),stdout=@process.discard(),stderr=@process.inherit()])
				>> (c: own Child) {
					@process.watch(c) >> NativeHandle { 'watch' >> out } | Error { 'error' >> out };
					@process.signal(c,15) >> Int32 { 'sent' >> out } | Error { 'error' >> out };
					@process.stop(c,10) >> (r: @process.Exited) { 'exit' >> out } | (r: @process.Signaled) { 'signal' >> out } | Error { 'error' >> out };
					@process.signalGroup(c,15) >> Int32 { 'sent' >> out } | Error { 'error' >> out };
					@process.status(c) >> (r: @process.Running) { 'running' >> out }
					| (r: @process.Exited) { 'exit' >> out } | (r: @process.Signaled) { 'signal' >> out } | Error { 'error' >> out };
					@process.wait(c) >> (r: @process.Exited) { 'exit' >> out }
					| (r: @process.Signaled) { 'signal' >> out } | Error { 'error' >> out } }
				| Unsupported { 'Unsupported' >> out } | InvalidRange { 'invalid' >> out }
				| IoError { 'io' >> out } | OutOfMemory { 'oom' >> out }
		}`;
		const directory = mkdtempSync(join(process.cwd(), '.gbc-process-disabled-'));
		function verify(source: string, expected: string) {
			for (const target of ['wasm', 'llvm-wasm', 'llvm'] as const) {
				const result = Program().compile(source, { target, nativeOS: 'darwin', nativeArch: target === 'llvm' ? 'x64' : 'arm64' });
				a.equalValues(result.errors, []);
				if (target === 'llvm') {
					a.assert(result.ir);
					a.ok(!/@(fork|waitpid|execve|setsid|syscall|gb\.watch|gb\.signal|pipe2|dup2)\b/.test(result.ir));
					const artifact = join(directory, 'disabled');
					buildNative(result.ir, artifact);
					a.equal(execFileSync(artifact, [], { encoding: 'utf8', timeout: 10000 }), expected);
					continue;
				}
				const linked = join(directory, 'disabled.wasm');
				if (result.ir) {
					if (!hasLinker) continue;
					buildLlvmWasm(result.ir, linked);
				}
				const output: string[] = [];
				runWasm(result.bytes ?? readFileSync(linked), text => output.push(text));
				a.equal(output.join(''), expected);
			}
			const test = source.replace('main {', '#test {') + ' export target = (): Int32 { 1 };';
			const program = Program();
			for (const result of [
				program.compile(source, { target: 'llvm', nativeOS: 'darwin' }),
				program.compile(source, { target: 'llvm', nativeArch: 'arm64' }),
				program.compileTest(test, { target: 'llvm', nativeOS: 'darwin', nativeArch: 'arm64' }),
			]) {
				a.assert(result.ir);
				a.ok(!/@(posix_spawn|waitid|kevent|kill)\b/.test(result.ir));
			}
			const isolated = program.compileTest(test, { target: 'llvm', nativeOS: 'linux' });
			a.assert(isolated.ir);
			const output: string[] = [];
			runNativeTests(isolated.ir, chunk => output.push(chunk));
			a.equal(output.join(''), expected);
		}
		const root = new URL('../../compiler/stdlib/', import.meta.url).pathname;
		const packaged = readFileSync(new URL('./stdlib.gbm', import.meta.url));
		const processModule = join(root, 'process.gb');
		try {
			verify(source, 'Unsupported');
			const opaqueTokenBundle = buildStdlibBundle(join(root, 'index.gb'), join(root, 'test.gb'), {
				readFile: path => {
					const text = readFileSync(path, 'utf8');
					return path === processModule ? text.replace(/(take\w+[: =]+\(child: )Child/g, '$1IoError') : text;
				},
				readBytes: path => readFileSync(path),
			}, [join(root, 'time.gb'), processModule]);
			createCompiler(opaqueTokenBundle);
			verify(`main {
				c = IoError();
				${['takeStdin', 'takeStdout', 'takeStderr'].map(op => `@process.${op}(c)
					>> Unsupported { 'Unsupported' >> out } | NativeHandle { 'pipe' >> out }
					| Closed { 'closed' >> out } | OutOfMemory { 'oom' >> out };`).join('\n')}
				'after' >> out
			}`, 'UnsupportedUnsupportedUnsupportedafter');
		} finally {
			createCompiler(packaged);
			rmSync(directory, { recursive: true, force: true });
		}
	});

	s.test('event loop batches ready pipes, bounds admission and recovers from clock and wait errors', (a: TestApi) => {
		if (process.platform !== 'linux') a.ok(true);
		else {
			const cwd = mkdtempSync(join(process.cwd(), '.gbc-event-'));
			try {
				const source = readFileSync(new URL('../../cli/test-event.gb', import.meta.url), 'utf8');
				const wrapper = new URL('../../cli/test-event.c', import.meta.url).pathname;
				const host = nativeToolchain('linux', process.arch);
				const artifact = join(cwd, 'event');
				const wrap = 'open flock close poll clock_gettime'.split(' ').map(name => '-Wl,--wrap=' + name);
				for (const debug of [false, true]) {
					const result = Program({ debug }).compile(source, { target: 'llvm', nativeOS: 'linux' });
					a.equalValues(result.errors, []);
					a.assert(result.ir);
					if (process.arch !== 'x64') compileObject(result.ir, '-mtriple=x86_64-linux-gnu', artifact + '.x64.o');
					compileObject(result.ir, '-mtriple=' + host.target, artifact + '.o');
					execFileSync(host.command, [...host.args, wrapper, ...wrap, artifact + '.o', '-o', artifact]);
					a.equal(execFileSync(artifact, [], { cwd, encoding: 'utf8', timeout: 10000 }), 'ok');
				}
			} finally {
				rmSync(cwd, { recursive: true, force: true });
			}
		}
	});

	s.test('packaged loopback service coordinates file updates and drains excess clients', (a: TestApi) => {
		const cwd = mkdtempSync(join(process.cwd(), '.gbc-service-'));
		const options = { cwd, encoding: 'utf8', timeout: 20000 } as const;
		const cli = (...args: string[]) => execFileSync(process.execPath, [executable, ...args], options);
		try {
			const source = readFileSync(new URL('../../cli/service.gb', import.meta.url), 'utf8');
			writeFileSync(join(cwd, 'service.gb'), source);
			a.equal(cli('run', 'service.gb'), 'Unsupported');
			if (hasLinker) {
				cli('build', '--llvm-wasm', 'service.gb');
				a.equal(cli('run', 'service.wasm'), 'Unsupported');
			}
			cli('build', '--native', 'service.gb');
			if (process.platform === 'linux') {
				if (process.arch !== 'x64') {
					const result = Program().compile(source, { target: 'llvm', nativeOS: 'linux' });
					a.equalValues(result.errors, []);
					a.assert(result.ir);
					compileObject(result.ir, '-mtriple=x86_64-linux-gnu', join(cwd, 'service.x64.o'));
				}
				const peer = new URL('../../cli/test-service.mjs', import.meta.url).pathname;
				execFileSync(process.execPath, [peer], options);
			} else a.equal(execFileSync(join(cwd, 'service'), [], options), 'Unsupported');
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	s.test('packaged bounded HTTP serves fragmented GETs, hands off upgrades and drains stalled peers', serverTest('http'));
	s.test('packaged WebSocket upgrades, exchanges frames and releases stalled peers', serverTest('websocket'));

	function serverTest(name: string) {
		return (a: TestApi) => {
			const cwd = mkdtempSync(join(process.cwd(), '.gbc-http-'));
			const options = { cwd, encoding: 'utf8', timeout: 30000 } as const;
			const cli = (...args: string[]) => execFileSync(process.execPath, [executable, ...args], options);
			try {
				const source = readFileSync(new URL(`../../cli/test-${name}.gb`, import.meta.url), 'utf8');
				writeFileSync(join(cwd, `${name}.gb`), source);
				const imports = () => WebAssembly.Module.imports(new WebAssembly.Module(readFileSync(join(cwd, `${name}.wasm`))))
					.map(i => i.name).sort();
				cli('build', `${name}.gb`);
				a.equalValues(imports(), ['exitHost', 'monotonicMilliseconds', 'out_buffer', 'stdoutHost']);
				a.equal(cli('run', `${name}.wasm`), 'Unsupported');
				if (hasLinker) {
					cli('build', '--llvm-wasm', `${name}.gb`);
					a.equalValues(imports(), ['exitHost', 'out_buffer']);
					a.equal(cli('run', `${name}.wasm`), 'Unsupported');
				}
				cli('build', '--native', `${name}.gb`);
				if (process.platform === 'linux') {
					const result = Program().compile(source, { target: 'llvm', nativeOS: 'linux' });
					a.equalValues(result.errors, []);
					a.assert(result.ir);
					if (process.arch !== 'x64') compileObject(result.ir, '-mtriple=x86_64-linux-gnu', join(cwd, `${name}.x64.o`));
					const host = nativeToolchain('linux', process.arch);
					const object = join(cwd, `${name}.o`);
					compileObject(result.ir, '-mtriple=' + host.target, object);
					const wrapper = new URL(`../../cli/test-${name}.c`, import.meta.url).pathname;
					execFileSync(host.command, [...host.args, wrapper, '-Wl,--wrap=write', ...(name === 'http' ? [] : ['-Wl,--wrap=read']), object, '-o', join(cwd, 'forced')]);
					const peer = new URL(`../../cli/test-${name}.mjs`, import.meta.url).pathname;
					execFileSync(process.execPath, [peer], options);
					execFileSync(process.execPath, [peer, 'forced'], options);
				} else a.equal(execFileSync(join(cwd, name), [], options), 'Unsupported');
			} finally {
				rmSync(cwd, { recursive: true, force: true });
			}
		};
	}

	s.test('packaged event loop matches listener, pending connection and FIFO by ID', (a: TestApi) => {
		if (process.platform !== 'linux') a.ok(true);
		else {
			const cwd = mkdtempSync(join(process.cwd(), '.gbc-event-'));
			const options = { cwd, encoding: 'utf8', timeout: 10000 } as const;
			try {
				writeFileSync(join(cwd, 'mixed.gb'), readFileSync(new URL('../../cli/test-event-mixed.gb', import.meta.url)));
				execFileSync(process.execPath, [executable, 'build', '--native', 'mixed.gb'], options);
				const input = join(cwd, 'input');
				execFileSync('mkfifo', [input]);
				const fd = openSync(input, 'r+');
				try {
					writeFileSync(fd, 'x');
					a.equal(execFileSync(join(cwd, 'mixed'), [], options), 'LPR');
				} finally {
					closeSync(fd);
				}
			} finally {
				rmSync(cwd, { recursive: true, force: true });
			}
		}
	});

	s.test('poll borrows initialized entries and resumes after disabled waits', (a: TestApi) => {
		const cwd = mkdtempSync(join(process.cwd(), '.gbc-poll-'));
		const options = { cwd, encoding: 'utf8', timeout: 10000 } as const;
		const cli = (...args: string[]) => execFileSync(process.execPath, [executable, ...args], options);
		try {
			writeFileSync(join(cwd, 'probe.gb'), `
				arg = (): Int32 { 'arg' >> out; next 0 };
				main {
					b = Array<PollEntry>(8);
					poll(b,arg()) >> Int32 { $ >> out } | Unsupported { 'unsupported' >> out }
						| Closed { 'bad' >> out } | InvalidRange { 'bad' >> out } | Interrupted { 'bad' >> out }
						| OutOfMemory { 'bad' >> out } | IoError { 'bad' >> out };
					'after' >> out
				}`);
			const disabled = 'argunsupportedafter';
			a.equal(cli('run', 'probe.gb'), disabled);
			if (hasLinker) {
				cli('build', '--llvm-wasm', 'probe.gb');
				a.equal(cli('run', 'probe.wasm'), disabled);
			}
			cli('build', '--native', 'probe.gb');
			a.equal(execFileSync(join(cwd, 'probe'), [], options), nativeEvents ? 'arg0after' : disabled);
			if (process.platform === 'linux') {
				const source = readFileSync(new URL('../../cli/test-poll.gb', import.meta.url), 'utf8');
				const host = nativeToolchain(process.platform, process.arch);
				const artifact = join(cwd, 'pipes');
				const wrapper = new URL('../../cli/test-poll.c', import.meta.url).pathname;
				const wrap = 'open flock close malloc calloc free poll'.split(' ').map(name => '-Wl,--wrap=' + name);
				for (const debug of [false, true]) {
					const result = Program({ debug }).compile(source, { target: 'llvm', nativeOS: 'linux' });
					a.equalValues(result.errors, []);
					a.assert(result.ir);
					const object = artifact + '.o';
					if (process.arch !== 'x64') compileObject(result.ir, '-mtriple=x86_64-linux-gnu', artifact + '.x64.o');
					compileObject(result.ir, '-mtriple=' + host.target, object);
					execFileSync(host.command, [...host.args, wrapper, ...wrap, object, '-o', artifact]);
					a.equal(execFileSync(artifact, [], options), 'ok');
				}
			}
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	s.test('checked GB pipe transfers preserve buffers and distinguish errors', (a: TestApi) => {
		const directory = mkdtempSync(join(process.cwd(), '.gbc-transfers-'));
		const path = join(directory, 'transfer.gb');
		function expect(call: string, result: string) {
			const cases = ['Int32', 'Closed', 'Unsupported', 'IoError'];
			if (!call.startsWith('setNonblocking')) cases.push('InvalidRange', 'WouldBlock', 'Interrupted');
			if (call.startsWith('readInto')) cases.push('EndOfFile');
			return call + ' >> ' + cases.map(type => type + ' { ok(' + (type === result) + ') }').join(' | ') + ';';
		}
		const source = (body: string, enabled: boolean) => `#test {
			pipe() >> (p: own Pair) {
				ok(${enabled});
				b = Buffer<Uint8>(8);
				setNonblocking(p.reader) >> Int32 { equal($, 0) } | Error { ok(false) };
				setNonblocking(p.reader) >> Int32 { equal($, 0) } | Error { ok(false) };
				setNonblocking(p.writer) >> Int32 { equal($, 0) } | Error { ok(false) };
				${body}
				done
			} | Unsupported { ok(${!enabled}) } | IoError { ok(false) } | OutOfMemory { ok(false) }
		}
		export target = (): Int32 { 1 };`;
		const body = `
			${expect('readInto(p.reader, b, 0, 1)', 'WouldBlock')}
			${expect('readInto(p.reader, b, -1, 1)', 'InvalidRange')}
			${expect('readInto(p.reader, b, 1, 2147483647)', 'InvalidRange')}
			${expect('writeFrom(p.writer, b, 9, 0)', 'InvalidRange')}
			${expect('writeFrom(p.writer, b, 0, -1)', 'InvalidRange')}
			${expect('writeFrom(p.writer, b, 7, 2)', 'InvalidRange')}
			set(b, 2, Uint8(42));
			set(b, 6, Uint8(99));
			writeFrom(p.writer, b, 2, 1) >> Int32 { equal($, 1) } | Error { ok(false) };
			readInto(p.reader, b, 5, 3) >> Int32 { equal($, 1) } | Error { ok(false) };
			equal(get(b, 2), Uint8(42));
			equal(get(b, 5), Uint8(42));
			equal(get(b, 6), Uint8(99));
			h = p.reader;
			close(h) >> Int32 { equal($, 0) } | Error { ok(false) };
			${expect('setNonblocking(p.reader)', 'Closed')}
			${expect('readInto(h, b, 0, 1)', 'Closed')}
			writeFrom(p.writer, b, 8, 0) >> Int32 { equal($, 0) } | Error { ok(false) };
			${expect('writeFrom(p.writer, b, 0, 1)', 'IoError')}
		`;
		try {
			const linux = process.platform === 'linux';
			for (const flags of [[], ['--native']]) {
				writeFileSync(path, source(body, linux && flags.length > 0));
				a.equal(execFileSync(process.execPath, [executable, 'test', ...flags, path], { encoding: 'utf8', timeout: 10000 }), 'ok\n');
			}
			if (hasLinker) {
				const wasm = Program().compileTest(source(body, false) + "\n#test { 'after' >> out } export after = (): Int32 { 2 };", { target: 'llvm' });
				a.equalValues(wasm.errors, []);
				const { checked } = wasm.ast;
				a.assert(checked?.entry);
				const entry = { ...checked.entry, testMode: false };
				const ir = compileLlvm({ ...wasm.ast, checked: { ...checked, entry } }, undefined, 'wasm32', 'linux');
				const linked = join(directory, 'transfer.wasm');
				buildLlvmWasm(ir, linked);
				const output: string[] = [];
				runWasm(readFileSync(linked), message => output.push(message));
				a.equalValues(output, ['after']);
			}
			if (linux) {
				const native = Program().compileTest(source(`
					${expect('readInto(p.reader, b, 0, 1)', 'Interrupted')}
					${expect('writeFrom(p.writer, b, 0, 1)', 'Interrupted')}
					${expect('writeFrom(p.writer, b, 0, 1)', 'IoError')}
					writeFrom(p.writer, b, 0, 8) >> Int32 { equal($, 3) } | Error { ok(false) };
					${expect('readInto(p.reader, b, 0, 1)', 'Interrupted')}
					writeFrom(p.writer, b, 0, 8) >> Int32 { equal($, 3) } | Error { ok(false) };
					${expect('readInto(p.reader, b, 0, 1)', 'Interrupted')}
					large = Buffer<Uint8>(131072);
					writeFrom(p.writer, large, 0, 131072) >> Int32 { ok($ > 0 && $ < 131072) } | Error { ok(false) };
					${expect('writeFrom(p.writer, b, 0, 1)', 'WouldBlock')}
					readInto(p.reader, large, 0, 131072) >> Int32 { ok($ > 0 && $ < 131072) } | Error { ok(false) };
					close(p.writer) >> Int32 { equal($, 0) } | Error { ok(false) };
					${expect('writeFrom(p.writer, b, 0, 1)', 'Closed')}
					readInto(p.reader, b, 8, 0) >> Int32 { equal($, 0) } | Error { ok(false) };
					${expect('readInto(p.reader, b, 0, 1)', 'EndOfFile')}
				`, true), { target: 'llvm', nativeOS: 'linux' });
				a.equalValues(native.errors, []);
				a.assert(native.ir);
				const artifact = join(directory, 'transfer');
				const host = nativeToolchain(process.platform, process.arch);
				const object = artifact + '.o';
				if (process.arch !== 'x64') compileObject(native.ir, '-mtriple=x86_64-linux-gnu', artifact + '.x64.o');
				compileObject(native.ir, '-mtriple=' + host.target, object);
				const wrapper = new URL('../../cli/test-transfer.c', import.meta.url).pathname;
				execFileSync(host.command, [...host.args, wrapper, '-Wl,--wrap=pipe2,--wrap=read,--wrap=write', object, '-o', artifact]);
				a.equal(execFileSync(artifact, { timeout: 10000 }).length, 0);
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	s.test('GB pipe owners close once and invalidate borrowed handles', (a: TestApi) => {
		const directory = mkdtempSync(join(process.cwd(), '.gbc-handles-'));
		try {
			const path = join(directory, 'handles.gb');
			for (const flags of [[], ['--native']]) {
				const enabled = flags.length > 0 && process.platform === 'linux';
				writeFileSync(path, `#test {
	loop >> (i: Int32) {
		i >= 100 ? break;
		pipe() >> (p: own Pair) {
			ok(${enabled});
			h = p.reader;
			check(h) >> Int32 { equal($, 0) } | Error { ok(false) };
			h -> close() >> Int32 { equal($, 0) } | Error { ok(false) };
			check(p.reader) >> Closed { ok(true) } | IoError { ok(false) } | Unsupported { ok(false) } | Int32 { ok(false) };
			close(p.reader) >> Closed { ok(true) } | IoError { ok(false) } | Unsupported { ok(false) } | Int32 { ok(false) };
			check(p.writer) >> Int32 { equal($, 0) } | Error { ok(false) }; done
		} | Unsupported { ok(${!enabled}) } | IoError { ok(false) } | OutOfMemory { ok(false) }; done
	};
	loop >> {
		pipe() >> Pair { check($.reader) >> Int32 { equal($, 0) } | Error { ok(false) }; done }
			| Unsupported { ok(${!enabled}) } | IoError { ok(false) } | OutOfMemory { ok(false) };
		break
	}
}
export target = (): Int32 { 1 };`);
				a.equal(execFileSync(process.execPath, [executable, 'test', ...flags, path], { encoding: 'utf8' }), 'ok\n');
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	s.test('copies bounded files with direct calls and pipes across targets', (a: TestApi) => {
		const directory = mkdtempSync(join(process.cwd(), '.gbc-files-'));
		const source = `copy = (path: String, limit: Int32, dest: String): Void {
			[path, limit] >> @fs.read >> Buffer<Uint8> { [dest, $] >> @fs.write } | Error { $ } >> out; '/' >> out
		};
		check = (path: String, limit: Int32): Void {
			@fs.read(path, limit) >> Buffer<Uint8> { 'unexpected' >> out }
				| Unsupported { 'U' >> out } | InvalidRange { 'R' >> out } | IoError { 'E' >> out }
		};
		main {
			check('π', -1); check('π', 2147483640); check('π\0x', 1); check('missing', 1); check('.', 1);
			loop >> (i: Int32) { i >= 80 ? break; check('π', 2) };
			copy('π', 0, 'untouched');
			copy('empty', 0, 'truncate');
			copy('π', 3, '.');
			copy('π', 3, 'pipe');
			@fs.read('π', 5) >> Buffer<Uint8> { @fs.write('direct', $) >> out } | Error { 'bad' >> out }
		}`;
		const bytes = Buffer.from([255, 0, 128]);
		function run(...command: string[]) {
			for (const name of ['untouched', 'truncate', 'pipe', 'direct'])
				writeFileSync(join(directory, name), 'original');
			const output = execFileSync('bash', ['-c', 'ulimit -n 64; exec "$@"', 'test', ...command],
				{ cwd: directory, encoding: 'utf8', timeout: 10000 });
			a.equal(output.replace(/(InvalidRange|IoError) at \w+:\d+/g, '$1'), 'RRREE' + 'R'.repeat(80) + 'InvalidRange/0/IoError/3/3');
			a.equal(readFileSync(join(directory, 'untouched'), 'utf8'), 'original');
			a.equal(readFileSync(join(directory, 'truncate')).length, 0);
			for (const name of ['pipe', 'direct']) a.ok(readFileSync(join(directory, name)).equals(bytes));
		}
		try {
			writeFileSync(join(directory, 'π'), bytes);
			writeFileSync(join(directory, 'empty'), '');
			writeFileSync(join(directory, 'copy.gb'), source);
			run(process.execPath, executable, 'run', 'copy.gb');
			const native = join(directory, 'native');
			const result = Program().compile(source, { target: 'llvm' });
			a.assert(result.ir, result.errors.map(e => e.message).join('; '));
			buildNative(result.ir, native);
			run(native);
			if (hasLinker) {
				const wasm = Program().compile(source, { target: 'llvm-wasm' });
				a.assert(wasm.ir, wasm.errors.map(e => e.message).join('; '));
				const linked = join(directory, 'linked.wasm');
				buildLlvmWasm(wasm.ir, linked);
				run(process.execPath, executable, 'run', linked);
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	s.test('finishes short file transfers and retries after a stalled write', (a: TestApi) => {
		const directory = mkdtempSync(join(process.cwd(), '.gbc-short-files-'));
		const source = `copy = (dest: String): Void {
			@fs.read('input', 4) >> Buffer<Uint8> {
				@fs.write(dest, $) >> Int32 { $ >> out } | IoError { 'E' >> out }
					| InvalidRange { 'R' >> out } | Unsupported { 'U' >> out }
			} | Error { 'bad' >> out }
		};
		main { copy('partial'); copy('retry') }`;
		try {
			writeFileSync(join(directory, 'input'), 'abc');
			writeFileSync(join(directory, 'copy.gb'), source);
			writeFileSync(join(directory, 'short.cjs'), `
				const fs = require('node:fs');
				const { readSync, writeSync } = fs;
				let writes = 0;
				fs.readSync = (fd, data, offset, size, pos) =>
					readSync(fd, data, offset, Math.min(size, 1), pos);
				fs.writeSync = (fd, data, offset, size) => fd <= 2 ? writeSync(fd, data)
					: ++writes === 2 ? 0 : writeSync(fd, data, offset, Math.min(size, 1));
				require('node:module').syncBuiltinESMExports();
			`);
			const native = join(directory, 'native');
			const result = Program().compile(source, { target: 'llvm' });
			a.assert(result.ir, result.errors.map(e => e.message).join('; '));
			buildNative(result.ir.replace('ptr @fread, ptr @fwrite', 'ptr @shortRead, ptr @shortWrite') + `
				@writes = internal global i32 0
				define i64 @shortRead(ptr %data, i64, i64, ptr %file) {
					%n = call i64 @fread(ptr %data, i64 1, i64 1, ptr %file)
					ret i64 %n
				}
				define i64 @shortWrite(ptr %data, i64, i64, ptr %file) {
					%calls = load i32, ptr @writes
					%next = add i32 %calls, 1
					store i32 %next, ptr @writes
					%stall = icmp eq i32 %next, 2
					%size = select i1 %stall, i64 0, i64 1
					%n = call i64 @fwrite(ptr %data, i64 1, i64 %size, ptr %file)
					ret i64 %n
				}`, native);
			for (const [program, ...args] of [[native], [process.execPath, '-r', './short.cjs', executable, 'run', 'copy.gb']] as const) {
				writeFileSync(join(directory, 'partial'), 'original');
				writeFileSync(join(directory, 'retry'), 'original');
				a.equal(execFileSync(program, args, { cwd: directory, encoding: 'utf8', timeout: 10000 }), 'E3');
				a.equal(readFileSync(join(directory, 'partial'), 'utf8'), 'a');
				a.equal(readFileSync(join(directory, 'retry'), 'utf8'), 'abc');
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	s.test('should load', a => {
		a.ok(cli);
	});

	s.test('selects matching native host toolchains and rejects mismatched targets', a => {
		const directory = mkdtempSync(join(process.cwd(), '.gbc-toolchain-test-'));
		const previousPath = process.env.PATH;
		try {
			process.env.PATH = directory;
			for (const platform of ['linux', 'darwin'] as const)
				for (const arch of ['arm64', 'x64']) {
					const cpu = arch === 'x64' ? 'x86_64' : platform === 'darwin' ? 'arm64' : 'aarch64';
					const target = `${cpu}-${platform === 'linux' ? 'unknown-linux-gnu' : 'apple-macosx13.0.0'}`;
					const command = platform === 'linux' ? 'cc' : 'xcrun';
					const args = platform === 'linux' ? ['-dumpmachine'] : ['--sdk', 'macosx', 'clang', '-arch', arch === 'x64' ? 'x86_64' : 'arm64', '-print-target-triple'];
					const tool = join(directory, command);
					for (const output of [target, '', 'x86_64-pc-windows-msvc', 'armv7-unknown-linux-gnueabihf', `${arch === 'x64' ? 'aarch64' : 'x86_64'}-${platform === 'linux' ? 'unknown-linux-gnu' : 'apple-darwin'}`, `${cpu}-${platform === 'linux' ? 'apple-darwin' : 'unknown-linux-gnu'}`]) {
						writeFileSync(tool, `#!${process.execPath}\nif (JSON.stringify(process.argv.slice(2)) !== ${JSON.stringify(JSON.stringify(args))}) process.exit(9); process.stdout.write(${JSON.stringify(output)});\n`, { mode: 0o755 });
						if (output === target) a.equal(nativeToolchain(platform, arch).target, target);
						else a.throws(() => nativeToolchain(platform, arch), {
							message: `${command}: target ${JSON.stringify(output)} does not match ${platform} ${arch}`,
						});
					}
				}
			for (const [platform, arch] of [['win32', 'x64'], ['linux', 'arm'], ['darwin', 'ia32']] as const)
				a.throws(() => nativeToolchain(platform, arch), {
					message: 'Native builds support Linux and macOS on ARM64 and x86-64',
				});
		} finally {
			if (previousPath === undefined) delete process.env.PATH;
			else process.env.PATH = previousPath;
			rmSync(directory, { recursive: true, force: true });
		}
	});

	s.test('runs a compiled program through the host', (a: TestApi) => {
		const out = Program().compile(`main { 'hi' >> out; 42 >> out }`);
		a.equal(out.errors.length, 0);
		a.assert(out.bytes);
		const lines: string[] = [];
		runWasm(out.bytes, chunk => lines.push(chunk));
		a.equal(lines[0], 'hi');
		a.equal(lines[1], '42');
	});

	s.test('runs #test blocks in test mode', (a: TestApi) => {
		const out = Program().compileTest(
			`#test { equal(dbl(2), 4); equal(dbl(3), 7) }
export dbl = (n: Int32): Int32 { n * 2 };`,
		);
		a.equal(out.errors.length, 0);
		a.assert(out.bytes);
		const failures: string[] = [];
		runWasm(out.bytes, chunk => failures.push(chunk));
		a.equal(failures.length, 1);
		a.equal(failures[0], '6 != 7');
	});

	s.test('shares process arguments and environment across native and Node Wasm', (a: TestApi) => {
		const directory = mkdtempSync(join(process.cwd(), '.gbc-process-'));
		try {
			const path = join(directory, 'input.gb');
			const args = ['two words', '', '🌍', '--llvm-wasm', '--'];
			const env = { ...process.env, GB_EMPTY: '', GB_TEXT: 'café' };
			const lookup = (name: string) => `runtime.env('${name}') >> String { '[' >> out; $ >> out; ']' >> out }
				| NotFound { 'N' >> out } | InvalidRange { 'I' >> out } | IoError { 'E' >> out } | Unsupported { 'U' >> out };`;
			const source = `count = (): Int32 { runtime.args() >> Array<String> { length($) } | Error { -1 } };
				initial = count();
				main {
					initial >> out;
					${args.map((_, i) => `runtime.args() >> Array<String> { length($) > ${i} ? get($, ${i}) : '-' } | Error { 'err' } >> out; ':' >> out;`).join('\n')}
					${['', 'a=b', 'GB_MISSING_681', 'GB_EMPTY', 'GB_TEXT'].map(lookup).join('\n')}
					count() >> out
				}`;
			writeFileSync(path, source);
			const native = join(directory, 'input');
			const wasm = join(directory, 'input.wasm');
			const cli = (params: string[]) => execFileSync(process.execPath, [executable, ...params], { env, encoding: 'utf8' });
			cli(['build', '--native', '--outdir', directory, path]);
			for (const values of [args, []]) {
				const expected = values.length ? '5two words::🌍:--llvm-wasm:--:IIN[][café]5' : '0-:-:-:-:-:IIN[][café]0';
				a.equal(execFileSync(native, values, { env, encoding: 'utf8' }), expected);
				a.equal(cli(['run', path, '--', ...values]), expected);
			}
			for (const flags of hasLinker ? [[], ['--llvm-wasm']] : [[]]) {
				cli(['build', ...flags, '--outdir', directory, path]);
				a.equal(cli(['run', wasm, '--', ...args]), '5two words::🌍:--llvm-wasm:--:IIN[][café]5');
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	s.test('copies binary files with process inputs on native and Node Wasm', (a: TestApi) => {
		const cwd = mkdtempSync(join(process.cwd(), '.gbc-copy-'));
		try {
			const source = join(cwd, 'π input');
			const dest = join(cwd, 'dest');
			const bytes = Buffer.from([0xff, 0, 10, 0x80, 1]);
			const env = { ...process.env, GB_LABEL: 'π:' };
			writeFileSync(join(cwd, 'copy.gb'), `copy = (src: String, dest: String): Void {
					@fs.read(src, 1024) >> Buffer<Uint8> { @fs.write(dest, $) >> out }
						| Error { 'read-error' >> out; runtime.exit(2) }
				};
				main {
					runtime.env('GB_LABEL') >> String { $ >> out } | Error { '-' >> out };
					runtime.args() >> Array<String> { copy(get($, 0), get($, 1)) } | Error { 'args-error' >> out }
				}`);
			execFileSync(process.execPath, [executable, 'build', '--native', '--outdir', cwd, 'copy.gb'], { cwd });
			for (const [command, ...args] of [[join(cwd, 'copy')], [process.execPath, executable, 'run', 'copy.gb', '--']] as const) {
				const run = () => spawnSync(command, [...args, 'π input', 'dest'], { cwd, env, encoding: 'utf8' });
				writeFileSync(dest, 'preserve');
				const missing = run();
				a.equal(missing.status, 2);
				a.equal(missing.stdout, 'π:read-error');
				a.equal(missing.stderr, '');
				a.equal(readFileSync(dest, 'utf8'), 'preserve');
				writeFileSync(source, bytes);
				const retry = run();
				a.equal(retry.status, 0);
				a.equal(retry.stdout, 'π:5');
				a.equal(retry.stderr, '');
				a.ok(readFileSync(dest).equals(bytes));
				unlinkSync(source);
			}
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
	s.test('reads Unix and monotonic milliseconds on native and Node Wasm', (a: TestApi) => {
		const directory = mkdtempSync(join(process.cwd(), '.gbc-clocks-'));
		try {
			const path = join(directory, 'clocks.gb');
			const native = join(directory, 'clocks');
			const source = `main {
				@time.unixMilliseconds() >> Float64 { $ >> out } | Unsupported { 'U' >> out } | IoError { 'E' >> out };
				',' >> out;
				@time.monotonicMilliseconds() >> Float64 { $ >> out } | Unsupported { 'U' >> out } | IoError { 'E' >> out };
				',' >> out;
				@time.monotonicMilliseconds() >> Float64 { $ >> out } | Unsupported { 'U' >> out } | IoError { 'E' >> out }
			}`;
			writeFileSync(path, source);
			execFileSync(process.execPath, [executable, 'build', '--native', '--outdir', directory, path]);
			for (const [command, ...args] of [[native], [process.execPath, executable, 'run', path]] as const) {
				const before = Date.now();
				const output = execFileSync(command, args, { encoding: 'utf8', timeout: 10000 });
				const [unix = NaN, first = NaN, second = NaN] = output.split(',').map(Number);
				a.ok(unix >= before && unix < Date.now() + 1, output);
				a.ok(first >= 0 && second >= first && Number.isFinite(second), output);
			}
			const wasm = Program().compile(source, { target: 'llvm-wasm' });
			a.assert(wasm.ir, wasm.errors.map(e => e.message).join('; '));
			for (const name of ['wallHost', 'monotonicMilliseconds'])
				a.ok(wasm.ir.includes(`declare double @${name}() "wasm-import-module"="env" "wasm-import-name"="${name}"`));
			execFileSync('opt', ['-passes=verify', '-disable-output', '-'], { input: wasm.ir });
			const missing = Program().compile(source, { target: 'llvm' });
			a.assert(missing.ir);
			buildNative(missing.ir, native);
			a.equal(execFileSync(native).toString(), 'U,U,U');
			const result = Program().compile(source, { target: 'llvm', nativeOS: 'linux' });
			a.assert(result.ir);
			buildNative(result.ir.replace('declare i32 @clock_gettime(i32, ptr)', `
				define i32 @clock_gettime(i32 %id, ptr %dst) {
					store i64 2, ptr %dst
					%ns = getelementptr i64, ptr %dst, i64 1
					store i64 500000, ptr %ns
					%status = sub i32 %id, 1
					ret i32 %status
				}`), native);
			a.equal(execFileSync(native).toString(), 'E,2000.5,2000.5');
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	s.test('test and bare checks continue after a missing entry', a => {
		const cwd = mkdtempSync(join(tmpdir(), 'gbc-missing-batch-'));
		const diagnostic = join(cwd, 'absent.gb') + ': ENOENT\n';
		const run = (...args: string[]) => spawnSync(process.execPath, [executable, ...args], { cwd, encoding: 'utf8' });
		try {
			writeFileSync(join(cwd, 'fail.gb'), '#test { ok(false) } export target = (): Int32 { 5 }');
			for (const flags of [[], ['--native']]) {
				const result = run('test', ...flags, 'absent.gb', 'fail.gb');
				a.equal(result.status, 1);
				a.equal(result.stderr, diagnostic);
				a.equal(result.stdout, 'fail.gb: assertion failed\n2 failed\n');
			}
			writeFileSync(join(cwd, 'invalid.gb'), 'export value = ;');
			writeFileSync(join(cwd, 'good.gb'), "main { 'hello' >> out }");
			for (const flags of [[], ['--outdir', 'out']]) {
				const result = run(...flags, 'absent.gb', 'invalid.gb', 'good.gb');
				a.equal(result.status, 1);
				a.ok(result.stderr.startsWith(diagnostic + 'Expected value\n'), result.stderr);
				a.equal(result.stderr.lastIndexOf(diagnostic), 0);
			}
			const output = join(cwd, 'out', 'good.js');
			const artifact = readFileSync(output, 'utf8');
			a.ok(artifact.length > 0);
			writeFileSync(output, 'stale');
			const retry = run('--outdir', 'out', 'good.gb', 'absent.gb');
			a.equal(retry.status, 1);
			a.equal(retry.stderr, diagnostic);
			a.equal(readFileSync(output, 'utf8'), artifact);
			unlinkSync(output);
			const collision = run('--outdir', 'out', 'out/good.js', 'good.gb');
			a.equal(collision.status, 1);
			a.ok(collision.stderr.includes('overwrite source ' + output), collision.stderr);
			a.ok(!existsSync(output));
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	s.test('test and bare checks continue after an invalid UTF-8 entry', a => {
		const cwd = mkdtempSync(join(tmpdir(), 'gbc-utf8-batch-'));
		const diagnostic = join(cwd, 'bad.gb') + ': invalid UTF-8\n';
		const run = (...args: string[]) => spawnSync(process.execPath, [executable, ...args], { cwd, encoding: 'utf8' });
		try {
			writeFileSync(join(cwd, 'bad.gb'), Buffer.from([0xff]));
			writeFileSync(join(cwd, 'fail.gb'), '#test { equal(1, 2) } export target = (): Int32 { 5 }');
			for (const flags of [[], ['--native']]) {
				const result = run('test', ...flags, 'bad.gb', 'fail.gb');
				a.equal(result.status, 1);
				a.equal(result.stderr, diagnostic);
				a.equal(result.stdout, 'fail.gb: 1 != 2\n2 failed\n');
			}
			writeFileSync(join(cwd, 'later.gb'), 'export value = ;');
			writeFileSync(join(cwd, 'good.gb'), "main { 'hello' >> out }");
			for (const flags of [[], ['--outdir', 'out']]) {
				const result = run(...flags, 'bad.gb', 'later.gb', 'good.gb');
				a.equal(result.status, 1);
				a.ok(result.stderr.startsWith(diagnostic + 'Expected value\n'), result.stderr);
				a.equal(result.stderr.lastIndexOf(diagnostic), 0);
				if (!flags.length) a.equal(readdirSync(cwd).length, 4);
				else a.equal(readdirSync(join(cwd, 'out')).join(), 'good.js');
			}
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	s.test('compilation rejects malformed UTF-8 in entries and imports before execution or output', a => {
		const cwd = mkdtempSync(join(tmpdir(), 'gbc-utf8-'));
		const run = (...args: string[]) => spawnSync(process.execPath, [executable, ...args], { cwd, encoding: 'utf8' });
		const entry = join(cwd, 'entry.gb');
		const dep = join(cwd, 'dep.gb');
		const imports = "#importmap { @lib = './dep.gb'; } lib = @lib; ";
		const program = imports + 'main { lib.value() >> out }';
		const library = imports + 'export other = (): String { lib.value() };';
		function reject(path: string, ...args: string[]) {
			const result = run(...args, entry);
			a.equal(result.status, 1, result.stderr);
			a.ok(result.stderr.includes(path + ': invalid UTF-8'), result.stderr);
			a.ok(!result.stdout.includes('ok') && !result.stdout.includes('caf'));
		}
		try {
			writeFileSync(entry, Buffer.from("#test { equal('caf\xe9', 'caf\xff') } export target = (): Int32 { 5 }", 'latin1'));
			reject(entry, 'test');
			writeFileSync(entry, Buffer.from("main { 'caf\xe9' >> out }", 'latin1'));
			reject(entry, 'run');

			writeFileSync(entry, program);
			a.ok(run('run', entry).stderr.includes(`cannot read module "${dep}"`));
			writeFileSync(dep, Buffer.from("export value = (): String { 'caf\xff' };", 'latin1'));
			reject(dep, 'run');
			reject(dep, 'test');
			reject(dep);
			for (const [suffix, ...args] of [['.js'], ['.wasm', 'build'], ['.gbm', 'library']]) {
				writeFileSync(entry, suffix === '.gbm' ? library : program);
				const output = join(cwd, 'entry' + suffix);
				reject(dep, ...args, '--outdir', cwd);
				a.ok(!existsSync(output));
				writeFileSync(output, 'original');
				reject(dep, ...args, '--outdir', cwd);
				a.equal(readFileSync(output, 'utf8'), 'original');
			}

			writeFileSync(entry, program);
			writeFileSync(dep, "export value = (): String { 'café\uFFFD' };");
			const valid = run('run', entry);
			a.equal(valid.status, 0, valid.stderr);
			a.equal(valid.stdout, 'café\uFFFD');
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	s.test('fmt stages complete files and recovers from replacement failures', a => {
		const cwd = mkdtempSync(join(tmpdir(), 'gbc-fmt-'));
		const path = join(cwd, 'input.gb'), alias = join(cwd, 'alias.gb'), next = join(cwd, 'next.gb');
		const input = 'a = true?1:false?2:3;\n', output = 'a = true ? 1\n: false ? 2\n: 3;\n';
		const preload = join(cwd, 'fault.cjs');
		const run = (fault: string, ...files: string[]) => spawnSync(process.execPath,
			['--require', preload, executable, 'fmt', ...files],
			{ cwd, encoding: 'utf8', env: { ...process.env, FAULT: fault } });
		const stages = () => readdirSync(cwd).filter(name => name.startsWith('.gbc-fmt-'));
		try {
			writeFileSync(preload, `
const fs = require('node:fs');
const fault = process.env.FAULT;
const stage = path => String(path).includes('.gbc-fmt-');
const fail = reason => { throw Error(reason); };
const { writeFileSync, statSync } = fs;
if (fault.startsWith('ENOSPC')) {
	let first = true;
	fs.writeFileSync = (path, data, options) => {
		if (!first) return writeFileSync(path, data, options);
		first = false;
		writeFileSync(path, data.slice(0, 8), options);
		fail('ENOSPC');
	};
}
if (fault.endsWith('cleanup')) fs.rmSync = () => fail('cleanup denied');
if (['accessSync', 'mkdtempSync', 'chmodSync', 'renameSync'].includes(fault))
	fs[fault] = () => fail(fault + ' denied');
let restored = false;
fs.statSync = (path, ...args) => {
	const info = statSync(path, ...args);
	if (fault === 'special' && String(path).endsWith('input.gb')) info.isFile = () => false;
	if (stage(path)) {
		if (fault.startsWith('owner') && !restored) info.uid++;
		if (fault === 'mode') info.mode ^= 1;
	}
	return info;
};
if (fault.startsWith('owner')) fs.chownSync = (path, uid, gid) => {
	if (fault === 'owner denied') fail(fault);
	const info = statSync('input.gb');
	restored = uid === info.uid && gid === info.gid;
};
require('node:module').syncBuiltinESMExports();
`);
			writeFileSync(path, input);
			chmodSync(path, 0o640);
			const metadata = (file = path) => {
				const { uid, gid, mode } = statSync(file);
				return [uid, gid, mode].join();
			};
			const original = metadata();
			const unchanged = (status: number, reason: string, fault: string, ...args: string[]) => {
				const before = statSync(path), bytes = readFileSync(path);
				const result = run(fault, ...args);
				a.equal(result.status, status);
				if (reason) a.ok(result.stderr.includes(path) && result.stderr.includes(reason));
				else a.equal(result.stderr, '');
				a.ok(readFileSync(path).equals(bytes));
				a.equal(statSync(path).ino, before.ino);
				a.equal(statSync(path).mtimeMs, before.mtimeMs);
				a.equal(metadata(), [before.uid, before.gid, before.mode].join());
				a.equal(stages().length, fault.endsWith('cleanup') ? 1 : 0);
				return result.stderr;
			};
			writeFileSync(next, input);
			unchanged(1, 'ENOSPC', 'ENOSPC', path, next);
			a.equal(readFileSync(next, 'utf8'), output);
			for (const name of ['accessSync', 'mkdtempSync', 'chmodSync', 'renameSync'])
				unchanged(1, name + ' denied', name, path);
			unchanged(1, 'regular file', 'special', path);
			unchanged(1, 'owner denied', 'owner denied', path);
			unchanged(1, 'metadata', 'mode', path);
			chmodSync(path, 0o4640);
			unchanged(1, 'setuid', '', path);
			chmodSync(path, 0o640);
			linkSync(path, alias);
			unchanged(1, 'hard link', '', path);
			a.equal(statSync(alias).ino, statSync(path).ino);
			a.equal(readFileSync(alias, 'utf8'), input);
			unlinkSync(alias);
			unchanged(1, 'formatting differs', 'ENOSPC', '--check', path);
			const errors = unchanged(1, 'ENOSPC', 'ENOSPC cleanup', path);
			a.ok(errors.includes('cleanup denied'));
			const partial = join(cwd, stages().join());
			a.equal(readFileSync(join(partial, 'source'), 'utf8'), input.slice(0, 8));
			rmSync(partial, { recursive: true });

			const nested = join(cwd, 'nested');
			mkdirSync(join(nested, 'dir'), { recursive: true });
			const target = join(nested, 'input.gb');
			writeFileSync(target, input);
			chmodSync(target, 0o640);
			symlinkSync('nested/dir', join(cwd, 'sub'));
			symlinkSync('sub/../input.gb', alias);
			const success = run('owner', alias);
			a.equal(success.status, 0);
			a.equal(success.stderr, '');
			a.equal(readlinkSync(alias), 'sub/../input.gb');
			a.equal(readFileSync(target, 'utf8'), output);
			a.equal(readFileSync(path, 'utf8'), input);
			a.equal(metadata(target), original);
			a.equal(readdirSync(nested).sort().join(), 'dir,input.gb');
			a.equal(run('', path).status, 0);
			a.equal(readFileSync(path, 'utf8'), output);
			a.equal(metadata(), original);
			a.equal(stages().length, 0);
			unchanged(0, '', 'ENOSPC', '--check', path);
			unchanged(0, '', 'ENOSPC', path);
			writeFileSync(path, input);
			const cleanup = run('cleanup', path);
			a.equal(cleanup.status, 1);
			a.ok(cleanup.stderr.includes(path) && cleanup.stderr.includes('cleanup denied'));
			a.equal(readFileSync(path, 'utf8'), output);
			a.equal(stages().length, 1);
			a.equal(readdirSync(join(cwd, stages().join())).length, 0);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	s.test('fmt rejects invalid UTF-8 without changing source bytes', a => {
		const cwd = mkdtempSync(join(tmpdir(), 'gbc-fmt-'));
		const fmt = (...args: string[]) => spawnSync(process.execPath, [executable, 'fmt', ...args], { cwd, encoding: 'utf8' });
		const bad = join(cwd, 'bad.gb'), good = join(cwd, 'good.gb');
		const conditional = 'value = true?1:false?2:3;\n';
		try {
			for (const suffix of ['', conditional]) {
				const bytes = Buffer.from(`x='caf\xe9';\n${suffix}`, 'latin1');
				for (const args of [[], ['--check']]) {
					writeFileSync(bad, bytes);
					const result = fmt(...args, bad);
					a.equal(result.status, 1);
					a.ok(result.stderr.includes(bad) && result.stderr.includes('invalid UTF-8'));
					a.ok(readFileSync(bad).equals(bytes));
				}
			}

			const literal = "x='café\uFFFD';\n";
			const expected = Buffer.from(literal + 'value = true ? 1\n: false ? 2\n: 3;\n');
			for (const args of [[], [bad]]) {
				writeFileSync(good, literal + conditional);
				a.equal(fmt(...args, good).status, args.length ? 1 : 0);
				a.ok(readFileSync(good).equals(expected));
				a.equal(fmt('--check', good).status, 0);
			}
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	s.test('formats only the requested paths with spaces', a => {
		const cwd = mkdtempSync(join(tmpdir(), 'gbc-fmt-'));
		const fmt = (...args: string[]) => spawnSync(process.execPath, [executable, 'fmt', ...args], { cwd, encoding: 'utf8' });
		const source = (name: string) => `${name} = true?1:false?2:3;\n`;
		const formatted = (name: string) => `${name} = true ? 1\n: false ? 2\n: 3;\n`;
		const read = (file: string) => readFileSync(join(cwd, file), 'utf8');
		const combined = 'first.gb second.gb';
		const other = 'another file.gb';
		const checkShortNames = () => {
			a.equal(read('first.gb'), source('a'));
			a.equal(read('second.gb'), source('b'));
		};
		try {
			writeFileSync(join(cwd, 'first.gb'), source('a'));
			writeFileSync(join(cwd, 'second.gb'), source('b'));
			writeFileSync(join(cwd, combined), source('c'));
			const check = fmt('--check', combined);
			a.equal(check.status, 1);
			a.equal(check.stderr, `${combined}: formatting differs\n`);
			const duplicate = fmt('--check', '--check', combined);
			a.equal(duplicate.status, 1);
			a.ok(duplicate.stderr.includes('Parameter check does not support multiple values'));
			const invalid = fmt('--check first.gb', combined);
			a.equal(invalid.status, 1);
			a.ok(invalid.stderr.includes('Invalid flag: --check first.gb'));
			checkShortNames();
			a.equal(read(combined), source('c'));

			a.equal(fmt(combined).status, 0);
			a.equal(read(combined), formatted('c'));
			checkShortNames();
			rmSync(join(cwd, combined));
			const missing = fmt(combined);
			a.equal(missing.status, 1);
			a.ok(missing.stderr.includes('ENOENT') && missing.stderr.includes(combined));
			checkShortNames();

			writeFileSync(join(cwd, combined), source('c'));
			writeFileSync(join(cwd, other), source('d'));
			a.equal(fmt(combined, other).status, 0);
			a.equal(read(combined), formatted('c'));
			a.equal(read(other), formatted('d'));
			checkShortNames();
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	s.test('builds and runs with spaces in source and output directories', a => {
		const cwd = mkdtempSync(join(tmpdir(), 'gbc-build-'));
		const run = (...args: string[]) => spawnSync(process.execPath, [executable, ...args], { cwd, encoding: 'utf8' });
		const source = 'my project/main.gb';
		const out = 'release files';
		const artifact = join(out, 'main.wasm');
		try {
			mkdirSync(join(cwd, 'my project'));
			writeFileSync(join(cwd, source), 'main { 42 >> out }');
			mkdirSync(join(cwd, 'release'));
			writeFileSync(join(cwd, 'release', 'sentinel'), 'keep');
			for (const flags of [['--outdir', out], [`--outdir=${out}`]]) {
				const build = run('build', source, ...flags);
				a.equal(build.status, 0, build.stderr);
				a.equal(build.stdout.trim(), join(realpathSync(cwd), artifact));
				a.equal(readdirSync(cwd).sort().join(), 'my project,release,release files');
				a.equal(readdirSync(join(cwd, out)).join(), 'main.wasm');
				a.equal(readdirSync(join(cwd, 'my project')).join(), 'main.gb');
				const result = run('run', artifact);
				a.equal(result.status, 0, result.stderr);
				a.equal(result.stdout, '42');
				rmSync(join(cwd, out), { recursive: true });
			}
			const trailing = run('build', source, '--outdir');
			a.equal(trailing.status, 0, trailing.stderr);
			a.equal(readdirSync(cwd).sort().join(), 'main.wasm,my project,release');
			a.equal(readdirSync(join(cwd, 'release')).join(), 'sentinel');
			a.equal(readFileSync(join(cwd, 'release', 'sentinel'), 'utf8'), 'keep');
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	s.test('formats a file through the CLI', a => {
		const directory = mkdtempSync(join(tmpdir(), 'gbc-fmt-'));
		const path = join(directory, 'input.gb');
		const source = 'value = true?1:false?2:3;\n';
		const expected = 'value = true ? 1\n: false ? 2\n: 3;\n';
		const executable = new URL('./package/index.js', import.meta.url);
		try {
			writeFileSync(path, source);
			const before = spawnSync(
				process.execPath,
				[executable.pathname, 'fmt', '--check', path],
				{ encoding: 'utf8' },
			);
			a.equal(before.status, 1);
			a.equal(before.stderr, `${path}: formatting differs\n`);

			const formatted = spawnSync(
				process.execPath,
				[executable.pathname, 'fmt', path],
				{ encoding: 'utf8' },
			);
			a.equal(formatted.status, 0);
			a.equal(readFileSync(path, 'utf8'), expected);

			const after = spawnSync(
				process.execPath,
				[executable.pathname, 'fmt', '--check', path],
				{ encoding: 'utf8' },
			);
			a.equal(after.status, 0);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	if (process.platform === 'linux') {
		s.test('native PollEntry fields retain their names in source and bundled libraries', a => {
			const cwd = mkdtempSync(join(process.cwd(), '.gbc-poll-record-'));
			const cli = (...args: string[]) => execFileSync(process.execPath, [executable, ...args], { cwd });
			try {
				writeFileSync(join(cwd, 'lib.gb'), `
					export put = (b: var Buffer<PollEntry>, h: own PollHandle) {
						set(b,0,[handle=h,events=1,ready=0]); done
					};
					export reordered = (b: var Buffer<PollEntry>, h: own PollHandle) {
						set(b,0,[ready=2,events=3,handle=h]); done
					};`);
				cli('library', 'lib.gb');
				for (const library of ['lib.gb', 'lib.gbm']) {
					writeFileSync(join(cwd, 'probe.gb'), `#importmap { @lib = './${library}'; }
						show = (b: Buffer<PollEntry>) {
							get(b,0).events >> out;
							get(b,0).ready >> out;
							close(get(b,0).handle) >> Int32 { $ >> out } | Error { 'failed' >> out }
						};
						main {
							b = Buffer<PollEntry>(1);
							@fs.tryLock('first') >> (h: own NativeHandle) {
								@lib.put(b,h); show(b)
							} | Error { 'open failed' >> out };
							@fs.tryLock('second') >> (h: own NativeHandle) {
								@lib.reordered(b,h); show(b)
							} | Error { 'open failed' >> out }
						}`);
					cli('build', '--native', 'probe.gb');
					a.equal(execFileSync(join(cwd, 'probe'), [], { cwd, encoding: 'utf8' }), '100320', library);
				}
			} finally {
				rmSync(cwd, { recursive: true, force: true });
			}
		});
		s.test('formatted stdout failures terminate programs but explicit writes can recover', (a: TestApi) => {
			const directory = mkdtempSync(join(process.cwd(), '.gbc-stdout-'));
			const path = join(directory, 'output.gb');
			const full = openSync('/dev/full', 'w');
			function* programs(source: string, llvmWasm: boolean) {
				writeFileSync(path, source);
				yield [process.execPath, [executable, 'run', path]] as const;
				for (const target of ['', '--native', '--llvm-wasm']) {
					if (target === '--llvm-wasm' && (!llvmWasm || !hasLinker)) continue;
					const flags = target ? [target] : [];
					execFileSync(process.execPath, [executable, 'build', ...flags, '--outdir', directory, path]);
					if (target === '--native') yield [join(directory, 'output'), []] as const;
					else yield [process.execPath, [executable, 'run', join(directory, 'output.wasm')]] as const;
				}
			}
			const failWrite = (command: string, args: readonly string[]) =>
				spawnSync(command, args, { stdio: ['ignore', full, 'pipe'], timeout: 10000 });
			try {
				for (const expected of ['42', 'x'.repeat(4097)]) {
					for (const [command, args] of programs(`main { '${expected}' >> out }`, true)) {
						const good = spawnSync(command, args);
						a.equal(good.status, 0, good.stderr.toString());
						a.ok(good.stdout.equals(Buffer.from(expected)));
						const bad = failWrite(command, args);
						a.ok(bad.status !== null && bad.status !== 0, command);
						if (command === process.execPath) a.ok(bad.stderr.toString().includes('Failed to write to stdout'));
					}
				}
				const recover = `main {
					stdout(Buffer<Uint8>(1)) >> Int32 { runtime.exit(1) } | IoError { runtime.exit(0) }
						| Unsupported { runtime.exit(2) } | InvalidRange { runtime.exit(3) }
				}`;
				for (const [command, args] of programs(recover, false))
					a.equal(failWrite(command, args).status, 0);
			} finally {
				closeSync(full);
				rmSync(directory, { recursive: true, force: true });
			}
		});
	}

	nativeLifecycleTests(s);
	nativeFailureTests(s);
	nativeExecutionTests(s);
	nativeInstructionTests(s);
	llvmWasmTests(s, hasLinker);

	for (const [title, expected, source] of [
		['project reordered and wider handle records', '42434411134512false4647', `type Holder = [key: Int32, handles: Buffer<NativeHandle>];
				type Maybe = Holder | Bool;
				consume = (x: own Holder) { x.key >> out };
				union = (x: own Maybe) { x >> Holder { $.key >> out } | Bool { $ >> out } };
				pick = (flag: Bool) {
					left = [key = 11,handles = Buffer<NativeHandle>(1)];
					right = [handles = Buffer<NativeHandle>(2),key = 12];
					consume(flag ? left : right);
					m = flag ? [handles = Buffer<NativeHandle>(2),key = 13] : false;
					union(m);
					b = Buffer<Maybe>(1);
					a = [key = 45,handles = Buffer<NativeHandle>(1)];
					r = [handles = Buffer<NativeHandle>(2),key = 46];
					set(b,0,Holder(flag ? a : r));
					get(b,0) >> Holder { $.key >> out } | Bool { $ >> out }
				};
				main {
					b = Buffer<Maybe>(1);
					set(b,0,[handles = Buffer<NativeHandle>(2),key = 42]);
					get(b,0) >> Holder { $.key >> out } | Bool { $ >> out };
					r = [handles = Buffer<NativeHandle>(2),key = 43];
					set(b,0,Holder(r));
					get(b,0) >> Holder { $.key >> out } | Bool { $ >> out };
					rows = Buffer<Holder>(1);
					s = [handles = Buffer<NativeHandle>(2),key = 44];
					set(rows,0,s);
					get(rows,0).key >> out; pick(true); pick(false);
					consume(Holder([key = 47,handles = Buffer<NativeHandle>(2),extra = 7]))
				}`],
		['preserve selected and unselected inline record loans', '31393149', `step = (flag:Bool) {
					p = [key=3,items=Buffer<Int32>(1)];
					q = [key=4,items=Buffer<Int32>(2)];
					r = [handles=Buffer<NativeHandle>(1),payload=(flag ? p : q)];
					x = Buffer<Int32>(1); set(x,0,9);
					p.key >> out; length(p.items) >> out; r.payload.key >> out; get(x,0) >> out
				};
				main { step(true); step(false) }`],
		['follow omitted loans through aliases of conditional records', '12291229', `type Row = [handles:Buffer<NativeHandle>];
				step = (flag:Bool) {
					p = Buffer<Int32>(2);
					m = flag ? [key=1,payload=p] : [key=2,payload=p];
					v = m.payload; r = Row([handles=Buffer<NativeHandle>(1),extra=m]);
					length(r.handles) >> out;
					x = Buffer<Int32>(3); set(x,0,9);
					length(v) >> out; capacity(v) >> out; get(x,0) >> out
				};
				main { step(true); step(false) }`],
		['follow omitted loans through conditional record bindings', '12291229', `type Row = [handles:Buffer<NativeHandle>];
				step = (flag:Bool) {
					p = Buffer<Int32>(2);
					m = flag ? [key=1,payload=p] : [key=2,payload=p];
					r = Row([handles=Buffer<NativeHandle>(1),extra=m]);
					length(r.handles) >> out;
					x = Buffer<Int32>(3); set(x,0,9);
					length(p) >> out; capacity(p) >> out; get(x,0) >> out
				};
				main { step(true); step(false) }`],
		['follow omitted loans through named constructors', '1229', `type Mixed = [items:Buffer<NativeHandle>,payload:Buffer<Int32>];
				type Row = [handles:Buffer<NativeHandle>];
				main {
					p = Buffer<Int32>(2);
					r = Row([handles=Buffer<NativeHandle>(1),extra=Mixed([items=Buffer<NativeHandle>(1),payload=p])]);
					length(r.handles) >> out;
					x = Buffer<Int32>(3); set(x,0,9);
					length(p) >> out; capacity(p) >> out; get(x,0) >> out
				}`],
		['preserve borrowed payloads of omitted union arms', '22392239', `type Row = [handles:Buffer<NativeHandle>,key:Int32];
				step = (flag:Bool) {
					p = Buffer<Int32>(2);
					r = Row([handles=Buffer<NativeHandle>(1),key=3,extra=(flag ? [items=Buffer<NativeHandle>(1),payload=p] : false)]);
					x = Buffer<Int32>(3); set(x,0,9);
					length(p) >> out; capacity(p) >> out; r.key >> out; get(x,0) >> out
				}; main { step(true); step(false) }`],
		['preserve borrowed payloads of omitted mixed records', '2239', `type Row = [handles:Buffer<NativeHandle>,key:Int32];
				main {
					p = Buffer<Int32>(2);
					r = Row([handles=Buffer<NativeHandle>(1),key=3,extra=[items=Buffer<NativeHandle>(1),payload=p]]);
					x = Buffer<Int32>(3); set(x,0,9);
					length(p) >> out; capacity(p) >> out; r.key >> out; get(x,0) >> out
				}`],
		['preserve omitted fields through inline-to-union projections', '2239', `type Payload = [key:Int32,items:Buffer<Int32>];
				type Row = [handles:Buffer<NativeHandle>,payload:Payload | Bool];
				main {
					p = [key=3,items=Buffer<Int32>(1),extra=Buffer<Int32>(2)];
					r = Row([handles=Buffer<NativeHandle>(1),payload=p,extraKey=7]);
					x = Buffer<Int32>(3); set(x,0,9);
					length(p.extra) >> out; capacity(p.extra) >> out; r.payload >> Payload { $.key >> out } | Bool { 0 >> out }; get(x,0) >> out
				}`],
		['preserve omitted fields through wider outer projections', '2239', `type Payload = [key:Int32,items:Buffer<Int32>];
				type Row = [handles:Buffer<NativeHandle>,payload:Payload];
				main {
					p = [key=3,items=Buffer<Int32>(1),extra=Buffer<Int32>(2)];
					r = Row([handles=Buffer<NativeHandle>(1),payload=p,extraKey=7]);
					x = Buffer<Int32>(3); set(x,0,9);
					length(p.extra) >> out; capacity(p.extra) >> out; r.payload.key >> out; get(x,0) >> out
				}`],
		['preserve omitted fields until the last inline record borrow', '2239', `type Payload = [key:Int32,items:Buffer<Int32>];
				type Row = [handles:Buffer<NativeHandle>,payload:Payload];
				main {
					p = [key=3,items=Buffer<Int32>(1),extra=Buffer<Int32>(2)];
					r = Row([handles=Buffer<NativeHandle>(1),payload=p]);
					x = Buffer<Int32>(3); set(x,0,9);
					length(p.extra) >> out; capacity(p.extra) >> out; r.payload.key >> out; get(x,0) >> out
				}`],
		['keep inline record loans readable across allocation', '3139', `main {
					p = [key=3,items=Buffer<Int32>(1)];
					r = [handles=Buffer<NativeHandle>(1),payload=p];
					x = Buffer<Int32>(1); set(x,0,9);
					p.key >> out; length(p.items) >> out; r.payload.key >> out; get(x,0) >> out
				}`],
		['project ordinary union members inside resource records', '474false', `type Payload = [key:Int32,mask:Int32];
				type Other = [v:Int32];
				type Row = [items:Buffer<NativeHandle>,value:Payload | Bool];
				type Pair = [items:Buffer<NativeHandle>,value:Payload | Other];
				pick = (flag:Bool) {
					r = Row([items=Buffer<NativeHandle>(1),value=(flag ? [mask=8,key=4] : false)]);
					r.value >> Payload { $.key >> out } | Bool { $ >> out }
				};
				pair = (flag:Bool) {
					r = Pair([items=Buffer<NativeHandle>(1),value=(flag ? [mask=8,key=4] : Other([v=7]))]);
					r.value >> Payload { $.key >> out } | Other { $.v >> out }
				};
				main { pair(true); pair(false); pick(true); pick(false) }`],
		['widen ordinary union fields inside resource records', '42false', `type Row = [items:Buffer<NativeHandle>,value:Int32 | Bool | Int64];
				choose = (flag:Bool): Int32 | Bool { flag ? 42 : false };
				pick = (flag:Bool) {
					r = Row([items=Buffer<NativeHandle>(1),value=choose(flag)]);
					r.value >> Int32 { $ >> out } | Bool { $ >> out } | Int64 { 0 >> out }
				};
				main { pick(true); pick(false) }`],
		['widen resource unions for borrowed calls, typed views and storage', '131313falsefalsefalse', `type Holder = [key:Int32,handles:Buffer<NativeHandle>];
				type Wide = Holder | Bool | Int64;
				read = (x: Wide) { x >> Holder { $.key >> out } | Bool { $ >> out } | Int64 { 0 >> out } };
				pick = (flag:Bool) {
					m = flag ? Holder([key=13,handles=Buffer<NativeHandle>(2)]) : false;
					read(m);
					v: Wide = m;
					read(v);
					b = Buffer<Wide>(1); set(b,0,m); read(get(b,0))
				};
				main { pick(true); pick(false) }`],
		['borrow structural union alternatives repeatedly without consuming them', '132132falsefalse', `type Holder = [key:Int32,handles:Buffer<NativeHandle>];
				read = (x: Holder | Bool) { x >> Holder { $.key >> out; length($.handles) >> out } | Bool { $ >> out } };
				pick = (flag:Bool) {
					m = flag ? [handles=Buffer<NativeHandle>(2),key=13] : false;
					read(m); read(m)
				};
				main { pick(true); pick(false) }`],
		['evaluate replacements while the previous slot is live', '79', `type Row = [key:Int32,items:Buffer<NativeHandle>];
				main {
					b = Buffer<Buffer<NativeHandle> >(1);
					set(b,0,Buffer<NativeHandle>(7));
					old = get(b,0);
					set(b,0,Buffer<NativeHandle>(capacity(old)));
					capacity(get(b,0)) >> out;
					rows = Buffer<Row>(1);
					set(rows,0,[key=1,items=Buffer<NativeHandle>(9)]);
					row = get(rows,0);
					set(rows,0,[key=2,items=Buffer<NativeHandle>(capacity(row.items))]);
					capacity(get(rows,0).items) >> out
				}`],
		['dispatch specialized array elements after transfer and overwrite', 'b2empty', `type Empty = [vacant: Bool];
				probe = <T>(x: own T, y: own T) {
					a = Array<T | Empty>(2);
					set(a,0,x);
					set(a,1,y);
					b = transfer(a,Array<T | Empty>(4));
					set(b,0,[vacant=true]);
					get(b,1) >> T { $ >> out } | Empty { 'bad' >> out };
					get(b,0) >> T { 'bad' >> out } | Empty { 'empty' >> out }
				};
				main { probe('a\${1}','b\${2}') }`],
		['borrow and store named records in reordered structural layouts', '442', `type Row = [handles:Buffer<NativeHandle>,key:Int32];
				main {
					b = Buffer<[key:Int32,handles:Buffer<NativeHandle>]>(1);
					a = Row([handles=Buffer<NativeHandle>(2),key=4]);
					v: [key:Int32,handles:Buffer<NativeHandle>] = a;
					v.key >> out;
					set(b,0,a);
					get(b,0).key >> out; length(get(b,0).handles) >> out
				}`],
		['borrow reordered records and transfer only the selected buffers', '221121222122', `type Holder = [key: Int32,handles: Buffer<NativeHandle>];
				read = (row: Holder) { row.key >> out };
				pick = (flag: Bool) {
					a = [key=1,handles=Buffer<NativeHandle>(1)];
					b = [handles=Buffer<NativeHandle>(2),key=2];
					typed: Holder = b;
					typed.key >> out; read(b);
					r = flag ? a : b;
					r.key >> out; a.key >> out; b.key >> out;
					left = Buffer<Holder>(1);
					right = Buffer<Holder>(1);
					set(left,0,Holder(a)); set(right,0,Holder(b));
					x = Array<Holder>(1);
					y = Array<Holder>(1);
					rows = transfer(destination = flag ? x : y, source = flag ? left : right);
					get(rows,0).key >> out
				};
				main {pick(true);pick(false)}`],
		['retain borrowing callers and move owning tail-pipe arguments', '204000', `type Holder = [key:Int32,handles:Buffer<NativeHandle>];
				consume = (x: own Holder): Int32 {
					b = Holder([key=99,handles=Buffer<NativeHandle>(1)]);
					next x.key + length(x.handles) + b.key
				};
				read = (x: Holder): Int32 {
					b = Holder([key=99,handles=Buffer<NativeHandle>(1)]);
					next x.key + length(x.handles) + b.key
				};
				forward = (x: own Holder): Int32 { x >> consume };
				loan = (x: own Holder): Int32 { read(x) };
				spin = (n: Int32,acc:Int32):Int32 {
					n == 0 ? acc : spin(n - 1,acc + loan([key=1,handles=Buffer<NativeHandle>(1)]) + forward([key=2,handles=Buffer<NativeHandle>(2)]))
				};
				main { spin(1000,0) >> out }`],
		['transfer selected handle owners through calls and nested stores', '1423579124246802', `type Holder = [key: Int32, handles: Buffer<NativeHandle>];
				type Other = [name: Int32];
				type Maybe = Holder | Other;
				eat = (x: own Holder | Bool) { x >> Holder { $.key >> out } | Bool { $ >> out } };
				pass = (a: own Holder,b: own Holder,flag: Bool) { eat(flag ? a : b); done };
				embed = (x: own Buffer<NativeHandle>,y: own Buffer<NativeHandle>,a: own Holder,b: own Holder,flag: Bool) {
					rows = Buffer<Holder>(1);
					set(rows,0,flag ? [handles=x,key=7] : [handles=y,key=8]);
					get(rows,0).key >> out;
					set(rows,0,flag ? a : b);
					get(rows,0).key >> out
				};
				choose = (a: own Holder,b: own Holder,flag: Bool): own Holder { flag ? a : b };
				store = (b: var Buffer<Buffer<NativeHandle> >,x: own Buffer<NativeHandle>,y: own Buffer<NativeHandle>,flag: Bool) {
					set(b,0,flag ? x : y)
				};
				pick = (flag: Bool) {
					r = flag ? [key = 1,handles = Buffer<NativeHandle>(1)] : [handles = Buffer<NativeHandle>(2),key = 2];
					r.key >> out;
					rows = Buffer<Maybe>(1);
					set(rows,0,[handles = Buffer<NativeHandle>(1),key = 42]);
					get(rows,0) >> Holder { $.key >> out } | Other { $.name >> out };
					v = choose([key = 3,handles = Buffer<NativeHandle>(1)],[key = 4,handles = Buffer<NativeHandle>(2)],flag);
					v.key >> out;
					b = Buffer<Buffer<NativeHandle> >(1);
					store(b,Buffer<NativeHandle>(5),Buffer<NativeHandle>(6),flag);
					length(get(b,0)) >> out;
					embed(Buffer<NativeHandle>(1),Buffer<NativeHandle>(2),[key=9,handles=Buffer<NativeHandle>(1)],[key=0,handles=Buffer<NativeHandle>(1)],flag);
					pass([key=1,handles=Buffer<NativeHandle>(1)],[key=2,handles=Buffer<NativeHandle>(2)],flag);
					done
				};
				main {pick(true);pick(false)}`],
	] as const) s.test(title, async (a: TestApi) => {
		const cwd = mkdtempSync(join(process.cwd(), '.gbc-record-'));
		const options = { cwd, encoding: 'utf8', timeout: 5000 } as const;
		try {
			writeFileSync(join(cwd, 'record.gb'), source);
			a.equal((await execute(process.execPath, [executable, 'run', 'record.gb'], options)).stdout, expected);
			await execute(process.execPath, [executable, 'build', '--native', 'record.gb'], options);
			a.equal((await execute(join(cwd, 'record'), [], options)).stdout, expected);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	resourceSlotTests(s, hasLinker);

	for (const mode of ['source', 'llvm-wasm', 'native', 'debug']) {
		if (mode === 'llvm-wasm' && !hasLinker) continue;
		s.test(`stored locks survive moves and release on replacement, close, error and break: ${mode}`, async (a: TestApi) => {
			const directory = mkdtempSync(join(process.cwd(), '.gbc-owned-'));
			const options = { cwd: directory, encoding: 'utf8', timeout: 5000 } as const;
			const disabled = 'disabled33|x3|x3|x3|xbadbad|badbadbadbad';
			try {
				writeFileSync(join(directory, 'owned.gb'), `
			type Row = [handle: NativeHandle, key: Int32, mask: Int32];
			probe = (path: String): Int32 {
				@fs.tryLock(path) >> NativeHandle { 1 } | Busy { 2 } | Unsupported { 3 } | InvalidRange { 3 } | IoError { 3 } | OutOfMemory { 3 }
			};
			consume = (x: own Row | Bool) { done };
			forward = (x: own Row): own Row { x };
			reversed = (h: own NativeHandle, flag: Bool) {
				r = flag ? false : forward([handle = h,key = 7,mask = 1]);
				r >> Row { $.key >> out } | Bool { 0 >> out };
				done
			};
			mixed = (row: own Row, flag: Bool) {
				consume(flag ? row : false);
				probe('scalar') >> out;
				done
			};
			selectMixed = (flag: Bool) {
				@fs.tryLock('scalar') >> (h: own NativeHandle) {
					mixed([handle = h,key = 0,mask = 0],flag); done
				} | Error { 'bad' >> out };
				@fs.tryLock('scalar') >> (h: own NativeHandle) { reversed(h,flag); done } | Error { 'bad' >> out }
			};
			choose = (a: own [handle: NativeHandle,key: Int32,mask: Int32],
				b: own [mask: Int32,key: Int32,handle: NativeHandle],first: Bool) {
				items = Buffer<Row>(1);
				set(items,0,Row(first ? a : b));
				@fs.tryLock('other') >> (h: own NativeHandle) {
					set(items,0,[handle = h,key = 3,mask = 4]);
					probe('left') >> out;
					probe('right') >> out;
					close(get(items,0).handle) >> out;
					done
				} | Error { 'bad' >> out }
			};
			selectLock = (first: Bool) {
				@fs.tryLock('left') >> (a: own NativeHandle) {
					@fs.tryLock('right') >> (b: own NativeHandle) {
						choose([handle = a,key = 1,mask = 0],[mask = 0,key = 2,handle = b],first); done
					} | Error { 'bad' >> out };
					done
				} | Error { 'bad' >> out }
			};
			pass = <T>(b: own T): own T { b };
			reuse = (old: NativeHandle) {
				@fs.tryLock('third') >> (h: own NativeHandle) {
					close(old) >> Closed { 'closed' >> out } | Int32 { 'bad' >> out } | IoError { 'bad' >> out } | Unsupported { 'bad' >> out };
					probe('third') >> out;
					close(h) >> out; done
				} | Error { 'bad' >> out }
			};
			swap = (b: var Buffer<Row>) {
				@fs.tryLock('second') >> (k: own NativeHandle) {
					set(b,0,[handle = k,key = 6,mask = 7]);
					probe('first') >> out;
					probe('second') >> out;
					alias = get(b,0).handle;
					close(get(b,0).handle) >> out;
					reuse(alias);
					done
				} | Error { 'bad' >> out }
			};
			install = (r: own [mask: Int32, key: Int32, handle: NativeHandle]) {
				row = Row(r);
				forward(row) >> (item: own Row) {
					a = Buffer<Row>(1);
					set(a,0,item);
					b = pass(a);
					probe('first') >> out;
					view = get(b,0);
					alias = view;
					choice = length(b) > 0 ? alias : false;
					choice >> Row { $.key >> out } | Bool { 0 >> out };
					swap(b); done
				}; done
			};
			hold = (h: own NativeHandle, fail: Bool): Int32 {
				b = Buffer<NativeHandle>(1);
				set(b,0,h);
				probe('held') >> out;
				result = fail ? (@fs.read('missing',1) >> IoError { 4 } | Unsupported { 0 } | InvalidRange { 0 } | Buffer<Uint8> { 0 }) : 5;
				next result + length(b)
			};
			main {
				@fs.tryLock('first') >> (h: own NativeHandle) {
					install([mask = 5,key = 4,handle = h]); done
				} | Error { 'disabled' >> out };
				probe('first') >> out;
				probe('second') >> out;
				'|' >> out;
				@fs.tryLock('held') >> (h: own NativeHandle) { hold(h,false) >> out } | Error { 'x' >> out };
				probe('held') >> out;
				'|' >> out;
				@fs.tryLock('held') >> (h: own NativeHandle) { hold(h,true) >> out } | Error { 'x' >> out };
				probe('held') >> out;
				'|' >> out;
				loop >> (i: Int32) {
					@fs.tryLock('held') >> (h: own NativeHandle) {
						rows = push(Array<Row>(0),Row([handle = h,key = i,mask = 3]));
						probe('held') >> out;
						get(rows,0).mask >> out;
						break
					} | Error { 'x' >> out; break }
				};
				probe('held') >> out;
				'|' >> out;
				@fs.tryLock('held') >> (h: own NativeHandle) {
					rows = Buffer<Row>(1);
					set(rows,0,[handle=h,key=4,mask=5]);
					probe('held') >> out;
					unset(rows,0);
					probe('held') >> out;
					unset(rows,0);
					done
				} | Error { 'x' >> out };
				selectLock(true);
				selectLock(false);
				'|' >> out;
				selectMixed(true);
				selectMixed(false)
			}`);
				if (mode === 'source' || mode === 'llvm-wasm') {
					if (mode === 'llvm-wasm')
						await execute(process.execPath, [executable, 'build', '--llvm-wasm', 'owned.gb'], options);
					const file = mode === 'source' ? 'owned.gb' : 'owned.wasm';
					a.equal((await execute(process.execPath, [executable, 'run', file], options)).stdout, disabled);
				} else {
					const flags = mode === 'debug' ? ['--debug'] : [];
					await execute(process.execPath, [executable, 'build', '--native', ...flags, 'owned.gb'], options);
					a.equal(execFileSync(join(directory, 'owned'), [], options),
						process.platform === 'linux' ? '24120closed2011|261|251|231|21120210|1027' : disabled);
				}
			} finally {
				rmSync(directory, { recursive: true, force: true });
			}
		});
	}

	s.test('GB writers acquire a stable file lock after close and process exit', async (a: TestApi) => {
		const directory = mkdtempSync(join(process.cwd(), '.gbc-lock-'));
		const writer = join(directory, 'writer');
		const holder = join(directory, 'holder');
		const data = join(directory, 'data');
		const path = join(directory, 'π.lock');
		const options = { cwd: directory, encoding: 'utf8', timeout: 2000 } as const;
		const write = () => execFileSync(writer, [], options);
		const build = (name: string, flag: string) =>
			execute(process.execPath, [executable, 'build', flag, name + '.gb'], { cwd: directory });
		try {
			writeFileSync(writer + '.gb', `main {
				@fs.tryLock('π.lock') >> (h: own NativeHandle) {
					@fs.read('input', 16) >> Buffer<Uint8> { @fs.write('data', $) >> out } | Error { 'read failed' >> out };
					close(h) >> Int32 { } | Error { 'close failed' >> out }; done
				} | Busy { 'busy' >> out } | Unsupported { 'unsupported' >> out }
					| InvalidRange { 'range' >> out } | IoError { 'io' >> out } | OutOfMemory { 'oom' >> out };
				'!' >> out
			}`);
			const run = (file: string) => execute(process.execPath, [executable, 'run', file], options);
			a.equal((await run('writer.gb')).stdout, 'unsupported!');
			if (hasLinker) {
				await build('writer', '--llvm-wasm');
				a.equal((await run('writer.wasm')).stdout, 'unsupported!');
			}
			await build('writer', '--native');
			if (process.platform !== 'linux') a.equal(write(), 'unsupported!');
			else await verifyContention();

			async function verifyContention() {
				writeFileSync(holder + '.gb', `probe = (path: String): Int32 {
					@fs.tryLock(path) >> NativeHandle {
						@fs.read('missing', 1) >> IoError { 1 } | Unsupported { -1 } | InvalidRange { -1 } | Buffer<Uint8> { -1 }
					} | Busy { 2 } | InvalidRange { 3 } | IoError { 4 } | OutOfMemory { -1 } | Unsupported { -1 }
				};
				main {
					(probe('π.lock') != 1 ? 'failed' : '') >> out;
					(probe('π.lock\0extra') != 3 ? 'failed' : '') >> out;
					(probe('.') != 4 ? 'failed' : '') >> out;
					@fs.tryLock('π.lock') >> (h: own NativeHandle) {
						loop >> (i: Int32) { i >= 100 ? break; (probe('π.lock') != 2 ? 'failed' : '') >> out };
						'ready' >> out;
						stdin() >> Buffer<Uint8> { close(h) >> out } | Error { 'failed' >> out }; done
					} | Error { 'error' >> out }
				}`);
				await build('holder', '--native');
				for (const release of ['close', 'exit']) {
					const bytes = Buffer.from([0, 255, release.length]);
					writeFileSync(join(directory, 'input'), bytes);
					writeFileSync(data, 'unchanged');
					const child = spawn(holder, [], { cwd: directory, timeout: 10000 });
					const exited = once(child, 'exit');
					const output = child.stdout[Symbol.asyncIterator]();
					const descriptors = () => readdirSync(`/proc/${child.pid}/fd`).length;
					try {
						a.equal(String((await output.next()).value), 'ready');
						a.equal(descriptors(), 4);
						a.equal(write(), 'busy!');
						a.equal(readFileSync(data, 'utf8'), 'unchanged');
						if (release === 'close') {
							child.stdin.write('x');
							a.equal(String((await output.next()).value), '0');
							a.equal(descriptors(), 3);
						} else {
							child.kill('SIGKILL');
							await exited;
						}
						a.equal(write(), '3!');
						a.ok(readFileSync(data).equals(bytes));
						a.equal(readFileSync(path, 'utf8'), release === 'exit' ? 'keep' : '');
					} finally {
						child.kill();
						await exited;
					}
					writeFileSync(path, 'keep');
				}
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
});

function resourceSlotTests(s: TestApi, hasLinker: boolean) {
	function slotCase(title: string, source: string, expected?: string) {
		s.test(title, async (a: TestApi) => {
			const cwd = mkdtempSync(join(process.cwd(), '.gbc-union-'));
			const options = { cwd, encoding: 'utf8', timeout: 5000 } as const;
			try {
				writeFileSync(join(cwd, 'slots.gb'), source);
				const check = (file: string) => {
					const result = spawnSync(process.execPath, [executable, 'run', file], options);
					if (expected !== undefined) a.equal(result.stdout, expected);
					else a.ok(result.stderr.includes('unreachable'), result.stderr);
				};
				check('slots.gb');
				if (hasLinker) {
					await execute(process.execPath, [executable, 'build', '--llvm-wasm', 'slots.gb'], options);
					check('slots.wasm');
				}
				await execute(process.execPath, [executable, 'build', '--native', 'slots.gb'], options);
				const result = spawnSync(join(cwd, 'slots'), [], options);
				if (expected !== undefined) a.equal(result.stdout, expected);
				else a.ok(result.signal === 'SIGTRAP' || result.signal === 'SIGILL');
			} finally {
				rmSync(cwd, { recursive: true, force: true });
			}
		});
	}

	slotCase('vector union dispatch distinguishes lane types', `
show = (v: Vector<Float32> | Vector<Uint8>): Void {
	v >> Vector<Float32> { simd.sum($) >> out } | Vector<Uint8> { equalMask($, Vector<Uint8>(255)) >> out }
};
main { show(Vector<Uint8>(255)); show(Vector<Float32>(1)) }`, '655354');

	slotCase('byte equality masks preserve lane order across backends', `match = (b: Buffer<Uint8>, i: Int32, byte: Uint8): Uint32 {
	Vector<Uint8>(b, i) >> { equalMask($, Vector<Uint8>(byte)) }
};
identity = <T>(value: T): T { value };
main {
	b = Buffer<Uint8>(17);
	simd.store(b, 1, identity(Vector<Uint8>(255)));
	match(b, 1, 255) >> out;
	match(b, 1, 0) >> out;
	set(b, 1, Uint8(128)); set(b, 6, Uint8(128)); set(b, 16, Uint8(128));
	match(b, 1, 128) >> out;
	match(b, 0, 128) >> out
}`, '6553503280166');

	for (const i of [-1, 2, 2147483647])
		slotCase(`byte vector load traps at dynamic index ${i}`, `
			read = (b: Buffer<Uint8>, i: Int32): Uint32 { equalMask(Vector<Uint8>(b,i), Vector<Uint8>(0)) };
			main { b = Buffer<Uint8>(17); read(b,${i}) >> out }`);

	slotCase('sparse slots compare exact wide integers before extraction', `
		main {
			b=Slots<Int32>(1); set(b,0,7); n=Int64(1) <: 53;
			x=(n==n+1) && extract(b,0)==7; x >> out;
			y=(n<n+1) || extract(b,0)==7; y >> out;
			a=Array<Int32>(1); set(a,0,1);
			z=(length(a)==0) && extract(b,0)==7; z >> out; get(b,0) >> out
		}`, 'falsetruefalse7');
	slotCase('sparse slots preserve skipped extractions', `
		read=(skip:Bool) {
			b=Slots<Int32>(1); set(b,0,7);
			x=skip || extract(b,0)==0; x >> out;
			y=skip ? 1 : extract(b,0); y >> out;
			get(b,0) >> out
		};
		main { read(true) }`, 'true17');
	slotCase('sparse slots relocate through distinct projected fields', `move=(a:var Slots<Int32>,b:var Slots<Int32>) { set(b,0,extract(a,0)) }; main { p=[a=Slots<Int32>(1),b=Slots<Int32>(1)]; set(p.a,0,7); move(p.a,p.b); get(p.b,0) >> out }`, '7');
	slotCase('sparse slots bind partial inline labels positionally', `main { p=[i=1,items=Slots<Int32>(2),b=Slots<Int32>(2)]; set(p.items,1,7); p >> (i:Int32,b:Slots<Int32>,c:Slots<Int32>) { get(b,i) >> out } }`, '7');
	slotCase('sparse slots preserve writes in inline tuple stages', `main { p=[1,Slots<Int32>(2)]; set(p.1,1,7); p >> (i:Int32,b:Slots<Int32>) { get(b,i) >> out } }`, '7');
	slotCase('sparse slots track non-leading mutable fields', `put=(i:Int32,b:var Slots<Int32>):Void { set(b,i,7) }; main { p=[1,Slots<Int32>(2)]; p >> put; get(p.1,1) >> out }`, '7');
	slotCase('sparse slots track stored writes with a defaulted argument', `put=(b:var Slots<Int32>,i:Int32,v:Int32=7):Void { set(b,i,v) }; main { p=[Slots<Int32>(2),1]; p >> put; get(p.0,1) >> out }`, '7');
	slotCase('sparse slots track writes by the selected overloaded stage', `put = (b:var Slots<Int32>,i:Int32):Void { set(b,i,7) } | (i:Int32):Void { i >> out };
main { p=[items=Slots<Int32>(2),offset=1]; p >> put; get(p.items,1) >> out }`, '7');
	slotCase('sparse slots retain writes through stored field projections', `
		main {
			p=[items=Slots<Int32>(1),offset=0]; set(p.items,0,7);
			p >> get >> out; get(p) >> out; p >> extract >> out;
			p >> occupied >> out; set(p.items,0,9); p >> get >> out;
			r=[pair=[items=Slots<Int32>(1),offset=0]];
			set(r.pair.items,0,6); r.pair >> get >> out; get(r.pair) >> out
		}`, '777false966');
	slotCase('sparse slots preserve signed narrow fields and prior writes through records', `
		type Row=[x:Int8,y:Int16];
		main {
			b=Slots<Row>(1); set(b,0,[x=Int8(0-1),y=Int16(0-2)]);
			r=[b=b]; get(r.b,0).x >> out; get(r.b,0).y >> out;
			c=[b=Slots<Row>(1)]; set(c.b,0,[x=Int8(0-3),y=Int16(0-4)]);
			get(c.b,0).x >> out; get(c.b,0).y >> out
		}`, '-1-2-3-4');
	slotCase('sparse slots track zero and signed values across adjacent bitmap bytes', `
		main {
			b=Slots<Int8>(9); capacity(b) >> out;
			set(b,7,Int8(0-1)); set(b,8,Int8(0));
			get(b,7) >> out; occupied(b,8) >> out;
			unset(b,7); occupied(b,7) >> out; extract(b,8) >> out;
			occupied(b,8) >> out
		}`, '9-1truefalse0false');
	for (const wasm of hasLinker ? [false, true] : [false])
		s.test('sparse slots balance nested allocations on ' + (wasm ? 'LLVM Wasm' : 'native'), (a: TestApi) =>
			allocationTest(a, wasm, [{
				debug: false, expected: 'key3falsekey3key4',
				sys: { readFile: () => slotOwners, readBytes: () => new Uint8Array() },
			}]));
	slotCase('sparse slots transfer nested record owners', slotOwners, 'key3falsekey3key4');
	slotCase('sparse slots move strings between allocations', `put = <T>(b: var Slots<T>, i: Int32, v: own T) { set(b,i,v) };
move = <T>(a: var Slots<T>, i: Int32): own T { extract(a,i) };
make = (n: Int32): own String { 'abc\${n}' };
main {
 a = Slots<String>(19);
 b = Slots<String>(13);
 put(a,17,make(5));
 put(a,16,make(6));
 set(a,17,make(7));
 set(b,11,move(a,17));
 get(a,16) >> out;
 occupied(a,17) >> out;
 get(b,11) >> out;
 unset(b,11);
 unset(b,11);
 set(b,11,extract(a,16));
 get(b,11) >> out
}
`, 'abc6falseabc7abc6');
	for (const index of [-1, 0, 1, 2])
		slotCase(`sparse slots reject invalid dynamic read ${index}`, `
			read = (b:Slots<Int32>,i:Int32):Int32 { get(b,i) };
			main { b=Slots<Int32>(2); set(b,1,7); extract(b,1) >> out; read(b,${index}) >> out }`);
	slotCase('sparse slots trap on dynamic extraction from a vacancy', `
		remove = (b:var Slots<String>,i:Int32):own String { extract(b,i) };
		main { b=Slots<String>(1); remove(b,0) >> out }`);
	for (const size of [-1, 2147483647])
		slotCase(`sparse slots reject invalid dynamic capacity ${size}`, `
			make = (n:Int32):own Slots<Int64> { Slots<Int64>(n) };
			main { make(${size}) >> capacity >> out }`);

	slotCase('Slots windows preserve inline record stride and ownership through nested reads', `
		type Row = [key:Int32, name:String];
		view = <T>(b:Slots<T>,i:Int32):Buffer<T> { window(b,i,i+2) };
		read = (b:Buffer<Row>):String { get(window(b,1,2),0).name };
		main {
			b=Slots<Row>(10); set(b,7,[key=1,name='first']); set(b,8,[key=2,name='last\${8}']);
			w=view(b,7); get(w,0).key >> out; read(w) >> out; unset(b,7); occupied(b,8) >> out
		}`, '1last8true');

	slotCase('Slots windows keep Buffer identity through recursive tagged calls', `
		read = (a: Buffer<Int32> | String, n:Int32):Int32 {
			n == 0 ? (a >> Buffer<Int32> { length($)*10+get($,0) } | String { length($) }) : read(a,n-1)
		};
		outer = (f:Bool):Int32 {
			b=Slots<Int32>(2); set(b,1,7);
			next read(f ? window(b,1,2) : 'abc',1)
		};
		main { outer(true) >> out; outer(false) >> out }`, '173');

	slotCase('Slots windows permit empty endpoints and relative scalar reads', `
		main {
			b=Slots<Int32>(4); set(b,2,0); length(window(b,4,4)) >> out;
			b -> window(2,3) -> get(0) >> out; [b,2,3] >> window >> length >> out;
			set(b,2,7); get(b,2) >> out
		}`, '0017');

	for (const [label, setup, start, end] of [
		['hole', '', 0, 3], ['cleared', 'set(b,1,1); unset(b,1);', 0, 3],
		['extracted', 'set(b,1,1); extract(b,1) >> out;', 0, 3],
		['past capacity', '', 3, 4], ['negative', '', -1, 0], ['reversed', '', 2, 1],
	]) slotCase(`Slots windows trap before length on dynamic ${label}`, `
		size = (b:Slots<Int32>,i:Int32,j:Int32):Int32 { length(window(b,i,j)) };
		main { b=Slots<Int32>(3); set(b,0,0); set(b,2,0); ${setup} size(b,${start},${end}) >> out }`);

	slotCase('Buffer windows retain their offset and extent in borrowed tagged unions', `
		read = (a: Buffer<Int32> | String, n:Int32):Int32 {
			c=Buffer<Int32>(3); set(c,0,8); v=window(c,0,2);
			next n == 0 ? (a >> Buffer<Int32> { length($)*10+get($,0) } | String { length($) }) + get(v,0) : read(a,n-1)
		};
		outer = (f:Bool):Int32 {
			b=Buffer<Int32>(2); set(b,0,3); set(b,1,7);
			next read(f ? window(b,1,2) : 'abc',1)
		};
		main { outer(true) >> out; outer(false) >> out }`, '2511');

	slotCase('Buffer windows use relative offsets for byte vector reads', `
		main {
			b = Buffer<Uint8>(17); simd.store(b,1,Vector<Uint8>(255));
			v = window(b,1,17); equalMask(Vector<Uint8>(v,0), Vector<Uint8>(255)) >> out
		}`, '65535');

	slotCase('Buffer windows preserve typed reads through recursion, generic calls, pipes and slice', `
		sub = <T>(b: Buffer<T>, i: Int32): Buffer<T> { window(b,i,length(b)) };
		tail = (b: Buffer<Int32>, n: Int32): Buffer<Int32> { n == 0 ? b : tail(sub(b,1),n-1) };
		main {
			b = Buffer<Int32>(4); set(b,1,5); set(b,2,7);
			w = tail(b,2); length(w) >> out; get(w,0) >> out;
			length(window(w,2,2)) >> out; slice(b,1,3) >> out;
			s = Buffer<String>(2); set(s,1,'a\${1}');
			s -> window(1,2) -> get(0) >> out;
			r = Buffer<[x:Int32,s:String]>(2); set(r,1,[x=8,s='b\${2}']);
			v = sub(r,1); get(v,0).s >> out; get(v,0).x >> out;
			set(r,1,[x=9,s='next']); get(r,1).x >> out
		}`, '27057a1b289');

	for (const [start,end,index] of [[-1,1,0],[2,1,0],[0,2147483647,0],[1,2,-1],[1,2,1],[2,2,0]])
		slotCase(`Buffer windows trap at dynamic [${start},${end}) index ${index}`, `
			read = (b: Buffer<Int32>, start: Int32, end: Int32, i: Int32): Int32 { get(window(b,start,end),i) };
			main { read(Buffer<Int32>(3),${start},${end},${index}) >> out }`);

	slotCase('Buffer windows trap on a dynamic vacant resource range', `
		size = (b: Buffer<NativeHandle>, end: Int32): Int32 { length(window(b,0,end)) };
		main { b = Buffer<NativeHandle>(1); size(b,1) >> out }`);

	slotCase('String get preserves positional binding for carried records', `
		main {
			b = Buffer<Int32>(1); set(b,0,65);
			r = [items=b,offset=0]; r >> get >> out;
			pair = [text='é',offset=1]; pair >> get >> out;
			named = [i=0,s='é']; named >> get >> out
		}`, '65169195');

	slotCase('String get reads unsigned UTF-8 bytes and preserves borrowed owners', `
		make = (s: String): own String { 'S' >> out; next 'A\\00\${s}' };
		index = (): Int32 { 'I' >> out; next 3 };
		read = <T>(s: T, i: Int32): Uint8 { [s,i] >> get };
		spread = <T>(s: T, i: Int32): Uint8 { get([s,i]) };
		bytes = (s: String, i: Int32): Void {
			i == length(s) ? done;
			read(s,i) >> out;
			bytes(s,i+1)
		};
		main {
			get(make('é'),index()) >> out;
			spread('🙂',3) >> out;
			s = make('é🙂');
			bytes(s,0);
			length(s) >> out;
			['é',0] >> get >> out;
			'é' -> get(1) >> out
		}`, 'SI169130S6501951692401591531308195169');

	for (const [s, i] of [['é', -1], ['é', 2], ['é', 3], ['', 0]])
		slotCase(`String get traps at dynamic index ${i} in '${s}'`, `
			read = (s: String,i: Int32): Uint8 { get(s,i) };
			main { read('${s}',${i}) >> out }`);

	slotCase('unset preserves adjacent owners and allows nested and union refill', `
		type Row = [items: Buffer<NativeHandle>,key: Int32];
		type Maybe = Row | Bool;
		extend unset (s: String,i: Int32): Void { i >> out };
		clear = <T>(b: var Buffer<T>, i: Int32): Void { i == 0 ? unset(b,i) : clear(b,i - 1) };
		main {
			b = Array<Row>(3);
			i = length(b);
			b -> set(i,[items=Buffer<NativeHandle>(2),key=0]) -> unset(i) >> length >> out;
			set(b,0,[items=Buffer<NativeHandle>(4),key=1]);
			set(b,1,[items=Buffer<NativeHandle>(5),key=2]);
			clear(b,1);
			unset(b,0);
			length(b) >> out; capacity(b) >> out; capacity(get(b,1).items) >> out;
			set(b,0,[items=Buffer<NativeHandle>(6),key=3]);
			capacity(get(b,0).items) >> out;
			m = Buffer<Maybe>(1);
			set(m,0,false);
			m -> unset(0) >> length >> out;
			set(m,0,false);
			get(m,0) >> Row { $.key >> out } | Bool { $ >> out };
			unset('x',7)
		}`, '123561false7');

	for (const [ctor, index] of [['Buffer', -1], ['Buffer', 1], ['Array', 0]] as const)
		slotCase(`unset traps at dynamic index ${index} in ${ctor}(1)`, `
			clear = (b: var Buffer<NativeHandle>,i: Int32) { unset(b,i) };
			main { b = ${ctor}<NativeHandle>(1); clear(b,${index}) }`);

	for (const [type, value, field] of [['Maybe', 'false', ''], ['Holder', 'Holder([key = 1,item = false])', '.item']])
		for (const state of ['fresh', 'set', 'cleared'])
			slotCase(`resource union ${type}: get on a ${state} slot`, `
				type Row = [handle: NativeHandle, key: Int32];
				type Maybe = Row | Bool;
				type Holder = [key: Int32,item: Maybe];
				main {
					b = Buffer<${type}>(1);
					${state === 'fresh' ? '' : 'set(b,0,' + value + ');'}
					${state === 'cleared' ? 'unset(b,0);' : ''}
					get(b,0)${field} >> Row { $.key >> out } | Bool { $ >> out }
				}`, state === 'set' ? 'false' : undefined);
}

function nativeExecutionTests(s: TestApi) {
	s.test('guards loop exits by buffer length on native and Node Wasm', async (a: TestApi) => {
		const directory = mkdtempSync(join(process.cwd(), '.gbc-guard-'));
		try {
			const path = join(directory, 'guard.gb');
			const native = join(directory, 'guard');
			for (const [operator, status, output] of [['!=', 0, 'ok'], ['==', 2, '']] as const) {
				writeFileSync(path, `main {
					loop >> (i: Int32) {
						i >= 4 ? break;
						b = Buffer<Uint8>(257);
						length(b) ${operator} 257 ? runtime.exit(2)
					};
					'ok' >> out
				}`);
				await execute(process.execPath, [executable, 'build', '--native', '--outdir', directory, path]);
				for (const result of [
					spawnSync(native, { timeout: 10000 }),
					spawnSync(process.execPath, [executable, 'run', path], { timeout: 10000 }),
				]) {
					a.equal(result.status, status, result.error?.message ?? result.stderr.toString());
					a.equal(result.stdout.toString(), output);
				}
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	s.test('random bytes are exact on native and Node Wasm and recover after native failure', async (a: TestApi) => {
		const directory = mkdtempSync(join(process.cwd(), '.gbc-random-'));
		try {
			const path = join(directory, 'random.gb');
			const native = join(directory, 'random');
			const probe = `probe = (size: Int32): Void {
				randomBytes(size) >> Buffer<Uint8> {
					stdout($) >> Int32 { $ != size ? 'bad' >> out } | Error { 'write' >> out }
				} | InvalidRange { 'R' >> out } | Unsupported { 'U' >> out } | IoError { 'E' >> out }
			};`;
			const source = `${probe}
				main { probe(-1); probe(2147483640); probe(0); probe(1); probe(256); probe(257) }`;
			writeFileSync(path, source);
			await execute(process.execPath, [executable, 'build', '--native', '--outdir', directory, path]);
			for (const output of [
				execFileSync(native, [], { timeout: 10000 }),
				execFileSync(process.execPath, [executable, 'run', path], { timeout: 10000 }),
			]) {
				a.equal(output.subarray(0, 2).toString(), 'RR');
				a.equal(output.length, 2 + 1 + 256 + 257);
			}
			const wasm = Program().compile(source, { target: 'llvm-wasm' });
			a.assert(wasm.ir, wasm.errors.map(e => e.message).join('; '));
			a.ok(wasm.ir.includes('"wasm-import-module"="env" "wasm-import-name"="randomHost"'));
			execFileSync('opt', ['-passes=verify', '-disable-output', '-'], { input: wasm.ir });
			const result = Program().compile(`${probe} main { probe(0); probe(257); probe(257) }`, { target: 'llvm' });
			a.assert(result.ir, result.errors.map(e => e.message).join('; '));
			const absent = result.ir.replaceAll('@getentropy', '@missing_entropy');
			buildNative(absent, native);
			a.equal(execFileSync(native).toString(), 'UU');
			buildNative(absent.replace('declare extern_weak i32 @missing_entropy(ptr, i64)', `
				@calls = internal global i32 0
				declare void @llvm.memset.p0.i64(ptr, i8, i64, i1 immarg)
				define i32 @missing_entropy(ptr %dst, i64 %size) {
					%n = load i32, ptr @calls
					%next = add i32 %n, 1
					store i32 %next, ptr @calls
					%byte = trunc i32 %next to i8
					call void @llvm.memset.p0.i64(ptr %dst, i8 %byte, i64 %size, i1 false)
					%fail = icmp eq i32 %next, 2
					%status = sext i1 %fail to i32
					ret i32 %status
				}`), native);
			a.ok(execFileSync(native).equals(Buffer.concat([Buffer.from('E'), Buffer.alloc(256, 3), Buffer.from([4])])));
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	s.test('runs the same binary streams on native and Node Wasm', async (a: TestApi) => {
		const directory = mkdtempSync(join(process.cwd(), '.gbc-streams-'));
		try {
			const path = join(directory, 'streams.gb');
			const native = join(directory, 'streams');
			const source = `main {
				'<' >> out;
				stdin() >> Buffer<Uint8> {
					stdout($) >> Int32 { } | Error { 'write failed' >> out };
					stderr($) >> Int32 { } | Error { 'write failed' >> out }
				} | Error { 'read failed' >> out };
				'>' >> out;
				runtime.exit(9)
			}`;
			writeFileSync(path, source);
			await execute(process.execPath, [executable, 'build', '--native', '--outdir', directory, path]);
			for (const input of [Buffer.alloc(0), Buffer.alloc(12501, Buffer.from([255, 0, 65, 128]))]) {
				for (const result of [
					spawnSync(native, { input, timeout: 10000 }),
					spawnSync(process.execPath, [executable, 'run', path], { input, timeout: 10000 }),
				]) {
					a.equal(result.status, 9, result.error?.message ?? result.stderr.toString());
					a.ok(result.stdout.equals(Buffer.concat([Buffer.from('<'), input, Buffer.from('>')])));
					a.ok(result.stderr.equals(input));
				}
			}
			const wasm = Program().compile(source, { target: 'llvm-wasm' });
			a.assert(wasm.ir, wasm.errors.map(e => e.message).join('; '));
			a.ok(!wasm.ir.includes('randomHost'));
			const checked = spawnSync('opt', ['-passes=verify', '-disable-output', '-'], { input: wasm.ir });
			a.equal(checked.status, 0, checked.stderr.toString());
			writeFileSync(path, `main {
				stdout(Buffer<Uint8>(1)) >> Int32 { runtime.exit(1) } | IoError { runtime.exit(7) }
					| Unsupported { runtime.exit(2) } | InvalidRange { runtime.exit(3) }
			}`);
			await execute(process.execPath, [executable, 'build', '--native', '--outdir', directory, path]);
			const broken = spawnSync('bash', ['-c',
				'trap - PIPE; exec 1> >(exit 0); wait $!; exec "$1"', 'gbc', native,
			], { timeout: 10000 });
			a.equal(broken.status, 7, broken.signal ?? broken.stderr.toString());
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	function batch(label: string, fixtures: { name: string; source: string; output: string }[], afterBuild?: (a: TestApi, directory: string) => Promise<void>) {
		s.test(`builds native executables with LLVM and preserves Wasm output: ${label}`, async (a: TestApi) => {
			const directory = mkdtempSync(join(process.cwd(), '.gbc-native-test-'));
			try {
				const paths = fixtures.map(fixture => {
					const path = join(directory, `${fixture.name}.gb`);
					writeFileSync(path, fixture.source);
					return path;
				});
				await execute(process.execPath, [executable, 'build', '--native', '--outdir', directory, ...paths]);
				for (const fixture of fixtures) {
					const native = await execute(join(directory, fixture.name));
					a.equal(native.stdout, fixture.output);
					const wasm = Program().compile(fixture.source);
					a.assert(wasm.bytes);
					let expected = '';
					runWasm(wasm.bytes, chunk => { expected += chunk; });
					a.equal(native.stdout, expected);
				}
				await afterBuild?.(a, directory);
				a.ok(!readdirSync(directory).some(name => name.startsWith('.gbc-native-')));
			} finally {
				rmSync(directory, { recursive: true, force: true });
			}
		});
	}

	const lanes = [1, 2, 3, 4];
	const round = Math.fround;
	const sum = ([a = 0, b = 0, c = 0, d = 0]: number[]) => round(round(a + b) + round(c + d));
	batch('scalars and pipelines', [
		{
			name: 'scalar',
			source: `mark = (n: Int32): Bool { n >> out; next n > 0 };
choose = (n: Int32, enabled: Bool): Int32 { enabled && mark(n) ? (n == 2 ? n * 20 : -n) : 7 };
main { x = choose(2, true) + choose(3, false); x >> out; (2147483647 + 1) >> out; (1 <: 33) >> out; (-8 :> -31) >> out }`,
			output: '247-21474836482-4',
		},
		{
			name: 'int64',
			source: `add = (value: Int64): Int64 { value + 2 };
choose = (value: Int64, bound: Int32): Int64 { value < bound ? ~value : value - 1 };
main {
	x: Int64 = -1; add(x) >> out; add(2147483648) >> out;
	choose(-2147483649, -1) >> out;
	(9223372036854775807 + 1) >> out; (-9223372036854775808 :> 65) >> out
}`,
			output: '121474836502147483648-9223372036854775808-4611686018427387904',
		},
		{
			name: 'pipeline',
			source: `mark = (x: Int32): Int32 { x >> out; next x + 1 };
twice = (x: Int32): Int32 { x * 2 };
log = (x: Int32): Void { x >> out };
main { value = 20 >> mark >> twice; log(value); 2 >> mark >> twice >> log; 3 >> twice >> out }`,
			output: '2042266',
		},
		{
			name: 'boolean',
			source: `positive = (n: Int32): Bool { n > 0 };
main { true >> out; -1 >> positive >> out; !positive(0) >> out }`,
			output: 'truefalsetrue',
		},
	]);
	batch('numeric operations', [
		{
			name: 'numeric-widths',
			source: `main {
	Uint32(-1) >> out; 18446744073709551615 >> out;
	(Int64(20) + Uint32(-1)) >> out; (Uint32(-1) > 1) >> out;
	Int8(255) >> out; Uint16(-1) >> out; Int32(4294967297) >> out
}`,
			output: '4294967295184467440737095516154294967315true-1655351',
		},
		{
			name: 'floating-point',
			source: `ratio = (a: Float64, b: Float64): Float64 { a / b };
main {
	(Float32(0.1) + Float32(0.2)) >> out; (0.1 + 0.2) >> out;
	Float64(Uint32(-1)) >> out; (-0.0) >> out; ratio(1.0, -0.0) >> out;
	ratio(0.0, 0.0) >> out; (nan != nan) >> out; (nan < 1.0) >> out;
	0.000001 >> out; 0.0000001 >> out; 1000000000000000000000.0 >> out; 1000000000000000100.0 >> out
}`,
			output: '0.300000011920928960.300000000000000044294967295.0-0.0-infinitynantruefalse0.0000011e-71e+211000000000000000100.0',
		},
		{
			name: 'numeric-intrinsics',
			source: `ratio = (a: Float64, b: Float64): Float64 { a / b };
main {
	sqrt(Float32(9.0)) >> out; abs(-2.5) >> out; floor(2.75) >> out;
	ceil(2.25) >> out; trunc(-2.75) >> out; nearest(2.5) >> out; nearest(3.5) >> out;
	ratio(1.0, min(0.0, -0.0)) >> out; ratio(1.0, max(0.0, -0.0)) >> out;
	ratio(1.0, copysign(0.0, -1.0)) >> out; min(nan, 2.0) >> out;
	max(Uint32(-1), Uint32(1)) >> out; min(-9, 3) >> out;
	bits(Float32(-0.0)) >> out; bits(-0.0) >> out
}`,
			output: '32.52.03.0-2.02.04.0-infinityinfinity-infinitynan4294967295-921474836489223372036854775808',
		},
		{
			name: 'checked-numerics',
			source: `divide = (a: Int32, b: Int32): Int32 | DivByZero | NumericOverflow { a / b };
wide = (a: Int64, b: Int64): Int64 | DivByZero | NumericOverflow { a / b };
rem = (a: Int32, b: Int32): Int32 | DivByZero { a % b };
convert = (n: Float64): Int8 | NumericOverflow | OutOfMemory { Int8(n) };
main {
	divide(6, 2) >> Int32 { $ } | DivByZero { 10 } | NumericOverflow { 20 } >> out;
	divide(6, 0) >> Int32 { $ } | DivByZero { 10 } | NumericOverflow { 20 } >> out;
	divide(-2147483648, -1) >> Int32 { $ } | DivByZero { 10 } | NumericOverflow { 20 } >> out;
	wide(-9223372036854775808, -1) >> Int64 { $ } | Error { Int64(21) } >> out;
	rem(-2147483648, -1) >> Int32 { $ } | DivByZero { 99 } >> out;
	convert(127.9) >> Int8 { Int32($) } | NumericOverflow { 90 } | OutOfMemory { 93 } >> out;
	convert(nan) >> Int8 { Int32($) } | Error { 91 } >> out;
	convert(128.0) >> Int8 { Int32($) } | Error { 92 } >> out
}`,
			output: '310202101279192',
		},
	]);
	batch('calls and dispatch', [
		{
			name: 'call-binding',
			source: `mark = (n: Int32): Int32 { n >> out; next n };
sub = (a: Int32, b: Int32 = a + 1): Int32 { a - b };
packed = (a: Int32, b: Int32): Int32 { [a, b] >> sub };
main {
	sub(b = mark(2), a = mark(1)) >> out;
	sub(mark(3), void) >> out;
	[mark(4), mark(5)] >> sub >> out;
	max(y = mark(6), x = mark(7)) >> out; packed(10, 1) >> out
}`,
			output: '21-13-145-16779',
		},
		{
			name: 'specialized-recursion',
			source: `twice = <T>(n: T): T { n + n };
repeat = <T>(n: Int32, value: T): T { n == 0 ? value : repeat(n - 1, twice(value)) };
apply = <T>(f: (T): T, n: T): T { f(n) };
sum = (n: Int32): Int32 { n == 0 ? 0 : n + sum(n - 1) };
tail = (n: Int32, total: Int32): Int32 { n == 0 ? total : tail(n - 1, total + 1) };
main {
	repeat(2, 3) >> out; repeat(2, 0.375) >> out; sum(5) >> out;
	apply((x: Int32): Int32 { x * 2 }, 4) >> out;
	apply((x: Int32): Int32 { x + 2 }, 4) >> out;
	6 >> twice >> out; tail(100000, 0) >> out
}`,
			output: '121.5158612100000',
		},
		{
			name: 'streams-and-threads',
			source: `mark = (n: Int32): Int32 { n >> out; next n };
touch = (n: Int32, extra: Int32): Void { (n + extra) >> out };
maybe = (flag: Bool): Int32 | Void { flag ? 23 : 22 };
echo = { $ };
pair = (n: Int32): { Int32, Int32 } { next n; next n + 1 };
count = (n: Int32): { ...Int32 } { n <= 0 ? done; (n + 4) >> out; next n; next count(n - 1); next n + 10; done };
main {
	mark(3) -> touch(mark(4)) >> out; false -> maybe() >> out;
	pair(8) >> mark >> out; (1, 2) >> { $, $ + 10 } >> out;
	loop >> { $ >= 3 ? break : $ } >> out; count(3) >> out; 2 >> echo >> out
}`,
			output: '34732288991112120127365132',
		},
		{
			name: 'overloaded-dispatch',
			source: `choose = (n: Int32): Int32 { n * 2 } | (b: Bool): Int32 { b ? 7 : 8 };
pair = (n: Int32): { Int32, Bool } { next n; next true };
branch = (b: Bool): Int32 | Bool { b ? 5 : false };
main {
	choose(3) >> out; false -> choose() >> out; pair(3) >> choose >> out;
	branch(true) >> Int32 { $ + 1 } | Bool { $ ? 7 : 8 } >> out;
	branch(false) >> Int32 { $ + 1 } | Bool { $ ? 7 : 8 } >> out;
	3 >> :3 { 6 } | Int32 { $ } >> out
}`,
			output: '68676863',
		},
	]);
	batch('heap and output', [
		{
			name: 'heap-values',
			source: `type Item = [text: String, values: Buffer<Int32>];
make = (n: Int32): own String { 'value\${n}' };
identity = <T>(value: T): T { value };
field = (item: Item): String { item.text };
consume = (value: own String): Int32 { length(value) };
main {
	item = [text = make(12), values = Buffer<Int32>(2)];
	get(item.values, 0) >> out;
	set(item.values, 0, 7);
	get(item.values, 0) >> out;
	item >> field >> out;
	make(3) -> identity() -> length() >> out;
	consume(make(4)) >> out;
	('a\\00b' == 'a\\00b') >> out;
	'é\\00z' >> out
}`,
			output: '07value1266trueé\0z',
		},
		{
			name: 'heap-lifetimes',
			source: `type Item = [n: Int32];
extend String (item: Item): own String { 'item:\${item.n}' };
make = (n: Int32): own String { 'value\${n}' };
pick = (a: String, b: String, k: Int32): String { k > 0 ? a : b };
step = (n: Int32): Int32 { length(pick(make(n), make(n + 1), 0)) };
choose = (n: Int32, v: Int32): own String | Int32 | DivByZero | NumericOverflow {
	text = make(n); next v < 0 ? text : 40 / v
};
read = (n: Int32, text: String): own String { '\${n}:\${text}' };
mark = (n: Int32): Int32 { n >> out; next n };
main {
	Array<String>(1) -> push('left') -> reserveCapacity(8) -> push('right') >> (buffer: Array<String>) {
		get(buffer, 0) >> out; get(buffer, 1) >> out; length(buffer) >> out; capacity(buffer) >> out
	};
	choose(1, -1) >> String { $ } | Int32 { String($) } | Error { 'error' } >> out;
	choose(2, 0) >> String { $ } | Int32 { String($) } | Error { 'error' } >> out;
	choose(3, 2) >> String { $ } | Int32 { String($) } | Error { 'error' } >> out;
	record: var = [n = 4, text = 'record']; record >> read >> out;
	record >> (n: Int32, text: String) { '\${n}:\${text}' } >> out;
	'\${Item([n = 43])} \${0.125} \${Char(128578)}' >> out;
	length([mark(1), mark(2)]) >> out; length(void) >> out; [mark(3), mark(4)].1 >> out;
	loop >> (i: Int32) { i >= 20000 ? break; step(i) > 100 ? break }; 'done' >> out
}`,
			output: 'leftright28value1error204:record4:recorditem:43 0.125 🙂122044done',
		},
		{
			name: 'forwarded-error',
			source: `main {
	randomBytes(-1) >> Buffer<Uint8> { 1 } | Error { $ } >> Int32 { $ >> out } | Error { 3 >> out };
	randomBytes(0) >> Buffer<Uint8> { 1 } | Error { $ } >> Int32 { $ >> out } | Error { 3 >> out }
}`,
			output: '31',
		},
		{ name: 'empty', source: 'main {}', output: '' },
		{ name: 'limits', source: 'main { -2147483648 >> out; 0 >> out; 2147483647 >> out }', output: '-214748364802147483647' },
	]);
	batch('vector replacement', [
		{
			name: 'vectors',
			source: `identity = <T>(x: T): T { x };
divide = <T>(a: T, b: T): T { a / b };
choose = (n: Int32): Vector<Float32> | own String { n > 0 ? Vector<Float32>(n) : '\${n}text' };
main {
	buffer = Buffer<Float32>(9);
	set(buffer, 1, Float32(1)); set(buffer, 2, Float32(2));
	set(buffer, 3, Float32(3)); set(buffer, 4, Float32(4));
	v = identity(Vector<Float32>(buffer, 1));
	one = Vector<Float32>(1); half = Vector<Float32>(0.5);
	simd.store(buffer, 5, v);
	get(buffer, 5) >> out; get(buffer, 6) >> out; get(buffer, 7) >> out; get(buffer, 8) >> out;
	simd.sum(v + one) >> out; simd.sum(v - one) >> out; simd.sum(v * half) >> out;
	simd.sum(v / half) >> out; simd.sum(divide(v, half)) >> out;
	simd.sum(Vector<Float32>(Uint32(4294967295))) >> out;
	simd.sum(Vector<Float32>(Int64(2147483648)) / Vector<Float32>(Int64(1073741824))) >> out;
	simd.sum(Vector<Float32>(Uint64(9223372036854775808)) / Vector<Float32>(Int64(4611686018427387904))) >> out;
	vectors = Buffer<Vector<Float32> >(2);
	set(vectors, 1, v); simd.sum(get(vectors, 1)) >> out;
	set(buffer, 1, Float32(100000000000000000000.0)); set(buffer, 2, Float32(1));
	set(buffer, 3, Float32(0.0 - 100000000000000000000.0)); set(buffer, 4, Float32(1));
	simd.sum(Vector<Float32>(buffer, 1)) >> out;
	choose(2) >> Vector<Float32> { simd.sum($) >> out } | String { $ >> out };
	choose(0) >> Vector<Float32> { simd.sum($) >> out } | String { $ >> out }
}`,
			output: [...lanes, sum(lanes.map(x => x + 1)), sum(lanes.map(x => x - 1)),
				sum(lanes.map(x => x * 0.5)), sum(lanes.map(x => x / 0.5)), sum(lanes.map(x => x / 0.5)),
				4 * round(4294967295), 8, 8, sum(lanes), sum([round(1e20), 1, round(-1e20), 1]), '8', '0text'].join(''),
		},
	], async (a, directory) => {
		const vectorPath = join(directory, 'vectors.gb');
		const vectorArgs = [executable, 'build', '--native', '--outdir', directory, vectorPath];
		const vectorSource = readFileSync(vectorPath, 'utf8');
		const vectorOutput = join(directory, 'vectors');
		const previous = readFileSync(vectorOutput);
		writeFileSync(vectorPath, 'main { Vector<Int32>(1) }');
		const rejected = spawnSync(process.execPath, vectorArgs, { encoding: 'utf8' });
		a.equal(rejected.status, 1);
		a.ok(rejected.stderr.includes('does not satisfy Vector element constraint'));
		a.ok(readFileSync(vectorOutput).equals(previous));
		writeFileSync(vectorPath, vectorSource);
		await Promise.all([execute(process.execPath, vectorArgs), execute(process.execPath, vectorArgs)]);
		a.ok(readFileSync(vectorOutput).equals(previous));
	});
}

function nativeLifecycleTests(s: TestApi) {
	s.test('runtime.exit fails only the current test file on Wasm and native', a => {
		const directory = mkdtempSync(join(process.cwd(), '.gbc-exit-test-'));
		const path = join(directory, 'exit.gb');
		const other = join(directory, 'other.gb');
		const run = (...args: string[]) => spawnSync(process.execPath, [executable, ...args], { encoding: 'utf8', timeout: 10000 });
		try {
			writeFileSync(other, '#test { ok(false) } export target = (): Int32 { 5 }');
			for (const flags of [[], ['--native']]) {
				for (const code of [0, 7, 256]) {
					writeFileSync(path, `#test { stop(); ok(false) } export stop = () { runtime.exit(${code}) }`);
					for (const rest of [[], [other]]) {
						const result = run('test', ...flags, path, ...rest);
						a.equal(result.status, 1, result.stderr);
						a.equal(result.stderr, `${path}: runtime.exit terminated tests prematurely\n`);
						a.equal(result.stdout, rest.length ? `${other}: assertion failed\n2 failed\n` : '1 failed\n');
					}
				}
				writeFileSync(path, '#test { ok(true) } export target = (): Int32 { 5 }');
				const passed = run('test', ...flags, path);
				a.equal(passed.status, 0, passed.stderr);
				a.equal(passed.stdout, 'ok\n');
			}
			writeFileSync(path, 'main { runtime.exit(7) }');
			a.equal(run('run', path).status, 7);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	s.test('matches direct Wasm initialization, exit, debug traces and test reporting', a => {
		const directory = mkdtempSync(join(process.cwd(), '.gbc-lifecycle-test-'));
		const path = join(directory, 'entry.gb');
		const native = join(directory, 'entry');
		const run = (...args: string[]) => spawnSync(process.execPath, [executable, ...args], { encoding: 'utf8', timeout: 10000 });
		try {
			writeFileSync(join(directory, 'seed.gb'), `initialize = (): Int32 { 3 >> out; next 2 };
seedCount = initialize();
export readSeed = (): Int32 { seedCount };`);
			writeFileSync(path, `seed = @.seed;
initialize = (): Int32 { 4 >> out; next seed.readSeed() + 3 };
base = initialize();
main { (base + 2) >> out; runtime.exit(9); 'unreachable' >> out }`);
			const direct = run('run', path);
			const build = run('build', '--native', '--outdir', directory, path);
			a.equal(build.status, 0, build.stderr);
			const result = spawnSync(native, { encoding: 'utf8', timeout: 10000 });
			a.equal(direct.status, 9, direct.stderr);
			a.equal(direct.stdout, '347');
			a.equal(result.status, direct.status);
			a.equal(result.stdout, direct.stdout);

			writeFileSync(path, `initialize = (): Int32 { 'before' >> out; runtime.exit(7); next 2 };
initial = initialize();
main { initial >> out }`);
			const failedInit = run('run', path);
			const failedInitBuild = run('build', '--native', '--outdir', directory, path);
			a.equal(failedInitBuild.status, 0, failedInitBuild.stderr);
			const nativeFailure = spawnSync(native, { encoding: 'utf8', timeout: 10000 });
			a.equal(failedInit.status, 7, failedInit.stderr);
			a.equal(failedInit.stdout, 'before');
			a.equal(nativeFailure.status, failedInit.status);
			a.equal(nativeFailure.stdout, failedInit.stdout);
			writeFileSync(path, `type Missing = Error & [ resource: String ];
missing = (r: own String): own Missing { [ resource = r ] };
inner = (r: own String): own Missing { e = missing(r); next e };
outer = (r: own String): own Missing { e = inner(r); next e };
divide = (a: Int32, b: Int32): Int32 | DivByZero | NumericOverflow { a / b };
main {
	outer('/x') >> out;
	String(outer('/y')) >> out;
	divide(1, 0) >> out;
	divide(-2147483648, -1) >> out;
	divide(-2147483648, -1) >> Int32 { String($) } | DivByZero { String($) } | NumericOverflow { $.operation } >> out
}`);
			for (const flags of [[], ['--debug']]) {
				const wasm = run('run', ...flags, path);
				const build = run('build', '--native', ...flags, '--outdir', directory, path);
				a.equal(build.status, 0, build.stderr);
				const result = spawnSync(native, { encoding: 'utf8', timeout: 10000 });
				a.equal(wasm.status, 0, wasm.stderr);
				const missing = 'Missing at missing:2 (entry.gb)' + (flags.length ? ' <- missing:2 <- inner:3' : '');
				a.equal(wasm.stdout, missing + missing + (flags.length ? ' <- outer:4' : '') +
					'DivByZero at divide:5 (entry.gb)NumericOverflow at divide:5 (entry.gb)Int32 division');
				a.equal(result.status, wasm.status);
				a.equal(result.stdout, wasm.stdout);
			}

			writeFileSync(path, `main { 'not a test' >> out }
#test { ok(true); equal(1, 2); out('first\\nsecond'); equal(target(), 5) }
export target = (): Int32 { 5 };
#test { ok(false) }
export second = (): Int32 { 6 };`);
			const wasmTests = run('test', path);
			const nativeTests = run('test', '--native', path);
			a.equal(wasmTests.status, 1, wasmTests.stderr);
			a.ok(wasmTests.stdout.endsWith('3 failed\n'), wasmTests.stdout);
			a.equal(nativeTests.status, wasmTests.status, nativeTests.stderr);
			a.equal(nativeTests.stdout, wasmTests.stdout);
			a.equal(nativeTests.stderr, wasmTests.stderr);
			const sentinel = join(directory, 'sentinel');
			writeFileSync(sentinel, 'keep');
			for (const assertion of ['', '; equal(1, 2)']) {
				writeFileSync(path, `export filePath = (calls: var Buffer<Int32>): String {
	get(calls, 0) >> Int32 { set(calls, 0, $ + 1) >> Error { 'bad' >> out } } | Error { 'bad' >> out };
	next '${sentinel}'
};
#test {
	calls = Buffer<Int32>(1);
	@fs.write(filePath(calls), Buffer<Uint8>(0)) >> Int32 { ok(false) } | Unsupported { ok(true) }
		| InvalidRange { ok(false) } | IoError { ok(false) };
	get(calls, 0) >> Int32 { equal($, 1) } | Error { ok(false) };
	@fs.tryLock('${sentinel}.lock') >> NativeHandle { ok(false) } | Unsupported { ok(true) }
		| Busy { ok(false) } | InvalidRange { ok(false) } | IoError { ok(false) } | OutOfMemory { ok(false) };
	@fs.write('${sentinel}', Buffer<Uint8>(1)) >> Int32 { ok(false) } | Unsupported { ok(true) }
		| InvalidRange { ok(false) } | IoError { ok(false) };
	@fs.read('${sentinel}', 4) >> Buffer<Uint8> { ok(false) } | Unsupported { ok(true) }
		| InvalidRange { ok(false) } | IoError { ok(false) };
	@fs.read('bad\0path', 4) >> Buffer<Uint8> { ok(false) } | InvalidRange { ok(true) }
		| Unsupported { ok(false) } | IoError { ok(false) };
	stdout(Buffer<Uint8>(0)) >> Int32 { equal($, 0) } | Error { ok(false) };
	stdout(Buffer<Uint8>(1)) >> Int32 { ok(false) } | Unsupported { ok(true) }
		| InvalidRange { ok(false) } | IoError { ok(false) }${assertion}
}
export target = (): Int32 { 5 }`);
				for (const flags of [[], ['--native']]) {
					const result = run('test', ...flags, path);
					a.equal(readFileSync(sentinel, 'utf8'), 'keep');
					a.ok(!existsSync(sentinel + '.lock'));
					a.equal(result.stderr, '');
					a.equal(result.status, assertion ? 1 : 0);
					a.equal(result.stdout, assertion ? `${path}: 1 != 2\n1 failed\n` : 'ok\n');
				}
			}
			writeFileSync(path, '#test { equal(target(), 5) } export target = (): Int32 { 5 }');
			a.equal(run('test', '--native', path).stdout, 'ok\n');
			a.ok(!readdirSync(directory).some(name => name.startsWith('.gbc-native-')));
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
}

function nativeInstructionTests(s: TestApi) {
	s.test('native unary and comparison instructions use the operand width', async a => {
		const directory = mkdtempSync(join(process.cwd(), '.gbc-native-test-'));
		try {
			const path = join(directory, 'negate.gb');
			writeFileSync(path, `neg64 = (n: Int64): Int64 { -n };
neg32 = (n: Float32): Float32 { -n };
less = (x: Float32, y: Float64): Bool { x < y };
main {
	neg64(2147483648) >> out; neg64(-9223372036854775808) >> out;
	neg32(Float32(1.5)) >> out; (1.0 / Float64(neg32(Float32(0.0)))) >> out;
	less(Float32(1.5), 2.0) >> out; less(Float32(nan), 2.0) >> out
}`);
			await execute(process.execPath, [executable, 'build', '--native', '--outdir', directory, path]);
			a.equal((await execute(join(directory, 'negate'))).stdout, '-2147483648-9223372036854775808-1.5-infinitytruefalse');
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	s.test('native unchecked float truncation traps on rounded overflow', async (a: TestApi) => {
		const directory = mkdtempSync(join(process.cwd(), '.gbc-native-test-'));
		const source = 'main { Int32(Float32(2147483647.0)) >> out }';
		try {
			const { bytes } = Program().compile(source);
			a.assert(bytes);
			a.throws(() => runWasm(bytes, () => {}));
			const path = join(directory, 'rounded.gb');
			writeFileSync(path, source);
			await execute(process.execPath, [executable, 'build', '--native', '--outdir', directory, path]);
			const result = spawnSync('bash', ['-c', 'ulimit -c 0; exec "$1"', 'gbc', join(directory, 'rounded')], { encoding: 'utf8' });
			a.ok(result.signal || result.status);
			a.equal(result.stdout, '');
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	s.test('native buffers trap before evaluating an out-of-bounds value', async (a: TestApi) => {
		const directory = mkdtempSync(join(process.cwd(), '.gbc-native-test-'));
		const vector = `mark = (): Vector<Float32> { 3 >> out; next Vector<Float32>(2) };`;
		const cases = [
			{ source: `mark = (n: Int32): Int32 { n >> out; next n };
main { b = Buffer<Int32>(1); 1 >> out; set(b, 2, mark(3)); 4 >> out }`, output: '1' },
			{ source: `${vector} main { b = Buffer<Float32>(4); 1 >> out; simd.store(b, 1, mark()); 4 >> out }`, output: '1' },
			{ source: `${vector} main { b = Buffer<Float32>(4); 1 >> out; simd.store(value = mark(), buffer = b, index = 1); 4 >> out }`, output: '13' },
			{ source: `main { b = Buffer<Float32>(4); 1 >> out; simd.sum(Vector<Float32>(b, -1)) >> out; 4 >> out }`, output: '1' },
			{ source: `main { b = Array<Float32>(4); 1 >> out; simd.sum(Vector<Float32>(b, 0)) >> out; 4 >> out }`, output: '1' },
		];
		try {
			const path = join(directory, 'bounds.gb');
			for (const { source, output } of cases) {
				const { bytes } = Program().compile(source);
				a.assert(bytes);
				let expected = '';
				a.throws(() => runWasm(bytes, chunk => { expected += chunk; }));
				a.equal(expected, output);
				writeFileSync(path, source);
				await execute(process.execPath, [executable, 'build', '--native', '--outdir', directory, path]);
				const result = spawnSync('bash', ['-c', 'ulimit -c 0; exec "$1"', 'gbc', join(directory, 'bounds')], { encoding: 'utf8' });
				a.ok(result.signal || result.status);
				a.equal(result.stdout, expected);
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
}

function nativeFailureTests(s: TestApi) {
	s.test('rejects unsupported native builds without replacing an executable', a => {
		const directory = mkdtempSync(join(process.cwd(), '.gbc-native-test-'));
		const path = join(directory, 'input.gb');
		const output = join(directory, 'input');
		try {
			writeFileSync(output, 'previous executable');
			for (const source of ['main {', 'main { missing >> out }', 'value = 42']) {
				writeFileSync(path, source);
				const result = spawnSync(process.execPath, [executable, 'build', '--native', '--outdir', directory, path], { encoding: 'utf8' });
				a.equal(result.status, 1);
				a.ok(result.stderr.length > 0);
				a.equal(readFileSync(output, 'utf8'), 'previous executable');
			}
			writeFileSync(path, 'main { 42 >> out }');
			for (const args of [['run', '--native', path], ['build', '--native', '--wasm', path], ['build', '--native']]) {
				const result = spawnSync(process.execPath, [executable, ...args], { encoding: 'utf8' });
				a.equal(result.status, 1);
				a.ok(result.stderr.length > 0);
			}
			const extensionless = join(directory, 'source');
			const source = 'main { 42 >> out }';
			writeFileSync(extensionless, source);
			const collision = spawnSync(process.execPath, [executable, 'build', '--native', '--outdir', directory, extensionless], { encoding: 'utf8' });
			a.equal(collision.status, 1);
			a.ok(collision.stderr.includes('overwrite source'));
			a.equal(readFileSync(extensionless, 'utf8'), source);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	s.test('cleans up failed native toolchains and permits retry', a => {
		const { command, target } = nativeToolchain(process.platform, process.arch);
		const directory = mkdtempSync(join(process.cwd(), '.gbc-native-test-'));
		const tools = join(directory, 'tools');
		const path = join(directory, 'input.gb');
		const output = join(directory, 'input');
		const args = [executable, 'build', '--native', '--outdir', directory, path];
		try {
			mkdirSync(tools);
			writeFileSync(path, "main { 'heap${42}' >> out }");
			writeFileSync(output, 'previous executable');
			const missing = spawnSync(process.execPath, args, { encoding: 'utf8', env: { ...process.env, PATH: tools } });
			a.equal(missing.status, 1);
			a.ok(missing.stderr.includes(`${command}:`));
			a.equal(readFileSync(output, 'utf8'), 'previous executable');
			const driver = join(tools, command);
			for (const reportedTarget of ['', target]) {
				writeFileSync(driver, `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(reportedTarget)});\n`, { mode: 0o755 });
				const rejected = spawnSync(process.execPath, args, { encoding: 'utf8', env: { ...process.env, PATH: tools } });
				a.equal(rejected.status, 1);
				a.ok(rejected.stderr.includes(reportedTarget ? 'opt:' : 'target'));
				a.equal(readFileSync(output, 'utf8'), 'previous executable');
				a.ok(!readdirSync(directory).some(name => name.startsWith('.gbc-native-')));
			}
			rmSync(driver);
			for (const tool of ['opt', 'llc', command]) {
				const fixture = join(tools, tool);
				writeFileSync(fixture, `#!${process.execPath}\nif (process.argv.includes('-dumpmachine') || process.argv.includes('-print-target-triple')) { process.stdout.write(${JSON.stringify(target)}); } else { process.stderr.write('forced tool failure'); process.exit(23); }\n`, { mode: 0o755 });
				const failed = spawnSync(process.execPath, args, { encoding: 'utf8', env: { ...process.env, PATH: `${tools}:${process.env.PATH}` } });
				a.equal(failed.status, 1);
				a.ok(failed.stderr.includes(`${tool}: forced tool failure`));
				a.equal(readFileSync(output, 'utf8'), 'previous executable');
				a.ok(!readdirSync(directory).some(name => name.startsWith('.gbc-native-')));
				rmSync(fixture);
			}
			const retry = spawnSync(process.execPath, args, { encoding: 'utf8' });
			a.equal(retry.status, 0);
			a.equal(spawnSync(output, [], { encoding: 'utf8' }).stdout, 'heap42');
			a.ok(!readdirSync(directory).some(name => name.startsWith('.gbc-native-')));
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	s.test('rejects invalid LLVM Wasm build options and inputs', a => {
		const directory = mkdtempSync(join(process.cwd(), '.gbc-llvm-wasm-test-'));
		const source = join(directory, 'input.gb');
		const output = join(directory, 'input.wasm');
		const run = (...args: string[]) => spawnSync(process.execPath, [executable, ...args], { encoding: 'utf8' });
		try {
			writeFileSync(source, 'export value = (): Int32 { 42 };');
			writeFileSync(output, 'previous Wasm');
			for (const args of [
				['run', source], ['test', source], ['library', source], ['fmt', source], [source],
				['build'], ['build', '--wasm', source], ['build', '--native', source],
			]) {
				const result = run('--llvm-wasm', ...args);
				a.equal(result.status, 1);
				a.ok(result.stderr.includes('--llvm-wasm requires build'));
			}
			const build = ['build', '--llvm-wasm', '--outdir', directory];
			const missingMain = run(...build, source);
			a.equal(missingMain.status, 1);
			a.ok(missingMain.stderr.includes('requires a `main` block'));
			a.equal(readFileSync(output, 'utf8'), 'previous Wasm');
			writeFileSync(output, 'main { 42 >> out }');
			const collision = run(...build, output);
			a.equal(collision.status, 1);
			a.ok(collision.stderr.includes('overwrite source'));
			a.equal(readFileSync(output, 'utf8'), 'main { 42 >> out }');
			const alias = join(directory, 'alias');
			symlinkSync(directory, alias, 'junction');
			const aliasedCollision = run('build', '--llvm-wasm', '--outdir', alias, output);
			a.equal(aliasedCollision.status, 1);
			a.ok(aliasedCollision.stderr.includes('overwrite source'), aliasedCollision.stderr);
			a.equal(readFileSync(output, 'utf8'), 'main { 42 >> out }');
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	s.test('preserves LLVM Wasm output across tool failures, rejects invalid artifacts, and retries', a => {
		const directory = mkdtempSync(join(process.cwd(), '.gbc-llvm-wasm-test-'));
		const tools = join(directory, 'tools');
		const source = join(directory, 'input.gb');
		const output = join(directory, 'input.wasm');
		const args = [executable, 'build', '--llvm-wasm', '--outdir', directory, source];
		const writeTool = (name: string, script: string) =>
			writeFileSync(join(tools, name), `#!${process.execPath}\n${script}\n`, { mode: 0o755 });
		const linkArtifact = (hex: string) =>
			writeTool('wasm-ld', `import('node:fs').then(fs => fs.writeFileSync(process.argv.at(-1), Buffer.from('${hex}', 'hex')))`);
		const run = () => spawnSync(process.execPath, args, { encoding: 'utf8', env: { ...process.env, PATH: tools } });
		const checkFailure = (message: string) => {
			const result = run();
			a.equal(result.status, 1);
			a.ok(result.stderr.includes(message), result.stderr);
			a.equal(readFileSync(output, 'utf8'), 'previous Wasm');
			a.ok(!readdirSync(directory).some(name => name.startsWith('.gbc-llvm-wasm-')));
		};
		try {
			mkdirSync(tools);
			writeFileSync(source, 'main { 42 >> out }');
			const direct = spawnSync(process.execPath, [executable, 'build', '--outdir', directory, source], { encoding: 'utf8' });
			a.equal(direct.status, 0, direct.stderr);
			const validWasm = readFileSync(output).toString('hex');
			writeFileSync(output, 'previous Wasm');

			for (const tool of ['opt', 'llc', 'wasm-ld']) {
				checkFailure(`${tool}:`);
				writeTool(tool, "process.stderr.write('forced failure'); process.exit(23)");
				checkFailure(`${tool}: forced failure`);
				writeTool(tool, '');
			}
			for (const [hex, error] of [
				['00', 'WebAssembly.Module'],
				['0061736d01000000', 'must export main and memory'],
				['0061736d0100000001040160000002090103656e7601780000', 'Unsupported WebAssembly import: env.x'],
			] as const) {
				linkArtifact(hex);
				checkFailure(error);
			}
			linkArtifact(validWasm);
			const retry = run();
			a.equal(retry.status, 0, retry.stderr);
			a.equal(readFileSync(output).toString('hex'), validWasm);
			a.ok(!readdirSync(directory).some(name => name.startsWith('.gbc-llvm-wasm-')));
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	s.test('native output flushes before an allocation trap', (a: TestApi) => {
		const directory = mkdtempSync(join(process.cwd(), '.gbc-native-test-'));
		try {
			const native = join(directory, 'allocation');
			const { ir } = Program().compile("main { 'before' >> out; b = Buffer<Int32>(1); get(b, 0) >> out }", { target: 'llvm' });
			a.assert(ir);
			buildNative(ir.replaceAll('@calloc(', '@testcalloc(').replace(
				'declare ptr @testcalloc(i64, i64)', 'define ptr @testcalloc(i64, i64) { ret ptr null }',
			), native);
			const result = spawnSync('bash', ['-c', 'ulimit -c 0; exec "$1"', 'gbc', native], { encoding: 'utf8' });
			a.ok(result.signal);
			a.equal(result.stdout, 'before');
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
}

function llvmWasmTests(s: TestApi, hasLinker: boolean) {
	if (hasLinker) {
		s.test('links stored and inline tuples through the LLVM Wasm runtime', (a: TestApi) => {
			const directory = mkdtempSync(join(process.cwd(), '.gbc-tuples-'));
			try {
				const linked = join(directory, 'tuple.wasm');
				for (const input of ['[1, 7]', 'v = [1, 7]; v']) {
					const source = `f = (x: Int32, y: Int32): Int32 { x + y }; main { ${input} >> f >> out }`;
					const { ir, errors } = Program().compile(source, { target: 'llvm-wasm' });
					a.assert(ir, errors.map(e => e.message).join('; '));
					buildLlvmWasm(ir, linked);
					let output = '';
					runWasm(readFileSync(linked), chunk => { output += chunk; });
					a.equal(output, '8');
				}
				const previous = readFileSync(linked);
				throws(() => buildLlvmWasm(`
declare void @missing()
define void @main() {
  call void @missing()
  ret void
}`, linked), /wasm-ld:.*missing/s);
				a.ok(readFileSync(linked).equals(previous));
			} finally {
				rmSync(directory, { recursive: true, force: true });
			}
		});

		s.test('LLVM Wasm compares string bytes across a direct call', async a => {
			const cwd = mkdtempSync(join(process.cwd(), '.gbc-compare-'));
			try {
				for (const [op, suffix, expected] of [['==', '1', 'true'], ['==', '2', 'false'], ['!=', '2', 'true']]) {
					writeFileSync(join(cwd, 'compare.gb'), `change = (b: var Buffer<String>): String {
	set(b, 0, 'new'); next 'original${suffix}'
};
main {
	b = Buffer<String>(1); set(b, 0, 'original\${1}');
	c = Buffer<String>(1); set(c, 0, 'old');
	(get(b, 0) ${op} change(c)) >> out
}`);
					await execute(process.execPath, [executable, 'build', '--llvm-wasm', 'compare.gb'], { cwd });
					const result = await execute(process.execPath, [executable, 'run', 'compare.wasm'], { cwd });
					a.equal(result.stdout, expected);
				}
			} finally {
				rmSync(cwd, { recursive: true, force: true });
			}
		});

		s.test('LLVM Wasm links memcmp alone and compares unsigned bytes', a => {
			const directory = mkdtempSync(join(process.cwd(), '.gbc-memcmp-'));
			try {
				const linked = join(directory, 'compare.wasm');
				buildLlvmWasm(`
@left = global i8 255
@right = global i8 1
declare i32 @memcmp(ptr, ptr, i64) nobuiltin
declare void @llvm.trap()
define void @main() {
  %empty = call i32 @memcmp(ptr @left, ptr @right, i64 0)
  %equal = icmp eq i32 %empty, 0
  %diff = call i32 @memcmp(ptr @left, ptr @right, i64 1)
  %greater = icmp sgt i32 %diff, 0
  %ok = and i1 %equal, %greater
  br i1 %ok, label %end, label %fail
fail:
  call void @llvm.trap()
  unreachable
end:
  ret void
}`, linked);
				a.ok(runWasm(readFileSync(linked)).completed);
			} finally {
				rmSync(directory, { recursive: true, force: true });
			}
		});

		s.test('LLVM Wasm heap grows, reuses cleared storage and recovers from overflow', a => {
			const directory = mkdtempSync(join(process.cwd(), '.gbc-heap-'));
			try {
				const linked = join(directory, 'heap.wasm');
				buildLlvmWasm(`
declare void @llvm.trap()
declare ptr @calloc(i64, i64) nobuiltin
declare void @free(ptr) nobuiltin
define void @main() {
  %bad = call ptr @calloc(i64 4294967296, i64 4294967296)
  %overflow = icmp eq ptr %bad, null
  %huge = call ptr @calloc(i64 1, i64 1073741824)
  %bounded = icmp eq ptr %huge, null
  %failed = and i1 %overflow, %bounded
  %first = call ptr @calloc(i64 2, i64 65536)
  %address = ptrtoint ptr %first to i32
  %offset = and i32 %address, 15
  %aligned = icmp eq i32 %offset, 0
  %live = icmp ne ptr %first, null
  %tail = getelementptr i8, ptr %first, i32 131071
  store volatile i8 42, ptr %tail
  call void @free(ptr %first)
  %second = call ptr @calloc(i64 1, i64 131072)
  %reused = icmp eq ptr %first, %second
  %value = load volatile i8, ptr %tail
  %clear = icmp eq i8 %value, 0
  %valid = and i1 %aligned, %live
  %recovered = and i1 %failed, %valid
  %clean = and i1 %reused, %clear
  %ok = and i1 %recovered, %clean
  br i1 %ok, label %end, label %fail
fail:
  call void @llvm.trap()
  unreachable
end:
  ret void
}`, linked);
				a.ok(runWasm(readFileSync(linked)).completed);
			} finally {
				rmSync(directory, { recursive: true, force: true });
			}
		});

		s.test('links runnable GB WebAssembly with real LLVM and supports concurrent replacement', async a => {
			const directory = mkdtempSync(join(process.cwd(), '.gbc-llvm-wasm-test-'));
			const source = join(directory, 'input.gb');
			const output = join(directory, 'input.wasm');
			const args = [executable, 'build', '--llvm-wasm', '--outdir', directory, source];
			const run = (path: string) => spawnSync(process.execPath, [executable, 'run', path], { encoding: 'utf8' });
			try {
				writeFileSync(join(directory, 'seed.gb'), `initialize = (): Int32 { 'init:' >> out; next 2 };
seed = initialize();
export base = (): Int32 { seed };`);
				const program = `seed = @.seed;
sum = (n: Int32, total: Int32): Int32 { n == 0 ? total : sum(n - 1, total + n) };
main {
		sum(3, seed.base()) >> out; 'héllo' >> out; Char(128578) >> out;
		true >> out; false >> out; 0 >> out;
		-2147483648 >> out; -9223372036854775808 >> out;
		18446744073709551615 >> out; Uint32(-1) >> out; 1.25 >> out;
		runtime.exit(9); 'unreachable' >> out
}`;
				writeFileSync(source, program);
				const direct = run(source);
				a.equal(direct.status, 9, direct.stderr);
				const results = await Promise.all([execute(process.execPath, args), execute(process.execPath, args)]);
				for (const result of results) a.equal(result.stdout.trim(), output);
				const linked = run(output);
				a.equal(linked.status, 9, linked.stderr);
				a.equal(linked.stdout, direct.stdout);
				const previous = readFileSync(output);

				writeFileSync(source, "pack = (value: Int32): String { 'value: ${value}' }; main { pack(42) >> out }");
				await execute(process.execPath, args);
				a.equal(run(output).stdout, 'value: 42');

				writeFileSync(source, "main { 'replacement' >> out }");
				await execute(process.execPath, args);
				a.equal(run(output).stdout, 'replacement');
				a.ok(!readFileSync(output).equals(previous));
				a.ok(!readdirSync(directory).some(name => name.startsWith('.gbc-llvm-wasm-')));
			} finally {
				rmSync(directory, { recursive: true, force: true });
			}
		});
	}
}
