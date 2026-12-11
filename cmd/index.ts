import {
	each,
	CompilerError,
	findNodeAtIndex,
	type MakeNodeMap,
	ParserApi,
	ScannerApi,
	type ScannerContext,
	type TokenizerError,
	text,
	type Token,
	tokenize,
} from '@cxl/gbc.sdk';
export { each, findNodeAtIndex, tokenize, type Token };

export type Dialect = 'posix' | 'ide';
export interface ProgramOptions {
	dialect?: Dialect;
}

export type ScannerToken = ReturnType<ReturnType<typeof createScanner>['next']>;
export type Kind = ScannerToken['kind'];

export const keywords: readonly string[] = ['for', 'in', 'do', 'done', 'if', 'then', 'elif', 'else', 'fi'];

type BaseNodeMap = {
	word: {
		value: string | undefined;
		literal: boolean;
		hasExpansion: boolean;
		hasParameterExpansion: boolean;
		hasCommandSubstitution: boolean;
		children: WordPartNode[];
		hasBackticks: boolean;
		hasNonliteralConstruct: boolean;
	};
	literal: { value: string };
	escape: { value: string };
	pattern: { value: string };
	quoted: {
		quote: "'" | '"' | "$'" | '$"';
		children: WordPartNode[];
	};
	parameterExpansion: {
		name: NodeMap['literal'];
		braced: boolean;
		indirect?: true;
		operator: ParameterOperator;
		operand?: WordNode;
		replacement?: WordNode;
		children: (NodeMap['literal'] | WordNode)[];
	};
	commandSubstitution: {
		backticks: boolean;
		body: RootNode;
		children: [RootNode];
	};
	arithmeticExpansion: { body: WordNode; children: [WordNode] };
	processSubstitution: {
		operator: '<' | '>';
		body: RootNode;
		children: [RootNode];
	};
	redirect: {
		operator: RedirectOperator;
		io?: WordNode;
		target: WordNode;
		body?: HereDocumentNode;
		children: (WordNode | HereDocumentNode)[];
	};
	heredoc: {
		value: string;
		terminator: string;
		quoted: boolean;
		children: WordPartNode[];
	};
	command: {
		parts: TermNode[];
		redirects: RedirectNode[];
		children: (TermNode | RedirectNode)[];
	};
	type: {
		name: string;
	};
	parameter: {
		name: WordNode;
		type: TypeNode;
		optional: boolean;
		rest: boolean;
		children: [WordNode, TypeNode];
	};
	typealias: {
		name: WordNode;
		target: TypeNode;
		children: [WordNode, TypeNode];
	};
	function: {
		name: WordNode;
		parameters: ParameterNode[];
		returnType?: TypeNode;
		body?: GroupNode;
		redirects: RedirectNode[];
		children: (WordNode | ParameterNode | TypeNode | GroupNode | RedirectNode)[];
	};
	for: {
		variable: WordNode;
		words?: WordNode[];
		hereDocumentsBeforeIn?: HereDocumentNode[];
		hereDocumentsBeforeDo?: HereDocumentNode[];
		body: ListNode;
		redirects?: RedirectNode[];
		children: (WordNode | ListNode | RedirectNode)[];
	};
	while: {
		condition: ListNode;
		body: ListNode;
		redirects: RedirectNode[];
		children: [ListNode, ListNode, ...RedirectNode[]];
	};
	if: {
		condition: ListNode;
		body: ListNode;
		alternate?: ListNode | IfNode;
		redirects: RedirectNode[];
		children: (ListNode | IfNode | RedirectNode)[];
	};
	group: {
		opener: '(' | '{';
		closer: ')' | '}';
		children: [Node];
	};
	'|': BinaryCommand & {
		/** Bash |& duplicates stdout onto stderr after the left command's redirects. */
		stderr?: true;
	};
	'&&': BinaryCommand;
	'||': BinaryCommand;
	list: {
		children: Node[];
		separators: (';' | '&' | 'newline')[];
		hereDocuments?: HereDocumentNode[][];
		leadingHereDocuments?: HereDocumentNode[];
	};
	root: { children: Node[] };
};
type BinaryCommand = { children: [Node, Node]; hereDocuments?: HereDocumentNode[] };
export type NodeMap = MakeNodeMap<BaseNodeMap>;
const replacementOperators = ['//', '/#', '/%', '/'] as const;
const parameterOperators = [':-', ':=', ':?', ':+', '%%', '##', '-', '=', '?', '+', '%', '#', ...replacementOperators] as const;
type ReplacementOperator = (typeof replacementOperators)[number];
type BasicParameterOperator = Exclude<ParameterOperator, ReplacementOperator>;
export type ParameterOperator = '' | (typeof parameterOperators)[number];

function isReplacementOperator(operator: ParameterOperator): operator is ReplacementOperator {
	return operator.startsWith('/');
}
export type WordPartNode = NodeMap['literal' | 'escape' | 'pattern' | 'quoted' | 'parameterExpansion' | 'commandSubstitution' | 'arithmeticExpansion' | 'processSubstitution'];
export type WordNode = NodeMap['word'];
type RedirectOperator =
	| '>'
	| '>>'
	| '<'
	| '<>'
	| '>|'
	| '<<'
	| '<<-'
	| '<<<'
	| '<&'
	| '>&';
type RedirectNode = NodeMap['redirect'];
type HereDocumentNode = NodeMap['heredoc'];
type HereDocumentToken = Omit<HereDocumentNode, 'quoted' | 'children'>;
type CommandNode = NodeMap['command'];
type TypeNode = NodeMap['type'];
type ParameterNode = NodeMap['parameter'];
type TypeAliasNode = NodeMap['typealias'];
type FunctionNode = NodeMap['function'];
type ForNode = NodeMap['for'];
type WhileNode = NodeMap['while'];
type IfNode = NodeMap['if'];
type GroupNode = NodeMap['group'];
type ListNode = NodeMap['list'];
type RootNode = NodeMap['root'];
type TermNode = WordNode | GroupNode;
export type Node = NodeMap[keyof NodeMap];

export enum IrKind {
	Word,
	Redirect,
	Command,
	Type,
	Parameter,
	TypeAlias,
	Function,
	Group,
	Pipe,
	And,
	Or,
	List,
	For,
	If,
	Literal,
	Escape,
	Pattern,
	Quoted,
	ParameterExpansion,
	CommandSubstitution,
	ArithmeticExpansion,
	ProcessSubstitution,
	While,
}

export enum IrWordFlags {
	ParameterExpansion = 1,
	CommandSubstitution = 2,
	Backticks = 4,
	Other = 8,
}

export enum IrParameterFlags {
	Optional = 1,
	Rest = 2,
}

export enum IrGroupOpener {
	Parenthesis,
	Brace,
}

export enum IrRedirectOperator {
	Write,
	Append,
	Read,
	ReadWrite,
	Clobber,
	HereDocument,
	HereDocumentStrip,
	DuplicateInput,
	DuplicateOutput,
	HereString,
}

export enum IrSeparator {
	Semicolon,
	Background,
	Newline,
}

export type IrWordPart =
	| [kind: IrKind.Literal | IrKind.Escape | IrKind.Pattern, value: string]
	| [kind: IrKind.Quoted, quote: NodeMap['quoted']['quote'], children: IrWordPart[]]
	| [kind: IrKind.ParameterExpansion, name: string, operator: BasicParameterOperator, operand: IrWordNode | null, indirect?: true]
	| [kind: IrKind.ParameterExpansion, name: string, operator: ReplacementOperator, pattern: IrWordNode | null, replacement: IrWordNode | null]
	| [kind: IrKind.CommandSubstitution, backticks: boolean, body: IrListNode | null]
	| [kind: IrKind.ArithmeticExpansion, body: IrWordNode]
	| [kind: IrKind.ProcessSubstitution, operator: '<' | '>', body: IrListNode | null];
export type IrWordNode = [kind: IrKind.Word, value: string, flags?: number, parts?: IrWordPart[]];
export type IrRedirectNode = [
	kind: IrKind.Redirect,
	operator: IrRedirectOperator,
	target: IrWordNode,
	io?: IrWordNode,
	body?: string,
];
export type IrCommandNode = [
	kind: IrKind.Command,
	...children: (IrWordNode | IrGroupNode | IrRedirectNode)[],
];
export type IrTypeNode = [kind: IrKind.Type, name: string];
export type IrParameterNode = [
	kind: IrKind.Parameter,
	name: string,
	type: string,
	flags?: number,
];
export type IrTypeAliasNode = [
	kind: IrKind.TypeAlias,
	name: string,
	target: string,
];
export type IrFunctionNode = [
	kind: IrKind.Function,
	name: string,
	...children: (
		| IrParameterNode
		| IrTypeNode
		| IrGroupNode
		| IrRedirectNode
	)[],
];
export type IrGroupNode = [
	kind: IrKind.Group,
	opener: IrGroupOpener,
	child: IrListNode,
];
export type IrBinaryNode =
	| [kind: IrKind.Pipe, left: IrNode, right: IrNode, stderr?: true]
	| [kind: IrKind.And | IrKind.Or, left: IrNode, right: IrNode];
