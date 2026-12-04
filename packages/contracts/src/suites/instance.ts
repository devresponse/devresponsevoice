// The shape every contract suite takes (README "Contract suites"). `options.create()` returns a fresh
// subject for each test, together with the driver bound to it and an optional cleanup.

import { it, type TestFn, type TestOptions } from '@devresponse/voice-testing';
import type { OrgId, OrgTransaction } from '../common.ts';

export interface SuiteInstance<S, D> {
  /** The implementation under test: an adapter, a service or a fake. */
  subject: S;
  /**
   * What the interface can't express, bound to this subject: seeding data, injecting a vendor
   * failure, signing a webhook, reading what was sent. A suite declares its driver's shape. An
   * optional driver method belongs to one of the suite's features (`SkipOption`).
   */
  driver: D;
  /** Runs after each test, for example to drop a test schema or close a sandbox client. */
  dispose?: () => void | Promise<void>;
}

/** The `create` every suite's options carry. */
export type CreateInstance<S, D> = () => SuiteInstance<S, D> | Promise<SuiteInstance<S, D>>;

/**
 * Domain service suites run each call inside a transaction the driver opens as the organization:
 * a real one against a service and its test database, `fakeOrgTransaction(orgId)` against a fake.
 *
 * Calls made at the same time run at the same time. Each `inTransaction` call opens its own
 * transaction, on its own connection, as the service's real callers do: each tool call, API request
 * and job step is its own transaction (QUESTIONS.md Q24), and W2-DIAL's workers run in parallel. The
 * driver never queues or serializes them, so a test that starts calls together (two reservations of
 * an organization's last minutes, two bookings of one slot) checks the service's own lock or
 * constraint. A driver that ran them one at a time, such as one over a single connection, would let a
 * service with no lock pass such a test, so the test calls expectConcurrentTransactions first.
 */
export interface TransactionDriver {
  inTransaction<T>(orgId: OrgId, work: (tx: OrgTransaction) => Promise<T>): Promise<T>;
}

/**
 * How long each transaction of expectConcurrentTransactions waits for the other to open. A driver
 * that runs them at the same time opens both within milliseconds; one that queues them never does.
 */
const CONCURRENT_OPEN_WAIT_MS = 2_000;

/**
 * Fails unless the driver runs two calls made at the same time in transactions open at the same time
 * (TransactionDriver). It opens two transactions as the organization, and each, once open, waits up
 * to CONCURRENT_OPEN_WAIT_MS for the other to open too. A driver that queues them fails with an
 * error naming the rule, so a test of calls made at once never passes without reaching the service's
 * lock, as driverMethod keeps a test from passing without its driver method. The check sees only
 * when `work` starts, so a driver that starts both on one connection still breaks the rule unseen.
 * A suite test that makes calls at the same time calls it first (TransactionDriver).
 */
export async function expectConcurrentTransactions(driver: TransactionDriver, orgId: OrgId): Promise<void> {
  const first = opening();
  const second = opening();
  const open = (mine: Opening, other: Opening): Promise<boolean> =>
    driver.inTransaction(orgId, async () => {
      mine.open();
      return settlesWithin(other.opened, CONCURRENT_OPEN_WAIT_MS);
    });
  const sawEachOther = await Promise.all([open(first, second), open(second, first)]);
  if (sawEachOther.includes(false)) {
    throw new Error(
      `The driver ran two transactions one after the other: the one open first waited ${CONCURRENT_OPEN_WAIT_MS} ms and the other didn't open. TransactionDriver runs calls made at the same time in transactions of their own, at the same time, each on its own connection.`,
    );
  }
}

/** One transaction's opening, which the other waits for. */
interface Opening {
  open(): void;
  opened: Promise<void>;
}

function opening(): Opening {
  let open = (): void => {};
  // The executor runs synchronously, so `open` resolves `opened` from here on.
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

/** Whether the promise settles within `ms`; the timer is cleared either way. */
async function settlesWithin(promise: Promise<void>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([promise.then(() => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Optional features. Some tests need a driver method that an implementation may not be able to
 * give: a sandbox that can't inject a failure, a keyword-only index with no vectors. Each suite names
 * its features (`BlobStoreFeature`…), and each such test belongs to one. An implementation lists the
 * features it can't support in `skip`; the suite registers their tests with `it.skip`, so the report
 * shows them as skipped. A test whose driver method is missing while its feature isn't listed fails,
 * naming the method: no test passes without running.
 */
export interface SkipOption<F extends string> {
  skip?: readonly F[];
}

/** Registers a test with `it`, or with `it.skip` when its feature is listed in `skip`. */
export function testOrSkip<F extends string>(
  skip: readonly F[] | undefined,
  feature: F | null,
  name: string,
  fn: TestFn,
  options?: TestOptions,
): void {
  if (feature !== null && skip?.includes(feature) === true) it.skip(`${name} (skipped: ${feature})`, fn, options);
  else it(name, fn, options);
}

/**
 * The driver method a test needs, bound to its driver. Throws, naming the method, when the driver
 * has none: implement it, or list the test's feature in `skip`.
 */
export function driverMethod<D extends object, K extends keyof D>(driver: D, method: K): NonNullable<D[K]> {
  const value = driver[method];
  if (value === undefined || value === null) {
    throw new Error(
      `The driver has no ${String(method)}. Implement it, or list this test's feature in the suite's skip option.`,
    );
  }
  return (typeof value === 'function' ? value.bind(driver) : value) as NonNullable<D[K]>;
}
