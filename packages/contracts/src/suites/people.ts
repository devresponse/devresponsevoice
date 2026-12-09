// The PeopleDirectory contract (6.4 "People details"; QUESTIONS.md Q243). W1-API's people lookup
// passes it, and so does FakePeopleDirectory.
//
// The suite uses only the interface and the driver of the subject's kit side, which does what the
// interface can't express: what the kit's organization and user lookups answer, a kit that is down,
// and the subject's clock. `options.create()` returns a fresh subject and its driver for every test.

import { describe, expect } from '@devresponse/voice-testing';
import type { OrgId } from '../common.ts';
import { KIT_SYNC } from '../constants.ts';
import type { PeopleDirectory, Person } from '../domains/people.ts';
import type { KitOrganizationStatus } from '../tokens.ts';
import { type CreateInstance, driverMethod, type SkipOption, type SuiteInstance, testOrSkip } from './instance.ts';

type Awaitable<T> = T | Promise<T>;

/**
 * The optional feature of peopleDirectoryContract (SkipOption): `kit-requests`, a count of the
 * requests the kit received (`kitRequests`).
 */
export type PeopleDirectoryFeature = 'kit-requests';

/** What the kit's organization lookup answers for one organization: its status and its three lists of kit user IDs. */
export interface KitOrganizationSeed {
  status: KitOrganizationStatus;
  owners: string[];
  billing_managers: string[];
  call_readers: string[];
}

/** What the kit's user lookup answers for one person: the person, a 404 (null), or a failure (`failing`, a 503). */
export type KitUserSeed = { email: string; name: string | null } | null | 'failing';

/**
 * The subject's kit side, bound to the subject. W1-API implements it over an HTTP-level fake of the
 * kit's two lookups and the clock its cache reads; FakePeopleDirectory's run implements it over the
 * fake's controls. Until a test sets them, an organization and a person answer 404. A method may
 * return a promise, which the suite awaits; its result is not used unless typed.
 */
export interface PeopleDirectoryDriver {
  /** What the kit's organization lookup answers for `orgId` from now on: the organization, or 404 for `unknown`. */
  setOrganization(orgId: OrgId, answer: KitOrganizationSeed | 'unknown'): Awaitable<unknown>;
  /** What the kit's user lookup answers for `userId` from now on (KitUserSeed). */
  setUser(userId: string, answer: KitUserSeed): Awaitable<unknown>;
  /** While `down` is true, every request to the kit fails with a 503; once it is false, the kit answers again. */
  setKitDown(down: boolean): Awaitable<unknown>;
  /** Moves the clock the subject's cache reads forward by `ms` milliseconds. */
  advanceClock(ms: number): Awaitable<unknown>;
  /** Feature `kit-requests`: how many requests the kit has received so far, from both lookups. */
  kitRequests?(): Awaitable<number>;
}

/** How peopleDirectoryContract reaches the directory under test, and the features it can't support. */
export interface PeopleDirectoryContractOptions extends SkipOption<PeopleDirectoryFeature> {
  /** A fresh directory, with an empty cache, and its driver for every test; `dispose` runs after the test. */
  create: CreateInstance<PeopleDirectory, PeopleDirectoryDriver>;
  /** Milliseconds allowed per test. Default: the runner's. */
  testTimeoutMs?: number;
}

type Instance = SuiteInstance<PeopleDirectory, PeopleDirectoryDriver>;

const ORG_A: OrgId = 'org_people_a';
const ORG_B: OrgId = 'org_people_b';
const ANA: Person = { userId: 'usr_people_ana', email: 'ana@example.test', name: 'Ana Lima' };
const BEN: Person = { userId: 'usr_people_ben', email: 'ben@example.test', name: null };
const CHO: Person = { userId: 'usr_people_cho', email: 'cho@example.test', name: 'Cho Park' };
const DEV: Person = { userId: 'usr_people_dev', email: 'dev@example.test', name: 'Dev Rao' };
const EVE: Person = { userId: 'usr_people_eve', email: 'eve@example.test', name: 'Eve Roy' };
/** A user ID the kit's user lookup answers 404 for: a person who left the kit. */
const GONE = 'usr_people_gone';
const TTL_MS = KIT_SYNC.PEOPLE_CACHE_TTL_MS;

