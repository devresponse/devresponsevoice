// The TerminationSecrets contract (7.3 termination credentials; 12 "rotated monthly"; Q244). W1-CRED's
// store passes it, and so does FakeTerminationSecrets.
//
// `options.create()` returns a fresh subject and its driver for every test. The driver only moves the
// subject's clock, which the interface can't do.

import { describe, expect } from '@devresponse/voice-testing';
import type { TrunkId } from '../common.ts';
import { TOLL_FRAUD_CONTROLS } from '../constants.ts';
import {
  type TerminationCredential,
  TerminationRotationBusyError,
  type TerminationSecrets,
} from '../domains/termination-secrets.ts';
import { type CreateInstance, driverMethod, type SkipOption, type SuiteInstance, testOrSkip } from './instance.ts';

type Awaitable<T> = T | Promise<T>;

/** The optional feature of terminationSecretsContract (SkipOption): `clock`, a clock the driver moves. */
export type TerminationSecretsFeature = 'clock';

export interface TerminationSecretsDriver {
  /** Moves the clock the subject reads for `issuedAt` and `activatedAt` forward by `ms` (`clock`). */
  advance?(ms: number): Awaitable<void>;
}

/** How terminationSecretsContract reaches the store under test, and the features it can't support. */
export interface TerminationSecretsContractOptions extends SkipOption<TerminationSecretsFeature> {
  /** A fresh, empty store and its driver for every test; `dispose` runs after the test. */
  create: CreateInstance<TerminationSecrets, TerminationSecretsDriver>;
}

type Instance = SuiteInstance<TerminationSecrets, TerminationSecretsDriver>;

const DAY_MS = 86_400_000;
const ROTATION_MS = TOLL_FRAUD_CONTROLS.TERMINATION_CREDENTIAL_ROTATION_DAYS * DAY_MS;
const LEASE_MS = TOLL_FRAUD_CONTROLS.TERMINATION_ROTATION_LEASE_MS;
const TRUNK: TrunkId = 'trunk_contract_1';
const OTHER: TrunkId = 'trunk_contract_2';

