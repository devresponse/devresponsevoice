// Mail coming in (POST /hooks/email/{routeToken}): the receiving mail service (an SES receipt rule, a
// Postmark inbound stream, a Cloudflare email worker…) posts each mail to a mailbox as one
// provider-neutral JSON, with `Authorization: Bearer` EMAIL_INBOUND_SECRET. The route token names the
// mailbox. The mail's text, HTML, attachments and the post itself go to object storage; the database
// keeps its headers, the first 280 characters, the text to search and the keys. It joins the thread
// whose mail it names in In-Reply-To or References (by Message-ID, or by the vendor's ID a Message-ID
// was made from), else the latest thread with the same sender and subject in the last 60 days, else a
// new one, and the thread takes the contact core gives the sender's address. A repeated post of the
// same Message-ID is answered as stored. The billing module records each mail kept, which is free.
//
// The same webhook takes a bounce or a complaint about a mail the mailbox sent: the addresses go on
// the organization's suppression list, and the mail is marked bounced.

import { createHash, timingSafeEqual } from 'node:crypto';
import { ApiProblem, domain, fieldError, type Services } from '@devresponse/voice-api-kit';
import type { OrgId } from '@devresponse/voice-contracts';
import { newPrefixedId } from '@devresponse/voice-core';
import { withOrg, withPlatform } from '@devresponse/voice-db';
import { sql } from 'kysely';
import { z } from 'zod';
import { contactFor } from './contacts.ts';
import { EMAIL_EVENTS, emitMessages, emitThread } from './events.ts';
import type { MailboxRow } from './mailboxes.ts';
import { emailRuntime } from './runtime.ts';
import { type EmailTrx, scoped } from './scope.ts';
import { attachmentKey, deleteMessageObjects, htmlKey, putObject, rawKey, textKey } from './storage.ts';
import {
  addressesOf,
  htmlToText,
  localPartOf,
  messageIdsOf,
  normalizeAddress,
  normalizeMessageId,
  normalizeSubject,
  parseMailbox,
  preview,
  SEARCH_TEXT_CHARS,
} from './text.ts';

/** How far back a mail that names no known Message-ID joins a thread with the same sender and subject. */
export const SUBJECT_THREAD_DAYS = 60;
/** The most attachments one mail keeps. */
export const ATTACHMENTS_MAX = 100;

const AddressList = z
  .union([z.string().max(100_000), z.array(z.string().max(1_000)).max(500)])
  .default([])
  .transform((value) => (typeof value === 'string' ? splitAddressList(value) : value));

const AttachmentSchema = z.object({
  name: z.string().min(1).max(255),
  type: z.string().min(1).max(255).default('application/octet-stream'),
  /** The file, base64. */
  content: z.string(),
  content_id: z.string().max(998).nullish(),
  inline: z.boolean().default(false),
});

export const InboundMailSchema = z.object({
  type: z.literal('message').default('message'),
  from: z.string().min(3).max(1_000),
  to: AddressList,
  cc: AddressList,
  reply_to: z.string().max(1_000).nullish(),
  subject: z.string().max(10_000).nullish(),
  message_id: z.string().max(998).nullish(),
  in_reply_to: z.string().max(998).nullish(),
  references: z.union([z.string().max(100_000), z.array(z.string().max(998)).max(1_000)]).nullish(),
  text: z.string().nullish(),
  html: z.string().nullish(),
  /** The receiving service's spam verdict, when it gives one. */
  spam: z.boolean().default(false),
  attachments: z.array(AttachmentSchema).max(ATTACHMENTS_MAX).default([]),
});
export type InboundMail = z.infer<typeof InboundMailSchema>;

export const InboundBounceSchema = z.object({
  type: z.enum(['bounce', 'complaint']),
  /** The addresses that bounced or complained. */
  recipients: z.array(z.string().max(1_000)).min(1).max(100),
  /** The Message-ID of the mail it is about, as the mailbox sent it. */
  message_id: z.string().max(998).nullish(),
  /** The sending vendor's ID of the mail, such as SES's MessageId. */
  provider_message_id: z.string().max(998).nullish(),
  /** A temporary bounce (mailbox full) suppresses nothing. Default: permanent. */
  permanent: z.boolean().default(true),
});
export type InboundBounce = z.infer<typeof InboundBounceSchema>;

const InboundSchema = z.union([InboundBounceSchema, InboundMailSchema]);

