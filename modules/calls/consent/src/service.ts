// PostgresConsentService (W2-CONS; design 8, 10.3 recordPreference, 11.2 steps 3 and 4, 11.3
// "Opt-out", L-1, L-2, L-6): the contracts' ConsentService over `core.consents`, `calls.do_not_call`
// and `calls.dncl_scrubs`. Every method runs in the organization's transaction its caller passes, so
// forced row-level security keeps each organization to its own records (L-1: "consent per
// organization"). The service runs as the calls module (`inModule(tx, 'calls')`), which may read
// core.consents; appending a record is a core write, done by `appendConsentRecord` in a nested
// `inModule(tx, 'core')` call in the same transaction.
//
// - Records are append-only and ordered by their own `at`; at the same `at` a withdrawal wins over a
//   grant, and otherwise the order appended (`seq`) decides (contracts Q125; QUESTIONS.md Q1).
// - "Stop calling me" (voice, `any`, withdrawn) puts the number on the do-not-call list in the same
//   transaction, whichever method appends it and from whichever source (11.3; L-2).
// - Every record appended sends `consent.changed` in the same transaction. A refusal sends nothing.
// - A text message's choice is recorded once: the same message recorded again returns the first record
//   and sends nothing (review item 34).
// - The do-not-call list and the scrubs are kept by HMAC under `DO_NOT_CALL_HMAC_KEYS` (keys.ts):
//   lookups try every key, and adding a number again moves it to the newest key (contracts Q162).

import {
  type CallContext,
  CONSENT_BASIS,
  type ConsentChannel,
  ConsentChannelSchema,
  type ConsentPurpose,
  ConsentPurposeSchema,
  type ConsentQuery,
  type ConsentRecord,
  type ConsentRecordInput,
  type ConsentService,
  type ConsentSource,
  ConsentSourceSchema,
  type ConsentStatus,
  ConsentStatusSchema,
  consentPurposesBlocking,
  type DnclScrub,
  DomainError,
  type DoNotCallEntry,
  type DoNotCallInput,
  type E164,
  E164Schema,
  type OrgTransaction,
  type OutboundPurpose,
  OutboundPurposeSchema,
  RETENTION_DEFAULTS,
  type RecordPreferenceInput,
  type RecordPreferenceOutput,
} from '@devresponse/voice-contracts';
import { newId } from '@devresponse/voice-core';
import { type AllTables, inModule } from '@devresponse/voice-db';
import { type RawBuilder, type SqlBool, sql, type Transaction } from 'kysely';
import type { ConsentDeps } from './deps.ts';
import { checkDoNotCallKeys, type DoNotCallKey, digestsOf, type NumberDigest } from './keys.ts';
import { sourceColumns, sourceOf } from './tables.ts';

interface ConsentRow {
  id: string;
  address: string;
  channel: string;
  purpose: string;
  status: string;
  source_module: string;
  source_id: string;
  wording: string;
  in_writing: boolean;
  at: Date;
}

const CONSENT_COLUMNS = [
  'id',
  'address',
  'channel',
  'purpose',
  'status',
  'source_module',
  'source_id',
  'wording',
  'in_writing',
  'at',
] as const;

export interface ConsentServiceOptions {
  deps: ConsentDeps;
  /**
   * The do-not-call HMAC keys, newest first (`DO_NOT_CALL_HMAC_KEYS`, parsed with parseDoNotCallKeys).
   * A function is read on every call, so a test can rotate the keys; the server passes the list.
   */
  keys: readonly DoNotCallKey[] | (() => readonly DoNotCallKey[]);
}

export class PostgresConsentService implements ConsentService {
  readonly #deps: ConsentDeps;
  readonly #keys: () => readonly DoNotCallKey[];

  constructor(options: ConsentServiceOptions) {
    this.#deps = options.deps;
    const keys = options.keys;
    if (typeof keys === 'function') {
      this.#keys = () => checkDoNotCallKeys(keys());
    } else {
      const checked = [...checkDoNotCallKeys(keys)];
      this.#keys = () => checked;
    }
  }

