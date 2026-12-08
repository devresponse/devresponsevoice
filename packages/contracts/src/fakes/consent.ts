// An in-memory ConsentService (W2-CONS; L-1, L-2, L-6; 11.2 steps 3 and 4; 11.3 "Opt-out") for the
// tests of the tool server, the dialer, the task service and every package that reads consent. Its
// records are append-only and kept per organization (`tx.orgId`), so a record, an opt-out, a
// do-not-call entry or a scrub of another organization doesn't count for a transaction (L-1: "consent
// per organization"; 12).
//
// The do-not-call list and the National DNCL scrubs keep an HMAC-SHA-256 of the number, made with
// crypto.subtle under a test key, as `do_not_call.e164_hmac` and `dncl_scrubs.e164_hmac` do (8): never
// the number, and no link to contacts, so deleting a contact changes nothing here (L-2). Deterministic:
// IDs come from a counter (`cns_1`, `cns_2`…), every time from its clock, which is stopped at
// 2026-01-01T00:00:00Z unless one is given, and it purges nothing on its own: `purgeExpired` is the
// nightly job (12).

import { type CallContext, type CallId, type E164, E164Schema, type OrgId, type OrgTransaction } from '../common.ts';
import { RETENTION_DEFAULTS } from '../constants.ts';
import type { CallerVerification } from '../domains/appointments.ts';
import {
  type ConsentQuery,
  type ConsentRecord,
  type ConsentRecordInput,
  type ConsentService,
  type ConsentSource,
  ConsentSourceSchema,
  type DnclScrub,
  type DoNotCallEntry,
  type DoNotCallInput,
} from '../domains/consent.ts';
import { DomainError } from '../domains/errors.ts';
import {
  CONSENT_BASIS,
  type ConsentChannel,
  ConsentChannelSchema,
  type ConsentPurpose,
  ConsentPurposeSchema,
  type ConsentStatus,
  ConsentStatusSchema,
  consentPurposesBlocking,
  type OutboundPurpose,
  OutboundPurposeSchema,
  type RecordPreferenceInput,
  type RecordPreferenceOutput,
} from '../tools.ts';

/** What FakeConsentService takes. */
export interface FakeConsentServiceOptions {
  /**
   * Stamps records (their default `at`), do-not-call entries and their expiry. Default: stopped at
   * 2026-01-01T00:00:00Z, so runs are deterministic; a test that lets time pass gives a clock it can move.
   */
  now?: () => Date;
  /**
   * What a call has verified (CallerVerification.state; OUT-6, 11.3), read before a grant on an
   * outbound call: any implementation, such as W1-APPT's FakeCallerVerification. Default: the fake's
   * own record, which `confirmSubject` sets.
   */
  verification?: Pick<CallerVerification, 'state'>;
  /**
   * The key the do-not-call and scrub HMACs are made with first (8 `do_not_call`: "HMAC-SHA-256 with
   * a secret key"). A test value, never a real secret. Default: a fixed test key.
   */
  doNotCallKey?: string;
}

/**
 * A do-not-call entry as the fake stores it (8 `do_not_call`: e164_hmac, source, at, expires_at; no
 * link to contacts): the number's HMAC and never the number (L-2).
 */
export interface FakeDoNotCallRow {
  /** HMAC-SHA-256 of the E.164 number, as lowercase hex, under key `keyVersion` (8 `e164_hmac`). */
  e164Hmac: string;
  /** The key that made it: 1 for the key the fake was made with, one more for each rotateDoNotCallKey. */
  keyVersion: number;
  source: ConsentSource;
  /** When the number was last added (8 `do_not_call.at`). */
  addedAt: Date;
  /** `addedAt` plus RETENTION_DEFAULTS.DO_NOT_CALL_YEARS calendar years, in UTC (L-2; 12). */
  expiresAt: Date;
}

/** A scrub as the fake stores it (8 `dncl_scrubs`: e164_hmac, checked_at, result). */
interface ScrubRow extends DnclScrub {
  e164Hmac: string;
  keyVersion: number;
}

