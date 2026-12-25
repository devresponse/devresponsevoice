// The chat panel, on its page at /chat/v1/frame/{key}: in the website's iframe, or opened by itself as
// the organization's chat page.

import type { ChatLanguage, ChatSession, ChatSource } from '@devresponse/voice-contracts';
import { render } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { ApiError, ChatApi, type FrameData } from './api.ts';
import { asText, inkOn } from './color.ts';
import { piecesOf } from './text.ts';
import { pickLanguage, WORDS } from './words.ts';

interface Line {
  id: string;
  sender: 'visitor' | 'agent' | 'staff';
  text: string;
  sources: ChatSource[];
}

const data = JSON.parse(document.getElementById('data')?.textContent ?? '') as FrameData;
const { widget } = data;
const about = new URLSearchParams(location.hash.slice(1));
const api = new ChatApi(new URL('../', location.href).href);
const framed = window.parent !== window;
const MEMORY = `voice-chat:${widget.key}`;

/** The browser can refuse storage inside another site's page; the chat then lasts as long as the page. */
const memory = {
  read(): ChatSession | null {
    try {
      const saved = JSON.parse(localStorage.getItem(MEMORY) ?? 'null') as ChatSession | null;
      return saved !== null && new Date(saved.expires_at) > new Date() ? saved : null;
    } catch {
      return null;
    }
  },
  write(session: ChatSession | null): void {
    try {
      if (session === null) localStorage.removeItem(MEMORY);
      else localStorage.setItem(MEMORY, JSON.stringify(session));
    } catch {}
  },
};

/** randomUUID exists only on https pages and localhost. */
const newId = (): string =>
  crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(16)).join('');

interface HumanCheck {
  render(element: HTMLElement, options: Record<string, unknown>): unknown;
}

function Check({ onToken }: { onToken: (token: string) => void }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const check = data.human_check;
    if (check === null) return;
    const show = (): void => {
      const service = (window as unknown as Record<string, HumanCheck | undefined>)[check.object];
      if (box.current !== null)
        service?.render(box.current, { sitekey: widget.human_check_site_key, callback: onToken });
    };
    // The page holds the check's script (packages/chat, `checkScript`), which may have loaded already.
    if (check.object in window) return show();
    const script = document.getElementById('check');
    script?.addEventListener('load', show);
    return () => script?.removeEventListener('load', show);
  }, []);
  return <div class="check" ref={box} />;
}

function Text({ text }: { text: string }) {
  return (
    <>
      {piecesOf(text).map((piece) => {
        if (piece.kind !== 'link') return piece.kind === 'bold' ? <strong>{piece.text}</strong> : piece.text;
        return (
          <a href={piece.href} target="_blank" rel="noopener noreferrer nofollow">
            {piece.text}
          </a>
        );
      })}
    </>
  );
}

