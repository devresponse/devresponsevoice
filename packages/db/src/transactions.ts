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
import {
  type IsolationLevel,
  type Kysely,
  type KyselyPlugin,
  type PluginTransformQueryArgs,
  type PluginTransformResultArgs,
  type QueryResult,
  type RootOperationNode,
  sql,
  type Transaction,
  type UnknownRow,
} from 'kysely';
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

/** One module's work on a transaction: an inModule or inModulePlatform call that has not settled. */
interface Frame {
  module: ModuleName;
  /** The role the frame runs as: voice_<module> or voice_<module>_platform. */
  role: string;
  /** False once the frame's work has settled: its handle then refuses every query. */
  open: boolean;
}

interface Opened {
  // biome-ignore lint/suspicious/noExplicitAny: each caller widens the type
  trx: Transaction<any>;
  open: boolean;
  platform: boolean;
  orgId: OrgId | null;
  /** The modules entered, innermost last. Only the innermost one may run a query or enter another. */
  frames: Frame[];
}

/** How long a transaction's work may take, in milliseconds; 0 is no limit. */
export interface TransactionLimits {
  /** One statement (statement_timeout). */
  statementMs: number;
  /** Between two statements (idle_in_transaction_session_timeout): then Postgres ends the connection. */
  idleMs: number;
}

const limitsOf = new WeakMap<object, TransactionLimits>();

/**
 * Holds every transaction `withOrg` and `withPlatform` open on `db` to `limits`, so one that hangs gives
 * its connection and its locks back. Set in each transaction rather than on the connection, which
 * PgBouncer shares.
 */
export function limitTransactions(db: object, limits: TransactionLimits): void {
  limitsOf.set(db, limits);
}

const opened = new WeakMap<object, Opened>();
/**
 * For each handle, the frame the current async path runs inside, so a call can tell whether it comes
 * from the innermost frame (it may nest) or from beside it (two modules at once: refused).
 */
const inside = new AsyncLocalStorage<ReadonlyMap<object, Frame>>();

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
    const limits = limitsOf.get(db);
    const timeouts =
      limits === undefined
        ? sql``
        : sql`, set_config('statement_timeout', ${String(limits.statementMs)}, true),
              set_config('idle_in_transaction_session_timeout', ${String(limits.idleMs)}, true)`;
    await sql`select set_config('role', ${DB_ROLES.none}, true), set_config(${ORG_SETTING}, ${orgId ?? ''}, true)${timeouts}`.execute(
      trx,
    );
    const entry: Opened = { trx, open: true, platform: orgId === null, orgId, frames: [] };
    opened.set(handle, entry);
    try {
      return await work(handle);
    } finally {
      entry.open = false;
      for (const frame of entry.frames) frame.open = false;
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

/** A table of module M, or of core, which every module reads: `calls.calls`, `core.orgs`. */
export type ModuleTableName<M extends ModuleName> = `${M}.${string}` | `core.${string}`;

/** The tables module M's code may name: its own schema's and core's (db/README.md, "Rules"). */
export type ModuleTables<M extends ModuleName> = {
  [K in keyof AllTables as K extends ModuleTableName<M> ? K : never]: AllTables[K];
};

/** The Kysely transaction module M's code gets from inModule. */
export type ModuleTransaction<M extends ModuleName> = Transaction<ModuleTables<M>>;

/**
 * What a database type handed to inModule may hold: tables of module M and core only, typed as the
 * caller likes (a module may refine a generated column type, such as a JSON column's shape). A table
 * of any other module makes its entry `never`, so `DB extends OnlyTablesOf<M, DB>` fails to compile.
 * Overloads rather than a default type argument, since TypeScript can't prove a default
 * `ModuleTables<M>` meets this constraint for every M.
 */
export type OnlyTablesOf<M extends ModuleName, DB> = {
  [K in keyof DB]: K extends ModuleTableName<M> ? DB[K] : never;
};

async function setRole(entry: Opened, role: string): Promise<void> {
  // Always sent, never skipped as "already that role": code may have switched the role itself
  // (the job queue's sends do), so what this package last set is not proof of the role in force.
  await sql`select set_config('role', ${role}, true)`.execute(entry.trx);
}

/** Refuses a query on `frame`'s handle once the frame has settled, or while a module nested in it runs. */
function checkFrame(entry: Opened, frame: Frame): void {
  if (!frame.open) {
    throw new Error(
      `inModule: ${frame.module}'s work has settled; use the transaction inModule hands out only inside its work`,
    );
  }
  const top = entry.frames.at(-1);
  if (top !== frame) {
    throw new Error(
      `inModule: ${frame.module}'s transaction used while ${top?.module ?? 'no module'} runs inside it; wait for it first`,
    );
  }
}

/**
 * The Kysely transaction a frame's work gets: the transaction itself, behind a plugin that checks the
 * frame before each query is compiled (every builder, and sql`` too), and an executeQuery that checks
 * it for a query compiled elsewhere. So a handle, or a builder made from it, kept past its work
 * refuses to run, instead of running as whichever role the transaction has by then.
 */
// biome-ignore lint/suspicious/noExplicitAny: each caller widens the type
function frameDb(entry: Opened, frame: Frame): Transaction<any> {
  const plugin: KyselyPlugin = {
    transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
      checkFrame(entry, frame);
      return args.node;
    },
    transformResult(args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
      return Promise.resolve(args.result);
    },
  };
  const db = entry.trx.withPlugin(plugin);
  const executeQuery = db.executeQuery.bind(db);
  Object.defineProperty(db, 'executeQuery', {
    value: async (...args: Parameters<typeof executeQuery>) => {
      checkFrame(entry, frame);
      return executeQuery(...args);
    },
  });
  return db;
}

