// Every number from the design that code uses, each citing its section (20.1 row 8). Units are in
// the names. A number the design marks *(verify)* says so in its comment.
//
// Units:
// - `_MS`: timeouts, intervals, windows and cache lifetimes, measured with a clock.
// - `_SECONDS`: values that go into a field counted in seconds: JWT `iat` and `exp`, signed URL
//   lifetimes (`BlobStore.signPut` and `signGet` take seconds), the carrier's dial `Timeout`, and
//   billed time (usage and billing count seconds, 14.4).
// - `_DAYS` and `_YEARS`: retention and legal periods the design gives in days or years. A day is
//   24 hours. A year has no fixed length, so code counts years on the calendar.
// - `_BYTES`: sizes. The design's MB and GB are read as 10^6 and 10^9 bytes, the smaller and so the
//   stricter reading of every cap.
// - `_RATIO`: a fraction from 0 to 1 (50% is 0.5).
// - Times of day are `HH:MM` strings in the callee's local time zone, as `LocalTime` in common.ts.
//
// Not here: prices, allowances and overage rates, which are data in `billing/catalog.json` (14.3,
// 20.1 row 14); and the knowledge document progress throttle, which is in documents.ts with the
// document states (7.7). A plan's call limit (IN-6) is plan data too (CatalogPlan `call_limit_seconds`):
// PLAN_CALL_LIMIT_SECONDS is the 30 minutes every plan gets unless it sets another (QUESTIONS.md Q196).

/** 7.1: every embedder, live or fallback, returns 1024 dimensions; 7.6 stores them in `kb_vectors`. */
export const EMBEDDING_DIMENSIONS = 1024;

/** 10.3: `findOpenings` returns at most 6 slots. */
export const FIND_OPENINGS_MAX_SLOTS = 6;

/** 7.6, 10.3: `searchKnowledge` returns at most 380 tokens of passages. */
export const SEARCH_KNOWLEDGE_MAX_TOKENS = 380;

// Tokens and the kit (6.3, 6.4, 10.4, 12) -----------------------------------------------------------

/** The kit's token for the Voice API (10.4 "Auth"; 12 "Kit tokens"). */
export const KIT_TOKEN_LIMITS = {
  /** 10.4: "at most 15 minutes long"; 12: "15 minutes at most, because Voice can't see a revoked kit key". */
  MAX_LIFETIME_SECONDS: 900,
} as const;

/** The call token the tool server checks (6.3). */
export const CALL_TOKEN_LIMITS = {
  /** 6.3: "HS256, two live keys": the current key signs, both verify, so keys rotate without a gap. */
  LIVE_KEYS: 2,
  /** 6.3: "It expires at the call's limit plus 5 minutes". */
  EXPIRY_AFTER_CALL_LIMIT_SECONDS: 300,
} as const;

/** Reading the kit's machine API (6.4 "How the two sides stay consistent"). */
export const KIT_SYNC = {
  /** 6.4: "A Voice job every 5 minutes reads each enabled organization from the kit". */
  ORG_SYNC_INTERVAL_MS: 300_000,
  /** 6.4: "alerts the operator after 30 minutes of failed reads"; it never suspends on a failed read. */
  ORG_SYNC_ALERT_AFTER_MS: 1_800_000,
  /** 6.4 "People details": emails and names from the kit's `/api/v1/users`, "cached for 10 minutes" (PeopleDirectory). */
  PEOPLE_CACHE_TTL_MS: 600_000,
} as const;

// Vendors, failover and credentials (7.1-7.5) ----------------------------------------------------

/** 7.2: `adapterFor` "reads the binding with a 5-second cache". */
export const BINDING_LOOKUP = {
  CACHE_TTL_MS: 5_000,
} as const;

/**
 * 7.3 "Breaker rule": "at least 50% vendor-side failures (5xx, timeouts, connection errors) over at
 * least 10 attempts within 60 s opens the breaker for 5 minutes. After that, one probe is allowed
 * through." Per adapter and account. 429s never count. One exception: a `quota` failure on an
 * organization's own account opens that account's breaker at once, without the minimum volume
 * (VendorFailureKind `quota`; QUESTIONS.md Q6).
 *
 * A failed probe counts as an attempt (7.3), but SYNTHETIC_PROBES sends an adapter at most two probes
 * in one window, so below about ten requests a minute the volume rule never opens a breaker. A second
 * trigger catches an outage with little or no traffic: FAILED_PROBES_IN_A_ROW failed probes in a row
 * on the platform's own account open its breaker too, after about three minutes of API checks (Yuri,
 * 8 December 2026, review item 63; QUESTIONS.md Q195). A brief fault can then move work to the
 * fallback, and switching back stays the operator's.
 */
