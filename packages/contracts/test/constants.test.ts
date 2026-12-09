import { readFileSync } from 'node:fs';
import { describe, expect, it } from '@devresponse/voice-testing';
import * as constants from '../src/constants.ts';
import {
  BILLING_JOBS,
  BILLING_LIMITS,
  BILLING_METERING,
  BILLING_RATE_LIMITS,
  BINDING_LOOKUP,
  BREAKER_RULE,
  CALL_TIMING,
  CALL_TOKEN_LIMITS,
  CALLING_WINDOWS,
  DELETION_AND_BACKUPS,
  DOCX_PREFLIGHT_LIMITS,
  EVENT_DELIVERY,
  INBOUND_WEBHOOKS,
  KIT_SYNC,
  KIT_TOKEN_LIMITS,
  KNOWLEDGE_SEARCH,
  NUMBER_GUARD,
  ORG_CREDENTIALS,
  OUTBOUND_CAPS,
  OUTBOUND_CONSENT,
  OUTBOUND_DIALING,
  OUTBOUND_RETRIES,
  PARSER_LIMITS,
  RETENTION_DEFAULTS,
  SIP_REJECT_STATUS,
  SLO_TARGETS,
  SYNTHETIC_PROBES,
  TOLL_FRAUD_CONTROLS,
  UPLOAD_LIMITS,
  VENDOR_SWITCHING,
} from '../src/constants.ts';

// The design, with every run of whitespace made one space, so a quote survives line wrapping.
const DESIGN = readFileSync(new URL('../../../docs/design/devresponse-voice-design.md', import.meta.url), 'utf8')
  .replace(/\s+/g, ' ')
  .trim();

const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

interface Leaf {
  path: string;
  value: unknown;
}

function leaves(value: unknown, path: string): Leaf[] {
  if (Array.isArray(value)) return value.flatMap((item, i) => leaves(item, `${path}[${i}]`));
  if (typeof value === 'object' && value !== null) {
    return Object.entries(value).flatMap(([key, item]) => leaves(item, `${path}.${key}`));
  }
  return [{ path, value }];
}

const ALL = Object.entries(constants).flatMap(([name, value]) => leaves(value, name));
const NUMBERS = ALL.filter((leaf): leaf is { path: string; value: number } => typeof leaf.value === 'number');

