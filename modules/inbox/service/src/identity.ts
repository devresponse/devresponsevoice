// Who a conversation is with (db/README.md, "The inbox"). A conversation is a contact's when core knows
// one; before that, its items group by identity: the other party's number, address or messaging
// account, or for a website chat the chat conversation itself. The inbox reads core directly (every
// module may) to find the contact an identity belongs to, followed through merges, the way chat's
// contacts.ts does, so a call, a text and a chat from one person meet in one conversation even when a
// channel module hasn't linked its record yet.

import type { InboxTrx } from './scope.ts';

export type IdentityKind = 'phone' | 'email' | 'telegram' | 'whatsapp' | 'chat_visitor';

/** A way the other party is reached, as core.contact_identities names it. */
export interface Identity {
  kind: IdentityKind;
  value: string;
}

const KINDS: ReadonlySet<string> = new Set(['phone', 'email', 'telegram', 'whatsapp', 'chat_visitor']);
const E164 = /^\+[1-9]\d{1,14}$/;

/** An email address as core normalizes it: the address inside `Name <…>`, trimmed, lower case. */
export function emailNorm(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const inside = /<([^<>]+)>/.exec(raw)?.[1] ?? raw;
  const norm = inside.trim().toLowerCase();
  return norm.includes('@') ? norm : null;
}

export function phoneNorm(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const norm = raw.trim();
  return E164.test(norm) ? norm : null;
}

/** Reads `{kind, value_norm}` pairs from an event payload, dropping what isn't one. */
export function identitiesFrom(list: unknown): Identity[] {
  if (!Array.isArray(list)) return [];
  const out: Identity[] = [];
  for (const one of list) {
    const { kind, value_norm } = (one ?? {}) as Record<string, unknown>;
    if (typeof kind !== 'string' || !KINDS.has(kind) || typeof value_norm !== 'string' || value_norm === '') continue;
    out.push({ kind: kind as IdentityKind, value: value_norm });
  }
  return out;
}

/** Best first: number, address, messaging account, website visitor. */
export function ranked(identities: readonly Identity[]): Identity[] {
  const order: Record<IdentityKind, number> = { phone: 0, email: 1, telegram: 2, whatsapp: 3, chat_visitor: 4 };
  return [...identities].sort((a, b) => order[a.kind] - order[b.kind]);
}

/** `phone:+1…`, `email:…`, `telegram:…`, `whatsapp:…`, `chat:<chat conversation id>`. */
export function identityKey(identity: Identity): string {
  return identity.kind === 'chat_visitor' ? `chat:${identity.value}` : `${identity.kind}:${identity.value}`;
}

/** The identity an identity key names, or null for a key that names none (`call:<id>`). */
export function identityOfKey(key: string | null): Identity | null {
  if (key === null) return null;
  const at = key.indexOf(':');
  if (at <= 0) return null;
  const prefix = key.slice(0, at);
  const value = key.slice(at + 1);
  if (value === '') return null;
  if (prefix === 'chat') return { kind: 'chat_visitor', value };
  return KINDS.has(prefix) && prefix !== 'chat_visitor' ? { kind: prefix as IdentityKind, value } : null;
}

/** Merges followed at most: a longer chain is a loop or a bug, and the link stays where it got. */
const MERGE_HOPS = 10;

/** The contact `id` was merged into, at the end of the chain; null when it no longer exists. */
export async function survivorOf(trx: InboxTrx, id: string): Promise<string | null> {
  let current = id;
  for (let hop = 0; hop < MERGE_HOPS; hop += 1) {
    const row = await trx
      .selectFrom('core.contacts')
      .select('merged_into_id')
      .where('id', '=', current)
      .executeTakeFirst();
    if (row === undefined) return null;
    if (row.merged_into_id === null) return current;
    current = row.merged_into_id;
  }
  return current;
}

/** The contact core gives one of these identities now, best first, or null. */
export async function contactOf(trx: InboxTrx, identities: readonly Identity[]): Promise<string | null> {
  for (const identity of ranked(identities)) {
    const found = await trx
      .selectFrom('core.contact_identities')
      .select('contact_id')
      .where('kind', '=', identity.kind)
      .where('value_norm', '=', identity.value)
      .executeTakeFirst();
    if (found === undefined) continue;
    const contact = await survivorOf(trx, found.contact_id);
    if (contact !== null) return contact;
  }
  return null;
}

/**
 * The contact a record belongs to: the one its module names (followed through merges), else the one
 * core gives its identities.
 */
export async function resolveContact(
  trx: InboxTrx,
  named: string | null,
  identities: readonly Identity[],
): Promise<string | null> {
  if (named !== null) {
    const survivor = await survivorOf(trx, named);
    if (survivor !== null) return survivor;
  }
  return contactOf(trx, identities);
}