/** One organization's records (12: everything is per organization). */
interface OrgConsents {
  /** In the order appended; never changed (8 `consents`, append-only). */
  records: ConsentRecord[];
  /** Keyed by `rowKey`: at most one entry per number, under the key that made it. */
  doNotCall: Map<string, FakeDoNotCallRow>;
  scrubs: ScrubRow[];
  /** Calls whose subject the fake's own record says was confirmed (confirmSubject). */
  confirmed: Set<CallId>;
}

/** The number's HMAC under one key version. */
interface Digest {
  keyVersion: number;
  e164Hmac: string;
}

type HmacKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

const utf8 = new TextEncoder();
/** The default clock's time: it never moves. */
const FAKE_CONSENT_EPOCH_MS = Date.UTC(2026, 0, 1);
const DEFAULT_KEY = 'fake-do-not-call-key-for-tests';
const CHANNELS: readonly ConsentChannel[] = ConsentChannelSchema.options;

/**
 * ConsentService in memory (W2-CONS).
 *
 * - recordFromCall appends a record for `ctx.phone`, with the call as its source and now as its time.
 *   It refuses in the order the interface lists: `not_allowed` (a withheld number), then
 *   `not_verified` (a grant on an outbound call whose subject isn't confirmed: the `verification`
 *   option's state, else `confirmSubject`), then `invalid_input` (purpose `any` with `granted`, or a
 *   wording that is empty or only whitespace, which the tool's schema refuses first). Withdrawals are
 *   recorded at once, before identity too (L-2). A refusal appends nothing.
 * - record refuses `invalid_input` for `any` with `granted`, a wording that is empty or only
 *   whitespace, or an `at` after now.
 * - Whichever method appends voice, `any`, withdrawn ("stop calling me") also puts the number on the
 *   do-not-call list with the record's source, for 3 years from now (not from the record's `at`), in
 *   the same step (11.3; L-2).
 * - A record is in writing when its source is `message`, or `api` or `import` with `inWriting` true,
 *   and never when its source is `call`; taskConsentInWriting answers for the record that gives
 *   taskConsent's grant (QUESTIONS.md Q233).
 * - A record's own `at` orders it: status takes the latest by `at`, with a withdrawal winning at the
 *   same instant; taskConsent reads status for the task's purpose and its basis (CONSENT_BASIS) on
 *   voice; optedOut looks for a grant after the latest `any` withdrawal on each channel; history lists
 *   by `at`, in append order at the same instant.
 * - The do-not-call list and scrubs are found by the number's HMAC under every key version, newest
 *   first; adding a number again restarts its 3 years and stores it under the current key, the fake's
 *   choice where ConsentService leaves the key open. Years are calendar years in UTC
 *   (DoNotCallEntry.expiresAt), and 29 February plus 3 years is 1 March, the fake's choice where the
 *   interface doesn't say (QUESTIONS.md Q161).
 *
 * In-process inputs that break their own types (a number that isn't E.164, an unknown channel, a
 * malformed source) and a call context naming another organization than the transaction are a
 * caller's bug, and throw a TypeError (QUESTIONS.md Q24).
 *
 * Test controls: `confirmSubject`, `seedDnclScrub`, `rotateDoNotCallKey`, `purgeExpired`, `recordsOf`,
 * `doNotCallRowsOf`.
 */
export class FakeConsentService implements ConsentService {
  readonly #now: () => Date;
  readonly #verification: Pick<CallerVerification, 'state'> | null;
  /** Every key ever used, oldest first: version n is `#keys[n - 1]`. */
  readonly #keys: string[] = [];
  readonly #imported = new Map<number, Promise<HmacKey>>();
  #nextId = 1;
  readonly #byOrg = new Map<OrgId, OrgConsents>();

  constructor(options: FakeConsentServiceOptions = {}) {
    this.#now = options.now ?? (() => new Date(FAKE_CONSENT_EPOCH_MS));
    this.#verification = options.verification ?? null;
    this.#keys.push(checkedKey(options.doNotCallKey ?? DEFAULT_KEY));
  }

