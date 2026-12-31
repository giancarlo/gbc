import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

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

const { default: suite } = await import(pathToFileURL(resolve('test.js')));
await suite.run(/(?!)/);
if (suite.only.length || suite.results.length || !suite.tests.length)
	throw new Error(`Expected a nonempty, unfocused suite: ${suite.name}`);

const cases = [...suite.tests];
console.time('CLI tests');
let executed = 0;
let timedOut = false;
for (const test of cases) {
	const name = test.path();
	process.send?.({ name, executed, total: cases.length });
	console.log(`[${executed + 1}/${cases.length}] ${name}`);
	const results = await test.run();
	executed++;
	for (const result of results) {
		if (result.success) continue;
		console.error(name, result.failureMessage, result.stack ?? '');
		process.exitCode = 1;
		if (result.failureMessage.startsWith(`Async test "${test.name}" timed out after `))
			timedOut = true;
	}
	if (timedOut) break;
	if (test.skipped || !results.length || test.only.length || test.tests.length)
		throw new Error(`Incomplete or unexpected nested test: ${name}`);
}
console.log(`Executed ${executed}/${cases.length} CLI tests`);
console.timeEnd('CLI tests');
if (!timedOut && executed !== suite.tests.length)
	throw new Error('CLI suite changed during execution');
process.send?.({ executed, total: cases.length });
if (timedOut) process.exit(1);
