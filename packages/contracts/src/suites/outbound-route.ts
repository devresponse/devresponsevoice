// The OutboundRoute contract suite (10.6, 9.2). The routes W2-DIAL (Out-A on GPT-Live and Out-B), W3-UV
// (`A-uv-*`) and W3-EL (`A-el-*`) build run it, on either carrier (4.2), each with a driver over the
// engine and carrier it places calls through (FakeVoiceEngine and FakeCarrier, or
// HTTP-level vendor fakes) and the credentials around them; FakeOutboundRoute runs it against itself
// in test/outbound-route.test.ts. Each test states one rule of the interface, with its design section.
//
// The suite uses only the interface and a driver: the route's vendor side, which hands out the
// credentials a dial task carries, saves new keys, makes the next placement fail the way a failure
// class describes, on the credential it names, and reports what was dialled, through which
// termination, with which voicemail recording and credentials, and how many legs are up.
// `options.create()` returns a fresh SuiteInstance for every test (instance.ts). An implementation
// lists the features it can't support in `options.skip` (OutboundRouteFeature); their tests are
// reported as skipped.
//
//   outboundRouteContract('A-oa-tw', {
//     create: () => {
//       const world = new DialWorld();
//       return { subject: createEngineDialsRoute(world.deps), driver: world.routeDriver() };
//     },
//   });

import { describe, expect } from '@devresponse/voice-testing';
import type { E164 } from '../common.ts';
import type { CredentialRef } from '../vendors/credentials.ts';
import { credentialRef, Secret } from '../vendors/credentials.ts';
import type { VendorFailureKind } from '../vendors/errors.ts';
import type { DialTask, OutboundRoute, PlaceFailureClass, PlaceResult } from '../vendors/outbound-route.ts';
import type { SessionPlan, TerminationRef } from '../vendors/voice-engine.ts';
import type { CreateInstance, SkipOption, SuiteInstance } from './instance.ts';
import { driverMethod, testOrSkip } from './instance.ts';
import { contractSessionPlan } from './voice-engine.ts';

type Awaitable<T> = T | Promise<T>;

/** One of a dial task's two credentials: the engine's or the carrier's (DialTask.credentials). */
type TaskCredential = keyof DialTask['credentials'];
const TASK_CREDENTIALS: readonly TaskCredential[] = ['engine', 'carrier'];

/**
 * The suite's optional features (README "Optional features"; SkipOption). An implementation that
 * can't give one lists it in `skip`, and the feature's tests are reported as skipped.
 * - `failures`: the driver's `failNextPlacement`, to make the route's next placement fail
 *   the way each of OUTBOUND_ROUTE_FAILURES describes, or with kind `quota` (9.2, 7.3).
 */
export type OutboundRouteFeature = 'failures';

/** A call a route's vendors were asked to dial (9.2, 11.3), and the credentials they were asked with (7.5). */
export interface OutboundRouteDialled {
  to: E164;
  /** The caller ID shown (11.3). */
  from: E164;
  /**
   * The credential each vendor was asked with, by ID and version, or null when that vendor wasn't
   * asked for this call (DialTask.credentials).
   */
  credentials: { engine: CredentialRef | null; carrier: CredentialRef | null };
  /**
   * The carrier termination the engine dialled through (Out-A), with the SIP username and password it
   * presented, the password read back as text (DialTask.termination; TerminationRef.auth); null when
   * the carrier dialled (Out-B).
   */
  termination: { uri: string; username: string; password: string } | null;
  /**
   * The voicemail recording the carrier was asked to play on a machine (Out-B;
   * DialTask.voicemailAudioUrl, passed as DialAndBridgeInput.voicemailAudioUrl); null when the engine
   * dialled (Out-A).
   */
  voicemailAudioUrl: string | null;
}

/** A failure the suite asks a route's vendors to cause (9.2, 7.3). `config` is the route's own, tested without one. */
export interface OutboundRouteFailure {
  failureClass: Exclude<PlaceFailureClass, 'config'>;
  kind: VendorFailureKind;
}

