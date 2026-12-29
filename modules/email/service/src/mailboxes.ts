// An organization's mailboxes (/v1/email/mailboxes): the addresses it receives its contacts' mail at
// and writes to them from. Each has a route token, which names it in the inbound webhook's URL; a mailbox
// on a domain the deployment sends from (EMAIL_SENDING_DOMAINS) is verified when added, and its mail
// goes from its own address. A mailbox with mail is disabled rather than deleted, and adding its address
// again enables it.

import { randomBytes } from 'node:crypto';
import { DomainError, type OrgTransaction } from '@devresponse/voice-contracts';
import { newPrefixedId } from '@devresponse/voice-core';
import type { Selectable } from 'kysely';
import { type EmailDb, type EmailTrx, scoped } from './scope.ts';
import { normalizeAddress } from './text.ts';

export type MailboxRow = Selectable<EmailDb['email.mailboxes']>;

/** A new route token: 32 URL-safe characters, 192 random bits. */
export function newRouteToken(): string {
  return randomBytes(24).toString('base64url');
}

/** The inbound webhook's URL for a mailbox, or null while the public origin isn't set. */
export function inboundUrl(origin: string | undefined, routeToken: string): string | null {
  if (origin === undefined) return null;
  let end = origin.length;
  while (end > 0 && origin[end - 1] === '/') end -= 1;
  return `${origin.slice(0, end)}/hooks/email/${routeToken}`;
}

/** A mailbox as the API shows it. */
export function mailboxJson(row: MailboxRow, origin: string | undefined) {
  return {
    id: row.id,
    address: row.address,
    display_name: row.display_name,
    receives: row.receives,
    sends: row.sends,
    enabled: row.disabled_at === null,
    verified_at: row.verified_at?.toISOString() ?? null,
    inbound_url: inboundUrl(origin, row.route_token),
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

/** Whether the deployment sends from the address's domain. */
export function onSendingDomain(address: string, domains: readonly string[]): boolean {
  const domain = address.split('@')[1] ?? '';
  return domains.some((one) => domain === one);
}

export async function listMailboxes(
  tx: OrgTransaction,
  options: { limit: number; after?: string },
): Promise<{ items: MailboxRow[]; nextAfter: string | null }> {
  return scoped(tx, async (trx) => {
    let query = trx
      .selectFrom('email.mailboxes')
      .selectAll()
      .orderBy('id')
      .limit(options.limit + 1);
    if (options.after !== undefined) query = query.where('id', '>', options.after);
    const rows = await query.execute();
    const items = rows.slice(0, options.limit);
    return { items, nextAfter: rows.length > options.limit ? (items.at(-1)?.id ?? null) : null };
  });
}

/** One mailbox of the organization, locked for a change when `forUpdate`; `not_found` when it has none. */
export async function getMailbox(tx: OrgTransaction, id: string, forUpdate = false): Promise<MailboxRow> {
  const row = await scoped(tx, (trx) => {
    const query = trx.selectFrom('email.mailboxes').selectAll().where('id', '=', id);
    return (forUpdate ? query.forUpdate() : query).executeTakeFirst();
  });
  if (row === undefined) throw new DomainError('not_found', 'No mailbox with that ID.');
  return row;
}

/**
 * Adds a mailbox, or enables the organization's disabled one with that address. Throws `conflict` for
 * an address another mailbox has, in this organization or another (unique across the deployment, since
 * the receiving service routes by address); the caller's transaction then rolls back.
 */
export async function createMailbox(
  tx: OrgTransaction,
  input: { address: string; display_name: string | null; receives: boolean; sends: boolean },
  options: { now: Date; sendingDomains: readonly string[] },
): Promise<MailboxRow> {
  const address = normalizeAddress(input.address);
  if (address === null) throw new DomainError('invalid_input', 'Give an email address, such as hello@example.com.');
  const verified = onSendingDomain(address, options.sendingDomains) ? options.now : null;
  return scoped(tx, async (trx) => {
    const mine = await trx
      .selectFrom('email.mailboxes')
      .selectAll()
      .where('address', '=', address)
      .forUpdate()
      .executeTakeFirst();
    if (mine !== undefined) {
      if (mine.disabled_at === null) throw new DomainError('conflict', `${address} is a mailbox already.`);
      return trx
        .updateTable('email.mailboxes')
        .set({
          disabled_at: null,
          display_name: input.display_name,
          receives: input.receives,
          sends: input.sends,
          verified_at: mine.verified_at ?? verified,
        })
        .where('id', '=', mine.id)
        .returningAll()
        .executeTakeFirstOrThrow();
    }
    return trx
      .insertInto('email.mailboxes')
      .values({
        id: newPrefixedId('emb', options.now.getTime()),
        org_id: tx.orgId,
        address,
        route_token: newRouteToken(),
        display_name: input.display_name,
        receives: input.receives,
        sends: input.sends,
        verified_at: verified,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  });
}

export async function updateMailbox(
  tx: OrgTransaction,
  current: MailboxRow,
  patch: { display_name?: string | null; receives?: boolean; sends?: boolean; enabled?: boolean },
  now: Date,
): Promise<MailboxRow> {
  return scoped(tx, (trx) =>
    trx
      .updateTable('email.mailboxes')
      .set({
        ...(patch.display_name === undefined ? {} : { display_name: patch.display_name }),
        ...(patch.receives === undefined ? {} : { receives: patch.receives }),
        ...(patch.sends === undefined ? {} : { sends: patch.sends }),
        ...(patch.enabled === undefined ? {} : { disabled_at: patch.enabled ? null : (current.disabled_at ?? now) }),
      })
      .where('id', '=', current.id)
      .returningAll()
      .executeTakeFirstOrThrow(),
  );
}

/** Deletes a mailbox without threads; disables one with threads, which keep it until their retention ends. */
export async function deleteMailbox(
  tx: OrgTransaction,
  current: MailboxRow,
  now: Date,
): Promise<'deleted' | 'disabled'> {
  return scoped(tx, async (trx) => {
    const used = await trx
      .selectFrom('email.threads')
      .select('id')
      .where('mailbox_id', '=', current.id)
      .limit(1)
      .executeTakeFirst();
    if (used !== undefined) {
      await trx
        .updateTable('email.mailboxes')
        .set({ disabled_at: current.disabled_at ?? now })
        .where('id', '=', current.id)
        .execute();
      return 'disabled';
    }
    await trx.deleteFrom('email.mailboxes').where('id', '=', current.id).execute();
    return 'deleted';
  });
}

/**
 * The mailbox a new mail to a contact goes from: the organization's enabled mailbox that sends, a
 * verified one first, then the oldest. Null when it has none.
 */
export async function sendingMailbox(trx: EmailTrx): Promise<MailboxRow | null> {
  const row = await trx
    .selectFrom('email.mailboxes')
    .selectAll()
    .where('sends', '=', true)
    .where('disabled_at', 'is', null)
    .orderBy((eb) => eb.case().when('verified_at', 'is not', null).then(0).else(1).end())
    .orderBy('created_at')
    .orderBy('id')
    .executeTakeFirst();
  return row ?? null;
}