export const BREAKER_RULE = {
  MIN_FAILURE_RATIO: 0.5,
  MIN_ATTEMPTS: 10,
  WINDOW_MS: 60_000,
  /**
   * Review item 63: this many probes in a row on the platform's own account that fail in a way that
   * counts toward the breaker (`countsTowardBreaker`) open it, whatever the traffic. A passing probe
   * starts the count again; traffic and other failures neither add to it nor reset it. An
   * organization account follows the volume rule and Q6 only.
   */
  FAILED_PROBES_IN_A_ROW: 3,
  OPEN_MS: 300_000,
  /** Calls let through once `OPEN_MS` has passed, before the breaker closes or opens again. */
  PROBES_AFTER_OPEN: 1,
} as const;

/** 7.1, 7.3: moving work between adapters. */
export const VENDOR_SWITCHING = {
  /**
   * 7.3 "Automatic switch": only "if the current number of calls at once fits within the fallback's
   * known limit with 20% headroom", that is at most 80% of that limit.
   */
  AUTO_SWITCH_HEADROOM_RATIO: 0.2,
  /** 7.3: switch-back is offered "once the primary's probes have passed for 15 minutes". */
  SWITCH_BACK_AFTER_PROBES_PASS_MS: 900_000,
  /**
   * 7.1: "The carrier moves on per call after a 5xx or no answer in ~4 s" *(verify)*: call setup
   * must answer the engine's webhook well before this, or the call moves to the next engine.
   */
  CARRIER_NEXT_ORIGINATION_AFTER_MS: 4_000,
} as const;

/** Organization credentials (7.5). */
export const ORG_CREDENTIALS = {
  /** 7.5 "Cache": "Each process caches for 30 s"; `NOTIFY credentials_changed` clears it sooner. */
  CACHE_TTL_MS: 30_000,
  /** 7.5 "Validation": "Re-checked daily, and at once after a failure". */
  RECHECK_INTERVAL_MS: 86_400_000,
  /** 7.5 "Access": "the API shows only the last 4 characters". */
  VISIBLE_SUFFIX_CHARS: 4,
  /** 7.5 "Trunks": "Twilio allows 100 trunks per account, so past that we use subaccounts". */
  TWILIO_TRUNKS_PER_ACCOUNT: 100,
} as const;

// Knowledge (7.6, 7.7, 10.9) ----------------------------------------------------------------------

/** `searchKnowledge` and the search index (7.6). The 380-token cap is `SEARCH_KNOWLEDGE_MAX_TOKENS`. */
export const KNOWLEDGE_SEARCH = {
  /** 7.6 "Search": the question's embedding is "cached 10 minutes per organization and text". */
  QUERY_EMBEDDING_CACHE_TTL_MS: 600_000,
  /** 7.6 "Search": "the top 8 chunk IDs by hybrid search". */
  TOP_K: 8,
  /** 7.6 "Search": "with a 300 ms timeout"; past it, Postgres answers (7.6 "Failover"). */
  TIMEOUT_MS: 300,
  /** 7.6 "Drift": "A daily job compares each organization's chunk count". */
  DRIFT_CHECK_INTERVAL_MS: 86_400_000,
  /** 7.6 "Ranking quality": "its recall at 8 on a labelled question set". */
  RECALL_AT_K: 8,
  /** 7.6 "Ranking quality": "must be within 2 points of Postgres" before an adapter is made Ready. */
  MAX_RECALL_GAP_POINTS: 2,
  /** 7.6 "When to make an external index live": one signal is "search p95 passes 150 ms". */
  EXTERNAL_INDEX_SIGNAL_P95_MS: 150,
} as const;

