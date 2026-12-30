// Telegram as a channel of the text chat (design 21.7 step 4), over the Bot API
// (https://core.telegram.org/bots/api). An account is an organization's own bot and its key the bot's
// token. The token is part of every request's path, so no error here names a URL or keeps a cause.

import {
  type ChatChannelAccount,
  type ChatChannelAdapter,
  type ChatChannelMessage,
  type ChatChannelRequest,
  chatTextParts,
  failureKindForStatus,
  VendorError,
  type VendorErrorInit,
  type VendorFailureKind,
} from '@devresponse/voice-contracts';

export type Fetch = (request: Request) => Promise<Response>;

export interface TelegramChannelOptions {
  /** Default `https://api.telegram.org`. */
  baseUrl?: string;
  /** Default: the global `fetch`. */
  fetch?: Fetch;
  /** Default 10 seconds. */
  timeoutMs?: number;
}

/** The header that carries the secret given to `setWebhook`. */
const SECRET_HEADER = 'x-telegram-bot-api-secret-token';
const TOKEN = /^[0-9]{5,20}:[A-Za-z0-9_-]{30,64}$/;
/** What a 400 or 403 says when the person, rather than the request, is the reason. */
const UNREACHABLE = /chat not found|user is deactivated|bot was blocked|bot can't initiate|peer_id_invalid/i;

type Json = Record<string, unknown>;
const object = (value: unknown): Json => (typeof value === 'object' && value !== null ? (value as Json) : {});
const string = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);
/** Telegram's IDs are whole numbers a JavaScript number holds exactly. */
const id = (value: unknown): string | null => (Number.isSafeInteger(value) ? String(value) : null);

export function createTelegramChannel(options: TelegramChannelOptions = {}): ChatChannelAdapter {
  const kind = 'telegram';
  const maxTextChars = 4_096;
  const baseUrl = options.baseUrl ?? 'https://api.telegram.org';
  const timeoutMs = options.timeoutMs ?? 10_000;
  const send: Fetch = options.fetch ?? ((request) => fetch(request));

  const fail = (failure: VendorFailureKind, message: string, extra: Partial<VendorErrorInit> = {}) =>
    new VendorError({ ...extra, kind: failure, adapter: kind, message: `telegram: ${message}` });

  async function call(key: string, method: string, body: Json = {}): Promise<unknown> {
    if (!TOKEN.test(key)) throw fail('auth', "the key is not a bot's token");
    const signal = AbortSignal.timeout(timeoutMs);
    const request = new Request(`${baseUrl}/bot${key}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    // On Node a request follows its signal only weakly: once it is collected, the timeout never
    // reaches the fetch, which then waits for ever. This listener keeps it until the signal fires or
    // is dropped with the call.
    const held = () => void request.signal;
    signal.addEventListener('abort', held, { once: true });
    let status: number;
    let answer: Json;
    try {
      const response = await send(request);
      status = response.status;
      const text = await response.text();
      try {
        answer = object(JSON.parse(text));
      } catch {
        answer = {};
      }
    } catch {
      if (signal.aborted) throw fail('timeout', `${method} had no answer within ${timeoutMs} ms`);
      throw fail('unavailable', `${method} failed before an answer`);
    } finally {
      signal.removeEventListener('abort', held);
    }
    if (status === 200 && answer.ok === true) return answer.result;
    if (status === 200) throw fail('unavailable', `${method} answered something else than the Bot API`, { status });
    const retryAfter = object(answer.parameters).retry_after;
    throw fail(failureOf(status, string(answer.description) ?? ''), `${method} answered ${status}`, {
      status,
      ...(typeof retryAfter === 'number' && retryAfter >= 0 ? { retryAfterMs: retryAfter * 1_000 } : {}),
    });
  }

  return {
    kind,
    maxTextChars,
    answerWindowMs: null,

    async account(key): Promise<ChatChannelAccount> {
      const bot = object(await call(key, 'getMe'));
      const botId = id(bot.id);
      const username = string(bot.username);
      if (botId === null || username === null) throw fail('unavailable', 'getMe named no bot');
      return { id: botId, name: `@${username}`, url: `https://t.me/${username}` };
    },

    async listen(key, webhook) {
      await call(key, 'setWebhook', { url: webhook.url, secret_token: webhook.secret, allowed_updates: ['message'] });
    },

    async stop(key) {
      await call(key, 'deleteWebhook');
    },

    receive(request: ChatChannelRequest): ChatChannelMessage[] | null {
      if (!request.isSecret(request.headers[SECRET_HEADER] ?? '')) return null;
      let update: Json;
      try {
        update = object(JSON.parse(new TextDecoder().decode(request.body)));
      } catch {
        return [];
      }
      const message = object(update.message);
      const chat = object(message.chat);
      const from = object(message.from);
      const updateId = id(update.update_id);
      const conversation = id(chat.id);
      // A group's talk isn't meant for the bot, and two bots could answer each other for ever.
      if (updateId === null || conversation === null || chat.type !== 'private' || from.is_bot === true) return [];
      const written = string(message.text) ?? string(message.caption);
      const command = written === null ? null : /^\/([A-Za-z0-9_]+)(?:@[A-Za-z0-9_]+)?(?=\s|$)/.exec(written);
      const opened = command?.[1]?.toLowerCase() === 'start';
      const name = [string(from.first_name), string(from.last_name)].filter((part) => part !== null).join(' ');
      return [
        {
          id: updateId,
          conversation,
          text:
            opened || written === null
              ? null
              : command === null
                ? written
                : `${command[1]}${written.slice(command[0].length)}`,
          opened,
          name: name === '' ? null : name,
          language: string(from.language_code),
        },
      ];
    },

    async send(key, { conversation, text }) {
      for (const part of chatTextParts(text, maxTextChars)) {
        // No parse_mode: the text is shown as it is, whatever characters it holds.
        await call(key, 'sendMessage', {
          chat_id: Number(conversation),
          text: part,
          link_preview_options: { is_disabled: true },
        });
      }
    },

    async typing(key, conversation) {
      await call(key, 'sendChatAction', { chat_id: Number(conversation), action: 'typing' });
    },
  };
}

function failureOf(status: number, description: string): VendorFailureKind {
  if ((status === 400 || status === 403) && UNREACHABLE.test(description)) return 'not_found';
  // 401 for a revoked token, 404 for one that never was.
  if (status === 401 || status === 404) return 'auth';
  // Any other 403 is about this person too: the token itself was accepted.
  if (status === 403) return 'not_found';
  return failureKindForStatus(status);
}
