// FakeEmailService (domains/email.ts): what it refuses, one send per inbox reply, and organizations kept
// apart, for the packages whose tests send a contact mail through it.

import { describe, expect, it } from '@devresponse/voice-testing';
import { DomainError } from '../src/domains/errors.ts';
import { FakeEmailService } from '../src/fakes/email.ts';
import { fakeOrgTransaction } from '../src/fakes/org-transaction.ts';

const A = fakeOrgTransaction('org_a');
const B = fakeOrgTransaction('org_b');

async function codeOf(promise: Promise<unknown>): Promise<string | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    return error instanceof DomainError ? error.code : String(error);
  }
}

describe('FakeEmailService', () => {
  it('queues a mail on a new thread, and answers a thread it knows', async () => {
    const email = new FakeEmailService();
    const first = await email.send(A, { to: 'ana@example.com', subject: 'Hello', bodyText: 'Hi Ana' });
    expect(first.status).toBe('queued');
    expect(first.threadId).toMatch(/^emt_/);
    const second = await email.send(A, {
      to: 'ana@example.com',
      subject: '',
      bodyText: 'Again',
      threadId: first.threadId,
    });
    expect(second.threadId).toBe(first.threadId);
    // An answer in a thread goes to its counterpart: `to` may be empty.
    const third = await email.send(A, { to: '', subject: '', bodyText: 'Third', threadId: first.threadId });
    expect(third.threadId).toBe(first.threadId);
    await expect(email.send(A, { to: '', subject: '', bodyText: 'No thread' })).rejects.toThrow('email address');
    expect(email.sentBy('org_a')).toHaveLength(3);
    expect(email.sentBy('org_b')).toEqual([]);
  });

  it('sends an inbox reply once', async () => {
    const email = new FakeEmailService();
    const one = await email.send(A, { to: 'ana@example.com', subject: 'Hi', bodyText: 'x', replyId: 'rep_1' });
    const two = await email.send(A, { to: 'ana@example.com', subject: 'Hi', bodyText: 'x', replyId: 'rep_1' });
    expect(two).toEqual(one);
    expect(email.sent).toHaveLength(1);
    // Another organization's reply with the same ID is its own.
    await email.send(B, { to: 'bo@example.com', subject: 'Hi', bodyText: 'x', replyId: 'rep_1' });
    expect(email.sent).toHaveLength(2);
  });

  it('refuses what the real service refuses', async () => {
    const email = new FakeEmailService();
    expect(await codeOf(email.send(A, { to: 'not an address', subject: 'x', bodyText: 'x' }))).toBe('invalid_input');
    expect(await codeOf(email.send(A, { to: 'ana@example.com', subject: 'x', bodyText: ' ' }))).toBe('invalid_input');
    expect(await codeOf(email.send(A, { to: 'ana@example.com', subject: 'x', bodyText: 'x', threadId: 'emt_x' }))).toBe(
      'not_found',
    );
    email.addThread('org_b', 'emt_b');
    expect(await codeOf(email.send(A, { to: 'ana@example.com', subject: 'x', bodyText: 'x', threadId: 'emt_b' }))).toBe(
      'not_found',
    );
    email.noMailbox('org_a');
    expect(await codeOf(email.send(A, { to: 'ana@example.com', subject: 'x', bodyText: 'x' }))).toBe('conflict');
  });

  it('sends without a record once per key, or as planned', async () => {
    const email = new FakeEmailService();
    const mail = { to: 'ana@example.com', subject: 'Hi', text: 'x', tag: 't', idempotencyKey: 'k' };
    email.planUnrecorded(new Error('away'), { status: 'failed', reason: 'suppressed' });
    await expect(email.sendUnrecorded('org_a', mail)).rejects.toThrow('away');
    expect(await email.sendUnrecorded('org_a', mail)).toEqual({ status: 'failed', reason: 'suppressed' });
    expect(await email.sendUnrecorded('org_a', mail)).toEqual({ status: 'sent' });
    expect(await email.sendUnrecorded('org_a', mail)).toEqual({ status: 'sent' });
    expect(email.unrecorded).toEqual([{ ...mail, orgId: 'org_a' }]);
    expect(email.sent).toEqual([]);
    email.noMailbox('org_b');
    expect(await email.sendUnrecorded('org_b', mail)).toEqual({ status: 'failed', reason: 'no_sender' });
  });
});
