// The Mailer contract (10.6; email, 7.1). Every email adapter passes it (W1-SUPA), and so does
// FakeMailer.
//
// The suite uses only the interface and the driver of the subject's vendor side, which does what
// the interface can't express: read what the vendor accepted, fail the vendor's next answer.
// `options.create()` returns a fresh subject and its driver for every test.

import { describe, expect } from '@devresponse/voice-testing';
import { VENDOR_FAILURE_KINDS, type VendorFailureKind } from '../vendors/errors.ts';
import type { Mail, Mailer } from '../vendors/mailer.ts';
import { type CreateInstance, driverMethod, type SkipOption, type SuiteInstance, testOrSkip } from './instance.ts';

type Awaitable<T> = T | Promise<T>;

/**
 * The optional features of mailerContract (SkipOption): `sent-mail`, reading back what the vendor
 * accepted (`sent`); `idempotency-keys`, a vendor that sends a repeated `idempotencyKey` at most once,
 * which Mail allows "where the adapter supports it" (10.6); `failures`, injected vendor failures
 * (`failNext`).
 */
export type MailerFeature = 'sent-mail' | 'idempotency-keys' | 'failures';

/**
 * The mailer's vendor side, bound to the subject. An adapter implements it over its HTTP-level vendor
 * fake; FakeMailer's run implements it over the fake's controls. Each method belongs to a feature: a
 * test that needs a missing one fails, naming it, unless its feature is in `skip`. A method may return
 * a promise, which the suite awaits.
 */
export interface MailerDriver {
  /** The mail the vendor accepted from the subject, oldest first, read back into Mail's terms (`sent-mail`). */
  sent?(): Awaitable<readonly Mail[]>;
  /**
   * Makes the vendor fail the subject's next request, whatever it is (`send` or `check`), in the way
   * `kind` names: 503 for `unavailable`; no answer in time for `timeout`; for `quota`, an exhausted
   * quota or credit in the form the vendor sends it (such as a 402, a 429 whose body names the quota
   * as OpenAI's `insufficient_quota` does, or another status whose body says so; Q6, Q194); a plain
   * 429 for `rate_limited`; 401 for `auth` (`failures`). Its result is not used.
   */
  failNext?(kind: VendorFailureKind): unknown;
}

/** How mailerContract reaches the mailer under test, and the features it can't support. */
export interface MailerContractOptions extends SkipOption<MailerFeature> {
  /** A fresh mailer, with nothing sent, and its driver for every test; `dispose` runs after the test. */
  create: CreateInstance<Mailer, MailerDriver>;
  /** Milliseconds allowed per test, for runs against a live sandbox. Default: the runner's. */
  testTimeoutMs?: number;
}

type Instance = SuiteInstance<Mailer, MailerDriver>;

/**
 * The failures a vendor causes: every VendorFailureKind except `invalid_request` and `not_found`,
 * which come from our own requests. `quota` is one (Q6): an adapter that reports a vendor's exhausted
 * quota as `rate_limited` fails.
 */
const VENDOR_FAILURES: readonly VendorFailureKind[] = VENDOR_FAILURE_KINDS.filter(
  (kind) => kind !== 'invalid_request' && kind !== 'not_found',
);

const ALERT: Mail = {
  to: ['owner@example.com'],
  subject: 'Your OpenAI key was refused',
  text: 'Calls use the platform key until you save a working one.',
};

