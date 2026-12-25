// An HTTP-level fake of the Bot API methods the adapter uses, built from its reference
// (https://core.telegram.org/bots/api, read 25 December 2026): one bot, its webhook and its chats.

import type { VendorFailureKind } from '@devresponse/voice-contracts';

const FAILURES: Partial<Record<VendorFailureKind, { status: number; description: string; parameters?: object }>> = {
  auth: { status: 401, description: 'Unauthorized' },
  rate_limited: { status: 429, description: 'Too Many Requests: retry after 7', parameters: { retry_after: 7 } },
  unavailable: { status: 502, description: 'Bad Gateway' },
};

export class FakeTelegram {
  /** Made up: no bot has it. */
  readonly token = '1000000001:made-up_token_for_tests_only_000000';
  readonly bot = { id: 1_000_000_001, is_bot: true, first_name: 'Maple Dental', username: 'maple_dental_bot' };
  webhook: { url: string; secret_token: string; allowed_updates: string[] } | undefined;
  readonly calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  readonly #blocked = new Set<string>();
  readonly #failures: VendorFailureKind[] = [];
  #update = 500;

  readonly fetch = async (request: Request): Promise<Response> => {
    const [, bot, method = ''] = new URL(request.url).pathname.split('/');
    const body = (await request.json()) as Record<string, unknown>;
    const failure = this.#failures.shift();
    const planned = failure === undefined ? undefined : FAILURES[failure];
    if (planned !== undefined) return refuse(planned.status, planned.description, planned.parameters);
    if (bot !== `bot${this.token}`) return refuse(401, 'Unauthorized');
    this.calls.push({ method, body });
    switch (method) {
      case 'getMe':
        return answer(this.bot);
      case 'setWebhook':
        if (!String(body.url).startsWith('https://')) {
          return refuse(400, 'Bad Request: bad webhook: An HTTPS URL must be provided for webhook');
        }
        this.webhook = body as unknown as FakeTelegram['webhook'];
        return answer(true);
      case 'deleteWebhook':
        this.webhook = undefined;
        return answer(true);
      case 'sendMessage': {
        const text = String(body.text);
        if (text === '') return refuse(400, 'Bad Request: message text is empty');
        if (text.length > 4_096) return refuse(400, 'Bad Request: message is too long');
        if (this.#blocked.has(String(body.chat_id))) return refuse(403, 'Forbidden: bot was blocked by the user');
        if (typeof body.chat_id !== 'number') return refuse(400, 'Bad Request: chat not found');
        return answer({ message_id: this.calls.length, chat: { id: body.chat_id, type: 'private' }, text });
      }
      case 'sendChatAction':
        return answer(true);
      default:
        return refuse(404, 'Not Found');
    }
  };

  failNext(kind: VendorFailureKind): void {
    this.#failures.push(kind);
  }

  block(chat: string): void {
    this.#blocked.add(chat);
  }

  delivered(chat: string): string[] {
    return this.calls
      .filter((call) => call.method === 'sendMessage' && String(call.body.chat_id) === chat)
      .map((call) => String(call.body.text));
  }

  /** The webhook request for a message, as Telegram sends it. */
  update(
    chat: string,
    message: Record<string, unknown>,
    from: Record<string, unknown> = {},
    type = 'private',
  ): { headers: Record<string, string>; body: string } {
    this.#update += 1;
    return {
      headers: {
        'content-type': 'application/json',
        'x-telegram-bot-api-secret-token': this.webhook?.secret_token ?? '',
      },
      body: JSON.stringify({
        update_id: this.#update,
        message: {
          message_id: this.#update,
          from: { id: Number(chat), is_bot: false, first_name: 'Ana', ...from },
          chat: { id: Number(chat), type, first_name: 'Ana' },
          date: 1_800_000_000,
          ...message,
        },
      }),
    };
  }
}

function answer(result: unknown): Response {
  return Response.json({ ok: true, result });
}

function refuse(status: number, description: string, parameters?: object): Response {
  return Response.json(
    { ok: false, error_code: status, description, ...(parameters === undefined ? {} : { parameters }) },
    { status },
  );
}
