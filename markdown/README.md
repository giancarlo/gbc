# @cxl/gbc.markdown 
	
[![npm version](https://badge.fury.io/js/%40cxl%2Fgbc.markdown.svg)](https://badge.fury.io/js/%40cxl%2Fgbc.markdown)

Markdown Parser

## Project Details

-   Branch Version: [0.0.1-beta.1](https://npmjs.com/package/@cxl/gbc.markdown/v/0.0.1-beta.1)
-   License: GPL-3.0
-   Documentation: [Link](https://github.com/giancarlo/@cxl/gbc.markdown)
-   Report Issues: [Github](https://github.com/giancarlo/gbc/issues)

## Installation

	npm install @cxl/gbc.markdown

## Render hooks

Pass `renderHooks` in the options to `render`, `program`, or `compiler`.
Each key is a Markdown AST node kind. The hook receives the corresponding
typed node. For example, wrap Markdown pipe tables without affecting raw HTML
tables:

```ts
import { render } from '@cxl/gbc.markdown';

const html = render(markdown, {
	renderHooks: {
		table: (_table, { renderDefault }) =>
			`<div class="table-scroll">${renderDefault()}</div>`,
	},
});
```

- Hook strings are emitted as HTML verbatim. Return `undefined` to use the
  built-in renderer or `''` to suppress the node.
- `renderDefault()` bypasses the current hook but still applies configured
  hooks to descendants.
- `renderNode(child)` renders a child with the same hooks and highlighting
  options, keeping ordinary escaping, links, and tight-list formatting for
  nodes using the built-in renderer.