/** `a@x.com, "Silva, Ana" <ana@y.com>` as its mailboxes: commas outside quotes and angle brackets split it. */
export function splitAddressList(value: string): string[] {
  const out: string[] = [];
  let current = '';
  let quoted = false;
  let angled = false;
  for (const char of value) {
    if (char === '"') quoted = !quoted;
    else if (char === '<' && !quoted) angled = true;
    else if (char === '>' && !quoted) angled = false;
    if (char === ',' && !quoted && !angled) {
      if (current.trim() !== '') out.push(current.trim());
      current = '';
    } else current += char;
  }
  if (current.trim() !== '') out.push(current.trim());
  return out;
}

const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();

/** Whether the request carries the inbound secret, compared in constant time; refuses all while none is set. */
export function inboundSecretMatches(secret: string | undefined, authorization: string | undefined): boolean {
  if (secret === undefined) return false;
  const given = /^Bearer (\S+)$/i.exec(authorization ?? '')?.[1];
  if (given === undefined) return false;
  return timingSafeEqual(digest(given), digest(secret));
}

/** The mailbox a route token names, in any organization (as the platform); null when none does. */
export async function mailboxByToken(s: Services, routeToken: string): Promise<MailboxRow | null> {
  const row = await withPlatform(s.db, (tx) =>
    scoped(tx, (trx) =>
      trx.selectFrom('email.mailboxes').selectAll().where('route_token', '=', routeToken).executeTakeFirst(),
    ),
  );
  return row ?? null;
}

export type InboundOutcome =
  | { status: 'stored'; message_id: string; thread_id: string }
  | { status: 'duplicate'; message_id: string; thread_id: string }
  | { status: 'ignored' }
  | { status: 'recorded'; message_id: string | null; suppressed: number };

/** Handles one post to the webhook: checks the secret, finds the mailbox, reads the body and stores it. */
export async function takeInbound(
  s: Services,
  routeToken: string,
  request: { authorization: string | undefined; body: Uint8Array },
): Promise<InboundOutcome> {
  if (!inboundSecretMatches(emailRuntime(s).inboundSecret, request.authorization)) {
    throw new ApiProblem('unauthorized', {
      detail: 'Send the inbound secret as Authorization: Bearer <secret>.',
      headers: { 'www-authenticate': 'Bearer' },
    });
  }
  const mailbox = await mailboxByToken(s, routeToken);
  if (mailbox === null) throw new ApiProblem('not_found', { detail: 'No mailbox has this route token.' });
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(request.body));
  } catch {
    throw new ApiProblem('invalid_input', { detail: 'The body is not JSON.' });
  }
  const parsed = InboundSchema.safeParse(json);
  if (!parsed.success) {
    throw new ApiProblem('invalid_input', {
      detail: 'Not a mail, a bounce or a complaint this webhook takes.',
      errors: parsed.error.issues.slice(0, 20).map((issue) =>
        fieldError(
          'body',
          issue.path.map((part) => String(part)),
          issue.message,
        ),
      ),
    });
  }
  if (parsed.data.type !== 'message') return recordBounce(s, mailbox, parsed.data);
  if (mailbox.disabled_at !== null || !mailbox.receives) return { status: 'ignored' };
  return receiveMail(s, mailbox, parsed.data, request.body);
}

/**
 * The thread a mail joins: the one whose mail it names in In-Reply-To or References (the nearest named
 * first), by Message-ID or by the vendor ID a Message-ID was made from; else the latest with the same
 * counterpart and subject in the last SUBJECT_THREAD_DAYS days; else none.
 */
export async function findThread(
  trx: EmailTrx,
  mailboxId: string,
  mail: {
    inReplyTo: string | null;
    references: readonly string[];
    counterpart: string;
    subjectNorm: string;
    now: Date;
  },
): Promise<string | null> {
  const named = [...(mail.inReplyTo === null ? [] : [mail.inReplyTo]), ...[...mail.references].reverse()].filter(
    (one, i, all) => all.indexOf(one) === i,
  );
  if (named.length > 0) {
    const locals = named.map(localPartOf);
    const rows = await trx
      .selectFrom('email.messages')
      .select(['thread_id', 'message_id_header', 'provider_message_id'])
      .where('mailbox_id', '=', mailboxId)
      .where((eb) => eb.or([eb('message_id_header', 'in', named), eb('provider_message_id', 'in', locals)]))
      .execute();
    for (const [i, id] of named.entries()) {
      const found = rows.find((row) => row.message_id_header === id || row.provider_message_id === locals[i]);
      if (found !== undefined) return found.thread_id;
    }
  }
  if (mail.subjectNorm === '') return null;
  const since = new Date(mail.now.getTime() - SUBJECT_THREAD_DAYS * 86_400_000);
  const row = await trx
    .selectFrom('email.threads')
    .select('id')
    .where('mailbox_id', '=', mailboxId)
    .where('counterpart', '=', mail.counterpart)
    .where('subject_norm', '=', mail.subjectNorm)
    .where('last_message_at', '>=', since)
    .orderBy('last_message_at', 'desc')
    .orderBy('id', 'desc')
    .executeTakeFirst();
  return row?.id ?? null;
}

