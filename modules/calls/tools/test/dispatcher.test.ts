// The ToolDispatcher against its contract suite (contracts toolDispatcherContract), twice: over the
// contracts' FakeTransactionRunner, and over real transactions as the organization on Postgres 18
// (withOrg), where a failed commit is a real rollback. Then what the suite leaves to this package:
// what the log lines carry, and that they never carry a tool's input or output.

import {
  type CallContext,
  DomainError,
  type OrgTransaction,
  TOOL_UNAVAILABLE_MESSAGE,
  type ToolServices,
} from '@devresponse/voice-contracts';
import {
  FakeAppointmentBook,
  FakeAppointmentService,
  FakeCallCommands,
  FakeCallerVerification,
  FakeConsentService,
  FakeKnowledgeService,
  FakeMessageService,
  FakeTaskService,
  FakeTransactionRunner,
} from '@devresponse/voice-contracts/fakes';
import { type ToolDispatcherDriver, toolDispatcherContract } from '@devresponse/voice-contracts/suites';
import { orgDb, type VoiceDatabase, withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { describe, expect, it } from '@devresponse/voice-testing';
import { type Kysely, sql } from 'kysely';
import { createToolDispatcher, type OrgTransactionRunner, orgTransactions } from '../src/dispatcher.ts';
import { loggedFailures, recordingLogger } from './logs.ts';

toolDispatcherContract('createToolDispatcher over FakeTransactionRunner', {
  create: (services) => {
    const transactions = new FakeTransactionRunner();
    const { logger, lines } = recordingLogger();
    const subject = createToolDispatcher({ services, inTransaction: transactions.inTransaction, logger });
    const driver: ToolDispatcherDriver = {
      transactions: () => transactions.transactions,
      failNextCommit: (error) => transactions.failNextCommit(error),
      logged: () => loggedFailures(lines),
    };
    return { subject, driver };
  },
});

const database = useTestDatabase();

/** One transaction the Postgres runner opened, and how it really ended. */
interface PgRecord {
  orgId: string;
  tx: OrgTransaction;
  outcome: 'open' | 'committed' | 'rolled_back';
}

/**
 * withOrg, recording each transaction. A commit made to fail throws inside withOrg's work after it
 * resolved, so Postgres really rolls the transaction back, as a lost connection at commit would.
 */
function recordingPgRunner(db: Kysely<VoiceDatabase>) {
  const records: PgRecord[] = [];
  const commitFailures: Error[] = [];
  const inTransaction: OrgTransactionRunner = async (orgId, work) => {
    let record: PgRecord | undefined;
    try {
      return await withOrg(db, orgId, async (tx) => {
        record = { orgId, tx, outcome: 'open' };
        records.push(record);
        const result = await work(tx);
        const failure = commitFailures.shift();
        if (failure !== undefined) throw failure;
        return result;
      }).then((result) => {
        if (record !== undefined) record.outcome = 'committed';
        return result;
      });
    } catch (error) {
      if (record !== undefined) record.outcome = 'rolled_back';
      throw error;
    }
  };
  return {
    inTransaction,
    transactions: () => records.map((each) => ({ ...each })),
    failNextCommit: (error: Error) => commitFailures.push(error),
  };
}

toolDispatcherContract('createToolDispatcher over Postgres (withOrg)', {
  create: (services) => {
    const runner = recordingPgRunner(database.db as Kysely<VoiceDatabase>);
    const { logger, lines } = recordingLogger();
    const subject = createToolDispatcher({ services, inTransaction: runner.inTransaction, logger });
    const driver: ToolDispatcherDriver = {
      transactions: runner.transactions,
      failNextCommit: runner.failNextCommit,
      logged: () => loggedFailures(lines),
    };
    return { subject, driver };
  },
});

// What the suite leaves to this package ------------------------------------------------------------

const ORG = 'org_tools_dispatch';
const SAID = 'my number is 514 555 0199 and my dog is called Biscuit';

function inbound(): CallContext {
  return {
    orgId: ORG,
    agentId: 'agt_tools',
    callId: 'call_tools_in',
    direction: 'inbound',
    taskId: null,
    // Numbers in the range reserved for fiction (555-0100 to 555-0199), never real ones (AGENTS.md).
    phone: '+15145550111',
    keypad: true,
  };
}

function fakeServices(): ToolServices & { book: FakeAppointmentBook } {
  const book = new FakeAppointmentBook();
  const verification = new FakeCallerVerification({ book, attemptsPerCall: 3 });
  const tasks = new FakeTaskService({ callbackDelaySeconds: 900 });
  return {
    book,
    knowledge: new FakeKnowledgeService(),
    messages: new FakeMessageService({ tasks }),
    appointments: new FakeAppointmentService({ book, verification }),
    verification,
    consent: new FakeConsentService({ verification }),
    calls: new FakeCallCommands(),
    tasks,
  };
}

describe('createToolDispatcher: logs', () => {
  it("logs a failure answered unavailable with the call's IDs and the detail, never the input", async () => {
    const services = fakeServices();
    services.knowledge.searchKnowledge = async () => {
      throw new Error('the search index timed out (detail)');
    };
    const { logger, lines } = recordingLogger();
    const dispatcher = createToolDispatcher({
      services,
      inTransaction: new FakeTransactionRunner().inTransaction,
      logger,
    });
    const result = await dispatcher.call(inbound(), 'searchKnowledge', { query: SAID });
    expect(result).toEqual({ ok: false, error: { error: { code: 'unavailable', message: TOOL_UNAVAILABLE_MESSAGE } } });
    expect(lines).toHaveLength(1);
    const line = lines[0];
    if (line === undefined) throw new Error('expected one log line');
    expect(line.level).toBe('error');
    expect(line.fields).toMatchObject({
      org_id: ORG,
      agent_id: 'agt_tools',
      call_id: 'call_tools_in',
      task_id: null,
      direction: 'inbound',
      tool: 'searchKnowledge',
      stage: 'service',
    });
    expect((line.fields.error as Error).message).toBe('the search index timed out (detail)');
    expect(JSON.stringify(line.fields)).not.toContain('Biscuit');
    expect(JSON.stringify(line.fields)).not.toContain('+15145550111');
  });

  it("logs a service's refusal by its code only, at info, and a success not at all", async () => {
    const services = fakeServices();
    services.messages.takeMessage = async () => {
      throw new DomainError('invalid_input', `We could not read: ${SAID}`);
    };
    const { logger, lines } = recordingLogger();
    const dispatcher = createToolDispatcher({
      services,
      inTransaction: new FakeTransactionRunner().inTransaction,
      logger,
    });
    const refused = await dispatcher.call(inbound(), 'takeMessage', { body: SAID });
    expect(refused).toEqual({
      ok: false,
      error: { error: { code: 'invalid_input', message: `We could not read: ${SAID}` } },
    });
    expect(lines.map((line) => [line.level, line.fields.code, line.fields.tool])).toEqual([
      ['info', 'invalid_input', 'takeMessage'],
    ]);
    expect(JSON.stringify(lines)).not.toContain('Biscuit');

    lines.length = 0;
    const ok = await dispatcher.call(inbound(), 'getOrgHours', {});
    expect(ok.ok).toBe(true);
    expect(lines).toEqual([]);
  });

  it('a logger that throws changes no answer', async () => {
    const services = fakeServices();
    services.knowledge.getServices = async () => {
      throw new Error('down');
    };
    const throwing = recordingLogger().logger;
    throwing.error = () => {
      throw new Error('the log sink is full');
    };
    const dispatcher = createToolDispatcher({
      services,
      inTransaction: new FakeTransactionRunner().inTransaction,
      logger: throwing,
    });
    expect(await dispatcher.call(inbound(), 'getServices', {})).toEqual({
      ok: false,
      error: { error: { code: 'unavailable', message: TOOL_UNAVAILABLE_MESSAGE } },
    });
  });
});

describe('orgTransactions: the runner the server wires', () => {
  it('runs as the organization, so row-level security shows only its rows, and rolls back on a throw', async () => {
    await database.seedOrg('org_tools_tx_a');
    await database.seedOrg('org_tools_tx_b');
    const db = database.db as Kysely<VoiceDatabase>;
    const run = orgTransactions(db);
    const seen = await run('org_tools_tx_a', async (tx) => {
      const current = await sql<{ org: string | null }>`select voice_current_org() as org`.execute(orgDb(tx));
      const orgs = await orgDb(tx).selectFrom('orgs').select('id').execute();
      return { current: current.rows[0]?.org, orgs: orgs.map((row) => row.id) };
    });
    expect(seen).toEqual({ current: 'org_tools_tx_a', orgs: ['org_tools_tx_a'] });

    await expect(
      run('org_tools_tx_a', async (tx) => {
        await orgDb(tx)
          .insertInto('contacts')
          .values({
            id: 'con_tools_rolled_back',
            org_id: 'org_tools_tx_a',
            e164: null,
            name: null,
            email: null,
            timezone: null,
            locale: null,
            blocked_at: null,
          })
          .execute();
        throw new Error('rolled back');
      }),
    ).rejects.toThrow('rolled back');
    const left = await run('org_tools_tx_a', (tx) => orgDb(tx).selectFrom('contacts').select('id').execute());
    expect(left).toEqual([]);
  });
});
