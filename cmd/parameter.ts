const replacementOperators = ['//', '/#', '/%', '/'] as const;
const parameterOperators = [':-', ':=', ':?', ':+', '%%', '##', '-', '=', '?', '+', '%', '#', ...replacementOperators] as const;

export type ReplacementOperator = (typeof replacementOperators)[number];
export type ParameterOperator = '' | (typeof parameterOperators)[number];

export const isNameStart = (ch: string) => /[A-Za-z_]/.test(ch);
export const isSpecialParameter = (ch: string) => '@*#?$!-0123456789'.includes(ch);
export const doubleQuotedEscape = (ch: string, hereDocument = false) => (hereDocument ? '$`\\\n' : '$`"\\\n').includes(ch);

export function isReplacementOperator(operator: ParameterOperator): operator is ReplacementOperator {
	return operator.startsWith('/');
}

export function parameterOperandDoubleQuoted(operator: ParameterOperator, doubleQuoted: boolean) {
	return doubleQuoted && !isReplacementOperator(operator) && !['#', '##', '%', '%%'].includes(operator);
}

function parameterName(source: string, index: number, braced: boolean) {
	const invalid = (error: string) => ({ error, end: index } as const);
	if (isNameStart(source.charAt(index))) {
		while (/\w/.test(source.charAt(index))) index++;
		if (braced && source[index] === '[') {
			const subscript = /^(?:\d+|[A-Za-z_]\w*|[@*])\]/.exec(source.slice(index + 1));
			if (!subscript) return invalid('Expected static array subscript followed by "]"');
			index += subscript[0].length + 1;
		}
	} else if (/\d/.test(source.charAt(index))) {
		index++;
		if (braced) while (/\d/.test(source.charAt(index))) index++;
	} else if (source[index] && isSpecialParameter(source.charAt(index))) index++;
	else return invalid('Expected parameter name');

	return index;
}

export function parameterHeader(source: string, start: number) {
	let index = start + 1;
	const braced = source[index] === '{';
	if (braced) index++;
	const next = source.charAt(index + 1);
	const indirect = braced && source[index] === '!' && isNameStart(next);
	const length = braced && source[index] === '#' && (isNameStart(next) || /\d/.test(next) ||
		(isSpecialParameter(next) && source[index + 2] === '}'));
	if (indirect || length) index++;
	const nameStart = index;
	const invalid = (error: string) => ({ error, end: index } as const);
	const name = parameterName(source, index, braced && !indirect);
	if (typeof name !== 'number') return name;
	index = name;

	const nameEnd = index;
	let operator: ParameterOperator = length ? '#' : '';
	if (braced && source[index] !== '}') {
		if (length) return invalid('Unexpected operator after parameter length');
		const matched = parameterOperators.find(op => source.startsWith(op, index));
		if (!matched) return invalid('Expected parameter expansion operator');
		if (indirect && matched !== ':-') return invalid('Unsupported indirect parameter expansion operator');
		operator = matched;
		index += operator.length;
	}
	return { error: undefined, end: index, nameStart, nameEnd, operator, braced, indirect };
}
