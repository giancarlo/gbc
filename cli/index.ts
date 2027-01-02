#!/usr/bin/env node
import { randomFillSync } from 'node:crypto';
import { accessSync, chmodSync, chownSync, constants, renameSync, rmSync, openSync, closeSync, readSync, writeSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmdirSync, lstatSync, readlinkSync, realpathSync, statSync } from 'fs';
import { readFile } from 'fs/promises';
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'path';

import { parseParameters, program } from '@cxl/program';
import { InvalidUtf8Error, loadCompiler, type CompileOptions } from '../compiler/program.js';
import { runWasm } from '../compiler/host.js';
import { ast } from '../compiler/debug.js';
import { formatError } from '../sdk/index.js';
import { buildLlvmWasm, buildNative, runNativeTests } from './llvm.js';

const { Program } = await loadCompiler(async () =>
	new Uint8Array(await readFile(new URL('./stdlib.gbm', import.meta.url))),
);

export interface Project {
	files: string[];
}

const nativeArch = process.arch === 'arm64' || process.arch === 'x64' ? process.arch : undefined;
const nativeOS = process.platform === 'darwin' || process.platform === 'linux' ? process.platform : undefined;
const fileSys = sourceSystem(path => readFileSync(path));

function sourceSystem(readBytes: (path: string) => Uint8Array) {
	const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
	return {
		readBytes,
		readFile(path: string) {
			const bytes = readBytes(path);
			try {
				return decoder.decode(bytes);
			} catch {
				throw new InvalidUtf8Error(`${path}: invalid UTF-8`);
			}
		},
	};
}

function transferFile(path: string, bytes: Uint8Array, read: boolean): number {
	const fd = openSync(path, read ? 'r' : 'w');
	try {
		let offset = 0;
		while (offset < bytes.length) {
			const count = read ? readSync(fd, bytes, offset, bytes.length - offset, null)
				: writeSync(fd, bytes, offset, bytes.length - offset);
			if (!count) return read ? offset : -3;
			offset += count;
		}
		return read && readSync(fd, new Uint8Array(1), 0, 1, null) ? -2 : offset;
	} finally {
		closeSync(fd);
	}
}

/** `gbc run x.gb | x.wasm` — compile if needed, then execute; each `out`
 * emission is a line. `main` is a run requirement. */
function runCommand(files: string[], args: string[], debug = false): number {
	for (const srcFile of files) {
		let bytes: Uint8Array;
		if (srcFile.endsWith('.wasm')) {
			bytes = readFileSync(resolve(srcFile));
		} else {
			const out = Program({ debug, sys: fileSys }).compileFile(
				resolve(srcFile),
				{ requireMain: true },
			);
			if (out.errors.length || !out.bytes) {
				for (const e of out.errors) console.error(formatError(e));
				return 1;
			}
			bytes = out.bytes;
		}
		try {
			const result = runWasm(bytes, undefined, {
				readFile: (path, bytes) => transferFile(path, bytes, true),
				writeFile: (path, bytes) => transferFile(path, bytes, false),
				random: buffer => randomFillSync(buffer).length,
				args,
				env: name => Object.hasOwn(process.env, name) ? process.env[name] : undefined,
				stdin: buffer => readSync(0, buffer, 0, buffer.length, null),
				stdout: buffer => writeSync(1, buffer),
				stderr: buffer => writeSync(2, buffer),
			});
			if (result.exitCode !== 0) return result.exitCode;
		} catch (e) {
			console.error(`${srcFile}: ${e instanceof Error ? e.message : e}`);
			return 1;
		}
	}
	return 0;
}

