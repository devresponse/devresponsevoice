// Who may do what (db/README.md, "Roles" and "The app login"): the app's login holds no right of its
// own and only switches to the Voice roles; no module role reaches the job queue or the relay's
// bookkeeping; voice_jobs changes pg-boss's rows but not its tables, which voice_jobs_owner owns.

import { describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import pg from 'pg';
import { setUpAppLogin } from '../src/migrations.ts';
import { inModule, inModulePlatform, transactionOf, withOrg, withPlatform } from '../src/transactions.ts';
import { useTestDatabase } from './harness.ts';

const database = useTestDatabase();
const A = 'org_roles_a';

/** One client on its own connection, closed after `work`. */
async function connect<T>(url: string, work: (client: pg.Client) => Promise<T>, options = ''): Promise<T> {
  const client = new pg.Client({ connectionString: url, ...(options === '' ? {} : { options }) });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** pg-boss's job table as pg-boss makes it on first start: created by its pool, as voice_jobs_owner. */
async function makeJobTable(): Promise<void> {
  await connect(
    database.url,
    async (client) => {
      await client.query(
        'CREATE TABLE IF NOT EXISTS pgboss.job (id uuid PRIMARY KEY DEFAULT uuidv7(), name text NOT NULL, data jsonb)',
      );
    },
    '-c role=voice_jobs_owner',
  );
}

describe('the app login (item 8)', () => {
  it('is no superuser, owns nothing, and can do nothing as itself', async () => {
    await connect(
      database.url,
      async (client) => {
        const who = await client.query<{ login: string; role: string; superuser: boolean; bypass: boolean }>(
          `select session_user as login, current_user as role, r.rolsuper as superuser, r.rolbypassrls as bypass
           from pg_roles r where r.rolname = session_user`,
        );
        expect(who.rows[0]).toEqual({ login: database.appLogin, role: 'voice_none', superuser: false, bypass: false });
        const owned = await client.query<{ n: number }>(
          `select (select count(*) from pg_class where relowner = (select oid from pg_roles where rolname = session_user))
              + (select count(*) from pg_namespace where nspowner = (select oid from pg_roles where rolname = session_user))
              as n`,
        );
        expect(Number(owned.rows[0]?.n)).toBe(0);
        // No way out: RESET ROLE goes back to the connection's voice_none, and SET ROLE NONE to the login
        // itself, which inherits nothing.
        await client.query('RESET ROLE');
        expect((await client.query<{ r: string }>('select current_user as r')).rows[0]?.r).toBe('voice_none');
        await client.query('SET ROLE NONE');
        expect((await client.query<{ r: string }>('select current_user as r')).rows[0]?.r).toBe(database.appLogin);
        for (const statement of [
          'select 1 from core.orgs limit 1',
          'select 1 from calls.calls limit 1',
          'select 1 from voice.relay_state limit 1',
          'select 1 from pgboss.queue limit 1',
        ]) {
          await expect(client.query(statement)).rejects.toThrow(/permission denied/);
        }
      },
      '-c role=voice_none',
    );
  });

  it('is granted each role with SET only, never INHERIT', async () => {
    const grants = await connect(database.adminUrl, (client) =>
      client.query<{ role: string; inherit: boolean; set: boolean }>(
        `select r.rolname as role, am.inherit_option as inherit, am.set_option as set
           from pg_auth_members am
           join pg_roles r on r.oid = am.roleid
           join pg_roles m on m.oid = am.member
          where m.rolname = $1
          order by 1`,
        [database.appLogin],
      ),
    );
    const roles = grants.rows.map((g) => g.role);
    for (const role of ['voice_none', 'voice_jobs', 'voice_jobs_owner', 'voice_calls', 'voice_calls_platform']) {
      expect(roles).toContain(role);
    }
    expect(grants.rows.filter((g) => g.inherit || !g.set)).toEqual([]);
  });

  it('refuses a superuser, a bad name and a login that owns objects here', async () => {
    const superuser = await connect(
      database.adminUrl,
      async (client) =>
        (
          await client.query<{ u: string; s: boolean }>(
            'select current_user as u, rolsuper as s from pg_roles where rolname = current_user',
          )
        ).rows[0],
    );
    if (superuser?.s === true) {
      await expect(setUpAppLogin(database.adminUrl, superuser.u)).rejects.toThrow(/superuser/);
    }
    await expect(setUpAppLogin(database.adminUrl, 'Robert"; drop')).rejects.toThrow(/not a plain lower-case role name/);
    const owner = `${database.appLogin}_owner`;
    await connect(database.adminUrl, async (client) => {
      await client.query(`CREATE ROLE ${owner} LOGIN`);
      await client.query(`CREATE TABLE public.owned_by_${owner} (x int)`);
      await client.query(`ALTER TABLE public.owned_by_${owner} OWNER TO ${owner}`);
    });
    try {
      await expect(setUpAppLogin(database.adminUrl, owner)).rejects.toThrow(/owns objects in this database/);
    } finally {
      await connect(database.adminUrl, async (client) => {
        await client.query(`DROP TABLE public.owned_by_${owner}`);
        await client.query(`DROP ROLE ${owner}`);
      });
    }
  });
});

describe('the job queue and the relay bookkeeping (item 6)', () => {
  it('makes no module role a member of voice_jobs or voice_jobs_owner', async () => {
    const members = await connect(database.adminUrl, (client) =>
      client.query<{ member: string }>(
        `select m.rolname as member
           from pg_auth_members am
           join pg_roles r on r.oid = am.roleid
           join pg_roles m on m.oid = am.member
          where r.rolname in ('voice_jobs', 'voice_jobs_owner') and m.rolname ~ '^voice_[a-z]+(_platform)?$'`,
      ),
    );
    expect(members.rows).toEqual([]);
  });

  it("keeps voice_calls, for organization A or as the platform, out of pgboss.job and the relay's tables", async () => {
    await database.seedOrg(A);
    await makeJobTable();
    await connect(
      database.url,
      (client) => client.query(`INSERT INTO pgboss.job (name, data) VALUES ('calls.x', '{"orgId":"org_other"}')`),
      '-c role=voice_jobs',
    );
    const statements = [
      'select * from pgboss.job',
      "update pgboss.job set data = '{}'",
      'delete from pgboss.job',
      "insert into pgboss.job (name) values ('calls.y')",
      'drop table pgboss.job',
      'alter table pgboss.job add column x int',
      'select * from voice.relay_state',
      "insert into voice.relay_state (module) values ('calls')",
      'update voice.relay_state set events_published = 0',
      'select * from voice.subscriptions',
      "insert into voice.subscriptions (consumer, pattern) values ('calls_x', 'chat.*')",
      'delete from voice.subscriptions',
    ];
    for (const statement of statements) {
      await expect(
        withOrg(database.db, A, (tx) => inModule(tx, 'calls', (db) => sql.raw(statement).execute(db))),
      ).rejects.toThrow(/permission denied|must be owner/);
      await expect(
        withPlatform(database.db, (tx) => inModule(tx, 'calls', (db) => sql.raw(statement).execute(db))),
      ).rejects.toThrow(/permission denied|must be owner/);
      await expect(
        withOrg(database.db, A, (tx) => inModulePlatform(tx, 'calls', (db) => sql.raw(statement).execute(db))),
      ).rejects.toThrow(/permission denied|must be owner/);
    }
    const left = await connect(
      database.url,
      (client) => client.query<{ n: number }>('select count(*)::int as n from pgboss.job'),
      '-c role=voice_jobs',
    );
    expect(left.rows[0]?.n).toBe(1);
  });

  it("lets voice_jobs change pg-boss's rows but not its tables, inside a module's transaction as pg-boss's sends do", async () => {
    await makeJobTable();
    const seen = await withOrg(database.db, A, (tx) =>
      inModule(tx, 'calls', async () => {
        const trx = transactionOf(tx);
        await sql`select set_config('role', 'voice_jobs', true)`.execute(trx);
        await sql`insert into pgboss.job (name) values ('calls.sent')`.execute(trx);
        const n = await sql<{ n: number }>`select count(*)::int as n from pgboss.job where name = 'calls.sent'`.execute(
          trx,
        );
        await sql`select set_config('role', 'voice_calls', true)`.execute(trx);
        return n.rows[0]?.n;
      }),
    );
    expect(seen).toBe(1);
    for (const statement of [
      'drop table pgboss.job',
      'create table pgboss.x (y int)',
      'alter table pgboss.job add column z int',
    ]) {
      await expect(connect(database.url, (client) => client.query(statement), '-c role=voice_jobs')).rejects.toThrow(
        /permission denied|must be owner/,
      );
    }
  });
});
