import { deepEqual, equal, ok } from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync } from 'node:fs';
import { connect } from 'node:net';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const forced = process.argv[2] === 'forced';
const server = spawn(forced ? './forced' : './http', [], { timeout: 15000, stdio: ['ignore', 'pipe', 'inherit'] });
const exited = once(server, 'exit');
const lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
const line = async () => (await lines.next()).value;
const descriptors = () => readdirSync(`/proc/${server.pid}/fd`).length;
const request = (path = '/', fields = '') => `GET ${path} HTTP/1.1\r\nHost: test\r\n${fields}\r\n`;
const response = 'HTTP/1.1 200 \r\nContent-Type: text/plain\r\nContent-Length: 2\r\nConnection: close\r\n\r\nAZ';
const read = async peer => {
	const chunks = [];
	for await (const chunk of peer) chunks.push(chunk);
	return Buffer.concat(chunks);
};

try {
	const [address, idle] = (await line()).split(':');
	equal(idle, '10');
	const baseline = descriptors();
	const state = n => String(n + 1) + String(n * 4194560);
	const expect = async (label, n = 0) => equal(await line(), label + state(n));
	const open = async (n = 1) => {
		const peer = connect(Number(address), '127.0.0.1');
		await once(peer, 'connect');
		await expect('admit:', n);
		return peer;
	};
	const finish = async (peer, label = '/test', n = 1) => {
		await expect(label + 'reply:', n);
		if (forced) {
			await expect('wait:', n);
			await expect('wait:', n);
		}
		equal(String(await read(peer)), response);
		await expect('done:', n - 1);
	};
	const good = async (n = 1) => {
		const peer = await open(n);
		peer.write(request());
		await finish(peer, '/test', n);
	};
	const reject = async input => {
		const peer = await open();
		peer.end(input);
		try {
			for await (const chunk of peer) equal(chunk.length, 0);
		} catch (error) {
			equal(input.length > 256 && error.code, 'ECONNRESET');
		}
		await expect('end:');
	};
	if (!forced) {
		const dropped = await open();
		dropped.write(request('/drop'));
		await expect('/droptest');
		equal((await read(dropped)).length, 0);
		const fresh = await open();
		fresh.write(request('/fresh'));
		await finish(fresh, '/freshtest');
	}
	await good();
	if (!forced) {
		const peer = await open();
		for (const fragment of ['G', 'ET /a?b=%20 HTTP/1.1\r', '\nhOsT: test\r\nX-TeSt:  abc \t\r\ncONTENT-tYPE: Text/Plain\r\nContent-Length: 0\r\n\r']) {
			peer.write(fragment);
			await expect('wait:', 1);
		}
		peer.write('\n' + request('/second'));
		await finish(peer, '/a?b=%20testabcText/Plain');

		for (const [target, host] of [
			['/', '[::1]:8080'], ['/index', '[2001:db8:0:0:0:0:2:1]'], ['/', '[::ffff:127.0.0.1]'],
			['http://test/a?query=1', 'test'], ['https://[::1]:8080', '[::1]:8080'],
			['HTTP://ex%61mple.org?x', 'ex%61mple.org'], ['/', '[v1.a:b]'],
		]) {
			const absolute = await open();
			absolute.write(request(target).replace('Host: test', 'Host: ' + host));
			await finish(absolute, target + host);
		}

		for (const bad of [
			...['[:::1]', '[1:2:3]', '[::1', '[1::2::3]', '[::1]x', '[::1]:abc', '[::ffff:256.0.0.1]', 'bad%xx']
				.map(host => request().replace('Host: test', 'Host: ' + host)),
			request('http:///x'), request('https://bad:port/'), request('http://[:::]/'), request('http://a/#frag'),
			'\r\n\r\n', 'GET / HTTP/1.1\r\n\r\n', 'GET / HTTP/1.1\r\nHost: \t\r\n\r\n',
			'GET / HTTP/1.1\nHost: test\r\n\r\n', request().replace('GET', 'POST'),
			request().replace('1.1', '1.0'), request().replace('test', 'a b'), request('/bad%xx'),
			request('/a b'), request('/#bad'), request('relative'), request('//a\x00'),
			...['host: test', 'Bad : x', ' folded', 'k:\x7f', 'missing', 'a:b\nx:y', 'k:\0',
				'tRaNsFeR-EnCoDiNg: chunked', 'Transfer-Encoding: identity\r\nContent-Length: 0',
				'Content-Length: 1', 'Content-Length: 0, 0', 'Content-Length: +0',
				'Content-Length: 0\r\ncontent-length: 0', 'Content-Length:'].map(field => request('/', field + '\r\n')),
		]) await reject(bad);

		const exact = request('/', 'X: ' + 'x'.repeat(256 - request('/', 'X: \r\n').length) + '\r\n');
		const atLimit = await open();
		atLimit.write(exact);
		await finish(atLimit);
		await reject(exact.replace('X:', 'XX:'));
		await reject('X'.repeat(256));

		const upgrade = await open();
		const tail = Buffer.from([0, 255, 10, 1, 2]);
		upgrade.write(Buffer.concat([Buffer.from(request('/upgrade', 'Upgrade: websocket\r\nConnection: Upgrade\r\n')), tail]));
		deepEqual(await read(upgrade), tail);
		await expect('/upgradetest5:');

		const raw = await open();
		raw.write(request('/raw', 'X-Foo:  xyz \t\r\n'));
		equal(await line(), '/rawtestHost: test');
		equal(await line(), 'X-Foo:  xyz \t');
		equal(await line(), '');
		await finish(raw, '');

		for (let i = 0; i < 10; i++) {
			await good();
			await reject('bad\r\n\r\n');
			await reject('');
			const cancel = await open();
			cancel.write(request('/cancel'));
			await expect('/canceltestreply:', 1);
			await expect('cancel:end:');
			equal((await read(cancel)).length, 0);
			equal(descriptors(), baseline);
		}

		const slow = await open();
		const start = performance.now();
		slow.write('G');
		await expect('wait:', 1);
		const second = await open(2);
		const excess = connect(Number(address), '127.0.0.1');
		await expect('full:', 2);
		equal((await read(excess)).length, 0);
		second.write(request());
		await finish(second, '/test', 2);
		await delay(600);
		slow.write('E');
		await expect('wait:', 1);
		await expect('timeout:end:');
		ok(performance.now() - start < 1500);
		equal((await read(slow)).length, 0);

		const writer = await open();
		writer.write(request('/big'));
		await expect('/bigtestreply:', 1);
		await expect('wait:', 1);
		await good(2);
		await expect('timeout:end:');
		writer.destroy();
		await good();
	}
	equal(descriptors(), baseline);
} finally {
	server.kill();
	await exited;
}