function trackArtifacts(files: string[], allowMissing = false) {
	const inputs = new Set(files.map(file => resolve(file)));
	const sys = sourceSystem(path => {
		const data = fileSys.readBytes(path);
		inputs.add(resolve(path));
		return data;
	});
	const owners = new Map<string, string>();
	const identities = new Map<string, string>();
	const spellings = new Map<string, string[]>();
	const pending = new Set<string>();
	let pendingEntry: string | undefined;
	function claim(entry: string, output: string, label?: string) {
		const destination = outputStat(output);
		protectInputs(inputs, output, destination, allowMissing, label);
		const owner = owners.get(output);
		if (owner !== undefined && owner !== entry)
			throw new Error(`${output} already claimed by ${owner}`);
		if (pendingEntry !== entry) {
			for (const path of pending) {
				const published = outputStat(path);
				if (published) identities.set(fileId(published), path);
			}
			pending.clear();
			pendingEntry = entry;
		}
		const identity = destination ? fileId(destination) : prospectiveId(missingTarget(output), spellings);
		const prior = identities.get(identity);
		if (prior !== undefined && prior !== output)
			throw new Error(`${output} for ${entry} aliases ${prior} already claimed by ${owners.get(prior)}`);
		owners.set(output, entry);
		identities.set(identity, output);
		pending.add(output);
	}
	return { claim, sys };
}

function* prepareEntries<T>(files: string[], compile: (file: string) => T) {
	const entries = files.map(file => {
		try {
			return { ok: true as const, result: compile(file) };
		} catch (error) {
			return { ok: false as const, error };
		}
	});
	for (const entry of entries) {
		if (!entry.ok) throw entry.error;
		yield entry.result;
	}
}

function outputStat(output: string) {
	return statSync(output, { bigint: true, throwIfNoEntry: false });
}

function missingTarget(path: string): string {
	const parent = dirname(path);
	if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
		const target = readlinkSync(path);
		return missingTarget(isAbsolute(target) ? target : parent + sep + target);
	}
	const directory = outputStat(parent) ? realpathSync.native(parent) : missingTarget(parent);
	return join(directory, basename(path));
}

function prospectiveId(target: string, spellings: Map<string, string[]>) {
	const directory = dirname(target);
	const folded = join(directory, basename(target).normalize().toUpperCase());
	const candidates = spellings.get(folded);
	if (!candidates) {
		spellings.set(folded, [target]);
		return target;
	}
	if (candidates.includes(target)) return target;
	const probe = mkdtempSync(join(directory, '.gbc-case-'));
	const sample = join(probe, basename(target));
	try {
		mkdirSync(sample);
		try {
			for (const prior of candidates)
				if (outputStat(join(probe, basename(prior)))) return prior;
			candidates.push(target);
			return target;
		} finally {
			rmdirSync(sample);
		}
	} finally {
		rmdirSync(probe);
	}
}

type Destination = ReturnType<typeof outputStat>;

function fileId(file: NonNullable<Destination>) {
	return `${file.dev}:${file.ino}`;
}

function protectInputs(inputs: Set<string>, output: string, destination: Destination, allowMissing: boolean, label = output) {
	if (!destination && !inputs.has(output)) return;
	for (const source of inputs)
		if (output === source || sameFile(source, destination, allowMissing))
			throw new Error(`${label} would overwrite source ${source}; choose a different --outdir`);
}

function sameFile(source: string, destination: Destination, allowMissing: boolean): boolean {
	if (!destination) return false;
	const input = allowMissing ? outputStat(source) : statSync(source, { bigint: true });
	return input?.dev === destination.dev && input.ino === destination.ino;
}

/** `gbc build entry.gb` — fuse the entry and its imports into one wasm.
 * With `main` the artifact is runnable; without, it exports the entry's
 * exported fns for host embedding (inits run in the start section). */
