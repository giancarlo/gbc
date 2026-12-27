/// <reference types="node" />
import type { TestApi } from '@cxl/spec';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileLlvm, Flags, type CheckedAstType, type CheckedCall } from './index.js';

type Root = Parameters<typeof compileLlvm>[0];
type Node = Root['children'][number];
type Program = NonNullable<Root['checked']>;

function fixture(library: boolean): Root {
	const position = { source: 'pipe', start: 0, end: 4, line: 0 };
	const data = (name: string, members: CheckedAstType['members'] = {}): CheckedAstType =>
		({ kind: 'type', family: 'data', name, members });
	const int = { kind: 'type', family: 'int', size: 4 };
	const handle = data('NativeHandle', { __handle: {} });
	const pair = data('Pair', { reader: { type: handle }, writer: { type: handle } });
	const errorType = (name: string) => data(name, { __trace: {} });
	const io = errorType('IoError');
	const errors = [errorType('Unsupported'), io, errorType('OutOfMemory')];
	const result = { kind: 'type', family: 'union', members: [pair, ...errors] };
	const calls = new Map<object, CheckedCall<Node>>();
	const types = new Map<object, CheckedAstType>();
	const body = { calls, types, stages: new Map(), threads: new Map(), numeric: new Map(), comparisons: new Map(), conversions: new Map() };
	const instances: Program['instances'][number][] = [];
	const exports: NonNullable<NonNullable<Program['entry']>['exports']>[number][] = [];
	const symbol = (name: string, type?: CheckedAstType) => ({ name, type, flags: Flags.None, kind: 'variable' });
	const number = (value: number): Node => ({ ...position, kind: 'number', value });
	const ident = (variable: Extract<Node, { kind: 'ident' }>['symbol']): Node => ({ ...position, kind: 'ident', symbol: variable });
	const parameter = (variable: Extract<Node, { kind: 'ident' }>['symbol']): Extract<Node, { kind: 'parameter' }> =>
		({ ...position, kind: 'parameter', symbol: variable, children: [undefined, undefined, undefined] });
	const fn = (statements: Node[], input?: ReturnType<typeof symbol>): Extract<Node, { kind: 'fn' }> =>
		({ ...position, kind: 'fn', children: [], statements, symbol: { kind: 'function', flags: Flags.None },
			parameters: input ? [parameter(input)] : [] });
	function bind(value: Node, type: CheckedAstType): Extract<Node, { kind: 'def' }> {
		const label = { ...position, kind: 'label' } as const;
		return { ...position, kind: 'def', symbol: symbol('local', type), value, label, children: [label, undefined, value] };
	}
	function call(op: number | NonNullable<CheckedCall<Node>['resource']>, arg?: Node): Node {
		const node: Node = { ...position, kind: 'call', children: [ident(symbol(String(op))), arg] };
		calls.set(node, { arguments: arg ? [arg] : [], evaluationOrder: arg ? [0] : [], defaulted: [],
			...typeof op === 'number' ? { target: op } : { resource: op } });
		if (op === 'pipeHost') types.set(node, result);
		return node;
	}
	function expose(name: string, statements: Node[]) {
		const node = fn(statements);
		exports.push({ name, target: instances.length, node: bind(node, int) });
		instances.push({ body, signature: { name, node, parameters: [], result: int, cardinality: 'one', mayEmitVoid: false } });
	}
	const owner = symbol('owner', result);
	instances.push({ body, signature: { node: fn([ident(owner)], owner), parameters: [result], ownedParameters: [true],
		result, cardinality: 'one', mayEmitVoid: false } });
	const input = symbol('pair', pair);
	const field = (name: string): Node => ({ ...position, kind: '.', children: [ident(input), ident(symbol(name))] });
	const check = (name: string) => call('checkHost', field(name));
	const close = () => call('closeHost', field('reader'));
	function dispatch(name: string, success: Node) {
		const transferred = bind(call(0, call('pipeHost')), result);
		const node: Node = { ...position, kind: '>>', children: [
			ident(transferred.symbol), fn([success], input),
			...errors.map((type, index) => fn([number(index + 1)], symbol('error', type))),
		] };
		types.set(node, int);
		expose(name, [transferred, node]);
	}
	function statuses(...values: Node[]) {
		return values.reduce((left, right) => ({
			...position, kind: '+', children: [{ ...position, kind: '*', children: [left, number(10)] }, right],
		}));
	}
	dispatch('cycle', statuses(check('reader'), check('writer')));
	dispatch('manual', statuses(close(), check('reader'), close(), check('writer')));
	const cancel: Node = { ...position, kind: '>>', children: [{ ...position, kind: 'loop' },
		fn([bind(call('pipeHost'), result), { ...position, kind: 'break' }])] };
	expose('cancel', [cancel, number(0)]);
	const error: Node = { ...position, kind: 'call', children: [{ ...position, kind: 'typeident', symbol: io }, undefined] };
	types.set(error, io);
	const fail = instances.length;
	instances.push({ body, signature: { node: fn([bind(call('pipeHost'), result), error]), parameters: [],
		result: io, cardinality: 'one', mayEmitVoid: false } });
	expose('failure', [bind(call(fail), io), number(0)]);
	return { ...position, kind: 'root', children: [], checked: { main: body, instances, entry: {
		globals: [], statements: [], debug: true, testMode: false, traceType: data('Trace'), exports: library ? exports : undefined,
	} } };
}

export function testPipe(a: TestApi) {
	const root = fixture(true);
	const disabled = compileLlvm(root, undefined, 'native', 'linux');
	const wasm = compileLlvm(fixture(false), undefined, 'wasm32', 'linux', true);
	for (const ir of [disabled, wasm, compileLlvm(root, undefined, 'native', 'darwin', true)]) {
		a.ok(!/@(pipe2|close|gb\.close)\(/.test(ir));
	}
	const native = compileLlvm(root, undefined, 'native', 'linux', true);
	if (process.platform !== 'linux') return;
	const dir = mkdtempSync(join(process.cwd(), '.pipe-'));
	try {
		const executable = join(dir, 'test');
		const harness = fileURLToPath(new URL('../../sdk/test-pipe.c', import.meta.url));
		for (const [target, input] of [['x86_64-linux-gnu', native], ['wasm32', wasm]] as const)
			execFileSync('clang', ['--target=' + target, '-Wno-override-module', '-x', 'ir', '-', '-c', '-o', join(dir, 'pipe.o')], { input });
		for (const input of [disabled, native]) {
			const wrap = ['calloc', 'free', 'pipe2', 'close'].map(name => '-Wl,--wrap=' + name);
			execFileSync('clang', ['-O2', '-Wno-override-module', harness, ...wrap, '-x', 'ir', '-', '-o', executable], { input });
			execFileSync(executable, input === disabled ? ['disabled'] : [], { timeout: 10000 });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
