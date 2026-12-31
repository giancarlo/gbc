import { buildLibrary, buildOutputOptions, file } from '@cxl/build';
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';

const test = process.argv.includes('test');
if (test)
	execFileSync(process.execPath, ['build.js', 'package'], { stdio: 'inherit' });

async function runSerial() {
	const child = fork(new URL('./run-tests.mjs', import.meta.url), {
		cwd: '../dist/cli',
	});
	let progress = { name: 'suite discovery', executed: 0, total: 0 };
	const watchdog = setTimeout(() => {
		console.error(`Timed out after 60s: ${progress.name}`);
		child.kill('SIGKILL');
	}, 60_000);
	child.on('message', update => {
		progress = update;
		watchdog.refresh();
	});
	try {
		const [code, signal] = await once(child, 'exit');
		if (progress.name) {
			console.error(`Executed ${progress.executed}/${progress.total} CLI tests`);
			throw new Error(`CLI tests stopped at ${progress.name} (${signal ?? code})`);
		}
		if (code !== 0) throw new Error('CLI tests failed');
	} finally {
		clearTimeout(watchdog);
	}
}

const serial = test && buildOutputOptions().grep === undefined;
if (serial) process.argv = process.argv.filter(arg => arg !== 'test');

const stdlibFile = () => file('../dist/compiler/stdlib.gbm', 'stdlib.gbm');

await buildLibrary(
	{
		outputDir: '../dist/cli',
		tasks: [stdlibFile()],
	},
	{
		target: 'package',
		outputDir: '../dist/cli/package',
		tasks: [stdlibFile()],
	},
);

if (serial) await runSerial();
