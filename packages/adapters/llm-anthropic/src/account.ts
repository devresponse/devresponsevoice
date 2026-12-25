// What both of Anthropic's models here share: the API version and how Anthropic says an account can't be
// used.

import { type Classify, field, wordsOf } from './http.ts';

/** The API version every request names (API reference, "Versions"). */
export const ANTHROPIC_API_VERSION = '2023-06-01';

/**
 * Reads Anthropic's error body (API reference, "Errors"): `billing_error`, or any 4xx that speaks of a
 * credit balance, billing or a spent quota, such as the 400 `invalid_request_error` for a credit
 * balance too low, is `quota` whatever the status; a plain `rate_limit_error` stays `rate_limited`
 * (Q6, Q194; QUESTIONS.md Q5).
 */
export const classify: Classify = ({ status, body }) => {
  const type = field(field(body, 'error'), 'type');
  if (type === 'billing_error') return 'quota';
  if (
    status >= 400 &&
    status < 500 &&
    /credit balance|plans & billing|billing|purchase credits|quota/.test(wordsOf(body))
  ) {
    return 'quota';
  }
  if (type === 'overloaded_error') return 'unavailable';
  return null;
};