/** Signed uploads and downloads (10.4, 10.9 "Signed uploads", 12 "Uploads and downloads"). */
export const UPLOAD_LIMITS = {
  /** 7.7, 10.9: "PDF, DOCX, TXT, MD up to 25 MB". */
  KNOWLEDGE_DOCUMENT_MAX_BYTES: 25_000_000,
  /** 10.9: "greetings: WAV or MP3 up to 5 MB". */
  GREETING_MAX_BYTES: 5_000_000,
  /** 10.4, 10.9: "a signed `PUT` URL valid 10 minutes". */
  SIGNED_PUT_TTL_SECONDS: 600,
  /** 10.4: recordings and document files redirect "to a signed URL valid 5 minutes". */
  SIGNED_GET_TTL_SECONDS: 300,
  /** 10.9: "Uploads never finished, and uploads finished but never attached, are deleted after 24 hours". */
  UNATTACHED_EXPIRY_MS: 86_400_000,
} as const;

/**
 * 7.7 "Limits, to tune on real files" for the parser. The per-page OCR timeout is not here: the caller
 * passes it (`ParseLimits.ocrPageTimeoutMs`), 30 s as Yuri decided on 9 December 2026 (QUESTIONS.md Q65).
 */
export const PARSER_LIMITS = {
  /** 7.7: "60 s per document for text". */
  DOCUMENT_TIMEOUT_MS: 60_000,
  /** 7.7: "512 MB–1 GB per child": the lower bound. */
  CHILD_MEMORY_MIN_BYTES: 512_000_000,
  /** 7.7: "512 MB–1 GB per child": the upper bound. */
  CHILD_MEMORY_MAX_BYTES: 1_000_000_000,
  /** 7.7: "images up to about 16 megapixels". */
  MAX_IMAGE_PIXELS: 16_000_000,
  /** 7.7: "A file whose parse is killed twice fails as `parse_limit_exceeded` and is never retried". */
  KILLS_BEFORE_FAILURE: 2,
  /** 7.7 "Where": "one or two files at a time": the lower bound. */
  FILES_AT_ONCE_MIN: 1,
  /** 7.7 "Where": "one or two files at a time": the upper bound. */
  FILES_AT_ONCE_MAX: 2,
} as const;

/** 7.7 "ZIP bombs": the DOCX preflight reads only the archive's directory. */
export const DOCX_PREFLIGHT_LIMITS = {
  /** "at most about 2,000 entries". */
  MAX_ENTRIES: 2_000,
  /** "200 MB uncompressed in total". */
  MAX_UNCOMPRESSED_BYTES: 200_000_000,
  /** "a ratio of 100–200:1 for large entries": the lowest cap on an entry's compression ratio. */
  COMPRESSION_RATIO_LIMIT_MIN: 100,
  /** The highest cap on an entry's compression ratio. */
  COMPRESSION_RATIO_LIMIT_MAX: 200,
} as const;

/** Deletion and backups (7.7 "Deletion", 12 "Backups", NF-17, NF-20). */
export const DELETION_AND_BACKUPS = {
  /** 7.7: "WAL-G keeps 30 days"; 12: "Both keep 30 days"; 13.4 alerts on "any backup older than 30 days". */
  BACKUP_RETENTION_DAYS: 30,
  /** 7.7 "The privacy notice": "active systems are purged within 24 hours". */
  ACTIVE_SYSTEMS_PURGE_WITHIN_MS: 86_400_000,
  /** NF-17: "at most about 1 minute of data lost"; 13.1: "≤ 1 min data loss". */
  MAX_DATA_LOSS_MS: 60_000,
} as const;

// Calls (IN-6, IN-7, L-4, 9.1-9.3, 11.3) -----------------------------------------------------------

/** IN-7, 6.2: the SIP answers call setup rejects with (`VoiceEngine.reject`). */
export const SIP_REJECT_STATUS = {
  /** IN-7: "a number not served gets 404". */
  NUMBER_NOT_SERVED: 404,
  /** 6.2: "It answers 503 to pass the call on: to the next engine, and finally to the safety net". */
  PASS_ON: 503,
  /** IN-7: "Blocked callers get SIP 603". */
  BLOCKED_CALLER: 603,
} as const;

/** Inbound and outbound calls in progress. */
export const CALL_TIMING = {
  /** 9.1 "Greeting": "The runner sends it again after 4 s of silence, up to 3 times". */
  GREETING_NUDGE_AFTER_SILENCE_MS: 4_000,
  /** 9.1 "Greeting": "up to 3 times". */
  GREETING_MAX_NUDGES: 3,
  /** IN-6: "It hangs up after the goodbye, after 75 s of silence, and at the plan's call limit". */
  SILENCE_HANGUP_MS: 75_000,
  /** 14.5: "When nothing is left, the runner warns and wraps up within 60 s". */
  NO_MINUTES_WRAP_UP_MS: 60_000,
  /** L-4: in Canada the callback number and an email or mailing address are "repeated after 60 s". */
  CANADA_IDENTITY_REPEAT_AFTER_MS: 60_000,
  /** 9.3 "Crashes": "a crashed runner's leases lapse after 10 s". */
  LEASE_LAPSE_MS: 10_000,
} as const;