async function existing(trx: EmailTrx, mailboxId: string, header: string) {
  return trx
    .selectFrom('email.messages')
    .select(['id', 'thread_id'])
    .where('mailbox_id', '=', mailboxId)
    .where('message_id_header', '=', header)
    .executeTakeFirst();
}

/** Stores one mail to the mailbox: its objects first, then its rows and events in one transaction. */
export async function receiveMail(
  s: Services,
  mailbox: MailboxRow,
  mail: InboundMail,
  raw: Uint8Array,
): Promise<InboundOutcome> {
  const orgId = mailbox.org_id as OrgId;
  const from = parseMailbox(mail.from);
  if (from === null) {
    throw new ApiProblem('invalid_input', {
      detail: "The sender's address isn't one.",
      errors: [fieldError('body', ['from'], 'not an address')],
    });
  }
  const header =
    normalizeMessageId(mail.message_id) ??
    `<${createHash('sha256').update(raw).digest('hex').slice(0, 40)}@inbound.voice.invalid>`;
  const seen = await withOrg(s.db, orgId, (tx) => scoped(tx, (trx) => existing(trx, mailbox.id, header)));
  if (seen !== undefined) return { status: 'duplicate', message_id: seen.id, thread_id: seen.thread_id };

  const now = s.now();
  const id = newPrefixedId('eml', now.getTime());
  const html = mail.html ?? null;
  const text = mail.text ?? (html === null ? '' : htmlToText(html));
  const attachments: Array<{
    id: string;
    name: string;
    type: string;
    size: number;
    key: string;
    sha256: string;
    contentId: string | null;
    inline: boolean;
  }> = [];
  try {
    await putObject(s.adapters, textKey(orgId, id), text, 'text/plain; charset=utf-8');
    if (html !== null) await putObject(s.adapters, htmlKey(orgId, id), html, 'text/html; charset=utf-8');
    await putObject(s.adapters, rawKey(orgId, id), raw, 'application/json');
    for (const file of mail.attachments) {
      const bytes = new Uint8Array(Buffer.from(file.content, 'base64'));
      const attachmentId = newPrefixedId('ema', now.getTime());
      const key = attachmentKey(orgId, id, attachmentId);
      await putObject(s.adapters, key, bytes, file.type);
      attachments.push({
        id: attachmentId,
        name: file.name,
        type: file.type,
        size: bytes.length,
        key,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        contentId: normalizeMessageId(file.content_id ?? null),
        inline: file.inline,
      });
    }
  } catch (error) {
    await deleteMessageObjects(s.adapters, orgId, id).catch(() => undefined);
    throw error;
  }

  const references = messageIdsOf(mail.references ?? null);
  const inReplyTo = messageIdsOf(mail.in_reply_to ?? null)[0] ?? null;
  const subject = mail.subject?.replace(/[\r\n]+/g, ' ').trim() || null;
  const subjectNorm = normalizeSubject(subject);
  const outcome = await withOrg(s.db, orgId, async (tx) => {
    const kept = await scoped(tx, async (trx): Promise<InboundOutcome> => {
      const again = await existing(trx, mailbox.id, header);
      if (again !== undefined) return { status: 'duplicate', message_id: again.id, thread_id: again.thread_id };
      const found = await findThread(trx, mailbox.id, {
        inReplyTo,
        references,
        counterpart: from.address,
        subjectNorm,
        now,
      });
      const contact = await contactFor(trx, from.address);
      let threadId: string;
      if (found === null) {
        threadId = newPrefixedId('emt', now.getTime());
        await trx
          .insertInto('email.threads')
          .values({
            id: threadId,
            org_id: orgId,
            mailbox_id: mailbox.id,
            counterpart: from.address,
            subject,
            subject_norm: subjectNorm,
            contact_id: contact,
            message_count: 1,
            last_message_at: now,
          })
          .execute();
      } else {
        threadId = found;
        await trx
          .updateTable('email.threads')
          .set((eb) => ({
            message_count: eb('message_count', '+', 1),
            last_message_at: sql<Date>`greatest(last_message_at, ${now}::timestamptz)`,
            ...(contact === null ? {} : { contact_id: contact }),
          }))
          .where('id', '=', threadId)
          .execute();
      }
      await trx
        .insertInto('email.messages')
        .values({
          id,
          org_id: orgId,
          thread_id: threadId,
          mailbox_id: mailbox.id,
          direction: 'inbound',
          message_id_header: header,
          in_reply_to: inReplyTo,
          references_headers: references,
          from_address: from.address,
          from_name: from.name,
          to_addresses: addressesOf(mail.to),
          cc_addresses: addressesOf(mail.cc),
          reply_to: mail.reply_to ? (parseMailbox(mail.reply_to)?.address ?? null) : null,
          subject,
          snippet: preview(text),
          search_text: `${subject ?? ''}\n${text}`.slice(0, SEARCH_TEXT_CHARS),
          text_key: textKey(orgId, id),
          html_key: html === null ? null : htmlKey(orgId, id),
          raw_key: rawKey(orgId, id),
          size_bytes: String(raw.length),
          has_attachments: attachments.length > 0,
          status: mail.spam ? 'spam' : 'received',
          occurred_at: now,
          status_at: now,
        })
        .execute();
      for (const file of attachments) {
        await trx
          .insertInto('email.attachments')
          .values({
            id: file.id,
            org_id: orgId,
            message_id: id,
            file_name: file.name,
            content_type: file.type,
            size_bytes: String(file.size),
            content_id: file.contentId,
            inline: file.inline,
            storage_key: file.key,
            sha256: file.sha256,
          })
          .execute();
      }
      await emitMessages(tx, trx, EMAIL_EVENTS.messageReceived, [id]);
      await emitThread(tx, trx, threadId);
      return { status: 'stored', message_id: id, thread_id: threadId };
    });
    if (kept.status === 'stored') {
      await domain(s, 'limits').countUse(tx, {
        kind: 'email_received',
        source: { module: 'email', id },
        quantity: 1,
        paidBy: 'deployment',
        // The mail service that posts it is the deployment's, and the webhook doesn't say which.
        vendor: 'email_webhook',
      });
    }
    return kept;
  });
  if (outcome.status === 'duplicate') await deleteMessageObjects(s.adapters, orgId, id).catch(() => undefined);
  return outcome;
}

