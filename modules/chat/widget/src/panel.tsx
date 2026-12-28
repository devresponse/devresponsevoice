// The chat panel, on its page at /chat/v1/frame/{key}: in the website's iframe, or opened by itself as
// the organization's chat page.

import type {
  ChatAnswering,
  ChatLanguage,
  ChatPublicMessages,
  ChatRequestKind,
  ChatSession,
  ChatSource,
} from '@devresponse/voice-contracts';
import { render } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { ApiError, ChatApi, type FrameData } from './api.ts';
import { asText, inkOn } from './color.ts';
import { pickLanguage } from './language.ts';
import { answered, asked, isStored, type Line, lastSeq, merge, unread } from './lines.ts';
import { Memory } from './memory.ts';
import { RequestForm, type TeamRequest } from './request-form.tsx';
import { piecesOf } from './text.ts';
import { WORDS } from './words.ts';

/** How often the panel looks for the team's reply, while it is in view and while it isn't. */
const LOOK_EVERY_MS = 5_000;
const LOOK_HIDDEN_EVERY_MS = 30_000;
/** How often, and how many times, it looks for an answer that another tab or a broken connection left behind. */
const ANSWER_EVERY_MS = 2_000;
const ANSWER_LOOKS = 10;

const data = JSON.parse(document.getElementById('data')?.textContent ?? '') as FrameData;
const { widget } = data;
const about = new URLSearchParams(location.hash.slice(1));
const api = new ChatApi(new URL('../', location.href).href);
const framed = window.parent !== window;
const memory = new Memory(widget.key);

/** To the loader, on whichever of the widget's websites it is; nothing in it is private. */
const tell = (what: string): void => {
  if (framed) window.parent.postMessage(`voice-chat:${what}`, '*');
};
const statusOf = (error: unknown): number => (error instanceof ApiError ? error.status : 0);
/** A device whose keyboard is on its screen, and covers half of it. */
const touch = matchMedia('(pointer: coarse)').matches;
const growsByItself = CSS.supports('field-sizing', 'content');
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** randomUUID exists only on https pages and localhost. */
const newId = (): string =>
  crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(16)).join('');

interface HumanCheck {
  render(element: HTMLElement, options: Record<string, unknown>): unknown;
}

