// The CallCommands contract (W1-RUN; 9.1 "Transfer"; 10.3 transferCall and endCall; 8 `call_commands`).
// W1-RUN's command writer passes it against its test database, and so does FakeCallCommands. The
// driver seeds the agents' transfer targets, reads the commands back as the runner does, and settles
// them as the runner would. Every call runs in a transaction the driver opens as the organization
// (TransactionDriver); every output is checked with the tool's output schema (10.3) and every payload
// with CallCommandPayloadSchema (8).

import { describe, expect, it } from '@devresponse/voice-testing';
import type { AgentId, CallContext, CallId, E164, OrgId } from '../common.ts';
import { type AllowanceUseRefusal, AllowanceUseRefusalSchema } from '../domains/billing-limits.ts';
import {
  type CallCommand,
  CallCommandPayloadSchema,
  type CallCommandStatus,
  type CallCommands,
  type CallTransferTarget,
} from '../domains/calls.ts';
import { type DomainError, isDomainError } from '../domains/errors.ts';
import { type EndCallInput, type ToolQueuedOutput, ToolQueuedOutputSchema, type TransferCallInput } from '../tools.ts';
import type { CreateInstance, SuiteInstance, TransactionDriver } from './instance.ts';

/** What the suite needs beyond the interface, bound to one command writer. */
export interface CallCommandsDriver extends TransactionDriver {
  /**
   * Gives the organization's agent these transfer targets, replacing its earlier ones (8 `agents`;
   * 10.4 agents "transfer targets"), each valid by CallTransferTargetSchema. Makes the agent when the
   * implementation needs it.
   */
  setTransferTargets(orgId: OrgId, agentId: AgentId, targets: CallTransferTarget[]): Promise<void>;
  /** The call's commands in the order they were written, as the runner reads them (8 `call_commands`). */
  commands(orgId: OrgId, callId: CallId): Promise<CallCommand[]>;
  /**
   * Settles a command as the runner does (9.1 "Transfer"; 8 `call_commands.status`): `running` once it
   * is sent to the engine, then `done` or `failed`.
   */
  settle(orgId: OrgId, commandId: string, status: Exclude<CallCommandStatus, 'queued'>): Promise<void>;
  /**
   * From now on, the BillingLimits the writer was given answers `refusal` when asked whether the
   * organization may use one more transfer (BillingLimits.checkUse; 14.3; BL-8), and allows it again
   * with null. Until it is called, every transfer is allowed.
   */
  refuseTransfers(orgId: OrgId, refusal: AllowanceUseRefusal | null): Promise<void>;
  /**
   * Makes the call in `ctx` exist, live, for its organization and agent (8 `calls`), for an
   * implementation whose tables need the call before a command can name it. The suite calls it before
   * each tool call on a call it started, so a call may be started more than once: later starts change
   * nothing. A context whose agent belongs to another organization is never started, because no call
   * token names one (6.3).
   */
  startCall?(ctx: CallContext): Promise<void>;
}

/** How callCommandsContract reaches the command writer under test. */
export interface CallCommandsContractOptions {
  /** A fresh writer with no targets and no commands, and its driver, for each test; `dispose` runs after the test. */
  create: CreateInstance<CallCommands, CallCommandsDriver>;
}

type Instance = SuiteInstance<CallCommands, CallCommandsDriver>;

const ORG_A = 'org_a';
const ORG_B = 'org_b';

// Numbers in the range reserved for fiction (555-0100 to 555-0199), never real ones (AGENTS.md).
const CALLER: E164 = '+15145550101';
const FRONT_DESK: CallTransferTarget = { name: 'Front desk', number: '+15145550110' };
const BILLING: CallTransferTarget = { name: 'Billing', number: '+15145550111' };

