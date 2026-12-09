// Opening and unwrapping transactions (design 12 "Tenant isolation"; contracts `OrgTransaction`, Q24).
//
// `withOrg(db, orgId, work)` runs `work` in one transaction as the organization: it switches to the
// voice_app role and sets voice.org_id with SET LOCAL semantics, so forced row-level security shows
// and accepts only that organization's rows, and both settings end with the transaction. `work`
// gets the contracts' opaque `OrgTransaction`, whose `orgId` is the organization; only this package
// turns it back into a Kysely transaction (`orgDb`). Every domain service method takes the handle
// first and passes it on, so one tool call, API request or job step is one transaction.
//
// `withPlatform(db, work)` is the same for work outside any organization (voice_platform role):
// operator routes, jobs that span organizations, vendor bindings and health, operator events.
//
// A handle works only while its transaction is open: unwrapping it after `work` settles throws, so a
// handle kept past its transaction can't run a query outside it.

import type { OrgId, OrgTransaction } from '@devresponse/voice-contracts';
import { IdSchema } from '@devresponse/voice-contracts';
import { type IsolationLevel, type Kysely, sql, type Transaction } from 'kysely';
import { DB_ROLES } from './roles.ts';
import type { VoiceDatabase } from './tables.ts';

/** The transaction-local setting row-level security reads (`voice_current_org()`). */
export const ORG_SETTING = 'voice.org_id';

declare const platformTransaction: unique symbol;

/**
 * An open transaction outside any organization, as the platform role (`withPlatform`). Opaque, like
 * `OrgTransaction`; `platformDb` unwraps it. W1-EVT's operator events take it (contracts `EventSink`).
 */
export interface PlatformTransaction {
  readonly [platformTransaction]: true;
}

export interface TransactionOptions {
  /** Default: the database's, read committed. */
  isolation?: IsolationLevel;
}

interface Opened {
  // biome-ignore lint/suspicious/noExplicitAny: each caller widens the type with orgDb<DB>()
  trx: Transaction<any>;
  open: boolean;
}

const opened = new WeakMap<object, Opened>();

async function run<H extends object, T>(
  db: Kysely<unknown>,
  role: string,
  orgId: OrgId | null,
  handle: H,
  work: (handle: H) => Promise<T>,
  options: TransactionOptions,
): Promise<T> {
  let builder = db.transaction();
  if (options.isolation !== undefined) builder = builder.setIsolationLevel(options.isolation);
  return builder.execute(async (trx) => {
    // set_config(…, true) is SET LOCAL: both end with this transaction, so a pooled connection
    // never carries a role or an organization into the next one.
    await sql`select set_config('role', ${role}, true), set_config(${ORG_SETTING}, ${orgId ?? ''}, true)`.execute(trx);
    const entry: Opened = { trx, open: true };
    opened.set(handle, entry);
    try {
      return await work(handle);
    } finally {
      entry.open = false;
    }
  });
}

/**
 * Runs `work` in one transaction as the organization. The transaction commits when `work` resolves
 * and rolls back when it throws. Throws a TypeError for an organization ID that IdSchema refuses.
 */
export function withOrg<T>(
  db: Kysely<unknown> | Kysely<VoiceDatabase>,
  orgId: OrgId,
  work: (tx: OrgTransaction) => Promise<T>,
  options: TransactionOptions = {},
): Promise<T> {
  if (!IdSchema.safeParse(orgId).success) {
    return Promise.reject(new TypeError(`withOrg: not an organization ID: ${JSON.stringify(orgId)}`));
  }
  const handle = Object.freeze({ orgId }) as OrgTransaction;
  return run(db as Kysely<unknown>, DB_ROLES.app, orgId, handle, work, options);
}

/** Runs `work` in one transaction as the platform, outside any organization. */
export function withPlatform<T>(
  db: Kysely<unknown> | Kysely<VoiceDatabase>,
  work: (tx: PlatformTransaction) => Promise<T>,
  options: TransactionOptions = {},
): Promise<T> {
  const handle = Object.freeze({}) as PlatformTransaction;
  return run(db as Kysely<unknown>, DB_ROLES.platform, null, handle, work, options);
}

function unwrap<DB>(handle: object, what: string): Transaction<DB> {
  const entry = opened.get(handle);
  if (entry === undefined) throw new TypeError(`${what}: not a handle withOrg or withPlatform opened`);
  if (!entry.open) throw new Error(`${what}: the transaction has ended; use the handle only inside its work`);
  return entry.trx as Transaction<DB>;
}

/**
 * The Kysely transaction behind an organization's handle. Pass your package's table types to widen
 * it: `orgDb<KnowledgeTables & VoiceDatabase>(tx)`.
 */
export function orgDb<DB = VoiceDatabase>(tx: OrgTransaction): Transaction<DB> {
  return unwrap<DB>(tx, 'orgDb');
}

/** The Kysely transaction behind a platform handle. */
export function platformDb<DB = VoiceDatabase>(tx: PlatformTransaction): Transaction<DB> {
  return unwrap<DB>(tx, 'platformDb');
}

/**
 * The Kysely transaction behind either kind of handle, for code that serves both, such as sending a
 * job in the caller's transaction (packages/jobs, `SendOptions.tx`). Domain code uses `orgDb` or
 * `platformDb`, which say which kind they take.
 */
export function transactionOf<DB = VoiceDatabase>(handle: OrgTransaction | PlatformTransaction): Transaction<DB> {
  return unwrap<DB>(handle, 'transactionOf');
}

/** Whether a value is a handle this package opened and whose transaction is still open. */
export function isOpenTransaction(handle: unknown): boolean {
  return typeof handle === 'object' && handle !== null && opened.get(handle)?.open === true;
}
