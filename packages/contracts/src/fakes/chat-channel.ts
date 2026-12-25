// A messaging app for tests (design 21.7 step 4). Its accounts are keys made with `addAccount`; people
// write with `message`, which gives the webhook request the app would send.

import {
  type ChatChannelAccount,
  type ChatChannelAdapter,
  type ChatChannelKind,
  type ChatChannelMessage,
  type ChatChannelRequest,
  chatTextParts,
} from '../vendors/chat-channel.ts';
import { VendorError, type VendorFailureKind } from '../vendors/errors.ts';

export interface FakeSentText {
  key: string;
  conversation: string;
  text: string;
}

const SECRET_HEADER = 'x-fake-secret';

/** Test controls: `addAccount`, `revoke`, `block`, `message`, `failNext`, `sent`, `typed`, `webhookOf`. */
export class FakeChatChannel implements ChatChannelAdapter {
  readonly kind: ChatChannelKind;
  readonly maxTextChars: number;
  readonly answerWindowMs: number | null;
  /** Every text delivered, oldest first. */
  readonly sent: FakeSentText[] = [];
  /** The conversations shown that an answer is being written. */
  readonly typed: string[] = [];
  #accounts = new Map<string, ChatChannelAccount>();
  #webhooks = new Map<string, { url: string; secret: string }>();
  #blocked = new Set<string>();
  #failures: Array<{ kind: VendorFailureKind; retryAfterMs: number | undefined }> = [];
  #events = 0;

  constructor(options: { kind?: ChatChannelKind; maxTextChars?: number; answerWindowMs?: number | null } = {}) {
    this.kind = options.kind ?? 'telegram';
    this.maxTextChars = options.maxTextChars ?? 4_096;
    this.answerWindowMs = options.answerWindowMs ?? null;
  }

  async account(key: string): Promise<ChatChannelAccount> {
    return { ...this.#account(key) };
  }

  async listen(key: string, webhook: { url: string; secret: string }): Promise<void> {
    this.#webhooks.set(this.#account(key).id, { ...webhook });
  }

  async stop(key: string): Promise<void> {
    this.#webhooks.delete(this.#account(key).id);
  }

  receive(request: ChatChannelRequest): ChatChannelMessage[] | null {
    if (!request.isSecret(request.headers[SECRET_HEADER] ?? '')) return null;
    return [JSON.parse(new TextDecoder().decode(request.body)) as ChatChannelMessage];
  }

  async send(key: string, message: { conversation: string; text: string }): Promise<void> {
    this.#account(key);
    if (this.#blocked.has(message.conversation)) throw this.#error('not_found', 'the person blocked the account');
    for (const text of chatTextParts(message.text, this.maxTextChars)) {
      this.sent.push({ key, conversation: message.conversation, text });
    }
  }

  async typing(key: string, conversation: string): Promise<void> {
    this.#account(key);
    this.typed.push(conversation);
  }

  /** Test control: an account, and the key that opens it. The same `id` again is a new key of it. */
  addAccount(key: string, id = `account_${key}`): ChatChannelAccount {
    const account = { id, name: `@${id}`, url: `https://chat.example.test/${id}` };
    this.#accounts.set(key, account);
    return account;
  }

  /** Test control: the key stops working. */
  revoke(key: string): void {
    this.#accounts.delete(key);
  }

  /** Test control: the person of this conversation can't be reached any more. */
  block(conversation: string): void {
    this.#blocked.add(conversation);
  }

  /** Test control: the next call to the app rejects with this kind. */
  failNext(kind: VendorFailureKind, options: { retryAfterMs?: number } = {}): void {
    this.#failures.push({ kind, retryAfterMs: options.retryAfterMs });
  }

  /** Test control: where the account's messages go; undefined when nothing listens. */
  webhookOf(accountId: string): { url: string; secret: string } | undefined {
    return this.#webhooks.get(accountId);
  }

  /** Test control: the webhook request for what somebody wrote to the account. */
  message(
    accountId: string,
    fields: Partial<ChatChannelMessage> & { conversation: string },
  ): { url: string; headers: Record<string, string>; body: string } {
    const webhook = this.#webhooks.get(accountId);
    if (webhook === undefined) throw new Error(`nothing listens to ${accountId}`);
    this.#events += 1;
    const message: ChatChannelMessage = {
      id: String(this.#events),
      text: null,
      opened: false,
      name: null,
      language: null,
      ...fields,
    };
    return { url: webhook.url, headers: { [SECRET_HEADER]: webhook.secret }, body: JSON.stringify(message) };
  }

  #account(key: string): ChatChannelAccount {
    const failure = this.#failures.shift();
    if (failure !== undefined) {
      throw this.#error(failure.kind, `injected ${failure.kind} failure`, failure.retryAfterMs);
    }
    const account = this.#accounts.get(key);
    if (account === undefined) throw this.#error('auth', 'the key is not one of an account');
    return account;
  }

  #error(kind: VendorFailureKind, message: string, retryAfterMs?: number): VendorError {
    return new VendorError({
      kind,
      adapter: this.kind,
      message: `${this.kind}: ${message}`,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    });
  }
}