export function callCommandsContract(subject: string, options: CallCommandsContractOptions): void {
  /** One test with a fresh instance, disposed of after it. */
  const test = (title: string, body: (instance: Instance) => Promise<void>): void => {
    it(title, async () => {
      const instance = await options.create();
      try {
        await body(instance);
      } finally {
        await instance.dispose?.();
      }
    });
  };

  describe(`CallCommands contract: ${subject}`, () => {
    test('transferCall queues a transfer to the named target and its number (10.3 transferCall; IN-4; 9.1 "Transfer")', async (instance) => {
      await instance.driver.setTransferTargets(ORG_A, 'agt_1', [FRONT_DESK, BILLING]);
      const ctx = inbound(ORG_A, 'agt_1', 'call_a1');
      expect(await transfer(instance, ctx, { target: 'Billing' })).toEqual({ status: 'queued' });
      const command = only(await commandsOf(instance, ORG_A, 'call_a1'), 'command');
      expect(command).toMatchObject({
        callId: 'call_a1',
        status: 'queued',
        payload: { kind: 'transfer', target: 'Billing', number: BILLING.number },
      });
      expect(typeof command.id).toBe('string');
      expect(command.createdAt).toBeInstanceOf(Date);
    });

    test("a target's name matches ignoring case and surrounding spaces, and the command keeps the agent's spelling (10.3 transferCall)", async (instance) => {
      await instance.driver.setTransferTargets(ORG_A, 'agt_1', [FRONT_DESK]);
      await transfer(instance, inbound(ORG_A, 'agt_1', 'call_a1'), { target: '  front DESK ' });
      const command = only(await commandsOf(instance, ORG_A, 'call_a1'), 'command');
      expect(command.payload).toEqual({ kind: 'transfer', target: 'Front desk', number: FRONT_DESK.number });
    });

    test('an unknown target is refused with not_found and nothing is written (10.3 transferCall)', async (instance) => {
      await instance.driver.setTransferTargets(ORG_A, 'agt_1', [FRONT_DESK]);
      const error = await refusal(transfer(instance, inbound(ORG_A, 'agt_1', 'call_a1'), { target: 'Sales' }));
      expect(error.code).toBe('not_found');
      expect(await commandsOf(instance, ORG_A, 'call_a1')).toEqual([]);
    });

    test("only the targets of the call's own agent count (8 `agents` transfer targets)", async (instance) => {
      await instance.driver.setTransferTargets(ORG_A, 'agt_1', [FRONT_DESK]);
      await instance.driver.setTransferTargets(ORG_A, 'agt_2', [BILLING]);
      const error = await refusal(transfer(instance, inbound(ORG_A, 'agt_1', 'call_a1'), { target: 'Billing' }));
      expect(error.code).toBe('not_found');
      expect(await commandsOf(instance, ORG_A, 'call_a1')).toEqual([]);
    });

    test('a transfer is refused with conflict while another is queued or running (9.1 "Transfer")', async (instance) => {
      await instance.driver.setTransferTargets(ORG_A, 'agt_1', [FRONT_DESK, BILLING]);
      const ctx = inbound(ORG_A, 'agt_1', 'call_a1');
      await transfer(instance, ctx, { target: 'Front desk' });
      expect((await refusal(transfer(instance, ctx, { target: 'Billing' }))).code).toBe('conflict');
      const first = only(await commandsOf(instance, ORG_A, 'call_a1'), 'command');
      await instance.driver.settle(ORG_A, first.id, 'running');
      expect((await refusal(transfer(instance, ctx, { target: 'Billing' }))).code).toBe('conflict');
      expect(await commandsOf(instance, ORG_A, 'call_a1')).toHaveLength(1);
    });

    test('a transfer the organization\'s limits refuse is refused with unavailable, whatever the reason, and nothing is queued; once allowed again it is queued (14.3 Free "Refused"; BL-8; BillingLimits.checkUse; QUESTIONS.md Q237)', async (instance) => {
      await instance.driver.setTransferTargets(ORG_A, 'agt_1', [FRONT_DESK]);
      const ctx = inbound(ORG_A, 'agt_1', 'call_a1');
      for (const reason of AllowanceUseRefusalSchema.options) {
        await instance.driver.refuseTransfers(ORG_A, reason);
        const error = await refusal(transfer(instance, ctx, { target: 'Front desk' }));
        expect([reason, error.code]).toEqual([reason, 'unavailable']);
        expect(error.message.toLowerCase()).toContain('message');
        expect(await commandsOf(instance, ORG_A, 'call_a1')).toEqual([]);
      }
      // An unknown target is still not_found: the limits are asked only about a transfer that could be made.
      expect((await refusal(transfer(instance, ctx, { target: 'Sales' }))).code).toBe('not_found');
      // The call can still be ended, and another organization still transfers.
      await instance.driver.setTransferTargets(ORG_B, 'agt_9', [BILLING]);
      expect(await transfer(instance, inbound(ORG_B, 'agt_9', 'call_b1'), { target: 'Billing' })).toEqual({
        status: 'queued',
      });
      await instance.driver.refuseTransfers(ORG_A, null);
      expect(await transfer(instance, ctx, { target: 'Front desk' })).toEqual({ status: 'queued' });
      expect(await commandsOf(instance, ORG_A, 'call_a1')).toHaveLength(1);
    });

    test('a transfer that failed or was done no longer blocks the next (IN-4: a failed transfer leaves the caller with the agent)', async (instance) => {
      await instance.driver.setTransferTargets(ORG_A, 'agt_1', [FRONT_DESK, BILLING]);
      const ctx = inbound(ORG_A, 'agt_1', 'call_a1');
      await transfer(instance, ctx, { target: 'Front desk' });
      const failed = only(await commandsOf(instance, ORG_A, 'call_a1'), 'command');
      await instance.driver.settle(ORG_A, failed.id, 'running');
      await instance.driver.settle(ORG_A, failed.id, 'failed');
      expect(await transfer(instance, ctx, { target: 'Billing' })).toEqual({ status: 'queued' });
      const afterFailure = await commandsOf(instance, ORG_A, 'call_a1');
      expect(afterFailure.map((command) => [command.payload, command.status])).toEqual([
        [{ kind: 'transfer', target: 'Front desk', number: FRONT_DESK.number }, 'failed'],
        [{ kind: 'transfer', target: 'Billing', number: BILLING.number }, 'queued'],
      ]);
      const second = afterFailure[1];
      if (second === undefined) throw new Error('expected a second command');
      await instance.driver.settle(ORG_A, second.id, 'done');
      expect(await transfer(instance, ctx, { target: 'Front desk' })).toEqual({ status: 'queued' });
      expect(await commandsOf(instance, ORG_A, 'call_a1')).toHaveLength(3);
    });

    test('a transfer is refused with conflict while an end is queued or running (10.3 transferCall and endCall)', async (instance) => {
      await instance.driver.setTransferTargets(ORG_A, 'agt_1', [FRONT_DESK]);
      const ctx = inbound(ORG_A, 'agt_1', 'call_a1');
      await end(instance, ctx, { reason: 'caller said goodbye' });
      expect((await refusal(transfer(instance, ctx, { target: 'Front desk' }))).code).toBe('conflict');
      const ending = only(await commandsOf(instance, ORG_A, 'call_a1'), 'command');
      await instance.driver.settle(ORG_A, ending.id, 'running');
      expect((await refusal(transfer(instance, ctx, { target: 'Front desk' }))).code).toBe('conflict');
      expect(await commandsOf(instance, ORG_A, 'call_a1')).toHaveLength(1);
    });

    test("endCall queues an end with the agent's reason (10.3 endCall; 9.1)", async (instance) => {
      const ctx = inbound(ORG_A, 'agt_1', 'call_a1');
      expect(await end(instance, ctx, { reason: 'caller said goodbye' })).toEqual({ status: 'queued' });
      const command = only(await commandsOf(instance, ORG_A, 'call_a1'), 'command');
      expect(command).toMatchObject({
        callId: 'call_a1',
        status: 'queued',
        payload: { kind: 'end', reason: 'caller said goodbye' },
      });
    });

    test('endCall is never refused: while an end is queued or running it answers queued and writes nothing (L-2; 11.3)', async (instance) => {
      const ctx = inbound(ORG_A, 'agt_1', 'call_a1');
      await end(instance, ctx, { reason: 'caller said goodbye' });
      expect(await end(instance, ctx, { reason: 'caller asked not to be called again' })).toEqual({ status: 'queued' });
      const ending = only(await commandsOf(instance, ORG_A, 'call_a1'), 'command');
      await instance.driver.settle(ORG_A, ending.id, 'running');
      expect(await end(instance, ctx, { reason: 'caller asked not to be called again' })).toEqual({ status: 'queued' });
      expect(only(await commandsOf(instance, ORG_A, 'call_a1'), 'command').payload).toEqual({
        kind: 'end',
        reason: 'caller said goodbye',
      });
    });

    test("endCall isn't refused while a transfer is queued, and is written after it: a call's commands run in the order written (W1-RUN; 8 `call_commands`)", async (instance) => {
      await instance.driver.setTransferTargets(ORG_A, 'agt_1', [FRONT_DESK]);
      const ctx = inbound(ORG_A, 'agt_1', 'call_a1');
      await transfer(instance, ctx, { target: 'Front desk' });
      expect(await end(instance, ctx, { reason: 'caller hung up the handset' })).toEqual({ status: 'queued' });
      const commands = await commandsOf(instance, ORG_A, 'call_a1');
      expect(commands.map((command) => command.payload.kind)).toEqual(['transfer', 'end']);
      expect(commands.map((command) => command.status)).toEqual(['queued', 'queued']);
    });

    test("both tools work on an outbound call: whether it may transfer is the tool server's check (10.3 transferCall `if_allowed`; QUESTIONS.md Q23)", async (instance) => {
      await instance.driver.setTransferTargets(ORG_A, 'agt_1', [FRONT_DESK]);
      const ctx = outboundCall(ORG_A, 'agt_1', 'call_a1');
      expect(await transfer(instance, ctx, { target: 'Front desk' })).toEqual({ status: 'queued' });
      expect(await end(instance, ctx, { reason: 'person asked to stop calling' })).toEqual({ status: 'queued' });
      const commands = await commandsOf(instance, ORG_A, 'call_a1');
      expect(commands.map((command) => command.payload.kind)).toEqual(['transfer', 'end']);
    });

    test('commands are written only for the call in the context (W1-RUN)', async (instance) => {
      await instance.driver.setTransferTargets(ORG_A, 'agt_1', [FRONT_DESK]);
      const first = inbound(ORG_A, 'agt_1', 'call_a1');
      const second = inbound(ORG_A, 'agt_1', 'call_a2');
      await transfer(instance, first, { target: 'Front desk' });
      expect(await transfer(instance, second, { target: 'Front desk' })).toEqual({ status: 'queued' });
      await end(instance, first, { reason: 'caller said goodbye' });
      expect((await commandsOf(instance, ORG_A, 'call_a1')).map((command) => command.payload.kind)).toEqual([
        'transfer',
        'end',
      ]);
      expect((await commandsOf(instance, ORG_A, 'call_a2')).map((command) => command.payload.kind)).toEqual([
        'transfer',
      ]);
    });

    test('one organization can\'t use another\'s transfer targets or see its commands (12; AGENTS.md "Tenant isolation")', async (instance) => {
      await instance.driver.setTransferTargets(ORG_A, 'agt_a', [FRONT_DESK]);
      await transfer(instance, inbound(ORG_A, 'agt_a', 'call_a1'), { target: 'Front desk' });

      // A context in B naming A's agent: never started, because no call token names one (6.3).
      const crossing = inbound(ORG_B, 'agt_a', 'call_b1');
      const error = await refusal(
        instance.driver.inTransaction(ORG_B, (tx) =>
          instance.subject.transferCall(tx, crossing, { target: 'Front desk' }),
        ),
      );
      expect(error.code).toBe('not_found');

      await end(instance, inbound(ORG_B, 'agt_b', 'call_b1'), { reason: 'caller said goodbye' });
      expect(await commandsOf(instance, ORG_B, 'call_a1')).toEqual([]);
      expect(await commandsOf(instance, ORG_A, 'call_b1')).toEqual([]);
      expect((await commandsOf(instance, ORG_A, 'call_a1')).map((command) => command.payload.kind)).toEqual([
        'transfer',
      ]);
      expect((await commandsOf(instance, ORG_B, 'call_b1')).map((command) => command.payload.kind)).toEqual(['end']);
    });
  });
}

