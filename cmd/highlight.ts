import { tokenize, createHighlighter, shiftHighlightBuffer, highlightToken, highlightTokens, highlightSegments, foldToken, text, type Highlighter, type HighlightToken, type LanguageResolver, type HighlightOptions, type ScannerContext, type HighlightKind, type HighlightBuffer, type HighlightWindow } from '@cxl/gbc.sdk';
import { keywords, scanHighlight, highlightHereDocuments } from './index.js';
import { doubleQuotedEscape, isReplacementOperator, parameterHeader, parameterOperandDoubleQuoted } from './parameter.js';

export type { HighlightKind, HighlightToken, Highlighter, HighlightOptions, LanguageResolver } from '@cxl/gbc.sdk';
const keywordWords = new Set(keywords);
const punctuation: ReadonlySet<string> = new Set(['(', ')', '{', '}', ';', ',', '...']);

const classify = (token: ReturnType<ReturnType<typeof scanHighlight>['next']>): HighlightKind => {
	if (punctuation.has(token.kind)) return 'punctuation';
	switch (token.kind) {
		case 'comment':
			return 'comment';
		case 'heredoc':
			return 'string';
		case 'newline':
			return 'text';
		case 'word': {
			const value = text(token);
			if (keywordWords.has(value)) return 'keyword';
			if (value.startsWith('"') || value.startsWith("'")) return 'string';
			if (/^\d+(\.\d+)?$/.test(value)) return 'number';
			return 'identifier';
		}
		default:
			return 'operator';
	}
};

const separators = new Set(['newline', ';', '&', '|', '|&', '&&', '||']);
const redirects = new Set(['>', '>>', '<', '<>', '>|', '<<', '<<-', '<<<', '<&', '>&']);
const commandPrefixes = new Set(['if', 'then', 'elif', 'else', 'do']);
const substitutionPrefix = (ch: string) => ch === '$' || ch === '<' || ch === '>';

interface HereWordState {
	last: string;
	hereWord?: '<' | '<<' | 'pending' | 'word' | 'process';
}

interface ShellFrame extends HereWordState {
	kind: string;
	escape: boolean | 'control' | 'controlBackslash';
	ansi: boolean;
	parameterPrefix?: string;
	doubleQuoted?: boolean;
	arithmeticProbe?: boolean;
	arithmetic?: 'expansion' | 'group';
	commandWord?: boolean;
	comment?: boolean;
	hereOwner?: number;
	processHere?: number;
	continuedAnsi?: boolean;
	literalParameters?: boolean;
}

interface ShellState extends HereWordState {
	scanner: ScannerContext;
	buffer: HighlightBuffer;
	frames: ShellFrame[];
	escape: boolean;
	word: boolean;
	comment: boolean;
	probe: 'start' | 'dot' | 'dots' | 'rest' | 'name' | 'optional' | 'space' | undefined;
	header: string;
	headerDelimiter: boolean;
	line: string;
	documents: { delimiter: string; stripTabs: boolean }[];
	commandStart: boolean;
	redirectTarget: boolean;
	commandName: boolean;
	parentheses: boolean[];
}

function signatureProbe(state: ShellState, ch: string) {
	const mode = state.probe;
	if (mode === undefined) return;
	if (' \t\r\n'.includes(ch)) {
		if (mode === 'name' || mode === 'optional') state.probe = 'space';
		return;
	}
	if ((mode === 'start' || mode === 'rest') && /[A-Za-z_]/.test(ch)) state.probe = 'name';
	else if (mode === 'name' && /\w/.test(ch)) return;
	else if (mode === 'name' && ch === '?') state.probe = 'optional';
	else if (mode === 'start' && ch === '.') state.probe = 'dot';
	else if (mode === 'dot' && ch === '.') state.probe = 'dots';
	else if (mode === 'dots' && ch === '.') state.probe = 'rest';
	else state.probe = undefined;
}

function documentBoundary(state: ShellState, ch: string): boolean {
	const document = state.documents[0];
	if (!document) return false;
	if (ch === '\n') {
		if (state.line.replace(/\r$/, '') === document.delimiter) state.documents.shift();
		state.line = '';
		return state.documents.length === 0;
	}
	if (!(document.stripTabs && !state.line && ch === '\t') && state.line.length <= document.delimiter.length + 1) state.line += ch;
	return false;
}

