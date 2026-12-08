import { describe, expect, it } from '@devresponse/voice-testing';
import {
  E164Schema,
  EventIdSchema,
  LanguageTagSchema,
  LocalDateSchema,
  LocalTimeSchema,
  MoneyJsonSchema,
  moneyFromJson,
  moneyToJson,
  NonNegativeMoneyJsonSchema,
  TimestampSchema,
  TimeZoneSchema,
} from '../src/common.ts';
import { DOMAIN_ERROR_HTTP_STATUS, DomainError, isDomainError } from '../src/domains/errors.ts';
import { fakeOrgTransaction } from '../src/fakes/org-transaction.ts';
import {
  driverMethod,
  expectConcurrentTransactions,
  type TransactionDriver,
  testOrSkip,
} from '../src/suites/instance.ts';
import { ToolErrorCodeSchema } from '../src/tools.ts';
import {
  type BillingEvent,
  BillingEventSchema,
  type Catalog,
  type CatalogPrice,
  CatalogSchema,
} from '../src/vendors/billing-provider.ts';
import { credentialRef, paidBy, Secret } from '../src/vendors/credentials.ts';
import {
  type Binding,
  BindingSchema,
  type CredentialBinding,
  type HealthSample,
  healthAccountOf,
} from '../src/vendors/dependency.ts';
import { ExtractionSchema, ParseLimitsSchema } from '../src/vendors/document-extractor.ts';
import {
  countsTowardBreaker,
  failureKindForStatus,
  VENDOR_FAILURE_KINDS,
  VendorError,
  type VendorFailureKind,
} from '../src/vendors/errors.ts';
import { GreetingConversionSchema, isTargetFormat } from '../src/vendors/greeting-converter.ts';
import { type FixtureFormat, VoiceEventSchema, WebhookVoiceEventsSchema } from '../src/vendors/voice-engine.ts';

describe('shared primitives (common.ts)', () => {
  it('E.164 is a plus sign and up to 15 digits, no leading zero', () => {
    expect(E164Schema.safeParse('+15145550100').success).toBe(true);
    for (const bad of ['15145550100', '+05145550100', '+1 514 555 0100', '+1234567890123456']) {
      expect([bad, E164Schema.safeParse(bad).success]).toEqual([bad, false]);
    }
  });

  it('a time zone is a name the runtime knows, never an offset, a fixed-offset zone or the wrong case (11.2, L-3)', () => {
    const good = [
      'America/Toronto',
      'America/Vancouver',
      'UTC',
      'Etc/UTC',
      'America/Argentina/Buenos_Aires',
      'America/Port-au-Prince',
      'US/Eastern',
    ];
    for (const zone of good) expect([zone, TimeZoneSchema.safeParse(zone).success]).toEqual([zone, true]);
    const bad = [
      '+05:00',
      'america/toronto',
      'AMERICA/TORONTO',
      'America/TORONTO',
      'US/EASTERN',
      'EST',
      'MST',
      'HST',
      'Etc/GMT+5',
      'Etc/GMT-14',
      'Mars/Olympus',
      '',
    ];
    for (const zone of bad) expect([zone, TimeZoneSchema.safeParse(zone).success]).toEqual([zone, false]);
  });

  it('a language tag is a language with an optional script and region, in canonical case (IN-1)', () => {
    for (const good of ['en', 'fr-CA', 'es-419', 'zh-Hant', 'zh-Hant-TW']) {
      expect([good, LanguageTagSchema.safeParse(good).success]).toEqual([good, true]);
    }
    for (const bad of ['fr-ca', 'EN', 'english', 'fr_CA']) {
      expect([bad, LanguageTagSchema.safeParse(bad).success]).toEqual([bad, false]);
    }
  });

  it('instants carry an offset; dates and times are wall-clock values', () => {
    expect(TimestampSchema.safeParse('2026-12-03T14:00:00Z').success).toBe(true);
    expect(TimestampSchema.safeParse('2026-12-03T14:00:00').success).toBe(false);
    expect(LocalDateSchema.safeParse('2028-02-29').success).toBe(true);
    expect(LocalDateSchema.safeParse('2026-02-29').success).toBe(false);
    expect(LocalTimeSchema.safeParse('09:30').success).toBe(true);
    expect(LocalTimeSchema.safeParse('9:30').success).toBe(false);
    expect(LocalTimeSchema.safeParse('24:00').success).toBe(false);
  });

  it('money is integer minor units, camelCase in process and snake_case in JSON', () => {
    const json = { amount_minor: 3700, currency: 'CAD' };
    expect(MoneyJsonSchema.safeParse(json).success).toBe(true);
    expect(MoneyJsonSchema.safeParse({ amount_minor: 37.5, currency: 'CAD' }).success).toBe(false);
    expect(MoneyJsonSchema.safeParse({ amountMinor: 3700, currency: 'CAD' }).success).toBe(false);
    expect(NonNegativeMoneyJsonSchema.safeParse({ amount_minor: -1, currency: 'CAD' }).success).toBe(false);
    expect(moneyFromJson(json)).toEqual({ amountMinor: 3700, currency: 'CAD' });
    expect(moneyToJson(moneyFromJson(json))).toEqual(json);
  });

  it('an event ID is a positive bigint as a decimal string; a malformed one is refused, never thrown (10.9)', () => {
    for (const good of ['1', '10', '9223372036854775807']) {
      expect([good, EventIdSchema.safeParse(good).success]).toEqual([good, true]);
    }
    for (const bad of ['0', '01', '-1', '1.5', 'abc', '', ' 1', '9223372036854775808']) {
      expect([bad, EventIdSchema.safeParse(bad).success]).toEqual([bad, false]);
    }
  });

  it('a fake transaction names its organization (12)', () => {
    expect(fakeOrgTransaction('org_a').orgId).toBe('org_a');
  });
});

