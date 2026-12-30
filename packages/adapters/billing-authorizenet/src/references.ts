// What we write on a sale at Authorize.net and find it again by. It keeps no fields of ours and has no
// record of a payment page, so:
//
// - the invoice number, 20 characters at most, is a short name made from our order's ID, which its lists
//   show and its check for duplicates compares;
// - the description, which the customer reads on the receipt, ends in the IDs themselves;
// - a page's ID holds what its record needs. Nothing in it is secret, and it opens nothing.

import { createHash } from 'node:crypto';
import type { Money, OrgId } from '@devresponse/voice-contracts';
import { z } from 'zod';

const NUMBER_LENGTH = 20;
const DESCRIPTION_LENGTH = 255;

/** The invoice number of the order or the refund: 100 bits of its ID's SHA-256, as capitals and digits. */
export function invoiceNumber(id: string): string {
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  const bytes = createHash('sha256').update(id, 'utf8').digest();
  return Array.from({ length: NUMBER_LENGTH }, (_, index) => alphabet[(bytes[index] ?? 0) % 32]).join('');
}

/** What a sale is for, as its description says. */
export interface Sale {
  /** Our order, or our refund. */
  id: string;
  orgId: OrgId;
  /** The customer agreed that later payments are charged to this card. */
  keepsCard: boolean;
}

const KEEPS_CARD = ', card kept for renewals';

/** The description: what is sold, and the IDs at its end, which are never cut off. */
export function describe(what: string, { id, orgId, keepsCard }: Sale): string {
  const end = ` (${id} for ${orgId}${keepsCard ? KEEPS_CARD : ''})`;
  // Plain characters only: others come back changed.
  const plain = what
    .normalize('NFKD')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/[<>()]/g, ' ');
  return `${plain.slice(0, Math.max(0, DESCRIPTION_LENGTH - end.length)).trim()}${end}`;
}

/** The sale a description names; null for one that isn't ours. */
export function saleOf(description: string | undefined): Sale | null {
  const match = / \(([\w-]+) for ([\w-]+)(, card kept for renewals)?\)$/.exec(description ?? '');
  const [, id, orgId, keeps] = match ?? [];
  return id === undefined || orgId === undefined ? null : { id, orgId, keepsCard: keeps !== undefined };
}

// IDs of what Authorize.net has no record of --------------------------------------------------------------

const encode = (prefix: string, value: unknown): string =>
  `${prefix}${Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')}`;

function decode<T>(prefix: string, id: string, schema: z.ZodType<T>): T | null {
  if (!id.startsWith(prefix)) return null;
  try {
    const found = schema.safeParse(JSON.parse(Buffer.from(id.slice(prefix.length), 'base64url').toString('utf8')));
    return found.success ? found.data : null;
  } catch {
    return null;
  }
}

/** A page: whose it is, and when it stops. */
export interface PageRef {
  orderId: string;
  orgId: OrgId;
  customerId: string;
  expiresAt: Date;
  /**
   * Null for a page that takes a payment. One where nothing is due takes only a card: the newest card the
   * customer had before, or an empty string for none.
   */
  cardBefore: string | null;
}

const PAGE = 'page_';
const PageSchema = z.tuple([z.string(), z.string(), z.string(), z.number(), z.string().nullable()]);

export const pageId = (page: PageRef): string =>
  encode(PAGE, [page.orderId, page.orgId, page.customerId, page.expiresAt.getTime(), page.cardBefore]);

export function pageOf(id: string): PageRef | null {
  const found = decode(PAGE, id, PageSchema);
  if (found === null) return null;
  const [orderId, orgId, customerId, expiresAt, cardBefore] = found;
  return { orderId, orgId, customerId, expiresAt: new Date(expiresAt), cardBefore };
}

/** A charge that was refused before a card was asked: there is none on file, or the card isn't valid. */
export interface UnmadeCharge {
  orderId: string;
  orgId: OrgId;
  customerId: string;
  amount: Money;
  tax: Money;
  at: Date;
}

const UNMADE = 'unmade_';
const UnmadeSchema = z.tuple([
  z.string(),
  z.string(),
  z.string(),
  z.number().int(),
  z.number().int(),
  z.string(),
  z.number(),
]);

export const unmadeId = ({ orderId, orgId, customerId, amount, tax, at }: UnmadeCharge): string =>
  encode(UNMADE, [orderId, orgId, customerId, amount.amountMinor, tax.amountMinor, amount.currency, at.getTime()]);

export function unmadeOf(id: string): UnmadeCharge | null {
  const found = decode(UNMADE, id, UnmadeSchema);
  if (found === null) return null;
  const [orderId, orgId, customerId, amount, tax, currency, at] = found;
  return {
    orderId,
    orgId,
    customerId,
    amount: { amountMinor: amount, currency },
    tax: { amountMinor: tax, currency },
    at: new Date(at),
  };
}

const VOID = 'void_';

/** The refund that a payment taken back before it settled is. */
export const voidId = (transactionId: string): string => `${VOID}${transactionId}`;
export const voidedOf = (id: string): string | null =>
  id.startsWith(VOID) && isTransactionId(id.slice(VOID.length)) ? id.slice(VOID.length) : null;

/** `0` is what a request that made no transaction is answered. */
export const isTransactionId = (id: string | undefined): id is string => /^[1-9]\d{0,19}$/.test(id ?? '');