describe('constants (20.1 row 8)', () => {
  it('every exported value is a number or a non-empty string, in a plain object or at the top level', () => {
    expect(ALL.length).toBeGreaterThan(100);
    for (const { path, value } of ALL) {
      const ok = typeof value === 'number' || (typeof value === 'string' && value.length > 0);
      if (!ok) throw new Error(`${path} is ${String(value)}`);
    }
  });

  it('no number is NaN, infinite or negative', () => {
    for (const { path, value } of NUMBERS) {
      if (!Number.isFinite(value) || value < 0) throw new Error(`${path} is ${value}`);
    }
  });

  it('durations, sizes and counts are whole numbers, and every unit is in the name', () => {
    for (const { path, value } of NUMBERS) {
      if (/_RATIO$/.test(path)) {
        expect(value).toBeLessThanOrEqual(1);
        continue;
      }
      if (!Number.isSafeInteger(value)) throw new Error(`${path} is ${value}, not a whole number`);
    }
    // A name that ends in a duration word has left its unit off.
    const durationWithoutUnit = /(?:^|_)(?:TIMEOUT|TTL|INTERVAL|WINDOW|DELAY|AFTER|WITHIN|LAPSE|GAP|AGE|RETENTION)$/;
    for (const { path } of NUMBERS) {
      const name = path.split('.').pop() ?? path;
      if (durationWithoutUnit.test(name)) throw new Error(`${path} names a duration without a unit`);
    }
  });

  it('every range has its lower bound at or below its upper bound', () => {
    const groups = Object.values(constants).filter((value) => typeof value === 'object' && value !== null);
    let pairs = 0;
    for (const group of groups) {
      for (const [key, low] of Object.entries(group)) {
        if (!/_MIN(?=_|$)/.test(key)) continue;
        const high = (group as Record<string, unknown>)[key.replace(/_MIN(?=_|$)/, '_MAX')];
        expect(typeof high).toBe('number');
        expect(low).toBeLessThanOrEqual(high as number);
        pairs += 1;
      }
    }
    expect(pairs).toBe(4);
  });

  it('times of day are HH:MM and each calling window starts before it ends (L-3, L-7)', () => {
    for (const value of Object.values(CALLING_WINDOWS)) expect(value).toMatch(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
    expect(CALLING_WINDOWS.WEEKDAY_START < CALLING_WINDOWS.WEEKDAY_END).toBe(true);
    expect(CALLING_WINDOWS.WEEKEND_START < CALLING_WINDOWS.WEEKEND_END).toBe(true);
    expect(CALLING_WINDOWS.US_SELLING_START < CALLING_WINDOWS.US_SELLING_END).toBe(true);
  });

  it('keeps the three values other contracts already import (7.1, 10.3, 7.6)', () => {
    expect(constants.EMBEDDING_DIMENSIONS).toBe(1024);
    expect(constants.FIND_OPENINGS_MAX_SLOTS).toBe(6);
    expect(constants.SEARCH_KNOWLEDGE_MAX_TOKENS).toBe(380);
  });

  it("a plan's call limit is 30 minutes unless the plan sets another (IN-6; review item 47; QUESTIONS.md Q196)", () => {
    expect(constants.PLAN_CALL_LIMIT_SECONDS).toBe(1_800);
  });

  it('the SIP answers fit what VoiceEngine.reject takes (IN-7, 6.2)', () => {
    const codes: ReadonlyArray<404 | 503 | 603> = Object.values(SIP_REJECT_STATUS);
    expect([...codes].sort((a, b) => a - b)).toEqual([404, 503, 603]);
  });
});

/** A quote from the design, and the constants that must hold the numbers it gives. */
interface SpotCheck {
  section: string;
  quote: string;
  actual: unknown[];
  expected: unknown[];
}

const SPOT_CHECKS: SpotCheck[] = [
  {
    section: '7.3 breaker rule',
    quote:
      'at least 50% vendor-side failures (5xx, timeouts, connection errors) over at least 10 attempts within 60 s opens the breaker for 5 minutes. After that, one probe is allowed through.',
    actual: [
      BREAKER_RULE.MIN_FAILURE_RATIO,
      BREAKER_RULE.MIN_ATTEMPTS,
      BREAKER_RULE.WINDOW_MS,
      BREAKER_RULE.OPEN_MS,
      BREAKER_RULE.PROBES_AFTER_OPEN,
    ],
    expected: [0.5, 10, 60 * SECOND_MS, 5 * MINUTE_MS, 1],
  },
  {
    section: '7.3 breaker rule, second trigger (review item 63)',
    quote: "three failed probes in a row also open the breaker, on the platform's own account only",
    actual: [BREAKER_RULE.FAILED_PROBES_IN_A_ROW],
    expected: [3],
  },
  {
    section: '7.3 automatic switch and switch-back',
    quote: "fits within the fallback's known limit with 20% headroom",
    actual: [VENDOR_SWITCHING.AUTO_SWITCH_HEADROOM_RATIO],
    expected: [0.2],
  },
  {
    section: '7.3 switch-back',
    quote: "once the primary's probes have passed for 15 minutes",
    actual: [VENDOR_SWITCHING.SWITCH_BACK_AFTER_PROBES_PASS_MS],
    expected: [15 * MINUTE_MS],
  },
  {
    section: '7.1 inbound engine failover (verify)',
    quote: 'The carrier moves on per call after a 5xx or no answer in ~4 s *(verify)*',
    actual: [VENDOR_SWITCHING.CARRIER_NEXT_ORIGINATION_AFTER_MS],
    expected: [4 * SECOND_MS],
  },
  {
    section: '11.2 outbound caps per organization',
    quote:
      'Per organization: 2 calls at once, 50 a day, and outbound minutes up to 50% of the monthly included minutes.',
    actual: [
      OUTBOUND_CAPS.ORG_CALLS_AT_ONCE,
      OUTBOUND_CAPS.ORG_CALLS_PER_DAY,
      OUTBOUND_CAPS.ORG_SHARE_OF_INCLUDED_MINUTES_RATIO,
    ],
    expected: [2, 50, 0.5],
  },
  {
    section: '11.2 outbound caps per contact',
    quote: 'Per contact: 3 attempts per task, and the US 3-in-30 rule.',
    actual: [OUTBOUND_CAPS.ATTEMPTS_PER_TASK],
    expected: [3],
  },
  {
    section: '11.2 deployment-wide cap',
    quote: "outbound kept below 60% of the voice engine account's limit",
    actual: [OUTBOUND_CAPS.DEPLOYMENT_SHARE_OF_ENGINE_LIMIT_RATIO],
    expected: [0.6],
  },
  {
    section: '11.2 retries',
    quote: 'at least 4 hours apart, never twice in one window after a voicemail',
    actual: [OUTBOUND_RETRIES.MIN_GAP_MS, OUTBOUND_RETRIES.ATTEMPTS_PER_WINDOW_AFTER_VOICEMAIL],
    expected: [4 * HOUR_MS, 1],
  },
  {
    section: '11.2 consent',
    quote: 'Selling also needs a DNCL scrub no older than 31 days.',
    actual: [OUTBOUND_CONSENT.DNCL_SCRUB_MAX_AGE_DAYS],
    expected: [31],
  },
  {
    section: '11.2 number guard',
    quote: 'N11, 900/976, short codes and international numbers are refused',
    actual: [NUMBER_GUARD.BLOCKED_AREA_CODES, NUMBER_GUARD.BLOCKED_EXCHANGES],
    expected: [['900', '976'], ['976']],
  },
  {
    section: 'L-3 calling window',
    quote: "Calls only in the callee's local window: weekdays 9:00–20:30, weekends 10:00–18:00",
    actual: [
      CALLING_WINDOWS.WEEKDAY_START,
      CALLING_WINDOWS.WEEKDAY_END,
      CALLING_WINDOWS.WEEKEND_START,
      CALLING_WINDOWS.WEEKEND_END,
    ],
    expected: ['09:00', '20:30', '10:00', '18:00'],
  },
  {
    section: 'L-7 US rules',
    quote:
      'US: at most 3 artificial-voice calls in 30 days to a residential line without consent; selling only 8:00–21:00',
    actual: [
      OUTBOUND_CAPS.US_RESIDENTIAL_CALLS_WITHOUT_CONSENT,
      OUTBOUND_CAPS.US_RESIDENTIAL_WINDOW_DAYS,
      CALLING_WINDOWS.US_SELLING_START,
      CALLING_WINDOWS.US_SELLING_END,
    ],
    expected: [3, 30, '08:00', '21:00'],
  },
  {
    section: 'L-2 do-not-call',
    quote: 'A do-not-call list that survives contact deletion and is kept 1 year.',
    actual: [RETENTION_DEFAULTS.DO_NOT_CALL_YEARS],
    expected: [1],
  },
  {
    section: 'L-4 Canadian identification',
    quote: 'repeated after 60 s',
    actual: [CALL_TIMING.CANADA_IDENTITY_REPEAT_AFTER_MS],
    expected: [60 * SECOND_MS],
  },
  {
    section: 'IN-6 hang-ups',
    quote: "It hangs up after the goodbye, after 75 s of silence, and at the plan's call limit",
    actual: [CALL_TIMING.SILENCE_HANGUP_MS],
    expected: [75 * SECOND_MS],
  },
  {
    section: 'IN-6 call limit (review item 47)',
    quote: 'The limit is 30 minutes unless the plan sets another (14.3)',
    actual: [constants.PLAN_CALL_LIMIT_SECONDS],
    expected: [30 * 60],
  },
  {
    section: '12 retention defaults',
    quote:
      "recordings 90 days; transcripts, turns and summaries 1 year; usage, ledger and invoices 7 years; consents as long as they're in use plus 3 years, where a record is in use until it is withdrawn, replaced by a newer record for the same number and purpose, or expires; closed call tasks (done, expired, not callable or cancelled) as long as transcripts; do-not-call entries 1 year regardless",
    actual: [
      RETENTION_DEFAULTS.RECORDINGS_DAYS,
      RETENTION_DEFAULTS.TRANSCRIPTS_YEARS,
      RETENTION_DEFAULTS.USAGE_LEDGER_INVOICES_YEARS,
      RETENTION_DEFAULTS.CONSENTS_AFTER_LAST_USE_YEARS,
      RETENTION_DEFAULTS.DO_NOT_CALL_YEARS,
    ],
    expected: [90, 1, 7, 3, 1],
  },
  {
    section: '12 forged webhooks',
    quote: '5-minute replay window',
    actual: [INBOUND_WEBHOOKS.REPLAY_WINDOW_MS],
    expected: [5 * MINUTE_MS],
  },
  {
    section: '12 toll fraud',
    quote:
      'termination credentials rotated monthly; spend alerts; daily outbound caps; at most 1 call a second per trunk',
    actual: [TOLL_FRAUD_CONTROLS.TERMINATION_CREDENTIAL_ROTATION_DAYS, OUTBOUND_CAPS.TRUNK_CALLS_PER_SECOND],
    expected: [30, 1],
  },
  {
    section: '6.3 call token',
    quote:
      "Each call gets a JWT (HS256, two live keys) naming the organization, agent, call, direction, allowed tools and task. It expires at the call's limit plus 5 minutes",
    actual: [CALL_TOKEN_LIMITS.LIVE_KEYS, CALL_TOKEN_LIMITS.EXPIRY_AFTER_CALL_LIMIT_SECONDS],
    expected: [2, 5 * 60],
  },
  {
    section: '10.4 kit token',
    quote:
      'Ed25519 JWTs issued by DevResponse Kit for the Voice audience (`devresponse-voice`), at most 15 minutes long',
    actual: [KIT_TOKEN_LIMITS.MAX_LIFETIME_SECONDS],
    expected: [15 * 60],
  },
  {
    section: '6.4 organization sync',
    quote: "A Voice job every 5 minutes reads each enabled organization from the kit's `/api/v1/organizations/{id}`",
    actual: [KIT_SYNC.ORG_SYNC_INTERVAL_MS],
    expected: [5 * MINUTE_MS],
  },
  {
    section: '6.4 organization sync alerts',
    quote: 'alerts the operator after 30 minutes of failed reads',
    actual: [KIT_SYNC.ORG_SYNC_ALERT_AFTER_MS],
    expected: [30 * MINUTE_MS],
  },
  {
    section: '6.4 people details',
    quote: 'through the same platform client, cached for 10 minutes',
    actual: [KIT_SYNC.PEOPLE_CACHE_TTL_MS],
    expected: [10 * MINUTE_MS],
  },
  {
    section: '7.2 bindings',
    quote: 'reads the binding with a 5-second cache',
    actual: [BINDING_LOOKUP.CACHE_TTL_MS],
    expected: [5 * SECOND_MS],
  },
  {
    section: '7.5 credentials',
    quote: 'Each process caches for 30 s',
    actual: [ORG_CREDENTIALS.CACHE_TTL_MS],
    expected: [30 * SECOND_MS],
  },
  {
    section: '7.5 credentials',
    quote: 'the API shows only the last 4 characters',
    actual: [ORG_CREDENTIALS.VISIBLE_SUFFIX_CHARS],
    expected: [4],
  },
  {
    section: '7.5 trunks',
    quote: 'Twilio allows 100 trunks per account',
    actual: [ORG_CREDENTIALS.TWILIO_TRUNKS_PER_ACCOUNT],
    expected: [100],
  },
  {
    section: '7.5 validation',
    quote: 'Re-checked daily, and at once after a failure',
    actual: [ORG_CREDENTIALS.RECHECK_INTERVAL_MS],
    expected: [DAY_MS],
  },
  {
    section: '7.6 search',
    quote: 'It asks the active index for the top 8 chunk IDs by hybrid search, with a 300 ms timeout.',
    actual: [KNOWLEDGE_SEARCH.TOP_K, KNOWLEDGE_SEARCH.TIMEOUT_MS],
    expected: [8, 300],
  },
  {
    section: '7.6 search',
    quote: 'cached 10 minutes per organization and text',
    actual: [KNOWLEDGE_SEARCH.QUERY_EMBEDDING_CACHE_TTL_MS],
    expected: [10 * MINUTE_MS],
  },
  {
    section: '7.6 ranking quality',
    quote: 'its recall at 8 on a labelled question set must be within 2 points of Postgres',
    actual: [KNOWLEDGE_SEARCH.RECALL_AT_K, KNOWLEDGE_SEARCH.MAX_RECALL_GAP_POINTS],
    expected: [8, 2],
  },
  {
    section: '7.6 when to make an external index live',
    quote: 'search p95 passes 150 ms',
    actual: [KNOWLEDGE_SEARCH.EXTERNAL_INDEX_SIGNAL_P95_MS],
    expected: [150],
  },
  {
    section: '7.7 parser limits',
    quote:
      '60 s per document for text; a per-page timeout for OCR; 512 MB–1 GB per child; images up to about 16 megapixels',
    actual: [
      PARSER_LIMITS.DOCUMENT_TIMEOUT_MS,
      PARSER_LIMITS.CHILD_MEMORY_MIN_BYTES,
      PARSER_LIMITS.CHILD_MEMORY_MAX_BYTES,
      PARSER_LIMITS.MAX_IMAGE_PIXELS,
    ],
    expected: [60 * SECOND_MS, 512_000_000, 1_000_000_000, 16_000_000],
  },
  {
    section: '7.7 parser limits',
    quote: 'A file whose parse is killed twice fails as `parse_limit_exceeded`',
    actual: [PARSER_LIMITS.KILLS_BEFORE_FAILURE],
    expected: [2],
  },
  {
    section: '7.7 parser',
    quote: 'one or two files at a time',
    actual: [PARSER_LIMITS.FILES_AT_ONCE_MIN, PARSER_LIMITS.FILES_AT_ONCE_MAX],
    expected: [1, 2],
  },
  {
    section: '7.7 ZIP bombs',
    quote: 'at most about 2,000 entries and 200 MB uncompressed in total, a ratio of 100–200:1 for large entries',
    actual: [
      DOCX_PREFLIGHT_LIMITS.MAX_ENTRIES,
      DOCX_PREFLIGHT_LIMITS.MAX_UNCOMPRESSED_BYTES,
      DOCX_PREFLIGHT_LIMITS.COMPRESSION_RATIO_LIMIT_MIN,
      DOCX_PREFLIGHT_LIMITS.COMPRESSION_RATIO_LIMIT_MAX,
    ],
    expected: [2_000, 200_000_000, 100, 200],
  },
  {
    section: '7.7 backups',
    quote: 'WAL-G keeps 30 days',
    actual: [DELETION_AND_BACKUPS.BACKUP_RETENTION_DAYS],
    expected: [30],
  },
  {
    section: '7.7 privacy notice',
    quote: 'active systems are purged within 24 hours',
    actual: [DELETION_AND_BACKUPS.ACTIVE_SYSTEMS_PURGE_WITHIN_MS],
    expected: [DAY_MS],
  },
  {
    section: 'NF-17 durability',
    quote: 'at most about 1 minute of data lost',
    actual: [DELETION_AND_BACKUPS.MAX_DATA_LOSS_MS],
    expected: [MINUTE_MS],
  },
  {
    section: '10.9 signed uploads',
    quote: 'documents: PDF, DOCX, TXT, MD up to 25 MB; greetings: WAV or MP3 up to 5 MB',
    actual: [UPLOAD_LIMITS.KNOWLEDGE_DOCUMENT_MAX_BYTES, UPLOAD_LIMITS.GREETING_MAX_BYTES],
    expected: [25_000_000, 5_000_000],
  },
  {
    section: '10.4 uploads',
    quote: 'a signed `PUT` URL valid 10 minutes',
    actual: [UPLOAD_LIMITS.SIGNED_PUT_TTL_SECONDS],
    expected: [10 * 60],
  },
  {
    section: '10.4 downloads',
    quote: 'redirects to a signed URL valid 5 minutes',
    actual: [UPLOAD_LIMITS.SIGNED_GET_TTL_SECONDS],
    expected: [5 * 60],
  },
  {
    section: '10.9 uploads never attached',
    quote: 'Uploads never finished, and uploads finished but never attached, are deleted after 24 hours',
    actual: [UPLOAD_LIMITS.UNATTACHED_EXPIRY_MS],
    expected: [DAY_MS],
  },
  {
    section: '9.1 greeting',
    quote: 'The runner sends it again after 4 s of silence, up to 3 times',
    actual: [CALL_TIMING.GREETING_NUDGE_AFTER_SILENCE_MS, CALL_TIMING.GREETING_MAX_NUDGES],
    expected: [4 * SECOND_MS, 3],
  },
  {
    section: '9.2 failover rules',
    quote: 'No ringing or SIP progress within 10 s',
    actual: [OUTBOUND_DIALING.NO_PROGRESS_NEXT_ROUTE_MS],
    expected: [10 * SECOND_MS],
  },
  {
    section: '9.2 Out-B bridge',
    quote: 'with answering-machine detection, `Timeout=30` and a status callback',
    actual: [OUTBOUND_DIALING.CARRIER_DIAL_TIMEOUT_SECONDS],
    expected: [30],
  },
  {
    section: '9.2 opening',
    quote: 'once our voice detection hears the callee stop, or after 1.5 s of silence',
    actual: [OUTBOUND_DIALING.OPENING_AFTER_SILENCE_MS],
    expected: [1.5 * SECOND_MS],
  },
  {
    section: '11.3 voicemail detection',
    quote: 'more than ~4 s of continuous speech',
    actual: [OUTBOUND_DIALING.VOICEMAIL_CONTINUOUS_SPEECH_MS],
    expected: [4 * SECOND_MS],
  },
  {
    section: '9.3 crashes',
    quote: "a crashed runner's leases lapse after 10 s",
    actual: [CALL_TIMING.LEASE_LAPSE_MS],
    expected: [10 * SECOND_MS],
  },
  {
    section: '10.5 outgoing webhooks',
    quote: 'retried with backoff for 72 hours',
    actual: [EVENT_DELIVERY.WEBHOOK_RETRY_WINDOW_MS],
    expected: [72 * HOUR_MS],
  },
  {
    section: '8 events',
    quote: 'kept 24 hours for replay',
    actual: [EVENT_DELIVERY.EVENTS_RETENTION_MS],
    expected: [DAY_MS],
  },
  {
    section: '10.9 events stream',
    quote: 'Each edge copy also reads once a second',
    actual: [EVENT_DELIVERY.STREAM_POLL_INTERVAL_MS],
    expected: [SECOND_MS],
  },
  {
    section: '10.9 events stream',
    quote: 'A comment heartbeat every 15 s',
    actual: [EVENT_DELIVERY.STREAM_HEARTBEAT_MS],
    expected: [15 * SECOND_MS],
  },
  {
    section: '13.4 SLOs',
    quote: '| Inbound calls answered by an agent or by the safety net | 99.9% a month |',
    actual: [SLO_TARGETS.INBOUND_ANSWERED_RATIO],
    expected: [0.999],
  },
  {
    section: '13.4 SLOs',
    quote: '| Inbound calls answered by an agent | 99.5% a month |',
    actual: [SLO_TARGETS.INBOUND_ANSWERED_BY_AGENT_RATIO],
    expected: [0.995],
  },
  {
    section: '13.4 SLOs',
    quote: '| Call-setup webhook accepted | p95 under 300 ms | | Tool answer | p95 under 800 ms |',
    actual: [SLO_TARGETS.CALL_SETUP_P95_MS, SLO_TARGETS.TOOL_ANSWER_P95_MS],
    expected: [300, 800],
  },
  {
    section: '13.4 SLOs',
    quote: '| First agent audio after the call is answered | p95 under 1.5 s | | Events stream lag | p95 under 2 s |',
    actual: [SLO_TARGETS.FIRST_AGENT_AUDIO_P95_MS, SLO_TARGETS.EVENTS_STREAM_LAG_P95_MS],
    expected: [1.5 * SECOND_MS, 2 * SECOND_MS],
  },
  {
    section: '13.4 detection',
    quote:
      'every 5 minutes on the live path, and hourly on each Ready fallback. It checks the greeting, one tool and the hang-up. API checks against each vendor run every minute',
    actual: [
      SYNTHETIC_PROBES.LIVE_PATH_INTERVAL_MS,
      SYNTHETIC_PROBES.READY_FALLBACK_INTERVAL_MS,
      SYNTHETIC_PROBES.API_CHECK_INTERVAL_MS,
    ],
    expected: [5 * MINUTE_MS, HOUR_MS, MINUTE_MS],
  },
  {
    section: '13.4 paging',
    quote: 'a failed probe twice in a row',
    actual: [SYNTHETIC_PROBES.FAILURES_IN_A_ROW_TO_PAGE],
    expected: [2],
  },
  {
    section: '14.4 what counts',
    quote:
      'Connected time, rounded up to the whole second per call. Calls under 10 s and calls rejected as blocked or spam are free.',
    actual: [BILLING_METERING.BILLED_TIME_UNIT_SECONDS, BILLING_METERING.FREE_CALL_UNDER_SECONDS],
    expected: [1, 10],
  },
  {
    section: '14.4 what counts',
    quote: 'Inbound and outbound share one allowance, and outbound may use at most 50% of it',
    actual: [OUTBOUND_CAPS.ORG_SHARE_OF_INCLUDED_MINUTES_RATIO],
    expected: [0.5],
  },
  {
    section: '14.4 overage',
    quote: 'overage minutes = the seconds past the allowance, divided by 60 and rounded up',
    actual: [BILLING_METERING.OVERAGE_UNIT_SECONDS],
    expected: [60],
  },
  {
    section: '14.5 limits',
    quote: "Reserves 5 minutes from what's left before dialing",
    actual: [OUTBOUND_DIALING.RESERVED_SECONDS],
    expected: [5 * 60],
  },
  {
    section: '14.5 limits',
    quote: 'When nothing is left, the runner warns and wraps up within 60 s',
    actual: [CALL_TIMING.NO_MINUTES_WRAP_UP_MS],
    expected: [60 * SECOND_MS],
  },
  {
    section: '14.5 limits',
    quote: '80% and 100% of the allowance',
    actual: [BILLING_LIMITS.ALLOWANCE_WARNING_RATIO, BILLING_LIMITS.ALLOWANCE_EXHAUSTED_RATIO],
    expected: [0.8, 1],
  },
  {
    section: '14.5 account states',
    quote: 'Keeps working for 7 days',
    actual: [BILLING_LIMITS.PAST_DUE_GRACE_DAYS],
    expected: [7],
  },
  {
    section: '14.4 reconciliation',
    quote: 'A sweep every 5 minutes requeues anything left behind.',
    actual: [BILLING_JOBS.SWEEP_INTERVAL_MS],
    expected: [5 * MINUTE_MS],
  },
  {
    section: '14.8 jobs',
    quote: 'Requeues anything left behind; reports work older than an hour',
    actual: [BILLING_JOBS.SWEEP_REPORT_AFTER_MS],
    expected: [HOUR_MS],
  },
  {
    section: '14.9 security',
    quote: 'Checkout limited to 10 an hour per organization, and the portal to 20.',
    actual: [BILLING_RATE_LIMITS.CHECKOUTS_PER_HOUR, BILLING_RATE_LIMITS.PORTAL_SESSIONS_PER_HOUR],
    expected: [10, 20],
  },
];

describe('constants match the design text', () => {
  for (const check of SPOT_CHECKS) {
    it(`${check.section}: "${check.quote}"`, () => {
      expect(DESIGN.includes(check.quote)).toBe(true);
      expect(check.actual).toEqual(check.expected);
    });
  }
});