describe('domain errors (10.3, 10.4)', () => {
  it('use the tool error codes, each with an HTTP status for the API', () => {
    expect(Object.keys(DOMAIN_ERROR_HTTP_STATUS).sort()).toEqual([...ToolErrorCodeSchema.options].sort());
  });

  it('are recognised and keep their code', () => {
    const error = new DomainError('not_verified', 'Verify the caller first.');
    expect(isDomainError(error)).toBe(true);
    expect(isDomainError(new Error('x'))).toBe(false);
    expect(error.code).toBe('not_verified');
    expect(error.name).toBe('DomainError');
  });
});

describe('vendor failures (7.3, Q6)', () => {
  it('lists every failure kind once, since the suites loop over the list (Q80)', () => {
    const everyKind: { readonly [K in VendorFailureKind]: true } = {
      unavailable: true,
      timeout: true,
      quota: true,
      rate_limited: true,
      auth: true,
      invalid_request: true,
      not_found: true,
    };
    expect([...VENDOR_FAILURE_KINDS].sort()).toEqual(Object.keys(everyKind).sort());
  });

  it('only vendor-side failures and an exhausted quota count toward the breaker; a 429 never does', () => {
    const counted = VENDOR_FAILURE_KINDS.filter(countsTowardBreaker);
    expect(counted).toEqual(['unavailable', 'timeout', 'quota']);
    expect(new VendorError({ kind: 'rate_limited', adapter: 'gpt-live', message: '429' }).countsTowardBreaker).toBe(
      false,
    );
  });

  it('maps HTTP statuses to failure kinds', () => {
    const map = Object.fromEntries(
      [400, 401, 402, 403, 404, 408, 429, 500, 503, 504].map((s) => [s, failureKindForStatus(s)]),
    );
    expect(map).toEqual({
      400: 'invalid_request',
      401: 'auth',
      402: 'quota',
      403: 'auth',
      404: 'not_found',
      408: 'timeout',
      429: 'rate_limited',
      500: 'unavailable',
      503: 'unavailable',
      504: 'timeout',
    });
  });
});

