// Mail to an organization's contacts (contracts EmailService): `queueMail` writes the mail and its
// thread as the email module in the caller's transaction, stores the text in object storage, emits
// `email.message.queued.v1` and queues `email.send` in that transaction; the job checks the
// organization's suppressions, sends through the active mailer (`withFailover('email')`), and records
// `sent` or `failed` with `email.message.updated.v1`.
//
// The mail goes from the mailbox's own address when the deployment sends from its domain (verified);
// otherwise from the deployment's sender, the one staff notices use, with Reply-To the mailbox, so the
// answer still reaches the organization.
//
// Every mail is recorded with the billing module (docs/design/billing-design.md): an answer the AI wrote
// in a thread costs AI credits, held before the send and charged once the provider took it; a mail from
// staff is free, up to a number a day (BILLING_CREDITS.FREE_EMAILS_PER_DAY). A mail that may not go
// fails with the refusal as its error. An answer in a thread names the thread's latest mail from the
// contact (else its latest mail) in In-Reply-To and References, so it threads in the contact's client.

import { domain, jobServices, type Services } from '@devresponse/voice-api-kit';
import {
  DomainError,
  EMAIL_BODY_MAX_CHARS,
  EMAIL_SUBJECT_MAX_CHARS,
  type EmailQueued,
  type EmailSendInput,
  type EmailService,
  isVendorError,
  type Mail,
  type MailReceipt,
  type MeteredUse,
  type OrgId,
  type OrgTransaction,
  type UnrecordedEmail,
  type UnrecordedEmailResult,
} from '@devresponse/voice-contracts';
import { newPrefixedId } from '@devresponse/voice-core';
import { withOrg } from '@devresponse/voice-db';
import { defineJob } from '@devresponse/voice-jobs';
import { sql } from 'kysely';
import { z } from 'zod';
import { contactFor } from './contacts.ts';
import { EMAIL_EVENTS, emitMessages, emitThread } from './events.ts';
import { sendingMailbox } from './mailboxes.ts';
import { type EmailTrx, scoped } from './scope.ts';
import { getText, putObject, textKey } from './storage.ts';
import {
  formatMailbox,
  normalizeAddress,
  normalizeSubject,
  preview,
  referencesAfter,
  replySubject,
  SEARCH_TEXT_CHARS,
} from './text.ts';

/** How many times a failed send runs again before the mail is marked failed: 7 attempts over about 2 hours. */
export const SEND_RETRY_LIMIT = 6;

export const sendJob = defineJob({
  name: 'email.send',
  data: z.strictObject({ orgId: z.string().min(1), messageId: z.string().min(1) }),
  policy: 'stately',
  retry: { limit: SEND_RETRY_LIMIT, delaySeconds: 60, backoff: true, maxDelaySeconds: 3_600 },
  timeoutSeconds: 120,
  async run(job) {
    const outcome = await sendMail(jobServices(job), job.data, { lastAttempt: job.attempt > SEND_RETRY_LIMIT });
    job.logger.info('email send', { message_id: job.data.messageId, outcome });
  },
});

/** The EmailService the server wires as `domain(services, 'email')`. */
export function createEmailService(s: Services): EmailService {
  return {
    send: (tx, input) => queueMail(s, tx, input),
    sendUnrecorded: (orgId, input) => sendUnrecorded(s, orgId, input),
  };
}

function checkInput(input: EmailSendInput): { to: string | null; subject: string; text: string } {
  // On an answer in a thread the mail goes to the thread's counterpart; a `to` given must still be one.
  const to = input.to.trim() === '' && input.threadId ? null : normalizeAddress(input.to);
  if (to === null && !input.threadId) {
    throw new DomainError('invalid_input', 'Give an email address, such as name@example.com.');
  }
  if (to === null && input.to.trim() !== '') {
    throw new DomainError('invalid_input', 'Give an email address, such as name@example.com.');
  }
  const text = input.bodyText;
  if (text.trim() === '' || Array.from(text).length > EMAIL_BODY_MAX_CHARS) {
    throw new DomainError('invalid_input', `Write a text of 1 to ${EMAIL_BODY_MAX_CHARS} characters.`);
  }
  const subject = input.subject.replace(/[\r\n]+/g, ' ').trim();
  if (Array.from(subject).length > EMAIL_SUBJECT_MAX_CHARS) {
    throw new DomainError('invalid_input', `Write a subject of at most ${EMAIL_SUBJECT_MAX_CHARS} characters.`);
  }
  return { to, subject, text };
}

