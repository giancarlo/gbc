import { deepEqual, equal, ok } from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const seed = Buffer.from('unchanged');
writeFileSync('data', seed);
const server = spawn('./service', [], { timeout: 15000, stdio: ['ignore', 'pipe', 'inherit'] });
const exited = once(server, 'exit');
const lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
const state = async expected => equal((await lines.next()).value, expected);
const descriptors = () => readdirSync(`/proc/${server.pid}/fd`).length;
const file = byte => deepEqual(readFileSync('data'), Buffer.from([byte]));

try {
	const [address, idle] = (await lines.next()).value.split(':');
	const port = Number(address);
	ok(port > 0 && port <= 65535);
	equal(idle, '10');
	const baseline = descriptors();
	const open = async expected => {
		const peer = connect(port, '127.0.0.1');
		await once(peer, 'connect');
		await state(expected);
		return peer;
	};
	const finish = async (peer, byte, response, settled) => {
		peer.end(byte === undefined ? undefined : Buffer.from([byte]));
		let result = '';
		for await (const chunk of peer) result += chunk;
		equal(result, response);
		await state(settled);
	};

	const holder = spawn('flock', ['data.lock', 'sh', '-c', 'echo ready; read release']);
	const released = once(holder, 'exit');
	try {
		equal(String((await once(holder.stdout, 'data'))[0]), 'ready\n');
		const stalled = await open('21');
		const start = performance.now();
		await finish(await open('32'), 42, 'B', '21');
		ok(performance.now() - start <= 2000);
		deepEqual(readFileSync('data'), seed);
		holder.stdin.end('release\n');
		deepEqual(await released, [0, null]);
		await finish(await open('32'), 255, 'K', '21');
		file(255);
		ok(performance.now() - start < 5000);
		await delay(Math.ceil(5000 - (performance.now() - start)));
		ok(performance.now() - start >= 5000);
		await finish(stalled, 0, 'K', idle);
		file(0);
	} finally {
		holder.stdin.end();
		await released;
	}

	unlinkSync('data');
	mkdirSync('data');
	await finish(await open('21'), 1, 'E', idle);
	rmdirSync('data');
	await finish(await open('21'), 2, 'K', idle);
	file(2);

	for (let i = 0; i < 100; i++) {
		const first = await open('21');
		const second = await open('32');
		const excess = connect(port, '127.0.0.1');
		excess.end(Buffer.from([99]));
		try {
			for await (const chunk of excess) equal(chunk.length, 0);
		} catch (error) {
			equal(error.code, 'ECONNRESET');
		}
		await state('43');
		await state('cancel:32');
		await finish(first, undefined, '', '21');
		await finish(second, undefined, '', idle);
		equal(descriptors(), baseline);
	}
	file(2);
	await finish(await open('21'), 3, 'K', idle);
	file(3);
	equal(descriptors(), baseline);
} finally {
	server.kill();
	await exited;
}