function literalParameterWord(state: ShellState, parent: ShellFrame | undefined) {
	return parent?.literalParameters || (parent ?? state).hereWord === 'word';
}

function openFrame(state: ShellState, kind: string, ansi = false) {
	const frame: ShellFrame = { kind, escape: false, ansi, last: '' };
	if (kind === '"') {
		const parent = state.frames.at(-1);
		if (parent?.continuedAnsi) frame.continuedAnsi = true;
		if (literalParameterWord(state, parent)) frame.literalParameters = true;
	}
	state.frames.push(frame);
	return frame;
}

function openParameter(state: ShellState, doubleQuoted: boolean) {
	const frame: ShellFrame = { kind: '}', escape: false, ansi: false, last: '', parameterPrefix: '${', doubleQuoted };
	const parent = state.frames.at(-1);
	if (parent?.continuedAnsi) frame.continuedAnsi = true;
	if (literalParameterWord(state, parent)) {
		frame.literalParameters = true;
		frame.parameterPrefix = undefined;
		frame.doubleQuoted = false;
	}
	state.frames.push(frame);
}

function openProcess(state: ShellState, prefix: string) {
	const frame: ShellFrame = { kind: ')', escape: false, ansi: false, last: '', commandWord: false };
	if (prefix === '$') frame.arithmeticProbe = true;
	else if (prefix !== '<' && prefix !== '>') {
		const parent = state.frames.length - 1;
		frame.hereOwner = state.frames[parent]?.hereOwner ?? parent;
	}
	state.frames.push(frame);
}

function startParameterOperand(state: ShellState, frame: ShellFrame, prefix: string, ch: string) {
	const source = prefix + ch;
	if (!'\n\'"`\\{}('.includes(ch)) {
		frame.parameterPrefix = source;
		frame.last = ch;
		return false;
	}
	const header = parameterHeader(source, 0);
	if (header.error !== undefined) return state.header.length - source.length + header.end;
	frame.parameterPrefix = undefined;
	if (frame.last === '$') {
		const end = source.length - 1;
		let dollar = end;
		while (dollar > header.end && source[dollar - 1] === '$') dollar--;
		if ((end - dollar) % 2 === 0) frame.last = '';
	}
	if (!frame.continuedAnsi && frame.doubleQuoted && isReplacementOperator(header.operator)) {
		const from = header.end + Number(header.operator === '//');
		frame.continuedAnsi = source.indexOf('/', from) >= 0;
	}
	frame.doubleQuoted = parameterOperandDoubleQuoted(header.operator, frame.doubleQuoted === true);
	return true;
}

function parameterBoundary(state: ShellState, frame: ShellFrame, ch: string, doubleQuoted: boolean) {
	const { last } = frame;
	if (ch === '"' || ch === '`' || (ch === "'" && !doubleQuoted)) openFrame(state, ch, last === '$' || last === '$\n');
	else if (ch === '{' && last === '$') openParameter(state, doubleQuoted);
	else if (ch === '(' && last === '$') openProcess(state, last);
	else if (ch === '(' && !doubleQuoted && (last === '<' || last === '>')) openProcess(state, last);
	else if (ch === '/' && frame.continuedAnsi === false) frame.continuedAnsi = true;
}

function processHereOwner(state: ShellState, frame: ShellFrame) {
	return frame.hereOwner === undefined ? frame : state.frames[frame.hereOwner] ?? frame;
}

function pendingHereWord({ hereWord }: HereWordState) {
	return hereWord === 'pending' || hereWord === '<<' ? 'pending' : undefined;
}

function processLineBoundary(state: ShellState, frame: ShellFrame) {
	const owner = processHereOwner(state, frame);
	if (owner.processHere !== undefined) state.documents = highlightHereDocuments(state.header.slice(owner.processHere));
	owner.processHere = undefined;
	frame.hereWord = pendingHereWord(frame);
	frame.commandWord = frame.comment = false;
	frame.last = '\n';
}