/** The thread's latest mail from the counterpart, else its latest mail: what an answer names in In-Reply-To. */
async function parentOf(trx: EmailTrx, threadId: string) {
  return trx
    .selectFrom('email.messages')
    .select(['message_id_header', 'references_headers'])
    .where('thread_id', '=', threadId)
    .orderBy(sql`direction = 'inbound'`, 'desc')
    .orderBy('occurred_at', 'desc')
    .orderBy('id', 'desc')
    .executeTakeFirst();
}

/**
 * EmailService.send: writes an outgoing mail as the email module inside `tx` and queues its send. See
 * contracts domains/email.ts for what it refuses.
 */
export async function queueMail(s: Services, tx: OrgTransaction, input: EmailSendInput): Promise<EmailQueued> {
  const checked = checkInput(input);
  const now = s.now();
  return scoped(tx, async (trx) => {
    if (input.replyId) {
      const first = await trx
        .selectFrom('email.messages')
        .select(['id', 'thread_id', 'message_id_header', 'status'])
        .where('reply_id', '=', input.replyId)
        .executeTakeFirst();
      if (first !== undefined) {
        return {
          messageId: first.id,
          threadId: first.thread_id,
          messageIdHeader: first.message_id_header,
          status: first.status,
        };
      }
    }
    const thread = input.threadId
      ? await trx
          .selectFrom('email.threads')
          .selectAll()
          .where('id', '=', input.threadId)
          .forUpdate()
          .executeTakeFirst()
      : undefined;
    if (input.threadId && thread === undefined) throw new DomainError('not_found', 'No email thread with that ID.');
    const mailbox =
      thread === undefined
        ? await sendingMailbox(trx)
        : await trx.selectFrom('email.mailboxes').selectAll().where('id', '=', thread.mailbox_id).executeTakeFirst();
    if (mailbox === null || mailbox === undefined) {
      throw new DomainError(
        'conflict',
        'Add a mailbox that sends (/v1/email/mailboxes) before writing to contacts by email.',
      );
    }
    if (mailbox.disabled_at !== null || !mailbox.sends) {
      throw new DomainError(
        'conflict',
        `The mailbox ${mailbox.address} doesn't send. Turn sending on, or write from another.`,
      );
    }
    const to = thread?.counterpart ?? (checked.to as string);
    const contactId = input.contactId ?? thread?.contact_id ?? (await contactFor(trx, to));
    const subject = checked.subject !== '' ? checked.subject : thread ? replySubject(thread.subject) : '';
    const id = newPrefixedId('eml', now.getTime());
    const header = `<${id}@${mailbox.address.split('@')[1] ?? 'voice.invalid'}>`;
    const parent = thread === undefined ? undefined : await parentOf(trx, thread.id);
    const references =
      parent === undefined
        ? []
        : referencesAfter({ references: parent.references_headers, messageId: parent.message_id_header });
    let threadId: string;
    if (thread === undefined) {
      threadId = newPrefixedId('emt', now.getTime());
      await trx
        .insertInto('email.threads')
        .values({
          id: threadId,
          org_id: tx.orgId,
          mailbox_id: mailbox.id,
          counterpart: to,
          subject: subject === '' ? null : subject,
          subject_norm: normalizeSubject(subject),
          contact_id: contactId,
          message_count: 1,
          last_message_at: now,
        })
        .execute();
    } else {
      threadId = thread.id;
      await trx
        .updateTable('email.threads')
        .set((eb) => ({
          message_count: eb('message_count', '+', 1),
          last_message_at: sql<Date>`greatest(last_message_at, ${now}::timestamptz)`,
          contact_id: contactId,
        }))
        .where('id', '=', thread.id)
        .execute();
    }
    const size = await putObject(s.adapters, textKey(tx.orgId, id), checked.text, 'text/plain; charset=utf-8');
    await trx
      .insertInto('email.messages')
      .values({
        id,
        org_id: tx.orgId,
        thread_id: threadId,
        mailbox_id: mailbox.id,
        direction: 'outbound',
        message_id_header: header,
        in_reply_to: parent?.message_id_header ?? null,
        references_headers: references,
        from_address: mailbox.address,
        from_name: mailbox.display_name,
        to_addresses: [to],
        reply_to: mailbox.verified_at === null ? mailbox.address : null,
        subject: subject === '' ? null : subject,
        snippet: preview(checked.text),
        search_text: `${subject}\n${checked.text}`.slice(0, SEARCH_TEXT_CHARS),
        text_key: textKey(tx.orgId, id),
        size_bytes: String(size),
        status: 'queued',
        sent_by_kind: input.sentBy?.kind ?? 'system',
        sent_by_id: input.sentBy?.id ?? null,
        source_module: input.source?.module ?? null,
        source_id: input.source?.id ?? null,
        reply_id: input.replyId ?? null,
        occurred_at: now,
        status_at: now,
      })
      .execute();
    await emitMessages(tx, trx, EMAIL_EVENTS.messageQueued, [id]);
    await emitThread(tx, trx, threadId);
    await s.jobs.send(sendJob, { orgId: tx.orgId, messageId: id }, { tx, singletonKey: id });
    return { messageId: id, threadId, messageIdHeader: header, status: 'queued' };
  });
}

