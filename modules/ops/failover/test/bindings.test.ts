// A switch's ops.vendor.switched.v1 (review item 29): its aggregate version is the binding row's
// version, taken under the row's lock, so a later switch carries a higher version even when the
// instance that made it has a clock behind the one that made the earlier switch.

import { FakeEventSink, fakeBinding } from '@devresponse/voice-contracts/fakes';
import { inModule, type PlatformTransaction, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { readBinding, switchBinding } from '../src/bindings.ts';
import { clearTables, writeBinding } from './helpers.ts';

const database = useTestDatabase();

beforeEach(async () => {
  const { db } = await database.ready();
  await clearTables(db);
  await writeBinding(db, fakeBinding('email', ['alpha', 'beta']));
});

async function switchTo(to: string, at: string, event: 'vendor.failover' | 'vendor.switched_back'): Promise<void> {
  const { db } = await database.ready();
  await withPlatform(db, async (tx) => {
    const current = await readBinding(tx, 'email', { lock: true });
    if (current === null) throw new Error('no email binding');
    await switchBinding(tx, new FakeEventSink<PlatformTransaction>(), current, to, {
      by: 'auto',
      reason: 'test',
      at: new Date(at),
      event,
    });
  });
}

describe('ops.vendor.switched.v1 versions (review item 29)', () => {
  it('a later switch carries a higher version, whatever the clock of the instance that made it', async () => {
    await switchTo('beta', '2026-12-29T12:00:00Z', 'vendor.failover');
    // The switch back comes from an instance whose clock is a minute behind.
    await switchTo('alpha', '2026-12-29T11:59:00Z', 'vendor.switched_back');
    const { db } = await database.ready();
    const versions = await withPlatform(db, (tx) =>
      inModule(tx, 'ops', (trx) =>
        trx
          .selectFrom('ops.outbox')
          .select('aggregate_version')
          .where('type', '=', 'ops.vendor.switched.v1')
          .orderBy('id')
          .execute(),
      ),
    );
    const [first, second] = versions.map((row) => Number(row.aggregate_version));
    expect(second).toBeGreaterThan(first ?? Number.POSITIVE_INFINITY);
  });
});