function processBoundary(state: ShellState, frame: ShellFrame, ch: string) {
	if (frame.arithmeticProbe) {
		frame.arithmeticProbe = false;
		if (ch === '(') {
			frame.arithmetic = 'expansion';
			frame.commandWord = undefined;
			const parent = state.frames.at(-2);
			if (parent?.continuedAnsi) frame.continuedAnsi = true;
			frame.literalParameters = literalParameterWord(state, parent);
			return true;
		}
	}
	if (ch === '\n' && !frame.escape) {
		processLineBoundary(state, frame);
		return true;
	}
	if (frame.comment || (ch === '#' && !frame.commandWord)) {
		frame.comment = true;
		return true;
	}
	if (!frame.escape && (ch === '<' || frame.hereWord !== undefined)) {
		if (hereWordBoundary(frame, ch, frame.commandWord)) return true;
		if (frame.hereWord === '<<') processHereOwner(state, frame).processHere ??= state.header.length - 2;
	}
	frame.commandWord = frame.escape === true || (ch === '}' ? frame.commandWord : !' \t\r();&|<>'.includes(ch)) ||
		(ch === '(' && substitutionPrefix(frame.last));
	return false;
}

function groupBoundary(state: ShellState, frame: ShellFrame, ch: string) {
	if (ch === '"' || ch === "'" || ch === '`')
		openFrame(state, ch, frame.last === '$' || frame.last === '$\n');
	else if (ch === '{' && frame.last === '$') openParameter(state, false);
	else if (ch === '(' && (frame.commandWord !== undefined || substitutionPrefix(frame.last))) openProcess(state, frame.last);
	else if (ch === '(') {
		const child = openFrame(state, ')');
		child.arithmetic = 'group';
		child.continuedAnsi = frame.continuedAnsi;
		child.literalParameters = frame.literalParameters;
	}
}

function consumeControlEscape(state: ShellState, frame: ShellFrame, ch: string) {
	if (frame.escape === 'controlBackslash') {
		frame.escape = false;
		return ch === '\\';
	}
	if (frame.escape === 'control') {
		frame.escape = ch === '\\' && state.frames.at(-2)?.continuedAnsi ? 'controlBackslash' : false;
		return true;
	}
	if (ch === 'c' && frame.kind === "'" && frame.ansi) {
		const parent = state.frames.at(-2);
		if (parent?.doubleQuoted === false || parent?.commandWord !== undefined || parent?.arithmetic) {
			frame.escape = 'control';
			return true;
		}
	}
}

function consumeFrameEscape(state: ShellState, frame: ShellFrame, ch: string) {
	if (!frame.escape) return false;
	const control = consumeControlEscape(state, frame, ch);
	if (control !== undefined) return control;
	frame.escape = false;
	if (ch === '\n' && frame.continuedAnsi && (frame.doubleQuoted === false || frame.arithmetic) && (frame.last === '$' || frame.last === '$\n')) {
		frame.last = '$\n';
		return true;
	}
	frame.last = '';
	return !frame.doubleQuoted || doubleQuotedEscape(ch);
}

function consumeSecondDollar(frame: ShellFrame) {
	if (frame.last !== '$' || frame.literalParameters || frame.hereWord === 'word') return false;
	frame.last = '';
	return true;
}

function closesFrame(frame: ShellFrame, ch: string) {
	return ch === frame.kind && (frame.arithmetic !== 'expansion' || frame.last === ')');
}

function frameBoundary(state: ShellState, frame: ShellFrame, ch: string): number | undefined {
	if (frame.parameterPrefix !== undefined) {
		const operand = startParameterOperand(state, frame, frame.parameterPrefix, ch);
		if (typeof operand === 'number') return operand;
		if (!operand) return;
	}
	if (frame.commandWord !== undefined && processBoundary(state, frame, ch)) return;
	if (consumeFrameEscape(state, frame, ch) || (ch === '$' && consumeSecondDollar(frame))) return;
	if (ch === '\\' && (frame.kind !== "'" || frame.ansi)) {
		frame.escape = true;
		return;
	}
	else if (closesFrame(frame, ch)) { state.frames.pop(); return; }
	else if (frame.doubleQuoted !== undefined) parameterBoundary(state, frame, ch, frame.doubleQuoted);
	else if (frame.kind === ')') groupBoundary(state, frame, ch);
	else if (frame.kind === '"') {
		if (ch === '`') openFrame(state, ch);
		else if (frame.last === '$' && ch === '(') openProcess(state, frame.last);
		else if (frame.last === '$' && ch === '{') openParameter(state, true);
	}
	frame.last = ch;
}

