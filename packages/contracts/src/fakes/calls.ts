// An in-memory CallCommands (W1-RUN; 9.1 "Transfer"; 10.3 transferCall and endCall) for the tests of
// the tool server and of whatever reads the commands. It keeps each call's commands in the order they
// were written, as `call_commands` rows (8), and each agent's transfer targets (8 `agents`), per
// organization (`tx.orgId`), so another organization's targets and commands don't exist for a
// transaction (12). Deterministic: IDs come from a counter (`cmd_1`, `cmd_2`…) and times from the
// clock it is given, which stands still at 2026-01-01T00:00:00Z when none is. Test controls settle a
// command as the runner would.

import type { AgentId, CallContext, CallId, OrgId, OrgTransaction } from '../common.ts';
import type { BillingLimits } from '../domains/billing-limits.ts';
import {
  type CallCommand,
  type CallCommandPayload,
  CallCommandPayloadSchema,
  type CallCommandStatus,
  type CallCommands,
  type CallTransferTarget,
  CallTransferTargetSchema,
} from '../domains/calls.ts';
import { DomainError } from '../domains/errors.ts';
import type { EndCallInput, ToolQueuedOutput, TransferCallInput } from '../tools.ts';

/** What FakeCallCommands takes. */
export interface FakeCallCommandsOptions {
  /**
   * Stamps each command (`createdAt`). Default: stopped at 2026-01-01T00:00:00Z, so that runs are
   * deterministic (README "Fakes"); a test that tells commands apart by time gives a clock it can move.
   */
  now?: () => Date;
  /**
   * Where transferCall asks whether the organization may use one more transfer (BillingLimits.checkUse;
   * 14.3; BL-8), such as a FakeBillingLimits. Default: every transfer is allowed.
   */
  limits?: Pick<BillingLimits, 'checkUse'>;
}

/** The default clock's time: it never moves. */
const FAKE_CALLS_EPOCH_MS = Date.UTC(2026, 0, 1);

/** The statuses the runner settles a command to (8 `call_commands.status`; 9.1 "Transfer"). */
export type FakeCallCommandSettlement = Exclude<CallCommandStatus, 'queued'>;

/**
 * CallCommands in memory (W1-RUN).
 * - transferCall finds the target among `ctx.agentId`'s targets by name, ignoring case and
 *   surrounding spaces (and Unicode composition), and writes a queued `transfer` with the target's own
 *   spelling, as stored (CallTransferTargetSchema trims it), and number. Refuses `not_found` (no such
 *   target; checked first), `conflict` (a `transfer` or an `end` is `queued` or `running` on the
 *   call), then `unavailable` (the `limits` option's checkUse refuses one more transfer; 14.3, BL-8). Whether an outbound call may transfer is the tool server's check (QUESTIONS.md Q23), not
 *   this one's.
 * - endCall writes a queued `end` with the reason, and is never refused: while an `end` is `queued` or
 *   `running` on the call, it answers `queued` and writes nothing (L-2, 11.3).
 *
 * Every payload is checked with CallCommandPayloadSchema before it is written. A call context naming
 * another organization than the transaction is a caller's bug and throws a TypeError (QUESTIONS.md
 * Q24).
 *
 * Test controls: `setTransferTargets`, `transferTargets`, `commands`, `settle`.
 */
export class FakeCallCommands implements CallCommands {
  readonly #now: () => Date;
  readonly #limits: Pick<BillingLimits, 'checkUse'> | null;
  #nextId = 1;
  readonly #targets = new Map<OrgId, Map<AgentId, CallTransferTarget[]>>();
  readonly #commands = new Map<OrgId, Map<CallId, CallCommand[]>>();

  constructor(options: FakeCallCommandsOptions = {}) {
    this.#now = options.now ?? (() => new Date(FAKE_CALLS_EPOCH_MS));
    this.#limits = options.limits ?? null;
  }

  async transferCall(tx: OrgTransaction, ctx: CallContext, input: TransferCallInput): Promise<ToolQueuedOutput> {
    assertContextInTransaction(tx, ctx);
    const wanted = targetKey(input.target);
    const targets = this.#targets.get(tx.orgId)?.get(ctx.agentId) ?? [];
    const target = targets.find((candidate) => targetKey(candidate.name) === wanted);
    if (target === undefined) {
      throw new DomainError(
        'not_found',
        'There is no transfer target by that name. Use a name from your instructions, or offer to take a message.',
      );
    }
    if (this.#callCommands(tx.orgId, ctx.callId).some(isUnderWay)) {
      throw new DomainError(
        'conflict',
        'A transfer or the end of the call is already under way. Wait for it; if a transfer fails, offer to take a message.',
      );
    }
    if (this.#limits !== null && !(await this.#limits.checkUse(tx, { kind: 'transfer' })).allowed) {
      throw new DomainError(
        'unavailable',
        "Calls can't be transferred right now. Say so, and offer to take a message instead.",
      );
    }
    // Checked again after the wait above, so two transfers asked at once can't both be queued.
    if (this.#callCommands(tx.orgId, ctx.callId).some(isUnderWay)) {
      throw new DomainError(
        'conflict',
        'A transfer or the end of the call is already under way. Wait for it; if a transfer fails, offer to take a message.',
      );
    }
    this.#write(tx.orgId, ctx.callId, { kind: 'transfer', target: target.name, number: target.number });
    return { status: 'queued' };
  }