/**
 * Runs `work` in a new frame as `role`. The frame is pushed before the first await, so two calls made
 * in the same tick see each other: only a call from the innermost frame (or from outside every frame
 * when none is open) may enter, and every other is refused.
 */
async function enter<T>(
  what: string,
  tx: AnyTransaction,
  module: ModuleName,
  role: (entry: Opened) => string,
  // biome-ignore lint/suspicious/noExplicitAny: each caller widens the type
  work: (db: Transaction<any>) => Promise<T>,
): Promise<T> {
  const entry = entryOf(tx, what);
  if (!isModuleName(module)) throw new TypeError(`${what}: not a module: ${JSON.stringify(module)}`);
  const path = inside.getStore();
  const caller = path?.get(tx);
  const top = entry.frames.at(-1);
  if (caller !== top) {
    if (caller !== undefined && !caller.open) {
      throw new Error(`${what}: ${module} entered from ${caller.module}'s work after it settled`);
    }
    throw new Error(
      `${what}: ${module} entered while ${top?.module} runs on the same transaction; run the two one after the other`,
    );
  }
  const frame: Frame = { module, role: role(entry), open: true };
  entry.frames.push(frame);
  const next = new Map(path ?? []);
  next.set(tx, frame);
  let failed = false;
  let result: T;
  let restoreError: unknown;
  try {
    await setRole(entry, frame.role);
    result = await inside.run(next, () => work(frameDb(entry, frame)));
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    // Close this frame and any frame its work left running (it returned without awaiting a nested
    // call): their handles refuse from now on.
    const at = entry.frames.indexOf(frame);
    const closed = at === -1 ? [frame] : entry.frames.splice(at);
    for (const f of closed) f.open = false;
    if (closed.length > 1 && !failed) {
      restoreError = new Error(
        `${what}: ${module}'s work settled while ${closed.at(-1)?.module} still ran inside it; await nested calls`,
      );
    }
    // After a failed statement the transaction is aborted and refuses every query until it rolls back,
    // which the failure already causes; only a failure of its own is worth reporting.
    if (entry.open) {
      const back = entry.frames.at(-1)?.role ?? DB_ROLES.none;
      const error = await setRole(entry, back).then(
        () => undefined,
        (e: unknown) => e,
      );
      restoreError ??= error;
    }
  }
  if (restoreError !== undefined && !failed) throw restoreError;
  return result;
}

/**
 * Runs `work` as `module` inside the transaction `tx`: as voice_<module> in an organization's
 * transaction, as voice_<module>_platform in a platform one. `work` gets the Kysely transaction, typed
 * with the module's own tables and core's (`ModuleTables`); a caller may pass its own refinement of
 * those, never another module's tables. When `work` settles, the transaction goes back to the role it
 * had, and the Kysely transaction `work` got refuses every query. (The second overload takes a
 * callback typed with the caller's own refinement of those tables; it refuses any other module's.)
 *
 * Calls nest: the module's work may call another module's, one call at a time, and awaits it. Two
 * modules may not run side by side on one transaction, not even two calls made in the same tick or
 * two nested calls under one outer call: the second throws. While a nested call runs, the outer
 * module's Kysely transaction refuses queries.
 */
export function inModule<M extends ModuleName, T>(
  tx: AnyTransaction,
  module: M,
  work: (db: Transaction<ModuleTables<M>>) => Promise<T>,
): Promise<T>;
export function inModule<M extends ModuleName, T, DB extends OnlyTablesOf<M, DB>>(
  tx: AnyTransaction,
  module: M,
  work: (db: Transaction<DB>) => Promise<T>,
): Promise<T>;
export function inModule<T>(
  tx: AnyTransaction,
  module: ModuleName,
  // biome-ignore lint/suspicious/noExplicitAny: the overloads type it
  work: (db: Transaction<any>) => Promise<T>,
): Promise<T> {
  return enter(
    'inModule',
    tx,
    module,
    (entry) => (entry.platform ? modulePlatformRole(module) : moduleRole(module)),
    work,
  );
}

/**
 * Like inModule, but always as voice_<module>_platform, even in an organization's transaction. Only
 * for a module's own bookkeeping that is not any one organization's, such as recording which events it
 * has applied (outbox.ts). It is a module frame like inModule's: currentModule, emit and the job queue
 * see `module`, and the same rules on nesting hold.
 */
export function inModulePlatform<M extends ModuleName, T>(
  tx: AnyTransaction,
  module: M,
  work: (db: Transaction<ModuleTables<M>>) => Promise<T>,
): Promise<T>;
export function inModulePlatform<M extends ModuleName, T, DB extends OnlyTablesOf<M, DB>>(
  tx: AnyTransaction,
  module: M,
  work: (db: Transaction<DB>) => Promise<T>,
): Promise<T>;
export function inModulePlatform<T>(
  tx: AnyTransaction,
  module: ModuleName,
  // biome-ignore lint/suspicious/noExplicitAny: the overloads type it
  work: (db: Transaction<any>) => Promise<T>,
): Promise<T> {
  return enter('inModulePlatform', tx, module, () => modulePlatformRole(module), work);
}

/** The module the transaction runs as now, or null outside any module. */
export function currentModule(tx: AnyTransaction): ModuleName | null {
  return entryOf(tx, 'currentModule').frames.at(-1)?.module ?? null;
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
