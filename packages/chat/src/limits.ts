// The limits of the public chat (design 21.6), counted in the process's memory in fixed windows, as
// api-kit's rate limits are: with N copies a visitor can make up to N times each. The address is a key
// in memory only, never stored or logged. What bounds cost is in Postgres instead (allowance.ts).

import { ApiProblem, type Services } from '@devresponse/voice-api-kit';
import type { Context } from 'hono';
import { chatRuntime } from './runtime.ts';

const MINUTE = 60_000;

/** Per address: many visitors can share one, as in an office. */
export const ADDRESS_LIMITS = {
  /** Conversations started. */
  sessions: { limit: 30, windowMs: 60 * MINUTE },
  /** Messages sent. */
  messages: { limit: 120, windowMs: 10 * MINUTE },
  /** Messages for the team and appointment requests, each of which emails staff. */
  requests: { limit: 10, windowMs: 60 * MINUTE },
  /** The widget's look and the panel's page. */
  reads: { limit: 600, windowMs: 10 * MINUTE },
  /** Looks for new messages: one open chat that waits for the team makes 120 in this time. */
  polls: { limit: 3_000, windowMs: 10 * MINUTE },
} as const;

/** Messages of one conversation. */
export const CONVERSATION_LIMIT = { limit: 10, windowMs: MINUTE } as const;

async function count(s: Services, key: string, policy: { limit: number; windowMs: number }): Promise<void> {
  const now = s.now().getTime();
  const hit = await chatRuntime(s).counters.hit(key, policy.windowMs, now);
  if (hit.count > policy.limit) {
    throw new ApiProblem('rate_limited', {
      detail: 'Too many requests. Wait a little and try again.',
      headers: { 'retry-after': String(Math.max(1, Math.ceil((hit.resetAt - now) / 1000))) },
    });
  }
}

export async function limitAddress(s: Services, c: Context, what: keyof typeof ADDRESS_LIMITS): Promise<void> {
  // Without a proxy (a computer, a test) every visitor shares one budget.
  const address = c.req.header(chatRuntime(s).addressHeader)?.trim().slice(0, 64) || 'unknown';
  await count(s, `chat.${what}:${address}`, ADDRESS_LIMITS[what]);
}

export async function limitConversation(s: Services, conversationId: string): Promise<void> {
  await count(s, `chat.conversation:${conversationId}`, CONVERSATION_LIMIT);
}
