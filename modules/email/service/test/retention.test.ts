// The nightly retention purge (src/jobs.ts): mail older than the organization's transcript retention
// (calls.org_settings, read as the calls module) or 1 year goes, objects first, each emitted as
// email.message.deleted.v1; a thread left empty goes too, and the others' counts follow.

import { inModule, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { EMAIL_EVENTS } from '../src/events.ts';
import { jobs, purgeEmail, retentionCutoff, retentionJob } from '../src/jobs.ts';
import { sendJob } from '../src/send.ts';
import { asEmail, type Harness, harness, mailbox, ORG_A, ORG_B, outbox, reset, send, tokenOf } from './helpers.ts';

const database = useTestDatabase();
let h: Harness;
const DAY = 86_400_000;

beforeEach(async () => {
  await reset(database);
  h = harness(database);
});

const messages = () =>
  asEmail(database, (trx) => trx.selectFrom('email.messages').select(['id', 'org_id']).orderBy('id').execute());
const threads = () =>
  asEmail(database, (trx) => trx.selectFrom('email.threads').select(['id', 'message_count']).orderBy('id').execute());

describe('email.retention', () => {
  it('runs nightly, alone', () => {
    expect(jobs).toEqual([sendJob, retentionJob]);
    expect(retentionJob.name).toBe('email.retention');
    expect(retentionJob.policy).toBe('exclusive');
    expect(retentionJob.schedules?.[0]?.cron).toBe('17 4 * * *');
    expect(retentionCutoff(new Date('2027-01-13T00:00:00Z'), 30)).toEqual(new Date('2026-12-14T00:00:00Z'));
    expect(retentionCutoff(new Date('2027-01-13T00:00:00Z'), null)).toEqual(new Date('2026-01-13T00:00:00Z'));
  });

  it("deletes mail older than the organization's transcript retention, with its objects, and empty threads", async () => {
    const box = await mailbox(h, ORG_A, 'hello@mail.maple.test');
    await withPlatform(database.db, (tx) =>
      inModule(tx, 'calls', (trx) =>
        trx.insertInto('calls.org_settings').values({ org_id: ORG_A, transcript_retention_days: 30 }).execute(),
      ),
    );
    const old = await send(h, ORG_A, { to: 'ana@example.com', subject: 'Old', bodyText: 'Old mail' });
    const oldIn = await h.inbound(tokenOf(box), {
      from: 'bo@example.com',
      subject: 'Old too',
      text: 'x',
      attachments: [{ name: 'a.txt', type: 'text/plain', content: Buffer.from('a').toString('base64') }],
    });
    h.clock.advance(20 * DAY);
    const kept = await send(h, ORG_A, { to: '', subject: '', bodyText: 'Newer', threadId: old.threadId });
    // B keeps the default year.
    await mailbox(h, ORG_B, 'desk@mail.maple.test');
    const other = await send(h, ORG_B, { to: 'ana@example.com', subject: 'B', bodyText: 'B mail' });
    h.clock.advance(15 * DAY);

    const before = h.r2.keys().length;
    expect(await purgeEmail(h.services, { batch: 1 })).toEqual({ messages: 2, threads: 1 });
    expect((await messages()).map((one) => one.id).sort()).toEqual([kept.messageId, other.messageId].sort());
    expect(await threads()).toEqual(
      [
        { id: old.threadId, message_count: 1 },
        { id: other.threadId, message_count: 1 },
      ].sort((a, b) => a.id.localeCompare(b.id)),
    );
    expect(h.r2.keys().some((key) => key.includes(old.messageId) || key.includes(oldIn.body.message_id))).toBe(false);
    expect(h.r2.keys().length).toBe(before - 4); // the old text, and the mail in: text, post, attachment
    const deleted = await outbox(database, EMAIL_EVENTS.messageDeleted);
    expect(deleted.map((one) => one.aggregate_id).sort()).toEqual([old.messageId, oldIn.body.message_id].sort());
    expect(deleted.find((one) => one.aggregate_id === old.messageId)?.payload).toMatchObject({
      message_id: old.messageId,
      thread_id: old.threadId,
    });
    // Nothing more the next night.
    expect(await purgeEmail(h.services)).toEqual({ messages: 0, threads: 0 });
  });

  it("keeps a mail whose objects a store couldn't delete, for the next run", async () => {
    await mailbox(h, ORG_A, 'hello@mail.maple.test');
    const old = await send(h, ORG_A, { to: 'ana@example.com', subject: 'Old', bodyText: 'Old mail' });
    h.clock.advance(400 * DAY);
    h.r2.failNextDeleteOf(`orgs/${ORG_A}/email/${old.messageId}/body.txt`);
    await expect(purgeEmail(h.services)).rejects.toThrow();
    expect((await messages()).map((one) => one.id)).toEqual([old.messageId]);
    expect(await purgeEmail(h.services)).toEqual({ messages: 1, threads: 1 });
  });
});