describe('bindings and health accounts (7.2, 7.3)', () => {
  const binding: Binding = {
    dependency: 'voice.inbound',
    order: ['gpt-live', 'ultravox', 'elevenlabs'],
    levels: { 'gpt-live': 'live', ultravox: 'ready', elevenlabs: 'coded' },
    mode: 'auto',
    active: 'gpt-live',
    switchedAt: null,
    switchedBy: null,
    reason: null,
  };

  it('accepts a binding whose only live adapter is the active one (NF-0a)', () => {
    expect(BindingSchema.safeParse(binding).success).toBe(true);
  });

  it('refuses two live adapters, an active adapter that is not live, a repeat, or levels that differ from the order', () => {
    const bad: Binding[] = [
      { ...binding, levels: { ...binding.levels, ultravox: 'live' } },
      { ...binding, active: 'ultravox' },
      { ...binding, order: ['gpt-live', 'gpt-live', 'ultravox'] },
      { ...binding, levels: { 'gpt-live': 'live', ultravox: 'ready' } },
    ];
    for (const b of bad) expect(BindingSchema.safeParse(b).success).toBe(false);
  });

  it('types a health sample as ok or as a failure that names its kind, never both or neither (7.3)', () => {
    const base = {
      dependency: 'email' as const,
      adapter: 'alpha',
      account: { kind: 'default' as const },
      latencyMs: 1,
      probe: false,
      at: new Date(0),
    };
    const ok: HealthSample = { ...base, ok: true };
    const failed: HealthSample = { ...base, ok: false, failure: 'timeout' };
    // @ts-expect-error a failed sample names its failure
    const unnamed: HealthSample = { ...base, ok: false };
    // @ts-expect-error an ok sample names no failure
    const both: HealthSample = { ...base, ok: true, failure: 'timeout' };
    expect([ok.ok, failed.ok, unnamed.ok, both.ok]).toEqual([true, false, false, true]);
  });

  it("counts an organization's own credential on its own account, everything else on the default", () => {
    expect(healthAccountOf(null)).toEqual({ kind: 'default' });
    expect(healthAccountOf({ source: 'default', orgId: null, id: 'env:openai' })).toEqual({ kind: 'default' });
    expect(healthAccountOf({ source: 'org', orgId: 'org_a', id: 'cred_1' })).toEqual({
      kind: 'org',
      orgId: 'org_a',
      credentialId: 'cred_1',
    });
  });
});

describe('credentials (7.5)', () => {
  it('a secret never prints or serializes', () => {
    const secret = new Secret('sk-live-abcdef1234');
    expect(String(secret)).toBe('[secret]');
    expect(JSON.stringify({ apiKey: secret })).toBe('{"apiKey":"[secret]"}');
    expect(secret.last4).toBe('1234');
    expect(secret.reveal()).toBe('sk-live-abcdef1234');
  });

  it("keeps a credential's version, and bills own-key usage to the organization", () => {
    expect(credentialRef({ id: 'cred_1', version: 3 })).toEqual({ id: 'cred_1', version: 3 });
    expect(paidBy({ source: 'org' })).toBe('org');
    expect(paidBy({ source: 'default' })).toBe('deployment');
  });
});

