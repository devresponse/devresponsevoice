// The email module's endpoints: the organization's mailboxes, threads and mails (/v1/email/…,
// api-kit catalog v1/email.ts), and the webhook a receiving mail service posts mail, bounces and
// complaints to (/hooks/email/{routeToken}, catalog calls.ts).

import {
  answerSignedUrl,
  assertIfMatch,
  createRouter,
  decodeCursor,
  email,
  emailInboundHook,
  encodeCursor,
  etagOf,
  services,
  signedUrlExpiry,
} from '@devresponse/voice-api-kit';
import { DomainError, storesThatMayHold, UPLOAD_LIMITS } from '@devresponse/voice-contracts';
import { withOrg } from '@devresponse/voice-db';
import { takeInbound } from './inbound.ts';
import { createMailbox, deleteMailbox, getMailbox, listMailboxes, mailboxJson, updateMailbox } from './mailboxes.ts';
import { emailRuntime } from './runtime.ts';
import {
  getAttachment,
  getMessage,
  listMessages,
  listThreads,
  messageJson,
  messageText,
  type Position,
  threadJson,
} from './threads.ts';

export const routes = createRouter();

function positionOf(cursor: string): Position {
  const { at, id } = decodeCursor(cursor);
  if (typeof at !== 'string' || Number.isNaN(Date.parse(at)) || typeof id !== 'string') {
    throw new DomainError('invalid_input', 'The cursor is not one this list wrote.');
  }
  return { at: new Date(at), id };
}

const cursorOf = (next: Position | null) =>
  next === null ? null : encodeCursor({ at: next.at.toISOString(), id: next.id });

// Mailboxes -------------------------------------------------------------------------------------------

routes.openapi(email.listEmailMailboxes, async (c) => {
  const query = c.req.valid('query');
  const s = services(c);
  const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor).id;
  const page = await withOrg(s.db, c.get('orgId'), (tx) =>
    listMailboxes(tx, { limit: query.limit, ...(typeof after === 'string' ? { after } : {}) }),
  );
  const origin = emailRuntime(s).publicOrigin;
  return c.json(
    {
      items: page.items.map((row) => mailboxJson(row, origin)),
      next_cursor: page.nextAfter === null ? null : encodeCursor({ id: page.nextAfter }),
    },
    200,
  );
});

routes.openapi(email.createEmailMailbox, async (c) => {
  const body = c.req.valid('json');
  const s = services(c);
  const runtime = emailRuntime(s);
  let row: Awaited<ReturnType<typeof createMailbox>>;
  try {
    row = await withOrg(s.db, c.get('orgId'), (tx) =>
      createMailbox(tx, body, { now: s.now(), sendingDomains: runtime.sendingDomains }),
    );
  } catch (error) {
    // Another organization has the address (an address routes mail to one mailbox), or two adds raced.
    if ((error as { code?: unknown } | null)?.code === '23505') {
      throw new DomainError('conflict', 'That address is already a mailbox. Choose another address.');
    }
    throw error;
  }
  return c.json(mailboxJson(row, runtime.publicOrigin), 201);
});

routes.openapi(email.getEmailMailbox, async (c) => {
  const { id } = c.req.valid('param');
  const s = services(c);
  const row = await withOrg(s.db, c.get('orgId'), (tx) => getMailbox(tx, id));
  return c.json(mailboxJson(row, emailRuntime(s).publicOrigin), 200);
});

routes.openapi(email.patchEmailMailbox, async (c) => {
  const { id } = c.req.valid('param');
  const body = c.req.valid('json');
  const s = services(c);
  const origin = emailRuntime(s).publicOrigin;
  const row = await withOrg(s.db, c.get('orgId'), async (tx) => {
    const current = await getMailbox(tx, id, true);
    assertIfMatch(c, etagOf(mailboxJson(current, origin)));
    return updateMailbox(tx, current, body, s.now());
  });
  return c.json(mailboxJson(row, origin), 200);
});

routes.openapi(email.deleteEmailMailbox, async (c) => {
  const { id } = c.req.valid('param');
  const s = services(c);
  const origin = emailRuntime(s).publicOrigin;
  await withOrg(s.db, c.get('orgId'), async (tx) => {
    const current = await getMailbox(tx, id, true);
    assertIfMatch(c, etagOf(mailboxJson(current, origin)));
    await deleteMailbox(tx, current, s.now());
  });
  return c.body(null, 204);
});

// Threads and mails -----------------------------------------------------------------------------------

routes.openapi(email.listEmailThreads, async (c) => {
  const query = c.req.valid('query');
  const page = await withOrg(services(c).db, c.get('orgId'), (tx) =>
    listThreads(tx, {
      limit: query.limit,
      ...(query.cursor === undefined ? {} : { after: positionOf(query.cursor) }),
      ...(query.mailbox_id === undefined ? {} : { mailboxId: query.mailbox_id }),
      ...(query.contact_id === undefined ? {} : { contactId: query.contact_id }),
    }),
  );
  c.header('cache-control', 'no-store');
  return c.json({ items: page.items.map(threadJson), next_cursor: cursorOf(page.next) }, 200);
});

routes.openapi(email.listEmailThreadMessages, async (c) => {
  const { id } = c.req.valid('param');
  const query = c.req.valid('query');
  const page = await withOrg(services(c).db, c.get('orgId'), (tx) =>
    listMessages(tx, id, {
      limit: query.limit,
      ...(query.cursor === undefined ? {} : { after: positionOf(query.cursor) }),
    }),
  );
  c.header('cache-control', 'no-store');
  return c.json(
    { items: page.items.map((one) => messageJson(one.row, one.attachments)), next_cursor: cursorOf(page.next) },
    200,
  );
});

routes.openapi(email.getEmailMessage, async (c) => {
  const { id } = c.req.valid('param');
  const one = await withOrg(services(c).db, c.get('orgId'), (tx) => getMessage(tx, id));
  c.header('cache-control', 'no-store');
  return c.json(messageJson(one.row, one.attachments), 200);
});

routes.openapi(email.getEmailAttachmentFile, async (c) => {
  const { id, attachment_id } = c.req.valid('param');
  const s = services(c);
  const file = await withOrg(s.db, c.get('orgId'), (tx) => getAttachment(tx, id, attachment_id));
  for (const { adapter } of storesThatMayHold(s.adapters)) {
    if ((await adapter.head(file.storage_key)) !== null) {
      const ttl = UPLOAD_LIMITS.SIGNED_GET_TTL_SECONDS;
      const expiresAt = signedUrlExpiry(s.now(), ttl);
      return answerSignedUrl(c, await adapter.signGet(file.storage_key, ttl, file.file_name), expiresAt);
    }
  }
  s.logger.warn('an email attachment is in no store', { attachment: file.id });
  throw new DomainError('not_found', 'This file is no longer kept.');
});

routes.openapi(email.getEmailMessageBody, async (c) => {
  const { id } = c.req.valid('param');
  const s = services(c);
  const text = await withOrg(s.db, c.get('orgId'), (tx) => messageText(s, tx, id));
  c.header('cache-control', 'no-store');
  return c.json({ id, text }, 200);
});

// The inbound webhook ---------------------------------------------------------------------------------

routes.openapi(emailInboundHook, async (c) => {
  const outcome = await takeInbound(services(c), c.req.valid('param').routeToken, {
    authorization: c.req.header('authorization'),
    body: new Uint8Array(await c.req.arrayBuffer()),
  });
  return c.json(outcome, 200);
});
