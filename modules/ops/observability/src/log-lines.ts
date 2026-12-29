// The log lines W1-OPS watches by their exact message (docs/briefs QUESTIONS.md Q37): operator
// alerts and vendor events other packages log with fixed messages. They are copied here, not imported:
// a package reaches another domain only through contracts (AGENTS.md rule 1). Tests check each
// against its package's source, so a renamed message fails CI rather than going quiet
// (QUESTIONS.md Q9). The log tap always counts these by message, past its cap of distinct messages
// (QUESTIONS.md Q10).

/** The runbook of the safety net taking calls (both of its alerts). */
export const SAFETY_NET_RUNBOOK = 'docs/runbooks/safety-net-took-calls.md';

/** The runbook of do-not-call rows under a key no longer configured. */
export const DO_NOT_CALL_KEY_RUNBOOK = 'docs/runbooks/do-not-call-key-dropped.md';

/** The runbook of a breaker whose new work couldn't move. */
export const BREAKER_STUCK_RUNBOOK = 'docs/runbooks/breaker-could-not-move.md';

const MINUTE_MS = 60_000;

/**
 * The operator alerts a log rule pages for, by their exact message and level. `windowMs`: how far back
 * a line keeps its alert firing. Lines logged as they happen use 10 minutes; a nightly job's line uses
 * 25 hours, so its alert stays firing until a night's run no longer logs it.
 */
export const PAGED_LOG_LINES = {
  /** modules/calls/safety-net src/import.ts, ALERTS.tookUnknownCalls (briefs Q27). */
  safetyNetUnknownNumbers: {
    key: 'log:safety_net_unknown_numbers',
    level: 'error',
    message: 'safety net took calls for numbers Voice does not hold',
    owner: 'modules/calls/safety-net',
    runbook: `${SAFETY_NET_RUNBOOK}#numbers-voice-does-not-hold`,
    windowMs: 10 * MINUTE_MS,
  },
  /** modules/ops/failover src/alerts.ts, a breaker decision other than `switched`. */
  breakerCouldNotMove: {
    key: 'log:breaker_could_not_move',
    level: 'error',
    message: 'vendor breaker opened and new work could not move; paging the operator',
    owner: 'modules/ops/failover',
    runbook: BREAKER_STUCK_RUNBOOK,
    windowMs: 10 * MINUTE_MS,
  },
  /** modules/calls/consent src/purge.ts, UNKNOWN_KEY_ALERT, logged by the nightly consent.do_not_call_purge (03:53 UTC). */
  doNotCallUnknownKey: {
    key: 'log:do_not_call_unknown_key',
    level: 'error',
    message: 'do-not-call rows are stored under a key no longer in DO_NOT_CALL_HMAC_KEYS',
    owner: 'modules/calls/consent',
    runbook: DO_NOT_CALL_KEY_RUNBOOK,
    windowMs: 25 * 60 * MINUTE_MS,
  },
} as const;

/**
 * Log lines the digest names in their own section: vendor events other packages log with fixed
 * messages (modules/ops/failover src/alerts.ts, modules/ops/credentials src/alerts.ts, modules/calls/safety-net
 * src/import.ts). Copied, like PAGED_LOG_LINES, and checked against those sources by a test.
 */
export const DIGEST_LOG_LINES = {
  breakerOpened: {
    label: 'Breakers opened',
    level: 'warn',
    message: 'vendor breaker opened',
    owner: 'modules/ops/failover',
  },
  switchedAutomatically: {
    label: 'Automatic switches',
    level: 'warn',
    message: 'vendor switched automatically',
    owner: 'modules/ops/failover',
  },
  credentialRefused: {
    label: 'Credentials refused by their vendor',
    level: 'error',
    message: 'credential refused by its vendor',
    owner: 'modules/ops/credentials',
  },
  safetyNetLimits: {
    label: 'Calls the safety net took for limits',
    level: 'warn',
    message: 'safety net took calls the limits passed on',
    owner: 'modules/calls/safety-net',
  },
} as const;

/** W1-KNOW's operator alert for a deletion past its deadline (modules/knowledge/service src/jobs.ts), listed in the digest. */
export const KNOWLEDGE_DELETION_OVERDUE = {
  level: 'error',
  message: 'knowledge.deletion_overdue',
  owner: 'modules/knowledge/service',
} as const;

/** Every message the rules and the digest watch: the log tap counts them whatever its cap. */
export const WATCHED_LOG_MESSAGES: ReadonlySet<string> = new Set([
  ...Object.values(PAGED_LOG_LINES).map((line) => line.message),
  ...Object.values(DIGEST_LOG_LINES).map((line) => line.message),
  KNOWLEDGE_DELETION_OVERDUE.message,
]);
