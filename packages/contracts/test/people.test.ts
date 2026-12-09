// FakePeopleDirectory against peopleDirectoryContract (6.4 "People details"), then its own test
// control and the lists' names.

import { afterAll, describe, expect, it } from '@devresponse/voice-testing';
import type { OrgId } from '../src/common.ts';
import { KIT_SYNC } from '../src/constants.ts';
import { PEOPLE_LISTS, type PeopleDirectory, PeopleLookupError, type Person } from '../src/domains/people.ts';
import { FakePeopleDirectory } from '../src/fakes/people.ts';
import type { SuiteInstance } from '../src/suites/instance.ts';
import { type PeopleDirectoryDriver, peopleDirectoryContract } from '../src/suites/people.ts';
import { KitOrganizationSchema } from '../src/tokens.ts';

/** A clock a test moves by hand. */
class ManualClock {
  #ms = Date.parse('2026-12-08T09:00:00Z');
  readonly now = (): Date => new Date(this.#ms);

  advance(ms: number): void {
    this.#ms += ms;
  }
}

/** Instances the suite created and hasn't disposed of: it disposes of each one after its test. */
const undisposed = new Set<object>();

/** A suite instance whose disposal is seen. */
function tracked(
  subject: PeopleDirectory,
  driver: PeopleDirectoryDriver,
): SuiteInstance<PeopleDirectory, PeopleDirectoryDriver> {
  const token = {};
  undisposed.add(token);
  return {
    subject,
    driver,
    dispose: () => {
      undisposed.delete(token);
    },
  };
}

afterAll(() => {
  expect(undisposed.size).toBe(0);
});

// The fake passes its suite --------------------------------------------------------------------------------

peopleDirectoryContract('FakePeopleDirectory', {
  create: () => {
    const clock = new ManualClock();
    const directory = new FakePeopleDirectory({ now: clock.now });
    const driver: PeopleDirectoryDriver = {
      setOrganization: (orgId, answer) => directory.setOrganization(orgId, answer),
      setUser: (userId, answer) => directory.setUser(userId, answer),
      setKitDown: (down) => directory.setKitDown(down),
      advanceClock: (ms) => clock.advance(ms),
      kitRequests: () => directory.kitRequests(),
    };
    return tracked(directory, driver);
  },
});

// Its test control and the lists ---------------------------------------------------------------------------

const ORG: OrgId = 'org_people_fake';
const ANA: Person = { userId: 'usr_fake_ana', email: 'ana@example.test', name: 'Ana Lima' };
const BEN: Person = { userId: 'usr_fake_ben', email: 'ben@example.test', name: null };

describe('FakePeopleDirectory', () => {
  it("names the kit organization lookup's three lists (KitOrganizationSchema; Q209, Q241)", () => {
    for (const list of PEOPLE_LISTS) expect(Object.hasOwn(KitOrganizationSchema.shape, list)).toBe(true);
    expect([...PEOPLE_LISTS].sort()).toEqual(['billing_managers', 'call_readers', 'owners']);
  });

  it('setPeople puts people on one list, in order, and keeps the others', async () => {
    const directory = new FakePeopleDirectory();
    directory.setPeople(ORG, 'owners', [BEN, ANA]);
    directory.setPeople(ORG, 'call_readers', [ANA]);
    expect(await directory.list(ORG, 'owners')).toEqual([BEN, ANA]);
    expect(await directory.list(ORG, 'call_readers')).toEqual([ANA]);
    expect(await directory.list(ORG, 'billing_managers')).toEqual([]);
  });

  it('answers 404 for an organization nobody set, as a PeopleLookupError naming it', async () => {
    const directory = new FakePeopleDirectory();
    const error = await directory.list(ORG, 'owners').then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(PeopleLookupError);
    expect((error as PeopleLookupError).orgId).toBe(ORG);
  });

  it('stands still without a clock, so what it read stays cached until a test gives it one', async () => {
    const directory = new FakePeopleDirectory();
    directory.setPeople(ORG, 'owners', [ANA]);
    expect(await directory.list(ORG, 'owners')).toEqual([ANA]);
    directory.setPeople(ORG, 'owners', [BEN]);
    directory.setKitDown(true);
    expect(await directory.list(ORG, 'owners')).toEqual([ANA]);
    expect(directory.kitRequests()).toBe(2);
  });

  it('returns copies: changing an answer never changes the next one', async () => {
    const clock = new ManualClock();
    const directory = new FakePeopleDirectory({ now: clock.now });
    directory.setPeople(ORG, 'owners', [ANA]);
    const first = await directory.list(ORG, 'owners');
    first.push(BEN);
    (first[0] as Person).email = 'changed@example.test';
    expect(await directory.list(ORG, 'owners')).toEqual([ANA]);
    clock.advance(KIT_SYNC.PEOPLE_CACHE_TTL_MS);
    expect(await directory.list(ORG, 'owners')).toEqual([ANA]);
  });
});
