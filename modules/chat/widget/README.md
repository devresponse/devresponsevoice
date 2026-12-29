# modules/chat/widget

`@devresponse/voice-chat-widget` (W2-CHAT; design 21.2): the text chat's browser code. `modules/chat/service` serves it.

| Path | What |
| --- | --- |
| `src/loader.ts` | The script a website adds: the button with its count of new replies, and the panel in an iframe from the first press (or hidden from the start, for a visitor who has a chat) |
| `src/panel.tsx`, `src/panel.css` | The panel, written with Preact |
| `src/request-form.tsx` | The form that reaches the team: a message or a request for an appointment |
| `src/lines.ts` | The conversation as shown: the server's messages by `seq`, and the panel's own until the server has them |
| `src/memory.ts` | The session and the last message seen, in the browser's storage on our origin |
| `src/api.ts`, `src/sse.ts` | The public chat API and its stream of AG-UI events |
| `src/text.ts` | An answer as text, bold and links, never HTML |
| `src/color.ts` | The ink on the organization's colour, and that colour dark enough for text |
| `src/words.ts`, `src/language.ts` | The panel's words in English and French; and the loader's two, with the choice of the language |
| `tools/build.ts` | `bun run build`: bundles into `dist/`, which git ignores and the image's build makes. Fails above 4 KB for the loader or 40 KB for the panel, compressed |

## Rules

- Types come from the contracts with `import type` only. A value import would bring their validators into the browser.
- The contracts' schemas check everything on the server; the panel trusts its own server's answers.
- The code is typechecked with the browser's types by its own `tsconfig.json`, which the root's `bun run typecheck` runs.

## On a website

- `data-language="fr"` chooses the language (otherwise the page's, then the browser's) and `data-side="left"` the side.
- Any element with `data-voice-chat-open` opens the chat, such as `<a href="/contact" data-voice-chat-open>Chat with us</a>`.
- The chat stays open from page to page, except on a phone, where it covers the screen and the site behind it doesn't scroll.
- While an on-screen keyboard is up, the panel takes the space above it, on a tablet too. On a touch screen opening the chat doesn't bring the keyboard up, so the greeting and the suggestions can be read.
- modules/chat/service's `bun run devices` checks all of it on some 65 phones, tablets and windows ("Devices" in its README).

## How the panel stays right

- The server's messages are the truth. After each answer the panel asks for what it doesn't have, so a stream that broke, another tab and a stopped answer all end in the same conversation.
- A question keeps its ID when it is sent again after a broken connection, so the server never answers it twice. A 409 means that the server has it: the panel waits for the answer.
- While the team answers or a request waits, the panel looks for replies every 5 seconds, or every 30 while it is closed, and never in a hidden browser tab. The loader shows how many are new.
- The loader and the panel talk by `postMessage`: `voice-chat:` and `ready`, `close`, `kept=0|1`, `unread=N` from the panel; `open`, `focus`, `closed` to it. None of it is private.

## Try it

Run `bun run build` here, start the edge, create a widget with `http://localhost:3000` in `websites`, and open a page there with:

```html
<script async src="http://localhost:8080/chat/v1/loader.js" data-widget="wk_…"></script>
```
