// The script a website adds (design 21.2, 21.3):
//   <script async src="https://…/chat/v1/loader.js" data-widget="wk_…"></script>
// It adds a button, and the panel in an iframe on our own origin the first time the button is pressed.
// Everything is in a shadow root with a constructed style sheet, so the site's styles and a strict
// Content-Security-Policy leave it alone. `data-language` chooses a language, `data-side="left"` a side.
// Any element of the site with `data-voice-chat-open` opens the chat too. The panel tells the loader when
// it is ready, when to close, and how many of the team's replies the visitor hasn't seen.

import type { ChatWidgetPublic } from '@devresponse/voice-contracts';
import { inkOn } from './color.ts';
import { BUTTON_WORDS, pickLanguage } from './language.ts';

/** Where the panel covers the whole screen: a phone, either way up. */
const SMALL = '(max-width:480px),(max-height:480px)';
// `typing`: an on-screen keyboard is up. `--h` is the height it leaves, `--t` where that starts, and `--k`
// what is below it.
const CSS = `
:host{all:initial}
*{box-sizing:border-box}
button{position:fixed;bottom:max(20px,env(safe-area-inset-bottom));right:max(20px,env(safe-area-inset-right));max-width:calc(100vw - 40px);z-index:2147483000;display:flex;align-items:center;gap:8px;min-height:48px;padding:0 18px 0 14px;border:0;border-radius:24px 24px 6px 24px;background:var(--c);color:var(--i);font:600 15px/1.2 system-ui,sans-serif;text-align:left;cursor:pointer;box-shadow:0 2px 6px #0003,0 0 0 1px #ffffff40}
button:focus-visible{outline:3px solid var(--c);outline-offset:3px}
iframe{position:fixed;bottom:80px;right:20px;z-index:2147483000;width:384px;height:min(620px,calc(100dvh - 100px));border:0;border-radius:16px 16px 6px 16px;background:#fff;box-shadow:0 8px 32px #00000038,0 0 0 1px #0000001a;color-scheme:light}
b{position:absolute;top:-6px;right:-2px;min-width:22px;height:22px;padding:0 6px;border-radius:11px;background:#b3261e;color:#fff;font:600 13px/22px system-ui,sans-serif;text-align:center}
.left button{right:auto;left:max(20px,env(safe-area-inset-left));border-radius:24px 24px 24px 6px}
.left iframe{right:auto;left:20px;border-radius:16px 16px 16px 6px}
svg{flex:none}
i{position:fixed;inset:0;visibility:hidden;pointer-events:none}
.typing iframe{bottom:calc(var(--k) + 8px);height:min(620px,calc(var(--h) - 16px))}
.typing.ready button{display:none}
[hidden]{display:none!important}
@media ${SMALL}{iframe,.left iframe{inset:0;width:100%;height:100dvh;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);border-radius:0;background:linear-gradient(var(--c) 50%,#fff 0)}.typing iframe{inset:var(--t) 0 auto;height:var(--h);padding-bottom:0}.ready.open button{display:none}}
@media print{:host{display:none}}
`;
const ICON =
  'M4 4h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-7l-5 4v-4H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm3 5v1.6h10V9H7Zm0 3.4V14h6.5v-1.6H7Z';

/** What the browser keeps for the site; storage can be refused, and the chat then starts afresh. */
const kept = (store: 'localStorage' | 'sessionStorage', name: string, value?: string): string | null => {
  try {
    if (value !== undefined) window[store].setItem(name, value);
    return window[store].getItem(name);
  } catch {
    return null;
  }
};

async function add(script: HTMLScriptElement): Promise<void> {
  const key = script.dataset.widget;
  if (!key || document.querySelector(`[data-voice-chat="${CSS_ESCAPE(key)}"]`)) return;
  const host = document.createElement('div');
  host.dataset.voiceChat = key;
  document.body.append(host);
  try {
    await fill(script, key, host);
  } catch (error) {
    host.remove();
    console.warn(`Chat ${key}: ${error instanceof Error ? error.message : error}`);
  }
}