/**
 * IN-6: the agent hangs up "at the plan's call limit" (also 6.3 and 9.3): 30 minutes on every plan, as
 * in the current product, unless the plan, or the operator on a managed account, sets another (Yuri,
 * 8 December 2026, review item 47; QUESTIONS.md Q196). The limit that applies is
 * BillingAccountEffect.callLimitSeconds; call setup and the dialer pass it as
 * `SessionPlan.maxDurationSeconds` and to `callTokenExpiresAt`, so the engine's limit and the call
 * token's expiry can't disagree.
 */
export const PLAN_CALL_LIMIT_SECONDS = 1_800;

/** Placing outbound calls (9.2, 11.3, 14.5). */
export const OUTBOUND_DIALING = {
  /** 9.2 "Failover rules": "No ringing or SIP progress within 10 s": try the next route. */
  NO_PROGRESS_NEXT_ROUTE_MS: 10_000,
  /** 9.2 "Out-B bridge": the carrier's dial API is called with "`Timeout=30`". Phase 0 checks AMD timing (19). */
  CARRIER_DIAL_TIMEOUT_SECONDS: 30,
  /**
   * 9.2 "Opening": on Out-A with GPT-Live, the recorded opening plays "once our voice detection hears
   * the callee stop, or after 1.5 s of silence". Phase 0 checks the latency (19).
   */
  OPENING_AFTER_SILENCE_MS: 1_500,
  /** 11.3 "Voicemail": on Out-A, one sign of a machine is "more than ~4 s of continuous speech". */
  VOICEMAIL_CONTINUOUS_SPEECH_MS: 4_000,
  /** 14.5: the dialer "Reserves 5 minutes from what's left before dialing". */
  RESERVED_SECONDS: 300,
} as const;

// Outbound rules (L-2, L-3, L-7, 11.2, 12) ----------------------------------------------------------

/** 11.2 step 2 "Number guard": "N11, 900/976, short codes and international numbers are refused". */
export const NUMBER_GUARD = {
  /**
   * E.164 country code 1. Needed but not enough: the NANP's other countries and the US territories
   * share it, and the guard refuses them as international (11.2 step 2; QUESTIONS.md Q155).
   */
  NANP_COUNTRY_CODE: '1',
  /** Premium-rate area codes. */
  BLOCKED_AREA_CODES: ['900', '976'],
  /**
   * Premium-rate exchanges (the NXX after the area code), refused in every area code: 976 numbers are
   * premium services inside ordinary area codes, the most conservative reading of "900/976".
   */
  BLOCKED_EXCHANGES: ['976'],
} as const;

/** 11.2 step 4 "Consent". */
export const OUTBOUND_CONSENT = {
  /** 11.2: "Selling also needs a DNCL scrub no older than 31 days" (L-6). */
  DNCL_SCRUB_MAX_AGE_DAYS: 31,
} as const;

/**
 * L-3: "Calls only in the callee's local window: weekdays 9:00–20:30, weekends 10:00–18:00. An
 * organization may narrow it, never widen it". L-7: US "selling only 8:00–21:00". 11.2 step 5 takes
 * the intersection of these, the organization's settings and its opening hours.
 */
export const CALLING_WINDOWS = {
  WEEKDAY_START: '09:00',
  WEEKDAY_END: '20:30',
  WEEKEND_START: '10:00',
  WEEKEND_END: '18:00',
  US_SELLING_START: '08:00',
  US_SELLING_END: '21:00',
} as const;