export function terminationSecretsContract(name: string, options: TerminationSecretsContractOptions): void {
  const test = (
    title: string,
    body: (instance: Instance) => Promise<void>,
    ...features: TerminationSecretsFeature[]
  ): void => {
    const skipped = features.find((feature) => options.skip?.includes(feature) === true) ?? null;
    testOrSkip(options.skip, skipped, title, async () => {
      const instance = await options.create();
      try {
        await body(instance);
      } finally {
        await instance.dispose?.();
      }
    });
  };

  /** Issues and activates a version, as `drv ops prepare` does around ensureTrunk. */
  const rotate = async (subject: TerminationSecrets, trunkId: TrunkId): Promise<TerminationCredential> => {
    const next = await subject.issue(trunkId);
    await subject.activate(trunkId, next.version);
    return next;
  };

  describe(`TerminationSecrets contract: ${name}`, () => {
    test('issues version 1 with a strong password, not yet active (7.3)', async ({ subject }) => {
      const issued = await subject.issue(TRUNK);
      expect(issued.trunkId).toBe(TRUNK);
      expect(issued.version).toBe(1);
      expect(issued.username).toMatch(/^[A-Za-z0-9_]+$/);
      expectStrong(issued.password.reveal());
      expect(issued.issuedAt instanceof Date).toBe(true);
      expect(issued.activatedAt).toBeNull();
      expect(await subject.active(TRUNK)).toBeNull();
    });

    test('never prints the password (7.5)', async ({ subject }) => {
      const issued = await subject.issue(TRUNK);
      const secret = issued.password.reveal();
      expect(String(issued.password)).not.toContain(secret);
      expect(JSON.stringify(issued)).not.toContain(secret);
    });

    test('activate makes the issued version the one the dialer reads', async ({ subject }) => {
      const issued = await rotate(subject, TRUNK);
      const active = await subject.active(TRUNK);
      expect(active?.version).toBe(issued.version);
      expect(active?.username).toBe(issued.username);
      expect(active?.password.reveal()).toBe(issued.password.reveal());
      expect(active?.activatedAt instanceof Date).toBe(true);
    });

    test('a new version waits: the one before stays active until activate', async ({ subject }) => {
      const first = await rotate(subject, TRUNK);
      const second = await subject.issue(TRUNK);
      expect(second.version).toBe(2);
      expect(second.username).toBe(first.username);
      expect(second.password.reveal()).not.toBe(first.password.reveal());
      expect((await subject.active(TRUNK))?.version).toBe(1);
      await subject.activate(TRUNK, 2);
      const active = await subject.active(TRUNK);
      expect(active?.version).toBe(2);
      expect(active?.password.reveal()).toBe(second.password.reveal());
    });

    test('a superseded version can no longer be activated', async ({ subject }) => {
      await rotate(subject, TRUNK);
      await rotate(subject, TRUNK);
      await expectRejects(subject.activate(TRUNK, 1));
      expect((await subject.active(TRUNK))?.version).toBe(2);
    });

    test('one rotation at a time: issuing again while a version waits is refused, and stores nothing (Q249)', async ({
      subject,
    }) => {
      await rotate(subject, TRUNK);
      const waiting = await subject.issue(TRUNK);
      let busy: unknown = null;
      try {
        await subject.issue(TRUNK);
      } catch (error) {
        busy = error;
      }
      expect(busy).toBeInstanceOf(TerminationRotationBusyError);
      if (!(busy instanceof TerminationRotationBusyError)) return;
      expect(busy.trunkId).toBe(TRUNK);
      expect(busy.retryAfterMs).toBeGreaterThan(0);
      expect(busy.retryAfterMs).toBeLessThanOrEqual(LEASE_MS);
      // Another trunk is not held up.
      expect((await subject.issue(OTHER)).version).toBe(1);
      // The waiting version is untouched, and once active the next rotation may start.
      await subject.activate(TRUNK, waiting.version);
      expect((await subject.active(TRUNK))?.password.reveal()).toBe(waiting.password.reveal());
      expect((await subject.issue(TRUNK)).version).toBe(waiting.version + 1);
    });

    test(
      "issuing again once a waiting version's lease ran out replaces it: a crashed rotation's late activate throws (Q249)",
      async ({ subject, driver }) => {
        const advance = driverMethod(driver, 'advance');
        await rotate(subject, TRUNK);
        const crashed = await subject.issue(TRUNK);
        await advance(LEASE_MS - 1);
        await expectRejects(subject.issue(TRUNK));
        await advance(1);
        const latest = await subject.issue(TRUNK);
        expect(latest.version).toBeGreaterThan(crashed.version);
        expect(latest.password.reveal()).not.toBe(crashed.password.reveal());
        await expectRejects(subject.activate(TRUNK, crashed.version));
        expect((await subject.active(TRUNK))?.version).toBe(1);
        await subject.activate(TRUNK, latest.version);
        expect((await subject.active(TRUNK))?.version).toBe(latest.version);
      },
      'clock',
    );

    test('activating the active version again does nothing', async ({ subject }) => {
      const issued = await rotate(subject, TRUNK);
      await subject.activate(TRUNK, issued.version);
      expect((await subject.active(TRUNK))?.password.reveal()).toBe(issued.password.reveal());
    });

    test('refuses a version that was never issued', async ({ subject }) => {
      await expectRejects(subject.activate(TRUNK, 1));
      await subject.issue(TRUNK);
      await expectRejects(subject.activate(TRUNK, 7));
      expect(await subject.active(TRUNK)).toBeNull();
    });

    test('keeps each trunk apart', async ({ subject }) => {
      const mine = await rotate(subject, TRUNK);
      expect(await subject.active(OTHER)).toBeNull();
      const theirs = await rotate(subject, OTHER);
      expect(theirs.version).toBe(1);
      expect(theirs.password.reveal()).not.toBe(mine.password.reveal());
      expect((await subject.active(TRUNK))?.password.reveal()).toBe(mine.password.reveal());
    });

    test('remove forgets every version of the trunk only', async ({ subject }) => {
      await rotate(subject, TRUNK);
      await subject.issue(TRUNK);
      await rotate(subject, OTHER);
      await subject.remove(TRUNK);
      expect(await subject.active(TRUNK)).toBeNull();
      expect((await subject.active(OTHER))?.version).toBe(1);
      await subject.remove(TRUNK);
    });

    test('lists a trunk for rotation once its active version is old enough (12)', async ({ subject }) => {
      await subject.issue(OTHER);
      const issued = await rotate(subject, TRUNK);
      const activatedAt = (await subject.active(TRUNK))?.activatedAt ?? issued.issuedAt;
      expect(await subject.dueForRotation(new Date(activatedAt.getTime() + ROTATION_MS - 1))).toEqual([]);
      expect(await subject.dueForRotation(new Date(activatedAt.getTime() + ROTATION_MS))).toEqual([TRUNK]);
      await subject.remove(TRUNK);
      expect(await subject.dueForRotation(new Date(activatedAt.getTime() + ROTATION_MS))).toEqual([]);
    });

    test(
      'lists the oldest first, and a fresh rotation takes a trunk off the list (12)',
      async ({ subject, driver }) => {
        const advance = driverMethod(driver, 'advance');
        await rotate(subject, OTHER);
        await advance(DAY_MS);
        await rotate(subject, TRUNK);
        const start = (await subject.active(OTHER))?.activatedAt;
        if (start == null) throw new Error('no active version');
        const late = new Date(start.getTime() + ROTATION_MS + 2 * DAY_MS);
        expect(await subject.dueForRotation(late)).toEqual([OTHER, TRUNK]);
        await advance(ROTATION_MS + DAY_MS);
        const next = await subject.issue(OTHER);
        // A waiting version doesn't take the trunk off the list; its activation does.
        expect(await subject.dueForRotation(late)).toEqual([OTHER, TRUNK]);
        await subject.activate(OTHER, next.version);
        expect(await subject.dueForRotation(late)).toEqual([TRUNK]);
      },
      'clock',
    );
  });
}

/** TERMINATION_PASSWORD_CHARS characters, with upper and lower case letters and digits. */
function expectStrong(password: string): void {
  expect(password.length).toBe(TOLL_FRAUD_CONTROLS.TERMINATION_PASSWORD_CHARS);
  expect(password).toMatch(/[A-Z]/);
  expect(password).toMatch(/[a-z]/);
  expect(password).toMatch(/[0-9]/);
}

async function expectRejects(promise: Promise<unknown>): Promise<void> {
  let failed = false;
  try {
    await promise;
  } catch {
    failed = true;
  }
  expect(failed).toBe(true);
}
