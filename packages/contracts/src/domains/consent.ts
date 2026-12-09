// Consent and do-not-call (L-1, L-2, L-6, 11.3; W2-CONS): the append-only consent records (8
// `consents`), the organization's do-not-call list, kept as HMACs (8 `do_not_call`), and the National
// DNCL scrubs (8 `dncl_scrubs`). The agent writes consent with recordPreference (10.3); the dialer
// reads all three for mayCall's blocks and consent checks (11.2 steps 3 and 4).

import { z } from 'zod';
import { type CallContext, type ConsentId, type E164, IdSchema, type OrgTransaction } from '../common.ts';
import type {
  ConsentChannel,
  ConsentPurpose,
  ConsentStatus,
  OutboundPurpose,
  RecordPreferenceInput,
  RecordPreferenceOutput,
} from '../tools.ts';

/**
 * Where a consent record or a do-not-call entry comes from (L-1: "source, wording, call or message";
 * 8 `consents.source_kind`, `consents.source_ref`, `do_not_call.source`):
 * - `call`: said on a call, through recordPreference; `ref` is the call ID.
 * - `message`: given in a message, such as a reply to a text; `ref` is that message's ID.
 * - `api`: recorded through `/v1` (10.4). For a consent (`POST /v1/consents`), `ref` is the
 *   organization's own reference for it (`source_ref`); for a do-not-call entry
 *   (`POST /v1/do-not-call`), the kit user ID of the caller. The audit log records who made each
 *   request (QUESTIONS.md Q271).
 * - `import`: came with an imported list (`POST /v1/campaigns/{id}/contacts` with `consent_source`);
 *   `ref` is the campaign's ID.
 */
export const ConsentSourceKindSchema = z.enum(['call', 'message', 'api', 'import']);
export type ConsentSourceKind = z.infer<typeof ConsentSourceKindSchema>;

/** A source and its reference (L-1): stored in `consents.source_kind` and `source_ref` (8), and returned by the API. */
export const ConsentSourceSchema = z.strictObject({ kind: ConsentSourceKindSchema, ref: IdSchema });
export type ConsentSource = z.infer<typeof ConsentSourceSchema>;

/** One consent record, in process (8 `consents`, append-only: never changed or deleted). */
export interface ConsentRecord {
  id: ConsentId;
  /** The number it is for (`consents.e164`): consent is per organization, number and purpose (L-1). */
  phone: E164;
  channel: ConsentChannel;
  /** `any` only on a withdrawal (QUESTIONS.md Q19). */
  purpose: ConsentPurpose;
  status: ConsentStatus;
  source: ConsentSource;
  /** The question and the answer, word for word: the proof L-1 asks for. */
  wording: string;
  /**
   * Whether it was given in writing (L-6: "prior express written consent (US)"; QUESTIONS.md Q233).
   * Always false for source `call`, since a yes said on a call is spoken. Always true for source
   * `message`: the person wrote it, in a text reply. A message the agent took by voice on a call
   * (takeMessage) is spoken and is never such a source. For `api` and `import` it is what the organization attested when
   * it entered or imported the record (ConsentRecordInput `inWriting`).
   */
  inWriting: boolean;
  /** When it was given. */
  at: Date;
}

/** A consent record to append, from anything but a call's own recordPreference (L-1). */
export interface ConsentRecordInput {
  phone: E164;
  channel: ConsentChannel;
  purpose: ConsentPurpose;
  status: ConsentStatus;
  source: ConsentSource;
  /** The consent text the person agreed to or refused, word for word. */
  wording: string;
  /**
   * For source `api` or `import`: the organization attests that the person gave this in writing, on
   * a signed or online form whose text is the wording (L-6; QUESTIONS.md Q233). False when absent.
   * Source `message` is in writing whatever is passed, and source `call` never is.
   */
  inWriting?: boolean;
  /** When it was given; defaults to now. An import carries the original time (L-1 "time"). */
  at?: Date;
}

/** What the dialer asks before an attempt (11.2 step 4: "for this organization, number, channel and purpose"). */
export interface ConsentQuery {
  phone: E164;
  channel: ConsentChannel;
  purpose: OutboundPurpose;
}

