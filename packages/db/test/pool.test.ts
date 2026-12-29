// The pool (src/database.ts) outlives a connection Postgres drops while it sits idle in it (a restart,
// a crash, a failover, `pg_terminate_backend`): the pool's `error` is logged instead of thrown, so
// Node doesn't exit on it, and the next transaction runs on a new connection.

import { createLogger } from '@devresponse/voice-core';
import { describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import pg from 'pg';
import { createDatabase, IDLE_CONNECTION_LOST } from '../src/database.ts';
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
});
