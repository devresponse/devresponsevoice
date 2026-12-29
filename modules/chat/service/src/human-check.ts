// The optional human check before a conversation starts (design 21.6): any service with the common
// `siteverify` request (a form with `secret` and `response`, answered `{ success }`), such as
// Turnstile, hCaptcha and reCAPTCHA. The visitor's address is not sent. It fails closed: when the service
// can't be reached, no conversation starts, because a check that can be knocked over checks nothing.

import { ApiProblem } from '@devresponse/voice-api-kit';
import { z } from 'zod';
import type { ChatEnvValues } from './env.ts';

const TIMEOUT_MS = 5_000;
const AnswerSchema = z.looseObject({ success: z.boolean() });

export interface HumanCheck {
  readonly siteKey: string;
  /** What the panel needs to show it. */
  readonly script: string;
  readonly object: string;
  /** Resolves for a person; throws an ApiProblem otherwise. */
  verify(token: string | undefined): Promise<void>;
}

export type HumanCheckValues = Pick<
  ChatEnvValues,
  | 'CHAT_HUMAN_CHECK_URL'
  | 'CHAT_HUMAN_CHECK_SITE_KEY'
  | 'CHAT_HUMAN_CHECK_SCRIPT_URL'
  | 'CHAT_HUMAN_CHECK_OBJECT'
  | 'CHAT_HUMAN_CHECK_SECRET'
>;

export function humanCheckFrom(values: HumanCheckValues, fetcher: typeof fetch = fetch): HumanCheck | null {
  const {
    CHAT_HUMAN_CHECK_URL: url,
    CHAT_HUMAN_CHECK_SITE_KEY: siteKey,
    CHAT_HUMAN_CHECK_SCRIPT_URL: script,
    CHAT_HUMAN_CHECK_OBJECT: object,
    CHAT_HUMAN_CHECK_SECRET: secret,
  } = values;
  if ([url, siteKey, script, object, secret].every((value) => value === undefined)) return null;
  if (
    url === undefined ||
    siteKey === undefined ||
    script === undefined ||
    object === undefined ||
    secret === undefined
  ) {
    throw new Error('set all five CHAT_HUMAN_CHECK_ variables, or none (modules/chat/service runbook)');
  }
  return {
    siteKey,
    script,
    object,
    async verify(token) {
      if (token === undefined || token === '') {
        throw new ApiProblem('invalid_input', { detail: 'human_check_token is needed to start a chat.' });
      }
      let passed: boolean;
      try {
        const answer = await fetcher(url, {
          method: 'POST',
          body: new URLSearchParams({ secret, response: token }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        passed = AnswerSchema.parse(await answer.json()).success;
      } catch {
        throw new ApiProblem('unavailable', {
          detail: 'The check that you are a person could not be made. Try again in a moment.',
          headers: { 'retry-after': '5' },
        });
      }
      if (!passed) throw new ApiProblem('not_allowed', { detail: 'The check that you are a person did not pass.' });
    },
  };
}