/** 11.2 step 6 "Caps" (NF-6: outbound can never starve inbound). */
export const OUTBOUND_CAPS = {
  /** 11.2 "Per organization: 2 calls at once". */
  ORG_CALLS_AT_ONCE: 2,
  /** 11.2 "Per organization: … 50 a day". */
  ORG_CALLS_PER_DAY: 50,
  /**
   * 11.2: "outbound minutes up to 50% of the monthly included minutes"; 14.4: inbound and outbound
   * "share one allowance, and outbound may use at most 50% of it".
   */
  ORG_SHARE_OF_INCLUDED_MINUTES_RATIO: 0.5,
  /**
   * 12 "Toll fraud": "at most 1 call a second per trunk"; 11.2 paces "the carrier's calls-per-second
   * limit" across organizations; 13.2: Twilio "1 call a second per trunk (5 from the Console)".
   */
  TRUNK_CALLS_PER_SECOND: 1,
  /** 11.2 "Per contact: 3 attempts per task". */
  ATTEMPTS_PER_TASK: 3,
  /** L-7: "at most 3 artificial-voice calls in 30 days to a residential line without consent" (US). */
  US_RESIDENTIAL_CALLS_WITHOUT_CONSENT: 3,
  /** L-7: the 30 days of the "3-in-30" rule. */
  US_RESIDENTIAL_WINDOW_DAYS: 30,
  /** 11.2 "Deployment-wide": "outbound kept below 60% of the voice engine account's limit"; 13.2. */
  DEPLOYMENT_SHARE_OF_ENGINE_LIMIT_RATIO: 0.6,
} as const;

/** 11.2 step 7 "Retries". */
export const OUTBOUND_RETRIES = {
  /** 11.2: "at least 4 hours apart". */
  MIN_GAP_MS: 14_400_000,
  /** 11.2: "never twice in one window after a voicemail". */
  ATTEMPTS_PER_WINDOW_AFTER_VOICEMAIL: 1,
  /**
   * How many attempts of one task may be skipped as `route_failed`, every route having failed before
   * ringing, before the task ends as failed (TaskService.finishAttempt). This contract's own number,
   * not the design's: 9.2 and 11.2 set no limit, and without one a callback to a dead number is
   * dialled for ever (QUESTIONS.md Q232; for Yuri to confirm).
   */
  ROUTE_FAILED_SKIPS_PER_TASK: 3,
} as const;

/**
 * Limits on identity checks across calls (IN-5; W1-APPT's CallerVerification). The design sets none:
 * these are this contract's own numbers, carried over from the current product, so that a PIN can't be
 * guessed over many calls and a customer's phone can't be flooded with codes (QUESTIONS.md Q239; for
 * Yuri to confirm).
 */
export const CALLER_VERIFICATION = {
  /** Wrong PIN entries in a row, across calls, that lock a contact's PIN until staff set a new one. */
  PIN_LOCK_AFTER_WRONG_ENTRIES: 5,
  /** The fewest and the most digits a keypad PIN has. */
  PIN_MIN_DIGITS: 4,
  PIN_MAX_DIGITS: 8,
  /** Codes texted to one contact within TEXT_CODES_WINDOW_MS, across calls, at most. */
  TEXT_CODES_PER_CONTACT: 5,
  /** The 24 hours the texted codes are counted over. */
  TEXT_CODES_WINDOW_MS: 86_400_000,
} as const;

/** 12 "Toll fraud on termination trunks". The per-trunk pace is `OUTBOUND_CAPS.TRUNK_CALLS_PER_SECOND`. */
export const TOLL_FRAUD_CONTROLS = {
  /**
   * 12: "Geo permissions CA and US only": where a trunk's termination may dial, for every trunk
   * (`TrunkSpec.termination.geo`; QUESTIONS.md Q250). Copy it into the spec: `[...TERMINATION_GEO]`.
   */
  TERMINATION_GEO: ['CA', 'US'],
  /** 12: "termination credentials rotated monthly", read as at least every 30 days. */
  TERMINATION_CREDENTIAL_ROTATION_DAYS: 30,
  /**
   * The length of a trunk's termination password (TerminationSecrets; QUESTIONS.md Q244). 7.3 and 12
   * give none. Carriers ask for at least 12 characters with upper and lower case letters and a digit;
   * 32 random ones from that alphabet carry about 190 bits.
   */
  TERMINATION_PASSWORD_CHARS: 32,
  /**
   * How long a waiting termination version holds off another `issue` of the same trunk
   * (TerminationSecrets; QUESTIONS.md Q249): younger, another rotation is in progress and `issue` throws
   * TerminationRotationBusyError; this old or older, it is a rotation that crashed between `issue` and
   * `activate`, and is replaced. 7.3 and 12 give none: W1-CRED's choice (modules/ops/credentials
   * QUESTIONS.md Q16), much longer than `ensureTrunk` takes and short enough that a crash delays the
   * next rotation only briefly.
   */
  TERMINATION_ROTATION_LEASE_MS: 600_000,
} as const;

