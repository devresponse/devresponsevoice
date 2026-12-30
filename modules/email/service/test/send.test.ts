// EmailService.send and the `email.send` job (src/send.ts): a mail written in the caller's
// transaction, its text in object storage, its thread and headers, then sent through the active mailer
// from the mailbox, or refused for a suppressed address, retried on a vendor's failure.

import { BILLING_CREDITS, DomainError, VendorError } from '@devresponse/voice-contracts';
import { withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { EMAIL_EVENTS } from '../src/events.ts';
import { addContact, asEmail, type Harness, harness, mailbox, ORG_A, ORG_B, outbox, reset, send } from './helpers.ts';

const database = useTestDatabase();
let h: Harness;

beforeEach(async () => {
  await reset(database);
  h = harness(database);
});

const message = (id: string) =>
  asEmail(database, (trx) =>
    trx.selectFrom('email.messages').selectAll().where('id', '=', id).executeTakeFirstOrThrow(),
  );

const credits = () => withOrg(database.db, ORG_A, (tx) => h.limits.counters(tx));

describe('EmailService.send', () => {
  it('writes a queued mail and its thread, stores the text, emits it and queues its send in the transaction', async () => {
    await mailbox(h, ORG_A, 'hello@mail.maple.test', { display_name: 'Maple Dental' });
    await addContact(database, ORG_A, 'con_ana', ['ana@example.com']);
    const queued = await send(h, ORG_A, { to: 'Ana@Example.com', subject: 'Your visit', bodyText: 'See you at 3.' });
    expect(queued.status).toBe('queued');
    expect(queued.messageId).toMatch(/^eml_/);
    expect(queued.threadId).toMatch(/^emt_/);
    expect(queued.messageIdHeader).toBe(`<${queued.messageId}@mail.maple.test>`);
    const row = await message(queued.messageId);
    expect(row.status).toBe('queued');
    expect(row.direction).toBe('outbound');
    expect(row.to_addresses).toEqual(['ana@example.com']);
    expect(row.from_address).toBe('hello@mail.maple.test');
    expect(row.snippet).toBe('See you at 3.');
    expect(row.text_key).toBe(`orgs/${ORG_A}/email/${queued.messageId}/body.txt`);
    expect(new TextDecoder().decode(h.r2.bytesOf(row.text_key as string) ?? new Uint8Array())).toBe('See you at 3.');
    const thread = await asEmail(database, (trx) =>
      trx.selectFrom('email.threads').selectAll().where('id', '=', queued.threadId).executeTakeFirstOrThrow(),
    );
    expect(thread.counterpart).toBe('ana@example.com');
    expect(thread.contact_id).toBe('con_ana');
    expect(thread.message_count).toBe(1);
    expect(h.jobs).toHaveLength(1);
    expect(h.jobs[0]?.name).toBe('email.send');
    expect(h.jobs[0]?.data).toEqual({ orgId: ORG_A, messageId: queued.messageId });
    expect(h.jobs[0]?.key).toBe(queued.messageId);
    expect(h.jobs[0]?.inTx).toBe(true);
    const events = await outbox(database);
    expect(events.map((one) => one.type)).toEqual([EMAIL_EVENTS.messageQueued, EMAIL_EVENTS.threadUpdated]);
    const payload = events[0]?.payload ?? {};
    expect(payload.direction).toBe('outgoing');
    expect(payload.status).toBe('queued');
    expect(payload.contact_id).toBe('con_ana');
    expect(payload.to).toBe('ana@example.com');
    expect(payload.preview).toBe('See you at 3.');
  });

  it('sends a queued mail from a verified mailbox, records the vendor and its ID, and emits it as sent', async () => {
    await mailbox(h, ORG_A, 'hello@mail.maple.test', { display_name: 'Maple Dental' });
    const queued = await send(h, ORG_A, { to: 'ana@example.com', subject: 'Your visit', bodyText: 'See you at 3.' });
    expect(await h.runSends()).toEqual(['sent']);
    const mail = h.mailer.sent[0];
    expect(mail?.to).toEqual(['ana@example.com']);
    expect(mail?.from).toBe('Maple Dental <hello@mail.maple.test>');
    expect(mail?.replyTo).toBeUndefined();
    expect(mail?.subject).toBe('Your visit');
    expect(mail?.text).toBe('See you at 3.');
    expect(mail?.messageId).toBe(queued.messageIdHeader);
    expect(mail?.idempotencyKey).toBe(`email.send:${queued.messageId}`);
    const row = await message(queued.messageId);
    expect(row.status).toBe('sent');
    expect(row.provider).toBe('ses');
    expect(row.provider_message_id).toMatch(/^ses-/);
    const updated = await outbox(database, EMAIL_EVENTS.messageUpdated);
    expect(updated.map((one) => one.payload.status)).toEqual(['sent']);
    // A second run of the same job sends nothing more.
    h.jobs.push({ ...(h.jobs[0] as (typeof h.jobs)[number]) });
    expect(await h.runSends()).toEqual(['done']);
    expect(h.mailer.sent).toHaveLength(1);
  });

  it("sends from Voice's own sender, with replies to the mailbox, while the mailbox's domain isn't one Voice sends from", async () => {
    await mailbox(h, ORG_A, 'front@maple.example');
    const queued = await send(h, ORG_A, { to: 'ana@example.com', subject: 'Hi', bodyText: 'Hello' });
    expect((await message(queued.messageId)).reply_to).toBe('front@maple.example');
    await h.runSends();
    expect(h.mailer.sent[0]?.from).toBeUndefined();
    expect(h.mailer.sent[0]?.replyTo).toBe('front@maple.example');
  });

  it('marks a mail to a suppressed address failed without sending it', async () => {
    await mailbox(h, ORG_A, 'hello@mail.maple.test');
    await asEmail(database, (trx) =>
      trx
        .insertInto('email.suppressions')
        .values({ org_id: ORG_A, address: 'ana@example.com', reason: 'bounce' })
        .execute(),
    );
    const queued = await send(h, ORG_A, { to: 'ana@example.com', subject: 'Hi', bodyText: 'Hello' });
    expect(await h.runSends()).toEqual(['suppressed']);
    expect(h.mailer.sent).toHaveLength(0);
    const row = await message(queued.messageId);
    expect(row.status).toBe('failed');
    expect(row.error).toBe('suppressed');
    // Another organization's list doesn't stop its mail.
    await mailbox(h, ORG_B, 'office@mail.maple.test');
    await send(h, ORG_B, { to: 'ana@example.com', subject: 'Hi', bodyText: 'Hello' });
    expect(await h.runSends()).toEqual(['sent']);
  });

  it("retries a vendor's passing failure, and marks the mail failed on the last attempt", async () => {
    await mailbox(h, ORG_A, 'hello@mail.maple.test');
    const queued = await send(h, ORG_A, { to: 'ana@example.com', subject: 'Hi', bodyText: 'Hello' });
    h.mailer.failAlways('unavailable');
    const [first] = await h.runSends(1);
    expect(first).toMatch(/^threw/);
    expect((await message(queued.messageId)).status).toBe('queued');
    expect(await h.runSends(7)).toEqual(['failed']);
    const row = await message(queued.messageId);
    expect(row.status).toBe('failed');
    expect(row.error).toBe('unavailable');
    expect((await outbox(database, EMAIL_EVENTS.messageUpdated)).map((one) => one.payload.error)).toEqual([
      'unavailable',
    ]);
  });

  it('marks a mail the vendor refuses failed at once', async () => {
    await mailbox(h, ORG_A, 'hello@mail.maple.test');
    const queued = await send(h, ORG_A, { to: 'ana@example.com', subject: 'Hi', bodyText: 'Hello' });
    h.mailer.failNext(new VendorError({ kind: 'invalid_request', adapter: 'ses', message: 'bad address' }));
    expect(await h.runSends(1)).toEqual(['failed']);
    expect((await message(queued.messageId)).error).toBe('invalid_request');
  });

  it('records a mail from staff as free, and stops at the number a day that is', async () => {
    await mailbox(h, ORG_A, 'hello@mail.maple.test');
    h.limits.seedAccount(ORG_A, { state: 'active', remainingMilli: 0 });
    const mail = { to: 'ana@example.com', subject: 'Hi', bodyText: 'Hello' };
    await send(h, ORG_A, mail);
    expect(await h.runSends()).toEqual(['sent']);
    expect(await credits()).toMatchObject({ emails: 1, usedMilli: 0, absorbedMilli: 0 });
    await withOrg(database.db, ORG_A, async (tx) => {
      for (let i = 1; i < BILLING_CREDITS.FREE_EMAILS_PER_DAY; i += 1) {
        const source = { module: 'email', id: `eml_${i}` };
        await h.limits.countUse(tx, { kind: 'email', source, quantity: 1, paidBy: 'deployment', vendor: 'ses' });
      }
    });
    const queued = await send(h, ORG_A, mail);
    expect(await h.runSends()).toEqual(['failed']);
    expect((await message(queued.messageId)).error).toBe('fair_use');
    expect(h.mailer.sent).toHaveLength(1);
  });

  it('charges an answer the AI wrote in a thread, and gives the credits back when it does not go', async () => {
    await mailbox(h, ORG_A, 'hello@mail.maple.test');
    const sentBy = { kind: 'agent' as const, id: null };
    // The first mail starts the thread, so it answers nobody.
    const first = await send(h, ORG_A, { to: 'ana@example.com', subject: 'Hi', bodyText: 'Hello', sentBy });
    expect(await h.runSends()).toEqual(['sent']);
    const start = await credits();
    expect(start).toMatchObject({ emails: 1, usedMilli: 0 });
    const answer = { to: '', subject: '', bodyText: 'Of course.', threadId: first.threadId, sentBy };
    h.mailer.failNext(new VendorError({ kind: 'invalid_request', adapter: 'ses', message: 'bad address' }));
    await send(h, ORG_A, answer);
    expect(await h.runSends(1)).toEqual(['failed']);
    expect(await credits()).toMatchObject({ usedMilli: 0, heldMilli: 0 });
    await send(h, ORG_A, answer);
    expect(await h.runSends()).toEqual(['sent']);
    expect(await credits()).toMatchObject({ aiEmailReplies: 1, usedMilli: 2_000, heldMilli: 0 });
    h.limits.seedAccount(ORG_A, { state: 'active', remainingMilli: 1_999 });
    const queued = await send(h, ORG_A, answer);
    expect(await h.runSends()).toEqual(['failed']);
    expect((await message(queued.messageId)).error).toBe('allowance_used');
  });

  it('sends nothing for an organization whose tier has no email any more', async () => {
    await mailbox(h, ORG_A, 'hello@mail.maple.test');
    h.limits.seedAccount(ORG_A, { state: 'free' });
    const queued = await send(h, ORG_A, { to: 'ana@example.com', subject: 'Hi', bodyText: 'Hello' });
    expect(await h.runSends()).toEqual(['failed']);
    expect((await message(queued.messageId)).error).toBe('plan_required');
    expect(h.mailer.sent).toEqual([]);
  });

  it('marks a mail failed when its mailbox no longer sends', async () => {
    const box = await mailbox(h, ORG_A, 'hello@mail.maple.test');
    const queued = await send(h, ORG_A, { to: 'ana@example.com', subject: 'Hi', bodyText: 'Hello' });
    const current = await h.as(ORG_A, 'GET', `/v1/email/mailboxes/${box.id}`);
    const patched = await h.as(
      ORG_A,
      'PATCH',
      `/v1/email/mailboxes/${box.id}`,
      { sends: false },
      { 'if-match': current.etag ?? '' },
    );
    expect(patched.status).toBe(200);
    expect(await h.runSends()).toEqual(['failed']);
    expect((await message(queued.messageId)).error).toBe('mailbox_disabled');
  });

  it('refuses an address that is not one, an empty text, an unknown thread, and an organization with no mailbox', async () => {
    const refusal = async (orgId: string, input: Parameters<typeof send>[2]) => {
      try {
        await send(h, orgId, input);
        return 'sent';
      } catch (error) {
        return error instanceof DomainError ? error.code : String(error);
      }
    };
    expect(await refusal(ORG_A, { to: 'ana@example.com', subject: 'Hi', bodyText: 'Hello' })).toBe('conflict');
    await mailbox(h, ORG_A, 'hello@mail.maple.test');
    expect(await refusal(ORG_A, { to: 'not an address', subject: 'Hi', bodyText: 'Hello' })).toBe('invalid_input');
    expect(await refusal(ORG_A, { to: 'ana@example.com', subject: 'Hi', bodyText: '  ' })).toBe('invalid_input');
    expect(await refusal(ORG_A, { to: 'ana@example.com', subject: 'Hi', bodyText: 'x', threadId: 'emt_none' })).toBe(
      'not_found',
    );
    // A thread of another organization is not found either.
    await mailbox(h, ORG_B, 'office@mail.maple.test');
    const other = await send(h, ORG_B, { to: 'ana@example.com', subject: 'Hi', bodyText: 'Hello' });
    expect(await refusal(ORG_A, { to: '', subject: '', bodyText: 'x', threadId: other.threadId })).toBe('not_found');
  });

  it('writes a reply once, however often it is asked', async () => {
    await mailbox(h, ORG_A, 'hello@mail.maple.test');
    const first = await send(h, ORG_A, { to: 'ana@example.com', subject: 'Hi', bodyText: 'Hello', replyId: 'rep_1' });
    const again = await send(h, ORG_A, { to: 'ana@example.com', subject: 'Hi', bodyText: 'Hello', replyId: 'rep_1' });
    expect(again.messageId).toBe(first.messageId);
    expect(h.jobs).toHaveLength(1);
  });

  it('rolls the mail back with the caller', async () => {
    await mailbox(h, ORG_A, 'hello@mail.maple.test');
    await expect(
      withOrg(database.db, ORG_A, async (tx) => {
        // biome-ignore lint/style/noNonNullAssertion: the harness wires it
        await h.services.domains.email!.send(tx, { to: 'ana@example.com', subject: 'Hi', bodyText: 'Hello' });
        throw new Error('the caller failed');
      }),
    ).rejects.toThrow('the caller failed');
    expect(await asEmail(database, (trx) => trx.selectFrom('email.messages').select('id').execute())).toEqual([]);
    expect(await outbox(database)).toEqual([]);
  });
});

describe('EmailService.sendUnrecorded', () => {
  const MAIL = {
    to: 'Ana@Example.com',
    subject: 'Is this you?',
    text: 'Open https://pages.example.test/m/tok-1',
    tag: 'code_message',
    idempotencyKey: 'one',
  };
  // biome-ignore lint/style/noNonNullAssertion: the harness wires it
  const go = (orgId = ORG_A, over = {}) => h.services.domains.email!.sendUnrecorded(orgId, { ...MAIL, ...over });

  it("sends from the organization's mailbox and keeps nothing of it", async () => {
    await mailbox(h, ORG_A, 'hello@mail.maple.test', { display_name: 'Maple Dental' });
    expect(await go()).toEqual({ status: 'sent' });
    expect(h.mailer.sent).toEqual([{ ...MAIL, to: ['ana@example.com'], from: 'Maple Dental <hello@mail.maple.test>' }]);
    for (const table of ['email.messages', 'email.threads'] as const) {
      expect(await asEmail(database, (trx) => trx.selectFrom(table).select('id').execute())).toEqual([]);
    }
    expect(await outbox(database)).toEqual([]);
    expect(h.jobs).toEqual([]);
  });

  it("answers why it can't go: no mailbox that sends, a suppressed address, a mail the provider refuses", async () => {
    expect(await go()).toEqual({ status: 'failed', reason: 'no_sender' });
    await mailbox(h, ORG_B, 'office@mail.maple.test');
    expect(await go()).toEqual({ status: 'failed', reason: 'no_sender' });
    await mailbox(h, ORG_A, 'front@maple.example');
    await asEmail(database, (trx) =>
      trx
        .insertInto('email.suppressions')
        .values({ org_id: ORG_A, address: 'ana@example.com', reason: 'bounce' })
        .execute(),
    );
    expect(await go()).toEqual({ status: 'failed', reason: 'suppressed' });
    h.mailer.failNext(new VendorError({ kind: 'invalid_request', adapter: 'ses', message: 'bad address' }));
    expect(await go(ORG_A, { to: 'bo@example.com' })).toEqual({ status: 'failed', reason: 'refused' });
    expect(h.mailer.sent).toEqual([]);
  });

  it('throws a passing failure, and sends one key once', async () => {
    await mailbox(h, ORG_A, 'front@maple.example');
    h.mailer.failNext('unavailable');
    await expect(go()).rejects.toThrow();
    await go();
    await go();
    expect(h.mailer.sent).toHaveLength(1);
    expect(h.mailer.sent[0]).toMatchObject({ replyTo: 'front@maple.example' });
  });
});