  async recordFromCall(
    tx: OrgTransaction,
    ctx: CallContext,
    input: RecordPreferenceInput,
  ): Promise<RecordPreferenceOutput> {
    assertContextInTransaction(tx, ctx);
    assertChoice(input.channel, input.purpose, input.status);
    // The interface's order: not_allowed, then not_verified, then invalid_input.
    if (ctx.phone === null) {
      throw new DomainError(
        'not_allowed',
        "The caller's number is withheld, so there is no number to record this for. Ask them to call from their own number.",
      );
    }
    if (input.status === 'granted' && ctx.direction === 'outbound' && !(await this.#subjectConfirmed(tx, ctx.callId))) {
      throw new DomainError(
        'not_verified',
        'Confirm you are speaking with the person this call is for (verifyCaller with confirm_subject) before recording what they agree to.',
      );
    }
    refuseInvalidChoice(input.purpose, input.status, input.wording);
    const record = await this.#append(tx.orgId, {
      phone: ctx.phone,
      channel: input.channel,
      purpose: input.purpose,
      status: input.status,
      source: { kind: 'call', ref: ctx.callId },
      wording: input.wording,
      inWriting: false,
      at: this.#now(),
    });
    return { consent_id: record.id };
  }

  async record(tx: OrgTransaction, input: ConsentRecordInput): Promise<ConsentRecord> {
    assertE164(input.phone);
    assertSource(input.source);
    assertChoice(input.channel, input.purpose, input.status);
    refuseInvalidChoice(input.purpose, input.status, input.wording);
    if (input.inWriting === true && input.source.kind === 'call') {
      throw new DomainError(
        'invalid_input',
        'What a person says on a call is spoken, so it is never recorded as given in writing.',
      );
    }
    const now = this.#now();
    const at = input.at ?? now;
    if (!(at instanceof Date) || Number.isNaN(at.getTime())) throw new TypeError('`at` is a valid Date');
    if (at.getTime() > now.getTime()) {
      throw new DomainError('invalid_input', 'A consent is recorded when it was given, never in the future.');
    }
    return this.#append(tx.orgId, {
      phone: input.phone,
      channel: input.channel,
      purpose: input.purpose,
      status: input.status,
      source: structuredClone(input.source),
      wording: input.wording,
      inWriting: input.source.kind === 'message' || (input.source.kind !== 'call' && input.inWriting === true),
      at: new Date(at.getTime()),
    });
  }

  async status(tx: OrgTransaction, query: ConsentQuery): Promise<ConsentStatus | null> {
    return this.#latestStatus(tx.orgId, query);
  }

  async taskConsentInWriting(tx: OrgTransaction, phone: E164, purpose: OutboundPurpose): Promise<boolean> {
    if ((await this.taskConsent(tx, phone, purpose)) !== 'granted') return false;
    const basis = CONSENT_BASIS[purpose] ?? purpose;
    return this.#latest(tx.orgId, { phone, channel: 'voice', purpose: basis })?.inWriting ?? false;
  }

  async taskConsent(tx: OrgTransaction, phone: E164, purpose: OutboundPurpose): Promise<ConsentStatus | null> {
    if (!OutboundPurposeSchema.safeParse(purpose).success) throw new TypeError(`not an outbound purpose: ${purpose}`);
    const statusFor = (asked: OutboundPurpose) =>
      this.#latestStatus(tx.orgId, { phone, channel: 'voice', purpose: asked });
    // `any` is folded into every purpose's status, so the task's own purpose and its basis are enough.
    const blocking = consentPurposesBlocking(purpose).filter((blocks): blocks is OutboundPurpose => blocks !== 'any');
    if (blocking.some((blocks) => statusFor(blocks) === 'withdrawn')) return 'withdrawn';
    // A callback has no basis: the request in its subject is its basis (11.1), and its own status counts.
    return statusFor(CONSENT_BASIS[purpose] ?? purpose);
  }

  async optedOut(tx: OrgTransaction, phone: E164): Promise<boolean> {
    const records = (this.#byOrg.get(tx.orgId)?.records ?? []).filter((record) => record.phone === phone);
    return CHANNELS.some((channel) => {
      const onChannel = records.filter((record) => record.channel === channel);
      let optOut: ConsentRecord | null = null;
      for (const record of onChannel) {
        if (record.purpose !== 'any' || record.status !== 'withdrawn') continue;
        if (optOut === null || record.at.getTime() > optOut.at.getTime()) optOut = record;
      }
      if (optOut === null) return false;
      const since = optOut.at.getTime();
      return !onChannel.some((record) => record.status === 'granted' && record.at.getTime() > since);
    });
  }

  async history(tx: OrgTransaction, phone: E164): Promise<ConsentRecord[]> {
    const records = (this.#byOrg.get(tx.orgId)?.records ?? []).filter((record) => record.phone === phone);
    // Array.prototype.sort is stable, so records at the same instant stay in the order appended.
    return records.sort((a, b) => a.at.getTime() - b.at.getTime()).map((record) => structuredClone(record));
  }

  async addDoNotCall(tx: OrgTransaction, input: DoNotCallInput): Promise<DoNotCallEntry> {
    assertE164(input.phone);
    assertSource(input.source);
    const digests = await this.#digests(input.phone);
    return entryOf(this.#putOnDoNotCall(this.#org(tx.orgId), digests, structuredClone(input.source)));
  }

  async doNotCall(tx: OrgTransaction, phone: E164): Promise<DoNotCallEntry | null> {
    const row = this.#doNotCallRow(this.#byOrg.get(tx.orgId), await this.#digests(phone));
    if (row === null || this.#now().getTime() >= row.expiresAt.getTime()) return null;
    return entryOf(row);
  }

  async dnclScrub(tx: OrgTransaction, phone: E164): Promise<DnclScrub | null> {
    const digests = await this.#digests(phone);
    let last: ScrubRow | null = null;
    for (const scrub of this.#byOrg.get(tx.orgId)?.scrubs ?? []) {
      if (!digests.some((digest) => sameDigest(digest, scrub))) continue;
      if (last === null || scrub.checkedAt.getTime() >= last.checkedAt.getTime()) last = scrub;
    }
    return last === null ? null : { checkedAt: new Date(last.checkedAt.getTime()), listed: last.listed };
  }

  /**
   * Test control: records that verifyCaller(confirm_subject) succeeded on the call (OUT-6, 11.3), so
   * a grant on it is recorded. Used only when the fake was made without a `verification` option.
   */
  confirmSubject(orgId: OrgId, callId: CallId): void {
    if (this.#verification !== null) {
      throw new Error(
        'this fake reads CallerVerification.state from its `verification` option; confirm the call there',
      );
    }
    this.#org(orgId).confirmed.add(callId);
  }

  /**
   * Test control: a National DNCL scrub of the number (8 `dncl_scrubs`; L-6), which the interface
   * can't write, stored under the number's HMAC like the list.
   */
  async seedDnclScrub(orgId: OrgId, phone: E164, scrub: DnclScrub): Promise<void> {
    assertE164(phone);
    if (!(scrub.checkedAt instanceof Date) || Number.isNaN(scrub.checkedAt.getTime())) {
      throw new TypeError('`checkedAt` is a valid Date');
    }
    const [current] = await this.#digests(phone);
    if (current === undefined) throw new Error('the fake always has a key');
    this.#org(orgId).scrubs.push({ ...current, checkedAt: new Date(scrub.checkedAt.getTime()), listed: scrub.listed });
  }

  /**
   * Test control: makes `key` the key new HMACs are made with, as the operator rotates the secret
   * (20.5 W2-CONS "HMAC key rotation tested"), and answers its version. Older keys stay for lookups,
   * so every entry and scrub stored before is still found; a number moves to the new key when it is
   * added again.
   */
  rotateDoNotCallKey(key: string): number {
    this.#keys.push(checkedKey(key));
    return this.#keys.length;
  }

  /**
   * Test control: the nightly purge (12 "A nightly job purges what has expired"): removes every
   * do-not-call entry whose 3 years have ended by the clock, and answers how many it removed.
   */
  purgeExpired(): number {
    const now = this.#now().getTime();
    let removed = 0;
    for (const org of this.#byOrg.values()) {
      for (const [key, row] of org.doNotCall) {
        if (now < row.expiresAt.getTime()) continue;
        org.doNotCall.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  /** Test control: every record of the organization, in the order appended. Copies. */
  recordsOf(orgId: OrgId): ConsentRecord[] {
    return (this.#byOrg.get(orgId)?.records ?? []).map((record) => structuredClone(record));
  }

  /** Test control: the organization's do-not-call list as stored (8 `do_not_call`), expired entries included until purged. Copies. */
  doNotCallRowsOf(orgId: OrgId): FakeDoNotCallRow[] {
    return [...(this.#byOrg.get(orgId)?.doNotCall.values() ?? [])].map((row) => structuredClone(row));
  }

  /**
   * The status of the latest of the number's records on the channel whose purpose is the one asked or
   * `any` (status, taskConsent): latest by `at`, a withdrawal winning at the same instant; null when none.
   */
  #latestStatus(orgId: OrgId, query: ConsentQuery): ConsentStatus | null {
    return this.#latest(orgId, query)?.status ?? null;
  }

  /** The record that decides the status for the query: the latest by `at`, a withdrawal first at the same instant. */
  #latest(orgId: OrgId, query: ConsentQuery): ConsentRecord | null {
    let latest: ConsentRecord | null = null;
    for (const record of this.#byOrg.get(orgId)?.records ?? []) {
      if (record.phone !== query.phone || record.channel !== query.channel) continue;
      if (record.purpose !== query.purpose && record.purpose !== 'any') continue;
      if (latest === null || isLater(record, latest)) latest = record;
    }
    return latest;
  }

  /** Appends a record, and puts "stop calling me" on the do-not-call list in the same step (11.3; L-2). */
  async #append(orgId: OrgId, fields: Omit<ConsentRecord, 'id'>): Promise<ConsentRecord> {
    const stopCalling = fields.channel === 'voice' && fields.purpose === 'any' && fields.status === 'withdrawn';
    // Hash before changing anything, so the record and its do-not-call entry are written together.
    const digests = stopCalling ? await this.#digests(fields.phone) : [];
    const org = this.#org(orgId);
    const record: ConsentRecord = { id: `cns_${this.#nextId}`, ...fields };
    this.#nextId += 1;
    org.records.push(record);
    if (stopCalling) this.#putOnDoNotCall(org, digests, structuredClone(record.source));
    return structuredClone(record);
  }

  /** Stores the number under the current key for 3 years from now, replacing its entry under any key (L-2). */
  #putOnDoNotCall(org: OrgConsents, digests: readonly Digest[], source: ConsentSource): FakeDoNotCallRow {
    const [current] = digests;
    if (current === undefined) throw new Error('the fake always has a key');
    for (const digest of digests) org.doNotCall.delete(rowKey(digest));
    const addedAt = this.#now();
    const row: FakeDoNotCallRow = {
      ...current,
      source,
      addedAt: new Date(addedAt.getTime()),
      expiresAt: addCalendarYears(addedAt, RETENTION_DEFAULTS.DO_NOT_CALL_YEARS),
    };
    org.doNotCall.set(rowKey(current), row);
    return row;
  }

  #doNotCallRow(org: OrgConsents | undefined, digests: readonly Digest[]): FakeDoNotCallRow | null {
    if (org === undefined) return null;
    for (const digest of digests) {
      const row = org.doNotCall.get(rowKey(digest));
      if (row !== undefined) return row;
    }
    return null;
  }

  async #subjectConfirmed(tx: OrgTransaction, callId: CallId): Promise<boolean> {
    if (this.#verification !== null) return (await this.#verification.state(tx, callId)).subjectConfirmed;
    return this.#byOrg.get(tx.orgId)?.confirmed.has(callId) ?? false;
  }

  /** The number's HMAC under every key, the current key first. */
  async #digests(phone: E164): Promise<Digest[]> {
    const digests: Digest[] = [];
    for (let keyVersion = this.#keys.length; keyVersion >= 1; keyVersion -= 1) {
      const key = await this.#importedKey(keyVersion);
      const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, utf8.encode(phone)));
      digests.push({ keyVersion, e164Hmac: Array.from(mac, (byte) => byte.toString(16).padStart(2, '0')).join('') });
    }
    return digests;
  }

  #importedKey(keyVersion: number): Promise<HmacKey> {
    let key = this.#imported.get(keyVersion);
    if (key === undefined) {
      const secret = this.#keys[keyVersion - 1];
      if (secret === undefined) throw new Error(`no key version ${keyVersion}`);
      key = crypto.subtle.importKey('raw', utf8.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      this.#imported.set(keyVersion, key);
    }
    return key;
  }

  #org(orgId: OrgId): OrgConsents {
    let org = this.#byOrg.get(orgId);
    if (org === undefined) {
      org = { records: [], doNotCall: new Map(), scrubs: [], confirmed: new Set() };
      this.#byOrg.set(orgId, org);
    }
    return org;
  }
}

