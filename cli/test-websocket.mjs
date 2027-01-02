import { deepEqual, equal, ok } from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const forced = process.argv[2] === 'forced';
const server = spawn(forced ? './forced' : './websocket', [], { timeout: 20000, stdio: ['ignore', 'pipe', 'inherit'] });
const exited = once(server, 'exit');
const lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
const line = async () => (await lines.next()).value;
const descriptors = () => readdirSync(`/proc/${server.pid}/fd`).length;
const cpu = () => readFileSync(`/proc/${server.pid}/stat`, 'utf8').split(' ').slice(13, 15).reduce((a,b) => a + Number(b), 0);
const sample = 'dGhlIHNhbXBsZSBub25jZQ==';
const request = (key = sample) => `GET / HTTP/1.1\r\nHost: test\r\nConnection: keep-alive\r\nConnection: foo, UpGrAdE\r\nUpgrade: WebSocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${key}\r\n\r\n`;
const frame = (op, bytes = [], masked = true, fin = true) => {
	const data = Buffer.from(bytes);
	const n = data.length;
	const head = Buffer.alloc(n < 126 ? 2 : n < 65536 ? 4 : 10);
	head[0] = op | (fin ? 128 : 0);
	head[1] = (masked ? 128 : 0) | (n < 126 ? n : n < 65536 ? 126 : 127);
	if (n >= 65536) head.writeBigUInt64BE(BigInt(n), 2);
	else if (n >= 126) head.writeUInt16BE(n, 2);
	if (!masked) return Buffer.concat([head, data]);
	const mask = randomBytes(4);
	for (let i = 0; i < n; i++) data[i] ^= mask[i % 4];
	return Buffer.concat([head, mask, data]);
};
const join = (...args) => Buffer.concat(args.map(b => Buffer.from(b)));
const limit = 4194304;