/** A number to put on the organization's do-not-call list (L-2; 11.3 "Opt-out"). */
export interface DoNotCallInput {
  phone: E164;
  source: ConsentSource;
}

/**
 * A do-not-call entry as the service shows it. Never the number: the list stores only its HMAC
 * (8 `do_not_call.e164_hmac`), and has no link to contacts, so it survives contact deletion (L-2).
 */
export interface DoNotCallEntry {
  source: ConsentSource;
  /** When the number was last added. */
  addedAt: Date;
  /**
   * 1 calendar year after `addedAt`, counted in UTC, never 365 days (L-2;
   * RETENTION_DEFAULTS.DO_NOT_CALL_YEARS; QUESTIONS.md Q64: years count on the calendar). From then on
   * the entry no longer counts, and the implementation purges it.
   */
  expiresAt: Date;
}

/** A number's last National DNCL scrub (8 `dncl_scrubs`; L-6, 11.2 step 4). */
export interface DnclScrub {
  /** `dncl_scrubs.checked_at`. */
  checkedAt: Date;
  /** `dncl_scrubs.result`: true when the number is on the National DNCL. */
  listed: boolean;
}

/**
 * Consent records and the do-not-call list (W2-CONS). Every method runs in the organization's
 * transaction and reads and writes only its records: a consent or do-not-call entry another
 * organization recorded for the same number doesn't count here (L-1: "consent per organization").
 * Methods that take a number never return a stored do-not-call number.
 *
 * The do-not-call list and the National DNCL scrubs are kept under the number's HMAC (8
 * `do_not_call`, `dncl_scrubs`), whose secret key can rotate (20.5 W2-CONS "HMAC key rotation
 * tested"): an entry or a scrub stored under an earlier key is still found, so the entry counts until
 * its `expiresAt` and adding its number again restarts it, as for any entry (QUESTIONS.md Q162).
 *
 * A record with channel `voice`, purpose `any` and status `withdrawn` ("stop calling me") also puts
 * the number on the do-not-call list, with the record's source, in the same transaction, whichever
 * method appends it (11.3 "Opt-out"; L-2). The `consent.changed` event is the implementation's
 * (W1-EVT).
 *
 * Records are ordered by their own `at`, when the consent was given (L-1 "time"), never by when they
 * were appended, so an older record appended later (an import) takes its place in time. The latest
 * record, for status, taskConsent and optedOut, is the one with the latest `at`; at the same `at` a
 * withdrawal wins over a grant (QUESTIONS.md Q125).
 */
export interface ConsentService {
  /**
   * recordPreference (10.3; L-1, L-2): appends a record for the other party's number (`ctx.phone`),
   * with source `call` and the call's ID, the wording, and now. Withdrawals are recorded whenever
   * they are said, before identity is confirmed too (L-2: "honoured during the call").
   *
   * Refuses, checked in this order, with:
   * - `not_allowed` when the caller's number is withheld: there is no number to record it for.
   * - `not_verified` for a grant on an outbound call before verifyCaller(confirm_subject) succeeded
   *   (CallerVerification.state): consent comes from the person the call is for (OUT-6, 11.3).
   * - `invalid_input` for purpose `any` with status `granted`, or a wording that is empty or only
   *   whitespace (the tool's schema, which trims the wording, refuses both first).
   *
   * A refusal appends nothing and adds nothing to do-not-call. Called by W1-TOOLS, inbound and
   * outbound, and by TaskService for setTaskOutcome's `opted_out`.
   */
  recordFromCall(tx: OrgTransaction, ctx: CallContext, input: RecordPreferenceInput): Promise<RecordPreferenceOutput>;

  /**
   * Appends a record from another source: the API, an import, a message (L-1). Refuses with
   * `invalid_input` for purpose `any` with status `granted`, a wording that is empty or only
   * whitespace, an `at` in the future, or `inWriting` true with source `call` (a yes said on a call is
   * spoken; QUESTIONS.md Q233); a refusal appends nothing and adds nothing to do-not-call.
   * A "stop calling me" record with a past `at` (an import) still starts its do-not-call entry now.
   * Called by W2-CONS's `POST /v1/consents`, by W5-CAMP's list import, and by whatever reads a
   * person's reply to a text.
   */
  record(tx: OrgTransaction, input: ConsentRecordInput): Promise<ConsentRecord>;

