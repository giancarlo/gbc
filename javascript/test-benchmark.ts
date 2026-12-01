import { tokenize } from '@cxl/gbc.sdk';
import { spec } from '@cxl/spec';
import { highlight as createHighlight } from './highlight.js';
import { scan } from './index.js';
import { drain, highlightSource } from './test-fixtures.js';

// On a known-good checkout use the same benchmark harness (copy this file,
// test-fixtures.ts, and tsconfig.test.json if the entry point is missing).
// Remove its javascript/spec/benchmark.json, then run
// npm run build benchmark --prefix javascript and save the generated file
// separately. Restore a copy to that path before each candidate run.
// Use the same host, Node version and flags, and comparable load. A "new" run
// can write its own baseline: neither "new" nor "incompatible" verifies a change.
const benchmarkSource = `export class Point {
	constructor(x, y) {
		this.x = x;
		this.y = y;
	}
}
export const length = ({ x, y }) => Math.sqrt(x ** 2 + y ** 2);
`.repeat(100);

const highlight = createHighlight();

export default spec('javascript', it => {
	// eslint-disable-next-line local/no-test-timeout-in-spec -- Three serialized benchmark cases exceed the functional-test timeout.
	it.setTimeout(15_000);

	it.should('tokenize editor-sized source', a =>
		a.benchmark(() => [...tokenize(scan, benchmarkSource)].length),
	);
	it.should('highlight editor-sized source', a =>
		a.benchmark(
			() => [...highlight.resume({ source: highlightSource(benchmarkSource) })].length,
			{ maxRegression: 15 },
		),
	);
	it.should('highlight editor-sized JSX in checkpoint windows', async a => {
		const jsx = createHighlight({ jsx: true });
		const source = highlightSource(`const view = <Panel title="hello">
{items.map(item => <Row key={item.id}>{item.name}</Row>)}
</Panel>;
`.repeat(100));
		await a.benchmark(() => {
			let result = drain(jsx.resume({ source, end: 0 }));
			let count = 0;
			while (!result.checkpoint.done) {
				const end = Math.min(source.length, result.checkpoint.offset + 4096);
				result = drain(jsx.resume({ source, end }, result.checkpoint));
				count += result.tokens.length;
			}
			return count;
		}, { maxRegression: 15 });
	});
});