/**
 * Whether `record` is later than `latest` for status (11.2 step 4): a later `at`, or the same `at`
 * and a withdrawal over a grant (QUESTIONS.md Q125: a withdrawal wins at the same instant).
 */
function isLater(record: ConsentRecord, latest: ConsentRecord): boolean {
  const difference = record.at.getTime() - latest.at.getTime();
  if (difference !== 0) return difference > 0;
  return record.status === 'withdrawn' && latest.status === 'granted';
}

/** The refusals recordPreference and record share (QUESTIONS.md Q19; L-1, L-6). */
function refuseInvalidChoice(purpose: ConsentPurpose, status: ConsentStatus, wording: string): void {
  if (purpose === 'any' && status === 'granted') {
    throw new DomainError(
      'invalid_input',
      'A grant is always for one purpose: use `any` only to withdraw ("stop calling me").',
    );
  }
  if (wording.trim().length === 0) {
    throw new DomainError('invalid_input', "Give the question and the person's answer, word for word, as the wording.");
  }
}

/** The entry as the service shows it: never the number nor its HMAC (L-2; 8 `do_not_call`). */
function entryOf(row: FakeDoNotCallRow): DoNotCallEntry {
  return {
    source: structuredClone(row.source),
    addedAt: new Date(row.addedAt.getTime()),
    expiresAt: new Date(row.expiresAt.getTime()),
  };
}