  /** The keys in force now, newest first. */
  get keys(): readonly DoNotCallKey[] {
    return this.#keys();
  }

  async recordFromCall(
    tx: OrgTransaction,
    ctx: CallContext,
    input: RecordPreferenceInput,
  ): Promise<RecordPreferenceOutput> {
    if (ctx.orgId !== tx.orgId) {
      throw new TypeError(
        `the call context is for ${ctx.orgId} but the transaction runs as ${tx.orgId} (contracts Q24)`,
      );
    }
    assertChoice(input.channel, input.purpose, input.status);
    // The interface's order: not_allowed, then not_verified, then invalid_input.
    if (ctx.phone === null) {
      throw new DomainError(
        'not_allowed',
        "The caller's number is withheld, so there is no number to record this for. Ask them to call from their own number.",
      );
    }
    assertE164(ctx.phone);
    if (input.status === 'granted' && ctx.direction === 'outbound') {
      const state = await this.#deps.verification().state(tx, ctx.callId);
      if (!state.subjectConfirmed) {
        throw new DomainError(
          'not_verified',
          'Confirm you are speaking with the person this call is for (verifyCaller with confirm_subject) before recording what they agree to.',
        );
      }
    }
    refuseInvalidChoice(input.purpose, input.status, input.wording);
    const record = await this.#append(tx, {
      phone: ctx.phone,
      channel: input.channel,
      purpose: input.purpose,
      status: input.status,
      source: { kind: 'call', ref: ctx.callId },
      wording: input.wording,
      inWriting: false,
      at: this.#deps.now(),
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
    const now = this.#deps.now();
    const at = input.at ?? now;
    if (!(at instanceof Date) || Number.isNaN(at.getTime())) throw new TypeError('`at` is a valid Date');
    if (at.getTime() > now.getTime()) {
      throw new DomainError('invalid_input', 'A consent is recorded when it was given, never in the future.');
    }
    return this.#append(tx, {
      phone: input.phone,
      channel: input.channel,
      purpose: input.purpose,
      status: input.status,
      source: { kind: input.source.kind, ref: input.source.ref },
      wording: input.wording,
      inWriting: input.source.kind === 'message' || (input.source.kind !== 'call' && input.inWriting === true),
      at: new Date(at.getTime()),
    });
  }

  async status(tx: OrgTransaction, query: ConsentQuery): Promise<ConsentStatus | null> {
    return (await this.#latest(tx, query))?.status ?? null;
  }

  async taskConsent(tx: OrgTransaction, phone: E164, purpose: OutboundPurpose): Promise<ConsentStatus | null> {
    if (!OutboundPurposeSchema.safeParse(purpose).success) throw new TypeError(`not an outbound purpose: ${purpose}`);
    // `any` is folded into every purpose's status, so the task's own purpose and its basis are enough.
    const blocking = consentPurposesBlocking(purpose).filter((blocks): blocks is OutboundPurpose => blocks !== 'any');
    for (const blocks of blocking) {
      if ((await this.status(tx, { phone, channel: 'voice', purpose: blocks })) === 'withdrawn') return 'withdrawn';
    }
    // A callback has no basis: the request in its subject is its basis (11.1), and its own status counts.
    return this.status(tx, { phone, channel: 'voice', purpose: CONSENT_BASIS[purpose] ?? purpose });
  }

  async taskConsentInWriting(tx: OrgTransaction, phone: E164, purpose: OutboundPurpose): Promise<boolean> {
    if ((await this.taskConsent(tx, phone, purpose)) !== 'granted') return false;
    const basis = CONSENT_BASIS[purpose] ?? purpose;
    return (await this.#latest(tx, { phone, channel: 'voice', purpose: basis }))?.inWriting ?? false;
  }

  async optedOut(tx: OrgTransaction, phone: E164): Promise<boolean> {
    assertE164(phone);
    // Per channel: the latest withdrawal for `any`, and the latest grant of any purpose. An opt-out
    // stands while no grant on its channel came strictly after it (11.2 step 3).
    const rows = await calls(tx, (trx) =>
      trx
        .selectFrom('core.consents')
        .select([
          'channel',
          sql<Date | null>`max(at) filter (where purpose = 'any' and status = 'withdrawn')`.as('opted_out_at'),
          sql<Date | null>`max(at) filter (where status = 'granted')`.as('granted_at'),
        ])
        .where('org_id', '=', tx.orgId)
        .where('address', '=', phone)
        .where('channel', 'in', ['voice', 'sms'])
        .groupBy('channel')
        .execute(),
    );
    return rows.some(
      (row) =>
        row.opted_out_at !== null &&
        (row.granted_at === null || new Date(row.granted_at).getTime() <= new Date(row.opted_out_at).getTime()),
    );
  }

  async history(tx: OrgTransaction, phone: E164): Promise<ConsentRecord[]> {
    assertE164(phone);
    const rows = await calls(tx, (trx) =>
      trx
        .selectFrom('core.consents')
        .select(CONSENT_COLUMNS)
        .where('org_id', '=', tx.orgId)
        .where('address', '=', phone)
        .where('channel', 'in', ['voice', 'sms'])
        .orderBy('at', 'asc')
        .orderBy('seq', 'asc')
        .execute(),
    );
    return rows.map((row) => recordOf(row));
  }

  async addDoNotCall(tx: OrgTransaction, input: DoNotCallInput): Promise<DoNotCallEntry> {
    assertE164(input.phone);
    assertSource(input.source);
    return calls(tx, () => this.#putOnDoNotCall(tx, input.phone, input.source));
  }

  async doNotCall(tx: OrgTransaction, phone: E164): Promise<DoNotCallEntry | null> {
    assertE164(phone);
    const now = this.#deps.now();
    const row = await calls(tx, (trx) =>
      trx
        .selectFrom('calls.do_not_call')
        .select(['source_module', 'source_id', 'at', 'expires_at'])
        .where('org_id', '=', tx.orgId)
        .where(anyDigest(this.#digests(phone)))
        .where('expires_at', '>', now)
        .orderBy('at', 'desc')
        .limit(1)
        .executeTakeFirst(),
    );
    if (row === undefined) return null;
    return {
      source: sourceOf(row),
      addedAt: new Date(row.at),
      expiresAt: new Date(row.expires_at),
    };
  }

  async dnclScrub(tx: OrgTransaction, phone: E164): Promise<DnclScrub | null> {
    assertE164(phone);
    const row = await calls(tx, (trx) =>
      trx
        .selectFrom('calls.dncl_scrubs')
        .select(['checked_at', 'result'])
        .where('org_id', '=', tx.orgId)
        .where(anyDigest(this.#digests(phone)))
        .orderBy('checked_at', 'desc')
        .limit(1)
        .executeTakeFirst(),
    );
    return row === undefined ? null : { checkedAt: new Date(row.checked_at), listed: row.result };
  }

  /**
   * Takes the number off the organization's do-not-call list, under whichever key it is stored, and
   * answers whether it was there (`DELETE /v1/do-not-call`; 10.4). Not part of ConsentService: only
   * the organization's own people remove an entry (contracts Q242). The consent records stay, so a
   * "stop calling me" record still makes `optedOut` true until a later grant on that channel.
   */
  async removeDoNotCall(tx: OrgTransaction, phone: E164): Promise<boolean> {
    assertE164(phone);
    const removed = await calls(tx, (trx) =>
      trx
        .deleteFrom('calls.do_not_call')
        .where('org_id', '=', tx.orgId)
        .where(anyDigest(this.#digests(phone)))
        .executeTakeFirst(),
    );
    return Number(removed.numDeletedRows) > 0;
  }

  /**
   * The number's HMAC under every key, newest first. For W5-CAMP's scrubs (a change request then) and
   * this package's tests; never returned by the service's methods.
   */
  digests(phone: E164): NumberDigest[] {
    assertE164(phone);
    return this.#digests(phone);
  }

  #digests(phone: E164): NumberDigest[] {
    return digestsOf(this.#keys(), phone);
  }

  /** The record that decides the status for the query: the latest by `at`, a withdrawal first at the same instant. */
  async #latest(tx: OrgTransaction, query: ConsentQuery): Promise<ConsentRecord | null> {
    assertE164(query.phone);
    if (!ConsentChannelSchema.safeParse(query.channel).success)
      throw new TypeError(`not a consent channel: ${query.channel}`);
    if (!ConsentPurposeSchema.safeParse(query.purpose).success)
      throw new TypeError(`not a consent purpose: ${query.purpose}`);
    const row = await calls(tx, (trx) =>
      trx
        .selectFrom('core.consents')
        .select(CONSENT_COLUMNS)
        .where('org_id', '=', tx.orgId)
        .where('address', '=', query.phone)
        .where('channel', '=', query.channel)
        .where('purpose', 'in', [query.purpose, 'any'])
        .orderBy('at', 'desc')
        .orderBy(sql`status = 'withdrawn'`, 'desc')
        .orderBy('seq', 'asc')
        .limit(1)
        .executeTakeFirst(),
    );
    return row === undefined ? null : recordOf(row);
  }

  /**
   * Appends a record and, for "stop calling me", its do-not-call entry, then sends `consent.changed`,
   * all in the caller's transaction (11.3; L-2): the record as core (appendConsentRecord), the entry and
   * the event as calls.
   */
  async #append(tx: OrgTransaction, fields: Omit<ConsentRecord, 'id'>): Promise<ConsentRecord> {
    const record: ConsentRecord = { id: newId('consent'), ...fields };
    return calls(tx, async (trx) => {
      if (record.source.kind === 'message') {
        // Review item 34: one text says one thing once. A carrier that sends its webhook again (or two
        // deliveries at once) records it once: the same message's same choice returns the record
        // already kept, with no second consent.changed or do-not-call refresh. Calls, the API and
        // imports may repeat a choice under one reference later on (a grant, a withdrawal, a grant
        // again on one call), so only messages are matched. The lock orders deliveries of one message.
        const { source_module, source_id } = sourceColumns(record.source);
        await sql`select pg_advisory_xact_lock(hashtextextended(${`consent:${tx.orgId}:${source_module}:${source_id}`}, 0))`.execute(
          trx,
        );
        const kept = await trx
          .selectFrom('core.consents')
          .select(CONSENT_COLUMNS)
          .where('org_id', '=', tx.orgId)
          .where('source_module', '=', source_module)
          .where('source_id', '=', source_id)
          .where('address', '=', record.phone)
          .where('channel', '=', record.channel)
          .where('purpose', '=', record.purpose)
          .where('status', '=', record.status)
          .orderBy('seq', 'asc')
          .limit(1)
          .executeTakeFirst();
        if (kept !== undefined) return recordOf(kept);
      }
      await appendConsentRecord(tx, record);
      if (record.channel === 'voice' && record.purpose === 'any' && record.status === 'withdrawn') {
        await this.#putOnDoNotCall(tx, record.phone, record.source);
      }
      const contact = await this.#deps.contacts().findByNumber(tx, record.phone);
      await this.#deps.events().emit(tx, {
        type: 'consent.changed',
        data: {
          consent_id: record.id,
          contact_id: contact?.id ?? null,
          channel: record.channel,
          purpose: record.purpose,
          status: record.status,
        },
      });
      return record;
    });
  }

  /**
   * Stores the number under the newest key for 1 calendar year from now, in UTC, with the source,
   * replacing its row under any key, in the caller's transaction (L-2; contracts Q161, Q162). Runs
   * inside the caller's `inModule(tx, 'calls')`.
   */
  async #putOnDoNotCall(tx: OrgTransaction, phone: E164, source: ConsentSource): Promise<DoNotCallEntry> {
    const [current, ...older] = this.#digests(phone);
    if (current === undefined) throw new Error('the do-not-call list always has a key');
    const addedAt = this.#deps.now();
    const expiresAt = addCalendarYears(addedAt, RETENTION_DEFAULTS.DO_NOT_CALL_YEARS);
    await calls(tx, async (trx) => {
      if (older.length > 0) {
        await trx.deleteFrom('calls.do_not_call').where('org_id', '=', tx.orgId).where(anyDigest(older)).execute();
      }
      await trx
        .insertInto('calls.do_not_call')
        .values({
          org_id: tx.orgId,
          e164_hmac: current.hmac,
          key_id: current.kid,
          ...sourceColumns(source),
          at: addedAt,
          expires_at: expiresAt,
        })
        .onConflict((oc) =>
          oc.columns(['org_id', 'e164_hmac']).doUpdateSet({
            key_id: current.kid,
            ...sourceColumns(source),
            at: addedAt,
            expires_at: expiresAt,
          }),
        )
        .execute();
    });
    return { source: { kind: source.kind, ref: source.ref }, addedAt, expiresAt };
  }
}

/** Runs `work` as the calls module, the module this package belongs to. */
function calls<T>(tx: OrgTransaction, work: (trx: Transaction<AllTables>) => Promise<T>): Promise<T> {
  return inModule(tx, 'calls', work);
}

/**
 * Appends one consent record to `core.consents`, as the core module, in the caller's transaction: the
 * one core write of this package (a cross-module call of kind (b)). The record's contact is the
 * organization's contact with the number as a phone identity, when there is one; the proof outlives it
 * (`ON DELETE SET NULL`).
 */
export async function appendConsentRecord(tx: OrgTransaction, record: ConsentRecord): Promise<void> {
  await inModule(tx, 'core', async (trx) => {
    await trx
      .insertInto('core.consents')
      .values({
        id: record.id,
        org_id: tx.orgId,
        contact_id: (eb) =>
          eb
            .selectFrom('core.contact_identities')
            .select('contact_id')
            .where('org_id', '=', tx.orgId)
            .where('kind', '=', 'phone')
            .where('value_norm', '=', record.phone)
            .limit(1),
        address: record.phone,
        channel: record.channel,
        purpose: record.purpose,
        status: record.status,
        ...sourceColumns(record.source),
        wording: record.wording,
        in_writing: record.inWriting,
        at: record.at,
      })
      .execute();
  });
}

/** Matches a row stored under any of the digests: its kid and its HMAC together. */
function anyDigest(digests: readonly NumberDigest[]): RawBuilder<SqlBool> {
  if (digests.length === 0) return sql<SqlBool>`false`;
  return sql<SqlBool>`(key_id, e164_hmac) in (${sql.join(digests.map((digest) => sql`(${digest.kid}, ${digest.hmac})`))})`;
}

function recordOf(row: ConsentRow): ConsentRecord {
  return {
    id: row.id,
    phone: row.address,
    channel: row.channel as ConsentChannel,
    purpose: row.purpose as ConsentPurpose,
    status: row.status as ConsentStatus,
    source: sourceOf(row),
    wording: row.wording,
    inWriting: row.in_writing,
    at: new Date(row.at),
  };
}

/** `years` calendar years after `at`, in UTC (contracts Q64, Q161): never 365 days. */
export function addCalendarYears(at: Date, years: number): Date {
  const later = new Date(at.getTime());
  later.setUTCFullYear(later.getUTCFullYear() + years);
  return later;
}

/** The refusals recordPreference and record share (contracts Q19; L-1, L-6). */
function refuseInvalidChoice(purpose: ConsentPurpose, status: ConsentStatus, wording: string): void {
  if (purpose === 'any' && status === 'granted') {
    throw new DomainError(
      'invalid_input',
      'A grant is always for one purpose: use `any` only to withdraw ("stop calling me").',
    );
  }
  if (typeof wording !== 'string' || wording.trim().length === 0) {
    throw new DomainError('invalid_input', "Give the question and the person's answer, word for word, as the wording.");
  }
}

function assertE164(phone: string): void {
  if (!E164Schema.safeParse(phone).success) throw new TypeError('not an E.164 number');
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