export function peopleDirectoryContract(name: string, options: PeopleDirectoryContractOptions): void {
  const timeout = options.testTimeoutMs === undefined ? undefined : { timeout: options.testTimeoutMs };
  /**
   * One test, skipped when one of its features is in `options.skip`. `create` gives a fresh instance;
   * every instance the test made is disposed of after it.
   */
  const test = (
    title: string,
    body: (create: () => Promise<Instance>) => Promise<void>,
    ...features: PeopleDirectoryFeature[]
  ): void => {
    const skipped = features.find((feature) => options.skip?.includes(feature) === true) ?? null;
    testOrSkip(
      options.skip,
      skipped,
      title,
      async () => {
        const instances: Instance[] = [];
        try {
          await body(async () => {
            const instance = await options.create();
            instances.push(instance);
            return instance;
          });
        } finally {
          for (const instance of instances.reverse()) await instance.dispose?.();
        }
      },
      timeout,
    );
  };

  describe(`PeopleDirectory contract: ${name}`, () => {
    test("lists the people on the list asked for, in the kit's order, with their emails and names (6.4; Q209)", async (create) => {
      const { subject, driver } = await create();
      await seedOrganizationA(driver);
      expect(await subject.list(ORG_A, 'owners')).toEqual([ANA, BEN]);
      expect(await subject.list(ORG_A, 'billing_managers')).toEqual([CHO]);
      expect(await subject.list(ORG_A, 'call_readers')).toEqual([BEN, DEV]);
    });

    test("keeps organizations apart: a list never names another organization's people", async (create) => {
      const { subject, driver } = await create();
      await seedOrganizationA(driver);
      await seedPerson(driver, EVE);
      await driver.setOrganization(ORG_B, {
        status: 'active',
        owners: [EVE.userId],
        billing_managers: [EVE.userId],
        call_readers: [],
      });
      expect(await subject.list(ORG_B, 'owners')).toEqual([EVE]);
      expect(await subject.list(ORG_A, 'owners')).toEqual([ANA, BEN]);
      expect(await subject.list(ORG_B, 'call_readers')).toEqual([]);
    });

    test('answers an empty list, and any list of a deleted organization, with no one (Q208, Q209)', async (create) => {
      const { subject, driver } = await create();
      await seedPerson(driver, ANA);
      await driver.setOrganization(ORG_A, {
        status: 'active',
        owners: [],
        billing_managers: [ANA.userId],
        call_readers: [],
      });
      await driver.setOrganization(ORG_B, { status: 'deleted', owners: [], billing_managers: [], call_readers: [] });
      expect(await subject.list(ORG_A, 'owners')).toEqual([]);
      expect(await subject.list(ORG_B, 'owners')).toEqual([]);
      expect(await subject.list(ORG_B, 'billing_managers')).toEqual([]);
    });

    test('names each person once, even when the kit lists them twice', async (create) => {
      const { subject, driver } = await create();
      await seedPerson(driver, ANA);
      await seedPerson(driver, BEN);
      await driver.setOrganization(ORG_A, {
        status: 'active',
        owners: [ANA.userId, BEN.userId, ANA.userId],
        billing_managers: [],
        call_readers: [],
      });
      expect(await subject.list(ORG_A, 'owners')).toEqual([ANA, BEN]);
    });

    test('leaves out a person the user lookup answers 404 for (6.4)', async (create) => {
      const { subject, driver } = await create();
      await seedPerson(driver, ANA);
      await seedPerson(driver, BEN);
      await driver.setUser(GONE, null);
      await driver.setOrganization(ORG_A, {
        status: 'active',
        owners: [ANA.userId, GONE, BEN.userId],
        billing_managers: [],
        call_readers: [],
      });
      expect(await subject.list(ORG_A, 'owners')).toEqual([ANA, BEN]);
    });

    test("throws a PeopleLookupError when a person's lookup fails, rather than leave them out", async (create) => {
      const { subject, driver } = await create();
      await seedOrganizationA(driver);
      await driver.setUser(BEN.userId, 'failing');
      expect(await rejection(subject.list(ORG_A, 'owners'))).toEqual({ name: 'PeopleLookupError', orgId: ORG_A });
    });

    test('throws a PeopleLookupError for an organization the kit answers 404 for, never an empty list (6.4)', async (create) => {
      const { subject, driver } = await create();
      await driver.setOrganization(ORG_B, 'unknown');
      expect(await rejection(subject.list(ORG_B, 'owners'))).toEqual({ name: 'PeopleLookupError', orgId: ORG_B });
      expect(await rejection(subject.list('org_people_never_set', 'call_readers'))).toEqual({
        name: 'PeopleLookupError',
        orgId: 'org_people_never_set',
      });
    });

    test('throws a PeopleLookupError while the kit is down and it holds no recent answer, and answers once the kit is back', async (create) => {
      const { subject, driver } = await create();
      await seedOrganizationA(driver);
      await driver.setKitDown(true);
      expect(await rejection(subject.list(ORG_A, 'owners'))).toEqual({ name: 'PeopleLookupError', orgId: ORG_A });
      await driver.setKitDown(false);
      expect(await subject.list(ORG_A, 'owners')).toEqual([ANA, BEN]);
    });

    test('answers from its last read for less than the cache lifetime, even while the kit is down (6.4)', async (create) => {
      const { subject, driver } = await create();
      await seedOrganizationA(driver);
      expect(await subject.list(ORG_A, 'owners')).toEqual([ANA, BEN]);
      await driver.setKitDown(true);
      await driver.advanceClock(TTL_MS - 1);
      expect(await subject.list(ORG_A, 'owners')).toEqual([ANA, BEN]);
    });

    test('never answers from a read as old as the cache lifetime: the kit is read again, and if it is down the call throws (6.4)', async (create) => {
      const { subject, driver } = await create();
      await seedOrganizationA(driver);
      await driver.setOrganization(ORG_B, { status: 'active', owners: [], billing_managers: [], call_readers: [] });
      expect(await subject.list(ORG_A, 'owners')).toEqual([ANA, BEN]);
      expect(await subject.list(ORG_B, 'owners')).toEqual([]);
      await driver.setKitDown(true);
      await driver.advanceClock(TTL_MS);
      expect(await rejection(subject.list(ORG_A, 'owners'))).toEqual({ name: 'PeopleLookupError', orgId: ORG_A });
      // An empty list is an answer too: it is never given from a read this old either.
      expect(await rejection(subject.list(ORG_B, 'owners'))).toEqual({ name: 'PeopleLookupError', orgId: ORG_B });
    });

    test("never gives a person from a read as old as the cache lifetime: if that person's lookup now fails, the call throws (6.4)", async (create) => {
      const { subject, driver } = await create();
      await seedOrganizationA(driver);
      expect(await subject.list(ORG_A, 'owners')).toEqual([ANA, BEN]);
      await driver.advanceClock(TTL_MS);
      await driver.setUser(ANA.userId, 'failing');
      expect(await rejection(subject.list(ORG_A, 'owners'))).toEqual({ name: 'PeopleLookupError', orgId: ORG_A });
    });

    test("sees the kit's changes once the cache lifetime has passed: a new list and a new email (6.4)", async (create) => {
      const { subject, driver } = await create();
      await seedOrganizationA(driver);
      expect(await subject.list(ORG_A, 'owners')).toEqual([ANA, BEN]);
      const moved: Person = { ...ANA, email: 'ana.lima@example.test' };
      await seedPerson(driver, moved);
      await driver.setOrganization(ORG_A, {
        status: 'active',
        owners: [DEV.userId, ANA.userId],
        billing_managers: [CHO.userId],
        call_readers: [BEN.userId, DEV.userId],
      });
      await driver.advanceClock(TTL_MS);
      expect(await subject.list(ORG_A, 'owners')).toEqual([DEV, moved]);
    });

    test(
      'reads the kit again for the same list only after the cache lifetime (6.4)',
      async (create) => {
        const { subject, driver } = await create();
        const kitRequests = driverMethod(driver, 'kitRequests');
        await seedOrganizationA(driver);
        expect(await subject.list(ORG_A, 'owners')).toEqual([ANA, BEN]);
        const afterFirst = await kitRequests();
        expect(afterFirst).toBeGreaterThan(0);
        await driver.advanceClock(TTL_MS - 1);
        expect(await subject.list(ORG_A, 'owners')).toEqual([ANA, BEN]);
        expect(await kitRequests()).toBe(afterFirst);
        await driver.advanceClock(1);
        expect(await subject.list(ORG_A, 'owners')).toEqual([ANA, BEN]);
        expect(await kitRequests()).toBeGreaterThan(afterFirst);
      },
      'kit-requests',
    );
  });
}

/** Organization A: owners Ana and Ben, billing manager Cho, call readers Ben and Dev, all known to the user lookup. */
async function seedOrganizationA(driver: PeopleDirectoryDriver): Promise<void> {
  for (const person of [ANA, BEN, CHO, DEV]) await seedPerson(driver, person);
  await driver.setOrganization(ORG_A, {
    status: 'active',
    owners: [ANA.userId, BEN.userId],
    billing_managers: [CHO.userId],
    call_readers: [BEN.userId, DEV.userId],
  });
}

async function seedPerson(driver: PeopleDirectoryDriver, person: Person): Promise<void> {
  await driver.setUser(person.userId, { email: person.email, name: person.name });
}

/** What a call threw, as plain values that both runtimes compare alike; null when it resolved. */
async function rejection(promise: Promise<unknown>): Promise<Record<string, unknown> | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    if (typeof error !== 'object' || error === null) return { thrown: error };
    const { name, orgId } = error as { name?: unknown; orgId?: unknown };
    return { name, orgId };
  }
}
