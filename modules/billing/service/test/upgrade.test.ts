// Billing accounts from before AI credits, on the database as it was then: the migrations since bring them
// over with nothing done by hand (docs/briefs/W4-BILL.md, "Review focus").

import type { OrgTransaction } from '@devresponse/voice-contracts';
import { discoverMigrations, migrate, withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import { ensureCatalog } from '../src/catalog/apply.ts';
import { harness } from './helpers.ts';

const FIRST_OF_CREDITS = '20261230120000';
const all = discoverMigrations();
const database = useTestDatabase({ migrations: all.filter(({ name }) => name < FIRST_OF_CREDITS) });
const h = harness();

const AGREED = 'org_agreed_minutes';
const OWN_KEYS = 'org_own_keys';
const MANY_CHATS = 'org_many_chats';
const FREE = 'org_was_free';

const managed = (minutes: number, texts: number, transfers: number) =>
  JSON.stringify({ voice_minutes: minutes, text_segments: texts, transfers, phone_numbers: 2 });

beforeAll(async () => {
  await database.ready();
  const start = new Date(h.clock.now().getTime() - 10 * 86_400_000);
  const end = new Date(start.getTime() + 30 * 86_400_000);
  for (const org of [AGREED, OWN_KEYS, MANY_CHATS, FREE]) {
    await sql`insert into core.orgs (id, name, timezone, locale) values (${org}, ${org}, 'America/Toronto', 'en')`.execute(
      database.owner,
    );
    const terms = { [AGREED]: managed(100, 50, 20), [OWN_KEYS]: managed(0, 0, 0), [MANY_CHATS]: managed(10, 0, 0) }[
      org
    ];
    await sql`insert into billing.accounts
        (org_id, state, currency, cycle_start, cycle_end, cycle_anchor, managed_allowances, outbound)
      values (${org}, ${terms === undefined ? 'free' : 'managed'}, 'CAD', ${start}, ${end}, ${start},
        ${terms ?? null}::jsonb, 'all')`.execute(database.owner);
  }
  await sql`insert into chat.org_settings (org_id, monthly_ai_replies) values (${MANY_CHATS}, 2500)`.execute(
    database.owner,
  );
  await sql`insert into ops.credentials
      (id, version, org_id, vendor, secret_ciphertext, wrapped_data_key, key_ref, route_token)
    values ('cred_made_up', 1, ${OWN_KEYS}, 'openai', ''::bytea, ''::bytea, 'made-up', 'rt_made_up')`.execute(
    database.owner,
  );
  await migrate(database.adminUrl, all);
  await ensureCatalog(database.db, h.limits.catalog, h.clock.now());
});

const as = <T>(orgId: string, work: (tx: OrgTransaction) => Promise<T>): Promise<T> =>
  withOrg(database.db, orgId, work);
const creditsOf = async (orgId: string) =>
  (await as(orgId, (tx) => h.limits.managedTerms(tx)))?.allowances.aiCredits ?? null;

describe('a managed plan from before AI credits', () => {
  it('gets credits for everything it could use then', async () => {
    // Minutes at 10 and 12, texts both ways, transfers, and the 300 chat replies everybody had.
    expect(await creditsOf(AGREED)).toBe(1_100 + 150 + 40 + 300);
    expect(await creditsOf(MANY_CHATS)).toBe(110 + 2_500);
    expect(await as(AGREED, (tx) => h.limits.counters(tx))).toMatchObject({ remainingMilli: 1_590_000 });
  });

  it('goes on answering calls on its own model keys, though it was given no minutes', async () => {
    const check = await as(OWN_KEYS, (tx) => h.limits.checkInbound(tx, { paidBy: 'org' }));
    expect(check).toMatchObject({ allowed: true });
    expect(check.allowed && (check.secondsLeft ?? 0) / 3_600).toBeGreaterThan(1_440);
  });

  it('leaves everybody else as they are', async () => {
    expect(await creditsOf(FREE)).toBeNull();
    expect(await as(FREE, (tx) => h.limits.counters(tx))).toMatchObject({ remainingMilli: 300_000 });
  });
});
