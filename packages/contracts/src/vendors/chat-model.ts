// The model that answers text chats (design 21; dependency `llm.chat`): a conversation in, the answer
// streamed as it is written. Apart from TextModel (`llm.jobs`), whose jobs send one prompt and wait for
// the whole answer. Adapters: the packages that hold the vendor's TextModel (QUESTIONS.md Q274).

import type { PaidBy } from '../common.ts';
import type { Vendor } from './credentials.ts';

/** One earlier message of the conversation, or the one to answer. */
export interface ChatTurn {
  role: 'visitor' | 'agent';
  text: string;
}

export interface ChatModelRequest {
  /** What the answer is for, for logs, such as `chat.answer`. */
  purpose: string;
  /** The instructions, with the facts and passages to answer from. */
  system: string;
  /** Oldest first. The last is the visitor's message to answer. At least one. */
  turns: readonly ChatTurn[];
  maxOutputTokens: number;
  /** How long to wait for the first text; past it, `open` rejects with `timeout`. */
  firstTextTimeoutMs: number;
  /** How long the whole answer may take; past it, the stream throws `timeout`. */
  timeoutMs: number;
  /** Stops the answer, such as when the visitor has gone. The stream then ends with finish `stopped`. */
  signal?: AbortSignal;
}

export interface ChatModelUsage {
  /** Every token read, the cached ones included. */
  inputTokens: number;
  /** The part of `inputTokens` the vendor read from its cache. */
  cachedInputTokens: number;
  outputTokens: number;
}

/**
 * Why the answer ended: `complete`; `length`, cut at `maxOutputTokens`; `refused`, the vendor's safety
 * filter; `stopped`, by the request's signal.
 */
export type ChatModelFinish = 'complete' | 'length' | 'refused' | 'stopped';

export type ChatModelEvent =
  /** The next piece of the answer; never empty. */
  | { type: 'text'; text: string }
  /** Always last, and once. `usage` is null when the vendor gave none, as for a stopped answer. */
  | { type: 'end'; finish: ChatModelFinish; usage: ChatModelUsage | null };

/** An answer that has begun: `open` resolves once its first text is there. */
export interface ChatModelAnswer {
  /** The vendor's model ID, for the message's record. */
  model: string;
  /** Whose key it ran on (7.5). */
  paidBy: PaidBy;
  /**
   * The answer from its first piece, to be read once. A failure after the first piece throws a
   * VendorError. A reader that stops early closes the vendor's stream.
   */
  events: AsyncIterable<ChatModelEvent>;
}

export interface ChatModel {
  readonly id: string;
  /** As TextModel's: the vendor whose organization credentials it runs on, or null (7.5; Q17). */
  readonly vendor: Vendor | null;
  /**
   * Asks for the answer and resolves when its first text arrives, or when it ends without any (refused
   * or stopped), so failover (7.3) counts everything that goes wrong before the visitor sees a word,
   * and the caller can still answer another way. Rejects with a VendorError.
   */
  open(request: ChatModelRequest): Promise<ChatModelAnswer>;
  /** A read-only API check (13.4). Throws a VendorError. */
  check(): Promise<void>;
}

/** Why a vendor would refuse the request, or null. Adapters and the fake refuse it alike, before sending it. */
export function chatRequestProblem(request: ChatModelRequest): string | null {
  const last = request.turns.at(-1);
  if (last === undefined || last.role !== 'visitor') return "the last turn is the visitor's message to answer";
  if (request.turns.some((turn) => turn.text.trim() === '')) return 'a turn is empty';
  if (!Number.isInteger(request.maxOutputTokens) || request.maxOutputTokens < 1) {
    return 'maxOutputTokens must be a whole number of at least 1';
  }
  if (!(request.firstTextTimeoutMs > 0) || !(request.timeoutMs > 0)) return 'the time limits must be positive';
  return null;
}
