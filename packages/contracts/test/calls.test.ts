// FakeCallCommands against its own contract suite (W1-RUN; 9.1 "Transfer"; 10.3 transferCall and
// endCall), and the fake's own behaviour and test controls: IDs and times, settling commands as the
// runner would, and seeding transfer targets.

import { describe, expect, it } from '@devresponse/voice-testing';
import type { CallContext, OrgId } from '../src/common.ts';
import type { AllowanceUseRefusal } from '../src/domains/billing-limits.ts';
import type { CallTransferTarget } from '../src/domains/calls.ts';
import { DomainError } from '../src/domains/errors.ts';
import { FAKE_BILLING_LIMITS_FREE_PLAN, FakeBillingLimits } from '../src/fakes/billing-limits.ts';
import { FakeCallCommands } from '../src/fakes/calls.ts';
import { fakeOrgTransaction } from '../src/fakes/org-transaction.ts';
import { type CallCommandsDriver, callCommandsContract } from '../src/suites/calls.ts';

/** A clock a test moves by hand. */
class ManualClock {
  #ms = Date.parse('2026-12-04T15:00:00Z');
  readonly now = (): Date => new Date(this.#ms);

  advance(seconds: number): void {
    this.#ms += seconds * 1000;
  }
}

callCommandsContract('FakeCallCommands', {
  create: () => {
    const refusals = new Map<OrgId, AllowanceUseRefusal>();
    const commands = new FakeCallCommands({
      now: new ManualClock().now,
      limits: {
        checkUse: async (tx) => {
          const reason = refusals.get(tx.orgId);
          return reason === undefined ? { allowed: true } : { allowed: false, reason };
        },
      },
    });
    const driver: CallCommandsDriver = {
      refuseTransfers: async (orgId, refusal) => {
        if (refusal === null) refusals.delete(orgId);
        else refusals.set(orgId, refusal);
      },
      inTransaction: (orgId, work) => work(fakeOrgTransaction(orgId)),
      setTransferTargets: async (orgId, agentId, targets) => commands.setTransferTargets(orgId, agentId, targets),
      commands: async (orgId, callId) => commands.commands(orgId, callId),
      settle: async (orgId, commandId, status) => {
        commands.settle(orgId, commandId, status);
      },
    };
    return { subject: commands, driver };
  },
});

// The fake's own behaviour and test controls ------------------------------------------------------------

const ORG = 'org_a';

function call(orgId: OrgId = ORG, callId = 'call_1'): CallContext {
  return { orgId, agentId: 'agt_1', callId, direction: 'inbound', taskId: null, phone: '+15145550101', keypad: true };
}

describe('FakeCallCommands', () => {
  it('with a FakeBillingLimits, a Free organization that used its transfers is told to take a message, and an organization with transfers left transfers (14.3 Free; QUESTIONS.md Q237)', async () => {
    const limits = new FakeBillingLimits();
    const fake = new FakeCallCommands({ limits });
    const free = 'org_free';
    limits.seedAccount(free, { state: 'free', used: { transfers: FAKE_BILLING_LIMITS_FREE_PLAN.transfers } });
    for (const orgId of [free, ORG])
      fake.setTransferTargets(orgId, 'agt_1', [{ name: 'Front desk', number: '+15145550110' }]);
    const ask = (orgId: OrgId) =>
      fake.transferCall(fakeOrgTransaction(orgId), call(orgId, `call_${orgId}`), { target: 'Front desk' });
    await expect(ask(free)).rejects.toMatchObject({ code: 'unavailable' });
    expect(fake.commands(free, `call_${free}`)).toEqual([]);
    expect(await ask(ORG)).toEqual({ status: 'queued' });
  });

  it('gives command IDs from a counter and stamps each command with its clock', async () => {
    const clock = new ManualClock();
    const fake = new FakeCallCommands({ now: clock.now });
    fake.setTransferTargets(ORG, 'agt_1', [{ name: 'Front desk', number: '+15145550110' }]);
    const tx = fakeOrgTransaction(ORG);
    await fake.transferCall(tx, call(), { target: 'Front desk' });
    clock.advance(5);
    await fake.endCall(tx, call(ORG, 'call_2'), { reason: 'caller said goodbye' });
    expect(fake.commands(ORG, 'call_1').map((command) => [command.id, command.createdAt.toISOString()])).toEqual([
      ['cmd_1', '2026-12-04T15:00:00.000Z'],
    ]);
    expect(fake.commands(ORG, 'call_2').map((command) => [command.id, command.createdAt.toISOString()])).toEqual([
      ['cmd_2', '2026-12-04T15:00:05.000Z'],
    ]);
  });

  it('runs by default on a clock stopped at 2026-01-01T00:00:00Z, so command times are the same on every run (README "Fakes")', async () => {
    const fake = new FakeCallCommands();
    fake.setTransferTargets(ORG, 'agt_1', [{ name: 'Front desk', number: '+15145550110' }]);
    const tx = fakeOrgTransaction(ORG);
    await fake.transferCall(tx, call(), { target: 'Front desk' });
    await fake.endCall(tx, call(ORG, 'call_2'), { reason: 'caller said goodbye' });
    const commands = [...fake.commands(ORG, 'call_1'), ...fake.commands(ORG, 'call_2')];
    expect(commands.map((command) => command.createdAt.toISOString())).toEqual([
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
    ]);
  });

  it('settles a queued command to running, done or failed, and a running one to done or failed (9.1 "Transfer")', async () => {
    const fake = new FakeCallCommands();
    const tx = fakeOrgTransaction(ORG);
    for (const callId of ['call_1', 'call_2', 'call_3', 'call_4', 'call_5']) {
      await fake.endCall(tx, call(ORG, callId), { reason: 'caller said goodbye' });
    }
    expect(fake.settle(ORG, 'cmd_1', 'running').status).toBe('running');
    expect(fake.settle(ORG, 'cmd_1', 'done').status).toBe('done');
    expect(fake.settle(ORG, 'cmd_2', 'done').status).toBe('done');
    expect(fake.settle(ORG, 'cmd_3', 'failed').status).toBe('failed');
    fake.settle(ORG, 'cmd_4', 'running');
    expect(fake.settle(ORG, 'cmd_4', 'failed').status).toBe('failed');
    expect(fake.commands(ORG, 'call_5')[0]?.status).toBe('queued');
  });

  it("refuses to settle a finished command, a running one to running, or one the organization doesn't have", async () => {
    const fake = new FakeCallCommands();
    const tx = fakeOrgTransaction(ORG);
    await fake.endCall(tx, call(ORG, 'call_1'), { reason: 'caller said goodbye' });
    await fake.endCall(tx, call(ORG, 'call_2'), { reason: 'caller said goodbye' });
    fake.settle(ORG, 'cmd_1', 'done');
    fake.settle(ORG, 'cmd_2', 'running');
    expect(() => fake.settle(ORG, 'cmd_1', 'failed')).toThrow(TypeError);
    expect(() => fake.settle(ORG, 'cmd_2', 'running')).toThrow(TypeError);
    expect(() => fake.settle('org_b', 'cmd_2', 'done')).toThrow(TypeError);
    expect(() => fake.settle(ORG, 'cmd_9', 'done')).toThrow(TypeError);
  });

  it("refuses a bad transfer target with CallTransferTargetSchema, changing nothing, and replaces the agent's earlier ones (8 `agents`)", () => {
    const fake = new FakeCallCommands();
    const frontDesk = { name: 'Front desk', number: '+15145550110' };
    fake.setTransferTargets(ORG, 'agt_1', [frontDesk]);
    const bad: CallTransferTarget[] = [
      { name: 'Front desk', number: '5145550110' },
      { name: '', number: '+15145550110' },
      { name: '   ', number: '+15145550110' },
      { name: 'x'.repeat(121), number: '+15145550110' },
    ];
    for (const target of bad) {
      expect(() =>
        fake.setTransferTargets(ORG, 'agt_1', [{ name: 'Billing', number: '+15145550111' }, target]),
      ).toThrow();
    }
    const withExtra = { name: 'Billing', number: '+15145550111', extension: '12' };
    expect(() => fake.setTransferTargets(ORG, 'agt_1', [withExtra])).toThrow();
    expect(fake.transferTargets(ORG, 'agt_1')).toEqual([frontDesk]);
    fake.setTransferTargets(ORG, 'agt_1', [{ name: 'Billing', number: '+15145550111' }]);
    expect(fake.transferTargets(ORG, 'agt_1')).toEqual([{ name: 'Billing', number: '+15145550111' }]);
    expect(fake.transferTargets('org_b', 'agt_1')).toEqual([]);
  });

  it("keeps a target's name trimmed, as CallTransferTargetSchema stores it, and writes it so in the command (8 `agents`; 10.3 transferCall)", async () => {
    const fake = new FakeCallCommands();
    fake.setTransferTargets(ORG, 'agt_1', [{ name: '  Front desk ', number: '+15145550110' }]);
    expect(fake.transferTargets(ORG, 'agt_1')).toEqual([{ name: 'Front desk', number: '+15145550110' }]);
    await fake.transferCall(fakeOrgTransaction(ORG), call(), { target: 'front desk' });
    expect(fake.commands(ORG, 'call_1')[0]?.payload).toEqual({
      kind: 'transfer',
      target: 'Front desk',
      number: '+15145550110',
    });
  });

  it('matches a target name whatever its Unicode composition (10.3 transferCall)', async () => {
    const fake = new FakeCallCommands();
    fake.setTransferTargets(ORG, 'agt_1', [{ name: 'Réception', number: '+15145550110' }]);
    await fake.transferCall(fakeOrgTransaction(ORG), call(), { target: 'réception' });
    expect(fake.commands(ORG, 'call_1')[0]?.payload).toEqual({
      kind: 'transfer',
      target: 'Réception',
      number: '+15145550110',
    });
  });

  it('refuses an unknown target before a conflicting one: not_found wins (10.3 transferCall)', async () => {
    const fake = new FakeCallCommands();
    const tx = fakeOrgTransaction(ORG);
    await fake.endCall(tx, call(), { reason: 'caller said goodbye' });
    const refused = await fake.transferCall(tx, call(), { target: 'Sales' }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(DomainError);
    expect((refused as DomainError).code).toBe('not_found');
  });

  it('returns copies, so a test changing what it read changes nothing stored', async () => {
    const fake = new FakeCallCommands();
    fake.setTransferTargets(ORG, 'agt_1', [{ name: 'Front desk', number: '+15145550110' }]);
    await fake.endCall(fakeOrgTransaction(ORG), call(), { reason: 'caller said goodbye' });
    const [command] = fake.commands(ORG, 'call_1');
    if (command !== undefined) command.status = 'done';
    const [target] = fake.transferTargets(ORG, 'agt_1');
    if (target !== undefined) target.name = 'Changed';
    expect(fake.commands(ORG, 'call_1')[0]?.status).toBe('queued');
    expect(fake.transferTargets(ORG, 'agt_1')[0]?.name).toBe('Front desk');
  });

  it('throws a TypeError for a call context of another organization than the transaction (QUESTIONS.md Q24)', async () => {
    const fake = new FakeCallCommands();
    await expect(
      fake.endCall(fakeOrgTransaction('org_b'), call(ORG), { reason: 'caller said goodbye' }),
    ).rejects.toThrow(TypeError);
    expect(fake.commands('org_b', 'call_1')).toEqual([]);
    expect(fake.commands(ORG, 'call_1')).toEqual([]);
  });
});