function Check({ onToken }: { onToken: (token: string | null) => void }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const check = data.human_check;
    if (check === null) return;
    const show = (): void => {
      const service = (window as unknown as Record<string, HumanCheck | undefined>)[check.object];
      if (box.current !== null)
        service?.render(box.current, {
          sitekey: widget.human_check_site_key,
          callback: onToken,
          'expired-callback': () => onToken(null),
        });
    };
    // The page holds the check's script (modules/chat/service, `checkScript`), which may have loaded already.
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

function Icon({ d }: { d: string }) {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true">
      <path d={d} fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}
const CROSS = 'M5 5l10 10M15 5L5 15';
const THUMB = 'M7 9l3-6c1.5 0 2 1 2 2v3h4c1 0 1.5.8 1.3 1.7l-1.2 5.5c-.2.8-.7 1.3-1.5 1.3H7M7 9v7.5H3.5V9H7';

interface Problem {
  text: string;
  retry: { key: string; text: string } | null;
}

function Panel() {
  const [language, setLanguage] = useState<ChatLanguage>(() =>
    pickLanguage(
      widget.texts.map((one) => one.language),
      [about.get('language'), ...navigator.languages],
    ),
  );
  const [lines, setShown] = useState<Line[]>([]);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [form, setForm] = useState<ChatRequestKind | null>(null);
  const [team, setTeam] = useState<{ answering: ChatAnswering; waiting: boolean }>({
    answering: 'agent',
    waiting: false,
  });
  /** Whether the visitor can see the panel: by itself always, in a website once the loader says so. */
  const [open, setOpen] = useState(!framed);
  const [checkToken, setCheckToken] = useState<string | null>(null);
  const session = useRef(memory.session());
  /** The lines as they are now, for work that goes on between two renders. */
  const current = useRef<Line[]>([]);
  const working = useRef(false);
  const stop = useRef<AbortController | null>(null);
  /** The ID of the request to the team under way, so that sending it again is not a second one. */
  const requestId = useRef<string | null>(null);
  const log = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  /** Whether the end of the log was in view, so an answer being written keeps it there. */
  const atEnd = useRef(true);

  /**
   * Puts the focus where the visitor goes on: in the input, or, where that would bring up a keyboard over
   * what there is to read, in the conversation.
   */
  const rest = (): void => {
    if (!touch) input.current?.focus();
    else if (document.activeElement !== input.current) log.current?.focus({ preventScroll: true });
  };

  const words = WORDS[language];
  const texts = widget.texts.find((one) => one.language === language) ?? widget.texts[0];
  const mustCheck = data.human_check !== null && session.current === null && checkToken === null;

  const setLines = (change: (lines: Line[]) => Line[]): void => {
    current.current = change(current.current);
    setShown(current.current);
  };
  const take = ({ items, answering, waiting }: ChatPublicMessages): void => {
    setLines((all) => merge(all, items));
    setTeam({ answering, waiting });
  };
  const keep = (chat: ChatSession | null): void => {
    session.current = chat;
    memory.keep(chat);
    tell(`kept=${chat === null ? 0 : 1}`);
  };
  const forget = (): void => {
    keep(null);
    requestId.current = null;
    setTeam({ answering: 'agent', waiting: false });
  };
  const work = async (job: () => Promise<void>): Promise<void> => {
    working.current = true;
    setBusy(true);
    try {
      await job();
    } finally {
      working.current = false;
      setBusy(false);
    }
  };

  /** Gets what the server has and the panel doesn't. */
  const sync = async (): Promise<void> => {
    const asking = session.current;
    if (asking === null) return;
    const found = await api.messages(asking.session_token, lastSeq(current.current));
    // A new chat may have begun meanwhile.
    if (session.current === asking) take(found);
  };

  useEffect(() => {
    document.documentElement.lang = language;
    document.title = texts?.title ?? '';
  }, [language]);

  useEffect(() => {
    void sync().catch((error) => {
      if (statusOf(error) === 401) forget();
    });
    if (!framed) rest();
    const onKey = (event: KeyboardEvent): void => {
      // Safari lets no script in another site's frame move the focus before the visitor does something in it:
      // the first key they type is that, and lands in the input.
      const types = event.key.length === 1 && event.key !== ' ' && !event.ctrlKey && !event.metaKey && !event.altKey;
      if (types && document.activeElement === document.body) input.current?.focus();
      if (event.key === 'Escape' && !event.isComposing) tell('close');
    };
    const onMessage = (event: MessageEvent): void => {
      if (event.source !== window.parent) return;
      if (event.data === 'voice-chat:closed') setOpen(false);
      if (event.data === 'voice-chat:open' || event.data === 'voice-chat:focus') setOpen(true);
      if (event.data === 'voice-chat:focus') rest();
    };
    addEventListener('keydown', onKey);
    addEventListener('message', onMessage);
    tell('ready');
    tell(`kept=${session.current === null ? 0 : 1}`);
    return () => {
      removeEventListener('keydown', onKey);
      removeEventListener('message', onMessage);
    };
  }, []);

  // The team's replies come when they come: look for them while one is expected.
  const expecting = team.answering === 'staff' || team.waiting;
  useEffect(() => {
    if (!expecting) return;
    const look = (): void => {
      if (document.hidden || working.current) return;
      void sync().catch((error) => {
        if (statusOf(error) === 401) forget();
      });
    };
    if (open) look();
    const timer = setInterval(look, open ? LOOK_EVERY_MS : LOOK_HIDDEN_EVERY_MS);
    return () => clearInterval(timer);
  }, [expecting, open]);

  useEffect(() => {
    if (open && lines.length > 0) memory.see(lastSeq(lines));
    tell(`unread=${open ? 0 : unread(lines, memory.seen())}`);
  }, [lines, open]);

  useEffect(() => {
    // Before the first question there is a greeting to read, from its start.
    if (atEnd.current && lines.length > 0) log.current?.scrollTo(0, log.current.scrollHeight);
  }, [lines, busy, problem, form, open]);

  // A keyboard that comes up leaves less room: the end stays in view.
  useEffect(() => {
    const onResize = (): void => {
      if (atEnd.current && current.current.length > 0) log.current?.scrollTo(0, log.current.scrollHeight);
    };
    addEventListener('resize', onResize);
    return () => removeEventListener('resize', onResize);
  }, []);

  // The input grows with what is typed, also in the browsers whose style sheets can't say so.
  useEffect(() => {
    const box = input.current;
    if (growsByItself || box === null) return;
    box.style.height = 'auto';
    box.style.height = `${box.scrollHeight + box.offsetHeight - box.clientHeight}px`;
  }, [draft, form]);

  const begin = async () => {
    if (session.current !== null) return session.current;
    // A check's token works once, whatever comes of it.
    const token = checkToken;
    setCheckToken(null);
    const chat = await api.start({
      widget_key: widget.key,
      language,
      ...(about.get('page') ? { page_url: about.get('page') as string } : {}),
      ...(token === null ? {} : { human_check_token: token }),
    });
    keep(chat);
    return chat;
  };

  /** Runs `job` in the chat, or in a new one when the old one has ended or was erased. */
  const inChat = async <T,>(job: (chat: Awaited<ReturnType<typeof begin>>) => Promise<T>): Promise<T> => {
    const known = session.current !== null;
    try {
      return await job(await begin());
    } catch (error) {
      if (statusOf(error) !== 401 || !known) throw error;
      forget();
      setLines((all) => all.filter((line) => line.seq === null));
      if (data.human_check !== null) throw error;
      return job(await begin());
    }
  };

  /** Sends the visitor's line `key` and shows the answer as it is written. */
  const converse = async (key: string, text: string, signal: AbortSignal): Promise<void> => {
    await inChat(async (chat) => {
      let ended = false;
      for await (const event of api.send(chat, { id: key, text }, signal)) {
        if (event.type === 'TEXT_MESSAGE_START') {
          setLines((all) => [...all, answered(event.messageId)]);
        } else if (event.type === 'TEXT_MESSAGE_CONTENT') {
          setLines((all) =>
            all.map((line) => (line.id === event.messageId ? { ...line, text: line.text + event.delta } : line)),
          );
        } else if (event.type === 'CUSTOM') {
          const { sources, offer } = event.value;
          setLines((all) => all.map((line, at) => (at === all.length - 1 ? { ...line, sources, offer } : line)));
        } else if (event.type === 'RUN_ERROR') {
          ended = true;
          setProblem({ text: event.message, retry: { key: newId(), text } });
        } else if (event.type === 'RUN_FINISHED') {
          ended = true;
        }
      }
      if (!ended) throw new ApiError(0);
    });
  };

  /** The answer to a line the server already has: another tab, or a connection that broke, asked for it. */
  const waitForAnswer = async (): Promise<boolean> => {
    for (let looks = 0; looks < ANSWER_LOOKS; looks += 1) {
      await sync();
      if (current.current.at(-1)?.sender !== 'visitor') return true;
      await pause(ANSWER_EVERY_MS);
    }
    return false;
  };

  const ask = async (text: string, key = newId()): Promise<void> => {
    const question = text.trim();
    if (question === '' || working.current) return;
    if (mustCheck) return setProblem({ text: words.check, retry: null });
    const failed = problem?.retry?.key;
    atEnd.current = true;
    setProblem(null);
    setDraft('');
    setLines((all) => {
      const kept = all.filter((line) => line.key !== failed || line.key === key || line.seq !== null);
      return kept.some((line) => line.key === key) ? kept : [...kept, asked(key, question)];
    });
    const control = new AbortController();
    stop.current = control;
    await work(async () => {
      try {
        // Twice: an answer the visitor stopped may still be ending on the server.
        for (let again = false; ; again = true) {
          try {
            await converse(key, question, control.signal);
            break;
          } catch (error) {
            if (statusOf(error) !== 409) throw error;
            await sync();
            if (isStored(current.current, key)) {
              if (await waitForAnswer()) break;
              throw error;
            }
            if (again) throw error;
            await pause(ANSWER_EVERY_MS);
          }
        }
        await sync().catch(() => {});
      } catch (error) {
        if (control.signal.aborted) return;
        if (error instanceof ApiError && error.full) return setProblem({ text: words.full, retry: null });
        // The server has the question but never answered it: only a new one gets an answer.
        const retry = { key: isStored(current.current, key) ? newId() : key, text: question };
        setProblem({ text: statusOf(error) === 429 ? words.busy : words.failed, retry });
      }
    });
    stop.current = null;
    rest();
  };

  const contact = async (request: TeamRequest): Promise<void> => {
    if (working.current) return;
    if (mustCheck) return setProblem({ text: words.check, retry: null });
    setProblem(null);
    requestId.current ??= newId();
    const id = requestId.current;
    await work(async () => {
      try {
        await inChat(async (chat) => take(await api.request(chat.session_token, { id, ...request })));
      } catch (error) {
        const status = statusOf(error);
        const full = error instanceof ApiError && error.full;
        if (status === 409) await sync().catch(() => {});
        else {
          const text = status === 422 ? words.invalid : full ? words.many : status === 429 ? words.busy : words.notSent;
          return setProblem({ text, retry: null });
        }
      }
      requestId.current = null;
      atEnd.current = true;
      setForm(null);
    });
  };

  const rate = async (line: Line, helpful: boolean): Promise<void> => {
    if (session.current === null || line.id === null) return;
    const next = line.helpful === helpful ? null : helpful;
    const mark = (value: boolean | null): void =>
      setLines((all) => all.map((one) => (one.key === line.key ? { ...one, helpful: value } : one)));
    mark(next);
    await api.rate(session.current.session_token, line.id, next).catch(() => mark(line.helpful));
  };

  const openForm = (kind: ChatRequestKind | null): void => {
    setProblem(null);
    setForm(kind);
  };
  useEffect(() => {
    if (form === null && open) rest();
  }, [form]);

  // Documents only: a FAQ's title is the question just asked, and hours and services speak for themselves.
  const sourceText = (sources: readonly ChatSource[]): string =>
    sources.flatMap((one) => (one.kind === 'document' && one.title !== null ? [one.title] : [])).join(', ');

  const last = lines.at(-1);
  return (
    <div class="panel">
      <header>
        <h1 title={texts?.title}>{texts?.title}</h1>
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
        {lines.length > 0 && !busy && form === null && (
          <button
            type="button"
            class="tool"
            onClick={() => {
              forget();
              setLines(() => []);
              setProblem(null);
              rest();
            }}
          >
            {words.again}
          </button>
        )}
        {framed && (
          <button type="button" class="tool" aria-label={words.close} onClick={() => tell('close')}>
            <Icon d={CROSS} />
          </button>
        )}
      </header>
      {form !== null ? (
        <RequestForm
          kind={form}
          words={words}
          messageMaxChars={data.message_max_chars}
          busy={busy}
          problem={problem?.text ?? null}
          onKind={setForm}
          onSend={(request) => void contact(request)}
          onBack={() => openForm(null)}
        >
          {mustCheck && <Check onToken={setCheckToken} />}
        </RequestForm>
      ) : (
        <>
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
              <div key={line.key}>
                {line.sender === 'staff' && (
                  <p class="who" aria-hidden="true">
                    {words.team}
                  </p>
                )}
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
                {line.sender === 'agent' &&
                  line.seq !== null &&
                  (line.answeredBy === 'ai' || line.sources.length > 0) && (
                    <p class="rate">
                      <button
                        type="button"
                        aria-label={words.helpful}
                        aria-pressed={line.helpful === true}
                        onClick={() => void rate(line, true)}
                      >
                        <Icon d={THUMB} />
                      </button>
                      <button
                        type="button"
                        class="down"
                        aria-label={words.unhelpful}
                        aria-pressed={line.helpful === false}
                        onClick={() => void rate(line, false)}
                      >
                        <Icon d={THUMB} />
                      </button>
                    </p>
                  )}
                {line === last && line.offer !== null && !busy && (
                  <button type="button" class="chip offer" onClick={() => openForm(line.offer)}>
                    {words[line.offer]}
                  </button>
                )}
              </div>
            ))}
            {busy && last?.sender === 'visitor' && team.answering === 'agent' && (
              <p class="waiting">
                <span class="unseen">{words.writing}</span>
                <i />
                <i />
                <i />
              </p>
            )}
            {team.answering === 'staff' && <p class="notice">{words.teamHere}</p>}
            {mustCheck && <Check onToken={setCheckToken} />}
            {problem !== null && (
              <div class="problem" role="alert">
                {problem.text}
                {problem.retry !== null && (
                  <button
                    type="button"
                    class="chip"
                    onClick={() => problem.retry !== null && void ask(problem.retry.text, problem.retry.key)}
                  >
                    {words.retry}
                  </button>
                )}
              </div>
            )}
          </div>
          <form
            class="ask"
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
            {busy && team.answering === 'agent' ? (
              <button type="button" class="send" onClick={() => stop.current?.abort()}>
                {words.stop}
              </button>
            ) : (
              <button type="submit" class="send" disabled={busy || draft.trim() === ''}>
                {words.send}
              </button>
            )}
          </form>
          <p class="more">
            <button type="button" class="link" disabled={busy} onClick={() => openForm('message')}>
              {words.contact}
            </button>
          </p>
        </>
      )}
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