function Panel() {
  const [language, setLanguage] = useState<ChatLanguage>(() =>
    pickLanguage(
      widget.texts.map((one) => one.language),
      [about.get('language'), ...navigator.languages],
    ),
  );
  const [lines, setLines] = useState<Line[]>([]);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ text: string; retry: string | null } | null>(null);
  const [checkToken, setCheckToken] = useState<string | null>(null);
  const session = useRef<ChatSession | null>(memory.read());
  const log = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  /** Whether the end of the log was in view, so an answer being written keeps it there. */
  const atEnd = useRef(true);

  const words = WORDS[language];
  const texts = widget.texts.find((one) => one.language === language) ?? widget.texts[0];
  const mustCheck = data.human_check !== null && session.current === null && checkToken === null;

  useEffect(() => {
    document.documentElement.lang = language;
    document.title = texts?.title ?? '';
  }, [language]);

  const load = async (): Promise<void> => {
    if (session.current === null) return;
    const messages = await api.messages(session.current.session_token);
    setLines(messages.map(({ id, sender, text, sources }) => ({ id, sender, text, sources })));
  };
  const forget = (): void => {
    session.current = null;
    memory.write(null);
  };

  useEffect(() => {
    void load().catch((error) => {
      if (error instanceof ApiError && error.status === 401) forget();
    });
    input.current?.focus();
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && framed) close();
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    if (atEnd.current) log.current?.scrollTo(0, log.current.scrollHeight);
  }, [lines, busy, problem]);

  const close = (): void => window.parent.postMessage('voice-chat:close', '*');

  const answer = async (id: string, text: string, again = false): Promise<void> => {
    if (session.current === null) {
      session.current = await api.start({
        widget_key: widget.key,
        language,
        ...(about.get('page') ? { page_url: about.get('page') as string } : {}),
        ...(checkToken === null ? {} : { human_check_token: checkToken }),
      });
      setCheckToken(null);
      memory.write(session.current);
    }
    try {
      for await (const event of api.send(session.current, { id, text })) {
        if (event.type === 'TEXT_MESSAGE_START') {
          setLines((all) => [...all, { id: event.messageId, sender: 'agent', text: '', sources: [] }]);
        } else if (event.type === 'TEXT_MESSAGE_CONTENT') {
          setLines((all) =>
            all.map((line) => (line.id === event.messageId ? { ...line, text: line.text + event.delta } : line)),
          );
        } else if (event.type === 'CUSTOM') {
          setLines((all) =>
            all.map((line, at) => (at === all.length - 1 ? { ...line, sources: event.value.sources } : line)),
          );
        } else if (event.type === 'RUN_ERROR') {
          setProblem({ text: event.message, retry: null });
        }
      }
    } catch (error) {
      const status = error instanceof ApiError ? error.status : 0;
      // The chat has ended or was erased: go on in a new one, once.
      if (status === 401 && !again) {
        forget();
        if (data.human_check === null) {
          setLines((all) => all.slice(-1));
          return answer(id, text, true);
        }
      }
      // Already sent, or being answered in another tab: show what there is.
      if (status === 409) return load();
      throw error;
    }
  };

  const ask = async (text: string): Promise<void> => {
    const question = text.trim();
    if (question === '' || busy) return;
    if (mustCheck) return setProblem({ text: words.check, retry: null });
    atEnd.current = true;
    const id = newId();
    setProblem(null);
    setDraft('');
    setBusy(true);
    setLines((all) => [...all, { id, sender: 'visitor', text: question, sources: [] }]);
    try {
      await answer(id, question);
    } catch (error) {
      const limited = error instanceof ApiError && error.status === 429;
      setLines((all) => all.filter((line) => line.id !== id));
      setProblem({ text: limited ? words.busy : words.failed, retry: question });
    } finally {
      setBusy(false);
      input.current?.focus();
    }
  };

  // Documents only: a FAQ's title is the question just asked, and hours and services speak for themselves.
  const sourceText = (sources: readonly ChatSource[]): string =>
    sources.flatMap((one) => (one.kind === 'document' && one.title !== null ? [one.title] : [])).join(', ');

  const last = lines.at(-1);
  return (
    <div class="panel">
      <header>
        <h1>{texts?.title}</h1>
        {widget.texts.length > 1 && lines.length === 0 && (
          <button
            type="button"
            class="tool"
            lang={language === 'en' ? 'fr' : 'en'}
            onClick={() => setLanguage(language === 'en' ? 'fr' : 'en')}
          >
            {words.other}
          </button>
        )}
        {lines.length > 0 && !busy && (
          <button
            type="button"
            class="tool"
            onClick={() => {
              forget();
              setLines([]);
              setProblem(null);
              input.current?.focus();
            }}
          >
            {words.again}
          </button>
        )}
        {framed && (
          <button type="button" class="tool" aria-label={words.close} onClick={close}>
            <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true">
              <path d="M5 5l10 10M15 5L5 15" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
            </svg>
          </button>
        )}
      </header>
      <div
        class="log"
        ref={log}
        role="log"
        aria-busy={busy}
        // Scrolled with the keyboard too.
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region takes the focus (WCAG 2.1.1)
        tabIndex={0}
        onScroll={(event) => {
          const box = event.currentTarget;
          atEnd.current = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
        }}
      >
        <p>{texts?.greeting}</p>
        <p class="notice">{words.notice}</p>
        {lines.length === 0 && (texts?.suggestions.length ?? 0) > 0 && (
          <ul class="suggestions">
            {texts?.suggestions.map((suggestion) => (
              <li>
                <button type="button" class="chip" onClick={() => void ask(suggestion)}>
                  {suggestion}
                </button>
              </li>
            ))}
          </ul>
        )}
        {lines.map((line) => (
          <div key={line.id}>
            <p class={line.sender === 'visitor' ? 'asked' : 'answered'}>
              <span class="unseen">
                {line.sender === 'visitor' ? words.you : line.sender === 'staff' ? words.team : words.answer}:{' '}
              </span>
              <Text text={line.text} />
            </p>
            {sourceText(line.sources) !== '' && (
              <p class="source">
                {words.from} {sourceText(line.sources)}
              </p>
            )}
          </div>
        ))}
        {busy && last?.sender === 'visitor' && (
          <p class="waiting">
            <span class="unseen">{words.writing}</span>
            <i />
            <i />
            <i />
          </p>
        )}
        {mustCheck && <Check onToken={(token) => setCheckToken(token)} />}
        {problem !== null && (
          <div class="problem" role="alert">
            {problem.text}
            {problem.retry !== null && (
              <button type="button" class="chip" onClick={() => void ask(problem.retry ?? '')}>
                {words.retry}
              </button>
            )}
          </div>
        )}
      </div>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void ask(draft);
        }}
      >
        <textarea
          ref={input}
          rows={1}
          value={draft}
          maxLength={data.message_max_chars}
          placeholder={words.ask}
          aria-label={words.ask}
          onInput={(event) => setDraft(event.currentTarget.value)}
          onKeyDown={(event) => {
            // An Enter that ends an input method's word is not a send.
            if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
              event.preventDefault();
              void ask(draft);
            }
          }}
        />
        <button type="submit" class="send" disabled={busy || draft.trim() === ''}>
          {words.send}
        </button>
      </form>
    </div>
  );
}

const app = document.getElementById('app');
if (app !== null) {
  const { style } = document.documentElement;
  style.setProperty('--accent', widget.color);
  style.setProperty('--accent-ink', inkOn(widget.color));
  style.setProperty('--accent-text', asText(widget.color));
  render(<Panel />, app);
}