/**
 * A bounce or a complaint about a mail the mailbox sent: a permanent bounce and every complaint put the
 * addresses on the organization's suppression list, so no mail goes to them again; the mail it is about,
 * found by its Message-ID or the vendor's ID, is marked `bounced` (a complaint or a temporary bounce
 * keeps its status) with the reason, and emitted.
 */
export async function recordBounce(s: Services, mailbox: MailboxRow, bounce: InboundBounce): Promise<InboundOutcome> {
  const orgId = mailbox.org_id as OrgId;
  const addresses = bounce.recipients.flatMap((one) => {
    const address = parseMailbox(one)?.address ?? normalizeAddress(one);
    return address === null ? [] : [address];
  });
  const now = s.now();
  return withOrg(s.db, orgId, (tx) =>
    scoped(tx, async (trx): Promise<InboundOutcome> => {
      let suppressed = 0;
      if (bounce.type === 'complaint' || bounce.permanent) {
        for (const address of addresses) {
          const result = await trx
            .insertInto('email.suppressions')
            .values({ org_id: orgId, address, reason: bounce.type, at: now })
            .onConflict((oc) => oc.columns(['org_id', 'address']).doNothing())
            .executeTakeFirst();
          suppressed += Number(result.numInsertedOrUpdatedRows ?? 0n);
        }
      }
      const header = normalizeMessageId(bounce.message_id ?? null);
      const providerId = bounce.provider_message_id?.trim() || null;
      if (header === null && providerId === null) return { status: 'recorded', message_id: null, suppressed };
      const message = await trx
        .selectFrom('email.messages')
        .select(['id', 'status'])
        .where('direction', '=', 'outbound')
        .where((eb) =>
          eb.or([
            ...(header === null
              ? []
              : [eb.and([eb('mailbox_id', '=', mailbox.id), eb('message_id_header', '=', header)])]),
            ...(providerId === null ? [] : [eb('provider_message_id', '=', providerId)]),
          ]),
        )
        .forUpdate()
        .executeTakeFirst();
      if (message === undefined) return { status: 'recorded', message_id: null, suppressed };
      await trx
        .updateTable('email.messages')
        .set({
          ...(bounce.type === 'bounce' && bounce.permanent ? { status: 'bounced' } : {}),
          error: bounce.type === 'bounce' && !bounce.permanent ? 'bounce_temporary' : bounce.type,
          status_at: now,
        })
        .where('id', '=', message.id)
        .execute();
      await emitMessages(tx, trx, EMAIL_EVENTS.messageUpdated, [message.id]);
      return { status: 'recorded', message_id: message.id, suppressed };
    }),
  );
}