// Data (L-2, 8, 10.5, 10.9, 12) --------------------------------------------------------------------

/** 12 "Retention": "Set per organization, with defaults". Knowledge documents stay until deleted. */
export const RETENTION_DEFAULTS = {
  /** 12: "recordings 90 days". */
  RECORDINGS_DAYS: 90,
  /** 12: "transcripts, turns and summaries 1 year". */
  TRANSCRIPTS_YEARS: 1,
  /** 12: "usage, ledger and invoices 7 years". */
  USAGE_LEDGER_INVOICES_YEARS: 7,
  /** 12: "consents as long as they're in use plus 3 years". */
  CONSENTS_AFTER_LAST_USE_YEARS: 3,
  /**
   * 12: "do-not-call entries 1 year regardless"; L-2: kept 1 year, surviving contact deletion. The same
   * for every number, Canadian or US (Yuri, 8 December 2026, review item 42; QUESTIONS.md Q161).
   */
  DO_NOT_CALL_YEARS: 1,
  /** 12: "A nightly job purges what has expired". */
  PURGE_INTERVAL_MS: 86_400_000,
} as const;

/** The events table, the live stream and outgoing webhooks (8, 10.5, 10.9). */
export const EVENT_DELIVERY = {
  /** 8 `events`: "kept 24 hours for replay"; 10.9 "Reconnect": a client receives "what it missed from the last 24 hours". */
  EVENTS_RETENTION_MS: 86_400_000,
  /** 10.9 "Wake-up": "Each edge copy also reads once a second, so a missed notification costs a second". */
  STREAM_POLL_INTERVAL_MS: 1_000,
  /** 10.9 "Liveness": "A comment heartbeat every 15 s"; the server's idle timeout is set above it. */
  STREAM_HEARTBEAT_MS: 15_000,
  /** 10.5: outgoing webhooks are "retried with backoff for 72 hours". */
  WEBHOOK_RETRY_WINDOW_MS: 259_200_000,
} as const;

/**
 * 12 "Forged webhooks": webhooks Voice receives (10.1). The adapters' `verifyWebhook` (VoiceEngine,
 * Carrier) and `parseWebhook` (BillingProvider) refuse a webhook signed further than this from now.
 */
export const INBOUND_WEBHOOKS = {
  /** 12: "5-minute replay window". */
  REPLAY_WINDOW_MS: 300_000,
} as const;

// Operations (13.4) ---------------------------------------------------------------------------------

/** 13.4 "SLOs". Availability targets are per calendar month; latency targets are p95. */
export const SLO_TARGETS = {
  /** "Inbound calls answered by an agent or by the safety net": "99.9% a month". */
  INBOUND_ANSWERED_RATIO: 0.999,
  /** "Inbound calls answered by an agent": "99.5% a month". */
  INBOUND_ANSWERED_BY_AGENT_RATIO: 0.995,
  /** "Call-setup webhook accepted": "p95 under 300 ms". */
  CALL_SETUP_P95_MS: 300,
  /** "Tool answer": "p95 under 800 ms". */
  TOOL_ANSWER_P95_MS: 800,
  /** "First agent audio after the call is answered": "p95 under 1.5 s". */
  FIRST_AGENT_AUDIO_P95_MS: 1_500,
  /** "Events stream lag": "p95 under 2 s". */
  EVENTS_STREAM_LAG_P95_MS: 2_000,
} as const;

/** 13.4 "Detection" and "Paging and response". */
export const SYNTHETIC_PROBES = {
  /** "A real call from a test number to a test organization every 5 minutes on the live path". */
  LIVE_PATH_INTERVAL_MS: 300_000,
  /** "and hourly on each Ready fallback". */
  READY_FALLBACK_INTERVAL_MS: 3_600_000,
  /** "API checks against each vendor run every minute". */
  API_CHECK_INTERVAL_MS: 60_000,
  /** "Pages go to a person only when callers are affected (… a failed probe twice in a row …)". */
  FAILURES_IN_A_ROW_TO_PAGE: 2,
} as const;

// Billing (14.4-14.10) -----------------------------------------------------------------------------

