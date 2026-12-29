// PostgresCallCommands against callCommandsContract (9.1 "Transfer"; 10.3; contracts Q148, Q149,
// Q237) on Postgres 18. The limits are the contracts' FakeBillingLimits, with the suite's refusals
// laid over its checkUse.

import type {
  AllowanceUseCheck,
  AllowanceUseInput,
  AllowanceUseRefusal,
  BillingLimits,
  CallCommand,
  OrgId,
  OrgTransaction,
} from '@devresponse/voice-contracts';
import { CallCommandPayloadSchema } from '@devresponse/voice-contracts';
import { FakeBillingLimits } from '@devresponse/voice-contracts/fakes';
import { callCommandsContract } from '@devresponse/voice-contracts/suites';
import { inModule, withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { PostgresCallCommands } from '../src/commands.ts';
import { asOrg, clearCalls, ensureAgent, ensureOrg, startCall } from './helpers.ts';

const database = useTestDatabase();

/** FakeBillingLimits, except for the organizations the suite has refused transfers. */
class RefusingLimits implements Pick<BillingLimits, 'checkUse'> {
  readonly fake = new FakeBillingLimits();
  readonly refusals = new Map<OrgId, AllowanceUseRefusal>();

  async checkUse(tx: OrgTransaction, input: AllowanceUseInput): Promise<AllowanceUseCheck> {
    const reason = input.kind === 'transfer' ? this.refusals.get(tx.orgId) : undefined;
    if (reason !== undefined) return { allowed: false, reason };
    return this.fake.checkUse(tx, input);
  }
}

callCommandsContract('PostgresCallCommands', {
  create: async () => {
    await clearCalls(database);
    const limits = new RefusingLimits();
    const subject = new PostgresCallCommands({ limits: () => limits });
    return {
      subject,
      driver: {
        inTransaction: (orgId, work) => database.driver.inTransaction(orgId, work),
        async setTransferTargets(orgId, agentId, targets) {
          await ensureOrg(database, orgId);
          await withOrg(database.db, orgId, async (tx) => {
            await ensureAgent(tx, agentId);
            await inModule(tx, 'core', (db) =>
              db
                .updateTable('core.agents')
                .set({ transfer_targets: JSON.stringify(targets.map((t) => ({ name: t.name, e164: t.number }))) })
                .where('id', '=', agentId)
                .execute(),
            );
          });
        },
        commands: (orgId, callId) =>
          asOrg(database.db, orgId, async (db) => {
            const rows = await db
              .selectFrom('calls.commands')
              .selectAll()
              .where('call_id', '=', callId)
              .orderBy('created_at')
              .orderBy('id')
              .execute();
            return rows.map(
              (row): CallCommand => ({
                id: row.id,
                callId: row.call_id,
                payload: CallCommandPayloadSchema.parse(row.payload),
                status: row.status as CallCommand['status'],
                createdAt: row.created_at,
              }),
            );
          }),
        async settle(orgId, commandId, status) {
          await asOrg(database.db, orgId, (db) =>
            db
              .updateTable('calls.commands')
              .set({ status, handled_at: new Date() })
              .where('id', '=', commandId)
              .execute(),
          );
        },
        async refuseTransfers(orgId, refusal) {
          if (refusal === null) limits.refusals.delete(orgId);
          else limits.refusals.set(orgId, refusal);
        },
        startCall: (ctx) => startCall(database, ctx),
      },
    };
  },
});
