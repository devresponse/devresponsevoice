// How an adapter reports a failed vendor call, so the failover mechanism can count it (7.3) without
// knowing the vendor. Every adapter method that calls a vendor throws a VendorError on failure.

/**
 * - `unavailable`: 5xx, connection refused or reset, DNS failure. Vendor-side: counts toward the breaker.
 * - `timeout`: no answer within the request's time limit, or no progress in time (the dialer's 10 s
 *   rule for a leg that never rang, 9.2). Vendor-side: counts toward the breaker.
 * - `quota`: the account can't be used: its quota or credit is exhausted, or it is unpaid or suspended.
 *   The meaning decides, not the status: such as HTTP 402, a 429 whose body carries a quota code like
 *   OpenAI's `insufficient_quota`, or another status whose body says so, like Anthropic's 400 for a
 *   credit balance too low (QUESTIONS.md Q194). Counts toward the breaker of the account it happened on. On an organization's own account it opens that
 *   account's breaker at once, without the breaker rule's minimum volume, so its calls use the default
 *   meanwhile, and W1-CRED alerts its owners without marking the credential invalid
 *   (`CredentialResolver.reportFailure`; 7.3 "Breakers per account", 7.5; QUESTIONS.md Q6). On the
 *   platform account it follows the normal rule, so it can't switch every customer.
 * - `rate_limited`: 429 or a concurrency limit. Capacity, not an outage: never opens a breaker (7.3).
 * - `auth`: the credential was refused (401, 403). Marks an organization's credential invalid (7.5).
 * - `invalid_request`: any other 4xx that isn't `quota`: our request was wrong. Not the vendor's
 *   fault; not counted.
 * - `not_found`: the vendor has no such object (404).
 */
export type VendorFailureKind =
  | 'unavailable'
  | 'timeout'
  | 'quota'
  | 'rate_limited'
  | 'auth'
  | 'invalid_request'
  | 'not_found';

export const VENDOR_FAILURE_KINDS: readonly VendorFailureKind[] = [
  'unavailable',
  'timeout',
  'quota',
  'rate_limited',
  'auth',
  'invalid_request',
  'not_found',
];

/** Vendor-side failures count toward the breaker rule (7.3); 429s and our own mistakes don't. */
export function countsTowardBreaker(kind: VendorFailureKind): boolean {
  return kind === 'unavailable' || kind === 'timeout' || kind === 'quota';
}

export interface VendorErrorInit {
  kind: VendorFailureKind;
  /** The adapter's ID, such as `gpt-live` or `r2`. */
  adapter: string;
  message: string;
  /** The vendor's HTTP status, when there was one. */
  status?: number;
  /** From a Retry-After header or the vendor's own hint. */
  retryAfterMs?: number;
  cause?: unknown;
}

export class VendorError extends Error {
  override readonly name = 'VendorError';
  readonly kind: VendorFailureKind;
  readonly adapter: string;
  readonly status: number | undefined;
  readonly retryAfterMs: number | undefined;

  constructor(init: VendorErrorInit) {
    super(init.message, init.cause === undefined ? undefined : { cause: init.cause });
    this.kind = init.kind;
    this.adapter = init.adapter;
    this.status = init.status;
    this.retryAfterMs = init.retryAfterMs;
  }

  /** Vendor-side failures count toward the breaker rule (7.3); 429s and our own mistakes don't. */
  get countsTowardBreaker(): boolean {
    return countsTowardBreaker(this.kind);
  }
}

export function isVendorError(error: unknown): error is VendorError {
  return error instanceof VendorError;
}

/**
 * Maps an HTTP status to a failure kind, for adapters built on plain `fetch`: 402 is `quota`, 401 and
 * 403 `auth`, 404 `not_found`, 408 and 504 `timeout`, 429 `rate_limited`, any other 5xx `unavailable`,
 * and anything else `invalid_request`. The status is only a default, because the meaning decides
 * (QUESTIONS.md Q194): an adapter reads the body first, reports `quota` when the vendor says its quota
 * or credit is exhausted or the account is unpaid or suspended, whatever the status, and doesn't
 * report `quota` for a 402 about something else, such as a payment provider's declined card.
 */
export function failureKindForStatus(status: number): VendorFailureKind {
  if (status === 429) return 'rate_limited';
  if (status === 402) return 'quota';
  if (status === 401 || status === 403) return 'auth';
  if (status === 404) return 'not_found';
  if (status === 408 || status === 504) return 'timeout';
  if (status >= 500) return 'unavailable';
  return 'invalid_request';
}
