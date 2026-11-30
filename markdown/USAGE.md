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
