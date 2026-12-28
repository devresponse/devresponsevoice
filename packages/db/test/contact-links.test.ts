// The links from calls and conversations to contacts, and the unique email address: what the two
// migrations do with rows that were there before (20261228200000_db_contact_links.sql and
// 20261228200100_chat_contact_link.sql), and what the tables refuse afterwards.

import { afterAll, beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import pg from 'pg';
import { discoverMigrations, migrate } from '../src/migrations.ts';
import { orgDb, platformDb, withOrg, withPlatform } from '../src/transactions.ts';
import { createTestDatabase, type TestDatabase } from './harness.ts';

const FIRST = '20261228200000_db_contact_links.sql';
const before = discoverMigrations().filter((m) => m.name < FIRST);
// Only these two, so a later migration doesn't change what is tested here.
const links = discoverMigrations().filter((m) => m.name >= FIRST && m.name <= '20261228200100_chat_contact_link.sql');

const SEED = `
  INSERT INTO orgs (id, name, timezone, locale) VALUES ('org_a', 'A', 'America/Toronto', 'en'), ('org_b', 'B', 'America/Toronto', 'en');
  INSERT INTO agents (id, org_id, name) VALUES ('agent_a', 'org_a', 'Front desk'), ('agent_b', 'org_b', 'Front desk');
  INSERT INTO contacts (id, org_id, e164, email) VALUES
    ('con_ana', 'org_a', '+15145550101', 'Ana@Example.test'),
    ('con_ben', 'org_a', '+15145550102', NULL),
    ('con_b', 'org_b', '+15145550101', 'ana@example.test');
  INSERT INTO calls (id, org_id, agent_id, direction, from_number, to_number, task_id, engine, status) VALUES
    ('call_in', 'org_a', 'agent_a', 'inbound', '+15145550101', '+15145550199', NULL, 'e', 'completed'),
    ('call_out', 'org_a', 'agent_a', 'outbound', '+15145550199', '+15145550102', 'task_1', 'e', 'completed'),
    ('call_withheld', 'org_a', 'agent_a', 'inbound', NULL, '+15145550199', NULL, 'e', 'completed'),
    ('call_stranger', 'org_a', 'agent_a', 'inbound', '+15145550177', '+15145550102', NULL, 'e', 'completed'),
    ('call_b', 'org_b', 'agent_b', 'inbound', '+15145550101', '+15145550198', NULL, 'e', 'completed');
  INSERT INTO chat_widgets (id, org_id, public_key, name, color, texts, answer_level)
    VALUES ('chw_a', 'org_a', 'wk_a', 'Site', '#000000', '[]', 'instant');
  INSERT INTO chat_conversations (id, org_id, widget_id, session_hash, session_expires_at, language, last_message_at, visitor_phone, visitor_email) VALUES
    ('chc_phone', 'org_a', 'chw_a', '\\x01', now(), 'en', now(), '+15145550102', NULL),
    ('chc_email', 'org_a', 'chw_a', '\\x02', now(), 'en', now(), NULL, ' ANA@example.test'),
    ('chc_both', 'org_a', 'chw_a', '\\x03', now(), 'en', now(), '+15145550102', 'ana@example.test'),
    ('chc_nobody', 'org_a', 'chw_a', '\\x04', now(), 'en', now(), NULL, NULL);`;

describe('contact links', () => {
  let database: TestDatabase;
  let client: pg.Client;
  beforeAll(async () => {
    database = await createTestDatabase({ migrations: before });
    client = new pg.Client({ connectionString: database.url });
    await client.connect();
    await client.query(SEED);
  });
  afterAll(async () => {
    await client.end();
    await database.dispose();
  });
  const linksOf = async (table: string) =>
    Object.fromEntries(
      (await client.query<{ id: string; contact_id: string | null }>(`SELECT id, contact_id FROM ${table}`)).rows.map(
        (row) => [row.id, row.contact_id],
      ),
    );

  it('stops at an address that two contacts share, and changes nothing', async () => {
    await client.query(`INSERT INTO contacts (id, org_id, email) VALUES ('con_double', 'org_a', 'ANA@example.test')`);
    await expect(migrate(database.url, [...before, ...links])).rejects.toThrow(/1 email addresses belong to more/);
    const { rows } = await client.query(
      `SELECT 1 FROM information_schema.columns WHERE table_name = 'calls' AND column_name = 'contact_id'`,
    );
    expect(rows).toHaveLength(0);
    await client.query(`DELETE FROM contacts WHERE id = 'con_double'`);
  });

  it('links what was there within each organization, by number and then by address', async () => {
    expect(await migrate(database.url, [...before, ...links])).toHaveLength(2);
    expect(await linksOf('calls')).toEqual({
      call_in: 'con_ana',
      call_out: 'con_ben',
      call_withheld: null,
      call_stranger: null,
      call_b: 'con_b',
    });
    expect(await linksOf('chat_conversations')).toEqual({
      chc_phone: 'con_ben',
      chc_email: 'con_ana',
      chc_both: 'con_ben',
      chc_nobody: null,
    });
  });

  it("refuses another organization's contact, and the same address in other capitals", async () => {
    for (const table of ['calls', 'chat_conversations'])
      await expect(
        client.query(`UPDATE ${table} SET contact_id = 'con_b' WHERE org_id = 'org_a'`),
      ).rejects.toMatchObject({ code: '23503' });
    await expect(
      client.query(`INSERT INTO contacts (id, org_id, email) VALUES ('con_x', 'org_a', 'aNa@example.test')`),
    ).rejects.toMatchObject({ code: '23505', constraint: 'contacts_org_email' });
  });

  it('keeps calls and conversations when their contact is deleted', async () => {
    await client.query(`DELETE FROM contacts WHERE id = 'con_ben'`);
    expect(await linksOf('calls')).toMatchObject({ call_in: 'con_ana', call_out: null });
    expect(await linksOf('chat_conversations')).toMatchObject({ chc_phone: null, chc_email: 'con_ana' });
  });
});

// In a new installation, with every migration (20261228210000_db_contact_links_later.sql and
// 20261228210100_chat_contact_link_later.sql), and as the roles that change contacts.
describe('a contact added or corrected after the call or the chat', () => {
  let database: TestDatabase;
  let client: pg.Client;
  beforeAll(async () => {
    database = await createTestDatabase();
    client = new pg.Client({ connectionString: database.url });
    await client.connect();
    await client.query(SEED);
    await client.query('UPDATE calls SET contact_id = NULL; UPDATE chat_conversations SET contact_id = NULL');
    await client.query('DELETE FROM contacts');
  });
  afterAll(async () => {
    await client.end();
    await database.dispose();
  });
  const add = (org: string, id: string, e164: string | null, email: string | null) =>
    withOrg(database.db, org, (tx) =>
      orgDb(tx).insertInto('contacts').values({ id, org_id: org, e164, email }).execute(),
    );
  const change = (id: string, fields: { e164?: string; email?: string }) =>
    withOrg(database.db, 'org_a', (tx) => orgDb(tx).updateTable('contacts').set(fields).where('id', '=', id).execute());
  const linked = async () =>
    Object.fromEntries(
      (
        await client.query<{ id: string; contact_id: string }>(
          `SELECT id, contact_id FROM calls WHERE contact_id IS NOT NULL
           UNION ALL SELECT id, contact_id FROM chat_conversations WHERE contact_id IS NOT NULL`,
        )
      ).rows.map((row) => [row.id, row.contact_id]),
    );

  it('takes what has no contact yet, in its own organization only', async () => {
    await add('org_a', 'con_ana', '+15145550101', null);
    expect(await linked()).toEqual({ call_in: 'con_ana' });
    await change('con_ana', { email: 'Ana@Example.test' });
    expect(await linked()).toEqual({ call_in: 'con_ana', chc_email: 'con_ana', chc_both: 'con_ana' });
  });

  it('leaves what has a contact with it, also when a number changes hands', async () => {
    await add('org_a', 'con_ben', '+15145550102', null);
    const now = {
      call_in: 'con_ana',
      call_out: 'con_ben',
      chc_email: 'con_ana',
      chc_both: 'con_ana',
      chc_phone: 'con_ben',
    };
    expect(await linked()).toEqual(now);
    await change('con_ana', { e164: '+15145550177' });
    expect(await linked()).toEqual({ ...now, call_stranger: 'con_ana' });
    await add('org_a', 'con_new', '+15145550101', null);
    expect(await linked()).toEqual({ ...now, call_stranger: 'con_ana' });
  });

  it('stays in the organization when the platform adds the contact', async () => {
    await withPlatform(database.db, (tx) =>
      platformDb(tx)
        .insertInto('contacts')
        .values({ id: 'con_b', org_id: 'org_b', e164: '+15145550101', email: 'ana@example.test' })
        .execute(),
    );
    expect(await linked()).toMatchObject({ call_in: 'con_ana', chc_email: 'con_ana', call_b: 'con_b' });
  });

  it('takes the calls of a deleted contact when they are added again', async () => {
    await client.query(`DELETE FROM contacts WHERE id = 'con_ben'`);
    expect(await linked()).not.toHaveProperty('call_out');
    await add('org_a', 'con_ben2', '+15145550102', null);
    expect(await linked()).toMatchObject({ call_out: 'con_ben2', chc_phone: 'con_ben2' });
  });
});