/**
 * The failures whose class the suite fixes (9.2, 7.3): before ringing, the create request was refused
 * (`invalid_request`, which the breaker doesn't count), failed (`unavailable`) or timed out
 * (`timeout`); the credential was refused; a capacity limit was hit. The suite also asks for kind
 * `quota`, and leaves its class to the route (QUESTIONS.md Q108).
 */
export const OUTBOUND_ROUTE_FAILURES: readonly OutboundRouteFailure[] = [
  { failureClass: 'pre_ring', kind: 'unavailable' },
  { failureClass: 'pre_ring', kind: 'timeout' },
  { failureClass: 'pre_ring', kind: 'invalid_request' },
  { failureClass: 'auth', kind: 'auth' },
  { failureClass: 'rate_limited', kind: 'rate_limited' },
];

/**
 * The vendor side of a route and the credentials around it (9.2, 10.6, 7.5), for what the
 * OutboundRoute interface can't express. A leg the route places never rings or answers on its own
 * during the suite's tests: the suite checks that `place` doesn't wait for it. Optional methods belong
 * to an OutboundRouteFeature. Commands may return a promise, which the suite awaits; their results
 * are not used.
 */
export interface OutboundRouteDriver {
  /**
   * The credentials a dial task carries for this route, as the dialer resolves them before it writes
   * the call row (7.5 "Per call"): the organization's current ones, of the engine's vendor and of the
   * carrier's.
   */
  taskCredentials(): Awaitable<DialTask['credentials']>;
  /**
   * The organization saves new keys for both vendors (7.5): `credentialFor` returns the next versions
   * from now on, and the vendors still take the old ones.
   */
  saveNewKeys(): unknown;
  /**
   * Feature `failures`: makes the route's next placement fail the way its vendor would (9.2, 7.3):
   * `pre_ring` when the create request is refused (`invalid_request`), fails (`unavailable`) or times
   * out (`timeout`), or with kind `quota` when the account of `credential` can't be used; `auth` when
   * the vendor refuses `credential`; `rate_limited` at a capacity limit. `credential` is the task's
   * engine or carrier credential (DialTask.credentials) for `auth` and kind `quota`, only ever one the
   * route's vendors are asked with (OutboundRouteDialled.credentials), and null for the other failures,
   * which are about neither (PlaceResult.credential).
   */
  failNextPlacement?(
    failureClass: OutboundRouteFailure['failureClass'],
    kind: VendorFailureKind,
    credential: keyof DialTask['credentials'] | null,
  ): unknown;
  /** The calls the route's vendors were asked to dial, oldest first. */
  dialled(): Awaitable<readonly OutboundRouteDialled[]>;
  /** How many legs are up at the route's vendors now: created, ringing or connected, and not hung up (9.2). */
  legsUp(): Awaitable<number>;
}

/** How outboundRouteContract (10.6, 9.2) reaches the route under test, and the features it can't support. */
export interface OutboundRouteContractOptions extends SkipOption<OutboundRouteFeature> {
  /** A fresh route and the driver of its vendor side, for every test. */
  create: CreateInstance<OutboundRoute, OutboundRouteDriver>;
}

const TEST_OPTIONS = { timeout: 10_000 };
/**
 * How long `place` may take in the suite: well under OUTBOUND_DIALING.NO_PROGRESS_NEXT_ROUTE_MS, so a
 * route that waits for ringing fails here rather than when the test times out.
 */
const PLACE_WITHIN_MS = 2_000;

/**
 * The voicemail recording a carrier-dials task carries (DialTask.voicemailAudioUrl): a signed URL, as
 * W2-VM gives one.
 */
const CONTRACT_VOICEMAIL_URL = 'https://storage.example.test/voicemail/contract.mp3?signature=contract-signature';

type Instance = SuiteInstance<OutboundRoute, OutboundRouteDriver>;

/** The termination an engine-dials task carries (DialTask.termination; Q9), at the route's carrier. */
function contractTermination(route: OutboundRoute): TerminationRef {
  return {
    carrier: route.carrier,
    uri: 'sip:contract-termination.example.test',
    auth: { username: 'contract-sip-user', password: new Secret('contract-sip-password') },
  };
}