/** Records how a send ended, and emits it. Inside the email module. */
async function finish(
  tx: OrgTransaction,
  trx: EmailTrx,
  id: string,
  set: {
    status: 'sent' | 'failed';
    error: string | null;
    provider?: string;
    providerMessageId?: string | null;
    at: Date;
  },
): Promise<void> {
  await trx
    .updateTable('email.messages')
    .set({
      status: set.status,
      error: set.error,
      status_at: set.at,
      ...(set.provider === undefined ? {} : { provider: set.provider }),
      ...(set.providerMessageId === undefined ? {} : { provider_message_id: set.providerMessageId }),
    })
    .where('id', '=', id)
    .execute();
  await emitMessages(tx, trx, EMAIL_EVENTS.messageUpdated, [id]);
}

/** The mail as the billing module knows it: an answer the AI wrote, or any other mail, which is free. */
function mailUse(row: { id: string; sent_by_kind: string | null; in_reply_to: string | null }): MeteredUse {
  const byAi = row.sent_by_kind === 'agent' && row.in_reply_to !== null;
  return {
    kind: byAi ? 'ai_email_reply' : 'email',
    source: { module: 'email', id: row.id },
    quantity: 1,
    paidBy: 'deployment',
  };
}

/** From the mailbox when the deployment sends from its domain, else from the deployment, answered to the mailbox. */
function senderOf(mailbox: {
  address: string;
  display_name: string | null;
  verified_at: Date | null;
}): Pick<Mail, 'from' | 'replyTo'> {
  return mailbox.verified_at === null
    ? { replyTo: mailbox.address }
    : { from: formatMailbox(mailbox.address, mailbox.display_name) };
}

/** The mail itself was refused, so sending it again changes nothing. */
const isPermanent = (error: unknown): boolean =>
  isVendorError(error) && (error.kind === 'invalid_request' || error.kind === 'not_found');

/** EmailService.sendUnrecorded: sends a mail from the organization's mailbox and keeps nothing of it. */
export async function sendUnrecorded(
  s: Services,
  orgId: OrgId,
  input: UnrecordedEmail,
): Promise<UnrecordedEmailResult> {
  const checked = checkInput({ to: input.to, subject: input.subject, bodyText: input.text });
  const to = checked.to as string;
  const found = await withOrg(s.db, orgId, (tx) =>
    scoped(tx, async (trx) => ({
      mailbox: await sendingMailbox(trx),
      suppressed: await trx
        .selectFrom('email.suppressions')
        .select('address')
        .where('address', '=', to)
        .executeTakeFirst(),
    })),
  );
  if (found.suppressed !== undefined) return { status: 'failed', reason: 'suppressed' };
  const mailbox = found.mailbox;
  if (mailbox === null) return { status: 'failed', reason: 'no_sender' };
  let vendor = '';
  try {
    await domain(s, 'failover').withFailover('email', (mailer) => {
      vendor = mailer.id;
      return mailer.send({
        to: [to],
        ...senderOf(mailbox),
        subject: checked.subject,
        text: checked.text,
        tag: input.tag,
        idempotencyKey: input.idempotencyKey,
      });
    });
  } catch (error) {
    if (!isPermanent(error)) throw error;
    return { status: 'failed', reason: 'refused' };
  }
  await withOrg(s.db, orgId, (tx) =>
    domain(s, 'limits').countUse(tx, {
      kind: 'email',
      source: { module: 'email', id: input.idempotencyKey },
      quantity: 1,
      paidBy: 'deployment',
      vendor,
      free: 'verification_code',
    }),
  );
  return { status: 'sent' };
}

export type SendOutcome = 'sent' | 'failed' | 'suppressed' | 'gone' | 'done';

/**
 * The job's run: sends one queued mail. Throws a vendor's failure to be retried, but marks the mail
 * failed on the last attempt, or at once for a mail the vendor refuses (`invalid_request`). A mail to a
 * suppressed address, from a mailbox that no longer sends, or that the credits or the day's number don't
 * allow, is marked failed without a send.
 */