function boundary(state: ShellState, ch: string): boolean {
	if (state.documents.length) {
		const nested = state.frames.length !== 0;
		if (nested) state.header += ch;
		return documentBoundary(state, ch) && !nested && state.hereWord !== 'pending';
	}
	state.header += ch;
	const frame = state.frames.at(-1);
	if (frame) {
		const recovery = frameBoundary(state, frame, ch);
		if (recovery === undefined) return false;
		const suffix = state.header.slice(recovery);
		state.header = state.header.slice(0, recovery);
		state.frames.length = 0;
		state.word = false;
		if (state.hereWord === 'word') state.hereWord = 'pending';
		for (let i = 0; i < suffix.length; i++) if (boundary(state, suffix.charAt(i))) return true;
		return false;
	}

	if (state.escape) { state.escape = false; state.last = ''; return false; }
	if (state.comment && ch !== '\n') return false;
	if (ch === '\n') {
		state.comment = false;
		state.word = false;
		state.last = '';
		state.hereWord = pendingHereWord(state);
		signatureProbe(state, ch);
		if (state.probe !== undefined) return false;
		state.documents = highlightHereDocuments(state.header, state.headerDelimiter);
		state.header = '';
		state.headerDelimiter = state.hereWord === 'pending';
		return state.documents.length === 0 && !state.headerDelimiter;
	}
	wordBoundary(state, ch);
	return false;
}

function wordBoundary(state: ShellState, ch: string) {
	signatureProbe(state, ch);
	if (ch === '#' && !state.word) {
		state.comment = true;
		return;
	}
	if ((ch === '<' || state.hereWord !== undefined) && hereWordBoundary(state, ch, state.word)) return;
	if (ch === '\\') { state.escape = true; state.word = true; }
	else if (ch === '"' || ch === "'" || ch === '`') {
		openFrame(state, ch, state.last === '$'); state.word = true;
	} else if (ch === '(' && substitutionPrefix(state.last)) {
		openProcess(state, state.last); state.word = true;
	} else if (ch === '$' && state.last === '$' && state.hereWord !== 'word') {
		state.last = '';
		return;
	} else if (ch === '{' && state.last === '$') openParameter(state, false);
	else if (ch === '(') { state.probe = 'start'; state.word = false; }
	else state.word = !' \t\r();&|<>'.includes(ch) && (state.word || ch !== '}');
	state.last = ch;
}

function hereWordProcess(state: HereWordState) {
	return state.hereWord === 'process' || state.last === '$';
}

function hereWordBoundary(state: HereWordState, ch: string, word: boolean | undefined) {
	const mode = state.hereWord;
	if (ch === '(' && hereWordProcess(state)) state.hereWord = 'word';
	else if ('<>'.includes(ch) && (mode === 'pending' || mode === 'word')) state.hereWord = 'process';
	else if (ch === '<') {
		if (mode === '<' || (mode === 'process' && state.last === '<')) state.hereWord = '<<';
		else state.hereWord = mode === '<<' ? undefined : '<';
	} else if (ch === '>' && mode === '<<') state.hereWord = 'process';
	else if ((word ? '>();&|' : '>();&|}').includes(ch)) state.hereWord = undefined;
	else if (mode === '<<' && ch === '-') {
		state.hereWord = 'pending';
		state.last = ch;
		return true;
	} else if (mode === 'pending' || mode === '<<') {
		state.hereWord = ' \t\r'.includes(ch) ? 'pending' : 'word';
	} else if (mode !== 'word' || ' \t\r'.includes(ch)) state.hereWord = undefined;
}

export const highlight = (options?: HighlightOptions) => createHighlighter((): ShellState => ({
	scanner: { line: 0, endLine: 0 }, buffer: { start: 0, line: 0, fragment: undefined }, frames: [], escape: false, word: false, comment: false,
	last: '', probe: undefined, header: '', headerDelimiter: false, line: '', documents: [],
	commandStart: true, redirectTarget: false, commandName: false, parentheses: [],
}), function* (window, previous) {
	const state = { ...previous, scanner: { ...previous.scanner }, frames: previous.frames.map(frame => ({ ...frame })), documents: [...previous.documents], parentheses: [...previous.parentheses] };
	const segments = highlightSegments(window, state.buffer, ch => boundary(state, ch));
	for (;;) {
		const next = segments.next();
		if (next.done) { state.buffer = next.value; return { state, committed: state.buffer.start }; }
		yield* highlightCommand(next.value, state, options?.resolveLanguage);
	}
}, (state, shift) => ({
	...state, buffer: shiftHighlightBuffer(state.buffer, shift),
}));