function inbound(orgId: OrgId, agentId: AgentId, callId: CallId): CallContext {
  return { orgId, agentId, callId, direction: 'inbound', taskId: null, phone: CALLER, keypad: true };
}

function outboundCall(orgId: OrgId, agentId: AgentId, callId: CallId): CallContext {
  return { orgId, agentId, callId, direction: 'outbound', taskId: 'task_1', phone: CALLER };
}

/** transferCall on a started call, with the output checked with the tool's schema (10.3). */
async function transfer(instance: Instance, ctx: CallContext, input: TransferCallInput): Promise<ToolQueuedOutput> {
  await instance.driver.startCall?.(ctx);
  const output = await instance.driver.inTransaction(ctx.orgId, (tx) => instance.subject.transferCall(tx, ctx, input));
  return ToolQueuedOutputSchema.parse(output);
}

/** endCall on a started call, with the output checked with the tool's schema (10.3). */
async function end(instance: Instance, ctx: CallContext, input: EndCallInput): Promise<ToolQueuedOutput> {
  await instance.driver.startCall?.(ctx);
  const output = await instance.driver.inTransaction(ctx.orgId, (tx) => instance.subject.endCall(tx, ctx, input));
  return ToolQueuedOutputSchema.parse(output);
}

/** The call's commands, each payload checked with CallCommandPayloadSchema (8 `call_commands.payload`). */
async function commandsOf(instance: Instance, orgId: OrgId, callId: CallId): Promise<CallCommand[]> {
  const commands = await instance.driver.commands(orgId, callId);
  for (const command of commands) {
    expect(CallCommandPayloadSchema.parse(command.payload)).toEqual(command.payload);
    expect(command.callId).toBe(callId);
  }
  return commands;
}

/** The DomainError a refused call throws; any other outcome fails the test (README rule 6). */
async function refusal(work: Promise<unknown>): Promise<DomainError> {
  try {
    await work;
  } catch (error) {
    if (isDomainError(error)) return error;
    throw error;
  }
  throw new Error('expected a refusal (a DomainError), but the call succeeded');
}

/** The one item of a list, failing the test when there isn't exactly one. */
function only<T>(items: readonly T[], what: string): T {
  expect(items).toHaveLength(1);
  const [item] = items;
  if (item === undefined) throw new Error(`expected one ${what}`);
  return item;
}