  async endCall(tx: OrgTransaction, ctx: CallContext, input: EndCallInput): Promise<ToolQueuedOutput> {
    assertContextInTransaction(tx, ctx);
    const endUnderWay = this.#callCommands(tx.orgId, ctx.callId).some(
      (command) => command.payload.kind === 'end' && isUnderWay(command),
    );
    if (!endUnderWay) this.#write(tx.orgId, ctx.callId, { kind: 'end', reason: input.reason });
    return { status: 'queued' };
  }

  /**
   * Test control: gives the organization's agent these transfer targets, replacing its earlier ones (8
   * `agents`; 10.4 agents "transfer targets"). Each is checked with CallTransferTargetSchema, as
   * `PATCH /v1/agents/{id}` stores it: a name of 1 to 120 characters once trimmed, kept trimmed, and an
   * E.164 number. A bad one rejects with the ZodError and changes nothing.
   */
  setTransferTargets(orgId: OrgId, agentId: AgentId, targets: readonly CallTransferTarget[]): void {
    const checked = targets.map((target) => CallTransferTargetSchema.parse(target));
    let agents = this.#targets.get(orgId);
    if (agents === undefined) {
      agents = new Map();
      this.#targets.set(orgId, agents);
    }
    agents.set(agentId, checked);
  }

  /** Test control: the agent's transfer targets, in the order set. Copies. */
  transferTargets(orgId: OrgId, agentId: AgentId): CallTransferTarget[] {
    return (this.#targets.get(orgId)?.get(agentId) ?? []).map((target) => ({ ...target }));
  }

  /** Test control: the call's commands in the order they were written, as the runner reads them (8). Copies. */
  commands(orgId: OrgId, callId: CallId): CallCommand[] {
    return this.#callCommands(orgId, callId).map((command) => structuredClone(command));
  }

  /**
   * Test control: settles a command as the runner does (9.1 "Transfer"; 8 `call_commands.status`): a
   * `queued` command becomes `running` (sent to the engine), `done` or `failed` (the call ended before
   * it ran); a `running` one becomes `done` or `failed`. Answers the command. Throws a TypeError for a
   * command the organization doesn't have, or one already `done` or `failed`.
   */
  settle(orgId: OrgId, commandId: string, status: FakeCallCommandSettlement): CallCommand {
    for (const commands of this.#commands.get(orgId)?.values() ?? []) {
      const command = commands.find((candidate) => candidate.id === commandId);
      if (command === undefined) continue;
      if (!isUnderWay(command) || (command.status === 'running' && status === 'running')) {
        throw new TypeError(`command ${commandId} is ${command.status} and can't become ${status}`);
      }
      command.status = status;
      return structuredClone(command);
    }
    throw new TypeError(`no command ${commandId} in ${orgId}`);
  }

  #callCommands(orgId: OrgId, callId: CallId): readonly CallCommand[] {
    return this.#commands.get(orgId)?.get(callId) ?? [];
  }

  #write(orgId: OrgId, callId: CallId, payload: CallCommandPayload): void {
    const command: CallCommand = {
      id: `cmd_${this.#nextId}`,
      callId,
      payload: CallCommandPayloadSchema.parse(payload),
      status: 'queued',
      createdAt: this.#now(),
    };
    this.#nextId += 1;
    let calls = this.#commands.get(orgId);
    if (calls === undefined) {
      calls = new Map();
      this.#commands.set(orgId, calls);
    }
    const commands = calls.get(callId);
    if (commands === undefined) calls.set(callId, [command]);
    else commands.push(command);
  }
}

/** A command the runner hasn't finished: `queued` or `running` (8 `call_commands.status`). */
function isUnderWay(command: CallCommand): boolean {
  return command.status === 'queued' || command.status === 'running';
}

/** A target name compared ignoring case and surrounding spaces (10.3 transferCall). */
function targetKey(name: string): string {
  return name.normalize('NFC').trim().toLowerCase();
}

/** The call context and the transaction name one organization (QUESTIONS.md Q24). */
function assertContextInTransaction(tx: OrgTransaction, ctx: CallContext): void {
  if (ctx.orgId !== tx.orgId) {
    throw new TypeError(`the call context is for ${ctx.orgId} but the transaction runs as ${tx.orgId} (Q24)`);
  }
}