async function fill(script: HTMLScriptElement, key: string, host: HTMLElement): Promise<void> {
  const base = new URL('.', script.src);
  const res = await fetch(new URL(`widgets/${encodeURIComponent(key)}`, base));
  // Off, deleted, unknown or not for this website: the site shows nothing, and its console says why.
  if (!res.ok) {
    const why = (await res.json().catch(() => ({}))) as { detail?: string };
    throw new Error(why.detail ?? `HTTP ${res.status}`);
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
  const count = document.createElement('b');
  count.hidden = true;
  button.append(svg, label, count);
  // As high as what fixed things are placed in, which no other measure is in every browser.
  const screen = document.createElement('i');
  box.append(button, screen);

  let frame: HTMLIFrameElement | null = null;
  const name = `voice-chat:${key}`;
  /** Nothing is lost before the panel is ready: it is told how it stands once it says so. */
  const tell = (what: string): void => {
    if (box.classList.contains('ready')) frame?.contentWindow?.postMessage(`voice-chat:${what}`, base.origin);
  };
  /** Loads the panel, hidden at first, so a visitor who chatted before sees that the team replied. */
  const load = (): void => {
    if (frame === null) {
      frame = document.createElement('iframe');
      frame.title = title;
      const page = location.origin === 'null' ? '' : location.origin + location.pathname;
      const about = new URLSearchParams({ language, page });
      frame.src = `${new URL(`frame/${encodeURIComponent(key)}`, base)}#${about}`;
      frame.hidden = true;
      box.prepend(frame);
    }
  };
  const small = matchMedia(SMALL);
  // Every browser that has the style sheets above has it.
  const view = visualViewport as VisualViewport;
  const site = document.documentElement;
  let scrolling: string | null = null;
  /** Keeps the open panel above an on-screen keyboard, and the site still behind a panel that covers it. */
  const fit = (): void => {
    const open = box.classList.contains('open');
    // Smaller by zooming in is no keyboard.
    const covered = open && view.scale < 1.1 ? screen.clientHeight - view.height : 0;
    box.classList.toggle('typing', covered > 100);
    const sizes = { h: view.height, t: view.offsetTop, k: covered - view.offsetTop };
    for (const [name, size] of Object.entries(sizes)) box.style.setProperty(`--${name}`, `${size}px`);
    if (open && small.matches) {
      scrolling ??= site.style.overflow;
      site.style.overflow = 'hidden';
    } else if (scrolling !== null) {
      site.style.overflow = scrolling;
      scrolling = null;
    }
  };
  small.addEventListener('change', fit);
  for (const what of ['resize', 'scroll']) view.addEventListener(what, fit);
  let typing = false;
  const show = (open: boolean, focus = true): void => {
    if (open) load();
    if (frame === null || frame.hidden === !open) return;
    frame.hidden = !open;
    typing = open && focus;
    kept('sessionStorage', name, open ? 'open' : 'closed');
    box.classList.toggle('open', open);
    fit();
    button.setAttribute('aria-expanded', String(open));
    label.textContent = open ? BUTTON_WORDS[language].close : title;
    tell(open ? (focus ? 'focus' : 'open') : 'closed');
    if (open && focus) frame.focus();
    else if (!open) button.focus();
  };
  button.addEventListener('click', () => show(frame === null || frame.hidden));
  addEventListener('message', (event) => {
    if (frame === null || event.source !== frame.contentWindow || event.origin !== base.origin) return;
    const [what, value] = String(event.data).split('=');
    if (what === 'voice-chat:close') show(false);
    // Until the panel is there, a phone keeps the button, so a page that never loads can be closed.
    if (what === 'voice-chat:ready') {
      box.classList.add('ready');
      // The focus a frame got before its page was there is lost in Safari, which lets only the site give it.
      const at = document.activeElement;
      const here = typing && (at === host || at === document.body);
      if (here) frame.focus();
      if (!frame.hidden) tell(here ? 'focus' : 'open');
    }
    // Only a visitor with a chat gets the panel loaded on the next page, to see the team's replies.
    if (what === 'voice-chat:kept') kept('localStorage', name, value === '1' ? 'used' : '');
    if (what === 'voice-chat:unread') {
      count.textContent = value ?? '';
      count.hidden = !(Number(value) > 0);
      count.setAttribute('aria-label', `${value} ${BUTTON_WORDS[language].new}`);
    }
  });
  document.addEventListener('click', (event) => {
    if (!(event.target instanceof Element) || event.target.closest('[data-voice-chat-open]') === null) return;
    event.preventDefault();
    show(true);
  });
  // The chat stays open from page to page, but not over the whole screen of a phone.
  if (kept('sessionStorage', name) === 'open' && !small.matches) show(true, false);
  else if (kept('localStorage', name) === 'used') load();
}

const CSS_ESCAPE = (value: string): string => value.replace(/["\\]/g, '\\$&');

const script = document.currentScript;
if (script instanceof HTMLScriptElement) {
  const start = () => void add(script).catch(() => {});
  if (document.body) start();
  else addEventListener('DOMContentLoaded', start);
}
