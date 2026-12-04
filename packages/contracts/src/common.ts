// Primitives every contract shares. How contracts are written: README.md in this package.

import { z } from 'zod';

// IDs. Voice's own resources use prefixed IDs (design 10.4: `con_`, `msg_`, `task_`…), made by
// @devresponse/voice-core (F2). Organizations and kit users keep the kit's IDs unchanged (6.4).
// Contracts treat every ID as an opaque string; the aliases say which object it names.

export type OrgId = string;
export type KitUserId = string;
export type AgentId = string;
export type CallId = string;
export type CallLegId = string;
export type ContactId = string;
export type MessageId = string;
export type AppointmentId = string;
export type ServiceId = string;
export type StaffId = string;
export type CallTaskId = string;
export type CampaignId = string;
export type ConsentId = string;
export type CredentialId = string;
export type UploadId = string;
export type DocumentId = string;
export type ChunkId = string;
export type DeletionId = string;
export type PhoneNumberId = string;
export type TrunkId = string;

export const IdSchema = z.string().min(1).max(128);

/**
 * An `events` row ID: a bigserial, sent as a decimal string on the stream (the SSE `id`, which the
 * client returns as `Last-Event-ID`) and as the `webhook-id` header (10.5, 10.9). Compare two with
 * `compareEventIds` (events.ts), never as strings.
 */
export const EventIdSchema = z
  .string()
  .regex(/^[1-9]\d{0,18}$/, { message: 'an events row ID: a positive integer, as a string', abort: true })
  .refine((id) => BigInt(id) <= 9_223_372_036_854_775_807n, 'an events row ID: at most the largest bigint');
export type EventId = z.infer<typeof EventIdSchema>;

// Phone numbers -------------------------------------------------------------------------------

/** E.164: a plus sign, then up to 15 digits. */
export const E164Schema = z.string().regex(/^\+[1-9]\d{1,14}$/, 'an E.164 number, such as +15145550100');
export type E164 = z.infer<typeof E164Schema>;

// Time ----------------------------------------------------------------------------------------
// In-process interfaces take `Date` for instants. JSON (tools, events, the API) carries ISO 8601
// strings with an offset. Calendar values stay in the organization's time zone as strings.

/** An instant in JSON, such as 2026-12-03T14:00:00Z. */
export const TimestampSchema = z.iso.datetime({ offset: true });
export type Timestamp = z.infer<typeof TimestampSchema>;

/** A calendar date, YYYY-MM-DD, in the organization's time zone. */
export const LocalDateSchema = z.iso.date();
export type LocalDate = z.infer<typeof LocalDateSchema>;

/** A wall-clock time, HH:MM, in the organization's time zone. */
export const LocalTimeSchema = z.iso.time({ precision: -1 });
export type LocalTime = z.infer<typeof LocalTimeSchema>;

/** The tz database's fixed-offset names, which never change for DST. */
const FIXED_OFFSET_ZONE = /^(?:EST|MST|HST)$|^Etc\/GMT[+-]\d{1,2}$/;

/**
 * A time zone name in canonical case, such as America/Toronto, that the runtime knows. Offsets such
 * as +05:00, and the fixed-offset names (EST, MST, HST, Etc/GMT+5), are refused: calling windows and
 * DST need a zone that follows its region's clocks (11.2, L-3, 8 `orgs.timezone`). UTC stays.
 */
export const TimeZoneSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Z][A-Za-z0-9_+-]*(?:\/[A-Z][A-Za-z0-9_+-]*)*$/, {
    message: 'a time zone name, such as America/Toronto',
    abort: true,
  })
  .refine((name) => !FIXED_OFFSET_ZONE.test(name), {
    message: 'a zone that follows its region, such as America/Toronto, never a fixed offset',
    abort: true,
  })
  .refine(isCanonicalCase, { message: 'a time zone name in its canonical case, such as America/Toronto', abort: true })
  .refine(isKnownTimeZone, 'a time zone this runtime knows, such as America/Toronto');
export type TimeZone = z.infer<typeof TimeZoneSchema>;

/**
 * Every part of a name with a slash holds a lowercase letter, as in America/Port-au-Prince, except the
 * `US` area (US/Eastern) and `Etc/` names. Runtime-independent: both runtimes resolve wrong case
 * differently (QUESTIONS.md).
 */
function isCanonicalCase(name: string): boolean {
  const parts = name.split('/');
  if (parts.length === 1 || parts[0] === 'Etc') return true;
  return parts.every((part, i) => /[a-z]/.test(part) || (i === 0 && part === 'US'));
}

function isKnownTimeZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

// Languages -----------------------------------------------------------------------------------

/**
 * A BCP 47 language tag in canonical case: a language, then an optional script and region, such as
 * en, fr-CA, es-419 or zh-Hant. Agents answer in the caller's language (IN-1).
 */
