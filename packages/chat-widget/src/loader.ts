// The script a website adds (design 21.2, 21.3):
//   <script async src="https://…/chat/v1/loader.js" data-widget="wk_…"></script>
// It adds a button, and the panel in an iframe on our own origin the first time the button is pressed.
// Everything is in a shadow root with a constructed style sheet, so the site's styles and a strict
// Content-Security-Policy leave it alone. `data-language` chooses a language, `data-side="left"` a side.

import type { ChatWidgetPublic } from '@devresponse/voice-contracts';
import { inkOn } from './color.ts';
import { pickLanguage, WORDS } from './words.ts';

const CSS = `
:host{all:initial}
*{box-sizing:border-box}
button{position:fixed;bottom:20px;right:20px;z-index:2147483000;display:flex;align-items:center;gap:8px;min-height:48px;padding:0 18px 0 14px;border:0;border-radius:24px 24px 6px 24px;background:var(--c);color:var(--i);font:600 15px/1.2 system-ui,sans-serif;cursor:pointer;box-shadow:0 2px 6px #0003,0 0 0 1px #ffffff40}
button:focus-visible{outline:3px solid var(--c);outline-offset:3px}
iframe{position:fixed;bottom:80px;right:20px;z-index:2147483000;width:384px;height:min(620px,calc(100dvh - 100px));border:0;border-radius:16px 16px 6px 16px;background:#fff;box-shadow:0 8px 32px #00000038,0 0 0 1px #0000001a;color-scheme:light}
.left button{right:auto;left:20px;border-radius:24px 24px 24px 6px}
.left iframe{right:auto;left:20px;border-radius:16px 16px 16px 6px}
[hidden]{display:none!important}
@media (max-width:480px),(max-height:420px){iframe{inset:0;width:100%;height:100dvh;border-radius:0!important}.open button{display:none}}
@media print{:host{display:none}}
`;
const ICON =
  'M4 4h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-7l-5 4v-4H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm3 5v1.6h10V9H7Zm0 3.4V14h6.5v-1.6H7Z';

async function add(script: HTMLScriptElement): Promise<void> {
  const key = script.dataset.widget;
  if (!key || document.querySelector(`[data-voice-chat="${CSS_ESCAPE(key)}"]`)) return;
  const base = new URL('.', script.src);
  const host = document.createElement('div');
  host.dataset.voiceChat = key;
  document.body.append(host);

  const res = await fetch(new URL(`widgets/${encodeURIComponent(key)}`, base));
  // Off, deleted, unknown or not for this website: the site shows nothing, and its console says why.
  if (!res.ok) {
    host.remove();
    return console.warn(`Chat ${key}: ${((await res.json()) as { detail?: string }).detail}`);
  }
  const widget = (await res.json()) as ChatWidgetPublic;
  const language = pickLanguage(
    widget.texts.map((one) => one.language),
    [script.dataset.language ?? null, document.documentElement.lang, ...navigator.languages],
  );
  const title = widget.texts.find((one) => one.language === language)?.title ?? '';

  const root = host.attachShadow({ mode: 'open' });
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(CSS);
  root.adoptedStyleSheets = [sheet];
  const box = document.createElement('div');
  box.className = script.dataset.side === 'left' ? 'left' : '';
  box.style.setProperty('--c', widget.color);
  box.style.setProperty('--i', inkOn(widget.color));
  root.append(box);

  const button = document.createElement('button');
  button.type = 'button';
  button.setAttribute('aria-expanded', 'false');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [name, value] of Object.entries({
    viewBox: '0 0 24 24',
    width: '22',
    height: '22',
    'aria-hidden': 'true',
  })) {
    svg.setAttribute(name, value);
  }
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', ICON);
  path.setAttribute('fill', 'currentColor');
  path.setAttribute('fill-rule', 'evenodd');
  svg.append(path);
  const label = document.createElement('span');
  label.textContent = title;
  button.append(svg, label);
  box.append(button);

  let frame: HTMLIFrameElement | null = null;
  const show = (open: boolean): void => {
    if (open && frame === null) {
      frame = document.createElement('iframe');
      frame.title = title;
      const page = location.origin === 'null' ? '' : location.origin + location.pathname;
      const about = new URLSearchParams({ language, page });
      frame.src = `${new URL(`frame/${encodeURIComponent(key)}`, base)}#${about}`;
      box.prepend(frame);
    }
    if (frame === null) return;
    frame.hidden = !open;
    box.classList.toggle('open', open);
    button.setAttribute('aria-expanded', String(open));
    label.textContent = open ? WORDS[language].close : title;
    if (open) frame.focus();
    else button.focus();
  };
  button.addEventListener('click', () => show(frame === null || frame.hidden));
  addEventListener('message', (event) => {
    if (frame !== null && event.source === frame.contentWindow && event.data === 'voice-chat:close') show(false);
  });
}

const CSS_ESCAPE = (value: string): string => value.replace(/["\\]/g, '\\$&');

const script = document.currentScript;
if (script instanceof HTMLScriptElement) {
  const start = () => void add(script).catch(() => {});
  if (document.body) start();
  else addEventListener('DOMContentLoaded', start);
}