describe('billing shapes (14.3, 14.7, Q15)', () => {
  const price: CatalogPrice = {
    key: 'starter-month-cad',
    version: 1,
    interval: 'month',
    currency: 'CAD',
    amount_minor: 3700,
    overage: {
      per_minute: { amount_minor: 12, currency: 'CAD' },
      per_text_segment: { amount_minor: 2, currency: 'CAD' },
      per_transfer: { amount_minor: 10, currency: 'CAD' },
    },
    extras: [{ key: 'own-key-minute-cad', version: 1 }],
    retired: false,
  };
  const catalog: Catalog = {
    version: 1,
    plans: [
      {
        key: 'starter',
        name: 'Starter',
        managed: false,
        allowances: { voice_minutes: 300, text_segments: 200, transfers: 50, phone_numbers: 1 },
        outbound: 'callbacks_and_reminders',
        call_limit_seconds: 1_800,
        prices: [price],
      },
      {
        key: 'enterprise',
        name: 'Enterprise',
        managed: true,
        allowances: null,
        outbound: 'all',
        call_limit_seconds: null,
        prices: [],
      },
    ],
    extras: [
      {
        key: 'own-key-minute-cad',
        kind: 'own_key_minute',
        version: 1,
        currency: 'CAD',
        amount_minor: 3,
        retired: false,
      },
    ],
  };

  it('accepts a catalog in snake_case with managed plans and extras', () => {
    expect(CatalogSchema.safeParse(catalog).success).toBe(true);
  });

  it('refuses overage in another currency, a managed plan with allowances, and a repeated price version', () => {
    const otherCurrency = structuredClone(catalog);
    const plan = otherCurrency.plans[0];
    if (plan?.prices[0]?.overage) plan.prices[0].overage.per_minute.currency = 'USD';
    expect(CatalogSchema.safeParse(otherCurrency).success).toBe(false);

    const managed = structuredClone(catalog);
    const enterprise = managed.plans[1];
    if (enterprise) enterprise.allowances = { voice_minutes: 1, text_segments: 1, transfers: 1, phone_numbers: 1 };
    expect(CatalogSchema.safeParse(managed).success).toBe(false);

    const repeated = structuredClone(catalog);
    repeated.plans[0]?.prices.push(structuredClone(price));
    expect(CatalogSchema.safeParse(repeated).success).toBe(false);
  });

  it('gives every plan but a managed one its call limit, in whole seconds (IN-6; review item 47; QUESTIONS.md Q196)', () => {
    const managedWithLimit = structuredClone(catalog);
    const enterprise = managedWithLimit.plans[1];
    if (enterprise) enterprise.call_limit_seconds = 1_800;
    expect(CatalogSchema.safeParse(managedWithLimit).success).toBe(false);

    for (const limit of [null, 0, 1.5]) {
      const starter = structuredClone(catalog);
      const plan = starter.plans[0];
      if (plan) plan.call_limit_seconds = limit;
      expect(CatalogSchema.safeParse(starter).success).toBe(false);
    }

    const shorter = structuredClone(catalog);
    const plan = shorter.plans[0];
    if (plan) plan.call_limit_seconds = 900;
    expect(CatalogSchema.safeParse(shorter).success).toBe(true);
  });

  it('refuses a price whose extras are missing, in another currency, or two of a kind (14.3 "Other prices")', () => {
    const missing = structuredClone(catalog);
    missing.plans[0]?.prices[0]?.extras.push({ key: 'extra-number-month-cad', version: 1 });
    expect(CatalogSchema.safeParse(missing).success).toBe(false);

    const otherCurrency = structuredClone(catalog);
    const extra = otherCurrency.extras[0];
    if (extra) extra.currency = 'USD';
    expect(CatalogSchema.safeParse(otherCurrency).success).toBe(false);

    const ownKeyMinuteV2 = {
      key: 'own-key-minute-cad',
      kind: 'own_key_minute',
      version: 2,
      currency: 'CAD',
      amount_minor: 4,
      retired: false,
    } as const;
    const twice = structuredClone(catalog);
    twice.extras.push({ ...ownKeyMinuteV2 });
    twice.plans[0]?.prices[0]?.extras.push({ key: 'own-key-minute-cad', version: 2 });
    expect(CatalogSchema.safeParse(twice).success).toBe(false);

    const both = structuredClone(catalog);
    both.extras.push({ ...ownKeyMinuteV2 });
    expect(CatalogSchema.safeParse(both).success).toBe(true);
  });

  it('reads a stored provider event back with its timestamps as dates', () => {
    const event: BillingEvent = {
      provider: 'polar',
      providerEventId: 'evt_1',
      occurredAt: new Date('2026-12-04T10:00:00Z'),
      orgId: 'org_a',
      providerCustomerId: 'cus_1',
      providerSubscriptionId: 'sub_1',
      type: 'subscription.active',
      priceId: 'price_1',
      periodStart: new Date('2026-12-01T00:00:00Z'),
      periodEnd: new Date('2027-12-01T00:00:00Z'),
    };
    const stored = JSON.parse(JSON.stringify(event));
    expect(BillingEventSchema.parse(stored)).toEqual(event);
  });
});