// Numbers are fictional: 555-0100 to 555-0199 are reserved for fiction in North America.
function dialTask(
  route: OutboundRoute,
  credentials: DialTask['credentials'],
  overrides: Partial<DialTask> = {},
): DialTask {
  return {
    orgId: credentials.engine.orgId ?? credentials.carrier.orgId ?? 'org_contract',
    taskId: 'task_contract_1',
    callId: 'call_contract_1',
    to: '+15145550143',
    from: '+15145550100',
    purpose: 'reminder',
    attempt: 1,
    credentials,
    // The dialer passes the termination to an engine-dials route only (DialTask.termination), and the
    // voicemail recording to a carrier-dials route only (DialTask.voicemailAudioUrl).
    termination: route.method === 'engine-dials' ? contractTermination(route) : null,
    voicemailAudioUrl: route.method === 'carrier-dials' ? CONTRACT_VOICEMAIL_URL : null,
    ...overrides,
  };
}

function present<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`expected ${what}, got ${String(value)}`);
  return value;
}

function placed(result: PlaceResult): Extract<PlaceResult, { ok: true }> {
  if (!result.ok) throw new Error(`place failed: ${result.failureClass}, ${result.kind} (${result.detail})`);
  return result;
}

/** The promise's value, or a failure naming what didn't happen in time. */
async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`expected ${what} within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The last call dialled was asked with these credentials, by whichever vendors were asked, and at least one was. */
function expectDialledWith(dialled: readonly OutboundRouteDialled[], credentials: DialTask['credentials']): void {
  const last = present(dialled.at(-1), 'the dialled call');
  expect(last.credentials.engine !== null || last.credentials.carrier !== null).toBe(true);
  if (last.credentials.engine !== null) expect(last.credentials.engine).toEqual(credentialRef(credentials.engine));
  if (last.credentials.carrier !== null) expect(last.credentials.carrier).toEqual(credentialRef(credentials.carrier));
}

/**
 * The task's credentials the route's vendors are asked with, as a placement of the task shows them
 * (OutboundRouteDialled.credentials): those an `auth` or `quota` failure can be about
 * (PlaceResult.credential). At least one is.
 */
async function askedCredentials(
  route: OutboundRoute,
  driver: OutboundRouteDriver,
  task: DialTask,
  plan: SessionPlan,
): Promise<TaskCredential[]> {
  placed(await route.place(task, plan));
  const last = present((await driver.dialled()).at(-1), 'the dialled call');
  const asked = TASK_CREDENTIALS.filter((credential) => last.credentials[credential] !== null);
  expect(asked.length).toBeGreaterThan(0);
  return asked;
}

/** Runs the OutboundRoute contract (10.6, 9.2) against a route and the driver of its vendor side. */
export function outboundRouteContract(subject: string, options: OutboundRouteContractOptions): void {
  /** One test on a fresh instance, disposed of after it: with `it`, or `it.skip` when its feature is skipped. */
  const test = (
    name: string,
    body: (instance: Instance) => Promise<void>,
    feature: OutboundRouteFeature | null = null,
  ): void => {
    testOrSkip(
      options.skip,
      feature,
      name,
      async () => {
        const instance = await options.create();
        try {
          await body(instance);
        } finally {
          await instance.dispose?.();
        }
      },
      TEST_OPTIONS,
    );
  };
  const plan = () => contractSessionPlan({ direction: 'outbound', callId: 'call_contract_1' });

  describe(`OutboundRoute contract: ${subject}`, () => {
    test('the route names its method, engine and carrier (4.2, 10.6)', async ({ subject: route }) => {
      expect(route.id.length).toBeGreaterThan(0);
      expect(['engine-dials', 'carrier-dials']).toContain(route.method);
      expect(['gpt-live', 'ultravox', 'elevenlabs']).toContain(route.engine);
      expect(['twilio', 'telnyx']).toContain(route.carrier);
    });

    test('place resolves ok with a leg ID as soon as the leg exists, without waiting for it to ring, and leaves exactly that leg up (9.2; OutboundRoute.place)', async ({
      subject: route,
      driver,
    }) => {
      const before = await driver.legsUp();
      const task = dialTask(route, await driver.taskCredentials());
      const result = placed(
        await within(route.place(task, plan()), PLACE_WITHIN_MS, 'place to resolve before any ringing'),
      );
      expect(typeof result.legId).toBe('string');
      expect(result.legId.length).toBeGreaterThan(0);
      expect(await driver.legsUp()).toBe(before + 1);
    });

    test("an engine-dials route returns the engine's call ID, and a carrier-dials route the carrier's (4.2)", async ({
      subject: route,
      driver,
    }) => {
      const result = placed(await route.place(dialTask(route, await driver.taskCredentials()), plan()));
      const id = route.method === 'engine-dials' ? result.engineCallId : result.carrierCallId;
      expect(typeof id).toBe('string');
      expect(id?.length ?? 0).toBeGreaterThan(0);
    });

    test('each placement gets a leg ID of its own (9.2: leg 1, leg 2)', async ({ subject: route, driver }) => {
      const credentials = await driver.taskCredentials();
      const first = placed(await route.place(dialTask(route, credentials), plan()));
      const second = placed(await route.place(dialTask(route, credentials, { attempt: 2 }), plan()));
      expect(second.legId).not.toBe(first.legId);
    });

    test("place dials the task's number from the task's caller ID (9.2, 11.3)", async ({ subject: route, driver }) => {
      const task = dialTask(route, await driver.taskCredentials());
      placed(await route.place(task, plan()));
      const last = present((await driver.dialled()).at(-1), 'the dialled call');
      expect({ to: last.to, from: last.from }).toEqual({ to: task.to, from: task.from });
    });

    test("place binds the route's engine and carrier to the task's credentials (7.5 Per call; DialTask.credentials)", async ({
      subject: route,
      driver,
    }) => {
      const credentials = await driver.taskCredentials();
      placed(await route.place(dialTask(route, credentials), plan()));
      expectDialledWith(await driver.dialled(), credentials);
    });

    test("place uses the task's credentials, not the organization's newer ones, after new keys are saved (7.5 Per call)", async ({
      subject: route,
      driver,
    }) => {
      const credentials = await driver.taskCredentials();
      await driver.saveNewKeys();
      const newer = await driver.taskCredentials();
      expect(
        newer.engine.version > credentials.engine.version || newer.carrier.version > credentials.carrier.version,
      ).toBe(true);
      placed(await route.place(dialTask(route, credentials), plan()));
      expectDialledWith(await driver.dialled(), credentials);
    });

    test("an engine-dials route dials through the task's termination, presenting its SIP username and password; a carrier-dials route through none (Out-A, 4.2; DialTask.termination; NF-7)", async ({
      subject: route,
      driver,
    }) => {
      const task = dialTask(route, await driver.taskCredentials());
      placed(await route.place(task, plan()));
      const last = present((await driver.dialled()).at(-1), 'the dialled call');
      if (route.method === 'engine-dials') {
        const { uri, auth } = present(task.termination, "the task's termination");
        expect(last.termination).toEqual({ uri, username: auth.username, password: auth.password.reveal() });
      } else {
        expect(last.termination).toBeNull();
      }
    });

    test('with no termination, an engine-dials route answers config invalid_request naming no credential, without dialling or leaving a leg; a carrier-dials route places the call (DialTask.termination; PlaceResult.credential)', async ({
      subject: route,
      driver,
    }) => {
      const task = dialTask(route, await driver.taskCredentials(), { termination: null });
      const dialled = (await driver.dialled()).length;
      const legs = await driver.legsUp();
      const result = await route.place(task, plan());
      if (route.method === 'engine-dials') {
        expect(result).toMatchObject({ ok: false, failureClass: 'config', kind: 'invalid_request', credential: null });
        if (!result.ok) expect(typeof result.detail).toBe('string');
        expect((await driver.dialled()).length).toBe(dialled);
        expect(await driver.legsUp()).toBe(legs);
      } else {
        placed(result);
        expect((await driver.dialled()).length).toBe(dialled + 1);
        expect(await driver.legsUp()).toBe(legs + 1);
      }
    });

    test("a carrier-dials route asks the carrier to play the task's voicemail recording on a machine; an engine-dials route asks for none (9.2 Out-B bridge, step 4; DialTask.voicemailAudioUrl)", async ({
      subject: route,
      driver,
    }) => {
      const task = dialTask(route, await driver.taskCredentials());
      placed(await route.place(task, plan()));
      const last = present((await driver.dialled()).at(-1), 'the dialled call');
      if (route.method === 'carrier-dials') {
        expect(last.voicemailAudioUrl).toBe(present(task.voicemailAudioUrl, "the task's voicemail recording"));
      } else {
        expect(last.voicemailAudioUrl).toBeNull();
      }
    });

    test('with no voicemail recording, a carrier-dials route answers config invalid_request naming no credential, without dialling or leaving a leg; an engine-dials route places the call (DialTask.voicemailAudioUrl; PlaceResult.credential)', async ({
      subject: route,
      driver,
    }) => {
      const task = dialTask(route, await driver.taskCredentials(), { voicemailAudioUrl: null });
      const dialled = (await driver.dialled()).length;
      const legs = await driver.legsUp();
      const result = await route.place(task, plan());
      if (route.method === 'carrier-dials') {
        expect(result).toMatchObject({ ok: false, failureClass: 'config', kind: 'invalid_request', credential: null });
        if (!result.ok) expect(typeof result.detail).toBe('string');
        expect((await driver.dialled()).length).toBe(dialled);
        expect(await driver.legsUp()).toBe(legs);
      } else {
        placed(result);
        expect((await driver.dialled()).length).toBe(dialled + 1);
        expect(await driver.legsUp()).toBe(legs + 1);
      }
    });

    for (const { failureClass, kind } of OUTBOUND_ROUTE_FAILURES) {
      // An `auth` failure is about the credential the vendor refused; the others are about neither.
      const about = failureClass === 'auth' ? 'naming the credential the vendor refused' : 'naming no credential';
      test(
        `place returns ok: false with failureClass ${failureClass} and kind ${kind}, ${about}, never throwing, and leaves no leg up, so the phone is never rung twice (9.2, 7.3; PlaceResult.credential)`,
        async ({ subject: route, driver }) => {
          const failNextPlacement = driverMethod(driver, 'failNextPlacement');
          const credentials = await driver.taskCredentials();
          // For `auth`, each credential the route's vendors are asked with, as a first placement shows them.
          const each: Array<TaskCredential | null> =
            failureClass === 'auth'
              ? await askedCredentials(route, driver, dialTask(route, credentials), plan())
              : [null];
          for (const [i, credential] of each.entries()) {
            const before = await driver.legsUp();
            await failNextPlacement(failureClass, kind, credential);
            const result = await route.place(dialTask(route, credentials, { attempt: i + 2 }), plan());
            expect(result).toMatchObject({ ok: false, failureClass, kind, credential });
            if (!result.ok) expect(typeof result.detail).toBe('string');
            expect(await driver.legsUp()).toBe(before);
          }
        },
        'failures',
      );
    }

    test(
      "place answers kind quota naming the credential whose account can't be used, whichever class the route gives it, never throwing, and leaves no leg up (7.3 Breakers per account, 7.5; PlaceResult.credential; Q6, Q108)",
      async ({ subject: route, driver }) => {
        const failNextPlacement = driverMethod(driver, 'failNextPlacement');
        const credentials = await driver.taskCredentials();
        const asked = await askedCredentials(route, driver, dialTask(route, credentials), plan());
        for (const [i, credential] of asked.entries()) {
          const before = await driver.legsUp();
          // `pre_ring` is the class Q108 suggests; the suite doesn't check the class the route answers.
          await failNextPlacement('pre_ring', 'quota', credential);
          const result = await route.place(dialTask(route, credentials, { attempt: i + 2 }), plan());
          expect(result).toMatchObject({ ok: false, kind: 'quota', credential });
          if (!result.ok) expect(typeof result.detail).toBe('string');
          expect(await driver.legsUp()).toBe(before);
        }
      },
      'failures',
    );
  });
}
