import { deepEqual, equal } from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { connect, createServer } from 'node:net';
import { promisify } from 'node:util';

async function exchange(socket) {
	socket.end(Buffer.from([42, 0, 255]));
	const chunks = [];
	for await (const chunk of socket) chunks.push(chunk);
	deepEqual([...Buffer.concat(chunks)], [255, 0, 42]);
}

const server = createServer();
server.listen('server');
await once(server, 'listening');
try {
	const [result] = await Promise.all([
		promisify(execFile)('./unix', [], { timeout: 12000 }),
		once(server, 'connection').then(async ([socket]) => {
			await exchange(socket);
			for (let i = 0; i < 2; i++) await exchange(connect('λ'));
		}),
	]);
	equal(result.stdout, 'ok');
} finally {
	server.close();
}
