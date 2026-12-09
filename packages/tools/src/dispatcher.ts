// The ToolDispatcher (W1-TOOLS; design 10.3; 4.3 "The 14 tools are the same functions either way";
// contracts src/domains/tool-dispatcher.ts, QUESTIONS.md Q25 and Q171). The tool server's routes
// call it after the call token check, and the runner calls it directly with client delegation, so
// every tool call, on every engine, takes the same steps:
// 1. a tool the call's direction doesn't offer, or a name that is no tool: `not_allowed`;
// 2. the input parsed with the tool's schema, as given: `invalid_input`;
// 3. one transaction as the organization, in which it reads the call's verification state and,
//    outbound, its task;
// 4. the catalog's gates (`toolGate`);
// 5. the service method `toolHandlers` names, with the parsed input;
// 6. the output parsed with the tool's output schema, then the commit.
// It commits exactly when the answer is the output, and never rejects. What the model gets as
// `unavailable` (TOOL_UNAVAILABLE_MESSAGE) is logged with its detail and the call's IDs; a tool's
// input and output are never logged, since they hold what callers said. Every call records its
// duration in `voice.tool.duration` (13.4).

import {
  type CallContext,
  invalidToolInput,
  METRICS,
  type OrgId,
  type OrgTransaction,
  TOOL_GATE_MESSAGES,
  TOOL_UNAVAILABLE_MESSAGE,
  TOOLS,
  type ToolCallResult,
  type ToolDefinition,
  type ToolDispatcher,
  type ToolError,
  type ToolGateFacts,
  type ToolHandlers,
  type ToolInput,
  type ToolName,
  type ToolOutput,
  type ToolServices,
  toolGate,
  toolHandlers,
  toToolError,
} from '@devresponse/voice-contracts';
import { type Logger, recordDuration } from '@devresponse/voice-core';
import { type VoiceDatabase, withOrg } from '@devresponse/voice-db';
import type { Kysely } from 'kysely';

/**
 * Runs `work` in one transaction as the organization: commits when it resolves, and rolls back and
 * rethrows when it throws (10.3 "one transaction per tool as the organization").
 */
export type OrgTransactionRunner = <T>(orgId: OrgId, work: (tx: OrgTransaction) => Promise<T>) => Promise<T>;

/** The runner the server wires: `withOrg` on the Voice database (packages/db). */
export function orgTransactions(db: Kysely<VoiceDatabase>): OrgTransactionRunner {
  return (orgId, work) => withOrg(db, orgId, work);
}

/** What createToolDispatcher takes. */
export interface ToolDispatcherOptions {
  /** The domain services the tools are served by (contracts `ToolServices`). */
  services: ToolServices;
  /** Opens each tool call's transaction as the organization: `orgTransactions(db)` in the server. */
  inTransaction: OrgTransactionRunner;
  /** Where failures are logged (Q25). Never gets a tool's input or output. */
  logger: Logger;
}

/** A gate's refusal, thrown out of the transaction's work so the transaction rolls back. */
class GateRefusal extends Error {
  override readonly name = 'GateRefusal';
  readonly answer: ToolError;

  constructor(answer: ToolError) {
    super(answer.error.message);
    this.answer = answer;
  }
}

/** What the tool's service method threw, carried out of the transaction so only it goes through toToolError. */
class ServiceFailure extends Error {
  override readonly name = 'ServiceFailure';
  readonly thrown: unknown;

  constructor(thrown: unknown) {
    super('the service method threw');
    this.thrown = thrown;
  }
}

/** Where a failure answered `unavailable` happened, for the log line. */
type FailureStage = 'service' | 'transaction';

function unavailable(): ToolError {
  return { error: { code: 'unavailable', message: TOOL_UNAVAILABLE_MESSAGE } };
}

function notOffered(): ToolError {
  return { error: { code: 'not_allowed', message: TOOL_GATE_MESSAGES.notOffered } };
}

/** Whether `name` is one of the 14 tools: only TOOLS' own keys are (never `toString` or `__proto__`). */
export function isToolName(name: unknown): name is ToolName {
  return typeof name === 'string' && Object.hasOwn(TOOLS, name);
}

