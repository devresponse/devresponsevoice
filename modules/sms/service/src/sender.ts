// Which number a text goes from, and the carrier and account it goes through (contracts
// vendors/carrier.ts; review items 64, 65; Q199, Q202, Q247, Q265). A text goes out from one of the
// organization's numbers (`core.phone_numbers`, read as the sms module), through the carrier that holds
// it (`carrier`), bound with the credential of the account that holds it (`credential_id`, read with
// `byId`): never the active `carrier` binding, never `credentialFor`. When that carrier or account
// can't be used the text waits or fails; it never moves to another carrier or account.

import {
  CARRIER_STATUS_URL_PARAMS,
  type Carrier,
  type Credential,
  type E164,
  type PaidBy,
  paidBy,
} from '@devresponse/voice-contracts';
import { sql } from 'kysely';
import type { SmsDeps } from './deps.ts';
import type { SmsTrx } from './scope.ts';

export interface NumberRow {
  id: string;
  org_id: string;
  e164: string;
  carrier: string;
  credential_id: string;
}

const NUMBER_COLUMNS = ['id', 'org_id', 'e164', 'carrier', 'credential_id'] as const;

/**
 * The organization's number a text goes from: `from` when given (any number of the organization's
 * with that E.164, as caller verification has always taken the number on the call); else the number of
 * the thread with `to` that wrote last; else the first number not released that can text, else the
 * first number not released. Null when there is none. Inside the sms module, as the organization.
 */
export async function numberFor(
  trx: SmsTrx,
  orgId: string,
  input: { from?: string | undefined; to?: string | undefined },
): Promise<NumberRow | null> {
  if (input.from !== undefined) {
    const row = await trx
      .selectFrom('core.phone_numbers')
      .select(NUMBER_COLUMNS)
      .where('org_id', '=', orgId)
      .where('e164', '=', input.from)
      .executeTakeFirst();
    return row ?? null;
  }
  if (input.to !== undefined) {
    const thread = await trx
      .selectFrom('sms.threads as t')
      .innerJoin('core.phone_numbers as n', (join) =>
        join.onRef('n.org_id', '=', 't.org_id').onRef('n.id', '=', 't.phone_number_id'),
      )
      .select(['n.id', 'n.org_id', 'n.e164', 'n.carrier', 'n.credential_id'])
      .where('t.org_id', '=', orgId)
      .where('t.other_e164', '=', input.to)
      .where('n.released_at', 'is', null)
      .orderBy('t.last_message_at', 'desc')
      .orderBy('t.id', 'desc')
      .executeTakeFirst();
    if (thread !== undefined) return thread;
  }
  const row = await trx
    .selectFrom('core.phone_numbers')
    .select(NUMBER_COLUMNS)
    .where('org_id', '=', orgId)
    .where('released_at', 'is', null)
    .orderBy(sql`'sms' = any(capabilities)`, 'desc')
    .orderBy('created_at')
    .orderBy('id')
    .executeTakeFirst();
  return row ?? null;
}

/** The number's row by ID, as the organization. */
export async function numberById(trx: SmsTrx, orgId: string, id: string): Promise<NumberRow | null> {
  const row = await trx
    .selectFrom('core.phone_numbers')
    .select(NUMBER_COLUMNS)
    .where('org_id', '=', orgId)
    .where('id', '=', id)
    .executeTakeFirst();
  return row ?? null;
}

export interface BoundCarrier {
  carrier: Carrier;
  carrierId: string;
  credential: Credential;
  paidBy: PaidBy;
}

/**
 * The carrier that holds the number, bound to the credential of the account that holds it, or null
 * when either can't be had: no adapter coded for that carrier, the credential removed, or its key
 * unreadable or its store down (OwnCarrierUnavailableError `unreadable`, Q247).
 */
export async function carrierFor(deps: SmsDeps, number: NumberRow): Promise<BoundCarrier | null> {
  let credential: Credential | null;
  try {
    credential = await deps.credentials().byId(number.credential_id);
  } catch {
    return null;
  }
  if (credential === null) return null;
  const carrier = deps.adapters().adapter('carrier', number.carrier, { credential });
  if (carrier === null) return null;
  return { carrier, carrierId: number.carrier, credential, paidBy: paidBy(credential) };
}

/** Logs once per process that texts go without a status URL. */
const warned = new WeakSet<object>();

/**
 * The text's status webhook (Carrier.sendText; contracts Q265): `/hooks/{carrier}/{routeToken}/sms`
 * with the route token of the credential that sends it, and the sending number as `number`, so the
 * status is counted for this organization. Undefined without a public origin, with one warning.
 */
export function statusUrl(deps: SmsDeps, bound: BoundCarrier, from: string, orgId: string): string | undefined {
  const origin = deps.publicOrigin();
  if (origin === undefined) {
    const key = deps.logger();
    if (!warned.has(key)) {
      warned.add(key);
      deps.logger().warn('VOICE_PUBLIC_ORIGIN is not set, so texts go out without a status URL', { orgId });
    }
    return undefined;
  }
  let end = origin.length;
  while (end > 0 && origin[end - 1] === '/') end -= 1;
  const path = `/hooks/${encodeURIComponent(bound.carrierId)}/${encodeURIComponent(bound.credential.routeToken)}/sms`;
  return `${origin.slice(0, end)}${path}?${CARRIER_STATUS_URL_PARAMS.number}=${encodeURIComponent(from as E164)}`;
}
