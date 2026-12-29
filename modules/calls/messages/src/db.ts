// Where this package's queries run (db/README.md, "Rules"): every query on a calls.* table runs inside
// `inModule(tx, 'calls', …)`, as voice_calls (or voice_calls_platform), with schema-qualified table
// names. A service method enters the module once with `scoped`, and the helpers it calls take the
// transaction with `callsDb`, which refuses to run anywhere else. Reading `core` needs nothing more:
// every module role may read it. The chat module's hand-offs are reached only through the nested
// calls in chat-handoffs.ts.

import type { CallContext, OrgTransaction } from '@devresponse/voice-contracts';
import { type AllTables, currentModule, inModule, orgDb } from '@devresponse/voice-db';
import type { Transaction } from 'kysely';

export type Db = Transaction<AllTables>;

/** Runs `work` as the calls module in the organization's transaction. */
export function scoped<T>(tx: OrgTransaction, work: (db: Db) => Promise<T>): Promise<T> {
  return inModule(tx, 'calls', work);
}

/** The Kysely transaction, while `tx` runs as the calls module; throws anywhere else. */
export function callsDb(tx: OrgTransaction): Db {
  const module = currentModule(tx);
  if (module !== 'calls') {
    throw new Error(`calls messages: a query ran as ${module ?? 'no module'}; run it inside scoped(tx, …)`);
  }
  return orgDb<AllTables>(tx);
}

/** Refuses a call context of another organization than the transaction's: a caller's bug. */
export function requireSameOrg(tx: OrgTransaction, ctx: CallContext): void {
  if (ctx.orgId !== tx.orgId) {
    throw new Error(`the call context names organization ${ctx.orgId}, but the transaction runs as ${tx.orgId}`);
  }
}