describe('parser results (7.7, Q16)', () => {
  it('accepts limits and a partial success with warnings', () => {
    expect(
      ParseLimitsSchema.safeParse({
        timeoutMs: 60_000,
        ocrPageTimeoutMs: 20_000,
        memoryMb: 1024,
        maxPages: 500,
        maxChars: 2_000_000,
        maxImagePixels: 16_000_000,
      }).success,
    ).toBe(true);
    expect(
      ExtractionSchema.safeParse({
        ok: true,
        pages: [{ n: 1, text: 'Hours', source: 'ocr', confidence: 41 }],
        warnings: ['page 1: low OCR confidence'],
      }).success,
    ).toBe(true);
  });

  it('refuses a failure whose retryable flag isn\'t its code\'s (7.7 "Errors")', () => {
    const failure = (code: string, retryable: boolean) =>
      ExtractionSchema.safeParse({ ok: false, code, retryable, killed: false }).success;
    expect(failure('ocr_failed', true)).toBe(true);
    expect(failure('ocr_failed', false)).toBe(false);
    expect(failure('encrypted_file', false)).toBe(true);
    expect(failure('encrypted_file', true)).toBe(false);
  });

  it('reports a killed child only as a timeout or an internal error, and requires the flag', () => {
    const killed = (code: string, retryable: boolean) =>
      ExtractionSchema.safeParse({ ok: false, code, retryable, killed: true }).success;
    expect(killed('processing_timeout', true)).toBe(true);
    expect(killed('internal_error', true)).toBe(true);
    expect(killed('ocr_failed', true)).toBe(false);
    expect(killed('encrypted_file', false)).toBe(false);
    expect(ExtractionSchema.safeParse({ ok: false, code: 'internal_error', retryable: true }).success).toBe(false);
  });

  it('refuses an unknown error code, a page number of 0, and extra keys from the parser', () => {
    expect(ExtractionSchema.safeParse({ ok: false, code: 'oops', retryable: false, killed: false }).success).toBe(
      false,
    );
    expect(
      ExtractionSchema.safeParse({ ok: true, pages: [{ n: 0, text: '', source: 'text' }], warnings: [] }).success,
    ).toBe(false);
    expect(
      ExtractionSchema.safeParse({ ok: false, code: 'encrypted_file', retryable: false, killed: false, stack: 'x' })
        .success,
    ).toBe(false);
  });
});

describe('call events (10.6; README rule 2; Q12)', () => {
  it('reads back every event type a webhook or the sideband delivers', () => {
    const events = [
      { id: 'e1', at: 1, type: 'started' },
      { id: 'e2', at: 2, type: 'ringing' },
      { id: 'e3', at: 3, type: 'answered', machine: false },
      { id: 'e4', at: 4, type: 'failed', phase: 'pre_ring', sipCode: 486, code: 'busy' },
      { id: 'e5', at: 5, type: 'failed', phase: 'after_answer', sipCode: null },
      { id: 'e6', at: 6, type: 'said', who: 'caller', text: 'Hi', final: true },
      { id: 'e7', at: 7, type: 'audio-level', who: 'agent', rms: 0.2, tone1k: true },
      { id: 'e8', at: 8, type: 'key', key: '#' },
      { id: 'e9', at: 9, type: 'question', delegationId: 'd1', text: 'What are the hours?' },
      { id: 'e10', at: 10, type: 'usage', billedSeconds: 61 },
      { id: 'e11', at: 11, type: 'ended', reason: 'hangup' },
    ];
    expect(WebhookVoiceEventsSchema.safeParse({ engineCallId: 'call_1', events }).success).toBe(true);
  });

  it('refuses a row stored before a field was added, an unknown type, and extra keys', () => {
    const bad = [
      { id: 'e1', at: 1, type: 'failed', phase: 'pre_ring' },
      { id: 'e2', at: 2, type: 'question', delegationId: 'd1' },
      { id: 'e3', at: 3, type: 'transfer' },
      { id: 'e4', at: 4, type: 'started', extra: true },
      { id: '', at: 5, type: 'started' },
      { id: 'e6', at: 1.5, type: 'started' },
      { id: 'e7', at: 7, type: 'key', key: '12' },
      { id: 'e8', at: 8, type: 'failed', phase: 'ringing', sipCode: 200 },
    ];
    for (const event of bad) expect(VoiceEventSchema.safeParse(event).success).toBe(false);
  });
});

