import {
	createHighlighter, enrichHighlightToken, highlightSegments, shiftHighlightBuffer,
	type HighlightBuffer, type Highlighter, type HighlightKind, type HighlightOptions, type HighlightWindow,
} from '@cxl/gbc.sdk';

export type { HighlightKind, HighlightToken, Highlighter, HighlightOptions, LanguageResolver } from '@cxl/gbc.sdk';

const keywords = new Set((
	'as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut ' +
	'pub ref return self Self static struct super trait type unsafe use where while ' +
	'abstract become box do final gen macro override priv try typeof unsized virtual yield'
).split(' '));
const name = '[_\\p{XID_Start}][_\\p{XID_Continue}]*';
const identifier = new RegExp('(?:r#)?' + name, 'uy');
const lifetime = new RegExp("'(?:r#)?" + name, 'uy');
const digits = '\\d[\\d_]*';
const exponent = '[eE][+-]?_*' + digits;
const number = new RegExp(
	digits + '\\.(?![._\\p{XID_Start}\\d])' +
	'|(?:0x[\\da-fA-F_]+|0o[0-7_]+|0b[01_]+|' + digits + '(?:\\.' + digits + ')?(?:' + exponent + ')?)(?:' + name + ')?',
	'uy',
);
const character = /b?'(?:[^'\\\r\n\t]|\\(?:[nrt0\\"']|x[\da-fA-F]{2}|u\{(?:[\da-fA-F]_*){1,6}\}))'/uy;
const stringStart = /(?:(?:[bc]?r)(#{0,255})|[bc]?)"/y;
const escapedOrQuote = /[\\"]/g;
const blockDelimiter = /\/\*|\*\//g;
const lineComment = /\/\/[^\r\n]*/y;
const operator = /<<=|>>=|<<|>>|&&|\|\||->|=>|[+\-*/%&|^!=<>]=|[+\-*/%&|^!=<>]/y;
const punctuation = /\.\.=|\.\.\.|\.\.|::|[()[\]{}:;,.#@$?]/y;
const whitespace = /\s+/y;

type OpenToken = { start: number; line: number } & (
	{ kind: 'comment'; depth: number } | { kind: 'string'; delimiter: string | undefined }
);

interface RustState {
	buffer: HighlightBuffer;
	open: OpenToken | undefined;
}

function match(pattern: RegExp, source: string, index: number) {
	pattern.lastIndex = index;
	return pattern.exec(source);
}

function closingEnd(source: string, index: number, token: OpenToken) {
	if (token.kind === 'comment') {
		blockDelimiter.lastIndex = index;
		for (let part = blockDelimiter.exec(source); part; part = blockDelimiter.exec(source)) {
			token.depth += part[0] === '/*' ? 1 : -1;
			if (!token.depth) return blockDelimiter.lastIndex;
		}
	} else if (token.delimiter !== undefined) {
		const end = source.indexOf(token.delimiter, index);
		if (end >= 0) return end + token.delimiter.length;
	} else {
		escapedOrQuote.lastIndex = index;
		for (let part = escapedOrQuote.exec(source); part; part = escapedOrQuote.exec(source)) {
			if (part[0] === '"') return escapedOrQuote.lastIndex;
			escapedOrQuote.lastIndex++;
		}
	}
	return -1;
}

function lexeme(source: string, index: number, ch: string): [HighlightKind, number] {
	if (ch === "'" || ch === 'b') {
		const char = match(character, source, index)?.[0];
		if (char) return ['string', char.length];
		const life = match(lifetime, source, index)?.[0];
		if (life) return ['label', life.length];
	}
	if (ch >= '0' && ch <= '9') {
		const numeric = match(number, source, index)?.[0];
		if (numeric) return ['number', numeric.length];
	}
	const word = match(identifier, source, index)?.[0];
	if (word) return [word === 'true' || word === 'false' ? 'literal' : keywords.has(word) ? 'keyword' : 'identifier', word.length];
	const op = match(operator, source, index)?.[0];
	if (op) return ['operator', op.length];
	const punct = match(punctuation, source, index)?.[0];
	if (punct) return ['punctuation', punct.length];
	return ['error', (source.codePointAt(index) ?? 0) > 0xffff ? 2 : 1];
}

function tokenAt(window: HighlightWindow, start: number, end: number, line: number, kind: HighlightKind) {
	return enrichHighlightToken(Object.assign(window.position(start, end, line), { kind }), kind);
}

function* scanLine(window: HighlightWindow, state: RustState) {
	const { text: source, start: offset, line } = window;
	let index = 0;
	while (index < source.length) {
		const open = state.open;
		if (open) {
			const end = closingEnd(source, index, open);
			if (end < 0) return;
			const token = tokenAt(window, open.start, offset + end, open.line, open.kind);
			if (open.line < line) token.foldStart = token.foldEnd = 1;
			state.open = undefined;
			index = end;
			yield token;
			continue;
		}
		const space = match(whitespace, source, index)?.[0];
		if (space) {
			index += space.length;
			continue;
		}
		const ch = source.charAt(index);
		const start = offset + index;
		if (source.startsWith('/*', index)) {
			state.open = { kind: 'comment', start, line, depth: 1 };
			index += 2;
			continue;
		}
		const opening = '"bcr'.includes(ch) && match(stringStart, source, index);
		if (opening) {
			const hashes = opening[1];
			state.open = { kind: 'string', start, line, delimiter: hashes === undefined ? undefined : '"' + hashes };
			index += opening[0].length;
			continue;
		}
		const comment = ch === '/' && match(lineComment, source, index)?.[0];
		const [kind, length] = comment ? ['comment', comment.length] as const : lexeme(source, index, ch);
		const token = tokenAt(window, start, start + length, line, kind);
		if (kind === 'punctuation') {
			token.foldStart = Number('[{'.includes(ch));
			token.foldEnd = Number(']}'.includes(ch));
		}
		index += length;
		yield token;
	}
}

export const highlight = (_options?: HighlightOptions): Highlighter => createHighlighter((): RustState => ({
	buffer: { start: 0, line: 0, fragment: undefined }, open: undefined,
}), function* (window, previous) {
	const state = { ...previous, open: previous.open && { ...previous.open } };
	const lines = highlightSegments(window, state.buffer, ch => ch === '\n', true);
	for (;;) {
		const next = lines.next();
		if (next.done) {
			state.buffer = next.value;
			break;
		}
		yield* scanLine(next.value, state);
	}
	if (window.final && state.open) {
		yield tokenAt(window, state.open.start, state.buffer.start, state.open.line, 'error');
		state.open = undefined;
	}
	return { state, committed: state.open?.start ?? state.buffer.start };
}, (state, shift) => ({
	buffer: shiftHighlightBuffer(state.buffer, shift),
	open: state.open && { ...state.open, start: state.open.start + shift.offset, line: state.open.line + shift.line },
}));
