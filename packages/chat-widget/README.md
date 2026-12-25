# packages/chat-widget

`@devresponse/voice-chat-widget` (W2-CHAT; design 21.2): the text chat's browser code. `packages/chat` serves it.

| Path | What |
| --- | --- |
| `src/loader.ts` | The script a website adds: the button, and the panel in an iframe from the first press |
| `src/panel.tsx`, `src/panel.css` | The panel, written with Preact |
| `src/api.ts`, `src/sse.ts` | The public chat API and its stream of AG-UI events |
| `src/text.ts` | An answer as text, bold and links, never HTML |
| `src/color.ts` | The ink on the organization's colour, and that colour dark enough for text |
| `src/words.ts` | The panel's words in English and French |
| `tools/build.ts` | `bun run build`: bundles into `dist/`, which git ignores and the image's build makes. Fails above 4 KB for the loader or 40 KB for the panel, compressed |

## Rules

- Types come from the contracts with `import type` only. A value import would bring their validators into the browser.
- The contracts' schemas check everything on the server; the panel trusts its own server's answers.
- The code is typechecked with the browser's types by its own `tsconfig.json`, which the root's `bun run typecheck` runs.

## Try it

Run `bun run build` here, start the edge, create a widget with `http://localhost:3000` in `websites`, and open a page there with:

```html
<script async src="http://localhost:8080/chat/v1/loader.js" data-widget="wk_…"></script>
```
