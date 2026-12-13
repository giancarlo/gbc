import { highlight as createHighlight, type HighlightToken } from './highlight.js';
import { childNodes, type TokenizerError } from '@cxl/gbc.sdk';
import { TestApi, spec } from '@cxl/spec';
import {
	compiler,
	each,
	findNodeAtIndex,
	IrKind,
	IrRedirectOperator,
	IrSeparator,
	IrWordFlags,
	keywords,
	program,
	scan,
	type Token,
	tokenize,
	type WordNode,
	type IrWordPart,
	type WordPartNode,
	type Node,
} from './index.js';

const highlight = createHighlight();
//import { ast } from './debug.js';

export default spec('cmd', s => {
	s.test('normalizes error lines before and after checkpoint relocation', (a: TestApi) => {
		const value = 'echo value\n'.repeat(3) + "'unfinished";
		const source = highlightSource(value);
		const expected = drain(highlight.resume({source})).tokens;
		const error = expected.find(isHighlightError);
		a.assert(error);
		a.equal(error.error.position.line, 3);
		const prefix = drain(highlight.resume({source, end: 22}));
		const changed = { ...highlightSource('\n' + value), id: source.id, version: 2 };
		const moved = highlight.rebase(prefix.checkpoint, changed, 1, 1);
		const suffix = drain(highlight.resume({source: changed}, moved)).tokens;
		const movedError = suffix.find(isHighlightError);
		a.assert(movedError);
		a.equal(movedError.error.position.line, 4);
	});
	s.test('retains native context and stable folds across checkpoint windows', a => {
		const value = 'cat <<EOF\nif done\nEOF\nf(\nvalue: string\n) { echo hi; }';
		const source = highlightSource(value);
		const expected = drain(highlight.resume({ source })).tokens;
		const prefix = drain(highlight.resume({ source, end: Math.floor(value.length / 2) }));
		const snapshot = JSON.stringify(prefix.tokens);
		const suffix = drain(highlight.resume({ source }, prefix.checkpoint));
		a.equalValues([...prefix.tokens, ...suffix.tokens], expected);
		a.equalValues(drain(highlight.resume({ source }, prefix.checkpoint)).tokens, suffix.tokens);
		a.equal(JSON.stringify(prefix.tokens), snapshot);
		let result = drain(highlight.resume({ source, end: 0 }));
		const tokens = [...result.tokens];
		for (let end = 1; end <= value.length; end++) {
			result = drain(highlight.resume({ source, end }, result.checkpoint));
			tokens.push(...result.tokens);
		}
		a.equalValues(tokens, expected);
		a.equal(result.checkpoint.committed, value.length);
		a.equal(result.checkpoint.done, true);
	});

	s.test('public highlighting contract', it => {
		it.test('defers unterminated backticks inside double quotes until end of input', (a: TestApi) => {
			const source = highlightSource('"`"\n\\');
			const prefix = drain(highlight.resume({ source, end: 4 }));
			a.equal(prefix.checkpoint.committed, 0);
			a.equalValues(prefix.tokens, []);
			const { tokens } = drain(highlight.resume({ source }, prefix.checkpoint));
			a.equal(tokens.length, 1);
			const error = tokens.find(isHighlightError);
			a.assert(error);
			a.equal(error.error.message, 'Unterminated string');
			a.equalValues([error.start, error.end, error.line], [0, source.length, 0]);
			a.equalValues(tokens, drain(highlight.resume({ source })).tokens);
		});

		it.test('commits after a quoted backtick substitution closes', a => {
			const command = '"`echo "a\nb"`"\n';
			const source = highlightSource(command + 'echo after');
			const inside = drain(highlight.resume({ source, end: command.indexOf('\n') + 1 }));
			a.equal(inside.checkpoint.committed, 0);
			a.equalValues(inside.tokens, []);
			const closed = drain(highlight.resume({ source, end: command.length }, inside.checkpoint));
			a.equal(closed.checkpoint.committed, command.length);
			const suffix = drain(highlight.resume({ source }, closed.checkpoint));
			const tokens = [...closed.tokens, ...suffix.tokens];
			a.equalValues(tokens.filter(isHighlightError), []);
			a.equalValues(tokens, drain(highlight.resume({ source })).tokens);
		});

		it.test('recovers checkpoint boundaries after invalid parameter headers', a => {
			const cases: [command: string, errorEnd: number, message: string, pendingEnd?: number][] = [
				['echo ${name@\n', 11, 'Expected parameter expansion operator'],
				['echo "${name\n', 12, 'Expected parameter expansion operator'],
				['echo "${name" # quote: "\n', 12, 'Expected parameter expansion operator'],
				['echo ${!name# "ignored\n', 12, 'Unsupported indirect parameter expansion operator'],
				['echo "${name{# "two\nlines"\n', 12, 'Expected parameter expansion operator', 20],
				['echo "${name{}# "two\nlines"\n', 12, 'Expected parameter expansion operator', 21],
				['echo "${name@"\nend of quote"\n', 12, 'Expected parameter expansion operator', 15],
			];
			for (const [command, errorEnd, message, pendingEnd] of cases) {
				const source = highlightSource(command + 'echo next\n');
				const full = drain(highlight.resume({ source })).tokens;
				if (pendingEnd !== undefined) {
					const pending = drain(highlight.resume({ source, end: pendingEnd }));
					a.equal(pending.checkpoint.committed, 0);
					a.equalValues(pending.tokens, []);
				}
				const prefix = drain(highlight.resume({ source, end: command.length }));
				a.equal(prefix.checkpoint.committed, command.length);
				a.equalValues(prefix.tokens.filter(isHighlightError).map(({ error }) => {
					const { start, end, line } = error.position;
					return [error.message, start, end, line];
				}), [[message, 5, errorEnd, 0]]);
				const suffix = drain(highlight.resume({ source }, prefix.checkpoint));
				a.equalValues(suffix.tokens.map(({ kind, start, end }) => [kind, start - command.length, end - command.length]),
					[['word', 0, 4], ['word', 5, 9], ['newline', 9, 10]]);
				for (let end = 0; end < source.length; end++) {
					const prefix = drain(highlight.resume({ source, end }));
					const suffix = drain(highlight.resume({ source }, prefix.checkpoint));
					a.equalValues([...prefix.tokens, ...suffix.tokens], full);
				}
			}
		});

		it.test('retains here-document delimiter mode after invalid parameter headers', a => {
			for (const [begin, errorStart, errorEnd] of [
				['cat <<$(echo ${name@', 6, 19],
				['cat <<-<(echo ${name ', 7, 20],
				['cat << >(echo ${name@', 7, 20],
			] as const) {
				const source = highlightSource(begin + '${tag\n}\necho next\n');
				const full = drain(highlight.resume({ source })).tokens;
				a.equalValues(full.filter(isHighlightError).map(({ error }) => {
					const { start, end, line } = error.position;
					return [error.message, start, end, line];
				}), [['Expected parameter expansion operator', errorStart, errorEnd, 0]]);
				for (let end = 0; end < source.length; end++) {
					const prefix = drain(highlight.resume({ source, end }));
					a.equal(prefix.checkpoint.committed, 0);
					a.equalValues(prefix.tokens, []);
					const suffix = drain(highlight.resume({ source }, prefix.checkpoint));
					a.equalValues(suffix.tokens, full);
				}
			}
		});

		it.test('tracks delimiter mode across recovery comments and operators', a => {
			for (const [command, pendingEnd, errors] of [
				['cat <<$(echo ${!name# ignored\n${tag\n}\n', 30,
					[['Unsupported indirect parameter expansion operator', 6, 20, 0]]],
				['cat <<$(echo ${!name# ignored\n${tag <<EOF\n}\n', 30,
					[['Unsupported indirect parameter expansion operator', 6, 20, 0]]],
				['cat <<$(echo ${}${name@\n', 0,
					[['Expected parameter name', 6, 15, 0], ['Expected parameter expansion operator', 16, 22, 0]]],
				['echo $(cat <<\n}${tag\n', 0,
					[['Expected parameter expansion operator', 5, 20, 0]]],
			] satisfies [string, number, (string | number)[][]][]) {
				const source = highlightSource(command + 'echo next\n');
				const prefix = drain(highlight.resume({ source, end: command.length }));
				a.equal(prefix.checkpoint.committed, command.length);
				a.equalValues(prefix.tokens.filter(isHighlightError).map(({ error }) => {
					const { start, end, line } = error.position;
					return [error.message, start, end, line];
				}), errors);
				const full = drain(highlight.resume({ source })).tokens;
				for (let end = 0; end < source.length; end++) {
					const prefix = drain(highlight.resume({ source, end }));
					if (end <= pendingEnd) a.equal(prefix.checkpoint.committed, 0);
					const suffix = drain(highlight.resume({ source }, prefix.checkpoint));
					a.equalValues([...prefix.tokens, ...suffix.tokens], full);
				}
			}
		});

		it.test('keeps parameters literal inside here-document delimiter arithmetic', a => {
			for (const delimiter of ['$(( ${tag\n} ))', '$(( (${tag\n}) ))', '$((1))${tag\n}', '$(((1)))${tag\n}', '$((1) + 2))${tag\n}']) {
				const source = highlightSource('cat <<' + delimiter + '\necho next\n');
				const full = drain(highlight.resume({ source })).tokens;
				a.equalValues(full.map(({ kind }) => kind), ['word', '<<', 'word', 'newline', 'heredoc']);
				for (let end = 0; end < source.length; end++) {
					const prefix = drain(highlight.resume({ source, end }));
					a.equal(prefix.checkpoint.committed, 0);
					a.equalValues(prefix.tokens, []);
					const suffix = drain(highlight.resume({ source }, prefix.checkpoint));
					a.equalValues(suffix.tokens, full);
				}
			}
		});

		it.test('retains delimiter mode at newlines inside command substitutions', a => {
			for (const command of [
				'echo $(cat <<\n${tag\n}\n)\n',
				'echo $(cat << # delimiter\n${tag\n}\n)\n',
				'echo $(cat <<-# delimiter\n${tag\n}\n)\n',
				'echo $(cat <<\n$${tag:-hello ${name@\n}}\n)\n',
			]) {
				const source = highlightSource(command + 'echo next\n');
				const full = drain(highlight.resume({ source })).tokens;
				a.equalValues(full.map(({ kind }) => kind), ['word', 'word', 'newline', 'word', 'word', 'newline']);
				for (let end = 0; end < source.length; end++) {
					const prefix = drain(highlight.resume({ source, end }));
					if (end < command.length) a.equal(prefix.checkpoint.committed, 0);
					const suffix = drain(highlight.resume({ source }, prefix.checkpoint));
					a.equalValues([...prefix.tokens, ...suffix.tokens], full);
				}
			}
		});

		it.test('keeps a delimiter pending across a comment adjacent to <<-', a => {
			const command = 'cat <<-# comment\n${tag\n}\n';
			const source = highlightSource(command + 'echo next\n');
			const full = drain(highlight.resume({ source })).tokens;
			a.equalValues(full.map(({ kind }) => kind),
				['word', '<<-', 'comment', 'newline', 'word', 'newline', 'word', 'word', 'newline']);
			for (let end = 0; end < source.length; end++) {
				const prefix = drain(highlight.resume({ source, end }));
				a.equal(prefix.checkpoint.committed, end < command.length ? 0 : command.length);
				const suffix = drain(highlight.resume({ source }, prefix.checkpoint));
				a.equalValues([...prefix.tokens, ...suffix.tokens], full);
			}
		});

		it.test('keeps checkpoint boundaries consistent with quoted parameter operands', a => {
			for (const expansion of [
				"${name#'`'}", "${name##'`'}", '${name%`echo "a\nb"`}', "${name/'`'/x}", '${name:-\'`echo "a\nb"`\'}',
				"${name#<(printf %s prefix # don't add a newline\n)}",
				"${name#<(echo ># comment\n(echo a)# don't\n)}",
				"${name#<({ echo ok; }# don't parse this\n)}",
				'${name#<(printf %s prefix}#suffix)}',
				"${name#<(cat <<EOF\nit's body text\nEOF\n)}",
				'${name#<(cat <<EOF && (\nhello\nEOF\necho ok\n)\n)}',
				"${name#<((cat <<EOF)\nit's body text\nEOF\n)}",
				"${name#<(cat <<OUTER && echo $(cat <<INNER\ninner\nINNER\n)\nit's outer text\nOUTER\n)}",
				'${name#<(echo $((1 << 8\n)))}',
				'${name#<(echo $(((1 << 8\n) + 1)))}',
				"${name#<(echo $(cat <<EOF\nit's body text\nEOF\n))}",
				'${dir:-C:\\}', '${name#<(printf %s $(echo prefix)#suffix)}', "${value/a/$\\\n'it\\'s'}",
				'$${name#\'`echo \'}"\ntext\'`', "$$${name#'`'}", '${name#<(printf %s ${fallback:-tag #1})}',
				"${value/a/${fallback:-$\\\n'it\\'s'}}",
				"${name#$'\\c''}",
				"${name/a/$'\\c\\\\'}",
				'${x:-$(echo `echo hi # )\n`)}',
				'$((`echo 1 # ))\n` + 1))',
				'$((1 + $(echo 2 # `\n)))',
				'$(( ${n#)} + "1 +\n2" ))',
				'$(( ${n#))} + "1 +\n2" ))',
				"${text/a/$(( ${n#$\\\n'it\\'s'} + 1 ))}",
				"${text/a/$(( ( $\\\n'it\\'s' ) + 1 ))}",
				'${x:-$${name#foo}',
			]) {
				const command = `echo "${expansion}"\n`;
				const source = highlightSource(command + 'echo "`echo "a\nb"`"\necho after');
				const full = drain(highlight.resume({ source })).tokens;
				a.equalValues(full.filter(isHighlightError), []);
				a.equal(drain(highlight.resume({ source, end: command.length })).checkpoint.committed, command.length);
				for (let end = 0; end < source.length; end++) {
					const prefix = drain(highlight.resume({ source, end }));
					const suffix = drain(highlight.resume({ source }, prefix.checkpoint));
					a.equalValues([...prefix.tokens, ...suffix.tokens], full);
				}
			}
		});

		it.test('treats parameters literally in quoted heredoc delimiters', a => {
			const delimiter = "${name:-'`'}";
			for (const [operator, indent] of [['<<', ''], ['<<-', '\t']]) {
				const document = `cat ${operator}"${delimiter}"\n${indent}hello\n${indent}${delimiter}\n`;
				for (const command of [document, `echo "$(${document})"\n`, `value=$(${document})\n`,
					...['$', '<', '>'].map(prefix => `value=\${fallback:-${prefix}(${document})}\n`),
				]) {
					const source = highlightSource(command + 'echo next');
					const prefix = drain(highlight.resume({ source, end: command.length }));
					a.equal(prefix.checkpoint.committed, command.length);
					if (command === document) a.equal(prefix.tokens.find(token => token.kind === 'heredoc')?.end, command.length);
					const suffix = drain(highlight.resume({ source }, prefix.checkpoint));
					const tokens = [...prefix.tokens, ...suffix.tokens];
					a.equalValues(tokens.filter(isHighlightError), []);
					a.equalValues(tokens, drain(highlight.resume({ source })).tokens);
				}
			}
		});

		it.test('keeps command substitution boundaries in unquoted assignments', a => {
			for (const command of [
				'value=$(echo hi # "use ` for command substitution"\n)\n', 'value=$(cat <<EOF\n"`"\nEOF\n)\n',
				'value=${fallback:-`echo ok # $(\n`}\n', 'value=${fallback:-PID=$$(worker #1)}\n',
			]) {
				const source = highlightSource(command + 'echo next');
				const prefix = drain(highlight.resume({ source, end: command.length }));
				a.equal(prefix.checkpoint.committed, command.length);
				const suffix = drain(highlight.resume({ source }, prefix.checkpoint));
				const tokens = [...prefix.tokens, ...suffix.tokens];
				a.equalValues(tokens.filter(isHighlightError), []);
				a.equalValues(tokens, drain(highlight.resume({ source })).tokens);
			}
		});

		it.test('marks fold boundaries without folding literal delimiters', a => {
			const cases: [string, [string, number, number][]][] = [
				[
					'if echo x; then for x in a; do (echo x); done; fi',
					[
						['if', 1, 0],
						['for', 1, 0],
						['(', 1, 0],
						[')', 0, 1],
						['done', 0, 1],
						['fi', 0, 1],
					],
				],
				['echo if for do done fi; echo "{ }"; # if\n{ echo x; }', [['{', 1, 0], ['}', 0, 1]]],
				['if echo x; then\necho "a\nb"', [['if', 1, 0], ['"a\nb"', 1, 1]]],
				['2>fi if true; then true; fi', [['if', 1, 0], ['fi', 0, 1]]],
				['2<<<fi if true; then true; fi', [['if', 1, 0], ['fi', 0, 1]]],
				['echo ok |& if true; then cat; fi', [['if', 1, 0], ['fi', 0, 1]]],
				['demo() {\necho x\n}', [['{', 1, 0], ['}', 0, 1]]],
				['(\necho first\necho second\n)', [['(', 1, 0], [')', 0, 1]]],
				['demo() (\n(echo inner)\n)', [['(', 1, 0], ['(', 1, 0], [')', 0, 1], [')', 0, 1]]],
				['demo(value: string) { (echo inner); }', [['{', 1, 0], ['(', 1, 0], [')', 0, 1], ['}', 0, 1]]],
				['demo(\nvalue: string\n) (echo inner)', [['(', 1, 0], [')', 0, 1]]],
				['demo(... values: string) (echo inner)', [['(', 1, 0], [')', 0, 1]]],
				['demo(value?: string) (echo inner)', [['(', 1, 0], [')', 0, 1]]],
				['echo (echo value: text)', [['(', 1, 0], [')', 0, 1]]],
				['echo value (echo inner)', [['(', 1, 0], [')', 0, 1]]],
				['(echo inner', [['(', 1, 0]]],
				['demo(', []],
				['cat <<EOF\nif for fi done\nEOF\n(echo after)', [['if for fi done\nEOF\n', 1, 1], ['(', 1, 0], [')', 0, 1]]],
				["cat <<'FIRST' <<-SECOND\nif for\nFIRST\n\tfi done\n\tSECOND\n{ echo after; }", [['if for\nFIRST\n', 1, 1], ['\tfi done\n\tSECOND\n', 1, 1], ['{', 1, 0], ['}', 0, 1]]],
				['cat <<EOF\nif for\n', [['if for\n', 1, 1]]],
			];
			for (const [source, expected] of cases) {
				const tokens = [...highlight.resume({ source: highlightSource(source) })];
				a.equalValues(
					tokens.filter(token => token.foldStart || token.foldEnd)
						.map(token => [source.slice(token.start, token.end), token.foldStart, token.foldEnd]),
					expected,
				);
				const iterator = highlight.resume({ source: highlightSource(source) });
				const first = iterator.next();
				if (!first.done) {
					const snapshot = { ...first.value };
					const other = highlight.resume({ source: highlightSource(source) });
					other.next();
					a.equalValues([first.value, ...iterator], tokens);
					a.equalValues(first.value, snapshot);
					a.equalValues([...other], tokens.slice(1));
				}
				a.equalValues([...highlight.resume({ source: highlightSource(source) })], tokens);
			}
		});
		it.test('preserves heredoc literals, positions, and resumes commands', (a: TestApi) => {
			for (const [delimiter, end] of [
				['EOF', 'EOF'],
				["'EOF'", 'EOF'],
				['"EOF"', 'EOF'],
				['E"O"F', 'EOF'],
				['\\EOF', 'EOF'],
				["$'EOF'", 'EOF'],
				['E*OF', 'E*OF'],
				['$EOF', '$EOF'],
				['"$\'EOF\'"', "$'EOF'"],
			] as const) {
				const source = `cat <<${delimiter}\nif (for) { done; }\n${end}\nif true; then true; fi`;
				const tokens: HighlightToken[] = [...highlight.resume({ source: highlightSource(source) })];
				const body = tokens.find(token => token.kind === 'heredoc');
				a.assert(body, 'Expected heredoc token');
				a.equal(body.highlight, 'string');
				a.equal(source.slice(body.start, body.end), `if (for) { done; }\n${end}\n`);
				a.equal(body.line, 1);
				a.equal(body.source, source);
				a.equalValues(tokens.filter(token => token.highlight === 'keyword').map(token => [source.slice(token.start, token.end), token.line]), [['if', 3], ['then', 3], ['fi', 3]]);
			}
		});
		it.test('resolves heredoc languages while preserving delimiters and positions', a => {
			const names: string[] = [];
			const embedded = createHighlight({ resolveLanguage: name => { names.push(name); return name === 'cmd' ? highlight : undefined; } });
			for (const delimiter of ['CMD', "'CMD'", '"CMD"', 'C"M"D', '\\CMD']) {
				const value = `echo before\ncat <<${delimiter}\nif true; then echo 42; fi\nCMD\necho after`;
				const tokens = [...embedded.resume({ source: highlightSource(value) })];
				a.equalValues(tokens.filter(token => token.highlight === 'keyword').map(token => value.slice(token.start, token.end)), ['if', 'then', 'fi']);
				a.equalValues(tokens.filter(token => token.kind === 'heredoc').map(token => value.slice(token.start, token.end)), ['CMD\n']);
				for (const token of tokens) {
					a.equal(token.source, value);
					a.equal(token.line, value.slice(0, token.start).split('\n').length - 1);
				}
			}
			a.equalValues(names, ['cmd', 'cmd', 'cmd', 'cmd', 'cmd']);
		});
		it.test('keeps unknown heredocs and ordinary words unchanged', a => {
			const names: string[] = [];
			const embedded = createHighlight({ resolveLanguage: name => { names.push(name); return undefined; } });
			const value = 'echo CMD "<<CMD"; cat <<UNKNOWN\nif true\nUNKNOWN\necho after';
			a.equalValues([...embedded.resume({ source: highlightSource(value) })], [...highlight.resume({ source: highlightSource(value) })]);
			a.equalValues(names, ['unknown']);
		});
		it.test('resolves multiple bodies independently and preserves tab offsets', a => {
			const names: string[] = [];
			const embedded = createHighlight({ resolveLanguage: name => { names.push(name); return name === 'cmd' ? highlight : undefined; } });
			const value = "cat <<UNKNOWN <<-'CMD'\nif literal\nUNKNOWN\n\techo 42\n\tCMD\necho 7";
			const tokens = [...embedded.resume({ source: highlightSource(value) })];
			a.equalValues(names, ['unknown', 'cmd']);
			a.equalValues(tokens.filter(token => token.highlight === 'number').map(token => [value.slice(token.start, token.end), token.line]), [['42', 3], ['7', 5]]);
			a.equalValues(tokens.filter(token => token.kind === 'heredoc').map(token => value.slice(token.start, token.end)), ['if literal\nUNKNOWN\n', '\tCMD\n']);
		});
		it.test('preserves embedded heredocs at every checkpoint boundary', a => {
			const embedded = createHighlight({ resolveLanguage: name => name === 'cmd' ? highlight : undefined });
			for (const value of [
				'cat <<CMD\nif true; then echo 42; fi\nCMD\necho after',
				"cat <<'CMD' <<-CMD\nif true\nCMD\n\tthen echo 42; fi\n\tCMD\necho after",
				'cat <<CMD\nif true; then echo 42',
				'cat <<CMD\nCMD',
				'cat <<CMD\n',
				'cat <<CMD\r\nif true; then echo 42; fi\r\nCMD\r\necho after',
				'cat <<CMD\ncontinued\\\nCMD\nif true; then echo body; fi\nCMD\necho after',
				'echo $(cat <<EOF\ncontinued\\\nEOF\n)\nEOF\n)\n',
			]) {
				const source = highlightSource(value);
				const expected = drain(embedded.resume({ source })).tokens;
				for (let end = 0; end < value.length; end++) {
					const prefix = drain(embedded.resume({ source, end }));
					const saved = JSON.stringify(prefix.tokens);
					const suffix = drain(embedded.resume({ source }, prefix.checkpoint));
					a.equalValues([...prefix.tokens, ...suffix.tokens], expected);
					a.equalValues(drain(embedded.resume({ source }, prefix.checkpoint)).tokens, suffix.tokens);
					a.equal(JSON.stringify(prefix.tokens), saved);
				}
				a.equal(expected.reduce((folds, token) => folds + token.foldStart - token.foldEnd, 0), 0);
			}
		});
		it.test('relocates embedded diagnostics and contains child folds', (a: TestApi) => {
			const embedded = createHighlight({ resolveLanguage: () => highlight });
			const value = "echo before\ncat <<CMD\nfi\nif true\n'unfinished\nCMD\necho after";
			const source = highlightSource(value);
			const tokens = drain(embedded.resume({ source })).tokens;
			const error = tokens.find(isHighlightError);
			a.assert(error);
			a.equal(error.error.position.start, value.indexOf("'unfinished"));
			a.equal(error.error.position.line, 4);
			a.equal(error.error.position.source, value);
			let folds = 0;
			for (const token of tokens) {
				folds += token.foldStart - token.foldEnd;
				a.assert(folds >= 0);
			}
			a.equal(folds, 0);
			const prefix = drain(embedded.resume({ source, end: value.indexOf('if true') }));
			const changed = { ...highlightSource('\n' + value), id: source.id, version: 2 };
			const moved = embedded.rebase(prefix.checkpoint, changed, 1, 1);
			const suffix = drain(embedded.resume({ source: changed }, moved)).tokens;
			a.equalValues(suffix, drain(embedded.resume({ source: changed })).tokens.filter(token => token.start >= prefix.checkpoint.committed + 1));
		});
		it.test('normalizes categories and omits EOF', a => {
			a.equalValues(
				[...highlight.resume({ source: highlightSource('if echo "hi"; then echo 42; fi') })].map(token => token.highlight),
				['keyword', 'identifier', 'string', 'punctuation', 'keyword', 'identifier', 'number', 'punctuation', 'keyword'],
			);
			a.equalValues([...highlight.resume({ source: highlightSource('') })], []);
		});
		it.test('preserves original source positions and independent calls', a => {
			const source = 'first\nsecond';
			const tokens = [...highlight.resume({ source: highlightSource(source) })];
			a.equalValues(
				tokens
					.filter(token => token.highlight === 'identifier' || token.highlight === 'text')
					.map(token => [source.slice(token.start, token.end), token.line]),
				 [['first', 0], ['\n', 0], ['second', 1]],
			);
			a.equal(tokens.every(token => token.source === source), true);
			a.equalValues([...highlight.resume({ source: highlightSource(source) })], tokens);
		});
	});

	s.test('Scanner', (it: TestApi) => {
		function match(
			a: TestApi,
			src: string,
			...expect: Partial<Token<string>>[]
		) {
			const { next } = scan(src);
			let i = 0;
			for (const tk of each(next)) {
				const expected = expect[i++];
				a.assert(expected, 'Expected token');
				a.equalValues(
					{
						kind: tk.kind,
						start: tk.start,
						end: tk.end,
					},
					{
						kind: expected.kind,
						start: expected.start,
						end: expected.end,
					},
				);
			}
		}

		function kinds(src: string) {
			const { next } = scan(src);
			const result: string[] = [];
			for (const tk of each(next)) result.push(tk.kind);
			return result;
		}

		function word(src: string) {
			const root = program().parse(src).root;
			const list = root.children[0];
			it.assert(list?.kind === 'list', 'Expected command list');
			const command = list.children[0];
			it.assert(command?.kind === 'command', 'Expected command');
			const result = command.parts[0];
			it.assert(result?.kind === 'word', 'Expected word');
			return result;
		}

		function parts(word: Pick<WordNode, 'children'>): WordPartNode[] {
			return word.children.flatMap(part => [part, ...(
				part.kind === 'quoted' ? parts(part) :
				part.kind === 'parameterExpansion' && part.operand ? parts(part.operand) :
				part.kind === 'arithmeticExpansion' ? parts(part.body) : []
			)]);
		}

		function metadata(src: string) {
			const {
				kind,
				value,
				literal,
				hasExpansion,
				hasParameterExpansion,
				hasCommandSubstitution,
				hasBackticks,
				hasNonliteralConstruct,
			} = word(src);
			return {
				kind,
				value,
				literal,
				hasExpansion,
				hasParameterExpansion,
				hasCommandSubstitution,
				hasBackticks,
				hasNonliteralConstruct,
			};
		}

		it.should('expose nested word parts through source lookup', a => {
			const source = 'echo "prefix${name:-$(pwd)}suffix"';
			const parsed = program().parse(source);
			a.equalValues(parsed.errors, []);
			a.equal(findNodeAtIndex(parsed.root, source.indexOf('prefix'))?.kind, 'literal');
			a.equal(findNodeAtIndex(parsed.root, source.indexOf('${'))?.kind, 'parameterExpansion');
			a.equal(findNodeAtIndex(parsed.root, source.indexOf('name'))?.kind, 'literal');
			a.equal(findNodeAtIndex(parsed.root, source.indexOf('pwd'))?.kind, 'literal');
			a.equal(program().compile(source).output, source);
		});

		it.should('parse named indirection without changing direct expansions', (a: TestApi) => {
			for (const [expression, name, indirect, fallback] of [
				['${!key}', 'key', true, undefined],
				['${!key:-<unset>}', 'key', true, '<unset>'],
				['${!}', '!', undefined, undefined],
				['${key:-<unset>}', 'key', undefined, '<unset>'],
			] as const) {
				const source = '"' + expression + '"';
				const { ast, errors, output } = program().compile(source);
				a.equalValues(errors, [], source);
				a.equal(output, source);
				const expansion = findNodeAtIndex(ast, 1);
				a.assert(expansion?.kind === 'parameterExpansion', source);
				a.equalValues([expansion.start, expansion.end, expansion.braced], [1, source.length - 1, true]);
				a.equal(expansion.indirect, indirect);
				a.equal(expansion.name.value, name);
				a.equal(source.slice(expansion.name.start, expansion.name.end), name);
				a.equal(expansion.operator, fallback === undefined ? '' : ':-');
				a.equal(expansion.operand?.value, fallback);
				if (expansion.operand)
					a.equal(source.slice(expansion.operand.start, expansion.operand.end), fallback);
				const argument = word(source);
				a.equalValues([argument.literal, argument.value, argument.hasParameterExpansion], [false, undefined, true]);
			}
		});

		it.should('retain nested commands in indirect fallback operands', (a: TestApi) => {
			const source = 'echo first\nprintf "%s" "${!key:-$(printf "%s" "${other}")}"';
			const parsed = program().parse(source);
			a.equalValues(parsed.errors, []);
			const nestedCommand = findNodeAtIndex(parsed.root, source.lastIndexOf('printf'));
			a.assert(nestedCommand?.kind === 'literal');
			a.equal(nestedCommand.value, 'printf');
			const nestedName = findNodeAtIndex(parsed.root, source.indexOf('other'));
			a.assert(nestedName?.kind === 'literal');
			a.equal(nestedName.value, 'other');
			a.equal(nestedName.line, 1);
		});

		it.should('parse an indirect fallback in a loop after a pipeline', (a: TestApi) => {
			const source = "rg key config | head -n 3; for key in FIRST SECOND; do printf '%s' \"${!key:-<unset>}\"; done";
			const parsed = program().parse(source);
			a.equalValues(parsed.errors, []);
			const list = parsed.root.children[0];
			a.assert(list?.kind === 'list');
			a.equalValues(list.children.map(node => node.kind), ['|', 'for']);
			const loop = list.children[1];
			a.assert(loop?.kind === 'for');
			const command = loop.body.children[0];
			a.assert(command?.kind === 'command');
			const argument = command.parts[2];
			a.assert(argument?.kind === 'word');
			a.equal(argument.literal, false);
			a.equal(source.slice(argument.start, argument.end), '"${!key:-<unset>}"');
		});

		it.should('diagnose invalid parameter expansions without losing prior commands', (a: TestApi) => {
			for (const expansion of [
				'${}', '${name:}', '${name!value}', '${#name:-value}',
				'${!key', '${!key:}', '${!key:-$(pwd &&)}',
				'${!prefix*}', '${!array[@]}', '${!key:=other}',
			]) {
				const parsed = program().parse('echo ok; echo ' + expansion);
				a.assert(parsed.errors.length > 0, expansion);
				a.assert(compiler(parsed.root).startsWith('echo ok'), expansion);
			}
		});

		it.should('parse Bash script directory assignments with static array references', (a: TestApi) => {
			const source = '#!/usr/bin/env bash\nset -euo pipefail\nscript_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"\nrepo_root="$(cd "${script_dir}/../.." && pwd)"';
			for (const dialect of ['posix', 'ide'] as const) {
				const cmd = program({ dialect });
				const parsed = cmd.parse(source);
				a.equalValues(parsed.errors, []);
				const list = parsed.root.children[0];
				a.assert(list?.kind === 'list');
				a.equal(list.children.length, 3);
				const name = findNodeAtIndex(parsed.root, source.indexOf('BASH_SOURCE'));
				a.assert(name?.kind === 'literal');
				a.equal(name.value, 'BASH_SOURCE[0]');
				a.equal(source.slice(name.start, name.end), name.value);
				a.equal(cmd.compile(source).output, source.slice(source.indexOf('\n') + 1));
				for (const reference of ['array[0]', 'array[12]', 'array[key]', 'array[@]', 'array[*]']) {
					for (const expansion of ['${' + reference + '}', '${#' + reference + '}', '${' + reference + ':-fallback}']) {
						a.equalValues(cmd.parse(expansion).errors, []);
						const node = word(expansion).children[0];
						a.assert(node?.kind === 'parameterExpansion');
						a.equal(node.name.value, reference);
						a.equal(expansion.slice(node.name.start, node.name.end), reference);
						a.equal(cmd.compile(expansion).output, expansion);
					}
				}
				for (const expansion of ['${array[]}', '${array[0}', '${array[0]]}', '${array[$index]}', '${array[$(pwd)]}', '${1[0]}', '${array[0][1]}']) {
					const invalid = cmd.parse('echo ok; echo ' + expansion);
					a.assert(invalid.errors.length > 0, expansion);
					a.assert(compiler(invalid.root).startsWith('echo ok'), expansion);
				}
			}
		});

		it.should('parse parameter names and every POSIX parameter operator', (a: TestApi) => {
			for (const name of ['name', '_value2', '10', '@', '*', '#', '?', '$', '!', '-', '0']) {
				const expansion = word('${' + name + '}').children[0];
				a.assert(expansion?.kind === 'parameterExpansion');
				a.equalValues([expansion.name.value, expansion.braced, expansion.operator, expansion.operand], [name, true, '', undefined]);
			}
			for (const operator of [':-', ':=', ':?', ':+', '-', '=', '?', '+', '%', '%%', '#', '##']) {
				const expansion = word('${name' + operator + 'value}').children[0];
				a.assert(expansion?.kind === 'parameterExpansion');
				a.equalValues([expansion.name.value, expansion.operator, expansion.operand?.value], ['name', operator, 'value']);
				a.equalValues(expansion.children, [expansion.name, expansion.operand]);
			}
			for (const source of ['${#name}', '${##}', '${#?}', '${#10}']) {
				const expansion = word(source).children[0];
				a.assert(expansion?.kind === 'parameterExpansion');
				a.equal(expansion.operator, '#');
			}
			for (const source of ['${#:-fallback}', '${#-fallback}']) a.equalValues(program().parse(source).errors, []);
			const positional = word('$10').children;
			a.assert(positional[0]?.kind === 'parameterExpansion');
			a.equal(positional[0].name.value, '1');
			a.assert(positional[1]?.kind === 'literal');
			a.equal(positional[1].value, '0');
			const empty = word('${name:-}').children[0];
			a.assert(empty?.kind === 'parameterExpansion');
			a.equalValues(empty.operand?.children, []);
		});

		it.should('parse Bash pattern replacements without changing the source', (a: TestApi) => {
			const cmd = program();
			for (const [source, operator, pattern, replacement] of [
				['plan=${plan/old\\/text/new text}', '/', 'old\\/text', 'new text'],
				['${plan//old/new/text}', '//', 'old', 'new/text'],
				['${plan////_}', '//', '/', '_'],
				['${plan///}', '//', '/', undefined],
				['"${plan/#"old/text"/new}"', '/#', '"old/text"', 'new'],
				['${plan/#/new}', '/#', '', 'new'],
				['${plan/%old}', '/%', 'old', undefined],
				['${plan/old/}', '/', 'old', ''],
				['"${plan/old/\\} text}"', '/', 'old', '\\} text'],
				['"${plan/old/\'USD $ / item\'}"', '/', 'old', "'USD $ / item'"],
			] as const) {
				const { ast, errors, output } = cmd.compile(source);
				a.equalValues(errors.map(error => error.message), [], source);
				a.equal(output, source);
				const expansion = findNodeAtIndex(ast, source.indexOf('${'));
				a.assert(expansion?.kind === 'parameterExpansion' && expansion.operand);
				a.equal(expansion.operator, operator);
				a.equal(source.slice(expansion.operand.start, expansion.operand.end), pattern);
				a.equal(expansion.replacement && source.slice(expansion.replacement.start, expansion.replacement.end), replacement);
				a.equalValues(expansion.children, expansion.replacement
					? [expansion.name, expansion.operand, expansion.replacement]
					: [expansion.name, expansion.operand]);
			}
			a.equal(word('${plan/old/\'$(pwd)\'}').hasCommandSubstitution, false);
		});

		it.should('retain nested substitutions in pattern and replacement words', (a: TestApi) => {
			const source = '"${plan/$(printf old/text)/${fallback:-`pwd`}}"';
			const parsed = program().parse(source);
			a.equalValues(parsed.errors, []);
			for (const name of ['printf', 'pwd']) {
				const nested = findNodeAtIndex(parsed.root, source.indexOf(name));
				a.assert(nested?.kind === 'literal');
				a.equal(nested.value, name);
			}
			const outer = word(source);
			a.equalValues([outer.hasParameterExpansion, outer.hasCommandSubstitution, outer.hasBackticks], [true, true, true]);
		});

		it.should('lower both pattern replacement words to structured IR', a => {
			const cmd = program();
			const source = '${plan/old\\/text/$new}';
			a.equalValues(cmd.ir(cmd.parse(source).root), [2, [IrKind.List, [], [IrKind.Command,
				[IrKind.Word, source, IrWordFlags.ParameterExpansion, [[IrKind.ParameterExpansion, 'plan', '/',
					[IrKind.Word, 'old/text', 0, [[IrKind.Literal, 'old'], [IrKind.Escape, '/'], [IrKind.Literal, 'text']]],
					[IrKind.Word, '$new', IrWordFlags.ParameterExpansion, [[IrKind.ParameterExpansion, 'new', '', null]]],
				]]],
			]]]);
		});

		it.should('reject malformed pattern replacements', (a: TestApi) => {
			const cmd = program();
			for (const source of [
				'${plan/old/new',
				'${plan/old/"unfinished}',
				'${plan/$(pwd &&)/new}',
				'${plan/old/$(pwd &&)}',
			]) a.assert(cmd.parse(source).errors.length > 0, source);
		});

		it.should('keep escaped dollars literal in double-quoted Bash replacements', (a: TestApi) => {
			const continuation = '\\\n';
			for (const replacement of [
				'\\$HOME',
				'\\'.repeat(3) + '$HOME',
				'\\$(pwd)',
				'\\$' + continuation + '(pwd)',
				'$\\' + continuation + '(pwd)',
			]) {
				const source = `"\${plan/old/'${replacement}'}"`;
				const { ast, errors, output } = program().compile(source);
				a.equalValues(errors, [], source);
				a.equal(output, source);
				const expansion = findNodeAtIndex(ast, source.indexOf('${'));
				a.assert(expansion?.kind === 'parameterExpansion' && expansion.replacement);
				a.equal(expansion.replacement.value, replacement);
			}
		});

		it.should('reject replacement quoting that can hide substitutions in Bash 4.2 compatibility mode', (a: TestApi) => {
			const continuation = '\\\n';
			for (const source of [
				'"${plan/old/\'$(pwd)\'}"',
				'"${plan/old/${fallback:-\'$(pwd)\'}}"',
				'"${plan/old/\'\\\\$(pwd)\'}"',
				`"\${plan/old/'\\\\${continuation}$(pwd)'}"`,
				`"\${plan/old/'$${continuation}(pwd)'}"`,
				`"\${plan/old/'$${continuation}${continuation}HOME'}"`,
				`"\${plan/old/$'${'\\'.repeat(3)}$HOME'}"`,
			]) a.assert(program().parse(source).errors.some(error =>
				error.message === 'Ambiguous single quotes in double-quoted Bash replacement'), source);
		});

		it.should('check inert Bash replacement text for decoded ambiguity', (a: TestApi) => {
			const cmd = program();
			for (const replacement of [
				"$'\\x22'",
				"$'\\x{22}'",
				"$'\\442'",
				"$'\\x24'{",
				"$'\\\\'\\\"",
				"$'\\134\\134\\0449'",
				"$'\\c" + '\\'.repeat(3) + "134\\134\\0449'",
				"$'\\134\\134\\044'9",
				"$'\\134'$'\\134\\0449'",
				"$'\\134\\134'\\\\$'\\0449'",
				"$'\\134'\\$9",
				"$'\\134'$''\\$$'9'",
			]) {
				const { errors } = cmd.parse('echo "${value/a/' + replacement + '}"');
				a.assert(errors.some(error =>
					error.message === 'Ambiguous single quotes in double-quoted Bash replacement'));
			}
		});

		it.should('diagnose out-of-range Unicode in continued ANSI-C Bash replacements', (a: TestApi) => {
			const cmd = program();
			const continued = "$\\\n'\\U00110000'";
			for (const replacement of [continued, "$'\\x24'" + continued]) {
				const source = 'echo "${value/a/' + replacement + '}"';
				a.assert(cmd.parse(source).errors.some(error =>
					error.message === 'Out-of-range Unicode escape in ANSI-C quote'), source);
			}
		});

		it.should('check inert Bash replacement text for literal preservation', a => {
			const cmd = program();
			for (const replacement of [
				"'bright'",
				"$'\\x62right'",
				"pre$'middle'post",
				"$'\\x24'$'\\x2e'",
				"$'\\x24'$''.",
				"$'\\x24'$\\\n'\\x2e'",
				"$'\\x{2e}'",
				"$'\\134\\0449'",
				"$'\\c" + '\\'.repeat(3) + "134\\0449'",
				"$'\\134\\044'9",
				"$'\\134\\044'$'9'",
				"$'\\134'$''$'\\0449'",
				"$'\\134'\\\\$'\\0449'",
				"$'\\134\\134'\\$9",
				"$'\\134'$''\\$$'\\x2e'",
			]) {
				const source = 'echo "${value/a/' + replacement + '}"';
				const { errors, output } = cmd.compile(source);
				a.equalValues(errors.map(error => error.message), []);
				a.equal(output, source);
			}
		});

		it.should('retain ordered quoting and inherited parameter operand quoting', (a: TestApi) => {
			const quoted = word('"prefix${name:-\'fallback\'}suffix"').children[0];
			a.assert(quoted?.kind === 'quoted');
			a.equalValues(quoted.children.map(part => part.kind), ['literal', 'parameterExpansion', 'literal']);
			const expansion = quoted.children[1];
			a.assert(expansion?.kind === 'parameterExpansion');
			a.equal(expansion.operand?.value, "'fallback'");
			const segments = word("plain\\ space'quoted'\"double\"$'ansi\\n'").children;
			a.equalValues(segments.map(part => part.kind), ['literal', 'escape', 'literal', 'quoted', 'quoted', 'quoted']);
			a.equal(word("plain\\ space'quoted'\"double\"$'ansi\\n'").value, 'plain spacequoteddoubleansi\n');
			for (const source of ["'${name}'", '\\$name']) a.equal(word(source).hasExpansion, false);
		});

		it.should('keep all nested spans in the original source', (a: TestApi) => {
			const source = 'echo "first\nsecond" tail\necho "${name:-${other:-$(printf "%s" "$(pwd)")}}"';
			const parsed = program().parse(source);
			a.equalValues(parsed.errors, []);
			function check(node: Token<string> & { children?: readonly Node[] }) {
				a.equal(node.source, source);
				a.equal(node.line, source.slice(0, node.start).split('\n').length - 1);
				if (node.children) for (const child of node.children) {
					a.assert(child.start >= node.start && child.end <= node.end);
					check(child);
				}
			}
			check(parsed.root);
			const pwd = findNodeAtIndex(parsed.root, source.indexOf('pwd'));
			a.assert(pwd?.kind === 'literal');
			a.equal(pwd.value, 'pwd');
		});

		it.should('respect comments and here-documents inside substitution bodies', a => {
			for (const source of ['echo $(echo ok # ) ignored\n)', 'echo $(cat <<EOF\n)\nEOF\n)']) {
				a.equalValues(program().parse(source).errors, [], source);
				a.equal(program().compile(source).output, source);
			}
		});

		it.should('preserve literal here-document delimiters without expanding them', (a: TestApi) => {
			for (const delimiter of ['$name', '${name}', '${}', '${name:}', '$(pwd)', '$(pwd &&)']) {
				const parsed = program().parse('cat <<' + delimiter + '\nbody\n' + delimiter + '\n');
				a.equalValues(parsed.errors, [], delimiter);
				const list = parsed.root.children[0];
				a.assert(list?.kind === 'list');
				const command = list.children[0];
				a.assert(command?.kind === 'command');
				a.equal(command.redirects[0]?.body?.value, 'body\n');
			}
		});

		it.should('parse escaped nested backticks with original spans', (a: TestApi) => {
			const source = 'echo `echo \\`pwd\\``';
			const parsed = program().parse(source);
			a.equalValues(parsed.errors, []);
			const pwd = findNodeAtIndex(parsed.root, source.indexOf('pwd'));
			a.assert(pwd?.kind === 'literal');
			a.equal(pwd.value, 'pwd');
			a.equal(pwd.source, source);
			const nested = findNodeAtIndex(parsed.root, source.indexOf('\\`'));
			a.assert(nested?.kind === 'commandSubstitution');
			a.equal(nested.backticks, true);
			a.equal(program().compile(source).output, source);
		});

		it.should('lower nested parameter and arithmetic operands structurally', (a: TestApi) => {
			const source = '${name:-$((1 + ${offset:-2}))}';
			const parsed = program().parse(source);
			a.equalValues(parsed.errors, []);
			a.equalValues(program().ir(parsed.root), [2, [IrKind.List, [], [IrKind.Command,
				[IrKind.Word, source, IrWordFlags.ParameterExpansion, [[IrKind.ParameterExpansion, 'name', ':-',
					[IrKind.Word, '$((1 + ${offset:-2}))', IrWordFlags.ParameterExpansion, [[IrKind.ArithmeticExpansion,
						[IrKind.Word, '1 + ${offset:-2}', IrWordFlags.ParameterExpansion, [
							[IrKind.Literal, '1 + '], [IrKind.ParameterExpansion, 'offset', ':-', [IrKind.Word, '2', 0, [[IrKind.Literal, '2']]]],
						]],
					]]],
				]]],
			]]]);
			a.equal(word('$(echo "$HOME")').hasParameterExpansion, false);
			a.equalValues(program().ir(program().parse('').root), [2]);
		});

		it.should('retain parameter indirection and its fallback in IR', a => {
			const cmd = program();
			const source = '${!key:-fallback}';
			const parsed = cmd.parse(source);
			a.equalValues(parsed.errors, []);
			a.equalValues(cmd.ir(parsed.root), [2, [IrKind.List, [], [IrKind.Command,
				[IrKind.Word, source, IrWordFlags.ParameterExpansion, [[IrKind.ParameterExpansion, 'key', ':-',
					[IrKind.Word, 'fallback', 0, [[IrKind.Literal, 'fallback']]], true,
				]]],
			]]]);
		});

		it.should('map nested diagnostics and recover on subsequent parses', (a: TestApi) => {
			const cmd = program();
			const source = 'echo first\necho "${name:-$(pwd &&)}"';
			const parsed = cmd.parse(source);
			a.equalValues(parsed.errors.map(error => [error.message, error.position.start, error.position.end, error.position.line]),
				[['Expected command', source.indexOf(')'), source.indexOf(')'), 1]]);
			for (const source of ['echo ${name', 'echo "${name:-$(pwd &&)}"', 'echo `pwd &&`', 'echo $((1 + 2)', 'echo ${name:-"unfinished}'])
				a.assert(cmd.parse(source).errors.length > 0, source);
			a.equalValues(cmd.parse('echo ok').errors, []);
		});

		it.should('retain literal operand quoting in structured IR', a => {
			const operands: [string, IrWordPart[]][] = [
				['a b', [[IrKind.Literal, 'a b']]],
				['"a b"', [[IrKind.Quoted, '"', [[IrKind.Literal, 'a b']]]]],
			];
			for (const [operand, parts] of operands) {
				const source = '${name:-' + operand + '}';
				a.equalValues(program().ir(program().parse(source).root), [2, [IrKind.List, [], [IrKind.Command,
					[IrKind.Word, source, IrWordFlags.ParameterExpansion, [[IrKind.ParameterExpansion, 'name', ':-',
						[IrKind.Word, 'a b', 0, parts],
					]]],
				]]]);
			}
		});

		it.should('parse pattern-removal operands independently of outer double quotes', (a: TestApi) => {
			for (const operator of ['#', '##', '%', '%%']) {
				for (const [operand, kind] of [['*', 'pattern'], ["'*'", 'quoted'], ['"*"', 'quoted']]) {
					const source = '"${name' + operator + operand + '}"';
					const quoted = word(source).children[0];
					a.assert(quoted?.kind === 'quoted');
					const expansion = quoted.children[0];
					a.assert(expansion?.kind === 'parameterExpansion');
					a.equal(expansion.operand?.children[0]?.kind, kind, source);
					a.equalValues(program().parse(source).errors, [], source);
				}
			}
		});

		it.should('scan shell words', a => {
			match(a, `'hello'`, {
				kind: 'word',
				start: 0,
				end: 7,
			});
			match(a, `'hello world'`, {
				kind: 'word',
				start: 0,
				end: 13,
			});
			match(a, `'single-quoted string'`, {
				kind: 'word',
				start: 0,
				end: 22,
			});
			a.equal(program().parse(`'escaped \\'quote\\''`).errors.length > 0, true);
			match(a, `$'escaped \\'quote\\''`, {
				kind: 'word',
				start: 0,
				end: 20,
			});
			match(a, `'template with \${expr}'`, {
				kind: 'word',
				start: 0,
				end: 23,
			});
		});

		it.should('tokenize editor input through the SDK', a => {
			const source = "echo 'line\ntwo' | next # comment\n'unclosed";
			const tokens = [...tokenize(scan, source)];
			a.equalValues(
				tokens.map(token => token.kind),
				[
					'word',
					'word',
					'|',
					'word',
					'comment',
					'newline',
					'tokenizer-error',
				],
			);
		});

		it.should('scan unquoted shell words', a => {
			match(a, '123', { kind: 'word', start: 0, end: 3 });
			match(a, '0xf', { kind: 'word', start: 0, end: 3 });
			match(a, '0b1', { kind: 'word', start: 0, end: 3 });
			match(a, '0.456', { kind: 'word', start: 0, end: 5 });
		});

		it.should('scan command operators', a => {
			a.equalValues(keywords, ['for', 'in', 'do', 'done', 'if', 'then', 'elif', 'else', 'fi']);
			a.equalValues(kinds('echo ok|&cat'), ['word', 'word', '|&', 'word']);
			a.equalValues(kinds('echo hello | cat && grep foo || (sed edit)'), [
				'word',
				'word',
				'|',
				'word',
				'&&',
				'word',
				'word',
				'||',
				'(',
				'word',
				'word',
				')',
			]);
		});

		it.should('scan comments and redirects', a => {
			a.equalValues(kinds('echo hi # note'), ['word', 'word', 'comment']);
			a.equalValues(kinds('cat < in txt > out'), [
				'word',
				'<',
				'word',
				'word',
				'>',
				'word',
			]);
		});

		it.should('compile bash-like commands', a => {
			const cmd = program();
			a.equalValues(
				cmd.compile(`git commit -m 'msg' | cat`).output,
				`git commit -m 'msg' | cat`,
			);
			a.equalValues(
				cmd.compile(`echo hello > out.txt && cat < out.txt`).output,
				`echo hello > out.txt && cat < out.txt`,
			);
			a.equalValues(
				cmd.compile(`(echo hello | cat)`).output,
				`(echo hello | cat)`,
			);
		});

		it.should('parse, compile, and lower a stderr pipeline', (a: TestApi) => {
			const source = 'echo ok |& cat';
			const cmd = program();
			const parsed = cmd.parse(source);
			a.equalValues(parsed.errors, []);
			const list = parsed.root.children[0];
			a.assert(list?.kind === 'list');
			const pipeline = list.children[0];
			a.assert(pipeline?.kind === '|');
			a.equal(pipeline.stderr, true);
			a.equal(compiler(parsed.root), source);
			a.equalValues(cmd.ir(parsed.root), [
				2,
				[IrKind.List, [], [
					IrKind.Pipe,
					[IrKind.Command, [IrKind.Word, 'echo'], [IrKind.Word, 'ok']],
					[IrKind.Command, [IrKind.Word, 'cat']],
					true,
				]],
			]);
		});

		it.should('keep both commands in the task #57 browser test pipeline', (a: TestApi) => {
			const title = 'coaxial uses only the transcript as the visible busy cue in Project Manager chat';
			const log = 'dist/task-57/final-targeted-red.log';
			const source = `BASELINE=1 node dist/task-57/browser.mjs "${title}" |& tee ${log}`;
			const result = program().compile(source);
			a.equalValues(result.errors, []);
			const list = result.ast.children[0];
			a.assert(list?.kind === 'list');
			a.equal(list.children.length, 1);
			const pipeline = list.children[0];
			a.assert(pipeline?.kind === '|');
			a.equal(pipeline.stderr, true);
			a.equalValues(pipeline.children.map(operand => {
				a.assert(operand.kind === 'command');
				return operand.parts.map(part => part.kind === 'word' && part.value);
			}), [
				['BASELINE=1', 'node', 'dist/task-57/browser.mjs', title],
				['tee', log],
			]);
			a.equal(result.output, source);
		});

		it.should('keep stderr on the correct edge of a mixed pipeline', (a: TestApi) => {
			const source = '(echo ok) | cat 2>err |& # continue\ntee log';
			const result = program().compile(source);
			a.equalValues(result.errors, []);
			a.equal(result.output, '(echo ok) | cat 2> err |& tee log');
			const list = result.ast.children[0];
			a.assert(list?.kind === 'list');
			const outer = list.children[0];
			a.assert(outer?.kind === '|');
			a.equal(outer.stderr, true);
			const [inner, right] = outer.children;
			a.assert(inner.kind === '|');
			a.equal(inner.stderr, undefined);
			a.equalValues([...inner.children, right].map(child => source.slice(child.start, child.end)), [
				'(echo ok)', 'cat 2>err', 'tee log',
			]);
		});

		it.should('diagnose missing operands and split stderr operators', (a: TestApi) => {
			const cmd = program();
			for (const [source, offset] of [['|& cat', 0], ['echo ok |&', 10], ['echo ok | & cat', 10]] as const) {
				const { errors } = cmd.parse(source);
				a.equalValues(errors.map(({ message, position }) => [message, position.start]), [
					['Expected command', offset],
				], source);
			}
		});

		it.should('parse linebreaks after logical and pipeline operators', (a: TestApi) => {
			const cmd = program();
			const source = 'true && # continue\n\necho ok |\ncat ||\necho failed\necho done';
			const expected = 'true && echo ok | cat || echo failed\necho done';
			const parsed = cmd.parse(source);
			const list = parsed.root.children[0];
			a.assert(list?.kind === 'list', 'Expected command list');
			const logical = list.children[0];
			a.assert(logical?.kind === '||', 'Expected disjunction');
			const conjunction = logical.children[0];
			a.assert(conjunction.kind === '&&', 'Expected conjunction');
			a.equal(conjunction.children[1].kind, '|');
			a.equalValues(parsed.errors, []);
			a.equalValues(list.separators, ['newline']);
			a.equal(cmd.compile(source).output, expected);
			a.equalValues(cmd.ir(parsed.root), cmd.ir(cmd.parse(expected).root));
		});

		it.should('preserve here documents across operator linebreaks', (a: TestApi) => {
			const cmd = program();
			const source = "cat <<'LEFT' |\n$HOME\nLEFT\ncat <<'RIGHT'\n$USER\nRIGHT\necho done";
			const expected = "cat << 'LEFT' |\n$HOME\nLEFT\ncat << 'RIGHT'\n$USER\nRIGHT\necho done";
			const result = cmd.compile(source);
			a.equalValues(result.errors, []);
			a.equal(result.output, expected);
			const list = result.ast.children[0];
			a.assert(list?.kind === 'list', 'Expected command list');
			a.equalValues(list.children.map(child => child.kind), ['|', 'command']);
			const pipeline = list.children[0];
			a.assert(pipeline?.kind === '|', 'Expected pipeline');
			a.equalValues(pipeline.children.map(child =>
				child.kind === 'command' && child.redirects[0]?.body?.value,
			), ['$HOME\n', '$USER\n']);
		});

		it.should('diagnose missing commands after operator linebreaks', a => {
			const cmd = program();
			for (const operator of ['&&', '||', '|', '|&']) {
				const source = `true ${operator}\n\n`;
				const parsed = cmd.parse(source);
				a.equalValues(parsed.errors.map(({ message, position: { start, end } }) =>
					[message, start, end],
				), [['Expected command', source.length, source.length]]);
				a.equal(compiler(parsed.root), 'true');
			}
		});

		it.should('compile comments, redirects, and groups', a => {
			const cmd = program();
			a.equalValues(cmd.compile(`echo hi # note`).output, `echo hi`);
			a.equalValues(
				cmd.compile(`cat < in.txt > out.txt`).output,
				`cat < in.txt > out.txt`,
			);
			a.equalValues(
				cmd.compile(`echo hi\n# note\ncat`).output,
				`echo hi\ncat`,
			);
			a.equalValues(cmd.compile(`{ echo hi }`).output, `{ echo hi ; }`);
		});

		it.should('compile POSIX command lists and shell words', a => {
			const cmd = program();
			a.equalValues(
				cmd.compile(
					`VAR=value command "two words" '$HOME' ${'$'}{name} ; (printf '%s\\n' "${'$'}VAR")`,
				).output,
				`VAR=value command "two words" '$HOME' ${'$'}{name} ; (printf '%s\\n' "${'$'}VAR")`,
			);
		});

		it.should('compile POSIX redirections with file descriptors', a => {
			const cmd = program();
			a.equalValues(
				cmd.compile(`command 2>>errors.log 0<&3 1>&2 <>input`).output,
				`command 2>> errors.log 0<& 3 1>& 2 <> input`,
			);
		});

		it.should('parse, compile, and lower a here-string redirect', (a: TestApi) => {
			const source = 'cat 3<<<"two words"\necho done';
			const cmd = program();
			a.equalValues(kinds(source), ['word', 'word', '<<<', 'word', 'newline', 'word', 'word']);
			const { root, errors } = cmd.parse(source);
			a.equalValues(errors, []);
			const list = root.children[0];
			a.assert(list?.kind === 'list', 'Expected command list');
			const command = list.children[0];
			a.assert(command?.kind === 'command', 'Expected command');
			const redirect = command.redirects[0];
			a.equalValues([redirect?.operator, redirect?.io?.value, redirect?.target.value, redirect?.body], [
				'<<<', '3', 'two words', undefined,
			]);
			a.equal(cmd.compile(source).output, 'cat 3<<< "two words"\necho done');
			a.equalValues(cmd.ir(root), [
				2,
				[
					IrKind.List,
					[IrSeparator.Newline],
					[
						IrKind.Command,
						[IrKind.Word, 'cat'],
						[IrKind.Redirect, IrRedirectOperator.HereString, [IrKind.Word, 'two words'], [IrKind.Word, '3']],
					],
					[IrKind.Command, [IrKind.Word, 'echo'], [IrKind.Word, 'done']],
				],
			]);
			a.equalValues(cmd.parse('cat <<<').errors.map(error => error.message), ['Expected shell word']);
		});

		it.should('parse a Python here document as one shell command', (a: TestApi) => {
			const source = [
				"python3 - <<'PY'",
				'import json,subprocess,collections',
				"old=json.loads(subprocess.check_output(['git','show','HEAD:package-lock.json']))['packages']",
				"new=json.load(open('package-lock.json'))['packages']",
				'removed=sorted(set(old)-set(new))',
				'for k in removed:',
				" if 'firebase' not in k and 'google' not in k and 'gcp' not in k and 'isomorphic' not in k and 'j5g3' not in k and '3doc' not in k:",
				'  print(k)',
				'PY',
			].join('\n');
			const parsed = program().parse(source);
			const list = parsed.root.children[0];
			a.assert(list?.kind === 'list', 'Expected command list');
			a.equalValues(parsed.errors, []);
			a.equal(list.children.length, 1);
			a.equalValues(program().compile(source).errors, []);
			a.equal(program().compile(source).output, source.replace("<<'PY'", "<< 'PY'"));
		});

		it.should('retain here document bodies and resume after their delimiters', (a: TestApi) => {
			const source = "cat <<'FIRST' <<-SECOND\n$HOME\nFIRST\n\tsecond\n\tSECOND\necho done";
			const cmd = program();
			const parsed = cmd.parse(source);
			const list = parsed.root.children[0];
			a.assert(list?.kind === 'list', 'Expected command list');
			const first = list.children[0];
			a.assert(first?.kind === 'command', 'Expected command');
			a.equalValues(parsed.errors, []);
			a.equalValues(first.redirects.map(redirect => redirect.body?.kind), [
				'heredoc',
				'heredoc',
			]);
			a.equalValues(first.redirects.map(redirect => redirect.body?.value), [
				'$HOME\n',
				'\tsecond\n',
			]);
			a.equalValues(list.hereDocuments?.[0], first.redirects.map(redirect => redirect.body));
			a.equal(list.children.length, 2);
			a.equal(cmd.compile(source).output, source.replace("<<'FIRST' <<-SECOND", "<< 'FIRST' <<- SECOND"));
			a.equal(findNodeAtIndex(parsed.root, source.indexOf('$HOME'))?.kind, 'heredoc');
			a.equalValues(cmd.ir(parsed.root), [
				2,
				[
					IrKind.List,
					[IrSeparator.Newline],
					[
						IrKind.Command,
						[IrKind.Word, 'cat'],
						[IrKind.Redirect, IrRedirectOperator.HereDocument, [IrKind.Word, 'FIRST'], undefined, '$HOME\n'],
						[IrKind.Redirect, IrRedirectOperator.HereDocumentStrip, [IrKind.Word, 'SECOND'], undefined, '\tsecond\n'],
					],
					[IrKind.Command, [IrKind.Word, 'echo'], [IrKind.Word, 'done']],
				],
			]);
		});

		it.should('expose executable substitutions and their source positions in an expanding here document', (a: TestApi) => {
			const source = [
				'cat >known_hosts <<-EOF',
				"\t${value//'$(ignored)'/b}",
				'\t${items[$i]} ${value//a/"$(printf replacement)"}',
				"\t'$(ssh-keyscan example.invalid)'",
				'\t"`printf key`" ${key:-$(printf fallback)} $((1 + $(printf 2)))',
				'\t\\$(ignored) \\`ignored\\` <(ignored) \\\\$(printf paired)',
				'\t$\\',
				'(printf "%s" "$(prin\\',
				'tf nested)")',
				'\tEO\\',
				'F',
				'echo after',
			].join('\n');
			const cmd = program();
			const parsed = cmd.parse(source);
			a.equalValues(parsed.errors, []);
			const list = parsed.root.children[0];
			a.assert(list?.kind === 'list');
			const first = list.children[0];
			a.assert(first?.kind === 'command');
			const body = first.redirects[1]?.body;
			a.assert(body?.kind === 'heredoc');
			a.equal(body.quoted, false);
			a.equal(body.start, source.indexOf('\t'));
			a.equal(body.end, source.indexOf('echo after'));
			a.equal(body.line, 1);
			a.equal(body.value, source.slice(body.start, source.indexOf('\tEO')));
			a.equal(body.terminator, '\tEO\\\nF\n');
			a.equal(list.children.length, 2);
			const substitutions = (node: Node & { children?: readonly Node[] }): Node[] => [
				...(node.kind === 'commandSubstitution' ? [node] : []),
				...(node.children?.flatMap(substitutions) ?? []),
			];
			const commands = substitutions(body);
			a.equalValues(commands.map(node => [node.source === source, node.line, source.slice(node.start, node.end)]), [
				[true, 2, '$(printf replacement)'],
				[true, 3, '$(ssh-keyscan example.invalid)'],
				[true, 4, '`printf key`'],
				[true, 4, '$(printf fallback)'],
				[true, 4, '$(printf 2)'],
				[true, 5, '$(printf paired)'],
				[true, 6, '$\\\n(printf "%s" "$(prin\\\ntf nested)")'],
				[true, 7, '$(prin\\\ntf nested)'],
			]);
			const nested = commands.at(-1);
			a.assert(nested?.kind === 'commandSubstitution');
			const nestedList = nested.body.children[0];
			a.assert(nestedList?.kind === 'list');
			const nestedCommand = nestedList.children[0];
			a.assert(nestedCommand?.kind === 'command');
			const name = nestedCommand.parts[0];
			a.assert(name?.kind === 'word');
			a.equal(name.value, 'printf');
			const index = source.indexOf('ssh-keyscan');
			const executable = findNodeAtIndex(parsed.root, index);
			a.equal(executable?.kind, 'literal');
			a.equal(executable?.start, index);
			a.equal(cmd.compile(source).output, source.replace('cat >known_hosts <<-EOF', 'cat > known_hosts <<- EOF'));
		});

		it.should('keep quoted here documents literal and bound expansion errors to the body', (a: TestApi) => {
			for (const delimiter of ["'EOF'", '"EOF"', "E'O'F", '\\EOF']) {
				const source = 'cat <<' + delimiter + '\n$(unterminated\nEOF\necho after';
				const parsed = program().parse(source);
				a.equalValues(parsed.errors, []);
				const list = parsed.root.children[0];
				a.assert(list?.kind === 'list');
				const first = list.children[0];
				a.assert(first?.kind === 'command');
				const body = first.redirects[0]?.body;
				a.assert(body?.kind === 'heredoc');
				a.equal(body.quoted, true);
				a.equal(body.value, '$(unterminated\n');
				a.equalValues(body.children, []);
				a.equal(list.children.length, 2);
			}
			const source = 'cat <<E\\\nOF\n$(unterminated\nEOF\necho after )';
			const parsed = program().parse(source);
			a.assert(parsed.errors.some(error => error.message === 'Unterminated () expansion' &&
				error.position.start === source.indexOf('$(') && error.position.end <= source.lastIndexOf('EOF')));
			const list = parsed.root.children[0];
			a.assert(list?.kind === 'list');
			const after = list.children[1];
			a.assert(after?.kind === 'command');
			a.equal(compiler(after), 'echo after');
			a.equalValues(program().parse('cat <<EOF\n${value//a/b}\nEOF').errors, []);
		});

		it.should('preserve raw nested here documents inside a tab-stripped here document', (a: TestApi) => {
			const source = "cat <<-OUTER\n\t$(cat <<'INNER' <<'EMPTY'\n\tcontents\n\tINNER\n\tEMPTY\n\t)\n\tOUTER";
			const { root, errors } = program().parse(source);
			a.equalValues(errors, []);
			const documents = (node: Node & { children?: readonly Node[] }): Node[] => [
				...(node.kind === 'heredoc' ? [node] : []),
				...(node.children?.flatMap(documents) ?? []),
			];
			a.equalValues(documents(root).slice(1).map(node => {
				a.assert(node.kind === 'heredoc');
				return [node.line, node.start, node.value, node.terminator, source.slice(node.start, node.end)];
			}), [
				[2, source.indexOf('\tcontents'), '\tcontents\n', '\tINNER\n', '\tcontents\n\tINNER\n'],
				[4, source.indexOf('\tEMPTY'), '', '\tEMPTY\n', '\tEMPTY\n'],
			]);
		});

		it.should('diagnose a missing here document delimiter', a => {
			for (const source of ['cat <<EOF', 'cat <<EOF\nbody']) {
				const parsed = program().parse(source);
				a.equalValues(parsed.errors.map(error => error.message), [
					'Unterminated here document "EOF"',
				]);
			}
		});

		it.should('compile a here document from parsed shell nodes', (a: TestApi) => {
			const source = 'cat <<EOF # note\nbody\nEOF\necho done';
			a.equal(program().compile(source).output, 'cat << EOF\nbody\nEOF\necho done');
			const parsed = program().parse('cat <<EOF\nold\nEOF');
			const list = parsed.root.children[0];
			a.assert(list?.kind === 'list', 'Expected command list');
			const command = list.children[0];
			a.assert(command?.kind === 'command', 'Expected command');
			const body = command.redirects[0]?.body;
			a.assert(body?.kind === 'heredoc', 'Expected here document');
			body.value = 'new\n';
			a.equal(compiler(parsed.root), 'cat << EOF\nnew\nEOF');
			a.equal(
				program().compile('(cat <<EOF)\nbody\nEOF\necho done').output,
				'(cat << EOF)\nbody\nEOF\necho done',
			);
			a.equal(
				program().compile('cat <<EOF | cat\nbody\nEOF\necho done').output,
				'cat << EOF | cat\nbody\nEOF\necho done',
		);
			a.equal(
				program().compile('cat <<EOF; echo before\nbody\nEOF\necho after').output,
				'cat << EOF ; echo before\nbody\nEOF\necho after',
		);
		});

		it.should('parse and compile POSIX function definitions', (a: TestApi) => {
			const compiled = program().compile(
				'greet() { echo hi; } 2>errors\nsubshell() (echo ok)',
			);
			const list = compiled.ast.children[0];
			a.assert(list?.kind === 'list', 'Expected command list');
			const greet = list.children[0];
			const subshell = list.children[1];
			a.assert(greet?.kind === 'function', 'Expected function definition');
			a.assert(subshell?.kind === 'function', 'Expected function definition');
			a.assert(greet.body?.kind === 'group' && subshell.body?.kind === 'group', 'Expected function group body');

			a.equalValues(
				{
					kind: greet.kind,
					name: greet.name.value,
					body: greet.body.opener,
					start: greet.start,
					end: greet.end,
					redirects: greet.redirects.map(redirect => redirect.operator),
				},
				{
					kind: 'function',
					name: 'greet',
					body: '{',
					start: 0,
					end: 29,
					redirects: ['>'],
				},
			);
			a.equalValues(greet.children, [
				greet.name,
				greet.body,
				...greet.redirects,
			]);
			a.equalValues(subshell.body.opener, '(');
			a.equalValues(compiled.errors, []);
			a.equalValues(
				compiled.output,
				'greet() { echo hi ; } 2> errors\nsubshell() (echo ok)',
			);
		});

		it.should('parse direct shell case function bodies and preserve function redirects', (a: TestApi) => {
			const cmd = program();
			for (const space of [' ', '\n']) {
				const source = 'dispatch()' + space + 'case "$1" in build) printf ok ;; *) : ;; esac 2>errors';
				const compiled = cmd.compile(source);
				a.equalValues(compiled.errors, [], source);
				const list = compiled.ast.children[0];
				a.assert(list?.kind === 'list');
				const fn = list.children[0];
				a.assert(fn?.kind === 'function');
				a.assert(fn.body?.kind === 'case');
				a.equal(fn.body.arms.length, 2);
				a.equalValues(fn.children, [fn.name, fn.body, ...fn.redirects]);
				a.equal(fn.redirects.length, 1);
				const parsed = cmd.parse(compiled.output);
				a.equalValues(parsed.errors, []);
				a.equalValues(cmd.ir(compiled.ast), cmd.ir(parsed.root));
			}
			a.ok(program({ dialect: 'ide' }).parse('dispatch() case x in x) : ;; esac').errors.length);
		});

		it.should('parse POSIX conditionals as syntax', (a: TestApi) => {
			const parsed = program().parse('if test -f file; then cat file; fi');
			const list = parsed.root.children[0];
			a.assert(list?.kind === 'list', 'Expected command list');
			a.equalValues(parsed.errors, []);
			a.equalValues(list.children.map(node => node.kind), ['if']);
			const conditional = list.children[0];
			a.assert(conditional?.kind === 'if', 'Expected conditional');
			a.equalValues(conditional.children, [conditional.condition, conditional.body]);
			a.equalValues({ start: conditional.start, end: conditional.end }, { start: 0, end: 34 });
			a.equal(findNodeAtIndex(parsed.root, 3)?.kind, 'literal');
			a.equal(findNodeAtIndex(parsed.root, 19), conditional);
			a.equalValues(program().ir(parsed.root), [2, [IrKind.List, [], [
				IrKind.If,
				[IrKind.List, [IrSeparator.Semicolon], [IrKind.Command, [IrKind.Word, 'test'], [IrKind.Word, '-f'], [IrKind.Word, 'file']]],
				[IrKind.List, [IrSeparator.Semicolon], [IrKind.Command, [IrKind.Word, 'cat'], [IrKind.Word, 'file']]],
				null,
			]]]);
		});

		it.should('compile nested conditionals and every alternate branch', (a: TestApi) => {
			for (const source of [
				'if test -f file; then cat file; fi',
				'if test -f file; then cat file; elif test -f other; then cat other; elif true; then echo fallback; else echo missing; fi',
				'if true\nthen\nif false; then echo no; else echo yes; fi\nfi',
				'for p in one two; do if test -f "$p"; then cat "$p"; fi; done',
				'if true; then echo yes & else echo no; fi 2>errors',
				'if true; then echo "$(if false; then echo no; else echo yes; fi)"; fi',
				'if true; then cat <<EOF\nhello\nEOF\nfi',
			]) {
				const compiled = program().compile(source);
				a.equalValues(compiled.errors, []);
				const reparsed = program().parse(compiled.output);
				a.equalValues(reparsed.errors, []);
				a.equalValues(program().ir(reparsed.root), program().ir(compiled.ast));
			}
		});

		it.should('keep quoted keywords and keyword arguments as words', (a: TestApi) => {
			for (const source of ['"if" true; \'then\' echo; \\fi', 'echo if then elif else fi', 'if true; then echo if then elif else fi; fi']) {
				a.equalValues(program().parse(source).errors, []);
			}
			for (const [dialect, source] of [
				['posix', '"while" true; echo while do done; "done"'],
				['ide', 'if true; then echo; fi'],
				['ide', 'while true; do echo; done'],
			] as const) {
				const { root, errors } = program({ dialect }).parse(source);
				a.equalValues(errors, []);
				const list = root.children[0];
				a.assert(list?.kind === 'list', 'Expected list');
				a.equalValues(list.children.map(node => node.kind), ['command', 'command', 'command']);
			}
		});

		it.should('report malformed conditional syntax', a => {
			for (const source of [
				'if then echo; fi', 'if true; echo yes; fi', 'if true; then fi',
				'if true; then echo yes', 'if true; then echo yes; else fi',
				'if true; then echo yes; elif then echo no; fi',
				'then echo yes', 'else echo no', 'fi', 'if true; then echo; fi echo after',
				'if true; then if true; then echo; fi echo after; else echo; fi',
			]) a.ok(program().parse(source).errors.length, source);
		});

		it.should('parse nested if statements when a while loop is standalone or piped', (a: TestApi) => {
			const cmd = program();
			a.equalValues(cmd.parse('while true; do for x in a; do echo ok; done done').errors, []);
			a.equalValues(cmd.parse('while true; do if true; then echo ok; fi done').errors, []);
			function commands(node: Node): (string | undefined)[] {
				if (node.kind === 'command') {
					const head = node.parts[0];
					return [head?.kind === 'word' ? head.value : undefined];
				}
				return childNodes(node)?.flatMap(commands) ?? [];
			}
			for (const [source, position, conditionCommands, bodyCommands, redirectCount] of [
				['while true; do if true; then echo ok; fi; done', null, ['true'], ['true', 'echo'], 0],
				['printf "%s\\n" file | while read -r path; do if test -f "$path"; then cat "$path"; fi; done', 1, ['read'], ['test', 'cat'], 0],
				['while printf "%s\\n" file | grep file\ndo\nif true; then echo ok; fi\ndone <input', null, ['printf', 'grep'], ['true', 'echo'], 1],
				['while false; do if true; then echo ok; fi; done | cat', 0, ['false'], ['true', 'echo'], 0],
			] as const) {
				const parsed = cmd.parse(source);
				a.equalValues(parsed.errors.map(error => error.message), [], source);
				const list = parsed.root.children[0];
				a.assert(list?.kind === 'list', source);
				const first = list.children[0];
				const loop = position === null ? first : first?.kind === '|' ? first.children[position] : undefined;
				a.assert(loop?.kind === 'while', source);
				a.equal(loop.start, source.indexOf('while'));
				a.equal(loop.end, position === 0 ? source.indexOf(' | cat') : source.length);
				a.equal(loop.redirects.length, redirectCount);
				a.equalValues(loop.children, [loop.condition, loop.body, ...loop.redirects]);
				a.equalValues(commands(loop.children[0]), [...conditionCommands]);
				a.equalValues(commands(loop.children[1]), [...bodyCommands]);
				a.equal(loop.body.children[0]?.kind, 'if');
				const reparse = cmd.parse(compiler(parsed.root));
				a.equalValues(reparse.errors, []);
				const ir = cmd.ir(parsed.root);
				const firstIr = ir[1]?.[2];
				const loopIr = position === null ? firstIr : firstIr?.[0] === IrKind.Pipe ? firstIr[position === 0 ? 1 : 2] : undefined;
				a.equal(loopIr?.[0], IrKind.While);
				a.equalValues(cmd.ir(reparse.root), ir);
			}
		});

		it.should('compile while here-documents after a semicolon and newline', a => {
			const cmd = program();
			for (const source of [
				'while false; do if true; then echo ok; fi; done <<EOF;\npayload\nEOF\n',
				'while false; do cat <<EOF;\npayload\nEOF\ndone',
				'while cat <<EOF; do\npayload\nEOF\necho ok; done',
				'(while false; do echo ok; done <<EOF;\npayload\nEOF\n)',
				'{ while false; do echo ok; done <<EOF;\npayload\nEOF\n}',
				'for x in a; do while false; do echo ok; done <<EOF;\npayload\nEOF\ndone',
			]) {
				const compiled = cmd.compile(source);
				a.equalValues(compiled.errors, []);
				a.ok(compiled.output.includes('\npayload\nEOF'), compiled.output);
				const reparsed = cmd.parse(compiled.output);
				a.equalValues(reparsed.errors, []);
				a.equalValues(cmd.ir(reparsed.root), cmd.ir(compiled.ast));
			}
		});

		it.should('report malformed while syntax', a => {
			for (const source of [
				'while do echo ok; done',
				'while true do echo ok; done',
				'while true; do done',
				'while true; do echo ok',
				'while true; do if true; then echo ok; done',
				'while true; do echo ok | if true; then cat; fi echo after; done',
				'while true; do for x in a; do echo ok; done echo after; done',
				'while true; do echo ok done',
				'while true; do do echo ok; done',
				'while true; do echo ok; done; done',
				'printf file | while read -r path; do echo ok; done echo after',
			]) a.ok(program().parse(source).errors.length, source);
		});

		it.should('parse the reported case statement inside a for loop', (a: TestApi) => {
			const source = `for mode in unpooled-fallback no-fallback; do
  case "$mode" in
    unpooled-fallback) replacement='first' ;;
    no-fallback)      replacement='second' ;;
  esac
done`;
			const cmd = program();
			const parsed = cmd.parse(source);
			a.equalValues(parsed.errors.map(error => error.message), []);
			const list = parsed.root.children[0];
			a.assert(list?.kind === 'list');
			const loop = list.children[0];
			a.assert(loop?.kind === 'for');
			a.equal(loop.body.children.length, 1);
			const statement = loop.body.children[0];
			a.assert(statement?.kind === 'case');
			a.equal(statement.selector.children[0]?.kind, 'quoted');
			a.equalValues(statement.arms.map(({ patterns }) => patterns[0]?.value), ['unpooled-fallback', 'no-fallback']);

			const ir = cmd.ir(parsed.root);
			const loopIr = ir[1]?.[2];
			a.assert(loopIr?.[0] === IrKind.For);
			const caseIr = loopIr[3][2];
			a.assert(caseIr?.[0] === IrKind.Case);
			a.equalValues(caseIr[1], [
				IrKind.Word, '"$mode"', IrWordFlags.ParameterExpansion,
				[[IrKind.Quoted, '"', [[IrKind.ParameterExpansion, 'mode', '', null]]]],
			]);
			a.equalValues(caseIr[2], ([['unpooled-fallback', 'first'], ['no-fallback', 'second']] as const).map(([pattern, value]) => [
				[[IrKind.Word, pattern, 0, [[IrKind.Literal, pattern]]]],
				[IrKind.List, [], [IrKind.Command, [IrKind.Word, 'replacement=' + value]]],
			]));
			const reparsed = cmd.parse(compiler(parsed.root));
			a.equalValues(reparsed.errors, []);
			a.equalValues(cmd.ir(reparsed.root), ir);
		});

		it.should('expose case patterns, substitutions, arm commands and redirects to AST traversal', a => {
			const source = 'case "$(echo selector)" in ($(echo pattern)|"*"|a*) echo first >first.log ;; *) echo second ; esac 2>"$(echo redirect)"';
			const cmd = program();
			const parsed = cmd.parse(source);
			a.equalValues(parsed.errors, []);
			function collect(node: Node): string[] {
				const childValues = childNodes(node)?.flatMap(collect) ?? [];
				if (node.kind === 'redirect') return [node.operator, ...childValues];
				if (node.kind === 'command') {
					const argument = node.parts[1];
					if (argument?.kind === 'word') return [argument.value ?? '', ...childValues];
				}
				return childValues;
			}
			a.equalValues(collect(parsed.root), ['selector', 'pattern', 'first', '>', 'second', '>', 'redirect']);

			const alternative = cmd.ir(parsed.root)[1]?.[2];
			if (alternative?.[0] === IrKind.Case) {
				const patterns = alternative[2][0]?.[0];
				a.equalValues(patterns?.slice(1), [
					[IrKind.Word, '*', 0, [[IrKind.Quoted, '"', [[IrKind.Literal, '*']]]]],
					[IrKind.Word, 'a*', IrWordFlags.Other, [[IrKind.Literal, 'a'], [IrKind.Pattern, '*']]],
				]);
			} else a.ok(false, 'Expected case IR');
		});

		it.should('keep case arm parentheses inside shell substitutions', (a: TestApi) => {
			const body = 'case "$mode" in fast) printf fast ;; *) printf slow ;; esac';
			for (const [source, kind] of [
				[`label="$(${body})" tail`, 'commandSubstitution'],
				[`cat <(${body}) tail`, 'processSubstitution'],
			] as const) {
				const cmd = program();
				const parsed = cmd.parse(source);
				a.equalValues(parsed.errors.map(error => error.message), [], source);
				const substitution = findNodeAtIndex(parsed.root, source.indexOf(body) - 2);
				a.assert(substitution?.kind === kind, source);
				const list = substitution.body.children[0];
				a.assert(list?.kind === 'list');
				const statement = list.children[0];
				a.assert(statement?.kind === 'case');
				a.equal(statement.arms.length, 2);
				a.equal(source.slice(substitution.body.start, substitution.body.end), body);
				const reparsed = cmd.parse(compiler(parsed.root));
				a.equalValues(reparsed.errors, []);
				a.equalValues(cmd.ir(reparsed.root), cmd.ir(parsed.root));
			}
		});

		it.should('expose a continued command substitution in a case selector', (a: TestApi) => {
			const source = 'case "$\\\n(printf x)" in x) : ;; esac';
			const cmd = program();
			const compiled = cmd.compile(source);
			a.equalValues(compiled.errors, []);
			const start = source.indexOf('$');
			const part = findNodeAtIndex(compiled.ast, start);
			a.assert(part?.kind === 'commandSubstitution');
			a.equal(part.start, start);
			a.equal(part.body.line, 1);
			a.equal(compiler(part.body), 'printf x');
			const roundTrip = cmd.parse(compiled.output);
			a.equalValues(roundTrip.errors, []);
			a.equalValues(cmd.ir(roundTrip.root), cmd.ir(compiled.ast));
		});

		it.should('round-trip shell case variants', a => {
			const cmd = program();
			for (const source of [
				'case x in esac',
				'case x in (esac) ;; "*" | a*) echo hi; esac',
				'case x in x) case y in y) echo nested ;; esac ;; esac',
				'echo value | case x in x) cat; esac <input',
				'case x in x) echo x\n;; *) esac',
				'case x in x) cat <<EOF ;;\nbody\nEOF\nesac',
				'cat <<EOF; case x in\nbody\nEOF\nx) : ;; esac',
			]) {
				const compiled = cmd.compile(source);
				a.equalValues(compiled.errors, [], source);
				const reparsed = cmd.parse(compiled.output);
				a.equalValues(reparsed.errors, [], compiled.output);
				a.equalValues(cmd.ir(reparsed.root), cmd.ir(compiled.ast), source);
			}
		});

		it.should('preserve trailing escapes on case arm redirect targets', a => {
			const cmd = program();
			for (const suffix of ['\\\n', '\\ ']) {
				const source = "case x in x) printf '%s' ok >result.txt" + suffix + ';; esac';
				const compiled = cmd.compile(source);
				a.equalValues(compiled.errors, []);
				a.ok(compiled.output.includes('result.txt' + suffix), compiled.output);
				const roundTrip = cmd.parse(compiled.output);
				a.equalValues(roundTrip.errors, []);
				a.equalValues(cmd.ir(roundTrip.root), cmd.ir(compiled.ast));
			}
		});

		it.should('reject malformed and unsupported shell case syntax', a => {
			for (const source of [
				'case', 'case x x) : ;; esac', 'case x in x : ;; esac',
				'case x in x|) : ;; esac', 'case x in x) : ;;',
				'case x in x) :; ; esac', 'case x in x) : ;& esac',
				'case x in x) : ;;& esac', 'case x in esac) : ;; esac',
				'case x in x) : ;; esac echo misplaced', 'echo x ;; echo y',
			]) a.ok(program().parse(source).errors.length, source);
		});

		it.should('keep case contextual and leave IDE commands unchanged', a => {
			for (const [dialect, source] of [
				['posix', '"case" x; echo case in esac; "esac"'],
				['ide', 'case x; in; esac'],
			] as const) {
				const { root, errors } = program({ dialect }).parse(source);
				a.equalValues(errors, []);
				const list = root.children[0];
				a.equalValues(list?.kind === 'list' && list.children.map(node => node.kind), ['command', 'command', 'command']);
			}
		});

		it.should('diagnose unsupported shell command prefixes in case statements', a => {
			for (const source of [
				'case x in x) ! printf x ;; esac',
				'case x in x) time printf x ;; esac',
				'case x in x) coproc printf x ;; esac',
				'case x in x) ti\\\nme printf x ;; esac',
				'case x in x) \\\n ! printf x ;; esac',
				'case "$( ! printf x )" in x) : ;; esac',
				'case x in x) cat <<EOF ;; esac\n$( ! printf x )\nEOF',
			]) a.ok(program().parse(source).errors.some(error => error.message.includes('pipeline prefix')), source);
			for (const source of [
				'case x in x) echo ! time coproc ;; esac',
				'case x in x) "time" printf x ;; esac',
			]) a.equalValues(program().parse(source).errors, [], source);
		});

		it.should('preserve a case command head after a standalone line continuation', (a: TestApi) => {
			const source = 'case x in x) \\\n  printf x ;; esac';
			const compiled = program().compile(source);
			a.equalValues(compiled.errors, []);
			const list = compiled.ast.children[0];
			a.assert(list?.kind === 'list');
			const statement = list.children[0];
			a.assert(statement?.kind === 'case');
			const command = statement.arms[0]?.body.children[0];
			a.assert(command?.kind === 'command');
			const head = command.parts[0];
			a.assert(head?.kind === 'word');
			a.equal(head.value, 'printf');
			a.equal(head.start, source.indexOf('printf'));
			a.equal(head.line, 1);
			a.equal(compiled.output, 'case x in (x) printf x ;; esac');
		});

		it.should('diagnose unsupported assignment prefixes in case commands', a => {
			for (const assignment of ['MO\\\nDE=1', 'MODE\\\n=1', 'MODE+=1']) {
				const source = 'case x in x) FIRST=1 ' + assignment + ' printf x ;; esac';
				a.ok(program().parse(source).errors.some(error => error.message.includes('assignment prefix')), source);
			}
			const source = 'case x in x) MODE=va\\\nlue printf x ;; esac';
			a.equalValues(program().parse(source).errors, []);
		});

		it.should('keep continued file descriptors attached to case redirects', a => {
			const cmd = program();
			for (const source of [
				'case x in x) printf x 2\\\n>errors.log ;; esac',
				'case x in x) : ;; esac 2\\\n>errors.log',
			]) {
				const compiled = cmd.compile(source);
				a.equalValues(compiled.errors, []);
				a.ok(compiled.output.includes('2\\\n> errors.log'), compiled.output);
				const roundTrip = cmd.parse(compiled.output);
				a.equalValues(roundTrip.errors, []);
				a.equalValues(cmd.ir(roundTrip.root), cmd.ir(compiled.ast));
			}
		});

		it.should('keep legacy continuation handling in scripts without a parsed case', a => {
			for (const prefix of ['', 'echo "text; case file"; ']) {
				const source = prefix + 'printf x 2\\\n>errors.log';
				const compiled = program().compile(source);
				a.equalValues(compiled.errors, []);
				a.ok(compiled.output.endsWith('printf x 2\\\n > errors.log'), compiled.output);
			}
		});

		it.should('keep legacy non-case list and brace emission in both dialects', a => {
			for (const dialect of ['posix', 'ide'] as const) {
				const cmd = program({ dialect });
				const redirect = cmd.compile('printf x >result.txt\\ ');
				a.equalValues(redirect.errors, []);
				a.equal(redirect.output, 'printf x > result.txt\\');
				const group = cmd.compile('{ printf x\n}');
				a.equalValues(group.errors, []);
				a.equal(group.output, '{ printf x ; }');
			}
		});

		it.should('require a command separator before a closing brace in a case arm', a => {
			const cmd = program();
			for (const body of [
				'{ printf ok }', 'f() { printf ok }', '{ printf esac }',
				'{ case inner in inner) printf ok ;; esac >out }',
				'{ (printf ok) | cat }',
			]) a.ok(cmd.parse('case outer in outer) ' + body + ' ;; esac').errors.some(error =>
				error.message.includes('Expected command separator')));
			for (const body of [
				'{ printf ok; }', '{ printf ok\n}', 'f() { printf ok; }',
				'{ case inner in inner) printf ok ;; esac }',
				'{ if true; then :; fi }', '{ for x in a; do :; done }',
				'{ while false; do :; done }', '{ { printf ok; } }',
				'{ f() (printf ok) }', '{ printf ok | (cat) }',
				'{ true && case inner in inner) printf ok ;; esac }',
			]) {
				const source = 'case outer in outer) ' + body + ' ;; esac';
				const compiled = cmd.compile(source);
				a.equalValues(compiled.errors, [], source);
				const roundTrip = cmd.parse(compiled.output);
				a.equalValues(roundTrip.errors, [], compiled.output);
				a.equalValues(cmd.ir(roundTrip.root), cmd.ir(compiled.ast), source);
			}
		});

		it.should('reject commands with ordinary words attached to a compound group in a case arm', a => {
			const cmd = program();
			for (const body of ['(printf ok) printf next', 'printf before (printf ok)', '{ printf ok; } printf next',
				'>out (printf ok)', '(printf ok) (printf next)']) {
				const source = 'case x in x) ' + body + ' ;; esac';
				a.ok(cmd.parse(source).errors.some(error => error.message.includes('command separator')), source);
			}
			for (const body of ['(printf ok) >out', '{ printf ok; } >out', '(printf ok); printf next'])
				a.equalValues(cmd.parse('case x in x) ' + body + ' ;; esac').errors, [], body);
		});

		it.should('recognize esac after a final compound group without a trailing arm terminator', a => {
			const cmd = program();
			for (const body of ['(printf ok)', '{ printf ok; }', 'false || (printf ok)', 'f() (printf ok)']) {
				const source = 'case x in x) ' + body + ' esac';
				const compiled = cmd.compile(source);
				a.equalValues(compiled.errors, [], source);
				const reparsed = cmd.parse(compiled.output);
				a.equalValues(reparsed.errors, []);
				a.equalValues(cmd.ir(compiled.ast), cmd.ir(reparsed.root));
			}
			for (const body of ['(printf ok) >out', '(printf ok) | printf', 'printf'])
				a.ok(cmd.parse('case x in x) ' + body + ' esac').errors.length);
			a.equalValues(cmd.parse('case x in x) printf esac ;; esac').errors, []);
		});

		it.should('reject empty compound groups but allow empty case arms', a => {
			const cmd = program();
			for (const body of ['{ }', '( )', 'f() { }', '{ # comment\n }'])
				a.ok(cmd.parse('case x in x) ' + body + ' ;; esac').errors.some(e => e.message.includes('compound group body')), body);
			a.equalValues(cmd.parse('case x in x) ;; esac').errors, []);
		});

		it.should('validate nested case groups once at their script positions', a => {
			const cmd = program();
			const inner = 'case y in y) { printf ok } ;; esac';
			for (const source of [
				'case x in x) echo "$(' + inner + ')" ;; esac',
				'case x in x) echo `' + inner + '` ;; esac',
				'case x in x) cat <<EOF\n$(' + inner + ')\nEOF\n;; esac',
			]) {
				const errors = cmd.parse(source).errors.filter(e => e.message.includes('Expected command separator before'));
				a.equal(errors.length, 1, source);
				a.equal(errors[0]?.position.source, source);
				a.equal(errors[0]?.position.start, source.indexOf('{'));
			}
		});

		it.should('fold unquoted line continuations in case keywords and arm terminators', a => {
			const cmd = program();
			const join = '\\\n';
			for (const source of [
				'case' + join + ' x in x) : ;; esac',
				'ca' + join + 'se x i' + join + 'n x) : ;; es' + join + 'ac',
				'case x in x) printf a ;' + join + join + '; *) printf b ;; esac',
				'echo "$(ca' + join + 'se x in x) : ;' + join + '; esac)"',
			]) {
				const compiled = cmd.compile(source);
				a.equalValues(compiled.errors, [], source);
				const reparsed = cmd.parse(compiled.output);
				a.equalValues(reparsed.errors, []);
				a.equalValues(cmd.ir(compiled.ast), cmd.ir(reparsed.root));
			}
			a.ok(cmd.parse('case x in x) : ;' + join + ';& esac').errors.length);
			a.equalValues(cmd.parse('case x in x) : ;; (es' + join + 'ac) : ;; esac').errors, []);
			a.equalValues(cmd.parse('"ca' + join + 'se" x in').errors, []);
		});

		it.should('expose continued process substitutions in case arms', a => {
			const join = '\\\n';
			const src = 'diff <' + join + '(printf expected) >' + join + '(cat)';
			const cmd = program();
			const source = 'case x in x) ' + src + ' ;; esac';
			const compiled = cmd.compile(source);
			a.equalValues(compiled.errors, []);
			const bodies: string[] = [];
			const inspect = (node: Node) => {
				if (node.kind === 'processSubstitution') bodies.push(source.slice(node.body.start, node.body.end));
				for (const child of childNodes(node) ?? []) inspect(child);
			};
			inspect(compiled.ast);
			a.equalValues(bodies, ['printf expected', 'cat']);
			const reparsed = cmd.parse(compiled.output);
			a.equalValues(reparsed.errors, []);
			a.equalValues(cmd.ir(compiled.ast), cmd.ir(reparsed.root));
			for (const dialect of ['posix', 'ide'] as const) {
				const legacy = program({ dialect }).parse(src);
				a.equalValues(legacy.errors, []);
				bodies.length = 0;
				inspect(legacy.root);
				a.equalValues(bodies, []);
			}
		});

		it.should('preserve final subshell newlines in case arm IR', a => {
			const cmd = program();
			for (const body of ['(printf ok\n)', '(cat <<EOF\ntext\nEOF\n)']) {
				const source = 'case x in x) ' + body + ' ;; esac';
				const compiled = cmd.compile(source);
				a.equalValues(compiled.errors, [], source);
				const reparsed = cmd.parse(compiled.output);
				a.equalValues(reparsed.errors, []);
				a.equalValues(cmd.ir(compiled.ast), cmd.ir(reparsed.root));
			}
			a.equal(cmd.compile('(printf ok\n)').output, '(printf ok)');
		});

		it.should('recognize continued redirects in a case arm', a => {
			const cmd = program();
			const join = '\\\n';
			for (const [before, after, operator] of [
				['printf ok >', '>result.txt', '>>'],
				['cat <', '<-' + join + 'EOF\n\tbody\n\tEOF\n', '<<-'],
				['printf ok >', '&2', '>&'],
			]) {
				const src = 'case x in x) ' + before + join + after + ' ;; esac';
				const compiled = cmd.compile(src);
				a.equalValues(compiled.errors, [], src);
				a.ok(compiled.output.includes(operator + ' '));
				const reparsed = cmd.parse(compiled.output);
				a.equalValues(reparsed.errors, []);
				a.equalValues(cmd.ir(compiled.ast), cmd.ir(reparsed.root));
			}
			for (const dialect of ['posix', 'ide'] as const)
				a.equal(program({ dialect }).compile('printf ok >' + join + '>result.txt').output,
					'printf ok > ' + join + ' > result.txt');
		});

		it.should('keep real case arm newlines after a continued redirect target', a => {
			const cmd = program();
			const src = 'case x in x) printf ok >result.txt\\\n\n;; esac';
			const compiled = cmd.compile(src);
			a.equalValues(compiled.errors, []);
			const reparsed = cmd.parse(compiled.output);
			a.equalValues(reparsed.errors, []);
			a.equalValues(cmd.ir(compiled.ast), cmd.ir(reparsed.root));
		});

		it.should('preserve final list newlines in a case script', a => {
			const cmd = program();
			const statement = 'case "$mode" in first) printf ok ;; *) : ;; esac';
			for (const source of [
				'for mode in first second; do\n' + statement + '\ndone\n',
				'(' + statement + '\n)',
				statement + '\nprintf after\n',
				statement + '\ncat <<EOF\nbody\nEOF\n',
			]) {
				const compiled = cmd.compile(source);
				a.equalValues(compiled.errors, [], source);
				const reparsed = cmd.parse(compiled.output);
				a.equalValues(reparsed.errors, []);
				a.equalValues(cmd.ir(compiled.ast), cmd.ir(reparsed.root));
			}
			for (const dialect of ['posix', 'ide'] as const)
				a.equal(program({ dialect }).compile('printf ok\n').output, 'printf ok');
		});

		it.should('keep compound-list separators after commands following a case statement', a => {
			const cmd = program();
			const body = 'case x in x) : ;; esac\nprintf ok >result.txt\\\n\n';
			for (const source of ['for x in x; do\n' + body + 'done', 'if true; then\n' + body + 'fi',
				'while false; do\n' + body + 'done', '{\n' + body + '}']) {
				const compiled = cmd.compile(source);
				a.equalValues(compiled.errors, [], source);
				const reparsed = cmd.parse(compiled.output);
				a.equalValues(reparsed.errors, []);
				a.equalValues(cmd.ir(compiled.ast), cmd.ir(reparsed.root));
			}
		});

		it.should('round-trip command ordering and compound boundaries in case scripts', a => {
			const cmd = program();
			const statement = 'case "$mode" in build) make >build.log all ;; esac';
			for (const source of [
				statement,
				'( (' + statement + ') )',
				'for mode in build; do ' + statement + ' done',
				'if true; then ' + statement + ' fi',
			]) {
				const compiled = cmd.compile(source);
				a.equalValues(compiled.errors, [], source);
				const reparsed = cmd.parse(compiled.output);
				a.equalValues(reparsed.errors, []);
				a.equalValues(cmd.ir(compiled.ast), cmd.ir(reparsed.root));
			}
			a.ok(cmd.compile('( (' + statement + ') )').output.startsWith('( ('));
			a.ok(cmd.compile('((ready)); ' + statement).output.startsWith('((ready))'));
			a.equal(cmd.compile('make >build.log all').output, 'make all > build.log');
		});

		it.should('diagnose IDE-only return annotations in shell case arms', a => {
			const cmd = program();
			const declaration = 'f(): string { :; }';
			const statement = 'case x in x) : ;; esac';
			for (const source of ['case x in x) ' + declaration + ' ;; esac',
				declaration + '; ' + statement, statement + '; ' + declaration]) {
				const result = cmd.compile(source);
				a.ok(result.errors.some(e => e.message.includes('return annotation')), source);
			}
			a.equalValues(cmd.parse(declaration + '; echo "quoted; case x"').errors, []);
			for (const dialect of ['posix', 'ide'] as const)
				a.equalValues(program({ dialect }).parse(declaration).errors, []);
			a.equalValues(cmd.compile('case x in x) f() { :; } ;; esac').errors, []);
		});

		it.should('diagnose unsupported shell constructs throughout scripts containing a case', a => {
			const statement = 'case x in x) : ;; esac';
			for (const [body, message] of [
				['! printf x', 'pipeline prefix'],
				['time printf x', 'pipeline prefix'],
				['exec {logfd}>build.log', 'variable-descriptor redirect'],
				['((ready))', 'arithmetic command'],
			] as const) {
				for (const source of [statement + '; ' + body, body + '; ' + statement,
					statement + '; echo "$( ' + body + ' )"'])
					a.ok(program().parse(source).errors.some(e => e.message.includes(message)), source);
				for (const dialect of ['posix', 'ide'] as const)
					a.equalValues(program({ dialect }).parse(body).errors, []);
			}
		});

		it.should('require a separator before a compound closer when a case command has redirects', a => {
			const cmd = program();
			const statement = 'case x in x) : ;; esac';
			const prefix = 'for x in x; do ' + statement;
			for (const source of [prefix + ' >build.log done',
				'if true; then ' + statement + ' >build.log fi',
				'for x in x; do if true; then :; fi >build.log done; ' + statement])
				a.ok(cmd.parse(source).errors.some(e => e.message.includes('Expected command separator')), source);
			for (const source of [prefix + ' done', prefix + ' >build.log; done',
				prefix + ' >build.log\n done'])
				a.equalValues(cmd.parse(source).errors, [], source);
		});

		it.should('recognize enclosing list closers after unredirected groups in case scripts', a => {
			const cmd = program();
			const group = '(case x in x) : ;; esac)';
			for (const source of ['for x in x; do ' + group + ' done', 'if ' + group + ' then :; fi',
				'if true; then { ' + group + '; } fi', 'while true; do ' + group + ' done']) {
				const compiled = cmd.compile(source);
				a.equalValues(compiled.errors, [], source);
				const reparsed = cmd.parse(compiled.output);
				a.equalValues(reparsed.errors, []);
				a.equalValues(cmd.ir(compiled.ast), cmd.ir(reparsed.root));
			}
			a.ok(cmd.parse('for x in x; do ' + group + ' >out done').errors.length);
			a.ok(cmd.parse('for x in x; do (echo case) done').errors.length);
		});

		it.should('report a missing here-document at EOF in both dialects', a => {
			for (const dialect of ['posix', 'ide'] as const) {
				const source = 'cat <<EOF\n';
				const error = program({ dialect }).parse(source).errors.find(e => e.message.includes('Unterminated here document'));
				a.equal(error?.position.start, source.length);
				a.equal(error?.position.line, 1);
			}
		});

		it.should('diagnose Bash combined-output redirects in and after case arms', a => {
			for (const operator of ['&>', '&>>', '&\\\n>']) {
				for (const source of [
					"case x in x) printf '%s' ok " + operator + 'build.log ;; esac',
					'case x in x) : ;; esac ' + operator + 'build.log',
				]) a.ok(program().parse(source).errors.some(error => error.message.includes('combined-output redirect')), source);
			}
			a.equalValues(program().parse("case x in x) printf '%s' ok & >build.log ;; esac").errors, []);
		});

		it.should('diagnose a combined-output redirect at the end of a case pipeline or AND/OR list', a => {
			for (const operator of ['|', '&&', '||']) {
				const source = 'case x in x) echo x ;; esac ' + operator + ' tee &>build.log';
				a.ok(program().parse(source).errors.some(error => error.message.includes('combined-output redirect')), source);
				a.equalValues(program().parse(source.replace('&>', '& >')).errors, []);
			}
		});

		it.should('diagnose combined-output redirects on commands with case substitutions', a => {
			const body = 'case x in x) echo x ;; esac';
			for (const source of [
				'printf "%s" "$(' + body + ')" &>build.log',
				'cat <(' + body + ') &>>build.log',
				'cat <<EOF &>build.log\n$(' + body + ')\nEOF',
			]) a.ok(program().parse(source).errors.some(error => error.message.includes('combined-output redirect')), source);
			a.equalValues(program().parse('printf "%s" "$(echo x)" &>build.log').errors, []);
		});

		it.should('diagnose combined-output redirects with case substitutions in the target', a => {
			for (const op of ['&>', '&>>', '&' + String.fromCharCode(92, 10) + '>']) {
				const source = 'printf x ' + op + '"$(case x in x) echo build.log ;; esac)"';
				a.ok(program().parse(source).errors.some(error => error.message.includes('combined-output redirect')), source);
				a.equalValues(program().parse(source.replace(op, '& >')).errors, []);
			}
		});

		it.should('diagnose combined-output redirects throughout scripts that contain a case', a => {
			const statement = 'case x in x) : ;; esac';
			for (const source of [
				statement + '; printf x &>build.log',
				'printf x &>>build.log; ' + statement,
				'echo "$(printf x &>build.log)"; echo "$(' + statement + ')"',
				"echo `printf x &>build.log`; " + statement,
				'cat <<EOF\n$(printf x &>build.log)\nEOF\n' + statement,
				statement + '; printf x &>one.log; printf y &>>two.log',
				statement + '; &>build.log',
				'echo "$( &>build.log )"; ' + statement,
			]) {
				const errors = program().parse(source).errors.filter(error => error.message.includes('combined-output redirect'));
				a.equal(errors.length, 1, source);
				a.equal(errors[0]?.position.source, source);
			}
			for (const source of ['printf x &>build.log', 'echo "case x in x) : ;; esac"; printf x &>build.log',
				'echo "$(printf x &>build.log)"', statement + '; printf x & >build.log'])
				a.equalValues(program().parse(source).errors, [], source);
		});

		it.should('diagnose unsupported Bash conditional commands in case arms', a => {
			const source = 'case x in x) [[ "$label" > build.log ]] ;; esac';
			a.ok(program().parse(source).errors.some(error => error.message.includes('Bash conditional')));
			a.equalValues(program().parse(source.replace('[[', '"[["')).errors, []);
		});

		it.should('preserve existing arithmetic command emission outside case arms', a => {
			const compiled = program().compile('((ready)) && publish');
			a.equalValues(compiled.errors, []);
			a.equal(compiled.output, '((ready)) && publish');
		});

		it.should('diagnose unsupported Bash arithmetic commands in case arms', a => {
			for (const opener of ['((', '(' + String.fromCharCode(92, 10) + '(']) {
				const source = 'case x in x) ' + opener + ' available > required + 1 )) && publish ;; esac';
				a.ok(program().parse(source).errors.some(error => error.message.includes('Bash arithmetic command')), source);
			}
			const cmd = program();
			const compiled = cmd.compile('case x in x) ( ( echo x ) ) ;; esac');
			a.equalValues(compiled.errors, []);
			const reparsed = cmd.parse(compiled.output);
			a.equalValues(reparsed.errors, []);
			a.equalValues(cmd.ir(reparsed.root), cmd.ir(compiled.ast));
		});

		it.should('decode continued ANSI-C quoting in shell case command words', (a: TestApi) => {
			const source = "case x in x) $" + String.fromCharCode(92, 10) + "'printf' x ;; esac";
			const cmd = program();
			const parsed = cmd.parse(source);
			a.equalValues(parsed.errors, []);
			const command = findNodeAtIndex(parsed.root, source.indexOf('$'));
			a.assert(command?.kind === 'quoted');
			a.equal(command.quote, "$'");
			const reparsed = cmd.parse(compiler(parsed.root));
			a.equalValues(reparsed.errors, []);
			a.equalValues(cmd.ir(reparsed.root), cmd.ir(parsed.root));
		});

		it.should('diagnose unsupported adjacent variable-descriptor redirects in case arms', a => {
			for (const word of ['{logfd}', '{lo\\\ngfd}', '{logfd}\\\n']) {
				const source = 'case x in x) exec ' + word + '>build.log ;; esac';
				a.ok(program().parse(source).errors.some(error => error.message.includes('variable-descriptor redirect')), source);
			}
			for (const source of ['case x in x) echo "{logfd}">build.log ;; esac', 'case x in x) echo {logfd} >build.log ;; esac'])
				a.equalValues(program().parse(source).errors, [], source);
		});

		it.should('parse POSIX for loops as loop nodes', (a: TestApi) => {
			const source = 'for item in one two; do echo "$item"; done';
			const cmd = program();
			const parsed = cmd.parse(source);
			const list = parsed.root.children[0];
			a.assert(list?.kind === 'list', 'Expected command list');
			const loop = list.children[0];
			a.assert(loop?.kind === 'for', 'Expected for loop');
			a.assert(loop.words, 'Expected explicit loop words');
			a.equalValues(loop.variable.value, 'item');
			a.equalValues(loop.words.map(word => word.value), ['one', 'two']);
			a.equalValues(loop.body.children.length, 1);
			a.equalValues(loop.children, [loop.variable, ...loop.words, loop.body]);
			a.equalValues(
				{ start: loop.start, end: loop.end },
				{ start: 0, end: source.length },
			);
			a.equal(findNodeAtIndex(parsed.root, 4), loop.variable.children[0]);
			a.equal(findNodeAtIndex(parsed.root, 9), loop);
			a.equal(findNodeAtIndex(parsed.root, 24)?.kind, 'literal');
			a.equalValues(parsed.errors, []);
			a.equalValues(
				program().compile('for outer; do echo; done').output,
				'for outer; do echo ; done',
			);
			a.equalValues(
				program().compile('for inner in; do echo; done').output,
				'for inner in; do echo ; done',
			);
			a.equalValues(
				program().compile('for job; do run & done').output,
				'for job; do run & done',
			);
			a.equalValues(
				cmd.compile(source).output,
				'for item in one two; do echo "$item" ; done',
			);
			a.equalValues(cmd.ir(parsed.root), [
				2,
				[
					IrKind.List,
					[],
					[
						IrKind.For,
						[IrKind.Word, 'item'],
						[[IrKind.Word, 'one'], [IrKind.Word, 'two']],
						[
							IrKind.List,
							[IrSeparator.Semicolon],
							[
								IrKind.Command,
								[IrKind.Word, 'echo'],
								[IrKind.Word, '"$item"', IrWordFlags.ParameterExpansion, [[IrKind.Quoted, '"', [[IrKind.ParameterExpansion, 'item', '', null]]]]],
							],
						],
					],
				],
			]);
		});

		it.should('emit pending here documents at the for header newline', (a: TestApi) => {
			const cmd = program();
			const document = '\npayload\nEOF\n';
			for (const [keyword, header, emittedHeader = header] of [
				['while', `for x in a;${document}`],
				['if', `for x in a${document}`, `for x in a;${document}`],
				['if', `for x${document}in a; `],
				['if', `for x${document}`],
			] as const) {
				const [startBody, end] = keyword === 'while' ? ['do', 'done'] : ['then', 'fi'];
				const source = `${keyword} cat <<EOF; ${startBody} ${header}do echo ok; done; ${end}`;
				const { ast, output, errors } = cmd.compile(source);
				a.equalValues(errors, []);
				const list = ast.children[0];
				a.assert(list?.kind === 'list', 'Expected command list');
				const outer = list.children[0];
				a.assert(outer?.kind === keyword, 'Expected outer compound command');
				const condition = outer.condition.children[0];
				a.equal(outer.body.children[0]?.kind, 'for');
				a.assert(condition?.kind === 'command', 'Expected condition command');
				const redirect = condition.redirects[0];
				a.equal(redirect?.body?.value, 'payload\n');
				a.equal(redirect?.children.at(-1), redirect?.body);
				a.equal(output, `${keyword} cat << EOF ; ${startBody} ${emittedHeader}do echo ok ; done ; ${end}`);
				const reparsed = cmd.parse(output);
				a.equalValues(reparsed.errors, []);
				a.equalValues(cmd.ir(reparsed.root), cmd.ir(ast));
			}
		});

		it.should('parse omitted, empty, and nested POSIX for lists', (a: TestApi) => {
			const parsed = program().parse(
				'for outer\ndo for inner in; do echo ok; done; done',
			);
			const list = parsed.root.children[0];
			a.assert(list?.kind === 'list', 'Expected command list');
			const outer = list.children[0];
			a.assert(outer?.kind === 'for', 'Expected outer for loop');
			a.equalValues(outer.words, undefined);
			const inner = outer.body.children[0];
			a.assert(inner?.kind === 'for', 'Expected inner for loop');
			a.equalValues(inner.words, []);
			a.equalValues(parsed.errors, []);

			const ide = program({ dialect: 'ide' }).parse(
				'for item in one; do echo; done',
			);
			const ideList = ide.root.children[0];
			a.assert(ideList?.kind === 'list', 'Expected IDE command list');
			a.equalValues(ideList.children.map(node => node.kind), [
				'command',
				'command',
				'command',
			]);
		});

		it.should('preserve redirects after POSIX for loops', (a: TestApi) => {
			const source = 'for x in a; do echo "$x"; done 2>summary';
			const cmd = program();
			const compiled = cmd.compile(source);
			a.equalValues(compiled.errors, []);
			const list = compiled.ast.children[0];
			a.assert(list?.kind === 'list');
			const loop = list.children[0];
			a.assert(loop?.kind === 'for');
			a.equal(loop.children.at(-1)?.kind, 'redirect');
			a.equalValues(cmd.ir(cmd.parse(compiled.output).root), cmd.ir(compiled.ast));
		});

		it.should('report malformed POSIX for loops', a => {
			const messages = (source: string) =>
				program().parse(source).errors.map(error => error.message);
			a.equalValues(messages('for; do echo; done'), [
				'Expected shell word',
				'Unexpected "do"',
				'Unexpected "done"',
			]);
			a.equalValues(messages('for bad-name; do echo; done'), [
				'Expected portable loop variable',
				'Unexpected "do"',
				'Unexpected "done"',
			]);
			a.equalValues(messages('for item do echo; done'), [
				'Expected ";" or newline before "do"',
				'Unexpected "done"',
			]);
			a.equalValues(messages('for item; echo; done'), ['Expected "do"', 'Unexpected "done"']);
			a.equalValues(messages('for item; do echo'), ['Expected "done"']);
			a.equalValues(messages('for item; do done'), ['Expected loop body']);
		});

		it.should('traverse function definitions through shared AST children', (a: TestApi) => {
			const root = program().parse('greet() { echo hi; }').root;
			const list = root.children[0];
			a.assert(list?.kind === 'list', 'Expected command list');
			const fn = list.children[0];
			a.assert(fn?.kind === 'function', 'Expected function definition');

			a.equal(findNodeAtIndex(root, 0), fn.name.children[0]);
			a.equal(findNodeAtIndex(root, 7), fn);
			a.equal(findNodeAtIndex(root, 8), fn.body);
			a.equal(findNodeAtIndex(root, 10)?.kind, 'literal');
			a.equal(findNodeAtIndex(root, 19), fn.body);
		});

		it.should('report malformed POSIX function definitions', a => {
			const messages = (src: string) =>
				program()
					.parse(src)
					.errors.map(error => error.message);

			a.equalValues(messages('greet()'), ['Expected function body']);
			a.equalValues(messages('greet() { echo'), [
				'Expected "}" but got "eof"',
			]);
			a.equalValues(messages('not-portable() { echo; }')[0],
				'Expected portable function name',
			);
		});

		it.should('preserve POSIX parsing by default', (a: TestApi) => {
			const root = program().parse('type File = string').root;
			const list = root.children[0];
			a.assert(list?.kind === 'list', 'Expected command list');
			const command = list.children[0];
			a.assert(command?.kind === 'command', 'Expected POSIX command');
			a.equalValues(
				command.parts.map(part => part.kind === 'word' ? part.value : undefined),
				['type', 'File', '=', 'string'],
			);
			const invocationRoot = program().parse('core.open! file').root;
			const invocationList = invocationRoot.children[0];
			a.assert(invocationList?.kind === 'list', 'Expected invocation list');
			const invocation = invocationList.children[0];
			a.assert(invocation?.kind === 'command', 'Expected POSIX invocation');
			a.equalValues(
				invocation.parts.map(part => part.kind === 'word' ? part.value : undefined),
				['core.open!', 'file'],
			);
		});

		it.should('expose typed declarations in the IDE dialect', (a: TestApi) => {
			const source = [
				'type File=string',
				'type Directory = string',
				'open(file: File, directory: Directory): string { echo ok; }',
				'open README.md src',
			].join('\n');
			const parsed = program({ dialect: 'ide' }).parse(source);
			const list = parsed.root.children[0];
			a.assert(list?.kind === 'list', 'Expected command list');
			const [file, directory, fn, invocation] = list.children;
			a.assert(file?.kind === 'typealias', 'Expected File alias');
			a.assert(directory?.kind === 'typealias', 'Expected Directory alias');
			a.assert(fn?.kind === 'function', 'Expected typed function');
			a.assert(fn.returnType, 'Expected return type');
			a.assert(fn.body, 'Expected function body');
			a.assert(invocation?.kind === 'command', 'Expected function invocation');

			a.equalValues(
				{
					file: [file.name.value, file.target.name],
					directory: [directory.name.value, directory.target.name],
					name: fn.name.value,
					parameters: fn.parameters.map(parameter => [
						parameter.name.value,
						parameter.type.name,
					]),
					returnType: fn.returnType.name,
					invocation: invocation.parts.map(part =>
						part.kind === 'word' ? part.value : undefined,
					),
				},
				{
					file: ['File', 'string'],
					directory: ['Directory', 'string'],
					name: 'open',
					parameters: [
						['file', 'File'],
						['directory', 'Directory'],
					],
					returnType: 'string',
					invocation: ['open', 'README.md', 'src'],
				},
			);
			a.equalValues(file.children, [file.name, file.target]);
			a.equalValues(fn.children, [
				fn.name,
				...fn.parameters,
				fn.returnType,
				fn.body,
			]);
			a.equal(findNodeAtIndex(parsed.root, source.lastIndexOf('File'))?.kind, 'type');
			a.equalValues(parsed.errors, []);
		});

		it.should('parse IDE command names and optional or rest parameters', (a: TestApi) => {
			const parsed = program({ dialect: 'ide' }).parse(
				'core.open!(file?: File, ...flags: string): string { echo ok; }',
			);
			const list = parsed.root.children[0];
			a.assert(list?.kind === 'list', 'Expected command list');
			const fn = list.children[0];
			a.assert(fn?.kind === 'function', 'Expected typed function');

			a.equalValues(
				{
					name: fn.name.value,
					parameters: fn.parameters.map(parameter => ({
						name: parameter.name.value,
						type: parameter.type.name,
						optional: parameter.optional,
						rest: parameter.rest,
					})),
				},
				{
					name: 'core.open!',
					parameters: [
						{ name: 'file', type: 'File', optional: true, rest: false },
						{ name: 'flags', type: 'string', optional: false, rest: true },
					],
				},
			);
			a.equalValues(parsed.errors, []);
		});

		it.should('parse bodyless IDE built-in declarations', (a: TestApi) => {
			const cmd = program({ dialect: 'ide' });
			const parsed = cmd.parse([
				'type File = string',
				'core.open(file: File): string',
				'core.quit()',
			].join('\n'));
			const list = parsed.root.children[0];
			a.assert(list?.kind === 'list', 'Expected command list');
			const open = list.children[1];
			const quit = list.children[2];
			a.assert(open?.kind === 'function', 'Expected open declaration');
			a.assert(quit?.kind === 'function', 'Expected quit declaration');

			a.equalValues(
				{
					openBody: open.body,
					quitBody: quit.body,
					separators: list.separators,
					errors: parsed.errors,
				},
				{
					openBody: undefined,
					quitBody: undefined,
					separators: ['newline', 'newline'],
					errors: [],
				},
			);
			a.equalValues(cmd.ir(parsed.root), [
				2,
				[
					IrKind.List,
					[IrSeparator.Newline, IrSeparator.Newline],
					[IrKind.TypeAlias, 'File', 'string'],
					[
						IrKind.Function,
						'core.open',
						[IrKind.Parameter, 'file', 'File'],
						[IrKind.Type, 'string'],
					],
					[IrKind.Function, 'core.quit'],
				],
			]);
		});

		it.should('report malformed IDE declarations', a => {
			const messages = (source: string) =>
				program({ dialect: 'ide' })
					.parse(source)
					.errors.map(error => error.message);

			a.equalValues(messages('type File = string\ntype File = string'), [
				'Duplicate type alias "File"',
			]);
			a.equalValues(
				messages('open(file: File, file: File) { echo; }'),
				['Duplicate parameter "file"'],
			);
			a.equalValues(messages('type Bad-Name = string')[0],
				'Expected type alias name',
			);
			a.equalValues(
				messages('open(first?: string, second: string) { echo; }'),
				['Required parameter cannot follow optional parameter'],
			);
			a.equalValues(
				messages('open(...values: string, next: string) { echo; }'),
				['Rest parameter must be last'],
			);
			a.equalValues(messages('open(...values?: string) { echo; }'), [
				'Rest parameter cannot be optional',
			]);
		});

		it.should('reject emitting IDE declarations as POSIX shell', a => {
			a.throws(
				() => program({ dialect: 'ide' }).compile('type File = string'),
				/Cannot emit IDE declaration/,
			);
			a.throws(
				() =>
					program({ dialect: 'ide' }).compile(
						'open(file: File): string { echo; }',
					),
				/Cannot emit typed function/,
			);
		});

		it.should('lower the full AST to compact execution IR', a => {
			const cmd = program({ dialect: 'ide' });
			const parsed = cmd.parse([
				'type File = string',
				'open(file?: File, ...flags: string): string { echo ok; }',
				"open 'README file'",
			].join('\n'));

			a.equalValues(cmd.ir(parsed.root), [
				2,
				[
					IrKind.List,
					[IrSeparator.Newline, IrSeparator.Newline],
					[IrKind.TypeAlias, 'File', 'string'],
					[
						IrKind.Function,
						'open',
						[IrKind.Parameter, 'file', 'File', 1],
						[IrKind.Parameter, 'flags', 'string', 2],
						[IrKind.Type, 'string'],
						[
							IrKind.Group,
							1,
							[
								IrKind.List,
								[IrSeparator.Semicolon],
								[IrKind.Command, [IrKind.Word, 'echo'], [IrKind.Word, 'ok']],
							],
						],
					],
					[IrKind.Command, [IrKind.Word, 'open'], [IrKind.Word, 'README file']],
				],
			]);
			a.equalValues(parsed.errors, []);
		});

		it.should('retain unsafe word behavior in compact IR flags', a => {
			const cmd = program();
			const parsed = cmd.parse('echo ${name} $(date) `date` *.ts');

			a.equalValues(cmd.ir(parsed.root), [
				2,
				[
					IrKind.List,
					[],
					[
						IrKind.Command,
						[IrKind.Word, 'echo'],
						[IrKind.Word, '${name}', IrWordFlags.ParameterExpansion, [[IrKind.ParameterExpansion, 'name', '', null]]],
						[IrKind.Word, '$(date)', IrWordFlags.CommandSubstitution, [[IrKind.CommandSubstitution, false, [IrKind.List, [], [IrKind.Command, [IrKind.Word, 'date']]]]]],
						[
							IrKind.Word,
							'`date`',
							IrWordFlags.CommandSubstitution | IrWordFlags.Backticks,
							[[IrKind.CommandSubstitution, true, [IrKind.List, [], [IrKind.Command, [IrKind.Word, 'date']]]]],
						],
						[IrKind.Word, '*.ts', IrWordFlags.Other, [[IrKind.Pattern, '*'], [IrKind.Literal, '.ts']]],
					],
				],
			]);
		});

		it.should('serialize IR substantially smaller than the full AST', a => {
			const cmd = program({ dialect: 'ide' });
			const parsed = cmd.parse(
				'core.open(file: File, directory?: Directory): string { echo ok; }\ncore.open README.md src',
			);
			const astSize = JSON.stringify(parsed.root).length;
			const irSize = JSON.stringify(cmd.ir(parsed.root)).length;

			a.equal(irSize < astSize / 4, true);
		});

		it.should('decode nested single-quote escaping as literal arguments', (a: TestApi) => {
			const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
			const js = `console.log('<script type="importmap">{"imports":{"@cxl/ui":"/node_modules/@cxl/ui/index.js"}}</script>');`;
			const inner = 'node --input-type=module -e ' + quote(js);
			const outer = 'coaxial exec --unsafe --cwd /tmp/worktree ' + quote(inner);

			for (const dialect of ['posix', 'ide'] as const) {
				for (const [source, values] of [
					[outer, ['coaxial', 'exec', '--unsafe', '--cwd', '/tmp/worktree', inner]],
					[inner, ['node', '--input-type=module', '-e', js]],
				] as const) {
					const parsed = program({ dialect }).parse(source);
					a.equalValues(parsed.errors, []);
					const list = parsed.root.children[0];
					a.assert(list?.kind === 'list');
					a.equal(list.children.length, 1);
					const command = list.children[0];
					a.assert(command?.kind === 'command');
					a.equal(command.parts.length, values.length);
					a.equalValues(command.parts.map(part => {
						a.assert(part.kind === 'word');
						a.equal(part.literal, true);
						a.equal(part.hasExpansion, false);
						return part.value;
					}), [...values]);
				}
			}
		});

		it.should('preserve adjacent quoted and escaped word segments', (a: TestApi) => {
			for (const [source, value] of [
				["'left'\\''right'", "left'right"],
				["'left\\'\"right\"", 'left\\right'],
				["'\\'\\''{\"key\":\"$HOME $(pwd) `date` *\"}'", '\\' + "'" + '{"key":"$HOME $(pwd) `date` *"}'],
				["$'left\\'right'\"end\"", "left'rightend"],
			] as const) {
				a.equalValues(program().parse(source).errors, [], source);
				const literal = word(source);
				a.equal(literal.value, value, source);
				a.equal(literal.literal, true, source);
				a.equal(literal.hasExpansion, false, source);
			}
			const parameter = word("'left'\\''right'\"$HOME\"");
			a.equal(parameter.hasParameterExpansion, true);
			a.equal(parameter.literal, false);
			const substitution = word("'left'\\''right'\"$(pwd)\"");
			a.equal(substitution.hasCommandSubstitution, true);
			a.equalValues(parts(substitution).filter(part => part.kind === 'commandSubstitution').map(part => compiler(part.body)), ['pwd']);
			for (const source of ["$(printf %s '\\')", "$(printf %s $'left\\'right')"]) {
				a.equalValues(program().parse(source).errors, [], source);
				a.equal(word(source).hasCommandSubstitution, true);
			}
		});

		it.should('expose literal word values in the AST', a => {
			const literal = {
				kind: 'word',
				literal: true,
				hasExpansion: false,
				hasParameterExpansion: false,
				hasCommandSubstitution: false,
				hasBackticks: false,
				hasNonliteralConstruct: false,
			} as const;
			a.equalValues(metadata('plain'), { ...literal, value: 'plain' });
			a.equalValues(metadata("'$HOME'"), { ...literal, value: '$HOME' });
			a.equalValues(metadata('"two words"'), {
				...literal,
				value: 'two words',
			});
			const ansi = ["$'first", 'second\\nthird\\u0021\''].join('\n');
			a.equalValues(metadata(ansi), {
				...literal,
				value: 'first\nsecond\nthird!',
			});
		});

		it.should('recover from out-of-range Unicode in an ANSI-C quote', (a: TestApi) => {
			const escape = '\\U00110000';
			const source = `echo $'${escape}'; echo $'\\U0010FFFF'`;
			const parsed = program().parse(source);
			const start = source.indexOf(escape);
			a.equalValues(parsed.errors.map(({ message, position }) => [message, position.start, position.end]), [
				['Out-of-range Unicode escape in ANSI-C quote', start, start + escape.length],
			]);
			const list = parsed.root.children[0];
			a.assert(list?.kind === 'list');
			const after = list.children.at(-1);
			a.assert(after?.kind === 'command');
			a.equalValues(after.parts.map(part => part.kind === 'word' && part.value), ['echo', '\u{10FFFF}']);
		});

		it.should('parse embedded braces as one expanded shell word', (a: TestApi) => {
			const source = 'rg path/{a,b}';
			const parsed = program().parse(source);
			a.equalValues(parsed.errors, []);
			const list = parsed.root.children[0];
			a.assert(list?.kind === 'list');
			const command = list.children[0];
			a.assert(command?.kind === 'command');
			a.equalValues(command.parts.map(part => part.kind), ['word', 'word']);
			a.equalValues(command.children, command.parts);
			const argument = command.parts[1];
			a.assert(argument?.kind === 'word');
			a.equalValues([argument.start, argument.end], [3, source.length]);
			a.equalValues(source.slice(argument.start, argument.end), 'path/{a,b}');
			a.equalValues(metadata('path/{a,b}'), {
				kind: 'word',
				value: undefined,
				literal: false,
				hasExpansion: true,
				hasParameterExpansion: false,
				hasCommandSubstitution: false,
				hasBackticks: false,
				hasNonliteralConstruct: true,
			});
		});

		it.should('parse leading braces as one expanded shell argument', (a: TestApi) => {
			const source = 'cat AGENTS.md; cat {sdk,compiler,cli}/package.json';
			const parsed = program().parse(source);
			a.equalValues(parsed.errors.map(error => error.message), []);
			const list = parsed.root.children[0];
			a.assert(list?.kind === 'list');
			const command = list.children[1];
			a.assert(command?.kind === 'command');
			a.equalValues(command.parts.map(part => part.kind), ['word', 'word']);
			const argument = command.parts[1];
			a.assert(argument?.kind === 'word');
			a.equalValues([argument.start, argument.end], [source.indexOf('{'), source.length]);
			a.equal(argument.value, undefined);
			a.equal(argument.literal, false);
			a.equal(argument.hasExpansion, true);
			a.equal(argument.hasNonliteralConstruct, true);
			a.equal(argument.hasParameterExpansion, false);
			a.equal(argument.hasCommandSubstitution, false);
			a.equal(argument.hasBackticks, false);
		});

		it.should('preserve standalone brace command groups', (a: TestApi) => {
			const parsed = program().parse('{ echo hello; }');
			a.equalValues(parsed.errors, []);
			const list = parsed.root.children[0];
			a.assert(list?.kind === 'list');
			const command = list.children[0];
			a.assert(command?.kind === 'command');
			a.equalValues(command.parts.length, 1);
			const group = command.parts[0];
			a.assert(group?.kind === 'group');
			a.equalValues([group.opener, group.closer], ['{', '}']);
			a.equalValues(compiler(group), '{ echo hello ; }');
		});

		it.should('preserve quoted and escaped braces as literal words', a => {
			for (const source of [
				"'path/{a,b}'",
				'"path/{a,b}"',
				'path/\\{a,b\\}',
				"path/'{a,b}'",
				'path/"{a,b}"',
			]) {
				a.equalValues(metadata(source), {
					kind: 'word',
					value: 'path/{a,b}',
					literal: true,
					hasExpansion: false,
					hasParameterExpansion: false,
					hasCommandSubstitution: false,
					hasBackticks: false,
					hasNonliteralConstruct: false,
				});
			}
		});

		it.should('mark unsafe shell words in the AST', a => {
			a.equalValues(metadata('${name}'), {
				kind: 'word',
				value: undefined,
				literal: false,
				hasExpansion: true,
				hasParameterExpansion: true,
				hasCommandSubstitution: false,
				hasBackticks: false,
				hasNonliteralConstruct: true,
			});
			a.equalValues(metadata('$(date)').hasCommandSubstitution, true);
			a.equalValues(metadata('`date`').hasBackticks, true);
			a.equalValues(metadata('$((1 + 1))').hasNonliteralConstruct, true);
			a.equalValues(metadata('$"localized"').literal, false);
			a.equalValues(metadata('*.ts').literal, false);
		});

		it.should(
			'parse process substitutions as nonliteral shell words',
			(a: TestApi) => {
				for (const source of [
					"rg -n 'supported|200|rewrite' <(curl -s https://developers.cloudflare.com/workers/static-assets/redirects/index.md) | head -15",
					'cat <(pwd) >(sort)',
					'cat prefix<(pwd)suffix',
					'cat < <(pwd)',
					'cat <(cat <(pwd))',
					'cat "$(cat <(pwd))"',
					'cat <(echo "(quoted)")',
				]) {
					const parsed = program().parse(source);
					a.equalValues(parsed.errors, [], source);
					a.equal(program().compile(source).output, source);
				}
				for (const source of [
					'<(pwd)',
					'>(sort)',
					'prefix<(pwd)suffix',
				]) {
					const substitution = word(source);
					a.equal(substitution.literal, false);
					a.equal(substitution.value, undefined);
					a.equal(substitution.hasExpansion, true);
				}
				for (const source of ["'<(pwd)'", '"<(pwd)"', '\\<\\(pwd\\)']) {
					a.equal(word(source).literal, true);
				}
			},
		);

		it.should(
			'reject malformed process substitution bodies',
			(a: TestApi) => {
				for (const source of [
					'cat <(pwd',
					'cat >(sort',
					'cat <(pwd &&)',
					'cat >(sort &&)',
				])
					a.assert(program().parse(source).errors.length > 0, source);
			},
		);

		it.should(
			'retain process substitution bodies and unsafe IR flags',
			(a: TestApi) => {
				for (const operator of ['<', '>'] as const) {
					const source = `${operator}(echo "$(pwd)")`;
					const substitution = word(source);
					a.equal(substitution.hasCommandSubstitution, false);
					a.equalValues(parts(substitution).filter(part => part.kind === 'commandSubstitution'), []);
					a.equalValues(
						parts(substitution).filter(part => part.kind === 'processSubstitution').map(process => [
							process.operator,
							compiler(process.body),
						]),
						[[operator, 'echo "$(pwd)"']],
					);
					a.equalValues(program().ir(program().parse(source).root), [
						2,
						[
							IrKind.List,
							[],
							[
								IrKind.Command,
								[IrKind.Word, source, IrWordFlags.Other, [[IrKind.ProcessSubstitution, operator,
									[IrKind.List, [], [IrKind.Command, [IrKind.Word, 'echo'],
										[IrKind.Word, '"$(pwd)"', IrWordFlags.CommandSubstitution,
											[[IrKind.Quoted, '"', [[IrKind.CommandSubstitution, false,
												[IrKind.List, [], [IrKind.Command, [IrKind.Word, 'pwd']]]]]]]]]]]]],
							],
						],
					]);
				}
				const diagnostics = program().parse('cat <(pwd &&)').errors;
				a.equalValues(
					diagnostics.map(error => [
						error.message,
						error.position.start,
						error.position.end,
					]),
					[['Expected command', 12, 12]],
				);
				a.equalValues(parts(word('"<(pwd)"')).filter(part => part.kind === 'processSubstitution'), []);
				a.equalValues(parts(word('"$(cat <(pwd))"')).filter(part => part.kind === 'processSubstitution'), []);
			},
		);

		it.should('parse command substitutions in shell words', (a: TestApi) => {
			const commands = (source: string) =>
				parts(word(source)).filter(part => part.kind === 'commandSubstitution').map(part => compiler(part.body));

			a.equalValues(commands('$(git status --short)'), ['git status --short']);
			a.equalValues(commands('"$(git status --short)"'), [
				'git status --short',
			]);
			a.equalValues(commands('prefix$(pwd)-$(git rev-parse HEAD)'), [
				'pwd',
				'git rev-parse HEAD',
			]);
			a.equalValues(commands('${value:-$(git status --short)}'), [
				'git status --short',
			]);
			a.equalValues(commands('$((1 + $(wc -l < input)))'), [
				'wc -l < input',
			]);

			const outer = parts(word('"$(printf "%s" "$(git rev-parse HEAD)")"'))
				.find(part => part.kind === 'commandSubstitution')?.body;
			a.assert(outer);
			const list = outer.children[0];
			a.assert(list?.kind === 'list');
			const command = list.children[0];
			a.assert(command?.kind === 'command');
			const nested = command.parts[2];
			a.assert(nested?.kind === 'word');
			a.equalValues(
				parts(nested).filter(part => part.kind === 'commandSubstitution').map(part => compiler(part.body)),
				['git rev-parse HEAD'],
			);
		});

		it.should('preserve command substitution metadata and IR', (a: TestApi) => {
			const cmd = program();
			const parsed = cmd.parse('echo "$(git status --short)"');
			const list = parsed.root.children[0];
			a.assert(list?.kind === 'list');
			const command = list.children[0];
			a.assert(command?.kind === 'command');
			const substitution = command.parts[1];
			a.assert(substitution?.kind === 'word');
			a.equalValues(metadata('"$(git status --short)"'), {
				kind: 'word',
				value: undefined,
				literal: false,
				hasExpansion: true,
				hasParameterExpansion: false,
				hasCommandSubstitution: true,
				hasBackticks: false,
				hasNonliteralConstruct: true,
			});
			a.equalValues(cmd.ir(parsed.root), [
				2,
				[
					IrKind.List,
					[],
					[
						IrKind.Command,
						[IrKind.Word, 'echo'],
						[
							IrKind.Word,
							'"$(git status --short)"',
							IrWordFlags.CommandSubstitution,
						[[IrKind.Quoted, '"', [[IrKind.CommandSubstitution, false,
							[IrKind.List, [], [IrKind.Command, [IrKind.Word, 'git'], [IrKind.Word, 'status'], [IrKind.Word, '--short']]]]]]],
						],
					],
				],
			]);
			a.equalValues(parts(word('`git status --short`')).filter(part => part.kind === 'commandSubstitution').map(part => compiler(part.body)), ['git status --short']);
		});

		it.should('report malformed shell syntax with source spans', a => {
			const diagnostics = (src: string) =>
				program()
					.parse(src)
					.errors.map(({ message, position: { start, end } }) => ({
						message,
						start,
						end,
					}));

			a.equalValues(diagnostics('"hello'), [
				{ message: 'Unterminated string', start: 0, end: 6 },
			]);
			a.equalValues(diagnostics('echo ok &&'), [
				{ message: 'Expected command', start: 10, end: 10 },
			]);
			a.equalValues(diagnostics('echo >'), [
				{ message: 'Expected shell word', start: 6, end: 6 },
			]);
			a.equalValues(diagnostics('(echo'), [
				{ message: 'Expected ")" but got "eof"', start: 5, end: 5 },
			]);
			a.equalValues(diagnostics('echo )'), [
				{ message: 'Unexpected ")"', start: 5, end: 6 },
			]);
			a.equalValues(diagnostics('echo $(git status'), [
				{
					message: 'Unterminated () expansion',
					start: 5,
					end: 17,
				},
			]);
			a.equalValues(diagnostics('echo "$(git status &&)"'), [
				{ message: 'Expected command', start: 21, end: 21 },
			]);
		});

		it.should('return a partial AST after malformed trailing syntax', (a: TestApi) => {
			const parsed = program().parse('echo ok &&');
			const list = parsed.root.children[0];
			a.assert(list?.kind === 'list', 'Expected command list');
			const command = list.children[0];
			a.assert(command?.kind === 'command', 'Expected command');
			a.equalValues(command.parts.map(part => part.kind === 'word' && part.value), [
				'echo',
				'ok',
			]);

			const recovered = program().parse('echo ) cat').root.children[0];
			a.assert(recovered?.kind === 'list', 'Expected recovered command list');
			a.equalValues(
				recovered.children.map(node =>
					node.kind === 'command' && node.parts[0]?.kind === 'word'
						? node.parts[0].value
						: undefined,
				),
				['echo', 'cat'],
			);
		});

		it.should(
			'preserve recoverable commands and diagnostics after malformed arguments',
			(a: TestApi) => {
				for (const dialect of ['posix', 'ide'] as const) {
					const cmd = program({ dialect });
					for (const [source, values] of [
						['git "unfinished', ['git']],
						['ex.close "', ['ex.close']],
						['git status "unfinished', ['git', 'status']],
						['  git\tstatus "unfinished\ntext', ['git', 'status']],
						['git |', ['git']],
						['git &&', ['git']],
						['git ||', ['git']],
						['git >', ['git']],
						['git > "', ['git']],
						['git status >out "', ['git', 'status']],
					] as const) {
						const parsed = cmd.parse(source);
						const list = parsed.root.children[0];
						a.assert(list?.kind === 'list', source);
						const command = list.children[0];
						a.assert(command?.kind === 'command', source);
						a.equalValues(
							command.parts.map(
								part => part.kind === 'word' && part.value,
							),
							[...values],
						);
						a.equal(parsed.root.source, source);
						a.equal(parsed.root.end, source.length);
						a.equalValues(
							command.parts.map(part => source.slice(part.start, part.end)),
							[...values],
						);
						if (source === 'git status >out "') {
							a.equalValues(command.redirects.map(redirect => redirect.target.value), ['out']);
							a.equalValues(command.children, [...command.parts, ...command.redirects]);
						}
						a.assert(parsed.errors.length > 0, source);
					}
					const source = "what's wrong with this?";
					const parsed = cmd.parse(source);
					a.equalValues(parsed.root.children, []);
					a.equal(parsed.root.source, source);
					a.equalValues(
						parsed.errors.map(error => error.message),
						['Unterminated string'],
					);
					const pipeline = cmd.parse('git | cat "');
					const list = pipeline.root.children[0];
					a.assert(list?.kind === 'list');
					const pipe = list.children[0];
					a.assert(pipe?.kind === '|');
					a.equalValues(pipe.children.map(child =>
						child.kind === 'command' && child.parts[0]?.kind === 'word'
							? child.parts[0].value : undefined), ['git', 'cat']);
					a.equalValues(pipeline.errors.map(error => [error.message, error.position.start, error.position.end]),
						[['Unterminated string', 10, 11]]);
				}
			},
		);

		it.should('find the most specific node at an offset', (a: TestApi) => {
			const root = program().parse('echo hi | cat').root;
			const list = root.children[0];
			a.assert(list?.kind === 'list', 'Expected list');
			const pipe = list.children[0];
			a.assert(pipe?.kind === '|', 'Expected pipe');
			const left = pipe.children[0];
			const right = pipe.children[1];
			a.assert(
				left.kind === 'command' && right.kind === 'command',
				'Expected commands',
			);

			a.equal(findNodeAtIndex(root, 0), left.parts[0]?.children[0]);
			a.equal(findNodeAtIndex(root, 4), left);
			a.equal(findNodeAtIndex(root, 5), left.parts[1]?.children[0]);
			a.equal(findNodeAtIndex(root, 8), pipe);
			a.equal(findNodeAtIndex(root, 9), pipe);
			a.equal(findNodeAtIndex(root, 10), right.parts[0]?.children[0]);
		});

		it.should('find canonical redirect, group, and list children', (a: TestApi) => {
			const redirectRoot = program().parse('cat 2>out').root;
			const redirectList = redirectRoot.children[0];
			a.assert(redirectList?.kind === 'list', 'Expected list');
			const command = redirectList.children[0];
			a.assert(command?.kind === 'command', 'Expected command');
			const redirect = command.redirects[0];
			a.assert(redirect?.kind === 'redirect', 'Expected redirect');
			a.assert(redirect.io, 'Expected redirect file descriptor');

			a.equalValues(command.children, [command.parts[0], redirect]);
			a.equalValues(redirect.children, [redirect.io, redirect.target]);
			a.equal(findNodeAtIndex(redirectRoot, 4), redirect.io.children[0]);
			a.equal(findNodeAtIndex(redirectRoot, 5), redirect);
			a.equal(findNodeAtIndex(redirectRoot, 6), redirect.target.children[0]);

			const groupRoot = program().parse('(echo)').root;
			const groupList = groupRoot.children[0];
			a.assert(groupList?.kind === 'list', 'Expected list');
			const groupCommand = groupList.children[0];
			a.assert(groupCommand?.kind === 'command', 'Expected command');
			const group = groupCommand.parts[0];
			a.assert(group?.kind === 'group', 'Expected group');

			a.equal(findNodeAtIndex(groupRoot, 0), group);
			a.equal(findNodeAtIndex(groupRoot, 1)?.kind, 'literal');
			a.equal(findNodeAtIndex(groupRoot, 5), group);

			const listRoot = program().parse('echo;cat').root;
			const list = listRoot.children[0];
			a.assert(list?.kind === 'list', 'Expected list');
			a.equal(findNodeAtIndex(listRoot, 4), list);
			a.equal(findNodeAtIndex(listRoot, 5)?.kind, 'literal');
		});

		it.should('handle source boundaries and empty input', a => {
			const root = program().parse('echo ').root;
			a.equalValues({ start: root.start, end: root.end }, { start: 0, end: 5 });
			a.equal(findNodeAtIndex(root, 4), root);
			a.equal(findNodeAtIndex(root, 5), undefined);
			a.equal(findNodeAtIndex(root, -1), undefined);
			a.equal(findNodeAtIndex(root, 6), undefined);

			const empty = program().parse('').root;
			a.equal(findNodeAtIndex(empty, 0), undefined);
			a.equal(findNodeAtIndex(empty, 1), undefined);
		});
	});
});

function highlightSource(value: string) {
	return { id: {}, version: 1, length: value.length, read: (start: number, end: number) => value.slice(start, end), text: () => value };
}

function drain<Node, Result>(iterator: Generator<Node, Result>) {
	const tokens: Node[] = [];
	for (;;) {
		const next = iterator.next();
		if (next.done) return { tokens, checkpoint: next.value };
		tokens.push(next.value);
	}
}

function isHighlightError(token: HighlightToken): token is HighlightToken & TokenizerError {
	return token.kind === 'tokenizer-error';
}