/** 14.4 "What counts". */
export const BILLING_METERING = {
  /** "Connected time, rounded up to the whole second per call". */
  BILLED_TIME_UNIT_SECONDS: 1,
  /** "Calls under 10 s and calls rejected as blocked or spam are free". */
  FREE_CALL_UNDER_SECONDS: 10,
  /** "overage minutes = the seconds past the allowance, divided by 60 and rounded up", over the cycle. */
  OVERAGE_UNIT_SECONDS: 60,
} as const;

/** 14.5 "Limits and the account's states", 14.10. Outbound's share is `OUTBOUND_CAPS`. */
export const BILLING_LIMITS = {
  /** 14.5: events at "80% and 100% of the allowance": `billing.allowance_80`. */
  ALLOWANCE_WARNING_RATIO: 0.8,
  /** 14.5: `billing.allowance_exhausted` at 100%. */
  ALLOWANCE_EXHAUSTED_RATIO: 1,
  /**
   * 14.5 `past_due`: inbound "Keeps working for 7 days". 14.10 "To confirm before launch" lists the
   * "Grace period when payment fails" with 7 days as the default (H2).
   */
  PAST_DUE_GRACE_DAYS: 7,
} as const;

/** AI credits (docs/design/billing-design.md, section 3 "During a call" and "Recorded but free"). */
export const BILLING_CREDITS = {
  /** "Voice holds 50 credits before answering": what a call's hold keeps ahead of the time used. */
  CALL_HOLD_AHEAD_MILLI: 50_000,
  /** How long a hold lasts without news of what holds it: a process that died gives its credits back. */
  HOLD_MS: 900_000,
  /**
   * How long a month's unused credits outlive it, for the job that opens the next one. While that one
   * waits for its payment they stay, until it is paid or the days of grace end.
   */
  LATE_PAYMENT_MS: 86_400_000,
  /** "Staff emails (fair-use limit)": the most an organization sends in 24 hours. */
  FREE_EMAILS_PER_DAY: 200,
  /**
   * The most whole credits one operator gives an organization alone, in all its gifts of
   * GIFT_WINDOW_DAYS together. Past it a second operator approves (section 11, question 11).
   */
  GIFT_ALONE_CREDITS: 5_000,
  GIFT_WINDOW_DAYS: 30,
} as const;

/** 14.4 "Reconciliation" and 14.8 "Jobs". */
export const BILLING_JOBS = {
  /** 14.4, 14.8 `billing.sweep`: "A sweep every 5 minutes requeues anything left behind". */
  SWEEP_INTERVAL_MS: 300_000,
  /** 14.8 `billing.sweep`: "reports work older than an hour". */
  SWEEP_REPORT_AFTER_MS: 3_600_000,
  /** 14.8 `billing.margins`: "Hourly". */
  MARGINS_INTERVAL_MS: 3_600_000,
  /** 14.3, 14.8 `billing.verifyCatalog` and `billing.compareInvoices`: "Daily". */
  DAILY_CHECK_INTERVAL_MS: 86_400_000,
} as const;

/** Phone numbers a plan has no room for any more (docs/design/billing-design.md, sections 3 and 4). */
export const PHONE_NUMBER_RELEASE = {
  /** "Extra phone numbers keep working for 30 days, then they are released after two warnings." */
  KEEP_DAYS: 30,
  /** After a trial "its number is kept for 14 more days in case it subscribes". */
  KEEP_DAYS_AFTER_TRIAL: 14,
  /** The first warning goes out at once, the second this many days before. */
  LAST_WARNING_DAYS: 7,
} as const;