export type IrListNode = [
	kind: IrKind.List,
	separators: IrSeparator[],
	...children: IrNode[],
];
export type IrForNode = [
	kind: IrKind.For,
	variable: IrWordNode,
	words: IrWordNode[] | null,
	body: IrListNode,
	...redirects: IrRedirectNode[],
];
export type IrWhileNode = [
	kind: IrKind.While,
	condition: IrListNode,
	body: IrListNode,
	...redirects: IrRedirectNode[],
];
export type IrIfNode = [
	kind: IrKind.If,
	condition: IrListNode,
	body: IrListNode,
	alternate: IrListNode | IrIfNode | null,
	...redirects: IrRedirectNode[],
];
export type IrNode =
	| IrWordPart
	| IrWordNode
	| IrRedirectNode
	| IrCommandNode
	| IrTypeNode
	| IrParameterNode
	| IrTypeAliasNode
	| IrFunctionNode
	| IrGroupNode
	| IrBinaryNode
	| IrForNode
	| IrWhileNode
	| IrIfNode
	| IrListNode;
export type Ir = [version: 2, root?: IrListNode];

const operators = [
	'<<-',
	'&&',
	'||',
	'>>',
	'<<<',
	'<<',
	'<>',
	'>|',
	'<&',
	'>&',
	'|&',
	'|',
	';',
	'&',
	'>',
	'<',
	'(',
	')',
	'{',
	'}',
] as const;

const isSpace = (ch: string) => ch === ' ' || ch === '\t' || ch === '\r';
const isControl = (ch: string) =>
	ch === '' || ch === '\n' || isSpace(ch) || '|&;()<>'.includes(ch);
const isNameStart = (ch: string) => /[A-Za-z_]/.test(ch);
const portableName = /^[A-Za-z_]\w*$/;
const ideCommandName = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*!?$/;
const isSpecialParameter = (ch: string) => '@*#?$!-0123456789'.includes(ch);

function decodeBracedAnsiByte(source: string, index: number) {
	let end = index + 2;
	let code = 0;
	while (/[0-9A-Fa-f]/.test(source.charAt(end)))
		code = (code * 16 + parseInt(source.charAt(end++), 16)) & 0xff;
	if (source[end] === '}') end++;
	return {
		value: '\\x',
		end: index + 1,
		replacementValue: String.fromCharCode(code),
		replacementEnd: end,
	};
}

function decodeAnsiControl(source: string, index: number, replacement: boolean) {
	const escapedBackslash = replacement && source.startsWith('\\\\', index + 1);
	return { value: String.fromCharCode(source.charCodeAt(index + 1) % 32), end: index + (escapedBackslash ? 3 : 2) };
}

function decodeAnsiEscape(source: string, index: number, replacement = false): {
	value: string | undefined;
	end: number;
	replacementValue?: string;
	replacementEnd?: number;
} {
	const ch = source[index];
	if (!ch) return { value: '\\', end: index };
	const simple: Record<string, string> = {
		a: '\u0007',
		b: '\b',
		e: '\u001b',
		E: '\u001b',
		f: '\f',
		n: '\n',
		r: '\r',
		t: '\t',
		v: '\v',
		'\\': '\\',
		"'": "'",
		'"': '"',
		'?': '?',
	};
	if (ch in simple) return { value: simple[ch], end: index + 1 };
	if (/[0-7]/.test(ch)) {
		let end = index + 1;
		while (end < index + 3 && /[0-7]/.test(source.charAt(end))) end++;
		const code = parseInt(source.slice(index, end), 8);
		return {
			value: String.fromCharCode(code),
			replacementValue: replacement && code > 0xff ? String.fromCharCode(code & 0xff) : undefined,
			end,
		};
	}
	if (replacement && ch === 'x' && source[index + 1] === '{') return decodeBracedAnsiByte(source, index);
	const limit = ch === 'x' ? 2 : ch === 'u' ? 4 : ch === 'U' ? 8 : 0;
	let end = index + 1;
	while (end < index + 1 + limit && /[0-9A-Fa-f]/.test(source.charAt(end))) end++;
	if (end > index + 1) {
		const value = parseInt(source.slice(index + 1, end), 16);
		if (value > 0x10ffff) return { value: undefined, end };
		return { value: String.fromCodePoint(value), end };
	}
	if (ch === 'c' && source[index + 1]) return decodeAnsiControl(source, index, replacement);
	return { value: `\\${ch}`, end: index + 1 };
}

function wordMetadata(children: WordPartNode[]) {
	let value = '';
	const state = {
		hasParameterExpansion: false,
		hasCommandSubstitution: false,
		hasBackticks: false,
		hasNonliteralConstruct: false,
	};
	function visit(parts: WordPartNode[]) {
		for (const part of parts) {
			switch (part.kind) {
				case 'literal':
				case 'escape':
					value += part.value;
					break;
				case 'quoted':
					if (part.quote === '$"') state.hasNonliteralConstruct = true;
					visit(part.children);
					break;
				case 'parameterExpansion':
					state.hasParameterExpansion = state.hasNonliteralConstruct = true;
					for (const child of part.children) if (child.kind === 'word') {
						state.hasCommandSubstitution ||= child.hasCommandSubstitution;
						state.hasBackticks ||= child.hasBackticks;
					}
					break;
				case 'commandSubstitution':
					state.hasCommandSubstitution = state.hasNonliteralConstruct = true;
					state.hasBackticks ||= part.backticks;
					break;
				case 'arithmeticExpansion':
					state.hasNonliteralConstruct = true;
					state.hasParameterExpansion ||= part.body.hasParameterExpansion;
					state.hasCommandSubstitution ||= part.body.hasCommandSubstitution;
					state.hasBackticks ||= part.body.hasBackticks;
					break;
				case 'pattern':
				case 'processSubstitution':
					state.hasNonliteralConstruct = true;
			}
		}
	}
	visit(children);
	return {
		value: state.hasNonliteralConstruct ? undefined : value,
		literal: !state.hasNonliteralConstruct,
		hasExpansion: state.hasNonliteralConstruct,
		...state,
	};
}

function lastOffsetAtOrBefore<T>(values: readonly T[], offset: number, index: (value: T) => number) {
	let low = 0, high = values.length;
	while (low < high) {
		const middle = Math.floor((low + high) / 2);
		const value = values[middle];
		if (value !== undefined && index(value) <= offset) low = middle + 1;
		else high = middle;
	}
	return low - 1;
}

function lineStarts(source: string, start: number) {
	const offsets = [start];
	for (let index = source.indexOf('\n', start); index >= 0; index = source.indexOf('\n', index + 1))
		offsets.push(index + 1);
	return offsets;
}

type ScannerMode = 'word' | 'highlight';