function* highlightCommand(window: HighlightWindow, state: ShellState, resolveLanguage?: LanguageResolver): Generator<HighlightToken> {
	const source = window.text;
	const documents: string[] = [];
	let redirect: number | undefined;
	for (const token of highlightShellCommand(window, state)) {
		const kind = token.kind;
		if (kind === 'heredoc') {
			const name = documents.shift();
			const highlighter = name === undefined ? undefined : resolveLanguage?.(name.toLowerCase());
			if (highlighter) yield* highlightDocument(window, token, highlighter);
			else yield token;
			continue;
		}
		if (resolveLanguage && kind === 'word' && redirect !== undefined) {
			const document = highlightHereDocuments(source.slice(redirect, token.end - window.start))[0];
			if (document) documents.push(document.delimiter);
		}
		if (kind !== 'comment') redirect = kind === '<<' || kind === '<<-' ? token.start - window.start : undefined;
		yield token;
	}
}

function* highlightShellCommand(window: HighlightWindow, state: ShellState) {
	let { commandStart, redirectTarget, commandName } = state;
	const { parentheses } = state;
	const source = window.text;
	for (const token of highlightTokens(window, tokenize(source => scanHighlight(source, state.scanner), window.text), classify, undefined, foldToken, 0)) {
		if (token.kind === 'tokenizer-error') token.error.position.line = window.line + source.slice(0, token.error.position.start - window.start).split('\n').length - 1;
		const kind = token.kind;
		if (kind === '(') {
			const signature = commandName && /^(?:$|\)|(?:\.\.\.[ \t\r\n]*)?[A-Za-z_]\w*\??[ \t\r\n]*:)/.test(source.slice(token.end - window.start).trimStart());
			const block = !signature && parentheses.at(-1) !== false;
			parentheses.push(block);
			token.foldStart = Number(block);
			commandStart = block;
			redirectTarget = commandName = false;
		} else if (kind === ')') {
			const block = parentheses.pop();
			token.foldEnd = Number(block === true);
			commandStart = block === false;
			commandName = false;
		} else if (parentheses.at(-1) === false) {
			yield token;
			continue;
		} else if (separators.has(kind) || kind === '{') {
			commandStart = true;
			redirectTarget = commandName = false;
		} else if (redirects.has(kind)) redirectTarget = true;
		else if (kind === 'word') {
			const value = source.slice(token.start - window.start, token.end - window.start);
			commandName = false;
			if (redirectTarget) redirectTarget = false;
			else if (commandStart && !(/^\d+$/.test(value) && /[<>]/.test(source.charAt(token.end - window.start)))) {
				if (value === 'if' || value === 'for') token.foldStart = 1;
				else if (value === 'fi' || value === 'done') token.foldEnd = 1;
				commandStart = commandPrefixes.has(value) || /^[A-Za-z_]\w*=/.test(value);
				commandName = !commandStart;
			}
		} else if (kind === '}') commandStart = commandName = false;
		yield token;
	}
	Object.assign(state, { commandStart, redirectTarget, commandName });
}

function* highlightDocument(window: HighlightWindow, token: HighlightToken & { value: string; terminator: string }, highlighter: Highlighter): Generator<HighlightToken> {
	const value = token.value;
	const source = { id: {}, version: window.source.version, length: value.length,
		read: (start: number, end: number) => value.slice(start, end), text: () => value };
	let pending: HighlightToken | undefined;
	let folds = 0;
	for (const child of highlighter.resume({ source })) {
		const result = highlightToken(window, child, token.start, token.line);
		result.foldEnd = Math.min(result.foldEnd, folds + result.foldStart);
		folds += result.foldStart - result.foldEnd;
		if (pending) yield pending;
		else result.foldStart += token.foldStart;
		pending = result;
	}
	if (token.terminator) {
		if (pending) yield pending;
		yield { ...token, start: token.start + value.length, line: token.line + value.split('\n').length - 1,
			foldStart: pending ? 0 : token.foldStart, foldEnd: folds + token.foldEnd };
	} else if (pending) {
		pending.foldEnd += folds + token.foldEnd;
		yield pending;
	} else yield token;
}
