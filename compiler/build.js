import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { buildLibrary, file, rx, tsconfig } from '@cxl/build';

const { importmap } = JSON.parse(
	readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
);
registerHooks({
	resolve(specifier, context, nextResolve) {
		const target = importmap[specifier];
		return nextResolve(
			target ? new URL(`..${target}`, import.meta.url).href : specifier,
			context,
		);
	},
});

let stdlibPromise;
function buildStdlib() {
	return (stdlibPromise ??= (async () => {
		const { buildStdlibBundle } = await import('../dist/compiler/program.js');
		const root = new URL('./stdlib/', import.meta.url);
		const tcp = new URL('tcp.gb', root).pathname;
		const socket = new URL('socket.gb', root).pathname;
		const stream = readFileSync(new URL('stream.gb', root), 'utf8');
		return Buffer.from(
			buildStdlibBundle(
				new URL('index.gb', root).pathname,
				new URL('test.gb', root).pathname,
				{
					readFile: path => {
						const source = readFileSync(path, 'utf8');
						return path === tcp || path === socket ? stream + source : source;
					},
					readBytes: path => new Uint8Array(readFileSync(path)),
				},
				[
					new URL('binary.gb', root).pathname,
					new URL('math.gb', root).pathname,
					new URL('matrix.gb', root).pathname,
					new URL('time.gb', root).pathname,
					new URL('fs.gb', root).pathname,
					tcp,
					socket,
					new URL('unix.gb', root).pathname,
					new URL('event.gb', root).pathname,
					new URL('process.gb', root).pathname,
					new URL('http.gb', root).pathname,
					new URL('websocket.gb', root).pathname,
				],
			),
		);
	})());
}

const generateStdlib = file(buildStdlib, 'stdlib.gbm');

await buildLibrary(
	{
		outputDir: '../dist/compiler',
		tasks: [rx.concat(tsconfig(), generateStdlib)],
	},
	{
		target: 'package',
		outputDir: '../dist/compiler/package',
		tasks: [file('../dist/compiler/stdlib.gbm', 'stdlib.gbm')],
	},
);
