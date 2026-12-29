// Running queries as the knowledge module (db/README.md, "Rules"; packages/db transactions.ts).
//
// Every query of this package runs inside `inModule(tx, 'knowledge', …)`, as voice_knowledge (one
// organization's rows) or voice_knowledge_platform (all organizations'), and names its tables with
// their schema. The module reads `core` directly; it writes no other module's tables but through the
// small functions of src/cross-module.ts, each a nested inModule of that module.
//
// - `scoped(tx, work)` runs `work` as the module in a transaction opened elsewhere (a route's, a tool
//   call's, another module's): every entry point other modules call goes through it.
// - `withKnowledge(db, orgId, work)` and `withKnowledgePlatform(db, work)` open a transaction that runs
//   as the module from start to end, for the jobs and routes of this package.
// - `kdb(tx)` is the Kysely transaction of a handle that already runs as the module: it throws when
//   called outside it, so no query of this package can run as another role.

import type { OrgTransaction } from '@devresponse/voice-contracts';
import {
  type AnyTransaction,
  currentModule,
  inModule,
  type PlatformTransaction,
  transactionOf,
  type VoiceDatabase,
  withOrg,
  withPlatform,
} from '@devresponse/voice-db';
import type { Kysely, Transaction } from 'kysely';
import type { KnowledgeDatabase } from './tables.ts';

export const MODULE = 'knowledge';

export type KnowledgeTx = Transaction<KnowledgeDatabase>;

/** Runs `work` as the knowledge module inside `tx`, nested in whatever module runs now. */
export function scoped<T>(tx: AnyTransaction, work: (db: KnowledgeTx) => Promise<T>): Promise<T> {
  return inModule<T, KnowledgeDatabase>(tx, MODULE, work);
}

/** One transaction as the organization, run as the knowledge module throughout. */
export function withKnowledge<T>(
  db: Kysely<VoiceDatabase> | Kysely<unknown>,
  orgId: string,
  work: (tx: OrgTransaction) => Promise<T>,
): Promise<T> {
  return withOrg(db, orgId, (tx) => scoped(tx, () => work(tx)));
}

/** One transaction outside any organization, run as the knowledge module (its platform role) throughout. */
export function withKnowledgePlatform<T>(
  db: Kysely<VoiceDatabase> | Kysely<unknown>,
  work: (tx: PlatformTransaction) => Promise<T>,
): Promise<T> {
  return withPlatform(db, (tx) => scoped(tx, () => work(tx)));
}

/** The Kysely transaction of a handle running as the knowledge module now. Throws outside it. */
export function kdb(tx: AnyTransaction): KnowledgeTx {
  const module = currentModule(tx);
  if (module !== MODULE) {
    throw new Error(`knowledge: a query ran as ${module ?? 'no module'}; run it inside scoped() or withKnowledge()`);
  }
  return transactionOf<KnowledgeDatabase>(tx);
}
