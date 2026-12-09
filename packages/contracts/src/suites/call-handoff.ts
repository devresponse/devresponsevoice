// The CallHandoff contract (9.1 step 5; QUESTIONS.md Q258). W1-RUN's implementation passes it, and so
// does FakeCallHandoff.
//
// The suite uses only the interface and the driver, which does what the interface can't express:
// write a call row as call setup does, and read which calls wait for a runner. That a rollback takes a
// handover back is the implementation's own test, on its database: the fakes keep no transactions.
// `options.create()` returns a fresh subject with no calls for every test.

import { describe, expect, it } from '@devresponse/voice-testing';
import type { CallId, OrgId, OrgTransaction } from '../common.ts';
import type { CallHandoff } from '../domains/call-handoff.ts';
import { DomainError } from '../domains/errors.ts';
import type { CreateInstance, SuiteInstance, TransactionDriver } from './instance.ts';

type Awaitable<T> = T | Promise<T>;

/** A call waiting for a runner. */
export interface WaitingCall {
  orgId: OrgId;
  callId: CallId;
}

/** The subject's calls and its runners' queue, bound to the subject. A method may return a promise. */
export interface CallHandoffDriver extends TransactionDriver {
  /** Writes a call row for the transaction's organization, as call setup does, and gives its ID. */
  createCall(tx: OrgTransaction): Awaitable<CallId>;
  /** The calls handed over and not yet taken by a runner, once for each, in any order. */
  waiting(): Awaitable<readonly WaitingCall[]>;
}

/** How callHandoffContract reaches the implementation under test. */
export interface CallHandoffContractOptions {
  /** A fresh subject with no calls, and its driver, for every test; `dispose` runs after the test. */
  create: CreateInstance<CallHandoff, CallHandoffDriver>;
  /** Milliseconds allowed per test. Default: the runner's. */
  testTimeoutMs?: number;
}

type Instance = SuiteInstance<CallHandoff, CallHandoffDriver>;

const ORG_A: OrgId = 'org_handoff_a';
const ORG_B: OrgId = 'org_handoff_b';

/** Orders waiting calls by organization, then call. */
function byCall(a: WaitingCall, b: WaitingCall): number {
  if (a.orgId !== b.orgId) return a.orgId < b.orgId ? -1 : 1;
  return a.callId < b.callId ? -1 : a.callId > b.callId ? 1 : 0;
}

/** The waiting calls, sorted, so tests compare them whatever order the queue keeps. */
async function waitingCalls(driver: CallHandoffDriver): Promise<WaitingCall[]> {
  const found = await driver.waiting();
  return found.map((call) => ({ orgId: call.orgId, callId: call.callId })).sort(byCall);
}

async function refusal(work: () => Promise<unknown>): Promise<unknown> {
  try {
    await work();
  } catch (error) {
    return error;
  }
  return null;
}

export function callHandoffContract(name: string, options: CallHandoffContractOptions): void {
  const timeout = options.testTimeoutMs === undefined ? undefined : { timeout: options.testTimeoutMs };
  /** One test with a fresh instance, disposed of after it. */
  const test = (title: string, body: (instance: Instance) => Promise<void>): void => {
    it(
      title,
      async () => {
        const instance = await options.create();
        try {
          await body(instance);
        } finally {
          await instance.dispose?.();
        }
      },
      timeout,
    );
  };

  describe(`CallHandoff contract: ${name}`, () => {
    test('hands the call to the runners in the transaction that wrote it (9.1 step 5)', async ({ subject, driver }) => {
      const callId = await driver.inTransaction(ORG_A, async (tx) => {
        const id = await driver.createCall(tx);
        await subject.handOff(tx, id);
        return id;
      });
      expect(await waitingCalls(driver)).toEqual([{ orgId: ORG_A, callId }]);
    });

    test('hands a call over once, however often a retried webhook asks', async ({ subject, driver }) => {
      const callId = await driver.inTransaction(ORG_A, async (tx) => {
        const id = await driver.createCall(tx);
        await subject.handOff(tx, id);
        await subject.handOff(tx, id);
        return id;
      });
      await driver.inTransaction(ORG_A, (tx) => subject.handOff(tx, callId));
      expect(await waitingCalls(driver)).toEqual([{ orgId: ORG_A, callId }]);
    });

    test('keeps each call apart, in one organization and across two', async ({ subject, driver }) => {
      const handOver = (orgId: OrgId) =>
        driver.inTransaction(orgId, async (tx) => {
          const id = await driver.createCall(tx);
          await subject.handOff(tx, id);
          return id;
        });
      const first = await handOver(ORG_A);
      const second = await handOver(ORG_A);
      const third = await handOver(ORG_B);
      expect(new Set([first, second, third]).size).toBe(3);
      const expected = [
        { orgId: ORG_A, callId: first },
        { orgId: ORG_A, callId: second },
        { orgId: ORG_B, callId: third },
      ].sort(byCall);
      expect(await waitingCalls(driver)).toEqual(expected);
    });

    test("refuses with not_found a call its organization doesn't have, another organization's included", async ({
      subject,
      driver,
    }) => {
      const theirs = await driver.inTransaction(ORG_B, async (tx) => driver.createCall(tx));
      for (const callId of ['call_handoff_missing', theirs]) {
        const error = await refusal(() => driver.inTransaction(ORG_A, (tx) => subject.handOff(tx, callId)));
        expect(error).toBeInstanceOf(DomainError);
        expect((error as DomainError).code).toBe('not_found');
      }
      expect(await waitingCalls(driver)).toEqual([]);
    });
  });
}
