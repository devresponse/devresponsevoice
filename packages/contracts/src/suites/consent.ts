// The ConsentService contract (W2-CONS; L-1, L-2, L-6; 11.1; 11.2 steps 3 and 4; 11.3 "Opt-out";
// 10.3 recordPreference; QUESTIONS.md Q19, Q125). W2-CONS's service passes it against its test
// database, and so does FakeConsentService. The driver sets the clock and what CallerVerification
// reports for a call, seeds the National DNCL scrubs the interface can't write, and runs every call
// in a transaction it opens as the organization (TransactionDriver). Each test sets the clock first
// and only moves it forward; a record's own `at` orders it, so a test that needs two records at one
// instant or out of append order gives `at` itself. Partial matches use toMatchObject, which
// compares Dates by their time on both runtimes (toolchain/testing README); a nested object or
// array that must match exactly is asserted with toEqual.

import { describe, expect } from '@devresponse/voice-testing';
import type { CallContext, CallId, E164, OrgId } from '../common.ts';
import { RETENTION_DEFAULTS } from '../constants.ts';
import type {
  ConsentQuery,
  ConsentRecord,
  ConsentRecordInput,
  ConsentService,
  ConsentSource,
  DnclScrub,
  DoNotCallEntry,
  DoNotCallInput,
} from '../domains/consent.ts';
import { type DomainErrorCode, isDomainError } from '../domains/errors.ts';
import {
  type ConsentStatus,
  type OutboundPurpose,
  OutboundPurposeSchema,
  type RecordPreferenceInput,
  type RecordPreferenceOutput,
  RecordPreferenceOutputSchema,
} from '../tools.ts';
import {
  type CreateInstance,
  driverMethod,
  type SkipOption,
  type SuiteInstance,
  type TransactionDriver,
  testOrSkip,
} from './instance.ts';

type Awaitable<T> = T | Promise<T>;

/**
 * The suite's optional features (README "Optional features"; SkipOption). Each needs driver methods
 * an implementation may not give; one that can't lists the feature in `skip`.
 * - `contacts`: `seedContact` and `deleteContact`, to show the do-not-call list survives a contact's
 *   deletion (L-2).
 * - `stored-rows`: `doNotCallRows`, to show the list stores no number (8 `do_not_call`).
 * - `key-rotation`: `rotateDoNotCallKey` (20.5 W2-CONS "HMAC key rotation tested").
 */
export type ConsentServiceFeature = 'contacts' | 'stored-rows' | 'key-rotation';

/**
 * What consentServiceContract needs beyond ConsentService, bound to the subject. Required methods set
 * what the service reads and seed what it can't write; optional ones belong to a ConsentServiceFeature,
 * or are a hook a harness may need. Commands may return a promise, which the suite awaits.
 */
export interface ConsentServiceDriver extends TransactionDriver {
  /** Sets the subject's clock to `at`. Each test sets it first, then only moves it forward. */
  setNow(at: Date): unknown;
  /**
   * Makes CallerVerification.state, as the subject reads it, report that verifyCaller(confirm_subject)
   * succeeded on the call (OUT-6, 11.3; QUESTIONS.md Q21).
   */
  confirmSubject(orgId: OrgId, callId: CallId): unknown;
  /** A National DNCL scrub of the number (8 `dncl_scrubs`; L-6), which the interface can't write. */
  seedDnclScrub(orgId: OrgId, phone: E164, scrub: DnclScrub): unknown;
  /**
   * Optional: called once before the suite first uses a call, with its organization, direction and
   * number. A harness over a database writes the `calls` row the subject reads.
   */
  startCall?(ctx: CallContext): unknown;
  /** Feature `contacts`: a contact with the number (8 `contacts`). */
  seedContact?(orgId: OrgId, seed: { phone: E164; name: string }): unknown;
  /** Feature `contacts`: deletes the organization's contact with the number, as `DELETE /v1/contacts/{id}` does (10.4). */
  deleteContact?(orgId: OrgId, phone: E164): unknown;
  /** Feature `stored-rows`: the organization's do-not-call rows exactly as stored (8 `do_not_call`), in any shape. */
  doNotCallRows?(orgId: OrgId): Awaitable<ReadonlyArray<unknown>>;
  /** Feature `key-rotation`: rotates the secret key the do-not-call and scrub HMACs are made with (20.5 W2-CONS). */
  rotateDoNotCallKey?(): unknown;
}

/** How consentServiceContract reaches the service under test, and the features it can't support. */
export interface ConsentServiceContractOptions extends SkipOption<ConsentServiceFeature> {
  /** A fresh service with no records, and its driver, for each test; `dispose` runs after the test. */
  create: CreateInstance<ConsentService, ConsentServiceDriver>;
}

type Instance = SuiteInstance<ConsentService, ConsentServiceDriver>;

// Fixtures -----------------------------------------------------------------------------------------

const ORG_A = 'org_consent_contract_a';
const ORG_B = 'org_consent_contract_b';
const AGENT = 'agt_consent_contract';

/** Monday 7 December 2026, 10:00 in Toronto. */
const NOW = new Date('2026-12-07T15:00:00Z');
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

// Numbers in the range reserved for fiction (555-0100 to 555-0199), never real ones (AGENTS.md).
const JANE = '+15145550141';
const JOHN = '+15145550142';
const PAT = '+15145550143';

const API_SOURCE: ConsentSource = { kind: 'api', ref: 'usr_consent_contract' };
const IMPORT_SOURCE: ConsentSource = { kind: 'import', ref: 'cmp_consent_contract' };

const STOP_CALLING: RecordPreferenceInput = {
  channel: 'voice',
  purpose: 'any',
  status: 'withdrawn',
  wording: 'Caller: "Stop calling me." Agent: "Understood, we will not call you again."',
};

function later(ms: number): Date {
  return new Date(NOW.getTime() + ms);
}

/** `years` calendar years after `at`, in UTC (constants.ts: "code counts years on the calendar"). */
function calendarYearsAfter(at: Date, years: number): Date {
  const after = new Date(at.getTime());
  after.setUTCFullYear(after.getUTCFullYear() + years);
  return after;
}

/** `[purpose, answer]` for every outbound purpose: the answer `answers` gives it, else `otherwise`. */
function everyPurpose(
  answers: Partial<Record<OutboundPurpose, ConsentStatus>>,
  otherwise: ConsentStatus | null = null,
): Array<[OutboundPurpose, ConsentStatus | null]> {
  return OutboundPurposeSchema.options.map((purpose) => [purpose, answers[purpose] ?? otherwise]);
}

/** A record from the API (L-1), with a wording of its own. */
function fromApi(
  phone: E164,
  choice: Pick<ConsentRecordInput, 'channel' | 'purpose' | 'status'>,
  extra: Partial<ConsentRecordInput> = {},
): ConsentRecordInput {
  return {
    phone,
    ...choice,
    source: API_SOURCE,
    wording: `Recorded by staff: ${choice.channel} ${choice.purpose} ${choice.status}, as the customer asked.`,
    ...extra,
  };
}