  /**
   * The status for a number, channel and purpose now: the latest of that number's records on that
   * channel whose purpose is the one asked or `any`, or null when there is none. Because `any` is
   * only ever a withdrawal, a withdrawal for any purpose covers every purpose, while a grant covers
   * only its own; a later grant for one purpose makes that purpose granted again, and no other. At the
   * same instant a withdrawal wins over a grant. Refuses nothing. Called by W2-CONS's API and by
   * taskConsent.
   */
  status(tx: OrgTransaction, query: ConsentQuery): Promise<ConsentStatus | null>;

  /**
   * The consent a call task of this purpose stands on (11.1; 11.2 step 4; CONSENT_BASIS), on channel
   * `voice`: `withdrawn` when `status` is `withdrawn` for the task's purpose or for its basis (a
   * withdrawal for `any` counts for both; consentPurposesBlocking); otherwise `status` for its basis,
   * so the reminder consent captured at booking covers the confirmation and reschedule calls about
   * it. A callback has no basis and answers `status` for `callback`. Null when none is recorded.
   * Refuses nothing. Called by W2-DIAL for mayCall (`MayCallContact.consent`) and by TaskService.
   */
  taskConsent(tx: OrgTransaction, phone: E164, purpose: OutboundPurpose): Promise<ConsentStatus | null>;

  /**
   * Whether the grant a call task of this purpose stands on was given in writing (L-6: selling to a
   * US number needs "prior express written consent"; QUESTIONS.md Q233): true when taskConsent
   * answers `granted` and the record that gives that answer, the latest voice record for the task's
   * basis, has `inWriting`. False in every other case: no record, a withdrawal, or a grant that was
   * spoken or that nobody attested as written. An older written grant doesn't count once a later
   * spoken one replaced it. Refuses nothing. Called by W2-DIAL for mayCall
   * (`MayCallContact.consentInWriting`) and by TaskService.
   */
  taskConsentInWriting(tx: OrgTransaction, phone: E164, purpose: OutboundPurpose): Promise<boolean>;

  /**
   * Whether the person opted out on some channel (11.2 step 3: "an opt-out on any channel"): a
   * channel, voice or text, has a withdrawal for `any` and no grant recorded on it after that
   * withdrawal. Refuses nothing. Called by W2-DIAL for mayCall (`MayCallContact.optedOut`) and by
   * TaskService.
   */
  optedOut(tx: OrgTransaction, phone: E164): Promise<boolean>;

  /**
   * Every record for the number, oldest first by `at`, records with the same `at` in the order they
   * were appended: the proof L-1 asks for. Refuses nothing. Called by W2-CONS's
   * `GET /v1/contacts/{id}/consents`, and by TaskService to see whether a call already recorded
   * "stop calling me".
   */
  history(tx: OrgTransaction, phone: E164): Promise<ConsentRecord[]>;

  /**
   * Puts the number on the organization's do-not-call list, stored as its HMAC (8), for 1 calendar
   * year from now, counted in UTC (L-2; RETENTION_DEFAULTS.DO_NOT_CALL_YEARS; QUESTIONS.md Q64).
   * Adding a number already on it restarts its year and takes the new source. Refuses nothing.
   * Called by this service for "stop calling me", by W2-CONS's `POST /v1/do-not-call`, and by imports.
   */
  addDoNotCall(tx: OrgTransaction, input: DoNotCallInput): Promise<DoNotCallEntry>;

  /**
   * The number's entry while it counts (before its `expiresAt`), or null: the number is found by its
   * HMAC, under the current key or an earlier one. Refuses nothing. Called by W2-DIAL for mayCall
   * (`MayCallContact.doNotCall`) and by TaskService.
   */
  doNotCall(tx: OrgTransaction, phone: E164): Promise<DoNotCallEntry | null>;

  /**
   * The number's last National DNCL scrub, or null when it was never scrubbed. Refuses nothing.
   * Called by W2-DIAL for a selling task's consent check (`MayCallContact.dnclScrub`; 11.2 step 4).
   */
  dnclScrub(tx: OrgTransaction, phone: E164): Promise<DnclScrub | null>;
}
