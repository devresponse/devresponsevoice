// LISTEN for the packages on one connection per process (src/notifications.ts): delivery, removal,
// a listener that throws, a dropped connection that comes back, and the fake tests use.

import { createLogger } from '@devresponse/voice-core';
import { afterAll, describe, expect, it } from '@devresponse/voice-testing';
import pg from 'pg';
import {
  createNotifications,
  FakeNotifications,
  type NotificationHandlers,
  type NotificationsHandle,
} from '../src/notifications.ts';
import { useTestDatabase } from './harness.ts';

const database = useTestDatabase();
const APP = 'voice-notifications-test';
const quiet = createLogger({ write: () => {} });

const opened: NotificationsHandle[] = [];
afterAll(async () => {
  await Promise.all(opened.map((handle) => handle.close()));
});

function open(): NotificationsHandle {
  const handle = createNotifications({
    connectionString: database.url,
    applicationName: APP,
    logger: quiet,
    initialRetryMs: 20,
    maxRetryMs: 100,
  });
  opened.push(handle);
  return handle;
}

/** Runs one statement on a connection of its own, as the database's owner. */
async function run(sql: string, values: unknown[] = []): Promise<pg.QueryResult> {
  const client = new pg.Client({ connectionString: database.adminUrl });
  await client.connect();
  try {
    return await client.query(sql, values);
  } finally {
    await client.end();
  }
}

const notify = (channel: string, payload: string) => run('SELECT pg_notify($1, $2)', [channel, payload]);

async function until(check: () => boolean, what: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function recorder(): NotificationHandlers & { payloads: string[]; reconnects: number } {
  const record = {
    payloads: [] as string[],
    reconnects: 0,
    onNotify(payload: string) {
      record.payloads.push(payload);
    },
    onReconnect() {
      record.reconnects += 1;
    },
  };
  return record;
}

describe('notifications', () => {
  it('delivers each NOTIFY committed after listen resolves, in commit order', async () => {
    const notifications = open();
    const heard = recorder();
    await notifications.listen('voice_test_order', heard);
    await notify('voice_test_order', 'first');
    await notify('voice_test_order', 'second');
    await run('NOTIFY voice_test_order');
    await until(() => heard.payloads.length === 3, 'three notifications');
    expect(heard.payloads).toEqual(['first', 'second', '']);
  });

  it('keeps channels apart, and stops delivering to a listener that stopped', async () => {
    const notifications = open();
    const a = recorder();
    const b = recorder();
    const other = recorder();
    const stopA = await notifications.listen('voice_test_shared', a);
    await notifications.listen('voice_test_shared', b);
    await notifications.listen('voice_test_other', other);
    await notify('voice_test_shared', 'one');
    await until(() => a.payloads.length === 1 && b.payloads.length === 1, 'both listeners');
    await stopA();
    await stopA();
    await notify('voice_test_shared', 'two');
    await notify('voice_test_other', 'elsewhere');
    await until(() => b.payloads.length === 2 && other.payloads.length === 1, 'the remaining listeners');
    expect(a.payloads).toEqual(['one']);
    expect(b.payloads).toEqual(['one', 'two']);
    expect(other.payloads).toEqual(['elsewhere']);
  });

  it('goes on delivering to the others when a listener throws', async () => {
    const notifications = open();
    const heard = recorder();
    await notifications.listen('voice_test_throws', {
      onNotify() {
        throw new Error('a broken listener');
      },
    });
    await notifications.listen('voice_test_throws', heard);
    await notify('voice_test_throws', 'still');
    await until(() => heard.payloads.length === 1, 'the healthy listener');
    expect(heard.payloads).toEqual(['still']);
  });

  it('reopens a dropped connection, listens again and tells every listener to catch up', async () => {
    const notifications = open();
    const heard = recorder();
    await notifications.listen('voice_test_drop', heard);
    const killed = await run(
      'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1 AND datname = current_database()',
      [APP],
    );
    expect(killed.rowCount).toBeGreaterThan(0);
    await until(() => heard.reconnects >= 1, 'onReconnect');
    await notify('voice_test_drop', 'after');
    await until(() => heard.payloads.includes('after'), 'a notification after the reconnect');
  });

  it('refuses a channel that is not a lower-case SQL identifier, and any listen after close', async () => {
    const notifications = open();
    const heard = recorder();
    for (const channel of ['', 'Upper', 'two words', 'x"; DROP TABLE orgs; --', 'a'.repeat(64)]) {
      await expect(notifications.listen(channel, heard)).rejects.toThrow(TypeError);
    }
    await notifications.close();
    await expect(notifications.listen('voice_test_closed', heard)).rejects.toThrow('closed');
  });

  it('rejects, keeping nothing, when the database cannot be reached', async () => {
    const unreachable = createNotifications({
      connectionString: 'postgres://nobody@127.0.0.1:1/none',
      logger: quiet,
    });
    opened.push(unreachable);
    await expect(unreachable.listen('voice_test_unreachable', recorder())).rejects.toThrow();
  });
});

describe('FakeNotifications', () => {
  it('delivers, drops and stops as the real one does', async () => {
    const fake = new FakeNotifications();
    const heard = recorder();
    const stop = await fake.listen('voice_test_fake', heard);
    fake.notify('voice_test_fake', 'one');
    fake.notify('voice_test_other');
    fake.drop();
    expect(heard.payloads).toEqual(['one']);
    expect(heard.reconnects).toBe(1);
    expect(fake.listeners('voice_test_fake')).toBe(1);
    await stop();
    fake.notify('voice_test_fake', 'two');
    expect(heard.payloads).toEqual(['one']);
    expect(fake.listeners('voice_test_fake')).toBe(0);
    await expect(fake.listen('Not valid', heard)).rejects.toThrow(TypeError);
  });
});
