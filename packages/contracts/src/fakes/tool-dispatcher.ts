// An in-memory ToolDispatcher (W1-TOOLS; 10.3; 4.3; QUESTIONS.md Q25) for the tests of the tool
// server's routes, the runner's client delegation and every package that calls tools. It does what
// the header of domains/tool-dispatcher.ts lists, with the contract's own functions (toolGate,
// toolHandlers, invalidToolInput, toToolError), over the services it is given: this package's fakes,
// or a test's stubs. Deterministic: no clock, no IDs and no timers of its own. Each tool call runs in
// one transaction from the runner it is given: by default a FakeTransactionRunner, which hands out
// fakeOrgTransaction handles and records how each transaction ended.

import type { CallContext, OrgId, OrgTransaction } from '../common.ts';
import {
  invalidToolInput,
  TOOL_GATE_MESSAGES,
  TOOL_UNAVAILABLE_MESSAGE,
  type ToolCallResult,
  type ToolDispatcher,
  type ToolGateFacts,
  type ToolHandlers,
  type ToolServices,
  toolGate,
  toolHandlers,
  toToolError,
} from '../domains/tool-dispatcher.ts';
import {
  TOOLS,
  type ToolDefinition,
  type ToolError,
  type ToolInput,
  type ToolName,
  type ToolOutput,
} from '../tools.ts';
import { fakeOrgTransaction } from './org-transaction.ts';

/**
 * Runs `work` in one transaction as the organization: commits when it resolves and rolls back when it
 * throws, rethrowing the error (the shape of the suites' TransactionDriver.inTransaction).
 */
export type OrgTransactionRunner = <T>(orgId: OrgId, work: (tx: OrgTransaction) => Promise<T>) => Promise<T>;

/** One transaction a FakeTransactionRunner opened, and how it ended. */
export interface FakeTransactionRecord {
  orgId: OrgId;
  /** The handle `work` got: a fakeOrgTransaction(orgId) of its own. */
  tx: OrgTransaction;
  /** `open` until `work` settles; then `committed`, or `rolled_back` when `work` threw or the commit failed. */
  outcome: 'open' | 'committed' | 'rolled_back';
}

/**
 * Transactions for fakes and their tests. Each `inTransaction` hands `work` a fresh
 * fakeOrgTransaction(orgId) and records how the transaction ended, so a test can see what committed
 * and what rolled back. It undoes nothing and tells no fake that a transaction rolled back: fakes keep
 * their data in memory, so a fake's write stays unless the fake undid it itself (FakeMessageService
 * removes a message when its own createCallback call fails). FakeEventSink.rollback(tx) and
 * FakeUploadService.rollback(tx) are for a test to call, with the handle `transactions` holds. After a
 * rollback that follows a write (an output that fails its schema, failNextCommit, a service that
 * throws after writing), read `transactions` for the outcome, not the fakes' data.
 *
 * Test controls: `transactions`, `failNextCommit`.
 */
export class FakeTransactionRunner {
  readonly #records: FakeTransactionRecord[] = [];
  readonly #commitFailures: Error[] = [];

  /**
   * Runs `work` in a new transaction as `orgId`: commits when it resolves, and answers its result;
   * rolls back when it throws, and rethrows. Bound to the runner, so it can be passed on its own
   * (FakeToolDispatcherOptions.inTransaction).
   */
  readonly inTransaction: OrgTransactionRunner = async <T>(
    orgId: OrgId,
    work: (tx: OrgTransaction) => Promise<T>,
  ): Promise<T> => {
    const record: FakeTransactionRecord = { orgId, tx: fakeOrgTransaction(orgId), outcome: 'open' };
    this.#records.push(record);
    let result: T;
    try {
      result = await work(record.tx);
    } catch (error) {
      record.outcome = 'rolled_back';
      throw error;
    }
    const commitFailure = this.#commitFailures.shift();
    if (commitFailure !== undefined) {
      record.outcome = 'rolled_back';
      throw commitFailure;
    }
    record.outcome = 'committed';
    return result;
  };

  /** Test control: every transaction opened, oldest first, with how it ended. Copies, holding the same handles. */
  get transactions(): FakeTransactionRecord[] {
    return this.#records.map((record) => ({ ...record }));
  }

  /**
   * Test control: the next commit fails with `error`, as a lost connection or a serialization failure
   * would: the transaction rolls back and `inTransaction` rejects with `error`. A transaction that
   * rolls back doesn't use it up.
   */
  failNextCommit(error: Error = new Error('injected failure: the commit failed')): void {
    this.#commitFailures.push(error);
  }
}

/** What FakeToolDispatcher takes. */
export interface FakeToolDispatcherOptions {
  /** The domain services the tools are served by: this package's fakes, or a test's own stubs. */
  services: ToolServices;
  /**
   * Opens the one transaction each tool call runs in (10.3). Default: the `inTransaction` of a new
   * FakeTransactionRunner; pass one of your own to read its transactions.
   */
  inTransaction?: OrgTransactionRunner;
  /**
   * Gets each failure the dispatcher logs, with its detail (Q25): the value it caught. A sink that
   * throws doesn't fail the call. The fake also keeps them in `logged`.
   */
  log?: (error: unknown) => void;
}

/** A gate's refusal, thrown out of the transaction's work so the transaction rolls back (header: any failure after step 3). */
class GateRefusal extends Error {
  override readonly name = 'GateRefusal';
  readonly answer: ToolError;

  constructor(answer: ToolError) {
    super(answer.error.message);
    this.answer = answer;
  }
}