/** Builds the dispatcher the routes and the runner share (api-kit `DomainServices.toolDispatcher`). */
export function createToolDispatcher(options: ToolDispatcherOptions): ToolDispatcher {
  const handlers: ToolHandlers = toolHandlers(options.services);
  const { services, inTransaction, logger } = options;

  /** What the gates read, in the tool's transaction (ToolGateFacts). */
  async function facts(tx: OrgTransaction, ctx: CallContext): Promise<ToolGateFacts> {
    const verification = await services.verification.state(tx, ctx.callId);
    const task = ctx.direction === 'outbound' ? await services.tasks.get(tx, ctx.taskId) : null;
    return { verification, task };
  }

  /** Steps 3 to 6, inside the transaction. */
  async function run<N extends ToolName>(
    tx: OrgTransaction,
    ctx: CallContext,
    name: N,
    input: ToolInput<N>,
  ): Promise<ToolOutput<N>> {
    const refusal = toolGate(ctx, name, input, await facts(tx, ctx));
    if (refusal !== null) throw new GateRefusal(refusal);
    let output: ToolOutput<N>;
    try {
      output = await handlers[name](tx, ctx, input);
    } catch (error) {
      throw new ServiceFailure(error);
    }
    const definition: ToolDefinition = TOOLS[name];
    return definition.output.parse(output) as ToolOutput<N>;
  }

  /** The IDs a log line carries: never the caller's number, input or output (core README "Logs"). */
  function ids(ctx: CallContext, tool: string): Record<string, string | null> {
    return {
      org_id: ctx.orgId,
      agent_id: ctx.agentId,
      call_id: ctx.callId,
      task_id: ctx.taskId,
      direction: ctx.direction,
      tool,
    };
  }

  function logUnavailable(ctx: CallContext, tool: string, stage: FailureStage, error: unknown): void {
    try {
      logger.error('a tool call failed; the agent was told it is unavailable', { ...ids(ctx, tool), stage, error });
    } catch {
      // A log sink that fails must not fail the call: the answer is decided already.
    }
  }

  /** Steps 1 to 6 for one call: the answer, never a rejection. */
  async function answer<N extends ToolName>(ctx: CallContext, name: N, input: unknown): Promise<ToolCallResult<N>> {
    try {
      if (!isToolName(name) || TOOLS[name][ctx.direction] === 'no') return { ok: false, error: notOffered() };
      const definition: ToolDefinition = TOOLS[name];
      const parsed = definition.input.safeParse(input);
      if (!parsed.success) return { ok: false, error: invalidToolInput(parsed.error) };
      const toolInput = parsed.data as ToolInput<N>;
      const output = await inTransaction(ctx.orgId, (tx) => run(tx, ctx, name, toolInput));
      return { ok: true, output };
    } catch (error) {
      if (error instanceof GateRefusal) return { ok: false, error: error.answer };
      if (error instanceof ServiceFailure) {
        const answer = toToolError(error.thrown);
        if (answer.error.code === 'unavailable') logUnavailable(ctx, name, 'service', error.thrown);
        else {
          try {
            logger.info('a tool call was refused by its service', { ...ids(ctx, name), code: answer.error.code });
          } catch {
            // As above: logging never changes the answer.
          }
        }
        return { ok: false, error: answer };
      }
      // The transaction, a read of the facts, the output's schema or the commit: whatever it threw,
      // a DomainError included, is a bug or an outage, never words for the model (header steps 3, 6).
      logUnavailable(ctx, name, 'transaction', error);
      return { ok: false, error: unavailable() };
    }
  }

  return {
    async call<N extends ToolName>(ctx: CallContext, name: N, input: unknown): Promise<ToolCallResult<N>> {
      const started = performance.now();
      const result = await answer(ctx, name, input);
      recordToolDuration(name, performance.now() - started, result.ok);
      return result;
    },
  };
}

/**
 * One data point of `voice.tool.duration` (13.4 "tool answer: p95 under 800 ms"; contracts METRICS,
 * Q269) per call, from its arrival in `call` to its answer: `ok` for the output, `error` for every
 * error answer, those refused before the transaction included (QUESTIONS.md Q7). The name goes as
 * received: the helper records one that is no tool as `other`. A metrics failure changes no answer.
 */
function recordToolDuration(name: string, ms: number, ok: boolean): void {
  try {
    recordDuration(METRICS.TOOL_DURATION, ms, { tool: name as ToolName, outcome: ok ? 'ok' : 'error' });
  } catch {
    // Telemetry never fails a tool call: the answer is decided already.
  }
}