const replacementGuard = (dollar: RegExp) => new RegExp(/["`]/.source + '|' + dollar.source + /[\w{([@*#?$!-]/.source);
const ansiReplacementGuard = replacementGuard(/\$/);
const unescapedReplacementDollar = /(?:^|[^\\])(?:\\\\)*\$/;
const decodedReplacementGuard = replacementGuard(unescapedReplacementDollar);
const plainReplacementGuard = replacementGuard(new RegExp(unescapedReplacementDollar.source + /(?:\\\n)*/.source));

function readShellWord(
	token: Token<string>,
	signature = false,
	expansions = true,
	mode: ScannerMode | 'heredoc' = 'word',
	reportDiagnostic?: (diagnostic: CompilerError) => void,
): WordNode {
	const { source } = token;
	const hereDocument = mode === 'heredoc';
	let index = token.start;
	let compatReplacement = false;
	let ansiReplacementEscapeAt = -1;
	let expansionStart = token.start;
	const lines = hereDocument ? lineStarts(source, token.start) : undefined;
	const position = (start: number, end = index) => ({
		start, end, source,
		line: token.line + (lines ? lastOffsetAtOrBefore(lines, start, offset => offset)
			: source.slice(token.start, start).split('\n').length - 1),
	});
	function fail(message: string): never {
		throw new CompilerError(message, position(expansionStart));
	}
	const literal = (start: number, value: string): NodeMap['literal'] => ({
		kind: 'literal', ...position(start), value,
	});
	function enclosed() {
		const scanner = createScanner(source, undefined, mode === 'highlight' ? mode : 'word');
		scanner.backtrack(position(index));
		const state: HereDocumentState = { pending: undefined };
		let depth = 1;
		for (;;) {
			const token = scanner.next();
			index = token.end;
			if (token.kind === 'eof') fail('Unterminated () expansion');
			if (token.kind === '(') depth++;
			if (token.kind === ')' && !--depth) return;
			const document = takeHereDocument(token, state, scanner.word);
			if (document) scanner.queueHereDocument(document);
			if (token.kind === 'newline') {
				scanner.consumeHereDocuments(token.end, token.line);
			}
		}
	}
	function substitution(): WordPartNode {
		const start = index;
		const operator = source.charAt(index);
		const backticks = operator === '`';
		index += backticks ? 1 : 2;
		if (!backticks && operator === '$' && source[index] === '(') {
			index++;
			const body = word('))', false, true);
			if (!source.startsWith('))', index)) fail('Unterminated () expansion');
			index += 2;
			return { kind: 'arithmeticExpansion', ...position(start), body, children: [body] };
		}
		const bodyStart = index;
		if (backticks) {
			while (index < source.length && source[index] !== '`')
				index += source[index] === '\\' && source[index + 1] ? 2 : 1;
			if (source[index] !== '`') fail('Unterminated string');
			index++;
		} else enclosed();
		const body: RootNode = { kind: 'root', ...position(bodyStart, index - 1), children: [] };
		if (operator === '<' || operator === '>')
			return { kind: 'processSubstitution', ...position(start), operator, body, children: [body] };
		return { kind: 'commandSubstitution', ...position(start), backticks, body, children: [body] };
	}
	function lengthParameter() {
		const next = source.charAt(index + 1);
		return source[index] === '#' && (isNameStart(next) || /\d/.test(next) ||
			(isSpecialParameter(next) && source[index + 2] === '}'));
	}
	function parameterName(braced: boolean) {
		const start = index;
		if (isNameStart(source.charAt(index))) {
			while (/\w/.test(source.charAt(index))) index++;
			if (braced && source[index] === '[') {
				const subscript = /^(?:\d+|[A-Za-z_]\w*|[@*])\]/.exec(source.slice(index + 1));
				if (!subscript) fail('Expected static array subscript followed by "]"');
				index += subscript[0].length + 1;
			}
		} else if (/\d/.test(source.charAt(index))) {
			index++;
			if (braced) while (/\d/.test(source.charAt(index))) index++;
		} else if (source[index] && isSpecialParameter(source.charAt(index))) index++;
		else fail('Expected parameter name');
		return literal(start, source.slice(start, index));
	}
	function parameterReplacement(operator: ReplacementOperator, doubleQuoted: boolean) {
		const separatorStart = operator === '//' ? index + 1 : index;
		const operand = word(() => source[index] === '}' || (index >= separatorStart && source[index] === '/'));
		if (source[index] !== '/') return { operand };
		index++;
		const previous = compatReplacement;
		compatReplacement ||= doubleQuoted;
		const replacement = word('}');
		compatReplacement = previous;
		return { operand, replacement };
	}
	function parameterOperands(operator: ParameterOperator, doubleQuoted: boolean) {
		return isReplacementOperator(operator)
			? parameterReplacement(operator, doubleQuoted && !hereDocument)
			: { operand: word('}', doubleQuoted && !['#', '##', '%', '%%'].includes(operator), false, true) };
	}
	function parameter(doubleQuoted = false): NodeMap['parameterExpansion'] | WordPartNode[] {
		const start = index++;
		const braced = source[index] === '{';
		if (braced) index++;
		function unsupported(message: string) {
			if (!hereDocument) fail(message);
			const operand = word('}', false, false, true);
			if (source[index] !== '}') fail('Unterminated {} expansion');
			index++;
			return operand.children;
		}
		const indirect = braced && source[index] === '!' && isNameStart(source.charAt(index + 1));
		let operator: ParameterOperator = '';
		if (indirect) index++;
		else if (braced && lengthParameter()) {
			operator = '#';
			index++;
		}
		// Indirection here supports identifiers, not array references.
		let name: NodeMap['literal'];
		try {
			name = parameterName(braced && !indirect);
		} catch (diagnostic) {
			if (!(diagnostic instanceof CompilerError)) throw diagnostic;
			return unsupported(diagnostic.message);
		}
		let words: { operand: WordNode; replacement?: WordNode } | undefined;
		if (braced) {
			if (source[index] !== '}') {
				if (operator) return unsupported('Unexpected operator after parameter length');
				const matched = parameterOperators.find(op => source.startsWith(op, index));
				if (!matched) return unsupported('Expected parameter expansion operator');
				if (indirect && matched !== ':-') return unsupported('Unsupported indirect parameter expansion operator');
				operator = matched;
				index += operator.length;
				words = parameterOperands(operator, doubleQuoted);
			}
			if (source[index] !== '}') fail('Unterminated {} expansion');
			index++;
		}
		const children: NodeMap['parameterExpansion']['children'] = [name];
		if (words) {
			children.push(words.operand);
			if (words.replacement) children.push(words.replacement);
		}
		const expansion: NodeMap['parameterExpansion'] = {
			kind: 'parameterExpansion', ...position(start), name, braced, operator, ...words, children,
		};
		if (indirect) expansion.indirect = true;
		return expansion;
	}
	function afterLineContinuations(next: number) {
		while (source.startsWith('\\\n', next)) next += 2;
		return next;
	}
	function ansiQuoteAt(start: number) {
		if (source[start] !== '$') return;
		const quote = afterLineContinuations(start + 1);
		if (source[quote] === "'") return quote;
	}
	function ansiReplacementFollower(next: number): string {
		for (;;) {
			next = afterLineContinuations(next);
			const quote = ansiQuoteAt(next);
			if (quote === undefined) return source.charAt(next);
			next = quote + 1;
			const first = source.charAt(next);
			if (first === "'") next++;
			else if (first === '\\') {
				const escape = decodeAnsiEscape(source, next + 1, true);
				return (escape.replacementValue ?? escape.value ?? '').charAt(0);
			} else return first;
		}
	}
	function ambiguousAnsiReplacement(start: number, end: number, decoded: string) {
		if (ansiReplacementGuard.test(source.slice(start, end).replaceAll('\\\n', ''))) return true;
		const decodedEndsInBackslash = decoded.endsWith('\\');
		if (start === ansiReplacementEscapeAt) decoded = '\\' + decoded;
		if (decodedReplacementGuard.test(decoded)) return true;
		if (decoded.endsWith('$')) {
			const follower = ansiReplacementFollower(end + 1);
			return ansiReplacementGuard.exec('$' + follower)?.index === 0 &&
				decodedReplacementGuard.test(decoded + follower);
		}
		if (!decoded.endsWith('\\')) return false;
		let tailStart = decoded.length - 1;
		while (decoded[tailStart - 1] === '\\') tailStart--;
		const decodedEscape = (decoded.length - tailStart) % 2 !== 0;
		const nextStart = afterLineContinuations(end + 1);
		let next = nextStart;
		let continued = false;
		while (source.startsWith('\\\\', next)) {
			const pairEnd = next + 2;
			next = afterLineContinuations(pairEnd);
			continued ||= next !== pairEnd;
		}
		const nextQuote = ansiQuoteAt(next);
		if (nextQuote !== undefined && decodedEscape) ansiReplacementEscapeAt = nextQuote + 1;
		const rawEscape = source[next] === '\\';
		if (rawEscape) next++;
		if (next === nextStart) return false;
		if (source[next] !== '$') return decodedEndsInBackslash && !continued && ansiReplacementGuard.test(source.charAt(next));
		if (decodedEscape !== rawEscape) return false;
		return ansiReplacementGuard.exec('$' + ansiReplacementFollower(next + 1))?.index === 0;
	}
	function singleQuoted(prefix: boolean): WordPartNode[] {
		const contentStart = index;
		const children: WordPartNode[] = [];
		const checkAnsiReplacement = compatReplacement && prefix;
		let decoded = '';
		let decodedEnd = contentStart;
		while (index < source.length && source[index] !== "'") {
			const partStart = index;
			if (prefix && source[index] === '\\') {
				const escape = decodeAnsiEscape(source, index + 1, checkAnsiReplacement);
				index = escape.end;
				if (escape.value === undefined)
					reportDiagnostic?.(new CompilerError(
						'Out-of-range Unicode escape in ANSI-C quote',
						position(partStart),
					));
				const value = escape.value ?? source.slice(partStart, index);
				if (checkAnsiReplacement) {
					decoded += escape.replacementValue ?? value;
					decodedEnd = escape.replacementEnd ?? index;
				}
				children.push({ kind: 'escape', ...position(partStart), value });
			} else {
				while (index < source.length && source[index] !== "'" && !(prefix && source[index] === '\\')) index++;
				const value = source.slice(partStart, index);
				if (checkAnsiReplacement) decoded += source.slice(Math.max(decodedEnd, partStart), index);
				children.push(literal(partStart, value));
			}
		}
		if (source[index] === "'" && compatReplacement) {
			const ambiguous = prefix
				? ambiguousAnsiReplacement(contentStart, index, decoded)
				: plainReplacementGuard.test(source.slice(contentStart, index));
			if (ambiguous) fail('Ambiguous single quotes in double-quoted Bash replacement');
		}
		return children;
	}
	function quoted(): WordPartNode {
		if (source[index] === '`') return substitution();
		const start = index;
		const prefix = source[index] === '$';
		if (prefix) index = (compatReplacement ? ansiQuoteAt(index) : undefined) ?? index + 1;
		const quote = source[index++] === "'" ? "'" : '"';
		const style = prefix ? quote === "'" ? "$'" : '$"' : quote;
		const children = quote === '"' ? word('"', true).children : singleQuoted(prefix);
		if (source[index] !== quote) fail('Unterminated string');
		index++;
		return { kind: 'quoted', ...position(start), quote: style, children };
	}
	function escaped(doubleQuoted: boolean, hereDocument: boolean): NodeMap['escape'] {
		const start = index++;
		const next = source.charAt(index);
		if (next && (!doubleQuoted || (hereDocument ? '$`\\\n' : '$`"\\\n').includes(next))) index++;
		const value = next === '\n' ? '' : index > start + 1 ? next : '\\';
		return { kind: 'escape', ...position(start), value };
	}
	function processStart(doubleQuoted: boolean) {
		return !doubleQuoted && '<>'.includes(source.charAt(index)) && source[index + 1] === '(';
	}
	function quoteStart(doubleQuoted: boolean, operand: boolean) {
		const ch = source.charAt(index);
		const next = source.charAt(index + 1);
		return (!doubleQuoted && (ch === "'" || ch === '"' || (ch === '$' && (next === "'" || next === '"')))) ||
			(!doubleQuoted && compatReplacement && next === '\\' && ansiQuoteAt(index) !== undefined) ||
			(operand && ch === '"');
	}
	function special(doubleQuoted: boolean, operand: boolean, hereDocument = false): WordPartNode | WordPartNode[] | undefined {
		const start = index;
		const ch = source.charAt(index);
		const next = source.charAt(index + 1);
		if (ch === '\\') return escaped(doubleQuoted, hereDocument);
		if (quoteStart(doubleQuoted, operand)) return quoted();
		if (processStart(doubleQuoted) || ch === '`' || (ch === '$' && next === '(')) {
			const part = substitution();
			return expansions ? part : literal(start, source.slice(start, index));
		}
		if (ch !== '$') return;
		if (next === '{' && !expansions) {
			index += 2;
			word('}');
			if (source[index] !== '}') fail('Unterminated {} expansion');
			index++;
			return literal(start, source.slice(start, index));
		}
		if (expansions && (next === '{' || (next && (isNameStart(next) || isSpecialParameter(next)))))
			return parameter(doubleQuoted);
		return undefined;
	}
	function boundary(doubleQuoted: boolean) {
		const ch = source.charAt(index);
		return (!processStart(doubleQuoted) && isControl(ch)) || (signature && ':,=?'.includes(ch));
	}
	function pattern(ch: string, start: number, doubleQuoted: boolean, arithmetic: boolean) {
		return expansions && !doubleQuoted && !arithmetic &&
			('*?[]{}'.includes(ch) || (ch === '~' && index === start + 1));
	}
	function word(stop?: string | (() => boolean), doubleQuoted = false, arithmetic = false, operand = false): WordNode {
		const start = index;
		const children: WordPartNode[] = [];
		let parentheses = 0;
		while (index < source.length) {
			if (stop) {
				if (!parentheses && (typeof stop === 'string'
					? source.startsWith(stop, index)
					: stop())) break;
			} else if (boundary(doubleQuoted)) break;
			const partStart = index;
			const part = special(doubleQuoted, operand);
			if (Array.isArray(part)) children.push(...part);
			else if (part) children.push(part);
			else {
				const ch = source.charAt(index++);
				if (arithmetic && ch === '(') parentheses++;
				if (arithmetic && ch === ')' && parentheses) parentheses--;
				const isPattern = pattern(ch, start, doubleQuoted, arithmetic);
				const previous = children.at(-1);
				if (previous?.kind === 'literal' && !isPattern && previous.end === partStart) {
					previous.value += ch;
					previous.end = index;
				} else children.push(isPattern ? { kind: 'pattern', ...position(partStart), value: ch } : literal(partStart, ch));
			}
		}
		return { kind: 'word', ...position(start), children, ...wordMetadata(children) };
	}
	if (!hereDocument) return word();
	const children: WordPartNode[] = [];
	function addSubstitution(part: WordPartNode) {
		if (part.kind === 'commandSubstitution' ||
			(part.kind === 'parameterExpansion' && part.children.some(child => child.kind === 'word' && child.hasCommandSubstitution)) ||
			(part.kind === 'arithmeticExpansion' && part.body.hasCommandSubstitution) ||
			(part.kind === 'quoted' && wordMetadata(part.children).hasCommandSubstitution)) children.push(part);
	}
	while (index < source.length) {
		expansionStart = index;
		const part = special(true, false, true);
		if (!part) index++;
		else if (Array.isArray(part)) part.forEach(addSubstitution);
		else addSubstitution(part);
	}
	return { kind: 'word', ...position(token.start), children, ...wordMetadata(children) };
}

interface SourceRange {
	start: number;
	end: number;
}

type SourcePosition = Pick<Token<string>, 'start' | 'end' | 'line'>;
type OriginalPosition = (position: SourcePosition, includeLeadingGaps?: boolean) => SourcePosition & { source: string };

function relocate(node: Node & { children?: readonly Node[] }, original: OriginalPosition, restoreRaw = false) {
	const position = original(node, restoreRaw && node.kind === 'heredoc');
	if (restoreRaw && node.kind === 'heredoc') {
		const valueEnd = node.terminator && node.value
			? original({ start: node.start, end: node.end - node.terminator.length, line: node.line }).end
			: node.terminator ? position.start : position.end;
		node.value = position.source.slice(position.start, valueEnd);
		node.terminator = position.source.slice(valueEnd, position.end);
	}
	Object.assign(node, position);
	if (node.children) for (const child of node.children) relocate(child, original, restoreRaw);
}

function hereDocumentInput(body: HereDocumentToken, gaps: SourceRange[]) {
	const { source } = body;
	const first = { index: 0, offset: body.start, line: body.line };
	const locations = [first];
	const chunks: string[] = [];
	let cursor = body.start;
	let length = 0;
	let line = body.line;
	for (const gap of gaps) {
		chunks.push(source.slice(cursor, gap.start));
		length += gap.start - cursor;
		line += source.slice(gap.start, gap.end).split('\n').length - 1;
		locations.push({ index: length, offset: gap.end - length, line });
		cursor = gap.end;
	}
	chunks.push(source.slice(cursor, body.end - body.terminator.length));
	function locate(index: number) {
		return locations[lastOffsetAtOrBefore(locations, index, location => location.index)] ?? first;
	}
	const original: OriginalPosition = (position, includeLeadingGaps = false) => {
		const location = locate(position.start - Number(includeLeadingGaps));
		const start = location.offset + position.start;
		return {
			start,
			end: position.end > position.start ? locate(position.end - 1).offset + position.end : start,
			line: location.line + position.line,
			source,
		};
	};
	return { input: chunks.join(''), original };
}

interface QueuedHereDocument {
	delimiter: string;
	stripTabs: boolean;
	quoted: boolean;
}

interface ParserHereDocument extends QueuedHereDocument {
	redirect: RedirectNode;
}

function hereDocumentDelimiter(word: WordNode, stripTabs: boolean): QueuedHereDocument {
	return {
		delimiter: word.value ?? text(word),
		stripTabs,
		quoted: word.children.some(part => part.kind === 'quoted' || (part.kind === 'escape' && part.value !== '')),
	};
}

function createScanner<Document extends QueuedHereDocument>(
	source: string, context?: ScannerContext, mode: ScannerMode = 'word',
) {
	const { current, eof, tk, matchString, matchUntil, error, skip, backtrack } = ScannerApi({
		source, context,
	});
	const hereDocuments: Document[] = [];
	const words = new WeakMap<Token<string>, WordNode | {
		kind: 'wordWithDiagnostics';
		word: WordNode;
		diagnostics: CompilerError[];
	}>();
	let hasDiagnostics = false;
	let signature = false;
	let delimiter = false;

	function scanWord() {
		const start = tk('word', 0);
		let word: WordNode;
		let diagnostics: CompilerError[] | undefined;
		try {
			word = readShellWord(start, signature, !delimiter, mode, diagnostic => {
				(diagnostics ??= []).push(diagnostic);
			});
		} catch (value) {
			if (!(value instanceof CompilerError)) throw value;
			throw error(value.message, value.position.end - start.start);
		}
		delimiter = false;
		const token = tk('word', word.end - word.start);
		backtrack({ ...token, line: token.line + text(token).split('\n').length - 1 });
		words.set(token, diagnostics ? { kind: 'wordWithDiagnostics', word, diagnostics } : word);
		hasDiagnostics ||= diagnostics !== undefined;
		return token;
	}

	function isProcessSubstitution() {
		return (current() === '<' || current() === '>') && current(1) === '(';
	}

	function next() {
		while (isSpace(current())) skip();
		if (eof()) return tk('eof', 0);
		if (current() === '\n') return tk('newline', 1);
		if (current() === '#') return tk('comment', matchUntil(ch => ch === '\n'));
		if (signature) {
			const rest = matchString('...');
			if (rest) return tk('...', rest);
			if (current() === ':') return tk(':', 1);
			if (current() === ',') return tk(',', 1);
			if (current() === '=') return tk('=', 1);
			if (current() === '?') return tk('?', 1);
		}
		if (isProcessSubstitution()) return scanWord();
		if (current() === '{' && !isControl(current(1))) return scanWord();
		for (const operator of operators) {
			const consumed = matchString(operator);
			if (consumed) {
				delimiter = operator === '<<' || operator === '<<-';
				return tk(operator, consumed);
			}
		}
		return scanWord();
	}

	return {
		next,
		backtrack,
		queueHereDocument(document: Document) {
			hereDocuments.push(document);
		},
		consumeHereDocuments(start: number, line: number,
			onBody?: (body: HereDocumentToken, document: Document, gaps: SourceRange[]) => void) {
			let cursor = start;
			let bodyLine = line + 1;
			const missing: string[] = [];
			const bodies: HereDocumentToken[] = [];
			for (const document of hereDocuments.splice(0)) {
				const bodyStart = cursor;
				const firstLine = bodyLine;
				const gaps: SourceRange[] = [];
				let terminator = '';
				while (cursor < source.length) {
					const lineStart = cursor;
					const gapCount = gaps.length;
					if (document.stripTabs) {
						while (source[cursor] === '\t') cursor++;
						if (onBody && !document.quoted && cursor !== lineStart)
							gaps.push({ start: lineStart, end: cursor });
					}
					let value = '';
					for (;;) {
						const end = source.indexOf('\n', cursor);
						const lineEnd = end < 0 ? source.length : end;
						const chunk = source.slice(cursor, lineEnd);
						let trailing = lineEnd;
						if (mode !== 'highlight' && !document.quoted && end >= 0) {
							while (trailing > cursor && source[trailing - 1] === '\\') trailing--;
						}
						cursor = end < 0 ? lineEnd : end + 1;
						if (end >= 0) bodyLine++;
						if ((lineEnd - trailing) % 2) {
							value += chunk.slice(0, -1);
							if (onBody) gaps.push({ start: end - 1, end: cursor });
						} else {
							value += chunk;
							break;
						}
					}
					if (value.replace(/\r$/, '') === document.delimiter) {
						terminator = source.slice(lineStart, cursor);
						gaps.length = gapCount;
						break;
					}
				}
				if (!terminator)
					missing.push(document.delimiter);
				const body: HereDocumentToken = {
					kind: 'heredoc',
					value: source.slice(bodyStart, cursor - terminator.length),
					terminator,
					start: bodyStart,
					end: cursor,
					line: firstLine,
					source,
				};
				onBody?.(body, document, gaps);
				bodies.push(body);
			}
			backtrack({
				start: cursor,
				end: cursor,
				line: bodyLine,
				source,
			});
			return { missing, bodies };
		},
		word(token: Token<string>) {
			const cached = words.get(token);
			if (!cached) return readShellWord(token, false, true, mode);
			return cached.kind === 'wordWithDiagnostics' ? cached.word : cached;
		},
		diagnostics(token: Token<string>) {
			const cached = hasDiagnostics ? words.get(token) : undefined;
			return cached?.kind === 'wordWithDiagnostics' ? cached.diagnostics : undefined;
		},
		setSignature(value: boolean) {
			signature = value;
		},
	};
}

export function scan(source: string) {
	const { next, backtrack } = createScanner(source);
	return { next, backtrack };
}

interface HereDocumentState {
	pending: boolean | undefined;
}

function takeHereDocument(token: ScannerToken | TokenizerError, state: HereDocumentState, word: (token: Token<string>) => WordNode) {
	if (token.kind === 'word' && state.pending !== undefined) {
		const document = hereDocumentDelimiter(word(token), state.pending);
		state.pending = undefined;
		return document;
	}
	if (token.kind === '<<' || token.kind === '<<-') state.pending = token.kind === '<<-';
	else if (token.kind !== 'comment') state.pending = undefined;
	return undefined;
}

export function highlightHereDocuments(source: string) {
	const documents: { delimiter: string; stripTabs: boolean }[] = [];
	const state: HereDocumentState = { pending: undefined };
	const scanner = createScanner(source, undefined, 'highlight');
	for (const token of tokenize(() => scanner, source)) {
		const document = takeHereDocument(token, state, scanner.word);
		if (document) documents.push({ delimiter: document.delimiter, stripTabs: document.stripTabs });
	}
	return documents;
}

export function scanHighlight(source: string, context?: ScannerContext) {
	const scanner = createScanner(source, context, 'highlight');
	const state: HereDocumentState = { pending: undefined };
	let queued = false;
	let bodies: HereDocumentToken[] = [];
	let bodyIndex = 0;
	function next() {
		const body = bodies[bodyIndex];
		if (body) {
			bodyIndex++;
			return body;
		}
		const token = scanner.next();
		const document = takeHereDocument(token, state, scanner.word);
		if (document) {
			scanner.queueHereDocument(document);
			queued = true;
		}
		if (queued && token.kind === 'newline') {
			bodies = scanner.consumeHereDocuments(token.end, token.line).bodies;
			bodyIndex = 0;
			queued = false;
		}
		return token;
	}
	return { next, backtrack: scanner.backtrack };
}

function isRedirectKind(kind: Kind): kind is RedirectOperator {
	return (
		kind === '>' ||
		kind === '>>' ||
		kind === '<' ||
		kind === '<>' ||
		kind === '>|' ||
		kind === '<<' ||
		kind === '<<-' ||
		kind === '<<<' ||
		kind === '<&' ||
		kind === '>&'
	);
}
const commandEndKinds = new Set<Kind>([
	'eof',
	'comment',
	'newline',
	';',
	'&',
	'|',
	'|&',
	'&&',
	'||',
	')',
	'}',
]);

function createParser(source: string, options: ProgramOptions = {}) {
	let scanner: ReturnType<typeof createScanner<ParserHereDocument>>;
	const api = ParserApi(src => (scanner = createScanner<ParserHereDocument>(src)));
	api.start(source);
	const dialect = options.dialect ?? 'posix';
	const aliases = new Set<string>();
	let hasHereDocuments = false;
	const {
		current,
		next: readNext,
		consume,
		error,
		errors,
		catchAndRecover,
		pushError,
		backtrack,
	} = api;
	function next() {
		const token = current();
		const diagnostics = scanner.diagnostics(token);
		if (diagnostics) for (const diagnostic of diagnostics) pushError(diagnostic);
		const bodies = token.kind === 'newline'
			? reportMissingHereDocuments(token.end, token.line)
			: [];
		readNext();
		return bodies;
	}
	function reportMissingHereDocuments(start: number, line: number) {
		const bodies: HereDocumentNode[] = [];
		const { missing } = scanner.consumeHereDocuments(start, line, (token, document, gaps) => {
			const redirect = document.redirect;
			const body: HereDocumentNode = { ...token, quoted: document.quoted, children: [] };
			if (!document.quoted && /[$`]/.test(body.value)) {
				const { input, original } = hereDocumentInput(token, gaps);
				if (/\$\((?!\()|`/.test(input)) {
					try {
						const word = readShellWord({ kind: 'word', start: 0, end: input.length, line: 0, source: input },
							false, true, 'heredoc', diagnostic =>
								pushError(error(diagnostic.message, original(diagnostic.position))));
						body.children = word.children;
						parseBodies(body.children, input, original);
						for (const part of body.children) relocate(part, original, true);
					} catch (diagnostic) {
						if (!(diagnostic instanceof CompilerError)) throw diagnostic;
						pushError(error(diagnostic.message, original(diagnostic.position)));
					}
				}
			}
			redirect.body = body;
			redirect.children.push(body);
			bodies.push(body);
		});
		for (const delimiter of missing)
			pushError(error(`Unterminated here document "${delimiter}"`, {
				start: source.length,
				end: source.length,
				line: source.split('\n').length - 1,
				source,
			}));
		return bodies;
	}

	function parseBodies(parts: WordPartNode[], inputSource = source, parentPosition?: OriginalPosition) {
		function visit(node: WordPartNode) {
			if (node.kind === 'commandSubstitution' || node.kind === 'processSubstitution') {
				const offset = node.body.start;
				const end = node.body.end;
				const offsets: number[] = [];
				let input = inputSource.slice(offset, end);
				if (node.kind === 'commandSubstitution' && node.backticks) {
					input = '';
					for (let index = offset; index < end; index++) {
						offsets.push(index);
						if (inputSource[index] === '\\' && '$`\\'.includes(inputSource.charAt(index + 1))) index++;
						input += inputSource.charAt(index);
					}
					offsets.push(end);
				}
				const parser = createParser(input, options);
				const root = parser.parse();
				const line = node.body.line;
				function original(position: SourcePosition) {
					const start = offsets[position.start] ?? offset + position.start;
					return {
						start,
						end: offsets[position.end] ?? offset + position.end,
						line: line + position.line,
						source: inputSource,
					};
				}
				relocate(root, original);
				node.body = root;
				node.children = [root];
				for (const diagnostic of parser.errors) {
					const position = original(diagnostic.position);
					pushError(error(diagnostic.message, parentPosition?.(position) ?? position));
				}
			} else if (node.kind === 'quoted') node.children.forEach(visit);
			else if (node.kind === 'parameterExpansion') {
				for (const child of node.children) if (child.kind === 'word') child.children.forEach(visit);
			} else if (node.kind === 'arithmeticExpansion') node.body.children.forEach(visit);
		}
		parts.forEach(visit);
	}
	function parseWord(): WordNode {
		const token = current();
		if (token.kind !== 'word') throw error('Expected shell word', token);
		next();
		const word = scanner.word(token);
		parseBodies(word.children);
		return word;
	}

	function isKeyword(value: string) {
		const token = current();
		return (
			token.kind === 'word' &&
			token.end - token.start === value.length &&
			source.startsWith(value, token.start)
		);
	}

	function consumeKeyword(value: string) {
		const token = current();
		if (!isKeyword(value)) throw error(`Expected "${value}"`, token);
		next();
		return token;
	}

	function consumeLinebreak(hereDocuments?: HereDocumentNode[]) {
		let newline = false;
		while (current().kind === 'newline' || current().kind === 'comment') {
			if (current().kind === 'newline') newline = true;
			const bodies = next();
			if (bodies.length) hereDocuments?.push(...bodies);
		}
		return newline;
	}

	function consumeOperatorLinebreak() {
		if (current().kind !== 'newline' && current().kind !== 'comment') return;
		const hereDocuments: HereDocumentNode[] = [];
		consumeLinebreak(hereDocuments);
		return hereDocuments.length ? hereDocuments : undefined;
	}

	function parseGroup(): GroupNode {
		const opener = current();
		const openerKind = opener.kind;
		const closer = openerKind === '(' ? ')' : '}';
		next();
		const child = parseList();
		const close = catchAndRecover(
			() => consume(closer),
			() => undefined,
		);
		return {
			...opener,
			kind: 'group',
			opener: openerKind === '(' ? '(' : '{',
			closer,
			children: [child],
			end: close?.end ?? child.end,
		};
	}

	function parseRedirect(io?: WordNode): RedirectNode {
		const operator = current();
		if (!isRedirectKind(operator.kind)) throw error('Expected redirect', operator);
		next();
		const target = parseWord();
		const redirect: RedirectNode = {
			...operator,
			kind: 'redirect',
			operator: operator.kind,
			io,
			target,
			children: io ? [io, target] : [target],
			start: io?.start ?? operator.start,
			end: target.end,
		};
		if (operator.kind === '<<' || operator.kind === '<<-') {
			hasHereDocuments = true;
			scanner.queueHereDocument({ ...hereDocumentDelimiter(target, operator.kind === '<<-'), redirect });
		}
		return redirect;
	}

	function isPortableName(node: WordNode) {
		return portableName.test(text(node));
	}

	function parseType(): TypeNode {
		const token = current();
		if (token.kind !== 'word') throw error('Expected type name', token);
		const name = text(token);
		if (!portableName.test(name))
			throw error('Expected type name', token);
		next();
		return { ...token, kind: 'type', name };
	}

	function isFunctionDefinition() {
		const name = current();
		if (name.kind !== 'word') return false;
		let start = name.end;
		while (isSpace(source.charAt(start))) start++;
		if (source.charAt(start) !== '(') return false;
		const end = source.indexOf(')', start + 1);
		if (end < 0) return false;
		const signature = source.slice(start + 1, end).trim();
		return signature === '' || (dialect === 'ide' && signature.includes(':'));
	}

	function isTypeAlias() {
		return (
			dialect === 'ide' &&
			current().kind === 'word' &&
			text(current()) === 'type' &&
			/^[ \t]+\S+[ \t]*=/.test(source.slice(current().end))
		);
	}

	function parseTypeAlias(): TypeAliasNode {
		let keyword!: WordNode;
		let name!: WordNode;
		let target!: TypeNode;
		scanner.setSignature(true);
		try {
			keyword = parseWord();
			name = parseWord();
			if (!isPortableName(name)) throw error('Expected type alias name', name);
			consume('=');
			target = parseType();
		} finally {
			scanner.setSignature(false);
		}
		const aliasName = text(name);
		if (aliases.has(aliasName))
			pushError(error(`Duplicate type alias "${aliasName}"`, name));
		else aliases.add(aliasName);
		return {
			...keyword,
			kind: 'typealias',
			name,
			target,
			children: [name, target],
			end: target.end,
		};
	}

	function parseFunctionName() {
		const name = parseWord();
		const functionName = text(name);
		if (
			!(dialect === 'ide'
				? ideCommandName.test(functionName)
				: portableName.test(functionName))
		)
			throw error(
				dialect === 'ide'
					? 'Expected IDE command name'
					: 'Expected portable function name',
				name,
			);
		return name;
	}

	function parseParameter(parameterNames: Set<string>, optionalSeen: boolean) {
		const parameterStart = current();
		const rest = current().kind === '...';
		if (rest) next();
		const name = parseWord();
		if (!isPortableName(name)) throw error('Expected parameter name', name);
		const optional = current().kind === '?';
		if (optional) next();
		if (rest && optional)
			pushError(error('Rest parameter cannot be optional', name));
		if (!optional && !rest && optionalSeen)
			pushError(error('Required parameter cannot follow optional parameter', name));
		consume(':');
		const type = parseType();
		const value = text(name);
		if (parameterNames.has(value))
			pushError(error(`Duplicate parameter "${value}"`, name));
		else parameterNames.add(value);
		return {
			parameter: {
				...name,
				kind: 'parameter',
				start: parameterStart.start,
				name,
				type,
				optional,
				rest,
				children: [name, type],
				end: type.end,
			} satisfies ParameterNode,
			optionalSeen: optionalSeen || optional,
		};
	}

	function parseFunctionSignature() {
		const parameters: ParameterNode[] = [];
		let returnType: TypeNode | undefined;
		scanner.setSignature(true);
		try {
			consume('(');
			const parameterNames = new Set<string>();
			let optionalSeen = false;
			while (current().kind !== ')') {
				const parsed = parseParameter(parameterNames, optionalSeen);
				parameters.push(parsed.parameter);
				optionalSeen = parsed.optionalSeen;
				if (current().kind !== ',') break;
				if (parsed.parameter.rest)
					pushError(error('Rest parameter must be last', parsed.parameter.name));
				next();
			}
			const close = consume(')');
			if (current().kind === ':') {
				next();
				returnType = parseType();
			}
			return { parameters, returnType, end: returnType?.end ?? close.end };
		} finally {
			scanner.setSignature(false);
		}
	}

	function parseFunctionBody() {
		if (current().kind === '(' || current().kind === '{') return parseGroup();
		if (current().kind === 'newline' || current().kind === 'comment') {
			const boundary = current();
			consumeLinebreak();
			if (current().kind === '(' || current().kind === '{') return parseGroup();
			if (dialect === 'ide') {
				backtrack(boundary);
				return;
			}
		}
		if (
			dialect === 'ide' &&
			['eof', ';', '&', ')', '}'].includes(current().kind)
		)
			return;
		throw error('Expected function body', current());
	}

	function parseRedirects() {
		const redirects: RedirectNode[] = [];
		while (true) {
			if (isRedirectKind(current().kind)) {
				redirects.push(parseRedirect());
				continue;
			}
			if (current().kind !== 'word' || !/^\d+$/.test(text(current()))) break;
			const token = current();
			const io = parseWord();
			if (!isRedirectKind(current().kind) || io.end !== current().start) {
				backtrack(token);
				break;
			}
			redirects.push(parseRedirect(io));
		}
		return redirects;
	}

	function parseFunction(): FunctionNode {
		const name = parseFunctionName();
		const { parameters, returnType, end } = parseFunctionSignature();
		const body = parseFunctionBody();
		const redirects = body ? parseRedirects() : [];
		return {
			...name,
			kind: 'function',
			name,
			parameters,
			returnType,
			body,
			redirects,
			children: [
				name,
				...parameters,
				...(returnType ? [returnType] : []),
				...(body ? [body] : []),
				...redirects,
			],
			end: redirects.at(-1)?.end ?? body?.end ?? end,
		};
	}

	function parseFor(): ForNode {
		const keyword = consumeKeyword('for');
		const variable = parseWord();
		if (!isPortableName(variable))
			throw error('Expected portable loop variable', variable);
		const hereDocumentsBeforeIn: HereDocumentNode[] = [];
		const beforeIn = consumeLinebreak(hereDocumentsBeforeIn);
		const hasIn = isKeyword('in');
		const words: WordNode[] | undefined = hasIn ? [] : undefined;
		if (words) {
			next();
			while (
				current().kind !== 'eof' &&
				current().kind !== ';' &&
				current().kind !== 'newline' &&
				current().kind !== 'comment'
			)
				words.push(parseWord());
		}
		const hasSemicolon = current().kind === ';';
		if (hasSemicolon) next();
		const hereDocumentsBeforeDo: HereDocumentNode[] = [];
		const beforeDo = consumeLinebreak(hereDocumentsBeforeDo);
		if (!hasSemicolon && !beforeDo && (hasIn || !beforeIn))
			throw error('Expected ";" or newline before "do"', current());
		consumeKeyword('do');
		const body = parseList(['done']);
		if (!body.children.length)
			pushError(error('Expected loop body', current()));
		const done = consumeKeyword('done');
		const redirects = parseRedirects();
		return {
			...keyword,
			kind: 'for',
			variable,
			words,
			...(hereDocumentsBeforeIn.length && { hereDocumentsBeforeIn }),
			...(hereDocumentsBeforeDo.length && { hereDocumentsBeforeDo }),
			body,
			...(redirects.length && { redirects }),
			children: [variable, ...words ?? [], body, ...redirects],
			end: redirects.at(-1)?.end ?? done.end,
		};
	}

	function parseWhile(): WhileNode {
		const keyword = consumeKeyword('while');
		const condition = parseList(['do']);
		if (!condition.children.length)
			pushError(error('Expected loop condition', current()));
		consumeKeyword('do');
		const body = parseList(['done']);
		if (!body.children.length)
			pushError(error('Expected loop body', current()));
		const done = consumeKeyword('done');
		const redirects = parseRedirects();
		return {
			...keyword,
			kind: 'while',
			condition,
			body,
			redirects,
			children: [condition, body, ...redirects],
			end: redirects.at(-1)?.end ?? done.end,
		};
	}

	function parseIf(keyword: 'if' | 'elif' = 'if'): IfNode {
		const first = consumeKeyword(keyword);
		const condition = parseList(['then']);
		if (!condition.children.length)
			pushError(error('Expected conditional condition', current()));
		consumeKeyword('then');
		const body = parseList(['elif', 'else', 'fi']);
		if (!body.children.length)
			pushError(error('Expected conditional body', current()));
		let alternate: IfNode | ListNode | undefined;
		let end: number;
		if (isKeyword('elif')) {
			alternate = parseIf('elif');
			end = alternate.end;
		} else {
			if (isKeyword('else')) {
				next();
				alternate = parseList(['fi']);
				if (!alternate.children.length)
					pushError(error('Expected conditional body', current()));
			}
			end = consumeKeyword('fi').end;
		}
		const redirects = keyword === 'if' ? parseRedirects() : [];
		return {
			...first,
			kind: 'if',
			condition,
			body,
			alternate,
			redirects,
			children: [condition, body, ...alternate ? [alternate] : [], ...redirects],
			end: redirects.at(-1)?.end ?? end,
		};
	}

	function parseCommand(): CommandNode {
		const first = current();
		const parts: TermNode[] = [];
		const redirects: RedirectNode[] = [];
		const children: (TermNode | RedirectNode)[] = [];
		let end = first.end;
		while (!commandEndKinds.has(current().kind)) {
			if (isRedirectKind(current().kind)) {
				const previous = parts.at(-1);
				const io =
					previous?.kind === 'word' &&
					previous.end === current().start &&
					/^\d+$/.test(text(previous))
						? previous
						: undefined;
				if (io) {
					parts.pop();
					children.pop();
				}
				const redirect = catchAndRecover(
					() => parseRedirect(io),
					() => undefined,
				);
				if (!redirect) {
					if (io) {
						parts.push(io);
						children.push(io);
						end = io.end;
					}
					break;
				}
				redirects.push(redirect);
				children.push(redirect);
				end = redirect.end;
				continue;
			}
			const part = current().kind === '(' || current().kind === '{'
				? parseGroup()
				: parseWord();
			parts.push(part);
			children.push(part);
			end = part.end;
		}
		if (!parts.length && !redirects.length) throw error('Expected command', first);
		return {
			...first,
			kind: 'command',
			start: first.start,
			end,
			parts,
			redirects,
			children,
		};
	}

	function parsePipe(): Node {
		const parsePipelineCommand = () => {
			if (dialect === 'posix') {
				if (isKeyword('if')) return parseIf();
				if (isKeyword('while')) return parseWhile();
				if (isKeyword('for')) return parseFor();
				if (['then', 'elif', 'else', 'fi', 'do', 'done'].some(isKeyword))
					throw error(`Unexpected "${text(current())}"`, current());
			}
			return isTypeAlias()
				? parseTypeAlias()
				: isFunctionDefinition()
					? parseFunction()
					: parseCommand();
		};
		let left: Node = parsePipelineCommand();
		for (;;) {
			const operator = current();
			if (operator.kind !== '|' && operator.kind !== '|&') break;
			next();
			const hereDocuments = consumeOperatorLinebreak();
			const right = catchAndRecover(
				() => parsePipelineCommand(),
				() => undefined,
			);
			if (!right) break;
			left = {
				...operator,
				kind: '|',
				start: left.start,
				end: right.end,
				children: [left, right],
				...(operator.kind === '|&' && { stderr: true }),
				...(hereDocuments && { hereDocuments }),
			};
		}
		return left;
	}

	function parseLogical(): Node {
		let left = parsePipe();
		while (current().kind === '&&' || current().kind === '||') {
			const operator = current();
			const kind = operator.kind === '&&' ? '&&' : '||';
			next();
			const hereDocuments = consumeOperatorLinebreak();
			const right = catchAndRecover(
				() => parsePipe(),
				() => undefined,
			);
			if (!right) break;
			left = {
				...operator,
				kind,
				start: left.start,
				end: right.end,
				children: [left, right],
				...(hereDocuments && { hereDocuments }),
			};
		}
		return left;
	}

	function validateListSeparator(stopWords: readonly string[]) {
		if (dialect === 'posix' && !commandEndKinds.has(current().kind) && !stopWords.some(isKeyword))
			pushError(error('Expected command separator', current()));
	}

	function parseList(stopWords: readonly string[] = []): ListNode {
		const first = current();
		const children: Node[] = [];
		const separators: ListNode['separators'] = [];
		const hereDocuments: HereDocumentNode[][] = [];
		let leadingHereDocuments: HereDocumentNode[] | undefined;
		while (
			current().kind !== 'eof' &&
			current().kind !== ')' &&
			current().kind !== '}' &&
			!stopWords.some(isKeyword)
		) {
			if (current().kind === 'comment') {
				next();
				continue;
			}
			if (current().kind === 'newline') {
				const bodies = next();
				if (bodies.length) {
					const documents = hereDocuments.at(-1) ?? (leadingHereDocuments ??= []);
					documents.push(...bodies);
				}
				continue;
			}
			const child = catchAndRecover(
				() => parseLogical(),
				() => {
					while (
						current().kind !== 'eof' &&
						current().kind !== ')' &&
						current().kind !== '}' &&
						current().kind !== ';' &&
						current().kind !== '&' &&
						current().kind !== 'newline'
					)
						next();
					return undefined;
				},
			);
			if (child) {
				children.push(child);
				hereDocuments.push([]);
				validateListSeparator(stopWords);
			}
			if (current().kind === 'comment') next();
			const separator = current().kind;
			if (separator === ';' || separator === '&' || separator === 'newline') {
				separators.push(separator);
				const bodies = next();
				if (child && bodies.length)
					hereDocuments[hereDocuments.length - 1] = bodies;
			}
		}
		const last = children.at(-1) ?? first;
		return {
			...first,
			kind: 'list',
			children,
			separators,
			hereDocuments,
			...(leadingHereDocuments && { leadingHereDocuments }),
			start: children[0]?.start ?? first.start,
			end: last.end,
		};
	}

	function parseRoot(): RootNode {
		const list = parseList();
		while (current().kind !== 'eof') {
			const unexpected = current();
			pushError(error(`Unexpected "${unexpected.kind}"`, unexpected));
			next();
			const recovered = parseList();
			if (recovered.children.length) {
				if (list.children.length) list.separators.push('newline');
				list.children.push(...recovered.children);
				list.separators.push(...recovered.separators);
				list.hereDocuments?.push(...(recovered.hereDocuments ?? []));
				list.end = recovered.end;
			}
		}
		const eof = current();
		reportMissingHereDocuments(eof.end, eof.line);
		const root: RootNode = {
			...eof,
			kind: 'root',
			children: list.children.length ? [list] : [],
			start: 0,
			line: 0,
			end: source.length,
		};
		if (hasHereDocuments) extendHereDocumentSpans(root);
		return root;
	}

	return { parse: parseRoot, errors };
}
function extendHereDocumentSpans(node: Token<string> & { children?: readonly Node[] }): number {
	if (!node.children || node.kind === 'word')
		return node.end;
	for (const child of node.children)
		node.end = Math.max(node.end, extendHereDocumentSpans(child));
	return node.end;
}
function compileList(node: ListNode) {
	const leading = node.leadingHereDocuments?.map(compileNode).join('');
	const commands = node.children
		.map((child, index) => {
			const separator = node.separators[index];
			const documents = node.hereDocuments?.[index]?.map(compileNode).join('') ?? '';
			return `${compileNode(child)}${
				separator === 'newline' ? '\n' : separator ? ` ${separator}${documents ? '\n' : ' '}` : ''
			}${documents}`;
		})
		.join('');
	const output = node.hereDocuments?.at(-1)?.length ? commands : commands.trimEnd();
	return leading ? `\n${leading}${output}` : output;
}

function compileTerminatedList(list: ListNode) {
	const output = compileList(list);
	if (output.endsWith('\n')) return output;
	if (list.separators.at(-1) === 'newline') return `${output}\n`;
	return `${output}${/[;&\n]$/.test(output) ? '' : ' ;'}`;
}

function compileRedirects(redirects: readonly RedirectNode[] = []) {
	return redirects.map(redirect => ` ${compileNode(redirect)}`).join('');
}

function compileForHeader(node: ForNode): string {
	const words = node.words?.map(word => compileNode(word)).join(' ');
	const beforeIn = node.hereDocumentsBeforeIn
		? '\n' + node.hereDocumentsBeforeIn.map(compileNode).join('')
		: node.words ? ' ' : '';
	const header = `for ${compileNode(node.variable)}${beforeIn}${
		node.words ? `in${words ? ` ${words}` : ''}` : ''
	}`;
	if (node.hereDocumentsBeforeDo)
		return `${header};\n${node.hereDocumentsBeforeDo.map(compileNode).join('')}`;
	return !node.words && node.hereDocumentsBeforeIn ? header : `${header}; `;
}

function compileNode(node: Node): string {
	switch (node.kind) {
		case 'root':
			return node.children.map(compileNode).join('\n');
		case 'list':
			return compileList(node);
		case 'literal':
		case 'escape':
		case 'pattern':
		case 'quoted':
		case 'parameterExpansion':
		case 'commandSubstitution':
		case 'arithmeticExpansion':
		case 'processSubstitution':
		case 'word':
			return text(node);
		case 'heredoc':
			return node.value + node.terminator;
		case 'group': {
			const body = compileNode(node.children[0]);
			return node.opener === '('
				? `(${body})`
				: `{ ${body}${/[;&\n]$/.test(body) ? '' : ' ;'} }`;
		}
		case 'command':
			return [...node.parts.map(compileNode), ...node.redirects.map(compileNode)].join(' ');
		case 'function':
			if (node.parameters.length || node.returnType)
				throw new Error('Cannot emit typed function as POSIX shell');
			if (!node.body)
				throw new Error('Cannot emit IDE declaration as POSIX shell');
			return `${compileNode(node.name)}() ${compileNode(node.body)}${compileRedirects(node.redirects)}`;
		case 'for':
			return `${compileForHeader(node)}do ${compileTerminatedList(node.body)} done${compileRedirects(node.redirects)}`;
		case 'while':
			return `while ${compileTerminatedList(node.condition)} do ${compileTerminatedList(node.body)} done${compileRedirects(node.redirects)}`;
		case 'if': {
			const alternate = node.alternate?.kind === 'if'
				? ` el${compileNode(node.alternate)}`
				: `${node.alternate ? ` else ${compileTerminatedList(node.alternate)}` : ''} fi`;
			return `if ${compileTerminatedList(node.condition)} then ${compileTerminatedList(node.body)}${alternate}${compileRedirects(node.redirects)}`;
		}
		case 'redirect':
			return `${node.io ? compileNode(node.io) : ''}${node.operator} ${compileNode(node.target)}`;
		case 'type':
		case 'parameter':
		case 'typealias':
			throw new Error('Cannot emit IDE declaration as POSIX shell');
		case '|':
		case '&&':
		case '||': {
			const linebreak = node.hereDocuments ? '\n' + node.hereDocuments.map(compileNode).join('') : ' ';
			const operator = node.kind === '|' && node.stderr ? '|&' : node.kind;
			return `${compileNode(node.children[0])} ${operator}${linebreak}${compileNode(node.children[1])}`;
		}
	}
}

const irRedirectOperators: Record<RedirectOperator, IrRedirectOperator> = {
	'>': IrRedirectOperator.Write,
	'>>': IrRedirectOperator.Append,
	'<': IrRedirectOperator.Read,
	'<>': IrRedirectOperator.ReadWrite,
	'>|': IrRedirectOperator.Clobber,
	'<<': IrRedirectOperator.HereDocument,
	'<<-': IrRedirectOperator.HereDocumentStrip,
	'<<<': IrRedirectOperator.HereString,
	'<&': IrRedirectOperator.DuplicateInput,
	'>&': IrRedirectOperator.DuplicateOutput,
};

const irSeparators: Record<ListNode['separators'][number], IrSeparator> = {
	';': IrSeparator.Semicolon,
	'&': IrSeparator.Background,
	newline: IrSeparator.Newline,
};

function wordValue(node: WordNode) {
	return node.value ?? text(node);
}

function lowerWord(node: WordNode, structured = false): IrWordNode {
	let flags = 0;
	if (node.hasParameterExpansion) flags |= IrWordFlags.ParameterExpansion;
	if (node.hasCommandSubstitution) flags |= IrWordFlags.CommandSubstitution;
	if (node.hasBackticks) flags |= IrWordFlags.Backticks;
	if (node.hasNonliteralConstruct && !flags) flags = IrWordFlags.Other;
	const value = node.literal ? wordValue(node) : text(node);
	return flags || structured ? [IrKind.Word, value, flags, node.children.map(lowerWordPart)] : [IrKind.Word, value];
}

function lowerWordPart(node: WordPartNode): IrWordPart {
	const body = (root: RootNode) => {
		const list = root.children[0];
		if (!list) return null;
		if (list.kind !== 'list') throw new Error('Expected substitution command list');
		return lowerList(list);
	};
	switch (node.kind) {
		case 'literal': return [IrKind.Literal, node.value];
		case 'escape': return [IrKind.Escape, node.value];
		case 'pattern': return [IrKind.Pattern, node.value];
		case 'quoted': return [IrKind.Quoted, node.quote, node.children.map(lowerWordPart)];
		case 'parameterExpansion': {
			const operand = node.operand ? lowerWord(node.operand, true) : null;
			if (isReplacementOperator(node.operator))
				return [IrKind.ParameterExpansion, node.name.value, node.operator, operand, node.replacement ? lowerWord(node.replacement, true) : null];
			const part: IrWordPart = [IrKind.ParameterExpansion, node.name.value, node.operator, operand];
			if (node.indirect) part.push(node.indirect);
			return part;
		}
		case 'commandSubstitution': return [IrKind.CommandSubstitution, node.backticks, body(node.body)];
		case 'arithmeticExpansion': return [IrKind.ArithmeticExpansion, lowerWord(node.body, true)];
		case 'processSubstitution': return [IrKind.ProcessSubstitution, node.operator, body(node.body)];
	}
}

function lowerRedirect(node: RedirectNode): IrRedirectNode {
	const operator = irRedirectOperators[node.operator];
	const target = lowerWord(node.target);
	if (node.body !== undefined)
		return [IrKind.Redirect, operator, target, node.io && lowerWord(node.io), node.body.value];
	return node.io
		? [IrKind.Redirect, operator, target, lowerWord(node.io)]
		: [IrKind.Redirect, operator, target];
}

function lowerList(node: ListNode): IrListNode {
	return [
		IrKind.List,
		node.separators.map(separator => irSeparators[separator]),
		...node.children.map(lowerNode),
	];
}

function lowerGroup(node: GroupNode): IrGroupNode {
	const child = node.children[0];
	if (child.kind !== 'list') throw new Error('Expected command list');
	return [
		IrKind.Group,
		node.opener === '(' ? IrGroupOpener.Parenthesis : IrGroupOpener.Brace,
		lowerList(child),
	];
}

function lowerParameter(node: ParameterNode): IrParameterNode {
	const flags =
		(node.optional ? IrParameterFlags.Optional : 0) |
		(node.rest ? IrParameterFlags.Rest : 0);
	const value = wordValue(node.name);
	return flags
		? [IrKind.Parameter, value, node.type.name, flags]
		: [IrKind.Parameter, value, node.type.name];
}

function lowerIf(node: IfNode): IrIfNode {
	return [
		IrKind.If,
		lowerList(node.condition),
		lowerList(node.body),
		node.alternate?.kind === 'if'
			? lowerIf(node.alternate)
			: node.alternate ? lowerList(node.alternate) : null,
		...node.redirects.map(lowerRedirect),
	];
}

function lowerNode(node: Node): IrNode {
	switch (node.kind) {
		case 'literal':
		case 'escape':
		case 'pattern':
		case 'quoted':
		case 'parameterExpansion':
		case 'commandSubstitution':
		case 'arithmeticExpansion':
		case 'processSubstitution':
			return lowerWordPart(node);
		case 'word':
			return lowerWord(node);
		case 'heredoc':
			throw new Error('Cannot lower a standalone here document');
		case 'redirect':
			return lowerRedirect(node);
		case 'command':
			return [
				IrKind.Command,
				...node.children.map(child =>
					child.kind === 'word'
						? lowerWord(child)
						: child.kind === 'group'
							? lowerGroup(child)
							: lowerRedirect(child),
				),
			];
		case 'type':
			return [IrKind.Type, node.name];
		case 'parameter':
			return lowerParameter(node);
		case 'typealias':
			return [
				IrKind.TypeAlias,
				wordValue(node.name),
				node.target.name,
			];
		case 'function':
			return [
				IrKind.Function,
				wordValue(node.name),
				...node.children.slice(1).map(child => {
					switch (child.kind) {
						case 'parameter':
							return lowerParameter(child);
						case 'type':
							return [IrKind.Type, child.name] satisfies IrTypeNode;
						case 'group':
							return lowerGroup(child);
						case 'redirect':
							return lowerRedirect(child);
						case 'word':
							throw new Error('Unexpected function name child');
					}
				}),
			];
		case 'for':
			return [
				IrKind.For,
				lowerWord(node.variable),
				node.words?.map(word => lowerWord(word)) ?? null,
				lowerList(node.body),
				...(node.redirects?.map(lowerRedirect) ?? []),
			];
		case 'while':
			return [
				IrKind.While,
				lowerList(node.condition),
				lowerList(node.body),
				...node.redirects.map(lowerRedirect),
			];
		case 'if':
			return lowerIf(node);
		case 'group':
			return lowerGroup(node);
		case '|': {
			const pipe: IrBinaryNode = [IrKind.Pipe, lowerNode(node.children[0]), lowerNode(node.children[1])];
			if (node.stderr) pipe.push(node.stderr);
			return pipe;
		}
		case '&&':
			return [IrKind.And, lowerNode(node.children[0]), lowerNode(node.children[1])];
		case '||':
			return [IrKind.Or, lowerNode(node.children[0]), lowerNode(node.children[1])];
		case 'list':
			return lowerList(node);
		case 'root':
			throw new Error('Cannot lower a nested root');
	}
}

function lowerRoot(root: RootNode): Ir {
	const child = root.children[0];
	if (!child) return [2];
	if (child.kind !== 'list') throw new Error('Expected root command list');
	return [2, lowerList(child)];
}

export function compiler(node: Node) {
	return compileNode(node);
}

export function program(options: ProgramOptions = {}) {
	function parse(src: string) {
		const parser = createParser(src, options);
		const root = parser.parse();
		return { root, errors: parser.errors };
	}

	function compile(src: string) {
		const parsed = parse(src);
		return { output: compiler(parsed.root), ast: parsed.root, errors: parsed.errors };
	}

	function ir(root: RootNode) {
		return lowerRoot(root);
	}

	return { parse, compile, ir };
}