/**
 * What the tool's service method threw (header step 5), carried out of the transaction's work so the
 * transaction rolls back and only this failure goes through toToolError: a DomainError keeps its code
 * only when the service threw it.
 */
class ServiceFailure extends Error {
  override readonly name = 'ServiceFailure';
  /** The value the service method threw, as caught. */
  readonly thrown: unknown;

  constructor(thrown: unknown) {
    super('the service method threw');
    this.thrown = thrown;
  }
}

/** The answer to a failure nobody can act on (Q25), none of whose detail reaches the model: a new object each time. */
function unavailable(): ToolError {
  return { error: { code: 'unavailable', message: TOOL_UNAVAILABLE_MESSAGE } };
}

/**
 * ToolDispatcher in memory (W1-TOOLS; 10.3). For one call, in the order the header of
 * domains/tool-dispatcher.ts lists:
 * 1. a tool its direction doesn't offer, or a name that is no tool, is `not_allowed`
 *    (TOOL_GATE_MESSAGES.notOffered), and nothing runs;
 * 2. input that fails `TOOLS[name].input` as given, `undefined` included (nothing reads it as `{}`),
 *    is `invalid_input` (invalidToolInput), and nothing runs;
 * 3. it opens one transaction as `ctx.orgId` and reads the facts there: CallerVerification.state of
 *    `ctx.callId` for every tool and, outbound, TaskService.get of `ctx.taskId`;
 * 4. it answers toolGate's refusal, if there is one;
 * 5. it calls the service method toolHandlers maps the tool to, with the parsed input (the schema's
 *    output, its text trimmed);
 * 6. it parses the output with `TOOLS[name].output`, and commits.
 * The transaction commits exactly when the answer is ok: a gate's refusal, a failure of the facts or
 * the service, an output that fails its schema and a failed commit all roll it back. What the service
 * method throws is answered through toToolError: a DomainError keeps its code and message, anything
 * else is `unavailable`. Anything else thrown (by a read of the facts, the transaction, the output's
 * schema or the commit), a DomainError included, is `unavailable` with TOOL_UNAVAILABLE_MESSAGE
 * (header steps 3 and 6). Every exception it catches but a gate's refusal is logged with its detail,
 * as the value caught: the service's DomainErrors too, which the header leaves to the
 * implementation. A tool not offered and input that fails its schema are answered without a log.
 * `call` never rejects.
 *
 * Test controls: `logged`.
 */
export class FakeToolDispatcher implements ToolDispatcher {
  readonly #services: ToolServices;
  readonly #handlers: ToolHandlers;
  readonly #inTransaction: OrgTransactionRunner;
  readonly #log: ((error: unknown) => void) | undefined;
  readonly #logged: unknown[] = [];

  constructor(options: FakeToolDispatcherOptions) {
    this.#services = options.services;
    this.#handlers = toolHandlers(options.services);
    this.#inTransaction = options.inTransaction ?? new FakeTransactionRunner().inTransaction;
    this.#log = options.log;
  }

  async call<N extends ToolName>(ctx: CallContext, name: N, input: unknown): Promise<ToolCallResult<N>> {
    try {
      if (!Object.hasOwn(TOOLS, name) || TOOLS[name][ctx.direction] === 'no') {
        return { ok: false, error: { error: { code: 'not_allowed', message: TOOL_GATE_MESSAGES.notOffered } } };
      }
      const definition: ToolDefinition = TOOLS[name];
      const parsed = definition.input.safeParse(input);
      if (!parsed.success) return { ok: false, error: invalidToolInput(parsed.error) };
      const toolInput = parsed.data as ToolInput<N>;
      const output = await this.#inTransaction(ctx.orgId, (tx) => this.#run(tx, ctx, name, toolInput));
      return { ok: true, output };
    } catch (error) {
      if (error instanceof GateRefusal) return { ok: false, error: error.answer };
      if (error instanceof ServiceFailure) {
        this.#logFailure(error.thrown);
        return { ok: false, error: toToolError(error.thrown) };
      }
      // A read of the facts, the transaction, the output's schema or the commit: whatever it threw, a
      // DomainError included, is a bug or an outage, never words for the model (header steps 3 and 6).
      this.#logFailure(error);
      return { ok: false, error: unavailable() };
    }
  }

  /** Test control: every failure logged, oldest first, as the values caught. A copy. */
  get logged(): unknown[] {
    return [...this.#logged];
  }

  /** Steps 3 to 6, in the transaction: the facts, the gates, the service and its output. */
  async #run<N extends ToolName>(
    tx: OrgTransaction,
    ctx: CallContext,
    name: N,
    input: ToolInput<N>,
  ): Promise<ToolOutput<N>> {
    const refusal = toolGate(ctx, name, input, await this.#facts(tx, ctx));
    if (refusal !== null) throw new GateRefusal(refusal);
    let output: ToolOutput<N>;
    try {
      output = await this.#handlers[name](tx, ctx, input);
    } catch (error) {
      throw new ServiceFailure(error);
    }
    const definition: ToolDefinition = TOOLS[name];
    return definition.output.parse(output) as ToolOutput<N>;
  }

  /** What the gates read (ToolGateFacts): the call's verification and, outbound, its task. */
  async #facts(tx: OrgTransaction, ctx: CallContext): Promise<ToolGateFacts> {
    const verification = await this.#services.verification.state(tx, ctx.callId);
    const task = ctx.direction === 'outbound' ? await this.#services.tasks.get(tx, ctx.taskId) : null;
    return { verification, task };
  }

  #logFailure(error: unknown): void {
    this.#logged.push(error);
    try {
      this.#log?.(error);
    } catch {
      // A log sink that fails must not fail the call: the answer is decided already.
    }
  }
}