/** One test's view of the subject: each call in its own transaction as the organization. */
class ConsentSuiteCase {
  readonly driver: ConsentServiceDriver;
  readonly #service: ConsentService;
  /** The calls the startCall hook was called for, by organization and call ID. */
  readonly #calls = new Set<string>();
  #at = NOW.getTime();

  constructor(instance: Instance) {
    this.driver = instance.driver;
    this.#service = instance.subject;
  }

  get now(): Date {
    return new Date(this.#at);
  }

  async setNow(at: Date): Promise<void> {
    if (at.getTime() < this.#at) throw new Error('the suite only moves the clock forward');
    this.#at = at.getTime();
    await this.driver.setNow(new Date(this.#at));
  }

  advance(ms: number): Promise<void> {
    return this.setNow(new Date(this.#at + ms));
  }

  inbound(callId: CallId, phone: E164 | null, orgId: OrgId = ORG_A): CallContext {
    return { orgId, agentId: AGENT, callId, direction: 'inbound', taskId: null, phone, keypad: true };
  }

  outbound(callId: CallId, phone: E164, orgId: OrgId = ORG_A): CallContext {
    return { orgId, agentId: AGENT, callId, direction: 'outbound', taskId: 'task_consent_contract', phone };
  }

  /**
   * recordPreference on the call, with its output checked with the tool's schema (10.3), in a
   * transaction as the call's organization, or as `txOrgId` to give the service a caller's bug (Q24).
   */
  async prefer(
    ctx: CallContext,
    input: RecordPreferenceInput,
    txOrgId: OrgId = ctx.orgId,
  ): Promise<RecordPreferenceOutput> {
    // The startCall hook runs once per call, the first time the suite uses it.
    const key = `${ctx.orgId} ${ctx.callId}`;
    if (!this.#calls.has(key)) {
      this.#calls.add(key);
      await this.driver.startCall?.(ctx);
    }
    const output = await this.driver.inTransaction(txOrgId, (tx) => this.#service.recordFromCall(tx, ctx, input));
    return RecordPreferenceOutputSchema.parse(output);
  }

  record(input: ConsentRecordInput, orgId: OrgId = ORG_A): Promise<ConsentRecord> {
    return this.driver.inTransaction(orgId, (tx) => this.#service.record(tx, input));
  }

  status(query: ConsentQuery, orgId: OrgId = ORG_A): Promise<ConsentStatus | null> {
    return this.driver.inTransaction(orgId, (tx) => this.#service.status(tx, query));
  }

  taskConsent(phone: E164, purpose: OutboundPurpose, orgId: OrgId = ORG_A): Promise<ConsentStatus | null> {
    return this.driver.inTransaction(orgId, (tx) => this.#service.taskConsent(tx, phone, purpose));
  }

  inWriting(phone: E164, purpose: OutboundPurpose, orgId: OrgId = ORG_A): Promise<boolean> {
    return this.driver.inTransaction(orgId, (tx) => this.#service.taskConsentInWriting(tx, phone, purpose));
  }

  /** taskConsent for every purpose, as `[purpose, answer]` pairs, so a failure names the purpose. */
  async taskConsents(phone: E164, orgId: OrgId = ORG_A): Promise<Array<[OutboundPurpose, ConsentStatus | null]>> {
    const answers: Array<[OutboundPurpose, ConsentStatus | null]> = [];
    for (const purpose of OutboundPurposeSchema.options)
      answers.push([purpose, await this.taskConsent(phone, purpose, orgId)]);
    return answers;
  }

  optedOut(phone: E164, orgId: OrgId = ORG_A): Promise<boolean> {
    return this.driver.inTransaction(orgId, (tx) => this.#service.optedOut(tx, phone));
  }

  history(phone: E164, orgId: OrgId = ORG_A): Promise<ConsentRecord[]> {
    return this.driver.inTransaction(orgId, (tx) => this.#service.history(tx, phone));
  }

  addDoNotCall(input: DoNotCallInput, orgId: OrgId = ORG_A): Promise<DoNotCallEntry> {
    return this.driver.inTransaction(orgId, (tx) => this.#service.addDoNotCall(tx, input));
  }

  doNotCall(phone: E164, orgId: OrgId = ORG_A): Promise<DoNotCallEntry | null> {
    return this.driver.inTransaction(orgId, (tx) => this.#service.doNotCall(tx, phone));
  }

  dnclScrub(phone: E164, orgId: OrgId = ORG_A): Promise<DnclScrub | null> {
    return this.driver.inTransaction(orgId, (tx) => this.#service.dnclScrub(tx, phone));
  }
}

export function consentServiceContract(subject: string, options: ConsentServiceContractOptions): void {
  /**
   * One test with a fresh instance, its clock at NOW, disposed of after it; skipped when its feature
   * is in `options.skip`.
   */
  const test = (
    title: string,
    body: (c: ConsentSuiteCase) => Promise<void>,
    feature: ConsentServiceFeature | null = null,
  ): void => {
    testOrSkip(options.skip, feature, title, async () => {
      const instance = await options.create();
      try {
        const c = new ConsentSuiteCase(instance);
        await instance.driver.setNow(NOW);
        await body(c);
      } finally {
        await instance.dispose?.();
      }
    });
  };

  describe(`ConsentService contract: ${subject}`, () => {
    describe('recordFromCall', () => {
      test("recordPreference appends a record for the other party's number, with the call as its source, the wording and now (10.3 recordPreference; L-1)", async (c) => {
        const wording = 'Agent: "May we text you appointment reminders?" Caller: "Yes, please."';
        const output = await c.prefer(c.inbound('call_consent_1', JANE), {
          channel: 'sms',
          purpose: 'reminder',
          status: 'granted',
          wording,
        });
        expect(await c.history(JANE)).toEqual([
          {
            id: output.consent_id,
            phone: JANE,
            channel: 'sms',
            purpose: 'reminder',
            status: 'granted',
            source: { kind: 'call', ref: 'call_consent_1' },
            wording,
            inWriting: false,
            at: NOW,
          },
        ]);
        expect(await c.status({ phone: JANE, channel: 'sms', purpose: 'reminder' })).toBe('granted');
      });

      test('a grant on an outbound call is refused until the callee confirmed who they are on that call: not_verified (OUT-6; 11.3 "Identity")', async (c) => {
        const call = c.outbound('call_consent_2', JANE);
        const grant: RecordPreferenceInput = {
          channel: 'voice',
          purpose: 'survey',
          status: 'granted',
          wording: 'Agent: "May we call you for a short survey after each visit?" Callee: "Sure."',
        };
        expect(await refusal(c.prefer(call, grant))).toBe('not_verified');
        await c.driver.confirmSubject(ORG_A, 'call_consent_elsewhere');
        expect(await refusal(c.prefer(call, grant))).toBe('not_verified');
        expect(await c.history(JANE)).toEqual([]);
        await c.driver.confirmSubject(ORG_A, 'call_consent_2');
        const output = await c.prefer(call, grant);
        expect(await c.history(JANE)).toMatchObject([
          { id: output.consent_id, status: 'granted', source: { kind: 'call', ref: 'call_consent_2' } },
        ]);
        expect(await c.status({ phone: JANE, channel: 'voice', purpose: 'survey' })).toBe('granted');
      });

      test('a withdrawal is recorded at once, also before the callee confirmed who they are (L-2: "honoured during the call"; 11.3)', async (c) => {
        const call = c.outbound('call_consent_3', JANE);
        await c.prefer(call, {
          channel: 'voice',
          purpose: 'selling',
          status: 'withdrawn',
          wording: 'Callee: "I am not interested in offers."',
        });
        expect(await c.status({ phone: JANE, channel: 'voice', purpose: 'selling' })).toBe('withdrawn');
        await c.advance(MINUTE_MS);
        await c.prefer(call, STOP_CALLING);
        expect((await c.history(JANE)).map((record) => [record.purpose, record.status])).toEqual([
          ['selling', 'withdrawn'],
          ['any', 'withdrawn'],
        ]);
        expect(await c.doNotCall(JANE)).not.toBeNull();
      });

      test("recordPreference is refused when the caller's number is withheld: not_allowed, before any other refusal (10.3; ConsentService.recordFromCall)", async (c) => {
        const withheld = c.inbound('call_consent_4', null);
        const grant: RecordPreferenceInput = {
          channel: 'voice',
          purpose: 'reminder',
          status: 'granted',
          wording: 'Agent: "May we call you with reminders?" Caller: "Yes."',
        };
        expect(await refusal(c.prefer(withheld, STOP_CALLING))).toBe('not_allowed');
        expect(await refusal(c.prefer(withheld, grant))).toBe('not_allowed');
        expect(await refusal(c.prefer(withheld, { ...grant, purpose: 'any' }))).toBe('not_allowed');
      });

      test('recordPreference refuses in the order the interface lists, not_verified before invalid_input, and a refusal appends nothing (10.3; ConsentService.recordFromCall)', async (c) => {
        const call = c.outbound('call_consent_16', JANE);
        const anyGrant: RecordPreferenceInput = {
          channel: 'voice',
          purpose: 'any',
          status: 'granted',
          wording: 'Callee: "Call me about anything you like."',
        };
        expect(await refusal(c.prefer(call, anyGrant))).toBe('not_verified');
        await c.driver.confirmSubject(ORG_A, 'call_consent_16');
        expect(await refusal(c.prefer(call, anyGrant))).toBe('invalid_input');
        expect(await c.history(JANE)).toEqual([]);
        expect(await c.status({ phone: JANE, channel: 'voice', purpose: 'reminder' })).toBeNull();
        expect(await c.optedOut(JANE)).toBe(false);
        expect(await c.doNotCall(JANE)).toBeNull();
      });

      test('a grant for purpose any is refused, from a call or any other source: invalid_input (QUESTIONS.md Q19; L-6)', async (c) => {
        expect(
          await refusal(
            c.prefer(c.inbound('call_consent_5', JANE), {
              channel: 'voice',
              purpose: 'any',
              status: 'granted',
              wording: 'Caller: "Call me about anything you like."',
            }),
          ),
        ).toBe('invalid_input');
        expect(await refusal(c.record(fromApi(JANE, { channel: 'sms', purpose: 'any', status: 'granted' })))).toBe(
          'invalid_input',
        );
        expect(await c.history(JANE)).toEqual([]);
      });

      test('"stop calling me" (voice, any, withdrawn) puts the number on the do-not-call list, with the call as its source (11.3 "Opt-out"; L-2)', async (c) => {
        await c.prefer(c.inbound('call_consent_6', JANE), STOP_CALLING);
        expect(await c.doNotCall(JANE)).toEqual({
          source: { kind: 'call', ref: 'call_consent_6' },
          addedAt: NOW,
          expiresAt: calendarYearsAfter(NOW, RETENTION_DEFAULTS.DO_NOT_CALL_YEARS),
        });
        expect(await c.optedOut(JANE)).toBe(true);
      });

      test('a withdrawal on texts, or for one purpose, doesn\'t put the number on the do-not-call list, whichever method appends it (11.3 "Opt-out"; L-2)', async (c) => {
        await c.prefer(c.inbound('call_consent_7', JANE), {
          channel: 'sms',
          purpose: 'any',
          status: 'withdrawn',
          wording: 'Caller: "Stop texting me."',
        });
        await c.prefer(c.inbound('call_consent_8', JOHN), {
          channel: 'voice',
          purpose: 'selling',
          status: 'withdrawn',
          wording: 'Caller: "No sales calls, please."',
        });
        await c.record(fromApi(PAT, { channel: 'sms', purpose: 'any', status: 'withdrawn' }));
        await c.record(fromApi(PAT, { channel: 'voice', purpose: 'survey', status: 'withdrawn' }));
        expect(await c.doNotCall(JANE)).toBeNull();
        expect(await c.doNotCall(JOHN)).toBeNull();
        expect(await c.doNotCall(PAT)).toBeNull();
      });

      test("a call context naming another organization than the transaction is the caller's bug: recordFromCall throws an error that is not a DomainError, and appends nothing in either organization (QUESTIONS.md Q24; CallContext)", async (c) => {
        const elsewhere = c.inbound('call_consent_17', JANE, ORG_B);
        const error = await thrownBy(c.prefer(elsewhere, STOP_CALLING, ORG_A));
        expect(error).not.toBe('answered');
        expect(error).toBeInstanceOf(Error);
        expect(isDomainError(error)).toBe(false);
        for (const orgId of [ORG_A, ORG_B]) {
          expect(await c.history(JANE, orgId)).toEqual([]);
          expect(await c.doNotCall(JANE, orgId)).toBeNull();
          expect(await c.optedOut(JANE, orgId)).toBe(false);
        }
      });
    });

    describe('record', () => {
      test('record appends a record from the API, an import or a message, at the time given or now (L-1: "time, source, wording, call or message")', async (c) => {
        const signedUp = later(-30 * DAY_MS);
        const wording = 'Signed the paper form: "You may call me for satisfaction surveys."';
        const imported = await c.record({
          phone: JANE,
          channel: 'voice',
          purpose: 'survey',
          status: 'granted',
          source: IMPORT_SOURCE,
          wording,
          at: signedUp,
        });
        expect(imported).toEqual({
          id: imported.id,
          phone: JANE,
          channel: 'voice',
          purpose: 'survey',
          status: 'granted',
          source: IMPORT_SOURCE,
          wording,
          inWriting: false,
          at: signedUp,
        });
        const replied = await c.record(
          fromApi(
            JANE,
            { channel: 'sms', purpose: 'reminder', status: 'withdrawn' },
            { source: { kind: 'message', ref: 'msg_consent_contract' } },
          ),
        );
        expect(replied).toMatchObject({
          phone: JANE,
          channel: 'sms',
          purpose: 'reminder',
          status: 'withdrawn',
          at: NOW,
        });
        expect(replied.source).toEqual({ kind: 'message', ref: 'msg_consent_contract' });
        expect(imported.id).not.toBe(replied.id);
        expect(await c.history(JANE)).toEqual([imported, replied]);
      });

      test('record refuses a wording that is empty or only whitespace, or a time in the future: invalid_input, and a refusal appends nothing (L-1; ConsentService.record)', async (c) => {
        const grant = fromApi(JANE, { channel: 'voice', purpose: 'reminder', status: 'granted' });
        // Tabs and line breaks are whitespace too, not only spaces.
        for (const wording of ['   ', ' \t\n ']) {
          expect(await refusal(c.record({ ...grant, wording }))).toBe('invalid_input');
        }
        expect(await refusal(c.record({ ...grant, at: later(MINUTE_MS) }))).toBe('invalid_input');
        const stop = fromApi(JANE, { channel: 'voice', purpose: 'any', status: 'withdrawn' });
        expect(await refusal(c.record({ ...stop, wording: '' }))).toBe('invalid_input');
        expect(await refusal(c.record({ ...stop, at: later(MINUTE_MS) }))).toBe('invalid_input');
        expect(await c.history(JANE)).toEqual([]);
        expect(await c.doNotCall(JANE)).toBeNull();
        expect(await c.optedOut(JANE)).toBe(false);
        expect(await c.record({ ...grant, at: NOW })).toMatchObject({ status: 'granted', at: NOW });
      });

      test("a voice withdrawal for any purpose appended by record also puts the number on the do-not-call list, with that record's source, for 1 year from now (11.3; L-2)", async (c) => {
        const aYear = (from: Date) => calendarYearsAfter(from, RETENTION_DEFAULTS.DO_NOT_CALL_YEARS);
        await c.record(fromApi(JANE, { channel: 'voice', purpose: 'any', status: 'withdrawn' }));
        expect(await c.doNotCall(JANE)).toEqual({ source: API_SOURCE, addedAt: NOW, expiresAt: aYear(NOW) });
        const reply: ConsentSource = { kind: 'message', ref: 'msg_consent_stop' };
        await c.record(fromApi(JOHN, { channel: 'voice', purpose: 'any', status: 'withdrawn' }, { source: reply }));
        expect(await c.doNotCall(JOHN)).toEqual({ source: reply, addedAt: NOW, expiresAt: aYear(NOW) });
        // An import carries when it was said; the list keeps the number 1 year from when it is added.
        await c.advance(MINUTE_MS);
        await c.record(
          fromApi(
            PAT,
            { channel: 'voice', purpose: 'any', status: 'withdrawn' },
            { source: IMPORT_SOURCE, at: later(-400 * DAY_MS) },
          ),
        );
        expect(await c.doNotCall(PAT)).toEqual({ source: IMPORT_SOURCE, addedAt: c.now, expiresAt: aYear(c.now) });
      });

      test('records are append-only: a later record never changes an earlier one (8 consents; L-1)', async (c) => {
        const granted = await c.record(fromApi(JANE, { channel: 'voice', purpose: 'reminder', status: 'granted' }));
        await c.advance(MINUTE_MS);
        const withdrawn = await c.record(fromApi(JANE, { channel: 'voice', purpose: 'reminder', status: 'withdrawn' }));
        await c.advance(MINUTE_MS);
        await c.prefer(c.inbound('call_consent_9', JANE), STOP_CALLING);
        const history = await c.history(JANE);
        expect(history).toHaveLength(3);
        expect(history.slice(0, 2)).toEqual([granted, withdrawn]);
      });
    });

    describe('status', () => {
      test('status is null when nothing is recorded for the number, channel and purpose (11.2 step 4)', async (c) => {
        expect(await c.status({ phone: JANE, channel: 'voice', purpose: 'reminder' })).toBeNull();
        await c.record(fromApi(JOHN, { channel: 'sms', purpose: 'reminder', status: 'granted' }));
        expect(await c.status({ phone: JANE, channel: 'sms', purpose: 'reminder' })).toBeNull();
      });

      test('status is the latest record for the number, channel and purpose (11.2 step 4; L-1)', async (c) => {
        const query: ConsentQuery = { phone: JANE, channel: 'voice', purpose: 'reminder' };
        await c.record(fromApi(JANE, { channel: 'voice', purpose: 'reminder', status: 'granted' }));
        expect(await c.status(query)).toBe('granted');
        await c.advance(MINUTE_MS);
        await c.record(fromApi(JANE, { channel: 'voice', purpose: 'reminder', status: 'withdrawn' }));
        expect(await c.status(query)).toBe('withdrawn');
        await c.advance(MINUTE_MS);
        await c.record(fromApi(JANE, { channel: 'voice', purpose: 'reminder', status: 'granted' }));
        expect(await c.status(query)).toBe('granted');
      });

      test('a grant for one purpose never satisfies another (L-6; L-1: "consent per organization, number and purpose")', async (c) => {
        await c.record(fromApi(JANE, { channel: 'voice', purpose: 'reminder', status: 'granted' }));
        await c.record(fromApi(JANE, { channel: 'voice', purpose: 'confirmation', status: 'granted' }));
        for (const purpose of OutboundPurposeSchema.options) {
          const expected = purpose === 'reminder' || purpose === 'confirmation' ? 'granted' : null;
          expect([purpose, await c.status({ phone: JANE, channel: 'voice', purpose })]).toEqual([purpose, expected]);
        }
      });

      test('consent on one channel doesn\'t count on the other (11.2 step 4: "channel (voice)"; IN-3)', async (c) => {
        await c.record(fromApi(JANE, { channel: 'sms', purpose: 'reminder', status: 'granted' }));
        expect(await c.status({ phone: JANE, channel: 'voice', purpose: 'reminder' })).toBeNull();
        await c.advance(MINUTE_MS);
        await c.record(fromApi(JANE, { channel: 'voice', purpose: 'reminder', status: 'withdrawn' }));
        expect(await c.status({ phone: JANE, channel: 'sms', purpose: 'reminder' })).toBe('granted');
        expect(await c.status({ phone: JANE, channel: 'voice', purpose: 'reminder' })).toBe('withdrawn');
      });

      test('a withdrawal for any purpose covers every purpose, and a later grant restores only its own (QUESTIONS.md Q125; L-2)', async (c) => {
        await c.record(fromApi(JANE, { channel: 'sms', purpose: 'reminder', status: 'granted' }));
        await c.record(fromApi(JANE, { channel: 'sms', purpose: 'survey', status: 'granted' }));
        await c.advance(MINUTE_MS);
        await c.record(fromApi(JANE, { channel: 'sms', purpose: 'any', status: 'withdrawn' }));
        for (const purpose of OutboundPurposeSchema.options) {
          expect([purpose, await c.status({ phone: JANE, channel: 'sms', purpose })]).toEqual([purpose, 'withdrawn']);
        }
        await c.advance(MINUTE_MS);
        await c.record(fromApi(JANE, { channel: 'sms', purpose: 'reminder', status: 'granted' }));
        expect(await c.status({ phone: JANE, channel: 'sms', purpose: 'reminder' })).toBe('granted');
        expect(await c.status({ phone: JANE, channel: 'sms', purpose: 'survey' })).toBe('withdrawn');
        expect(await c.status({ phone: JANE, channel: 'sms', purpose: 'selling' })).toBe('withdrawn');
      });

      test('at the same instant a withdrawal wins over a grant (QUESTIONS.md Q125; L-2)', async (c) => {
        const at = later(-HOUR_MS);
        const grant = { channel: 'voice', purpose: 'survey', status: 'granted' } as const;
        const withdrawal = { channel: 'voice', purpose: 'survey', status: 'withdrawn' } as const;
        await c.record(fromApi(JANE, grant, { at }));
        await c.record(fromApi(JANE, withdrawal, { at }));
        await c.record(fromApi(JOHN, withdrawal, { at }));
        await c.record(fromApi(JOHN, grant, { at }));
        await c.record(fromApi(PAT, { channel: 'sms', purpose: 'any', status: 'withdrawn' }, { at }));
        await c.record(fromApi(PAT, { channel: 'sms', purpose: 'survey', status: 'granted' }, { at }));
        expect(await c.status({ phone: JANE, channel: 'voice', purpose: 'survey' })).toBe('withdrawn');
        expect(await c.status({ phone: JOHN, channel: 'voice', purpose: 'survey' })).toBe('withdrawn');
        expect(await c.status({ phone: PAT, channel: 'sms', purpose: 'survey' })).toBe('withdrawn');
        expect(await c.taskConsent(JANE, 'survey')).toBe('withdrawn');
        expect(await c.taskConsent(JOHN, 'survey')).toBe('withdrawn');
      });

      test('a record\'s own time orders it: an older grant recorded later doesn\'t undo a withdrawal (L-1: "time")', async (c) => {
        await c.prefer(c.inbound('call_consent_10', JANE), {
          channel: 'voice',
          purpose: 'survey',
          status: 'withdrawn',
          wording: 'Caller: "No more surveys, thanks."',
        });
        await c.advance(MINUTE_MS);
        await c.record({
          phone: JANE,
          channel: 'voice',
          purpose: 'survey',
          status: 'granted',
          source: IMPORT_SOURCE,
          wording: 'Ticked "you may call me for surveys" on the sign-up form.',
          at: later(-DAY_MS),
        });
        expect(await c.status({ phone: JANE, channel: 'voice', purpose: 'survey' })).toBe('withdrawn');
        expect(await c.taskConsent(JANE, 'survey')).toBe('withdrawn');
      });
    });

    describe('taskConsentInWriting', () => {
      const selling = { channel: 'voice', purpose: 'selling', status: 'granted' } as const;

      test('a grant said on a call is spoken, never in writing: taskConsent is granted and taskConsentInWriting false (L-6; QUESTIONS.md Q233)', async (c) => {
        expect(await c.inWriting(JANE, 'selling')).toBe(false);
        await c.prefer(c.inbound('call_consent_written_1', JANE), {
          ...selling,
          wording: 'Agent: "May we call you about our offers?" Caller: "Yes."',
        });
        expect(await c.taskConsent(JANE, 'selling')).toBe('granted');
        expect(await c.inWriting(JANE, 'selling')).toBe(false);
        expect((await c.history(JANE)).map((record) => record.inWriting)).toEqual([false]);
      });

      test('a grant in a message is in writing, and one from the API or an import only when the organization attests it (L-6; ConsentRecordInput.inWriting)', async (c) => {
        const typed = await c.record(fromApi(JANE, selling));
        expect(typed.inWriting).toBe(false);
        expect(await c.inWriting(JANE, 'selling')).toBe(false);
        const form = await c.record(fromApi(JOHN, selling, { inWriting: true, source: IMPORT_SOURCE }));
        expect(form.inWriting).toBe(true);
        expect(await c.inWriting(JOHN, 'selling')).toBe(true);
        const reply = await c.record(
          fromApi(PAT, selling, { source: { kind: 'message', ref: 'msg_consent_written' } }),
        );
        expect(reply.inWriting).toBe(true);
        expect(await c.inWriting(PAT, 'selling')).toBe(true);
        // It is another purpose's grant that is in writing, not this one's.
        expect(await c.inWriting(PAT, 'survey')).toBe(false);
      });

      test('the record that gives the grant decides: a later spoken grant replaces a written one, and a withdrawal answers false (ConsentService.taskConsentInWriting)', async (c) => {
        await c.record(fromApi(JANE, selling, { inWriting: true }));
        expect(await c.inWriting(JANE, 'selling')).toBe(true);
        await c.advance(MINUTE_MS);
        await c.prefer(c.inbound('call_consent_written_2', JANE), { ...selling, wording: 'Caller: "Yes, call me."' });
        expect(await c.taskConsent(JANE, 'selling')).toBe('granted');
        expect(await c.inWriting(JANE, 'selling')).toBe(false);
        await c.advance(MINUTE_MS);
        await c.record(fromApi(JANE, selling, { inWriting: true }));
        expect(await c.inWriting(JANE, 'selling')).toBe(true);
        await c.advance(MINUTE_MS);
        await c.record(fromApi(JANE, { channel: 'voice', purpose: 'any', status: 'withdrawn' }));
        expect(await c.inWriting(JANE, 'selling')).toBe(false);
      });

      test('record refuses a call source marked as in writing: invalid_input, and nothing is appended (ConsentService.record)', async (c) => {
        const spoken = fromApi(JANE, selling, {
          inWriting: true,
          source: { kind: 'call', ref: 'call_consent_written_3' },
        });
        expect(await refusal(c.record(spoken))).toBe('invalid_input');
        expect(await c.history(JANE)).toEqual([]);
      });
    });

    describe('taskConsent', () => {
      test('taskConsent is null for every purpose with nothing recorded, and a callback answers its own status (11.1: the request is its basis; ConsentService.taskConsent)', async (c) => {
        expect(await c.taskConsents(JANE)).toEqual(everyPurpose({}));
        await c.record(fromApi(JANE, { channel: 'voice', purpose: 'callback', status: 'granted' }));
        expect(await c.taskConsents(JANE)).toEqual(everyPurpose({ callback: 'granted' }));
        await c.advance(MINUTE_MS);
        await c.record(fromApi(JANE, { channel: 'voice', purpose: 'callback', status: 'withdrawn' }));
        expect(await c.taskConsents(JANE)).toEqual(everyPurpose({ callback: 'withdrawn' }));
      });

      test('the reminder consent captured at booking covers the reminder, confirmation and reschedule calls, and a follow-up, survey or selling grant covers only its own purpose (11.1; CONSENT_BASIS)', async (c) => {
        await c.record(fromApi(JANE, { channel: 'voice', purpose: 'reminder', status: 'granted' }));
        expect(await c.taskConsents(JANE)).toEqual(
          everyPurpose({ reminder: 'granted', confirmation: 'granted', reschedule: 'granted' }),
        );
        await c.record(fromApi(JOHN, { channel: 'voice', purpose: 'follow_up', status: 'granted' }));
        expect(await c.taskConsents(JOHN)).toEqual(everyPurpose({ follow_up: 'granted' }));
        await c.record(fromApi(PAT, { channel: 'voice', purpose: 'survey', status: 'granted' }));
        await c.record(fromApi(PAT, { channel: 'voice', purpose: 'selling', status: 'granted' }));
        expect(await c.taskConsents(PAT)).toEqual(everyPurpose({ survey: 'granted', selling: 'granted' }));
      });

      test('a confirmation or reschedule call stands on the reminder consent: a grant for its own purpose alone is not enough (CONSENT_BASIS)', async (c) => {
        await c.record(fromApi(JANE, { channel: 'voice', purpose: 'confirmation', status: 'granted' }));
        await c.record(fromApi(JANE, { channel: 'voice', purpose: 'reschedule', status: 'granted' }));
        expect(await c.status({ phone: JANE, channel: 'voice', purpose: 'confirmation' })).toBe('granted');
        expect(await c.taskConsents(JANE)).toEqual(everyPurpose({}));
        await c.advance(MINUTE_MS);
        await c.record(fromApi(JANE, { channel: 'voice', purpose: 'reminder', status: 'granted' }));
        expect(await c.taskConsents(JANE)).toEqual(
          everyPurpose({ reminder: 'granted', confirmation: 'granted', reschedule: 'granted' }),
        );
      });

      test("a withdrawal for confirmation or reschedule blocks that call only, even with the reminder consent; a later reminder grant doesn't lift it, a later grant for its own purpose does (consentPurposesBlocking)", async (c) => {
        await c.record(fromApi(JANE, { channel: 'voice', purpose: 'reminder', status: 'granted' }));
        await c.advance(MINUTE_MS);
        await c.record(fromApi(JANE, { channel: 'voice', purpose: 'confirmation', status: 'withdrawn' }));
        expect(await c.taskConsents(JANE)).toEqual(
          everyPurpose({ reminder: 'granted', confirmation: 'withdrawn', reschedule: 'granted' }),
        );
        await c.advance(MINUTE_MS);
        await c.record(fromApi(JANE, { channel: 'voice', purpose: 'reminder', status: 'granted' }));
        expect(await c.taskConsent(JANE, 'confirmation')).toBe('withdrawn');
        await c.advance(MINUTE_MS);
        await c.record(fromApi(JANE, { channel: 'voice', purpose: 'confirmation', status: 'granted' }));
        expect(await c.taskConsents(JANE)).toEqual(
          everyPurpose({ reminder: 'granted', confirmation: 'granted', reschedule: 'granted' }),
        );
        await c.record(fromApi(JOHN, { channel: 'voice', purpose: 'reminder', status: 'granted' }));
        await c.record(fromApi(JOHN, { channel: 'voice', purpose: 'reschedule', status: 'withdrawn' }));
        expect(await c.taskConsents(JOHN)).toEqual(
          everyPurpose({ reminder: 'granted', confirmation: 'granted', reschedule: 'withdrawn' }),
        );
      });

      test('a withdrawal for reminder blocks the reminder, confirmation and reschedule calls that stand on it, also at the same instant as a grant, and a later reminder grant counts again (consentPurposesBlocking)', async (c) => {
        await c.record(fromApi(JANE, { channel: 'voice', purpose: 'reminder', status: 'granted' }));
        await c.record(fromApi(JANE, { channel: 'voice', purpose: 'confirmation', status: 'granted' }));
        await c.record(fromApi(JANE, { channel: 'voice', purpose: 'follow_up', status: 'granted' }));
        await c.advance(MINUTE_MS);
        await c.record(fromApi(JANE, { channel: 'voice', purpose: 'reminder', status: 'withdrawn' }));
        const blocked = everyPurpose({
          reminder: 'withdrawn',
          confirmation: 'withdrawn',
          reschedule: 'withdrawn',
          follow_up: 'granted',
        });
        expect(await c.taskConsents(JANE)).toEqual(blocked);
        await c.advance(MINUTE_MS);
        await c.record(fromApi(JANE, { channel: 'voice', purpose: 'reminder', status: 'granted' }));
        expect(await c.taskConsents(JANE)).toEqual(
          everyPurpose({ reminder: 'granted', confirmation: 'granted', reschedule: 'granted', follow_up: 'granted' }),
        );
        const at = later(-HOUR_MS);
        await c.record(fromApi(JOHN, { channel: 'voice', purpose: 'reminder', status: 'granted' }, { at }));
        await c.record(fromApi(JOHN, { channel: 'voice', purpose: 'reminder', status: 'withdrawn' }, { at }));
        await c.record(fromApi(JOHN, { channel: 'voice', purpose: 'reminder', status: 'granted' }, { at }));
        expect(await c.taskConsents(JOHN)).toEqual(
          everyPurpose({ reminder: 'withdrawn', confirmation: 'withdrawn', reschedule: 'withdrawn' }),
        );
      });

      test('a withdrawal for any purpose blocks every call, a callback too; a later grant restores only the purposes that stand on it alone (QUESTIONS.md Q19; consentPurposesBlocking)', async (c) => {
        for (const purpose of OutboundPurposeSchema.options) {
          await c.record(fromApi(JANE, { channel: 'voice', purpose, status: 'granted' }));
        }
        expect(await c.taskConsents(JANE)).toEqual(everyPurpose({}, 'granted'));
        await c.advance(MINUTE_MS);
        await c.record(fromApi(JANE, { channel: 'voice', purpose: 'any', status: 'withdrawn' }));
        expect(await c.taskConsents(JANE)).toEqual(everyPurpose({}, 'withdrawn'));
        await c.advance(MINUTE_MS);
        await c.record(fromApi(JANE, { channel: 'voice', purpose: 'reminder', status: 'granted' }));
        // The withdrawal for any still stands for confirmation and reschedule themselves.
        expect(await c.taskConsents(JANE)).toEqual(everyPurpose({ reminder: 'granted' }, 'withdrawn'));
      });

      test('taskConsent reads voice records only: text consent never grants or blocks a call (11.2 step 4: "channel (voice)")', async (c) => {
        await c.record(fromApi(JANE, { channel: 'sms', purpose: 'reminder', status: 'granted' }));
        await c.record(fromApi(JANE, { channel: 'sms', purpose: 'callback', status: 'granted' }));
        expect(await c.taskConsents(JANE)).toEqual(everyPurpose({}));
        await c.record(fromApi(JOHN, { channel: 'voice', purpose: 'reminder', status: 'granted' }));
        await c.advance(MINUTE_MS);
        await c.record(fromApi(JOHN, { channel: 'sms', purpose: 'any', status: 'withdrawn' }));
        await c.record(fromApi(JOHN, { channel: 'sms', purpose: 'confirmation', status: 'withdrawn' }));
        expect(await c.taskConsents(JOHN)).toEqual(
          everyPurpose({ reminder: 'granted', confirmation: 'granted', reschedule: 'granted' }),
        );
      });

      test('taskConsent reads only the organization\'s own records (L-1: "consent per organization"; AGENTS.md "Tenant isolation")', async (c) => {
        await c.record(fromApi(JANE, { channel: 'voice', purpose: 'reminder', status: 'granted' }));
        expect(await c.taskConsents(JANE, ORG_B)).toEqual(everyPurpose({}));
        await c.record(fromApi(JANE, { channel: 'voice', purpose: 'any', status: 'withdrawn' }), ORG_B);
        expect(await c.taskConsents(JANE, ORG_B)).toEqual(everyPurpose({}, 'withdrawn'));
        expect(await c.taskConsents(JANE)).toEqual(
          everyPurpose({ reminder: 'granted', confirmation: 'granted', reschedule: 'granted' }),
        );
      });
    });

    describe('optedOut', () => {
      test('optedOut is true after a withdrawal for any purpose on either channel, for that number only (11.2 step 3: "an opt-out on any channel")', async (c) => {
        expect(await c.optedOut(JANE)).toBe(false);
        await c.record(fromApi(JANE, { channel: 'sms', purpose: 'any', status: 'withdrawn' }));
        expect(await c.optedOut(JANE)).toBe(true);
        expect(await c.optedOut(JOHN)).toBe(false);
        await c.prefer(c.inbound('call_consent_11', JOHN), STOP_CALLING);
        expect(await c.optedOut(JOHN)).toBe(true);
        expect(await c.optedOut(PAT)).toBe(false);
      });

      test('a grant recorded on that channel after the opt-out ends it, but not one on the other channel or at the same instant; a new opt-out counts again (11.2 step 3)', async (c) => {
        const optOutAt = later(-HOUR_MS);
        await c.record(fromApi(JANE, { channel: 'sms', purpose: 'any', status: 'withdrawn' }, { at: optOutAt }));
        await c.record(fromApi(JANE, { channel: 'sms', purpose: 'reminder', status: 'granted' }, { at: optOutAt }));
        await c.record(fromApi(JANE, { channel: 'voice', purpose: 'reminder', status: 'granted' }));
        expect(await c.optedOut(JANE)).toBe(true);
        await c.advance(MINUTE_MS);
        await c.record(fromApi(JANE, { channel: 'sms', purpose: 'reminder', status: 'granted' }));
        expect(await c.optedOut(JANE)).toBe(false);
        await c.advance(MINUTE_MS);
        await c.record(fromApi(JANE, { channel: 'sms', purpose: 'any', status: 'withdrawn' }));
        expect(await c.optedOut(JANE)).toBe(true);
      });

      test("a withdrawal for one purpose isn't an opt-out (11.2 step 3)", async (c) => {
        await c.record(fromApi(JANE, { channel: 'voice', purpose: 'selling', status: 'withdrawn' }));
        await c.record(fromApi(JANE, { channel: 'sms', purpose: 'survey', status: 'withdrawn' }));
        expect(await c.optedOut(JANE)).toBe(false);
      });
    });

    describe('history', () => {
      test("history lists every record for the number, oldest first, and no other number's (L-1: the proof)", async (c) => {
        const first = await c.prefer(c.inbound('call_consent_12', JANE), {
          channel: 'sms',
          purpose: 'confirmation',
          status: 'granted',
          wording: 'Agent: "May we text you to confirm bookings?" Caller: "Yes."',
        });
        await c.advance(MINUTE_MS);
        await c.record(fromApi(JOHN, { channel: 'voice', purpose: 'reminder', status: 'granted' }));
        await c.advance(MINUTE_MS);
        const third = await c.record(fromApi(JANE, { channel: 'voice', purpose: 'reminder', status: 'granted' }));
        const history = await c.history(JANE);
        expect(history.map((record) => record.id)).toEqual([first.consent_id, third.id]);
        expect(history.map((record) => record.at)).toEqual([NOW, later(2 * MINUTE_MS)]);
        expect(await c.history(PAT)).toEqual([]);
      });

      test('history orders records by when each was given, an older one appended later too, and records given at the same instant in the order they were appended (L-1: "time"; ConsentService.history)', async (c) => {
        const said = await c.record(fromApi(JANE, { channel: 'voice', purpose: 'survey', status: 'withdrawn' }));
        const signedUp = await c.record(
          fromApi(
            JANE,
            { channel: 'voice', purpose: 'survey', status: 'granted' },
            { source: IMPORT_SOURCE, at: later(-DAY_MS) },
          ),
        );
        const at = later(-HOUR_MS);
        const grantThenWithdrawal = [
          await c.record(fromApi(JANE, { channel: 'sms', purpose: 'reminder', status: 'granted' }, { at })),
          await c.record(fromApi(JANE, { channel: 'sms', purpose: 'reminder', status: 'withdrawn' }, { at })),
        ];
        const withdrawalThenGrant = [
          await c.record(fromApi(JANE, { channel: 'voice', purpose: 'follow_up', status: 'withdrawn' }, { at })),
          await c.record(fromApi(JANE, { channel: 'voice', purpose: 'follow_up', status: 'granted' }, { at })),
        ];
        expect(await c.history(JANE)).toEqual([signedUp, ...grantThenWithdrawal, ...withdrawalThenGrant, said]);
      });
    });

    describe('do-not-call', () => {
      test('addDoNotCall puts the number on the list for 1 year, and no entry shows the number (L-2; 12 "do-not-call entries 1 year regardless"; 8 do_not_call; review item 42)', async (c) => {
        const expected: DoNotCallEntry = {
          source: API_SOURCE,
          addedAt: NOW,
          expiresAt: calendarYearsAfter(NOW, RETENTION_DEFAULTS.DO_NOT_CALL_YEARS),
        };
        const added = await c.addDoNotCall({ phone: JANE, source: API_SOURCE });
        expect(added).toEqual(expected);
        const found = await c.doNotCall(JANE);
        expect(found).toEqual(expected);
        for (const shown of [added, found]) expect(JSON.stringify(shown)).not.toContain(nationalNumber(JANE));
      });

      test('the year is a calendar year counted in UTC, so a clock change between the two dates moves nothing (L-2; QUESTIONS.md Q64; DoNotCallEntry.expiresAt)', async (c) => {
        // Toronto is on standard time on 12 March 2027 and on daylight time on 12 March 2028: counted
        // on its clock, the year would end an hour early, and counted as 365 days, a day early, since
        // 2028 has a 29 February.
        const addedAt = new Date('2027-03-12T12:00:00Z');
        await c.setNow(addedAt);
        expect(await c.addDoNotCall({ phone: JANE, source: API_SOURCE })).toEqual({
          source: API_SOURCE,
          addedAt,
          expiresAt: new Date('2028-03-12T12:00:00Z'),
        });
      });

      test('a number stops counting when its year ends (L-2; 12)', async (c) => {
        const entry = await c.addDoNotCall({ phone: JANE, source: API_SOURCE });
        await c.setNow(new Date(entry.expiresAt.getTime() - 1));
        expect(await c.doNotCall(JANE)).toEqual(entry);
        await c.setNow(entry.expiresAt);
        expect(await c.doNotCall(JANE)).toBeNull();
      });

      test('adding a number again restarts its year and takes the new source (L-2)', async (c) => {
        await c.addDoNotCall({ phone: JANE, source: API_SOURCE });
        await c.advance(200 * DAY_MS);
        const addedAt = c.now;
        const again = await c.addDoNotCall({ phone: JANE, source: IMPORT_SOURCE });
        expect(again).toEqual({
          source: IMPORT_SOURCE,
          addedAt,
          expiresAt: calendarYearsAfter(addedAt, RETENTION_DEFAULTS.DO_NOT_CALL_YEARS),
        });
        await c.setNow(calendarYearsAfter(NOW, RETENTION_DEFAULTS.DO_NOT_CALL_YEARS));
        expect(await c.doNotCall(JANE)).toEqual(again);
      });

      test("doNotCall is null for a number that isn't on the list (L-2)", async (c) => {
        await c.addDoNotCall({ phone: JOHN, source: API_SOURCE });
        expect(await c.doNotCall(JANE)).toBeNull();
      });

      test(
        'the do-not-call list survives deletion of the contact (L-2; 20.5 W2-CONS)',
        async (c) => {
          const seedContact = driverMethod(c.driver, 'seedContact');
          const deleteContact = driverMethod(c.driver, 'deleteContact');
          await seedContact(ORG_A, { phone: JANE, name: 'Jane Doe' });
          await c.prefer(c.inbound('call_consent_13', JANE), STOP_CALLING);
          const entry = await c.doNotCall(JANE);
          expect(entry).not.toBeNull();
          await deleteContact(ORG_A, JANE);
          expect(await c.doNotCall(JANE)).toEqual(entry);
        },
        'contacts',
      );

      test(
        "the list stores the number's HMAC, never the number (8 do_not_call: e164_hmac)",
        async (c) => {
          const doNotCallRows = driverMethod(c.driver, 'doNotCallRows');
          await c.addDoNotCall({ phone: JANE, source: API_SOURCE });
          await c.prefer(c.inbound('call_consent_14', JOHN), STOP_CALLING);
          const rows = await doNotCallRows(ORG_A);
          expect(rows).toHaveLength(2);
          const stored = JSON.stringify(rows);
          for (const phone of [JANE, JOHN]) expect(stored).not.toContain(nationalNumber(phone));
        },
        'stored-rows',
      );

      test(
        'a number on the list, and its scrub, are still found after the HMAC key is rotated, and so is one added after (20.5 W2-CONS "HMAC key rotation tested")',
        async (c) => {
          const rotateDoNotCallKey = driverMethod(c.driver, 'rotateDoNotCallKey');
          const entry = (source: ConsentSource, addedAt: Date): DoNotCallEntry => ({
            source,
            addedAt,
            expiresAt: calendarYearsAfter(addedAt, RETENTION_DEFAULTS.DO_NOT_CALL_YEARS),
          });
          await c.addDoNotCall({ phone: JANE, source: API_SOURCE });
          await c.driver.seedDnclScrub(ORG_A, JANE, { checkedAt: later(-DAY_MS), listed: true });
          await rotateDoNotCallKey();
          expect(await c.doNotCall(JANE)).toEqual(entry(API_SOURCE, NOW));
          expect(await c.dnclScrub(JANE)).toEqual({ checkedAt: later(-DAY_MS), listed: true });
          await c.advance(MINUTE_MS);
          await c.addDoNotCall({ phone: JOHN, source: API_SOURCE });
          expect(await c.doNotCall(JOHN)).toEqual(entry(API_SOURCE, c.now));
          await c.addDoNotCall({ phone: JANE, source: IMPORT_SOURCE });
          expect(await c.doNotCall(JANE)).toEqual(entry(IMPORT_SOURCE, c.now));
        },
        'key-rotation',
      );
    });

    describe('dnclScrub', () => {
      test("dnclScrub answers the number's last National DNCL scrub, or null when it was never scrubbed (L-6; 11.2 step 4)", async (c) => {
        expect(await c.dnclScrub(JANE)).toBeNull();
        await c.driver.seedDnclScrub(ORG_A, JANE, { checkedAt: later(-40 * DAY_MS), listed: false });
        expect(await c.dnclScrub(JANE)).toEqual({ checkedAt: later(-40 * DAY_MS), listed: false });
        await c.driver.seedDnclScrub(ORG_A, JANE, { checkedAt: later(-2 * DAY_MS), listed: true });
        expect(await c.dnclScrub(JANE)).toEqual({ checkedAt: later(-2 * DAY_MS), listed: true });
        expect(await c.dnclScrub(JOHN)).toBeNull();
      });
    });

    test('one organization\'s consents, opt-outs, do-not-call entries and scrubs don\'t count for another (L-1: "consent per organization"; 12; AGENTS.md "Tenant isolation")', async (c) => {
      await c.record(fromApi(JANE, { channel: 'sms', purpose: 'reminder', status: 'granted' }));
      await c.advance(MINUTE_MS);
      await c.prefer(c.inbound('call_consent_15', JANE), STOP_CALLING);
      await c.driver.seedDnclScrub(ORG_A, JANE, { checkedAt: later(-DAY_MS), listed: true });

      expect(await c.history(JANE, ORG_B)).toEqual([]);
      expect(await c.status({ phone: JANE, channel: 'sms', purpose: 'reminder' }, ORG_B)).toBeNull();
      expect(await c.status({ phone: JANE, channel: 'voice', purpose: 'survey' }, ORG_B)).toBeNull();
      expect(await c.optedOut(JANE, ORG_B)).toBe(false);
      expect(await c.doNotCall(JANE, ORG_B)).toBeNull();
      expect(await c.dnclScrub(JANE, ORG_B)).toBeNull();

      await c.addDoNotCall({ phone: JOHN, source: API_SOURCE }, ORG_B);
      await c.record(fromApi(JOHN, { channel: 'voice', purpose: 'selling', status: 'granted' }), ORG_B);
      expect(await c.doNotCall(JOHN)).toBeNull();
      expect(await c.status({ phone: JOHN, channel: 'voice', purpose: 'selling' })).toBeNull();
      expect(await c.history(JOHN)).toEqual([]);
      expect(await c.optedOut(JANE)).toBe(true);
      expect(await c.history(JANE)).toHaveLength(2);
    });
  });
}

/** The number without its country code, as it would show inside anything that stored it. */
function nationalNumber(phone: E164): string {
  return phone.slice(2);
}

/** The DomainError code the work was refused with, or `answered` when it wasn't refused (README rule 6). */
async function refusal(work: Promise<unknown>): Promise<DomainErrorCode | 'answered'> {
  try {
    await work;
  } catch (error) {
    if (isDomainError(error)) return error.code;
    throw error;
  }
  return 'answered';
}

/** Whatever the work threw, or `answered` when it threw nothing. */
async function thrownBy(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
  } catch (error) {
    return error;
  }
  return 'answered';
}
