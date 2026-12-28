// Opening transactions and running a module's work inside them (design 12 "Tenant isolation";
// db/README.md, "Rules"; contracts `OrgTransaction`).
//
// `withOrg(db, orgId, work)` opens one transaction for an organization: it sets voice.org_id with SET
// LOCAL semantics, so forced row-level security shows and accepts only that organization's rows.
// `withPlatform(db, work)` opens one outside any organization. Both start in voice_none, which may do
// nothing: a module's code runs its queries inside `inModule(tx, '<module>', work)`, which switches the
// transaction to that module's role (voice_<module>, or voice_<module>_platform for a platform
// transaction) and back again when `work` settles. So each module's queries run only as its own role,
// and Postgres refuses a query into another module's schema; core is readable by every module.
//
// While every module shares one database, one transaction may pass through several modules, as one
// tool call does when it books an appointment and records the call's progress: each module's service
// enters its own module, and the work stays one transaction. A module moved to its own database takes
// that path through events instead.
//
// A handle works only while its transaction is open: using it after `work` settles throws, so a handle
// kept past its transaction can't run a query outside it.

import { AsyncLocalStorage } from 'node:async_hooks';
import type { OrgId, OrgTransaction } from '@devresponse/voice-contracts';
import { IdSchema } from '@devresponse/voice-contracts';
import { type IsolationLevel, type Kysely, sql, type Transaction } from 'kysely';
import { isModuleName, type ModuleName, modulePlatformRole, moduleRole } from './modules.ts';
import { DB_ROLES } from './roles.ts';
import type { AllTables } from './schema/index.ts';

/** The transaction-local setting row-level security reads (`voice.current_org()`). */
export const ORG_SETTING = 'voice.org_id';

declare const platformTransaction: unique symbol;

/** An open transaction outside any organization (`withPlatform`). Opaque, like `OrgTransaction`. */
export interface PlatformTransaction {
  readonly [platformTransaction]: true;
}

export type AnyTransaction = OrgTransaction | PlatformTransaction;

export interface TransactionOptions {
  /** Default: the database's, read committed. */
  isolation?: IsolationLevel;
}

interface Opened {
  // biome-ignore lint/suspicious/noExplicitAny: each caller widens the type
  trx: Transaction<any>;
  open: boolean;
  platform: boolean;
  orgId: OrgId | null;
  /** The role the transaction runs as now. */
  role: string;
  /** The modules entered, innermost last. */
  modules: ModuleName[];
}

const opened = new WeakMap<object, Opened>();
/** Which handles the current async path is inside a module of, so concurrent use is caught. */
const inside = new AsyncLocalStorage<ReadonlySet<object>>();

