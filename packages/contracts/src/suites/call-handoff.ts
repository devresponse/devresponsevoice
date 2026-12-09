// The CallHandoff contract (9.1 step 5; QUESTIONS.md Q258, Q260). W1-RUN's implementation passes it,
// and so does FakeCallHandoff.
//
// The suite uses only the interface and the driver, which does what the interface can't express:
// write a call row as call setup does, and read which calls wait for a runner and which events a call
// was given. That a rollback takes a handover or its events back is the implementation's own test, on
// its database: the fakes keep no transactions. `options.create()` returns a fresh subject with no
// calls for every test.

import { describe, expect, it } from '@devresponse/voice-testing';
import type { CallId, OrgId, OrgTransaction } from '../common.ts';
import type { CallHandoff } from '../domains/call-handoff.ts';
import { DomainError } from '../domains/errors.ts';
import type { VoiceEvent } from '../vendors/voice-engine.ts';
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
  /**
   * The events delivered for the call (`deliverEvents`), in the order they were kept, once per ID.
   * No runner runs during the suite, so none has been taken.
   */
  delivered(orgId: OrgId, callId: CallId): Awaitable<readonly VoiceEvent[]>;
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

/** A transcript turn as an engine reports it, with the provider's event ID. */
function said(id: string, text: string, at = 1_000): VoiceEvent {
  return { id, at, type: 'said', who: 'caller', text, final: true };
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

    test("keeps a webhook's events for the call, in the order given (9.1 4b)", async ({ subject, driver }) => {
      const events = [said('evt_1', 'Hello'), { id: 'evt_2', at: 1_500, type: 'key', key: '5' } as VoiceEvent];
      const callId = await driver.inTransaction(ORG_A, async (tx) => {
        const id = await driver.createCall(tx);
        await subject.deliverEvents(tx, id, events);
        return id;
      });
      expect(await driver.delivered(ORG_A, callId)).toEqual(events);
    });

    test('keeps an event once, however often a retried webhook delivers it (10.1)', async ({ subject, driver }) => {
      const callId = await driver.inTransaction(ORG_A, async (tx) => driver.createCall(tx));
      await driver.inTransaction(ORG_A, (tx) =>
        subject.deliverEvents(tx, callId, [said('evt_1', 'Hello'), said('evt_2', 'I need a booking', 2_000)]),
      );
      await driver.inTransaction(ORG_A, (tx) =>
        subject.deliverEvents(tx, callId, [
          said('evt_2', 'I need a booking', 2_000),
          said('evt_3', 'Tomorrow', 3_000),
          said('evt_3', 'Tomorrow', 3_000),
        ]),
      );
      await driver.inTransaction(ORG_A, (tx) => subject.deliverEvents(tx, callId, []));
      expect((await driver.delivered(ORG_A, callId)).map((event) => event.id)).toEqual(['evt_1', 'evt_2', 'evt_3']);
    });

    test("keeps each call's events apart: the same ID on another call is another event", async ({
      subject,
      driver,
    }) => {
      const deliver = (orgId: OrgId, text: string) =>
        driver.inTransaction(orgId, async (tx) => {
          const id = await driver.createCall(tx);
          await subject.deliverEvents(tx, id, [said('evt_same', text)]);
          return id;
        });
      const first = await deliver(ORG_A, 'First');
      const second = await deliver(ORG_A, 'Second');
      const third = await deliver(ORG_B, 'Third');
      expect(await driver.delivered(ORG_A, first)).toEqual([said('evt_same', 'First')]);
      expect(await driver.delivered(ORG_A, second)).toEqual([said('evt_same', 'Second')]);
      expect(await driver.delivered(ORG_B, third)).toEqual([said('evt_same', 'Third')]);
    });

    test("refuses events with not_found for a call its organization doesn't have, keeping none", async ({
      subject,
      driver,
    }) => {
      const theirs = await driver.inTransaction(ORG_B, async (tx) => driver.createCall(tx));
      for (const [callId, events] of [
        ['call_handoff_missing', [said('evt_1', 'Hello')]],
        [theirs, [said('evt_1', 'Hello')]],
        [theirs, []],
      ] as const) {
        const error = await refusal(() =>
          driver.inTransaction(ORG_A, (tx) => subject.deliverEvents(tx, callId, events)),
        );
        expect(error).toBeInstanceOf(DomainError);
        expect((error as DomainError).code).toBe('not_found');
      }
      expect(await driver.delivered(ORG_B, theirs)).toEqual([]);
    });
  });
}