/** Buying and paying (docs/design/billing-design.md, section 5). */
export const BILLING_PAYMENTS = {
  /** How long the provider's page takes a payment: under the day a provider allows at most. */
  PAGE_OPEN_MS: 82_800_000,
  /** How long an upgrade whose card was refused can still be paid by hand. */
  UPGRADE_OPEN_MS: 86_400_000,
  /** The most phone numbers a plan can have beside the ones it includes, without asking us. */
  EXTRA_NUMBERS_MAX: 20,
  /** "A new buyer can spend at most CA$100 on packs in the first 30 days", in cents. */
  NEW_BUYER_DAYS: 30,
  NEW_BUYER_PACKS_MINOR: 10_000,
  /** "Renewal fails: an email at once and on days 3 and 6". Day 7 is BILLING_LIMITS.PAST_DUE_GRACE_DAYS. */
  LATE_REMINDER_DAYS: [3, 6],
  /** A subscription that stays unpaid this long ends at the provider too: no later payment brings it back. */
  LATE_ENDS_DAYS: 30,
  /** "Allowed for 90 days on unused credits". */
  PACK_REFUND_DAYS: 90,
  /** When a renewal nobody told us about is asked for. */
  RENEWAL_LOOK_MS: 7_200_000,
  /**
   * At a provider that renews nothing, the days after the first refusal on which we try the card again.
   * LATE_ENDS_DAYS then ends it.
   */
  OWN_TRY_DAYS: [1, 3, 5, 7, 14, 21],
  /** How long after somebody opened the page for the card we try it, and the least time between two tries. */
  OWN_TRY_AFTER_CARD_MS: 600_000,
  OWN_TRY_APART_MS: 3_600_000,
  /**
   * How many days before its renewal a plan at a provider we leave is asked for a card at the new one: the
   * first and the last time.
   */
  CARD_ASK_DAYS: { FIRST: 7, LAST: 2 },
  /** A renewal nobody has heard of for this long, at a provider we leave: it has stopped, and the plan is late. */
  RENEWAL_STOPPED_MS: 86_400_000,
} as const;

/** The nightly check (docs/design/billing-design.md, section 9). */
export const BILLING_CHECKS = {
  /** What happened since then may still be on its way: a check looks at what is older. */
  SETTLED_AFTER_MS: 3_600_000,
  /** How far back calls, texts and replies are looked at: a night or two may fail. */
  USES_BACK_MS: 3 * 86_400_000,
  /** The same for payments: a renewal is paid up to BILLING_PAYMENTS.LATE_ENDS_DAYS after it was asked for. */
  PAYMENTS_BACK_MS: 32 * 86_400_000,
  /**
   * A tier is a mismatch once AUTH has refused it this often in a row, or hasn't confirmed it for this long:
   * it is sent every few minutes until it is taken, and then once a day.
   */
  PLAN_ROLE_TRIES: 12,
  PLAN_ROLE_LATE_MS: 2 * 86_400_000,
  /** The most findings one check writes down. */
  FINDINGS_MAX: 500,
  /** How long the record of a check, and of a finding that is over, is kept. */
  KEEP_MS: 400 * 86_400_000,
} as const;

/** Automatic top-up (docs/design/billing-design.md, section 4). */
export const BILLING_TOP_UPS = {
  /** "After three declined payments in a row it turns itself off". */
  REFUSALS: 3,
  /** How long after a refused charge the next one is tried. */
  RETRY_MS: 21_600_000,
  /** The least and the most an owner can choose: credits below which it buys, and cents a month. */
  LEAST_BELOW_CREDITS: 10,
  MOST_MONTH_MINOR: 100_000,
} as const;

/** Credits another product takes for its own AI work (docs/design/billing-design.md, section 10; Q287). */
export const PRODUCT_HOLDS = {
  /** The most credits one piece of work holds: a mistake in a product can't take an account at once. */
  MAX_CREDITS: 1_000,
  /** How long it may take when the product doesn't say, and at most. */
  DEFAULT_SECONDS: 900,
  MIN_SECONDS: 60,
  MAX_SECONDS: 86_400,
} as const;

/**
 * Promo codes (docs/design/billing-design.md, section 4). A checkout holds its code while its page is
 * open, which is under the 24 hours the design gives it.
 */
export const BILLING_PROMOS = {
  /** How long a code is held before its order exists. */
  HELD_MS: 600_000,
  /** "At most 10 attempts an hour per organization and 20 per person". */
  ATTEMPTS_PER_HOUR: 10,
  ATTEMPTS_PER_PERSON_PER_HOUR: 20,
  ATTEMPTS_KEPT_MS: 86_400_000,
  /** A discount leaves at least this much of each payment, in cents, or nothing at all: a card takes no less. */
  LEAST_PAYMENT_MINOR: 100,
  /** The most codes one request makes. */
  CODES_PER_REQUEST: 100,
  MOST_FREE_MONTHS: 12,
  MOST_TRIAL_DAYS: 60,
} as const;

/**
 * 14.9: "Checkout limited to 10 an hour per organization, and the portal to 20"; 20 checkouts per person
 * (docs/design/billing-design.md, section 7).
 */
export const BILLING_RATE_LIMITS = {
  CHECKOUTS_PER_HOUR: 10,
  CHECKOUTS_PER_PERSON_PER_HOUR: 20,
  PORTAL_SESSIONS_PER_HOUR: 20,
} as const;