function buildCommand(
	files: string[], outdir: string | undefined, debug: boolean, target: NonNullable<CompileOptions['target']>,
): number {
	const { claim, sys } = trackArtifacts(files);
	const entries = prepareEntries(files, srcFile => {
		const resolved = resolve(srcFile);
		const { errors, bytes, ir, hasMain } = Program({ debug, sys }).compileFile(resolved, {
			requireMain: target !== 'wasm',
			target, nativeOS, nativeArch,
		});
		return { srcFile, resolved, out: { errors, bytes, ir, hasMain } };
	});
	for (const { srcFile, resolved, out } of entries) {
		if (out.errors.length || (target === 'wasm' ? !out.bytes : out.ir === undefined)) {
			for (const e of out.errors) console.error(formatError(e));
			return 1;
		}
		const dir = outdir ? resolve(outdir) : process.cwd();
		const native = target === 'llvm';
		const output = join(dir, basename(resolved, extname(resolved)) + (native ? '' : '.wasm'));
		try {
			if (out.ir !== undefined) {
				claim(resolved, output, native ? 'Native output' : 'LLVM Wasm output');
				(native ? buildNative : buildLlvmWasm)(out.ir, output);
			} else if (out.bytes) {
				mkdirSync(dir, { recursive: true });
				claim(resolved, output, 'Wasm output');
				writeFileSync(output, out.bytes);
			}
			process.stdout.write(`${output}${out.hasMain ? '' : ' (library exports, no main)'}\n`);
		} catch (error) {
			console.error(`${srcFile}: ${error instanceof Error ? error.message : error}`);
			return 1;
		}
	}
	return 0;
}

/** `gbc library entry.gb` — validate the closure, seal it into a `.gbm`
 * bundle (checked graphs + closure hashes) for dependency-free distribution. */
function libraryCommand(files: string[], outdir: string | undefined): number {
	const { claim, sys } = trackArtifacts(files);
	const entries = prepareEntries(files, srcFile => {
		const resolved = resolve(srcFile);
		return { srcFile, resolved, out: Program({ sys }).buildLibrary(resolved) };
	});
	for (const { srcFile, resolved, out } of entries) {
		if (out.errors.length || !out.bundle) {
			for (const e of out.errors) console.error(e.message);
			return 1;
		}
		const dir = outdir ? resolve(outdir) : process.cwd();
		const outFile = join(dir, `${basename(resolved, extname(resolved))}.gbm`);
		try {
			mkdirSync(dir, { recursive: true });
			claim(resolved, outFile, 'Library output');
			writeFileSync(outFile, out.bundle);
		} catch (error) {
			console.error(`${srcFile}: ${error instanceof Error ? error.message : error}`);
			return 1;
		}
		process.stdout.write(`${outFile}\n`);
	}
	return 0;
}

function compileEntry<T>(file: string, compile: (path: string) => T): T | Error {
	const path = resolve(file);
	try {
		return compile(path);
	} catch (error) {
		if (error instanceof InvalidUtf8Error) return error;
		if (error instanceof Error && 'code' in error && error.code === 'ENOENT' &&
			'syscall' in error && error.syscall === 'open' && 'path' in error && error.path === path)
			return new Error(`${path}: ENOENT`);
		throw error;
	}
}

function testCommand(files: string[], native: boolean): number {
	let failures = 0;
	for (const srcFile of files) {
		if (srcFile.endsWith('.gbm')) {
			console.error(
				`${srcFile}: a .gbm bundle carries no #test blocks — run \`gbc test\` on the source`,
			);
			return 1;
		}
		// Tests run as debug builds: error values carry full call chains.
		const out = compileEntry(srcFile, path => Program({ debug: true, sys: fileSys }).compileFile(
			path,
			{ testMode: true, nativeOS, nativeArch, target: native ? 'llvm' : 'wasm' },
		));
		if (out instanceof Error) {
			console.error(out.message);
			failures++;
			continue;
		}
		if (out.errors.length || (native ? out.ir === undefined : !out.bytes)) {
			for (const e of out.errors) console.error(formatError(e));
			failures++;
			continue;
		}
		try {
			const report = (chunk: string) => {
				failures++;
				process.stdout.write(`${srcFile}: ${chunk}\n`);
			};
			if (native && out.ir !== undefined) runNativeTests(out.ir, report);
			else if (out.bytes && !runWasm(out.bytes, report).completed)
				throw new Error('runtime.exit terminated tests prematurely');
		} catch (e) {
			failures++;
			console.error(`${srcFile}: ${e instanceof Error ? e.message : e}`);
		}
	}
	if (failures) {
		process.stdout.write(`${failures} failed\n`);
		return 1;
	}
	process.stdout.write('ok\n');
	return 0;
}

