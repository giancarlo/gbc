import { spec, type TestApi } from '@cxl/spec';
import { text, type HighlightCheckpoint, type HighlightKind, type HighlightToken } from '@cxl/gbc.sdk';
import { highlight } from './index.js';

function input(value: string) {
	return { id: {}, version: 1, length: value.length, read: (start: number, end: number) => value.slice(start, end), text: () => value };
}

function drain<T, R>(iterator: Generator<T, R>) {
	const tokens: T[] = [];
	for (;;) {
		const next = iterator.next();
		if (next.done) return { tokens, checkpoint: next.value };
		tokens.push(next.value);
	}
}

function checkTokens(a: TestApi, source: string, expected: readonly (readonly [string, HighlightKind])[]) {
	const tokens = [...highlight().resume({ source: input(source) })];
	let offset = 0;
	a.equalValues(tokens.map(token => [text(token), token.kind, token.highlight, token.start, token.end, token.line]),
		expected.map(([value, kind]) => {
			const start = source.indexOf(value, offset);
			offset = start + value.length;
			return [value, kind, kind, start, offset, source.slice(0, start).split('\n').length - 1];
		}));
}

const nested = '/* outer /* inner\n */ still outer */';
const raw = 'r##"first "# /* not a comment */\r\nlast"##';
const cooked = '"escaped \\" quote\\\nsecond line"';

export default spec('rust', it => {
	it.should('classify Rust tokens and preserve offsets and line positions', (a: TestApi) => {
		checkTokens(a, "fn café<'a>(x: &'a str) { // 💬\r\n  'label: loop { let r#type = ('a', '🚀', '\\u{41}', true); }\n}", [
			['fn', 'keyword'], ['café', 'identifier'], ['<', 'operator'], ["'a", 'label'], ['>', 'operator'],
			['(', 'punctuation'], ['x', 'identifier'], [':', 'punctuation'], ['&', 'operator'], ["'a", 'label'],
			['str', 'identifier'], [')', 'punctuation'], ['{', 'punctuation'], ['// 💬', 'comment'],
			["'label", 'label'], [':', 'punctuation'], ['loop', 'keyword'], ['{', 'punctuation'], ['let', 'keyword'],
			['r#type', 'identifier'], ['=', 'operator'], ['(', 'punctuation'], ["'a'", 'string'], [',', 'punctuation'],
			["'🚀'", 'string'], [',', 'punctuation'], ["'\\u{41}'", 'string'], [',', 'punctuation'], ['true', 'literal'],
			[')', 'punctuation'], [';', 'punctuation'], ['}', 'punctuation'], ['}', 'punctuation'],
		]);
		checkTokens(a, '0xff_u8 0b101 0o52 1_000 2.5e-3f64 2. 1..=4 7.abs()', [
			['0xff_u8', 'number'], ['0b101', 'number'], ['0o52', 'number'], ['1_000', 'number'], ['2.5e-3f64', 'number'],
			['2.', 'number'], ['1', 'number'], ['..=', 'punctuation'], ['4', 'number'], ['7', 'number'],
			['.', 'punctuation'], ['abs', 'identifier'], ['(', 'punctuation'], [')', 'punctuation'],
		]);
	});
	it.should('consume complete multiline constructs and report unfinished ones', (a: TestApi) => {
		checkTokens(a, nested + ' ' + raw + ' ' + cooked + ' r"plain" fn', [
			[nested, 'comment'], [raw, 'string'], [cooked, 'string'], ['r"plain"', 'string'], ['fn', 'keyword'],
		]);
		for (const unfinished of ['/* outer\n/* inner */', 'r##"only one hash\n"#', '"unclosed\n']) {
			checkTokens(a, 'let ' + unfinished, [['let', 'keyword'], [unfinished, 'error']]);
		}
	});
	it.should('leave multiline call parentheses unfolded', (a: TestApi) => {
		const tokens = [...highlight().resume({ source: input('f(\n[1],\n)') })];
		a.equalValues(tokens.filter(token => token.highlight === 'punctuation')
			.map(token => [text(token), token.foldStart, token.foldEnd]), [
			['(', 0, 0], ['[', 1, 0], [']', 0, 1], [',', 0, 0], [')', 0, 0],
		]);
	});
	it.should('match whole-source scans at every split and in single-code-unit windows', (a: TestApi) => {
		const highlighter = highlight();
		for (const value of [
			'fn main() {\n' + nested + ' ' + raw + ';\n' + cooked + "; 'a '🚀'\n}",
			'let x = r#"unclosed\n/* not a comment */',
		]) {
			const source = input(value);
			const expected = [...highlighter.resume({ source })];
			for (let end = 0; end < value.length; end++) {
				const prefix = drain(highlighter.resume({ source, end }));
				const suffix = drain(highlighter.resume({ source }, prefix.checkpoint));
				a.equalValues([...prefix.tokens, ...suffix.tokens], expected);
			}
			let checkpoint: HighlightCheckpoint<unknown> | undefined;
			const tokens: HighlightToken[] = [];
			for (let end = 1; end <= value.length; end++) {
				const result = drain(highlighter.resume({ source, end }, checkpoint));
				tokens.push(...result.tokens);
				checkpoint = result.checkpoint;
			}
			a.equalValues(tokens, expected);
			a.equal(checkpoint?.committed, value.length);
			a.equal(checkpoint?.done, true);
		}
	});
	it.should('relocate a checkpoint inside a nested comment', (a: TestApi) => {
		const highlighter = highlight();
		const value = 'fn ' + nested + '\ntrue';
		const source = input(value);
		const prefix = drain(highlighter.resume({ source, end: value.indexOf('\n') + 3 }));
		a.equal(prefix.checkpoint.committed, 3);
		const shifted = { ...input('\n' + value), id: source.id, version: 2 };
		const rebased = highlighter.rebase(prefix.checkpoint, shifted, 1, 1);
		a.equalValues([...highlighter.resume({ source: shifted }, rebased)], [...highlighter.resume({ source: shifted })].slice(1));
	});
});