try {
	const [port, idle] = (await line()).split(':');
	equal(idle, '10');
	const baseline = descriptors();
	const terminal = async (tag, remaining = 0) => {
		let value;
		do {
			value = await line();
			ok(value);
		} while (!/done:|end:|bad:/.test(value));
		equal(value, tag + ':' + (remaining + 1) + String(remaining * 1024));
		equal(descriptors(), baseline + remaining);
	};
	const connectPeer = async () => {
		const peer = connect(Number(port), '127.0.0.1');
		await once(peer, 'connect');
		const chunks = peer[Symbol.asyncIterator]();
		let pending = Buffer.alloc(0);
		peer.expect = async expected => {
			const parts = [pending];
			let n = pending.length;
			while (n < expected.length) {
				const { value } = await chunks.next();
				ok(value, `EOF after ${n}/${expected.length}`);
				parts.push(value);
				n += value.length;
			}
			const data = Buffer.concat(parts);
			deepEqual(data.subarray(0, expected.length), expected);
			pending = data.subarray(expected.length);
		};
		peer.eof = async () => {
			equal(pending.length, 0);
			equal((await chunks.next()).done, true);
		};
		return peer;
	};
	const open = async (tail = [], key = sample, path = '/') => {
		const peer = await connectPeer();
		peer.write(join(request(key).replace('GET /', 'GET ' + path), tail));
		const accept = key === sample ? 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=' :
			createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
		await peer.expect(join(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`, path === '/drop' ? [] : frame(1, 'A', false)));
		return peer;
	};
	const close = async (peer, remaining = 0, tag = '1000done') => {
		const reason = [3, 232, 65];
		peer.write(frame(8, reason));
		await peer.expect(frame(8, reason, false));
		await peer.eof();
		await terminal(tag, remaining);
	};
	for (const path of ['', '/abandon', '/reply', '/queued']) {
		const peer = await connectPeer();
		peer.write(path ? request().replace('GET /', 'GET ' + path) : 'G');
		if (path === '/reply')
			await peer.expect(join('HTTP/1.1 200 \r\nContent-Type: A\r\nContent-Length: 1\r\nConnection: close\r\n\r\nA'));
		await peer.eof();
		equal(await line(), '10');
	}
	const abandoned = await open([], sample, '/drop');
	await abandoned.eof();
	await terminal('opening:drop:done');
	const replacement = await open();
	replacement.write(frame(1, 'fresh'));
	await replacement.expect(frame(1, 'fresh', false));
	await close(replacement, 0, 'opening:1000done');

	const dropped = await open([], sample, '/drop');
	await dropped.eof();
	await terminal('drop:done');
	const first = await open(join(frame(1, 'hello'), frame(2)));
	await first.expect(join(frame(1, 'hello', false), frame(2, [], false)));
	first.write(join(frame(1, [226], true, false), frame(9, 'ping'), frame(10), frame(0, [130,172])));
	await first.expect(join(frame(10, 'ping', false), frame(1, '€', false)));
	for (const n of [125,126,65535,65536]) {
		const payload = randomBytes(n);
		const input = frame(2, payload);
		first.write(input.subarray(0, 1));
		first.write(input.subarray(1));
		await first.expect(frame(2, payload, false));
	}
	await close(first);
	const tiny = await open([], sample, '/tiny');
	tiny.write(frame(1, '!'));
	await tiny.expect(frame(8, [], false));
	tiny.write(frame(8));
	await tiny.eof();
	await terminal('0done');
	if (!forced) {
		for (const bad of [
			request().replace('UpGrAdE','UpGrAdE, bad token'), request().replace('keep-alive','bad/token'),
			request().replace('WebSocket','WebSocket, other/'), request().replace('WebSocket','bad token, WebSocket'),
			request('YQ=='), request('!'+sample.slice(1)), request().replace('13','12'),
			request().replace('WebSocket','notwebsocket'), request().replace('UpGrAdE','upgrades'),
			...['Sec-WebSocket-Key: ' + sample, 'Sec-WebSocket-Version: 13'].flatMap(field =>
				[request().replace(field + '\r\n',''), request().replace(field,field+'\r\n'+field)]),
		]) {
			const peer = await connectPeer();
			peer.write(bad);
			await peer.eof();
			await terminal('bad');
		}
		for (const bad of [
			frame(1, 'plain', false), frame(65), frame(3), frame(11), frame(0), frame(9, [], true, false),
			frame(10, Buffer.alloc(126)), frame(8,[1]), frame(8,[3,237]), frame(8,[3,232,255]),
			join(frame(1,[255],true,false),frame(8)), join(frame(1,[240,128],true,false),frame(8)),
			join(frame(1,[240],true,false),frame(0,[144,0],true,false),frame(8)),
			frame(1,[192,128]), frame(1,[237,160,128]), frame(1,[244,144,128,128]),
			join(frame(1,[],true,false),frame(2)), join(frame(1,[226],true,false),frame(0,[130])),
			[130,254,0,125], [130,255,0,0,0,0,0,0,255,255], [130,255,128,0,0,0,0,0,0,0],
			[130,255,0,0,0,0,0,64,0,1], join(frame(2,[1],true,false),[128,255,0,0,0,0,0,64,0,0])
		]) {
			const peer = await open();
			peer.write(Buffer.from(bad));
			await peer.eof().catch(e => equal(e.code, 'ECONNRESET'));
			await terminal('end');
		}
		const exact = await open();
		const data = randomBytes(limit);
		exact.write(frame(2,data));
		await exact.expect(frame(2,data,false));
		exact.write(join(frame(2, data.subarray(0, limit / 2), true, false), frame(0, data.subarray(limit / 2))));
		await exact.expect(frame(2,data,false));
		await close(exact);
		for (let i = 0; i < 2; i++) {
			const peer = await open([],randomBytes(16).toString('base64'));
			peer.write(frame(1,'!'));
			await peer.expect(frame(8,[3,232],false));
			peer.write(join(frame(1,[226],true,false),frame(0,[130,172]),frame(8,[3,232])));
			await peer.eof();
			await terminal('1000done');
			const cancel = await connectPeer();
			cancel.write(request().replace('GET /','GET /cancel'));
			await cancel.eof();
			await terminal('cancel:end');
			(await open()).destroy();
			await terminal('end');
			const slow = await open();
			const start = performance.now();
			slow.write(i ? frame(2,data) : Buffer.from([129]));
			if (i) await slow.expect(frame(2,data,false).subarray(0, 32));
			await delay(350);
			const before = cpu();
			await close(await open(),1);
			ok(performance.now() - start < 1400);
			await terminal('timeout:end');
			ok(cpu() - before < 40);
			ok(performance.now() - start < 2300);
			slow.destroy();
		}
		await close(await open());
	}
} finally {
	server.kill();
	await exited;
}