function replaceSource(path: string, source: string) {
	const target = realpathSync.native(path);
	const original = statSync(target);
	if (!original.isFile()) throw new Error('expected a regular file');
	if (original.nlink > 1) throw new Error('cannot atomically replace a file with hard links');
	if (original.mode & 0o6000) throw new Error('cannot replace setuid or setgid files');
	accessSync(target, constants.W_OK);

	const directory = mkdtempSync(join(dirname(target), '.gbc-fmt-'));
	let cleaned = true;
	try {
		const staged = join(directory, 'source');
		writeFileSync(staged, source, { mode: 0o600 });
		const { uid, gid } = statSync(staged);
		if (uid !== original.uid || gid !== original.gid)
			chownSync(staged, original.uid, original.gid);
		chmodSync(staged, original.mode & 0o1777);
		const verified = statSync(staged);
		if (verified.uid !== original.uid || verified.gid !== original.gid || verified.mode !== original.mode)
			throw new Error('cannot preserve source metadata');
		renameSync(staged, target);
	} finally {
		try {
			rmSync(directory, { recursive: true, force: true });
		} catch (error) {
			cleaned = false;
			console.error(`${path}: cleanup failed: ${error}`);
		}
	}
	return cleaned;
}

function formatCommand(files: string[], check: boolean): number {
	const program = Program({ sys: fileSys });
	let failed = false;
	for (const srcFile of files) {
		const resolved = resolve(srcFile);
		let formatted;
		try {
			formatted = program.formatFile(resolved);
		} catch (error) {
			if (!(error instanceof InvalidUtf8Error)) throw error;
			console.error(error.message);
			failed = true;
			continue;
		}
		if (formatted.errors.length) {
			for (const error of formatted.errors) console.error(formatError(error));
			failed = true;
			continue;
		}
		if (!formatted.changed) continue;
		if (check) {
			console.error(`${srcFile}: formatting differs`);
			failed = true;
			continue;
		}
		try {
			if (!replaceSource(resolved, formatted.source)) failed = true;
		} catch (error) {
			console.error(`${srcFile}: ${error}`);
			failed = true;
		}
	}
	return failed ? 1 : 0;
}

function buildTarget(
	command: string | undefined, files: string[],
	{ native, wasm, _llvm_wasm: llvmWasm }: { native?: boolean; wasm?: boolean; _llvm_wasm?: boolean },
): CompileOptions['target'] {
	if (llvmWasm) {
		if (command === 'build' && files.length && !native && !wasm) return 'llvm-wasm';
		console.error('gbc: --llvm-wasm requires build with source files and cannot be combined with --native or --wasm');
	} else if (native) {
		if ((command === 'build' || command === 'test') && files.length && !wasm) return 'llvm';
		console.error('gbc: --native requires build or test with source files and cannot be combined with --wasm');
	} else return 'wasm';
}

function checkCommand(files: string[], dir: string | undefined, emitTypes: boolean, debug: boolean): number {
	// Bare `gbc x.gb` — module-aware check: a main-less file validates as
	// a library module; with `main` it compiles as a program. Artifacts
	// only with --outdir.
	const { claim, sys } = trackArtifacts(files, true);
	const program = Program({ sys, debug });
	let hasErrors = false;

	const outdir = dir && resolve(dir);
	const compile = (file: string) => compileEntry(file, resolvedFile => {
		const { errors, bytes, ast } = program.compileFile(resolvedFile, { requireMain: false });
		return { resolvedFile, errors: errors.slice(), bytes, root: emitTypes ? ast : undefined };
	});
	const entries = outdir ? prepareEntries(files, compile) : files.values().map(compile);
	for (const entry of entries) {
		if (entry instanceof Error) {
			console.error(entry.message);
			hasErrors = true;
			continue;
		}
		const { resolvedFile, errors, bytes, root } = entry;
		if (errors.length) {
			hasErrors = true;
			for (const e of errors) console.error(formatError(e));
		} else if (outdir) {
			const stem = basename(resolvedFile, extname(resolvedFile));
			const js = bytes && join(outdir, `${stem}.js`);
			const types = emitTypes && join(outdir, `${stem}.d.ts`);
			try {
				if (js) claim(resolvedFile, js);
				if (types) claim(resolvedFile, types);
			} catch (error) {
				console.error(`${resolvedFile}: ${error instanceof Error ? error.message : error}`);
				return 1;
			}
			mkdirSync(outdir, { recursive: true });
			if (js) writeFileSync(js, bytes);
			if (types && root) {
				const dts = program.compileTypes(root);
				console.log(ast(root));
				console.log(dts);
				writeFileSync(types, dts);
			}
		}
	}
	return hasErrors ? 1 : 0;
}

