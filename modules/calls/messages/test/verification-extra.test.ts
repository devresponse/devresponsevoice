// What caller verification does beyond its contract (W1-APPT brief, "Texting a code" and "Stored
// secrets"; contracts Q199, Q202, Q247): the code goes through the sms module (contracts SmsService)
// from the organization's number on the call, and verification answers `unavailable`, using no
// attempt and storing nothing, when the sms module can't send it; PINs and codes are kept only as
// hashes; a call's records go with the call. Which carrier and account a code goes through, its
// status URL and its masked copy are the sms module's (modules/sms/service/test/send.test.ts).

import { CALLER_VERIFICATION, type CallContext, type OrgTransaction } from '@devresponse/voice-contracts';
import { referenceNumberGuard } from '@devresponse/voice-contracts/fakes';
import { inModule, withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { codeMatches, hashCode, hashPin, pinMatches } from '../src/secrets.ts';
import { PostgresCallerVerification, removeContactPin, setContactPin } from '../src/verification.ts';
import { clearMessages, type Harness, harness, orgNumber, seedContact, startCall, TEST_PIN_LOG2_N } from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_verification_extra';
const PHONE = '+15145550181';
// Made-up PIN, built at run time (AGENTS.md "Made-up secrets in tests").
const PIN = ['3', '1', '4', '1'].join('');

let h: Harness;
let verification: PostgresCallerVerification;
let contact: string;
let callNo = 0;

async function call(): Promise<CallContext> {
  callNo += 1;
  const ctx: CallContext = {
    orgId: ORG,
    agentId: `agt_${ORG}`,
    callId: `call_vx_${callNo}`,
    direction: 'inbound',
    taskId: null,
    phone: PHONE,
    keypad: true,
  };
  await startCall(database, ctx);
  return ctx;
}

function inOrg<T>(work: (tx: OrgTransaction) => Promise<T>): Promise<T> {
  return withOrg(database.db, ORG, work);
}

async function refusalOf(work: Promise<unknown>): Promise<string | null> {
  try {
    await work;
    return null;
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
}

beforeEach(async () => {
  await database.ready();
  await clearMessages(database);
  h = harness({ db: database.db });
  verification = new PostgresCallerVerification({
    deps: h.deps,
    numberGuard: referenceNumberGuard,
    pinHashLog2N: TEST_PIN_LOG2_N,
  });
  contact = await seedContact(database, ORG, { phone: PHONE, name: 'Jane Doe' });
});

describe('texting a code', () => {
  it("goes through the sms module, from the organization's number on the call, at once", async () => {
    const ctx = await call();
    expect((await inOrg((tx) => verification.verify(tx, ctx, { method: 'text_code' }))).status).toBe('code_sent');
    expect(h.texting.checked).toEqual([orgNumber(ORG)]);
    expect(h.texting.outbox).toHaveLength(1);
    expect(h.texting.outbox[0]).toMatchObject({
      orgId: ORG,
      kind: 'verification',
      from: orgNumber(ORG),
      to: PHONE,
      contactId: contact,
      source: { module: 'calls', id: ctx.callId },
    });
    expect(h.texting.outbox[0]?.body).toMatch(/^Your verification code is \d{6}\./);
  });

  const cases: Array<[string, () => void]> = [
    ["the number on the call isn't the organization's", () => void h.texting.unavailable.set(ORG, 'no_sender')],
    [
      "the carrier or account that holds the number can't be used",
      () => void h.texting.unavailable.set(ORG, 'carrier_unavailable'),
    ],
    ['the limits refuse one more text', () => void h.texting.textRefusals.set(ORG, 'allowance_used')],
  ];
  for (const [what, arrange] of cases) {
    it(`answers unavailable, using no attempt, texting nothing and storing nothing, when ${what}`, async () => {
      arrange();
      const ctx = await call();
      expect(await refusalOf(inOrg((tx) => verification.verify(tx, ctx, { method: 'text_code' })))).toBe('unavailable');
      expect(h.texting.outbox).toEqual([]);
      await expectNothingSpent(ctx);
    });
  }

  it('answers unavailable, using no attempt, when the carrier fails the send; the text counts toward the cap (review 35)', async () => {
    h.texting.sendFailures.set(ORG, 'carrier_error');
    const ctx = await call();
    expect(await refusalOf(inOrg((tx) => verification.verify(tx, ctx, { method: 'text_code' })))).toBe('unavailable');
    const state = await inOrg((tx) => verification.state(tx, ctx.callId));
    expect(state.attemptsLeft).toBe(3);
    expect(state.pending).toBeNull();
    // A carrier that fails (or times out) may still have delivered: the try counts.
    expect(await codesTexted()).toBe(1);
  });

  it('counts a code toward the cap even when the transaction that texted it rolls back (review 35)', async () => {
    for (let i = 0; i < CALLER_VERIFICATION.TEXT_CODES_PER_CONTACT; i++) {
      const ctx = await call();
      const outcome = await inOrg(async (tx) => {
        expect((await verification.verify(tx, ctx, { method: 'text_code' })).status).toBe('code_sent');
        throw new Error('the tool call failed after the text went out');
      }).catch((error: Error) => error.message);
      expect(outcome).toBe('the tool call failed after the text went out');
    }
    expect(h.texting.outbox).toHaveLength(CALLER_VERIFICATION.TEXT_CODES_PER_CONTACT);
    expect(await codesTexted()).toBe(CALLER_VERIFICATION.TEXT_CODES_PER_CONTACT);
    const ctx = await call();
    expect(await refusalOf(inOrg((tx) => verification.verify(tx, ctx, { method: 'text_code' })))).toBe('unavailable');
    expect(h.texting.outbox).toHaveLength(CALLER_VERIFICATION.TEXT_CODES_PER_CONTACT);
  });
});

async function codesTexted(): Promise<number> {
  const rows = await inOrg((tx) =>
    inModule(tx, 'calls', (db) => db.selectFrom('calls.verification_codes').select('contact_id').execute()),
  );
  return rows.length;
}

async function expectNothingSpent(ctx: CallContext): Promise<void> {
  const state = await inOrg((tx) => verification.state(tx, ctx.callId));
  expect(state.attemptsLeft).toBe(3);
  expect(state.pending).toBeNull();
  const sent = await inOrg((tx) =>
    inModule(tx, 'calls', (db) => db.selectFrom('calls.verification_codes').selectAll().execute()),
  );
  expect(sent).toEqual([]);
}

describe('stored secrets', () => {
  it('keeps a PIN only as a slow hash, and a texted code only as a hash', async () => {
    await inOrg((tx) => setContactPin(tx, { contactId: contact, pin: PIN, setBy: 'usr_staff', log2N: 10 }));
    const pin = await inOrg((tx) =>
      inModule(tx, 'calls', (db) => db.selectFrom('calls.contact_pins').selectAll().executeTakeFirstOrThrow()),
    );
    expect(pin.pin_hash.startsWith('scrypt$10$')).toBe(true);
    expect(pin.pin_hash).not.toContain(PIN);

    const ctx = await call();
    await inOrg((tx) => verification.verify(tx, ctx, { method: 'text_code' }));
    const code = h.texting.codes()[0]?.code ?? '';
    expect(code).toMatch(/^\d{6}$/);
    const row = await inOrg((tx) =>
      inModule(tx, 'calls', (db) =>
        db.selectFrom('calls.verifications').selectAll().where('call_id', '=', ctx.callId).executeTakeFirst(),
      ),
    );
    expect(row?.pending_code_hash?.startsWith('sha256$')).toBe(true);
    expect(JSON.stringify(row)).not.toContain(code);
  });

  it('the default PIN cost hashes and checks, and a hash of another PIN or kind never matches', async () => {
    const stored = await hashPin(PIN);
    expect(stored.startsWith('scrypt$14$8$1$')).toBe(true);
    expect(await pinMatches(PIN, stored)).toBe(true);
    expect(await pinMatches(`${PIN}0`, stored)).toBe(false);
    expect(await pinMatches(PIN, 'plain$whatever')).toBe(false);
    // A stored cost it can't read, or one far above ours, answers false rather than throwing.
    const parts = stored.split('$');
    for (const cost of [
      ['x', '8', '1'],
      ['14', '0', '1'],
      ['14', '8', '-1'],
      ['64', '8', '1'],
      ['14.5', '8', '1'],
    ]) {
      expect(await pinMatches(PIN, ['scrypt', ...cost, parts[4], parts[5]].join('$'))).toBe(false);
    }
    const code = ['4', '2', '4', '2', '4', '2'].join('');
    expect(codeMatches(`${code.slice(0, 3)} ${code.slice(3)}`, hashCode(code))).toBe(true);
    expect(codeMatches(code, hashCode(`${code.slice(1)}0`))).toBe(false);
  });

  it('refuses a PIN of the wrong length, and an unknown contact', async () => {
    expect(
      await refusalOf(
        inOrg((tx) => setContactPin(tx, { contactId: contact, pin: PIN.slice(0, 3), setBy: 'usr_staff' })),
      ),
    ).toBe('invalid_input');
    expect(
      await refusalOf(inOrg((tx) => setContactPin(tx, { contactId: 'con_missing', pin: PIN, setBy: 'usr_staff' }))),
    ).toBe('not_found');
  });

  it('removing a PIN makes pin refused for the contact', async () => {
    await inOrg((tx) => setContactPin(tx, { contactId: contact, pin: PIN, setBy: 'usr_staff', log2N: 10 }));
    expect(await inOrg((tx) => removeContactPin(tx, contact))).toBe(true);
    const ctx = await call();
    expect(await refusalOf(inOrg((tx) => verification.verify(tx, ctx, { method: 'pin' })))).toBe('not_allowed');
  });
});

describe("a call's records", () => {
  it('go with the call: its verification, the contacts it verified and the codes it texted', async () => {
    await inOrg((tx) => setContactPin(tx, { contactId: contact, pin: PIN, setBy: 'usr_staff', log2N: 10 }));
    const ctx = await call();
    await inOrg((tx) => verification.verify(tx, ctx, { method: 'pin' }));
    await inOrg((tx) => verification.submitKeypad(tx, ctx, PIN));
    await inOrg((tx) => verification.verify(tx, { ...ctx }, { method: 'text_code' }).catch(() => null));
    const before = await counts();
    expect(before['calls.verifications']).toBe(1);
    expect(before['calls.verified_contacts']).toBe(1);
    await inOrg((tx) =>
      inModule(tx, 'calls', (db) => db.deleteFrom('calls.calls').where('id', '=', ctx.callId).execute()),
    );
    expect(await counts()).toEqual({
      'calls.verifications': 0,
      'calls.verified_contacts': 0,
      'calls.verification_codes': 0,
    });
    // The PIN is the contact's, not the call's.
    expect(
      await inOrg((tx) =>
        inModule(tx, 'calls', (db) => db.selectFrom('calls.contact_pins').select('contact_id').execute()),
      ),
    ).toHaveLength(1);
  });
});

async function counts(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const table of ['calls.verifications', 'calls.verified_contacts', 'calls.verification_codes'] as const) {
    const rows = await inOrg((tx) =>
      inModule(tx, 'calls', (db) =>
        db
          .selectFrom(table)
          .select((eb) => eb.fn.countAll<string>().as('n'))
          .execute(),
      ),
    );
    out[table] = Number(rows[0]?.n ?? -1);
  }
  return out;
}