export async function sendMail(
  s: Services,
  data: { orgId: string; messageId: string },
  options: { lastAttempt: boolean },
): Promise<SendOutcome> {
  const orgId = data.orgId as OrgId;
  const prepared = await withOrg(s.db, orgId, async (tx) => {
    const ready = await scoped(tx, async (trx) => {
      const row = await trx
        .selectFrom('email.messages as m')
        .innerJoin('email.mailboxes as b', (join) =>
          join.onRef('b.org_id', '=', 'm.org_id').onRef('b.id', '=', 'm.mailbox_id'),
        )
        .select([
          'm.id',
          'm.direction',
          'm.status',
          'm.to_addresses',
          'm.cc_addresses',
          'm.subject',
          'm.text_key',
          'm.message_id_header',
          'm.in_reply_to',
          'm.references_headers',
          'm.sent_by_kind',
          'b.address',
          'b.display_name',
          'b.verified_at',
          'b.disabled_at',
          'b.sends',
        ])
        .where('m.id', '=', data.messageId)
        .forUpdate()
        .executeTakeFirst();
      if (row === undefined || row.direction !== 'outbound') return 'gone' as const;
      if (row.status !== 'queued' && row.status !== 'sending') return 'done' as const;
      const recipients = [...row.to_addresses, ...row.cc_addresses];
      const suppressed = await trx
        .selectFrom('email.suppressions')
        .select('address')
        .where('address', 'in', recipients.length === 0 ? [''] : recipients)
        .execute();
      if (suppressed.length > 0) {
        await finish(tx, trx, row.id, { status: 'failed', error: 'suppressed', at: s.now() });
        return 'suppressed' as const;
      }
      if (row.disabled_at !== null || !row.sends) {
        await finish(tx, trx, row.id, { status: 'failed', error: 'mailbox_disabled', at: s.now() });
        return 'failed' as const;
      }
      return row;
    });
    if (typeof ready === 'string') return ready;
    const check = await domain(s, 'limits').holdUse(tx, mailUse(ready));
    if (check.allowed) return ready;
    await scoped(tx, (trx) => finish(tx, trx, ready.id, { status: 'failed', error: check.reason, at: s.now() }));
    return 'failed' as const;
  });
  if (typeof prepared === 'string') return prepared;
  const use = mailUse(prepared);
  const text = prepared.text_key === null ? null : await getText(s.adapters, prepared.text_key);
  if (text === null) {
    await withOrg(s.db, orgId, async (tx) => {
      await scoped(tx, (trx) => finish(tx, trx, prepared.id, { status: 'failed', error: 'body_missing', at: s.now() }));
      await domain(s, 'limits').releaseUse(tx, use);
    });
    return 'failed';
  }
  const mail: Mail = {
    to: [...prepared.to_addresses],
    ...(prepared.cc_addresses.length === 0 ? {} : { cc: [...prepared.cc_addresses] }),
    ...senderOf(prepared),
    subject: prepared.subject ?? '',
    text,
    messageId: prepared.message_id_header,
    ...(prepared.in_reply_to === null ? {} : { inReplyTo: prepared.in_reply_to }),
    ...(prepared.references_headers.length === 0 ? {} : { references: [...prepared.references_headers] }),
    tag: 'email',
    idempotencyKey: `email.send:${prepared.id}`,
  };
  let adapter = '';
  let receipt: MailReceipt | undefined;
  try {
    receipt = await domain(s, 'failover').withFailover('email', (mailer) => {
      adapter = mailer.id;
      return mailer.send(mail);
    });
  } catch (error) {
    const kind = isVendorError(error) ? error.kind : null;
    if (!isPermanent(error) && !options.lastAttempt) throw error;
    await withOrg(s.db, orgId, async (tx) => {
      await scoped(tx, (trx) =>
        finish(tx, trx, prepared.id, {
          status: 'failed',
          error: kind ?? 'unavailable',
          ...(adapter === '' ? {} : { provider: adapter }),
          at: s.now(),
        }),
      );
      await domain(s, 'limits').releaseUse(tx, use);
    });
    return 'failed';
  }
  await withOrg(s.db, orgId, async (tx) => {
    await scoped(tx, (trx) =>
      finish(tx, trx, prepared.id, {
        status: 'sent',
        error: null,
        provider: adapter,
        providerMessageId: receipt?.providerMessageId ?? null,
        at: s.now(),
      }),
    );
    await domain(s, 'limits').countUse(tx, { ...use, vendor: adapter });
  });
  return 'sent';
}