function parseArguments(args: string[]) {
	const values: string[] = [];
	const store = (value: string) => String(values.push(value) - 1);
	const tokens = args.map(arg => {
		if (!arg.startsWith('-') || arg === '-' || arg === '--') return store(arg);
		const equals = arg.indexOf('=');
		const name = equals < 0 ? arg : arg.slice(0, equals);
		const flag = name === '--llvm-wasm' ? '--_llvm_wasm' : name;
		if (!/^--?\w+$/.test(flag)) throw new Error(`Invalid flag: ${arg}`);
		return equals < 0 ? flag : `${flag}=${store(arg.slice(equals + 1))}`;
	});
	const options = parseParameters(
		{
			outdir: {
				help: 'Output directory',
				type: 'string',
			},
			types: {
				help: 'Output Typescript declaration file',
				type: 'boolean',
			},
			wasm: {
				help: 'Target WebAssembly',
				type: 'boolean',
			},
			native: {
				help: 'Build a native Linux or macOS executable using LLVM (ARM64/x86-64)',
				type: 'boolean',
			},
			_llvm_wasm: {
				help: 'Build a runnable WebAssembly program using LLVM and wasm-ld',
				type: 'boolean',
			},
			debug: {
				help: 'Debug build: errors capture full call chains',
				type: 'boolean',
			},
			check: {
				help: 'Check formatting without changing files',
				type: 'boolean',
			},
		},
		tokens.join(' '),
	);
	function restore(index: string) {
		const value = values[Number(index)];
		if (value === undefined) throw new Error('Invalid argument index');
		return value;
	}
	options.$ = options.$.map(restore);
	if (options.outdir) options.outdir = restore(options.outdir);
	return options;
}

const start = program('gbc', () => {
	const argv = process.argv.slice(2);
	const separator = argv.indexOf('--');
	const prefix = separator < 0 ? undefined : parseArguments(argv.slice(0, separator));
	const options = prefix?.$[0] === 'run' ? prefix : parseArguments(argv);
	const [cmd, ...rest] = options.$;
	const target = buildTarget(cmd, rest, options);
	if (!target) {
		process.exitCode = 1;
		return;
	}
	if (cmd === 'run' && rest.length) {
		process.exitCode = runCommand(rest, separator < 0 ? [] : argv.slice(separator + 1), !!options.debug);
		return;
	}
	if (cmd === 'build' && rest.length) {
		process.exitCode = buildCommand(rest, options.outdir, !!options.debug, target);
		return;
	}
	if (cmd === 'library' && rest.length) {
		process.exitCode = libraryCommand(rest, options.outdir);
		return;
	}
	if (cmd === 'test' && rest.length) {
		process.exitCode = testCommand(rest, !!options.native);
		return;
	}
	if (cmd === 'fmt') {
		if (!rest.length) {
			console.error('gbc fmt: expected at least one file');
			process.exitCode = 1;
			return;
		}
		process.exitCode = formatCommand(rest, !!options.check);
		return;
	}

	if (options.$.length)
		process.exitCode = checkCommand(options.$, options.outdir, !!options.types, !!options.debug);
});

export default start;

if (import.meta.main) await start();