/** `years` calendar years after `at`, in UTC (constants.ts: "code counts years on the calendar"). */
function addCalendarYears(at: Date, years: number): Date {
  const later = new Date(at.getTime());
  later.setUTCFullYear(later.getUTCFullYear() + years);
  return later;
}

function rowKey(digest: Digest): string {
  return `${digest.keyVersion}:${digest.e164Hmac}`;
}

function sameDigest(a: Digest, b: Digest): boolean {
  return a.keyVersion === b.keyVersion && a.e164Hmac === b.e164Hmac;
}

function checkedKey(key: string): string {
  if (key.length === 0) throw new TypeError('the do-not-call HMAC key is not empty');
  return key;
}

function assertE164(phone: string): void {
  if (!E164Schema.safeParse(phone).success) throw new TypeError(`not an E.164 number: ${phone}`);
}

function assertSource(source: ConsentSource): void {
  if (!ConsentSourceSchema.safeParse(source).success) {
    throw new TypeError('a source is { kind: call | message | api | import, ref: an ID } (L-1)');
  }
}

function assertChoice(channel: ConsentChannel, purpose: ConsentPurpose, status: ConsentStatus): void {
  if (!ConsentChannelSchema.safeParse(channel).success) throw new TypeError(`not a consent channel: ${channel}`);
  if (!ConsentPurposeSchema.safeParse(purpose).success) throw new TypeError(`not a consent purpose: ${purpose}`);
  if (!ConsentStatusSchema.safeParse(status).success) throw new TypeError(`not a consent status: ${status}`);
}

/** The call context and the transaction name one organization (QUESTIONS.md Q24). */
function assertContextInTransaction(tx: OrgTransaction, ctx: CallContext): void {
  if (ctx.orgId !== tx.orgId) {
    throw new TypeError(`the call context is for ${ctx.orgId} but the transaction runs as ${tx.orgId} (Q24)`);
  }
}
