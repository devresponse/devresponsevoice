// What caller verification does beyond its contract (W1-APPT brief, "Texting a code" and "Stored
// secrets"; contracts Q199, Q202, Q247): the code goes through the carrier and account that hold the
// organization's number, and answers `unavailable`, using no attempt and storing nothing, when either
// can't be used; PINs and codes are kept only as hashes; a call's records go with the call.

import type { CallContext, OrgTransaction } from '@devresponse/voice-contracts';
import { referenceNumberGuard } from '@devresponse/voice-contracts/fakes';
import { inModule, withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { codeMatches, hashCode, hashPin, pinMatches } from '../src/secrets.ts';
import { PostgresCallerVerification, removeContactPin, setContactPin } from '../src/verification.ts';
import {
  clearMessages,
  type Harness,
  harness,
  memoryLogger,
  orgNumber,
  seedContact,
  startCall,
  TEST_PIN_LOG2_N,
} from './helpers.ts';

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

async function setNumber(values: { carrier?: string; credential_id?: string }): Promise<void> {
  await withPlatform(database.db, (tx) =>
    inModule(tx, 'core', (db) => db.updateTable('core.phone_numbers').set(values).where('org_id', '=', ORG).execute()),
  );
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
  h = harness();
  verification = new PostgresCallerVerification({
    deps: h.deps,
    numberGuard: referenceNumberGuard,
    pinHashLog2N: TEST_PIN_LOG2_N,
  });
  contact = await seedContact(database, ORG, { phone: PHONE, name: 'Jane Doe' });
  await setNumber({ carrier: 'twilio', credential_id: 'env:twilio' });
});

describe('texting a code', () => {
  it("goes from the organization's number, through the carrier and account that hold it", async () => {
    await setNumber({ carrier: 'telnyx', credential_id: 'cred_org_telnyx' });
    const ctx = await call();
    expect((await inOrg((tx) => verification.verify(tx, ctx, { method: 'text_code' }))).status).toBe('code_sent');
    expect(h.texting.outbox).toHaveLength(1);
    expect(h.texting.outbox[0]).toMatchObject({
      carrier: 'telnyx',
      credentialId: 'cred_org_telnyx',
      from: orgNumber(ORG),
      to: PHONE,
    });
    expect(h.texting.lookups).toEqual([{ dependency: 'carrier', id: 'telnyx', credentialId: 'cred_org_telnyx' }]);
    // The organization's own account pays for its segments (7.5; BL-7).
    expect(h.texting.counted).toEqual([{ orgId: ORG, segments: 1, paidBy: 'org' }]);
  });

  it("gives each text a status URL with the sending credential's route token and the sending number (Q265)", async () => {
    await setNumber({ carrier: 'telnyx', credential_id: 'cred_org_telnyx' });
    const withOrigin = new PostgresCallerVerification({
      deps: h.deps,
      numberGuard: referenceNumberGuard,
      pinHashLog2N: TEST_PIN_LOG2_N,
      publicOrigin: 'https://voice.example.test/',
    });
    await inOrg(async (tx) => withOrigin.verify(tx, await call(), { method: 'text_code' }));
    expect(h.texting.outbox[0]?.statusUrl).toBe(
      `https://voice.example.test/hooks/telnyx/rt_cred_org_telnyx/sms?number=${encodeURIComponent(orgNumber(ORG))}`,
    );

    // Without an origin the code still goes out, with no status URL, and one warning for the process.
    const logged = memoryLogger();
    const noOrigin = new PostgresCallerVerification({
      deps: { ...h.deps, logger: () => logged.logger },
      numberGuard: referenceNumberGuard,
      pinHashLog2N: TEST_PIN_LOG2_N,
    });
    for (let i = 0; i < 2; i += 1) {
      expect((await inOrg(async (tx) => noOrigin.verify(tx, await call(), { method: 'text_code' }))).status).toBe(
        'code_sent',
      );
    }
    expect(h.texting.outbox.slice(1).map((text) => text.statusUrl)).toEqual([undefined, undefined]);
    expect(logged.lines.filter((line) => JSON.stringify(line).includes('VOICE_PUBLIC_ORIGIN'))).toHaveLength(1);
  });

  const cases: Array<[string, () => void | Promise<void>]> = [
    ['the carrier that holds the number is down', () => void h.texting.down.add('twilio')],
    ["the account's key can't be read (Q247)", () => void h.texting.unreadable.add('env:twilio')],
    ['the credential was removed', () => void h.texting.removed.add('env:twilio')],
    ["the number's carrier isn't coded here", () => setNumber({ carrier: 'carrier_gone' })],
  ];
  for (const [what, arrange] of cases) {
    it(`answers unavailable, using no attempt and storing nothing, when ${what}`, async () => {
      await arrange();
      const ctx = await call();
      expect(await refusalOf(inOrg((tx) => verification.verify(tx, ctx, { method: 'text_code' })))).toBe('unavailable');
      expect(h.texting.outbox).toEqual([]);
      const state = await inOrg((tx) => verification.state(tx, ctx.callId));
      expect(state.attemptsLeft).toBe(3);
      expect(state.pending).toBeNull();
      const sent = await inOrg((tx) =>
        inModule(tx, 'calls', (db) => db.selectFrom('calls.verification_codes').selectAll().execute()),
      );
      expect(sent).toEqual([]);
    });
  }

  it('never moves to another carrier while the one holding the number is down', async () => {
    h.texting.down.add('twilio');
    const ctx = await call();
    await refusalOf(inOrg((tx) => verification.verify(tx, ctx, { method: 'text_code' })));
    expect(h.texting.lookups.map((lookup) => lookup.id)).toEqual(['twilio']);
  });
});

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
