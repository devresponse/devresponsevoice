import { randomBytes } from 'node:crypto';
import { createDatabase } from '@devresponse/voice-db';
import { afterAll, describe, expect, it } from '@devresponse/voice-testing';
import { type Kysely, sql } from 'kysely';
import { loadCommand } from '../src/load/command.ts';
import { drop, type LoadContext, loadUrl, run, status } from '../src/load/load.ts';
import { batchShares, conversationsOf, conversationsUpTo, loadSize } from '../src/load/shape.ts';

describe('the shape of a data load', () => {
  it('spreads exactly the conversations asked for, unevenly, whatever the batches', () => {
    for (const [orgs, items] of [
      [1, 64],
      [37, 6_400],
      [20_000, 1_000_000],
    ] as const) {
      const size = loadSize(orgs, items);
      const whole = batchShares(size, 1, orgs);
      expect(whole.reduce((sum, share) => sum + share.conversations, 0)).toBe(conversationsOf(size));
      const cut = Math.ceil(orgs / 2);
      expect([...batchShares(size, 1, cut), ...batchShares(size, cut + 1, orgs)]).toEqual(whole);
    }
    const size = loadSize(1_000_000, 50_000_000);
    expect(conversationsUpTo(size, 1_000_000)).toBe(6_250_000);
    const [busy, medium] = batchShares(size, 1, 2);
    expect((busy?.conversations ?? 0) > 100 * (medium?.conversations ?? 0)).toBe(true);
  });

  it('refuses sizes that are not whole numbers in range', () => {
    expect(() => loadSize(0, 1_000)).toThrow('--orgs');
    expect(() => loadSize(10, Number.NaN)).toThrow('--items');
  });
});

describe('where a data load may write', () => {
  const context = { server: 'postgres://postgres@localhost:5432/postgres', database: 'voice_load', allowRemote: false };
  it('takes only its own databases, and only this computer unless told otherwise', () => {
    expect(loadUrl(context)).toBe('postgres://postgres@localhost:5432/voice_load');
    expect(() => loadUrl({ ...context, database: 'voice' })).toThrow('voice_load');
    expect(() => loadUrl({ ...context, database: 'voice_load; drop' })).toThrow('voice_load');
    expect(() => loadUrl({ ...context, server: 'postgres://u@db.example.com/x' })).toThrow('not this computer');
    expect(loadUrl({ ...context, server: 'postgres://u@db.example.com/x', allowRemote: true })).toContain('voice_load');
  });

  it('says how to use it for a wrong command or option', async () => {
    const lines: string[] = [];
    expect(await loadCommand(['fill'], {}, (line) => lines.push(line))).toBe(2);
    expect(await loadCommand(['run', '--size', '3'], {}, (line) => lines.push(line))).toBe(2);
    expect(lines.join('\n')).toContain('usage: bun run load');
  });
});

describe('a data load on Postgres', () => {
  const lines: string[] = [];
  const context: LoadContext = {
    server: process.env.DATABASE_URL ?? '',
    database: `voice_load_t${randomBytes(6).toString('hex')}`,
    allowRemote: true,
    log: (line) => lines.push(line),
    now: () => new Date('2026-12-31T12:00:00Z'),
  };
  const options = { orgs: 700, items: 6_400, workers: 2, force: true };

  async function ask<T>(query: string): Promise<T[]> {
    const db = createDatabase({
      connectionString: loadUrl(context),
      max: 2,
      pooled: true,
    }) as unknown as Kysely<unknown>;
    try {
      return await db.transaction().execute(async (trx) => {
        await sql`SET LOCAL ROLE NONE`.execute(trx);
        return (await sql.raw<T>(query).execute(trx)).rows;
      });
    } finally {
      await db.destroy();
    }
  }

  afterAll(async () => {
    await drop(context);
  });

  it(
    'stops, goes on, adds another load beside the first, and writes what the inbox itself would',
    async () => {
      const stopped = new AbortController();
      stopped.abort();
      expect(await run(context, { ...options, signal: stopped.signal })).toBe(false);
      expect(await run(context, options)).toBe(true);
      expect(lines.join('\n')).toContain('load 1 was not finished: it goes on');
      expect(await run(context, { ...options, orgs: 50, items: 640 })).toBe(true);
      await status(context);
      expect(lines.join('\n')).toContain('load 2: 50 organizations, 640 of 640 inbox records, finished');

      // Every record has its message, in the same organization, thread and words.
      const [orphans] = await ask<{ n: string }>(`SELECT count(*) AS n FROM inbox.items i
      LEFT JOIN sms.messages s ON i.source_module = 'sms' AND s.id = i.source_id AND s.org_id = i.org_id
        AND s.thread_id = i.source_thread_id AND s.body = i.preview AND s.occurred_at = i.occurred_at AND s.version = i.source_version
      LEFT JOIN chat.messages c ON i.source_module = 'chat' AND c.id = i.source_id AND c.org_id = i.org_id
        AND c.conversation_id = i.source_thread_id AND c.text = i.preview AND c.created_at = i.occurred_at AND c.version = i.source_version
      WHERE s.id IS NULL AND c.id IS NULL`);
      expect(Number(orphans?.n)).toBe(0);
      // No record in the future, none outside a month's own partition, and IDs of the usual form.
      const [odd] = await ask<{ n: string }>(`SELECT count(*) AS n FROM inbox.items
      WHERE occurred_at > '2026-12-31T12:00:00Z' OR id !~ '^itm_[0-9a-hjkmnp-tv-z]{26}$'
        OR source_id !~ '^(msg|chm)_[0-9a-hjkmnp-tv-z]{26}$' OR tableoid = 'inbox.items_default'::regclass`);
      expect(Number(odd?.n)).toBe(0);
      // AlloPages makes the same organizations in AUTH from this rule, so the ID may not change.
      const [first] = await ask<{ id: string }>('SELECT id FROM core.orgs ORDER BY id COLLATE "C" LIMIT 1');
      expect(first?.id).toMatch(/^000001[0-9a-f]{2}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
      // The summaries are the ones the inbox works out from the records.
      const summary = `SELECT id, preview, channels, item_count, first_item_at, last_item_at, last_incoming_at, needs_action
      FROM inbox.conversations ORDER BY id COLLATE "C"`;
      const before = await ask(summary);
      await ask('SELECT inbox.refresh_conversation(org_id, id) FROM inbox.conversations');
      expect(before.length).toBe(880);
      expect(await ask(summary)).toEqual(before);
    },
    { timeout: 60_000 },
  );
});
