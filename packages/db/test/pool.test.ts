// The pool (src/database.ts) outlives a connection Postgres drops while it sits idle in it (a restart,
// a crash, a failover, `pg_terminate_backend`): the pool's `error` is logged instead of thrown, so
// Node doesn't exit on it, and the next transaction runs on a new connection.

import { createLogger } from '@devresponse/voice-core';
import { describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import pg from 'pg';
import { assertFailsClosed, createDatabase, IDLE_CONNECTION_LOST, isDatabaseBusy } from '../src/database.ts';
import { platformDb, withPlatform } from '../src/transactions.ts';
import { useTestDatabase } from './harness.ts';

const database = useTestDatabase();
const APP = 'voice-pool-test';

async function until(check: () => boolean, what: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('the pool', () => {
  it('logs a connection Postgres drops while it is idle, and opens a new one for the next transaction', async () => {
    const lines: Array<Record<string, unknown>> = [];
    const db = createDatabase({
      connectionString: database.url,
      applicationName: APP,
      max: 2,
      logger: createLogger({ write: (line) => lines.push(JSON.parse(line) as Record<string, unknown>) }),
    });
    try {
      const backend = () =>
        withPlatform(db, async (tx) => {
          const result = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(platformDb(tx));
          return result.rows[0]?.pid;
        });
      const first = await backend();
      expect(typeof first).toBe('number');

      // The connection now sits idle in the pool. Another session ends it, as a restart would.
      const admin = new pg.Client({ connectionString: database.adminUrl, application_name: 'voice-pool-test-admin' });
      await admin.connect();
      try {
        const ended = await admin.query<{ ended: boolean }>(
          'select pg_terminate_backend(pid) as ended from pg_stat_activity where application_name = $1',
          [APP],
        );
        expect(ended.rows).toEqual([{ ended: true }]);
      } finally {
        await admin.end();
      }

      await until(() => lines.length > 0, 'the pool to report the dropped connection');
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({
        level: 'warn',
        msg: IDLE_CONNECTION_LOST,
        application_name: APP,
        code: '57P01',
      });
      const second = await backend();
      expect(typeof second).toBe('number');
      expect(second).not.toBe(first);
    } finally {
      await db.destroy();
    }
  });

  it('fails work that waits too long for a connection, before it ran', async () => {
    const db = createDatabase({ connectionString: database.url, max: 2, waitMs: 200 });
    try {
      let release = (): void => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const busy = [1, 2].map(() => withPlatform(db, () => held));
      let ran = false;
      const waiting = withPlatform(db, async () => {
        ran = true;
      });
      const error = await waiting.then(
        () => null,
        (reason: unknown) => reason,
      );
      expect(isDatabaseBusy(error)).toBe(true);
      expect(ran).toBe(false);
      release();
      await Promise.all(busy);
      await withPlatform(db, async () => undefined);
    } finally {
      await db.destroy();
    }
  });

  // An unhandled 'error' event ends the process, so without the pool's listener this whole file fails.
  it('outlives a connection Postgres drops inside a transaction, between two queries', async () => {
    const db = createDatabase({ connectionString: database.url, max: 2, limits: { statementMs: 0, idleMs: 200 } });
    try {
      await expect(
        withPlatform(db, async (tx) => {
          await sql`select 1`.execute(platformDb(tx));
          await new Promise((resolve) => setTimeout(resolve, 800));
          await sql`select 2`.execute(platformDb(tx));
        }),
      ).rejects.toThrow();
      const after = await withPlatform(db, (tx) => sql<{ n: number }>`select 3 as n`.execute(platformDb(tx)));
      expect(after.rows).toEqual([{ n: 3 }]);
    } finally {
      await db.destroy();
    }
  });

  it('knows every way of saying there is no connection, and nothing else', () => {
    for (const message of [
      'timeout exceeded when trying to connect',
      'Connection terminated due to connection timeout',
      'query_wait_timeout',
      'no more connections allowed (max_client_conn)',
    ]) {
      expect(isDatabaseBusy(new Error(message))).toBe(true);
    }
    expect(isDatabaseBusy(Object.assign(new Error('sorry, too many clients already'), { code: '53300' }))).toBe(true);
    expect(isDatabaseBusy(new Error('Connection terminated unexpectedly'))).toBe(false);
  });

  it('holds each transaction to its limits, and only in it', async () => {
    const db = createDatabase({ connectionString: database.url, max: 2, limits: { statementMs: 100, idleMs: 7_000 } });
    const settings = sql<{ statement: string; idle: string }>`select current_setting('statement_timeout') as statement,
      current_setting('idle_in_transaction_session_timeout') as idle`;
    try {
      const inside = await withPlatform(db, (tx) => settings.execute(platformDb(tx)));
      expect(inside.rows).toEqual([{ statement: '100ms', idle: '7s' }]);
      expect((await settings.execute(db)).rows).toEqual([{ statement: '0', idle: '0' }]);
      await expect(withPlatform(db, (tx) => sql`select pg_sleep(5)`.execute(platformDb(tx)))).rejects.toThrow(
        /statement timeout/,
      );
    } finally {
      await db.destroy();
    }
  });

  it('refuses to start on a pool whose stray queries would run as anyone but voice_none', async () => {
    const direct = createDatabase({ connectionString: database.url, max: 2 });
    // As behind PgBouncer, which takes no startup role: the login's own default must give it.
    const pooled = createDatabase({ connectionString: database.url, max: 2, pooled: true });
    const owner = createDatabase({ connectionString: database.adminUrl, max: 2, pooled: true });
    try {
      await assertFailsClosed(direct);
      await assertFailsClosed(pooled);
      await expect(assertFailsClosed(owner)).rejects.toThrow(/not voice_none/);
    } finally {
      await Promise.all([direct.destroy(), pooled.destroy(), owner.destroy()]);
    }
  });
});