async function run<H extends object, T>(
  db: Kysely<unknown>,
  orgId: OrgId | null,
  handle: H,
  work: (handle: H) => Promise<T>,
  options: TransactionOptions,
): Promise<T> {
  let builder = db.transaction();
  if (options.isolation !== undefined) builder = builder.setIsolationLevel(options.isolation);
  return builder.execute(async (trx) => {
    // set_config(…, true) is SET LOCAL: both end with this transaction, so a pooled connection never
    // carries a role or an organization into the next one.
    await sql`select set_config('role', ${DB_ROLES.none}, true), set_config(${ORG_SETTING}, ${orgId ?? ''}, true)`.execute(
      trx,
    );
    const entry: Opened = { trx, open: true, platform: orgId === null, orgId, role: DB_ROLES.none, modules: [] };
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
  db: Kysely<unknown> | Kysely<AllTables>,
  orgId: OrgId,
  work: (tx: OrgTransaction) => Promise<T>,
  options: TransactionOptions = {},
): Promise<T> {
  if (!IdSchema.safeParse(orgId).success) {
    return Promise.reject(new TypeError(`withOrg: not an organization ID: ${JSON.stringify(orgId)}`));
  }
  const handle = Object.freeze({ orgId }) as OrgTransaction;
  return run(db as Kysely<unknown>, orgId, handle, work, options);
}

/** Runs `work` in one transaction outside any organization. */
export function withPlatform<T>(
  db: Kysely<unknown> | Kysely<AllTables>,
  work: (tx: PlatformTransaction) => Promise<T>,
  options: TransactionOptions = {},
): Promise<T> {
  const handle = Object.freeze({}) as PlatformTransaction;
  return run(db as Kysely<unknown>, null, handle, work, options);
}

function entryOf(handle: object, what: string): Opened {
  const entry = opened.get(handle);
  if (entry === undefined) throw new TypeError(`${what}: not a handle withOrg or withPlatform opened`);
  if (!entry.open) throw new Error(`${what}: the transaction has ended; use the handle only inside its work`);
  return entry;
}

async function setRole(entry: Opened, role: string): Promise<void> {
  if (entry.role === role) return;
  await sql`select set_config('role', ${role}, true)`.execute(entry.trx);
  entry.role = role;
}

/**
 * Runs `work` as `module` inside the transaction `tx`: as voice_<module> in an organization's
 * transaction, as voice_<module>_platform in a platform one. `work` gets the Kysely transaction; when
 * it settles, the transaction goes back to the role it had. Calls nest, so a module's service may call
 * another module's. Two modules' work may not run at the same time on one transaction: that throws.
 */
export async function inModule<T, DB = AllTables>(
  tx: AnyTransaction,
  module: ModuleName,
  work: (db: Transaction<DB>) => Promise<T>,
): Promise<T> {
  const entry = entryOf(tx, 'inModule');
  if (!isModuleName(module)) throw new TypeError(`inModule: not a module: ${JSON.stringify(module)}`);
  const path = inside.getStore();
  const mine = path?.has(tx) === true;
  if (entry.modules.length > 0 && !mine) {
    throw new Error(
      `inModule: ${module} entered while ${entry.modules.at(-1)} runs on the same transaction; run the two one after the other`,
    );
  }
  const previous = entry.role;
  const role = entry.platform ? modulePlatformRole(module) : moduleRole(module);
  await setRole(entry, role);
  entry.modules.push(module);
  const next = new Set(path ?? []);
  next.add(tx);
  let failed = false;
  let result: T;
  let restoreError: unknown;
  try {
    result = await inside.run(next, () => work(entry.trx as Transaction<DB>));
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    entry.modules.pop();
    // After a failed statement the transaction is aborted and refuses every query until it rolls back,
    // which the failure already causes; only a failure of its own is worth reporting.
    if (entry.open)
      restoreError = await setRole(entry, previous).then(
        () => undefined,
        (error: unknown) => error,
      );
  }
  if (restoreError !== undefined && !failed) throw restoreError;
  return result;
}

/**
 * Like inModule, but always as voice_<module>_platform, even in an organization's transaction. Only
 * for a module's own bookkeeping that is not any one organization's, such as recording which events it
 * has applied (outbox.ts).
 */
export async function inModulePlatform<T, DB = AllTables>(
  tx: AnyTransaction,
  module: ModuleName,
  work: (db: Transaction<DB>) => Promise<T>,
): Promise<T> {
  const entry = entryOf(tx, 'inModulePlatform');
  if (!isModuleName(module)) throw new TypeError(`inModulePlatform: not a module: ${JSON.stringify(module)}`);
  if (entry.modules.length > 0 && inside.getStore()?.has(tx) !== true) {
    throw new Error(`inModulePlatform: ${module} entered while ${entry.modules.at(-1)} runs on the same transaction`);
  }
  const previous = entry.role;
  await setRole(entry, modulePlatformRole(module));
  try {
    return await work(entry.trx as Transaction<DB>);
  } finally {
    if (entry.open) await setRole(entry, previous).catch(() => undefined);
  }
}

/** The module the transaction runs as now, or null outside any module. */
export function currentModule(tx: AnyTransaction): ModuleName | null {
  return entryOf(tx, 'currentModule').modules.at(-1) ?? null;
}

/** Whether `tx` is a platform transaction (`withPlatform`). */
export function isPlatformTransaction(tx: AnyTransaction): tx is PlatformTransaction {
  return entryOf(tx, 'isPlatformTransaction').platform;
}

/** The organization of an organization's transaction, or null for a platform one. */
export function orgOf(tx: AnyTransaction): OrgId | null {
  return entryOf(tx, 'orgOf').orgId;
}

/**
 * The Kysely transaction behind an organization's handle, as whatever role it runs as now. Module
 * code takes its transaction from `inModule` instead, which says which module it is.
 */
export function orgDb<DB = AllTables>(tx: OrgTransaction): Transaction<DB> {
  return entryOf(tx, 'orgDb').trx as Transaction<DB>;
}

/** The Kysely transaction behind a platform handle, as whatever role it runs as now. */
export function platformDb<DB = AllTables>(tx: PlatformTransaction): Transaction<DB> {
  return entryOf(tx, 'platformDb').trx as Transaction<DB>;
}

/** The Kysely transaction behind either kind of handle (sending a job in the caller's transaction). */
export function transactionOf<DB = AllTables>(handle: AnyTransaction): Transaction<DB> {
  return entryOf(handle, 'transactionOf').trx as Transaction<DB>;
}

/** Whether a value is a handle this package opened and whose transaction is still open. */
export function isOpenTransaction(handle: unknown): boolean {
  return typeof handle === 'object' && handle !== null && opened.get(handle)?.open === true;
}