export function mailerContract(name: string, options: MailerContractOptions): void {
  const timeout = options.testTimeoutMs === undefined ? undefined : { timeout: options.testTimeoutMs };
  /**
   * One test, skipped when one of its features is in `options.skip`. `create` gives a fresh instance;
   * every instance the test made is disposed of after it.
   */
  const test = (
    title: string,
    body: (create: () => Promise<Instance>) => Promise<void>,
    ...features: MailerFeature[]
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

  describe(`Mailer contract: ${name}`, () => {
    test('has an id (7.1)', async (create) => {
      const { subject } = await create();
      expect(typeof subject.id).toBe('string');
      expect(subject.id.length).toBeGreaterThan(0);
    });

    test('sends a mail, answering the vendor ID of it or nothing (10.6)', async (create) => {
      const { subject } = await create();
      const receipt = await subject.send(ALERT);
      if (receipt !== undefined) {
        expect(typeof receipt.providerMessageId).toBe('string');
        expect(receipt.providerMessageId.length).toBeGreaterThan(0);
      }
    });

    test(
      'delivers the recipients, subject, text, HTML, reply-to address and tag it was given (10.6)',
      async (create) => {
        const { subject, driver } = await create();
        const sent = driverMethod(driver, 'sent');
        const mail: Mail = {
          to: ['owner@example.com', 'admin@example.com'],
          subject: 'Your OpenAI key was refused',
          text: 'Calls use the platform key until you save a working one.',
          html: '<p>Calls use the platform key until you save a working one.</p>',
          replyTo: 'support@example.com',
          tag: 'credential.invalid',
        };
        await subject.send(mail);
        const delivered = await sent();
        expect(delivered).toHaveLength(1);
        expect(delivered[0]).toMatchObject(mail);
      },
      'sent-mail',
    );

    test(
      'delivers the sender, copies and threading headers it was given, so a reply joins its thread (10.6)',
      async (create) => {
        const { subject, driver } = await create();
        const sent = driverMethod(driver, 'sent');
        const mail: Mail = {
          to: ['ana@example.com'],
          cc: ['front-desk@example.com'],
          from: 'Maple Dental <hello@voice.example.com>',
          subject: 'Re: Your appointment',
          text: 'See you on Tuesday.',
          replyTo: 'hello@example.com',
          inReplyTo: '<first@example.com>',
          references: ['<first@example.com>'],
        };
        await subject.send(mail);
        const delivered = await sent();
        expect(delivered).toHaveLength(1);
        expect(delivered[0]).toMatchObject(mail);
      },
      'sent-mail',
    );

    test('resolves when a mail repeats an idempotency key: a retried job never fails on it (10.6)', async (create) => {
      const { subject } = await create();
      const mail: Mail = { ...ALERT, idempotencyKey: 'credential.invalid:cred_1:1' };
      await subject.send(mail);
      await subject.send(mail);
    });

    test(
      'sends a repeated idempotency key at most once (10.6)',
      async (create) => {
        const { subject, driver } = await create();
        const sent = driverMethod(driver, 'sent');
        const mail: Mail = { ...ALERT, idempotencyKey: 'credential.invalid:cred_2:1' };
        await subject.send(mail);
        await subject.send(mail);
        await subject.send({ ...mail, subject: 'A second attempt' });
        const delivered = await sent();
        expect(delivered).toHaveLength(1);
        expect(delivered[0]).toMatchObject({ subject: ALERT.subject });
      },
      'idempotency-keys',
      'sent-mail',
    );

    test(
      'sends mails with different idempotency keys (10.6)',
      async (create) => {
        const { subject, driver } = await create();
        const sent = driverMethod(driver, 'sent');
        await subject.send({ ...ALERT, idempotencyKey: 'credential.invalid:cred_3:1' });
        await subject.send({ ...ALERT, idempotencyKey: 'credential.invalid:cred_3:2' });
        expect(await sent()).toHaveLength(2);
      },
      'sent-mail',
    );

    test(
      'sends every mail that has no idempotency key, even the same one twice (10.6)',
      async (create) => {
        const { subject, driver } = await create();
        const sent = driverMethod(driver, 'sent');
        await subject.send(ALERT);
        await subject.send(ALERT);
        expect(await sent()).toHaveLength(2);
      },
      'sent-mail',
    );

    for (const kind of VENDOR_FAILURES) {
      test(
        `reports a vendor ${kind} failure as a VendorError of that kind, naming the adapter (7.3; Q6)`,
        async (create) => {
          const { subject, driver } = await create();
          const failNext = driverMethod(driver, 'failNext');
          await failNext(kind);
          expect(await rejection(subject.send(ALERT))).toEqual({ name: 'VendorError', kind, adapter: subject.id });
        },
        'failures',
      );
    }

    test(
      "a send that failed doesn't use up its idempotency key: the retry is delivered (10.6)",
      async (create) => {
        const { subject, driver } = await create();
        const failNext = driverMethod(driver, 'failNext');
        const sent = driverMethod(driver, 'sent');
        const mail: Mail = { ...ALERT, idempotencyKey: 'credential.invalid:cred_4:1' };
        await failNext('unavailable');
        expect(await rejection(subject.send(mail))).not.toBeNull();
        expect(await sent()).toEqual([]);
        await subject.send(mail);
        expect(await sent()).toHaveLength(1);
      },
      'failures',
      'sent-mail',
    );

    test('check resolves while the vendor answers (13.4; Q13)', async (create) => {
      const { subject } = await create();
      expect(await subject.check()).toBeUndefined();
    });

    test(
      'check sends no mail: it is read-only (13.4; Q13)',
      async (create) => {
        const { subject, driver } = await create();
        const sent = driverMethod(driver, 'sent');
        await subject.check();
        expect(await sent()).toEqual([]);
      },
      'sent-mail',
    );

    for (const kind of VENDOR_FAILURES) {
      test(
        `check reports a vendor ${kind} failure as a VendorError of that kind, naming the adapter (13.4; Q13)`,
        async (create) => {
          const { subject, driver } = await create();
          const failNext = driverMethod(driver, 'failNext');
          await failNext(kind);
          expect(await rejection(subject.check())).toEqual({ name: 'VendorError', kind, adapter: subject.id });
        },
        'failures',
      );
    }

    test(
      'check resolves again once the vendor recovers: it keeps no failure (7.3, "one probe is allowed through")',
      async (create) => {
        const { subject, driver } = await create();
        const failNext = driverMethod(driver, 'failNext');
        await failNext('unavailable');
        expect(await rejection(subject.check())).not.toBeNull();
        expect(await subject.check()).toBeUndefined();
      },
      'failures',
    );
  });
}

/** What a call threw, as plain values that both runtimes compare alike; null when it resolved. */
async function rejection(promise: Promise<unknown>): Promise<Record<string, unknown> | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    if (typeof error !== 'object' || error === null) return { thrown: error };
    const { name, kind, adapter } = error as { name?: unknown; kind?: unknown; adapter?: unknown };
    return { name, kind, adapter };
  }
}