describe('greeting conversion (7.7, 10.9; Q16)', () => {
  const target: FixtureFormat = { contentType: 'audio/wav', sampleRateHz: 24_000, channels: 1 };

  it('accepts a converted clip, and tells whether it is in the format asked for', () => {
    const result = GreetingConversionSchema.safeParse({
      ok: true,
      audio: new Uint8Array([82, 73, 70, 70]),
      format: target,
      durationMs: 4_200,
    });
    expect(result.success).toBe(true);
    expect(isTargetFormat(target, target)).toBe(true);
    expect(isTargetFormat({ ...target, sampleRateHz: 16_000 }, target)).toBe(false);
    expect(isTargetFormat({ ...target, contentType: 'audio/mpeg' }, target)).toBe(false);
  });

  it('refuses empty audio, codes that are not about audio, and a kill reported as anything but a timeout or an internal error', () => {
    const parse = (value: unknown) => GreetingConversionSchema.safeParse(value).success;
    expect(parse({ ok: true, audio: new Uint8Array(), format: target, durationMs: 1 })).toBe(false);
    expect(parse({ ok: true, audio: [1, 2], format: target, durationMs: 1 })).toBe(false);
    expect(parse({ ok: false, code: 'ocr_failed', retryable: true, killed: false })).toBe(false);
    expect(parse({ ok: false, code: 'corrupt_file', retryable: false, killed: false })).toBe(true);
    expect(parse({ ok: false, code: 'corrupt_file', retryable: true, killed: false })).toBe(false);
    expect(parse({ ok: false, code: 'processing_timeout', retryable: true, killed: true })).toBe(true);
    expect(parse({ ok: false, code: 'content_too_large', retryable: false, killed: true })).toBe(false);
  });
});

describe('credential binding (7.5; Q4)', () => {
  it('takes an organization or a credential as an object, never a bare ID', () => {
    const byOrg: CredentialBinding = { orgId: 'org_1' };
    // @ts-expect-error A bare string is an adapter or credential ID passed by mistake.
    const slip: CredentialBinding = 'ultravox';
    expect('orgId' in byOrg).toBe(true);
    expect(typeof slip).toBe('string');
  });
});

describe('optional suite features (README "Optional features")', () => {
  interface Driver {
    required(): string;
    optional?(): string;
  }

  it('hands a test the driver method it needs, bound to its driver', () => {
    class BoundDriver {
      readonly prefix = 'bound';
      optional(): string {
        return `${this.prefix}:optional`;
      }
    }
    expect(driverMethod(new BoundDriver(), 'optional')()).toBe('bound:optional');
  });

  it('fails a test whose driver method is missing, naming the method, instead of passing it', () => {
    const driver: Driver = { required: () => 'yes' };
    expect(() => driverMethod(driver, 'optional')).toThrow(/optional/);
  });

  // Registered through the helper: the first runs, the second is reported as skipped and never runs.
  let ran = false;
  testOrSkip<'clock'>(undefined, 'clock', 'runs a test whose feature is not skipped', () => {
    ran = true;
    expect(ran).toBe(true);
  });
  testOrSkip<'clock'>(['clock'], 'clock', 'never runs a test whose feature is skipped', () => {
    throw new Error('a skipped test ran');
  });
  testOrSkip<'clock'>(['clock'], null, 'runs a test that belongs to no feature, whatever is skipped', () => {
    expect(true).toBe(true);
  });
});

describe('transactions at the same time (TransactionDriver; README "Contract suites"; Q24)', () => {
  it('passes a driver that runs calls made at the same time at the same time', async () => {
    const opened: string[] = [];
    const driver: TransactionDriver = {
      inTransaction: (orgId, work) => {
        opened.push(orgId);
        return work(fakeOrgTransaction(orgId));
      },
    };
    await expectConcurrentTransactions(driver, 'org_a');
    expect(opened).toEqual(['org_a', 'org_a']);
  });

  it('fails a driver that queues them, one after the other, as a single connection would', async () => {
    let queue: Promise<unknown> = Promise.resolve();
    const driver: TransactionDriver = {
      inTransaction: (orgId, work) => {
        const turn = queue.then(() => work(fakeOrgTransaction(orgId)));
        queue = turn.catch(() => undefined);
        return turn;
      },
    };
    let failure: unknown = null;
    try {
      await expectConcurrentTransactions(driver, 'org_a');
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect(String(failure)).toMatch(/one after the other/);
  });
});