export const LanguageTagSchema = z
  .string()
  .regex(/^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|\d{3}))?$/, 'a language tag, such as en, fr-CA or es-419');
export type LanguageTag = z.infer<typeof LanguageTagSchema>;

/** The languages whose extraction and OCR data are built into the image (7.7). */
export const DocumentLangSchema = z.enum(['en', 'fr']);
export type DocumentLang = z.infer<typeof DocumentLangSchema>;

// Money ---------------------------------------------------------------------------------------

/** An ISO 4217 currency code, such as CAD. */
export const CurrencySchema = z.string().regex(/^[A-Z]{3}$/, 'an ISO 4217 code, such as CAD');
export type Currency = z.infer<typeof CurrencySchema>;

/** An amount in the currency's minor unit (cents), never a float. In-process; JSON uses MoneyJson. */
export const MoneySchema = z.strictObject({ amountMinor: z.number().int(), currency: CurrencySchema });
export type Money = z.infer<typeof MoneySchema>;

/** An amount in JSON (tools, events, the API, `catalog.json`): integer minor units, never a float. */
export const MoneyJsonSchema = z.strictObject({ amount_minor: z.number().int(), currency: CurrencySchema });
export type MoneyJson = z.infer<typeof MoneyJsonSchema>;

/** A price or a charge in JSON: never negative. */
export const NonNegativeMoneyJsonSchema = z.strictObject({
  amount_minor: z.number().int().nonnegative(),
  currency: CurrencySchema,
});

export function moneyToJson(money: Money): MoneyJson {
  return { amount_minor: money.amountMinor, currency: money.currency };
}

export function moneyFromJson(money: MoneyJson): Money {
  return { amountMinor: money.amount_minor, currency: money.currency };
}

// Calls ---------------------------------------------------------------------------------------

export const DirectionSchema = z.enum(['inbound', 'outbound']);
export type Direction = z.infer<typeof DirectionSchema>;

/** Who pays for usage (8, `usage.paid_by`; 7.5): the platform's default account, or the organization's own key. */
export const PaidBySchema = z.enum(['deployment', 'org']);
export type PaidBy = z.infer<typeof PaidBySchema>;

// Lists ---------------------------------------------------------------------------------------

/** Cursor paging, as in the API (10.4). `nextCursor` is null on the last page. */
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface PageRequest {
  cursor?: string;
  /** At most this many items; services cap it. */
  limit?: number;
}

// Transactions --------------------------------------------------------------------------------------

declare const orgTransaction: unique symbol;

/**
 * An open database transaction running as one organization, after `SET LOCAL` of its org_id, so
 * row-level security applies (12). Opaque here, because contracts never import the database package:
 * @devresponse/voice-db (F2) opens it and unwraps it. A domain service method takes it first and
 * passes it on to every service and to `emit` it calls, so one tool call, one API request or one job
 * step is one transaction (10.3 "one transaction per tool as the organization"; 10.9: an event is
 * written in the same transaction as the change). Fakes make one with `fakeOrgTransaction`.
 */
export interface OrgTransaction {
  /** The organization the transaction runs as. */
  readonly orgId: OrgId;
  readonly [orgTransaction]: true;
}

// The call a tool or service works for ------------------------------------------------------------

interface CallContextBase {
  orgId: OrgId;
  agentId: AgentId;
  callId: CallId;
}

/**
 * The call a tool works for: the organization, agent, call, direction and task its call token names
 * (6.3), plus the other party's number. The token's allowed tools stay with the tool server, which
 * checks them before calling a service (10.3). Domain services that tools call take it after the
 * transaction: `(tx, ctx, input)`. Its `orgId` is always the transaction's: a context naming another
 * organization is the caller's bug, never a refusal, so the service throws an error that is not a
 * DomainError, before writing anything (QUESTIONS.md Q24).
 */
export type CallContext = CallContextBase &
  (
    | {
        direction: 'inbound';
        taskId: null;
        /** The caller's number; null when withheld. */
        phone: E164 | null;
        /**
         * Whether the engine this call is on reports key presses to the runner
         * (`EngineCapabilities.keypadEvents` of `calls.engine`); false on the fallback engines, where
         * the digits reach the model instead (4.1). Whoever builds the context reads it from the call's
         * own engine, never from `adapterFor`: a call can run on another engine than the binding's
         * active one (7.1 "Per call"). verifyCaller's `pin` needs it (`verifyMethodAllowed`).
         */
        keypad: boolean;
      }
    | {
        direction: 'outbound';
        /** Every outbound call runs for a task (L-5, 9.2). */
        taskId: CallTaskId;
        /** The callee's number. */
        phone: E164;
      }
  );
