// FakeConsentService against its own contract suite (W2-CONS; L-1, L-2, L-6; 11.2 steps 3 and 4; 11.3
// "Opt-out"; 10.3 recordPreference), and the fake's own behaviour: IDs from a counter and times from its
// clock, stopped unless one is given, the tool output checked with its schema, its CallerVerification
// option, the HMAC stand-in and its key rotation, the nightly purge, calendar years, and the inputs it
// refuses as a caller's bug.

import { describe, expect, it } from '@devresponse/voice-testing';
import type { CallContext, CallId, E164, OrgId } from '../src/common.ts';
import type { CallVerificationState } from '../src/domains/appointments.ts';
import type { ConsentSource } from '../src/domains/consent.ts';
import { type DomainErrorCode, isDomainError } from '../src/domains/errors.ts';
import { FakeConsentService } from '../src/fakes/consent.ts';
import { fakeOrgTransaction } from '../src/fakes/org-transaction.ts';
import { type ConsentServiceDriver, consentServiceContract } from '../src/suites/consent.ts';
import { type RecordPreferenceInput, RecordPreferenceOutputSchema } from '../src/tools.ts';

/** A clock a test sets or moves by hand. */
class ManualClock {
  #ms = Date.parse('2026-12-04T15:00:00Z');
  readonly now = (): Date => new Date(this.#ms);

  set(at: Date): void {
    this.#ms = at.getTime();
  }

  advance(ms: number): void {
    this.#ms += ms;
  }
}

consentServiceContract('FakeConsentService', {
  create: () => {
    const clock = new ManualClock();
    const consent = new FakeConsentService({ now: clock.now });
    let rotations = 0;
    const driver: ConsentServiceDriver = {
      inTransaction: (orgId, work) => work(fakeOrgTransaction(orgId)),
      setNow: (at) => clock.set(at),
      confirmSubject: (orgId, callId) => consent.confirmSubject(orgId, callId),
      seedDnclScrub: (orgId, phone, scrub) => consent.seedDnclScrub(orgId, phone, scrub),
      // The fake keeps nothing per contact (8 `do_not_call`: "no link to contacts"), so a contact's
      // creation and deletion change nothing in it.
      seedContact: () => undefined,
      deleteContact: () => undefined,
      doNotCallRows: (orgId) => consent.doNotCallRowsOf(orgId),
      rotateDoNotCallKey: () => {
        rotations += 1;
        consent.rotateDoNotCallKey(`fake-rotated-key-${rotations}`);
      },
    };
    return { subject: consent, driver };
  },
});

// The fake's own behaviour and test controls ------------------------------------------------------------

const ORG = 'org_a';
const OTHER_ORG = 'org_b';
const JANE: E164 = '+15145550161';
const JOHN: E164 = '+15145550162';
const API: ConsentSource = { kind: 'api', ref: 'usr_1' };
const STOP_CALLING: RecordPreferenceInput = {
  channel: 'voice',
  purpose: 'any',
  status: 'withdrawn',
  wording: 'Caller: "Stop calling me."',
};
const DAY_MS = 86_400_000;

function inbound(callId: CallId, phone: E164 | null = JANE, orgId: OrgId = ORG): CallContext {
  return { orgId, agentId: 'agt_1', callId, direction: 'inbound', taskId: null, phone, keypad: true };
}

function outbound(callId: CallId, phone: E164 = JANE, orgId: OrgId = ORG): CallContext {
  return { orgId, agentId: 'agt_1', callId, direction: 'outbound', taskId: 'task_1', phone };
}

/** The DomainError code the work was refused with, or `answered` when it wasn't refused. */
async function refusal(work: Promise<unknown>): Promise<DomainErrorCode | 'answered'> {
  try {
    await work;
  } catch (error) {
    if (isDomainError(error)) return error.code;
    throw error;
  }
  return 'answered';
}

/** HMAC-SHA-256 of the number under `key`, as lowercase hex: what `do_not_call.e164_hmac` holds (8). */
async function hmacHex(key: string, phone: E164): Promise<string> {
  const utf8 = new TextEncoder();
  const imported = await crypto.subtle.importKey('raw', utf8.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', imported, utf8.encode(phone)));
  return Array.from(mac, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

describe('FakeConsentService', () => {
  it('gives consent IDs from a counter and stamps records with its clock', async () => {
    const clock = new ManualClock();
    const consent = new FakeConsentService({ now: clock.now });
    const tx = fakeOrgTransaction(ORG);
    const first = await consent.recordFromCall(tx, inbound('call_1'), STOP_CALLING);
    clock.advance(5_000);
    const second = await consent.record(tx, {
      phone: JOHN,
      channel: 'sms',
      purpose: 'reminder',
      status: 'granted',
      source: API,
      wording: 'Asked by email to get reminders by text.',
    });
    expect([first.consent_id, second.id]).toEqual(['cns_1', 'cns_2']);
    expect(consent.recordsOf(ORG).map((record) => record.at.toISOString())).toEqual([
      '2026-12-04T15:00:00.000Z',
      '2026-12-04T15:00:05.000Z',
    ]);
  });

  it('runs by default on a clock stopped at 2026-01-01, so records and do-not-call entries get the same times on every run (README "Fakes")', async () => {
    const consent = new FakeConsentService();
    const tx = fakeOrgTransaction(ORG);
    await consent.recordFromCall(tx, inbound('call_1'), STOP_CALLING);
    expect(consent.recordsOf(ORG).map((record) => record.at.toISOString())).toEqual(['2026-01-01T00:00:00.000Z']);
    expect(await consent.doNotCall(tx, JANE)).toEqual({
      source: { kind: 'call', ref: 'call_1' },
      addedAt: new Date('2026-01-01T00:00:00Z'),
      expiresAt: new Date('2029-01-01T00:00:00Z'),
    });
  });

  it('recordFromCall answers the tool output, which parses with RecordPreferenceOutputSchema (10.3 recordPreference)', async () => {
    const consent = new FakeConsentService();
    const tx = fakeOrgTransaction(ORG);
    consent.confirmSubject(ORG, 'call_2');
    const outputs = [
      await consent.recordFromCall(tx, inbound('call_1'), STOP_CALLING),
      await consent.recordFromCall(tx, outbound('call_2'), {
        channel: 'voice',
        purpose: 'survey',
        status: 'granted',
        wording: 'Agent: "May we call you for surveys?" Callee: "Yes."',
      }),
    ];
    for (const output of outputs) expect(RecordPreferenceOutputSchema.parse(output)).toEqual(output);
  });

  it('with the verification option, an outbound grant follows CallerVerification.state, and confirmSubject is refused (OUT-6; 11.3)', async () => {
    const confirmed = new Set<CallId>(['call_confirmed']);
    const asked: CallId[] = [];
    const consent = new FakeConsentService({
      verification: {
        state: async (_tx, callId): Promise<CallVerificationState> => {
          asked.push(callId);
          return { callId, verified: [], subjectConfirmed: confirmed.has(callId), pending: null, attemptsLeft: 3 };
        },
      },
    });
    const tx = fakeOrgTransaction(ORG);
    const grant: RecordPreferenceInput = {
      channel: 'voice',
      purpose: 'reminder',
      status: 'granted',
      wording: 'Agent: "May we call with reminders?" Callee: "Yes."',
    };
    expect(await refusal(consent.recordFromCall(tx, outbound('call_unconfirmed'), grant))).toBe('not_verified');
    expect(await refusal(consent.recordFromCall(tx, outbound('call_confirmed'), grant))).toBe('answered');
    expect(await refusal(consent.recordFromCall(tx, inbound('call_inbound'), grant))).toBe('answered');
    expect(asked).toEqual(['call_unconfirmed', 'call_confirmed']);
    expect(() => consent.confirmSubject(ORG, 'call_unconfirmed')).toThrow();
  });

  it('stores HMAC-SHA-256 of the number under its key, as hex, and never the number (8 do_not_call)', async () => {
    const consent = new FakeConsentService({ doNotCallKey: 'test-key-1' });
    const tx = fakeOrgTransaction(ORG);
    await consent.addDoNotCall(tx, { phone: JANE, source: API });
    const rows = consent.doNotCallRowsOf(ORG);
    expect(rows.map((row) => [row.e164Hmac, row.keyVersion, row.source])).toEqual([
      [await hmacHex('test-key-1', JANE), 1, API],
    ]);
    expect(rows[0]?.e164Hmac).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0]?.e164Hmac).not.toBe(await hmacHex('test-key-2', JANE));
    expect(JSON.stringify(rows)).not.toContain(JANE.slice(2));
  });

  it('rotateDoNotCallKey: earlier entries and scrubs keep their key and are still found; adding a number again moves it to the new key (20.5 W2-CONS)', async () => {
    const clock = new ManualClock();
    const consent = new FakeConsentService({ now: clock.now, doNotCallKey: 'test-key-1' });
    const tx = fakeOrgTransaction(ORG);
    await consent.addDoNotCall(tx, { phone: JANE, source: API });
    await consent.seedDnclScrub(ORG, JANE, { checkedAt: new Date('2026-12-01T00:00:00Z'), listed: false });
    expect(consent.rotateDoNotCallKey('test-key-2')).toBe(2);
    await consent.seedDnclScrub(ORG, JANE, { checkedAt: new Date('2026-12-03T00:00:00Z'), listed: true });
    expect(consent.doNotCallRowsOf(ORG).map((row) => row.keyVersion)).toEqual([1]);
    expect(await consent.doNotCall(tx, JANE)).toMatchObject({ source: API });
    expect(await consent.dnclScrub(tx, JANE)).toEqual({ checkedAt: new Date('2026-12-03T00:00:00Z'), listed: true });
    clock.advance(DAY_MS);
    await consent.addDoNotCall(tx, { phone: JANE, source: { kind: 'import', ref: 'cmp_1' } });
    expect(consent.doNotCallRowsOf(ORG).map((row) => [row.keyVersion, row.e164Hmac])).toEqual([
      [2, await hmacHex('test-key-2', JANE)],
    ]);
    expect(() => consent.rotateDoNotCallKey('')).toThrow(TypeError);
  });

  it('purgeExpired removes only the entries whose 3 years have ended, as the nightly job does (12)', async () => {
    const clock = new ManualClock();
    const consent = new FakeConsentService({ now: clock.now });
    const tx = fakeOrgTransaction(ORG);
    const old = await consent.addDoNotCall(tx, { phone: JANE, source: API });
    clock.advance(DAY_MS);
    await consent.addDoNotCall(fakeOrgTransaction(OTHER_ORG), { phone: JOHN, source: API });
    clock.set(old.expiresAt);
    expect(consent.doNotCallRowsOf(ORG)).toHaveLength(1);
    expect(await consent.doNotCall(tx, JANE)).toBeNull();
    expect(consent.purgeExpired()).toBe(1);
    expect(consent.doNotCallRowsOf(ORG)).toEqual([]);
    expect(consent.doNotCallRowsOf(OTHER_ORG)).toHaveLength(1);
  });

  it('counts the 3 years on the UTC calendar, so 29 February plus 3 years is 1 March, its own choice (QUESTIONS.md Q161; L-2)', async () => {
    const clock = new ManualClock();
    clock.set(new Date('2028-02-29T12:00:00Z'));
    const consent = new FakeConsentService({ now: clock.now });
    const entry = await consent.addDoNotCall(fakeOrgTransaction(ORG), { phone: JANE, source: API });
    expect(entry.expiresAt.toISOString()).toBe('2031-03-01T12:00:00.000Z');
  });

  it('recordsOf keeps the order appended, while history orders by when each consent was given (L-1)', async () => {
    const clock = new ManualClock();
    const consent = new FakeConsentService({ now: clock.now });
    const tx = fakeOrgTransaction(ORG);
    const said = await consent.recordFromCall(tx, inbound('call_1'), {
      channel: 'voice',
      purpose: 'survey',
      status: 'withdrawn',
      wording: 'Caller: "No surveys."',
    });
    const imported = await consent.record(tx, {
      phone: JANE,
      channel: 'voice',
      purpose: 'survey',
      status: 'granted',
      source: { kind: 'import', ref: 'cmp_1' },
      wording: 'Signed up for surveys.',
      at: new Date(clock.now().getTime() - DAY_MS),
    });
    expect(consent.recordsOf(ORG).map((record) => record.id)).toEqual([said.consent_id, imported.id]);
    expect((await consent.history(tx, JANE)).map((record) => record.id)).toEqual([imported.id, said.consent_id]);
  });

  it('refuses inputs that break their own types with a TypeError (QUESTIONS.md Q24)', async () => {
    const consent = new FakeConsentService();
    const tx = fakeOrgTransaction(ORG);
    await expect(consent.recordFromCall(tx, inbound('call_1', JANE, OTHER_ORG), STOP_CALLING)).rejects.toThrow(
      TypeError,
    );
    await expect(consent.addDoNotCall(tx, { phone: '5145550161', source: API })).rejects.toThrow(TypeError);
    await expect(
      consent.addDoNotCall(tx, { phone: JANE, source: { kind: 'fax', ref: 'x' } as unknown as ConsentSource }),
    ).rejects.toThrow(TypeError);
    await expect(
      consent.record(tx, {
        phone: JANE,
        channel: 'email' as unknown as 'sms',
        purpose: 'reminder',
        status: 'granted',
        source: API,
        wording: 'By email.',
      }),
    ).rejects.toThrow(TypeError);
    await expect(consent.seedDnclScrub(ORG, '+1', { checkedAt: new Date(), listed: false })).rejects.toThrow(TypeError);
    await expect(consent.taskConsent(tx, JANE, 'any' as unknown as 'reminder')).rejects.toThrow(TypeError);
    expect(() => new FakeConsentService({ doNotCallKey: '' })).toThrow(TypeError);
    expect(consent.recordsOf(ORG)).toEqual([]);
  });

  it('answers copies: changing what it returned changes nothing stored', async () => {
    const consent = new FakeConsentService();
    const tx = fakeOrgTransaction(ORG);
    const record = await consent.record(tx, {
      phone: JANE,
      channel: 'sms',
      purpose: 'reminder',
      status: 'granted',
      source: API,
      wording: 'Yes to text reminders.',
    });
    record.status = 'withdrawn';
    record.source.ref = 'changed';
    const entry = await consent.addDoNotCall(tx, { phone: JANE, source: API });
    entry.expiresAt.setTime(0);
    expect(await consent.status(tx, { phone: JANE, channel: 'sms', purpose: 'reminder' })).toBe('granted');
    expect((await consent.history(tx, JANE))[0]?.source).toEqual(API);
    expect((await consent.doNotCall(tx, JANE))?.expiresAt.getTime()).not.toBe(0);
  });
});
