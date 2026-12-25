// A messaging app as a channel of the text chat (design 21.7 step 4; QUESTIONS.md Q277): its messages
// in, the chat's answers out. One adapter per app. An organization connects an account of its own, such
// as a bot, so every call carries that account's key and an adapter keeps no state.
//
// Not a dependency of 7.2: a person writes in the app they have, so one app can't take another's place,
// and several are in use at once.

import { z } from 'zod';

export const ChatChannelKindSchema = z.enum(['telegram']);
/** The messaging apps an organization can connect. */
export type ChatChannelKind = z.infer<typeof ChatChannelKindSchema>;

/** Where a conversation takes place: the website's chat window, or a messaging app. */
export const ChatConversationChannelSchema = z.enum(['web', ...ChatChannelKindSchema.options]);
export type ChatConversationChannel = z.infer<typeof ChatConversationChannelSchema>;

export const ChatDeliverySchema = z.enum(['waiting', 'sent', 'failed']);
/**
 * What became of a message of ours in a messaging app: `waiting` until the app took it, or `failed`
 * when it never will, such as for a person who blocked the account.
 */
export type ChatDelivery = z.infer<typeof ChatDeliverySchema>;

/** The account a key belongs to. */
export interface ChatChannelAccount {
  /** The app's own ID for it, which stays when the key or the name changes. */
  id: string;
  /** Its name in the app, such as `@maple_dental_bot`. */
  name: string;
  /** Opens a chat with it. */
  url: string;
}

/** What somebody wrote to the account, in a conversation of the two. */
export interface ChatChannelMessage {
  /** The app's ID of the event: the same when the app sends it again. */
  id: string;
  /** Whom to answer: the app's ID of the conversation. */
  conversation: string;
  /** Null for anything but words, such as a photo. A command of the app comes as its word: `/team` is `team`. */
  text: string | null;
  /** They opened the chat, rather than wrote something. `text` is then null. */
  opened: boolean;
  /** As the person calls themselves in the app; null when it doesn't say. */
  name: string | null;
  /** The language of their app, as a BCP 47 tag such as `fr-CA`; null when it doesn't say. */
  language: string | null;
}

/** A webhook request, as received. */
export interface ChatChannelRequest {
  /** Header names in lower case. */
  headers: Readonly<Record<string, string>>;
  /** The body's exact bytes. */
  body: Uint8Array;
  /** Whether a value the request carries is the secret given to `listen`. It compares in constant time. */
  isSecret(value: string): boolean;
}

export interface ChatChannelAdapter {
  readonly kind: ChatChannelKind;
  /** The most characters one message of the app holds; `send` cuts a longer text into several. */
  readonly maxTextChars: number;
  /** How long after a person's last message the app still delivers an answer, in ms; null for no end. */
  readonly answerWindowMs: number | null;
  /** The account of a key. Rejects with `auth` for a key the app refuses. Changes nothing. */
  account(key: string): Promise<ChatChannelAccount>;
  /** Has the app send the account's messages to `url` from now on, each with `secret`. Safe to repeat. */
  listen(key: string, webhook: { url: string; secret: string }): Promise<void>;
  /** Has the app stop sending them. */
  stop(key: string): Promise<void>;
  /**
   * The messages a webhook request brings: none for an event the chat doesn't answer, such as one from
   * a group. Null when the request isn't from the app.
   */
  receive(request: ChatChannelRequest): ChatChannelMessage[] | null;
  /**
   * Sends plain text. Rejects with a VendorError: `auth` when the key no longer works, `not_found` when
   * the person can't be reached any more, such as one who blocked the account, and `rate_limited` with
   * `retryAfterMs` when the app gives one.
   */
  send(key: string, message: { conversation: string; text: string }): Promise<void>;
  /** Shows that an answer is being written, where the app can. Rejects as `send` does. */
  typing(key: string, conversation: string): Promise<void>;
}

/** The coded channels, by kind. */
export type ChatChannels = { readonly [K in ChatChannelKind]: ChatChannelAdapter };

/** Cuts a text into parts of at most `max` characters, at a paragraph, a line or a word where one ends late enough. */
export function chatTextParts(text: string, max: number): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    let at = -1;
    for (const end of ['\n\n', '\n', ' ']) {
      at = rest.lastIndexOf(end, max);
      if (at >= max / 2) break;
      at = -1;
    }
    if (at === -1) {
      // Never between the two halves of one character.
      const code = rest.charCodeAt(max - 1);
      at = code >= 0xd800 && code <= 0xdbff ? max - 1 : max;
    }
    parts.push(rest.slice(0, at).trimEnd());
    rest = rest.slice(at).trimStart();
  }
  if (rest !== '') parts.push(rest);
  return parts;
}
