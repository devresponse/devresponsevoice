// Commands from the agent's tools to the call runner (W1-RUN): transferCall and endCall write a
// `call_commands` row (8), and the runner carries it out once the agent stops speaking (9.1
// "Transfer"; 10.3 "queued"). The runner reads and settles the rows itself; the tools only write them.

import { z } from 'zod';
import { type CallContext, type CallId, E164Schema, type OrgTransaction } from '../common.ts';
import type { EndCallInput, ToolQueuedOutput, TransferCallInput } from '../tools.ts';

/** What a command does (8 `call_commands.kind`). */
export const CallCommandKindSchema = z.enum(['transfer', 'end']);
export type CallCommandKind = z.infer<typeof CallCommandKindSchema>;

/**
 * A command's payload: JSON in `call_commands.payload` (8). `kind` repeats the row's kind column, so a
 * payload parses on its own.
 */
export const CallCommandPayloadSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal(CallCommandKindSchema.enum.transfer),
    /** The transfer target's name, as the agent's settings give it (8 `agents` transfer targets). */
    target: z.string().min(1).max(120),
    /**
     * The staff number to transfer to (IN-4); the runner passes it to the engine as a tel: URI
     * (VoiceEngine.transfer).
     */
    number: E164Schema,
  }),
  z.strictObject({
    kind: z.literal(CallCommandKindSchema.enum.end),
    /** Why the call ends, as the agent said (10.3 endCall). */
    reason: z.string().min(1).max(200),
  }),
]);
export type CallCommandPayload = z.infer<typeof CallCommandPayloadSchema>;

/**
 * A command's state (8 `call_commands.status`):
 * - `queued`: written by the tool; waits for the agent to stop speaking (9.1).
 * - `running`: the runner sent it to the engine; a transfer waits for its outcome (10.2 "transfer outcome").
 * - `done`: carried out: the transfer connected, or the call ended.
 * - `failed`: the transfer didn't connect (IN-4: the agent then offers to take a message), or the call
 *   ended before the command ran.
 */
export const CallCommandStatusSchema = z.enum(['queued', 'running', 'done', 'failed']);
export type CallCommandStatus = z.infer<typeof CallCommandStatusSchema>;

/** A `call_commands` row, in process (8). */
export interface CallCommand {
  id: string;
  callId: CallId;
  payload: CallCommandPayload;
  status: CallCommandStatus;
  createdAt: Date;
}

/**
 * One of an agent's transfer targets (8 `agents`; 10.4 agents "transfer targets"): a name the agent
 * says, and a staff number (IN-4). Stored as JSON on `agents` and set through `PATCH /v1/agents/{id}`.
 */
export const CallTransferTargetSchema = z.strictObject({
  name: z.string().trim().min(1).max(120),
  number: E164Schema,
});
export type CallTransferTarget = z.infer<typeof CallTransferTargetSchema>;

/**
 * The tools' side of call commands (W1-RUN; 9.1 "Transfer"; 10.3). Every method runs in the
 * organization's transaction and writes only for the call in its CallContext. A call's commands run
 * in the order they were written.
 */
export interface CallCommands {
  /**
   * transferCall (10.3; IN-4): finds the target among the call's agent's transfer targets (`ctx.agentId`;
   * 8 `agents`) by name, ignoring case and surrounding spaces, and queues a `transfer` command with
   * its name and number for the call. The runner sends it once the agent stops speaking (9.1).
   *
   * Refuses with `not_found` when the agent has no target by that name, `conflict` while a
   * `transfer` or an `end` is already `queued` or `running` on the call, and then `unavailable` when
   * BillingLimits.checkUse refuses one more transfer for the organization: its transfers are used up
   * and it may not go past them (14.3 Free "Refused"), its spending cap is reached (BL-8), or it is
   * suspended. The refusal's text tells the agent to offer to take a message, as after a failed
   * transfer (IN-4), and nothing is queued (QUESTIONS.md Q237). Whether an outbound call may
   * transfer at all is W1-TOOLS's check (`if_allowed`; QUESTIONS.md Q23). Called by W1-TOOLS.
   */
  transferCall(tx: OrgTransaction, ctx: CallContext, input: TransferCallInput): Promise<ToolQueuedOutput>;

  /**
   * endCall (10.3): queues an `end` command with the agent's reason. The runner hangs up once the agent
   * stops speaking (9.1). Never refused on a live call, so "stop calling me" always ends it (L-2,
   * 11.3); while an `end` is already `queued` or `running`, it answers `queued` again and writes
   * nothing. Called by W1-TOOLS.
   */
  endCall(tx: OrgTransaction, ctx: CallContext, input: EndCallInput): Promise<ToolQueuedOutput>;
}
