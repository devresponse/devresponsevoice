// Isolation between organizations (db/README.md "Rules"): as the sms module in one organization's
// transaction, no query reaches another organization's threads, texts or STOP list, even without a
// filter on org_id, and the sms role reaches no other module's tables but core's.

import { inModule, withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { scoped } from '../src/scope.ts';
import {
  clearSms,
  holdNumbers,
  NUMBER_A,
  NUMBER_B,
  ORG_A,
  ORG_B,
  OTHER,
  seedOrgs,
  type World,
  world,
} from './helpers.ts';

const database = useTestDatabase();
let w: World;

beforeAll(async () => {
  await database.ready();
  await seedOrgs(database);
});

beforeEach(async () => {
  await clearSms(database);
  w = world(database);
  await holdNumbers(w);
});

async function refused(work: Promise<unknown>): Promise<boolean> {
  try {
    await work;
    return false;
  } catch {
    return true;
  }
}

describe('isolation', () => {
  it("never shows one organization another's threads, texts or STOP list", async () => {
    await w.receive({ to: NUMBER_A, from: OTHER, body: 'STOP' });
    await w.receive({ to: NUMBER_B, from: OTHER, body: 'Hello B' });
    for (const [orgId, body] of [
      [ORG_A, 'STOP'],
      [ORG_B, 'Hello B'],
    ] as const) {
      const seen = await withOrg(database.db, orgId, (tx) =>
        scoped(tx, async (trx) => ({
          threads: await trx.selectFrom('sms.threads').select('org_id').execute(),
          messages: await trx.selectFrom('sms.messages').select('body').execute(),
          optOuts: await trx.selectFrom('sms.opt_outs').select('org_id').execute(),
          outbox: await trx.selectFrom('sms.outbox').select('org_id').execute(),
        })),
      );
      expect(seen.threads).toEqual([{ org_id: orgId }]);
      expect(seen.messages).toEqual([{ body }]);
      expect(seen.optOuts).toEqual(orgId === ORG_A ? [{ org_id: ORG_A }] : []);
      expect(seen.outbox.every((row) => row.org_id === orgId)).toBe(true);
    }
  });

  it('refuses to write a row of another organization', async () => {
    await w.receive({ to: NUMBER_B, from: OTHER, body: 'Hello B' });
    expect(
      await refused(
        withOrg(database.db, ORG_A, (tx) =>
          scoped(tx, (trx) =>
            trx
              .insertInto('sms.opt_outs')
              .values({
                org_id: ORG_B,
                phone_number_id: `num_${ORG_B}`,
                other_e164: OTHER,
                opted_out_at: new Date(),
                keyword: 'STOP',
              })
              .execute(),
          ),
        ),
      ),
    ).toBe(true);
  });

  it("reaches no other module's tables as the sms module, but reads core", async () => {
    expect(
      await refused(
        withOrg(database.db, ORG_A, (tx) =>
          // @ts-expect-error: a module's transaction is typed with its own tables and core's (ModuleTables)
          scoped(tx, (trx) => trx.selectFrom('calls.org_settings').selectAll().execute()),
        ),
      ),
    ).toBe(true);
    expect(
      await refused(
        withOrg(database.db, ORG_A, (tx) =>
          // @ts-expect-error: a module's transaction is typed with its own tables and core's (ModuleTables)
          scoped(tx, (trx) => trx.selectFrom('chat.conversations').selectAll().execute()),
        ),
      ),
    ).toBe(true);
    expect(
      await refused(
        withOrg(database.db, ORG_A, (tx) =>
          scoped(tx, (trx) => trx.selectFrom('core.phone_numbers').select('id').execute()),
        ),
      ),
    ).toBe(false);
    // And no other module reads sms's tables.
    expect(
      await refused(
        withOrg(database.db, ORG_A, (tx) =>
          // @ts-expect-error: a module's transaction is typed with its own tables and core's (ModuleTables)
          inModule(tx, 'chat', (trx) => trx.selectFrom('sms.messages').selectAll().execute()),
        ),
      ),
    ).toBe(true);
  });
});
