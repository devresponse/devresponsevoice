// The trunk termination password store (7.3; 12 "rotated monthly"; contracts Q244; QUESTIONS.md Q16):
// terminationSecretsContract, then encryption at rest and the per-trunk serialization of rotations.

import { TerminationRotationBusyError, TOLL_FRAUD_CONTROLS } from '@devresponse/voice-contracts';
import { terminationSecretsContract } from '@devresponse/voice-contracts/suites';
import { withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { afterEach, describe, expect, it } from '@devresponse/voice-testing';
import { scoped } from '../src/tables.ts';
import { TerminationStore, TerminationVersionError, terminationWrapContext } from '../src/termination.ts';
import { CountingWrapper, ManualClock } from './helpers.ts';

const database = useTestDatabase();
const TRUNK = 'trunk_term_1';
const TERMINATION_ROTATION_LEASE_MS = TOLL_FRAUD_CONTROLS.TERMINATION_ROTATION_LEASE_MS;

async function clearTermination(): Promise<void> {
  await withPlatform(database.db, (tx) => scoped(tx, (trx) => trx.deleteFrom('ops.termination_credentials').execute()));
}

function store(options: { leaseMs?: number; wrapper?: CountingWrapper; clock?: ManualClock } = {}) {
  const clock = options.clock ?? new ManualClock();
  const wrapper = options.wrapper ?? new CountingWrapper();
  const subject = new TerminationStore({
    db: database.db,
    keys: wrapper,
    now: clock.now,
    ...(options.leaseMs === undefined ? {} : { leaseMs: options.leaseMs }),
  });
  return { subject, clock, wrapper };
}

afterEach(clearTermination);

// The contract holds a second rotation off for TERMINATION_ROTATION_LEASE_MS (contracts Q249; Q16), and
// moves this store's clock past it.
terminationSecretsContract('TerminationStore', {
  create: async () => {
    await clearTermination();
    const { subject, clock } = store();
    return { subject, driver: { advance: (ms: number) => clock.advance(ms) } };
  },
});

describe('termination passwords at rest (7.5, 12)', () => {
  it('stores the password only encrypted, with a data key of its own bound to the trunk and version', async () => {
    const { subject, wrapper } = store();
    const issued = await subject.issue(TRUNK);
    const row = await withPlatform(database.db, (tx) =>
      scoped(tx, (trx) =>
        trx
          .selectFrom('ops.termination_credentials')
          .selectAll()
          .where('trunk_id', '=', TRUNK)
          .executeTakeFirstOrThrow(),
      ),
    );
    const stored = new TextDecoder('latin1').decode(row.password_ciphertext ?? new Uint8Array());
    expect(stored.includes(issued.password.reveal())).toBe(false);
    expect(row.username).toBe(issued.username);
    const wrapped = { keyId: row.key_ref ?? '', ciphertext: new Uint8Array(row.wrapped_data_key ?? []) };
    await expect(wrapper.unwrap(wrapped, terminationWrapContext('trunk_other', 1))).rejects.toThrow();
    expect((await wrapper.unwrap(wrapped, terminationWrapContext(TRUNK, 1))).length).toBe(32);
  });

  it('reads the active password in a new process, and keeps the key wrapper off the call path after that', async () => {
    const { subject, wrapper } = store();
    const issued = await subject.issue(TRUNK);
    await subject.activate(TRUNK, issued.version);
    const fresh = store({ wrapper });
    const before = wrapper.unwraps;
    expect((await fresh.subject.active(TRUNK))?.password.reveal()).toBe(issued.password.reveal());
    await fresh.subject.active(TRUNK);
    await fresh.subject.active(TRUNK);
    expect(wrapper.unwraps - before).toBe(1);
  });

  it('keeps no password for a retired version', async () => {
    const { subject } = store({ leaseMs: 0 });
    await subject.activate(TRUNK, (await subject.issue(TRUNK)).version);
    await subject.activate(TRUNK, (await subject.issue(TRUNK)).version);
    const rows = await withPlatform(database.db, (tx) =>
      scoped(tx, (trx) =>
        trx
          .selectFrom('ops.termination_credentials')
          .select(['version', 'password_ciphertext', 'retired_at'])
          .where('trunk_id', '=', TRUNK)
          .orderBy('version')
          .execute(),
      ),
    );
    expect(rows.map((row) => [row.version, row.password_ciphertext === null, row.retired_at !== null])).toEqual([
      [1, true, true],
      [2, false, false],
    ]);
  });
});

describe('one rotation of a trunk at a time (Q16)', () => {
  it('refuses a second issue while the first waits, within the lease', async () => {
    const { subject, clock } = store();
    await subject.activate(TRUNK, (await subject.issue(TRUNK)).version);
    const first = await subject.issue(TRUNK);
    clock.advance(TERMINATION_ROTATION_LEASE_MS - 1);
    await expect(subject.issue(TRUNK)).rejects.toBeInstanceOf(TerminationRotationBusyError);
    // Another trunk is not held up.
    expect((await subject.issue('trunk_term_2')).version).toBe(1);
    await subject.activate(TRUNK, first.version);
    expect((await subject.issue(TRUNK)).version).toBe(first.version + 1);
  });

  it("replaces a crashed rotation's waiting version once its lease ran out, and refuses its late activate", async () => {
    const { subject, clock } = store();
    await subject.activate(TRUNK, (await subject.issue(TRUNK)).version);
    const crashed = await subject.issue(TRUNK);
    clock.advance(TERMINATION_ROTATION_LEASE_MS);
    const next = await subject.issue(TRUNK);
    await expect(subject.activate(TRUNK, crashed.version)).rejects.toBeInstanceOf(TerminationVersionError);
    expect((await subject.active(TRUNK))?.version).toBe(1);
    await subject.activate(TRUNK, next.version);
    expect((await subject.active(TRUNK))?.password.reveal()).toBe(next.password.reveal());
  });

  it('lets only one of two issues made at the same time through', async () => {
    const a = store();
    const b = store({ clock: a.clock, wrapper: a.wrapper });
    const results = await Promise.allSettled([a.subject.issue(TRUNK), b.subject.issue(TRUNK)]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const refused = results.find((result) => result.status === 'rejected');
    expect(refused?.status === 'rejected' && refused.reason instanceof TerminationRotationBusyError).toBe(true);
  });
});
