// The CredentialResolver contract (7.5, 10.1, 10.6): `credentialFor` and the lookups around it (Q5).
// W1-CRED's resolver passes it against its test database and the local KMS fake, and so does
// FakeCredentialResolver. Each test states one rule, with its design section.
//
// The suite uses only the interface and a driver, which does what the interface can't express: save
// an organization's credential as the API does once validation passed, set its status as the
// re-check does, open the breaker on its account as W1-FAIL does, remove it as the API does, and read
// the status and alerts back. Every implementation can give all of it, so the suite has no optional
// features (README "Optional features").

import { describe, expect, it } from '@devresponse/voice-testing';
import type { CredentialId, OrgId } from '../common.ts';
import { BREAKER_RULE } from '../constants.ts';
import {
  type ApiKeyCredential,
  type ApiKeyVendor,
  type Credential,
  type CredentialResolver,
  type CredentialStatus,
  credentialRef,
  OwnCarrierUnavailableError,
  type Secret,
  type Vendor,
} from '../vendors/credentials.ts';
import { VendorError } from '../vendors/errors.ts';
import type { CreateInstance, SuiteInstance } from './instance.ts';

type Awaitable<T> = T | Promise<T>;

/**
 * An organization's credential as its owner saves it (7.5; `PUT /v1/credentials/{vendor}`, 10.4):
 * the plain values, which the resolver stores encrypted. The OpenAI project ID and the Twilio account
 * SID are stored in the clear. An OpenAI `webhookSecret` is null until the owner pastes it, which they
 * can only do once the credential's route token exists (7.5 "Webhooks"; Q5).
 */
export type OrgCredentialSeed =
  | { orgId: OrgId; vendor: 'openai'; projectId: string; apiKey: string; webhookSecret: string | null }
  | {
      orgId: OrgId;
      vendor: 'twilio';
      accountSid: string;
      apiKeySid: string;
      apiKeySecret: string;
      authToken: string;
    }
  | { orgId: OrgId; vendor: ApiKeyVendor; apiKey: string; webhookSecret: string | null };

/**
 * An alert raised when a vendor refused an organization credential (7.5 "On failure"), for its
 * owners and the operator: `auth` when the credential was refused and turned `invalid`, `quota` when
 * its account's quota or credit is exhausted and it stays `valid` (CredentialResolver.reportFailure).
 * The owners are the kit's `owners` (KitOrganizationSchema.owners; QUESTIONS.md Q209).
 */
export interface CredentialFailureAlert {
  credentialId: CredentialId;
  orgId: OrgId;
  vendor: Vendor;
  kind: 'auth' | 'quota';
  /** What the vendor said, as `reportFailure` received it. */
  reason: string;
  at: Date;
}

/**
 * What the suite needs beyond CredentialResolver, bound to the subject (7.5, 10.4). Commands may
 * return a promise, which the suite awaits; their results are not used unless typed.
 */
export interface CredentialResolverDriver {
  /**
   * Saves the organization's credential at the vendor as the API does once validation passed (7.5
   * "Validation"): status `valid`, applying from the next piece of work (7.5 "Cache"). An OpenAI
   * credential without its webhook secret stays `unverified` until the owner pastes it (7.5
   * "Webhooks"; Q5). A second save for the same organization and vendor is a new version of the same
   * credential, with the same route token (8, `credentials.version`). Resolves to the credential's ID.
   */
  save(seed: OrgCredentialSeed): Awaitable<{ id: CredentialId }>;
  /** Sets the credential's status, as validation and the daily re-check do (7.5 "Validation"). */
  setStatus(id: CredentialId, status: CredentialStatus): unknown;
  /** The credential's status as stored, or null when there is no such credential. */
  status(id: CredentialId): Awaitable<CredentialStatus | null>;
  /** Opens or closes the breaker on the credential's own account, in the BreakerState the subject reads (7.3). */
  setBreakerOpen(credentialId: CredentialId, open: boolean): unknown;
  /**
   * Makes the breaker on the credential's own account half-open, as once OPEN_MS has passed since it
   * opened (7.3): `orgAccountOpen` answers false to the next PROBES_AFTER_OPEN callers and true to the
   * rest, and `orgAccountClosed` answers false, until `setBreakerOpen` changes it (Q272).
   */
  setBreakerHalfOpen(credentialId: CredentialId): unknown;
  /** Removes the credential with every version, as `DELETE /v1/credentials/{vendor}` does (10.4). */
  remove(id: CredentialId): unknown;
  /** The alerts raised for owners and the operator, oldest first (7.5 "On failure"). */
  alerts(): Awaitable<readonly CredentialFailureAlert[]>;
}

/** How credentialResolverContract reaches the resolver under test (10.6). */
export interface CredentialResolverContractOptions {
  /** A fresh resolver with no organization credentials, and its driver, for every test. */
  create: CreateInstance<CredentialResolver, CredentialResolverDriver>;
}

type Instance = SuiteInstance<CredentialResolver, CredentialResolverDriver>;

const ORG_A = 'org_cred_contract_a';
const ORG_B = 'org_cred_contract_b';
const ORG_WITHOUT = 'org_cred_contract_none';

/** Registers the CredentialResolver contract's tests (7.5, 10.1; Q5) for the resolver `create` makes. */
export function credentialResolverContract(subject: string, options: CredentialResolverContractOptions): void {
  /** One test on a fresh instance, disposed of after it. */
  const test = (title: string, body: (instance: Instance) => Promise<void>): void => {
    it(title, async () => {
      const instance = await options.create();
      try {
        await body(instance);
      } finally {
        await instance.dispose?.();
      }
    });
  };

  describe(`CredentialResolver contract: ${subject}`, () => {
    test("returns the organization's valid credential, secrets and clear fields as saved (7.5 Resolution)", async ({
      subject,
      driver,
    }) => {
      const seed = openAi(ORG_A, 1);
      const { id } = await driver.save(seed);
      const credential = await subject.credentialFor(ORG_A, 'openai');
      expect(credential).toMatchObject({
        id,
        source: 'org',
        orgId: ORG_A,
        vendor: 'openai',
        projectId: seed.projectId,
      });
      expect(Number.isInteger(credential.version)).toBe(true);
      expect(credential.apiKey.reveal()).toBe(seed.apiKey);
      expect(revealed(credential.webhookSecret)).toBe(seed.webhookSecret);
      expect(typeof credential.routeToken).toBe('string');
      expect(credential.routeToken.length).toBeGreaterThan(0);
    });

    test('returns the credential type of the vendor asked for (7.5)', async ({ subject, driver }) => {
      const seed = twilio(ORG_A, 1);
      const { id } = await driver.save(seed);
      const credential = await subject.credentialFor(ORG_A, 'twilio');
      expect(credential).toMatchObject({
        id,
        source: 'org',
        vendor: 'twilio',
        accountSid: seed.accountSid,
        apiKeySid: seed.apiKeySid,
      });
      expect(credential.apiKeySecret.reveal()).toBe(seed.apiKeySecret);
      expect(credential.authToken.reveal()).toBe(seed.authToken);
    });

    test('returns an API-key credential for Ultravox, ElevenLabs and Telnyx, with or without a webhook secret (7.5)', async ({
      subject,
      driver,
    }) => {
      const signed = apiKeySeed(ORG_A, 'telnyx', 'contract-telnyx-webhook-secret');
      const { id } = await driver.save(signed);
      const telnyx: ApiKeyCredential<'telnyx'> = await subject.credentialFor(ORG_A, 'telnyx');
      expect(telnyx).toMatchObject({ id, source: 'org', orgId: ORG_A, vendor: 'telnyx' });
      expect(telnyx.apiKey.reveal()).toBe(signed.apiKey);
      expect(revealed(telnyx.webhookSecret)).toBe(signed.webhookSecret);
      const unsigned = apiKeySeed(ORG_A, 'ultravox', null);
      const saved = await driver.save(unsigned);
      const ultravox: ApiKeyCredential<'ultravox'> = await subject.credentialFor(ORG_A, 'ultravox');
      expect(ultravox).toMatchObject({ id: saved.id, source: 'org', vendor: 'ultravox', webhookSecret: null });
      expect(ultravox.apiKey.reveal()).toBe(unsigned.apiKey);
    });

    test("returns the operator's default when the organization has no credential for the vendor (7.5 Resolution)", async ({
      subject,
      driver,
    }) => {
      await driver.save(openAi(ORG_A, 1));
      for (const vendor of ['openai', 'twilio'] as const) {
        const fallback = await subject.credentialFor(ORG_WITHOUT, vendor);
        expect(fallback).toMatchObject({ id: `env:${vendor}`, source: 'default', orgId: null, vendor });
      }
      expect(await subject.credentialFor(ORG_A, 'twilio')).toMatchObject({ id: 'env:twilio', source: 'default' });
    });

    test("gives the operator's default OpenAI credential its webhook secret, always (7.5 Default credential)", async ({
      subject,
    }) => {
      const fallback = await subject.credentialFor(ORG_WITHOUT, 'openai');
      expect(fallback.webhookSecret).not.toBeNull();
      expect(revealed(fallback.webhookSecret)?.length).toBeGreaterThan(0);
    });

    test('keeps an OpenAI credential unverified until its webhook secret is pasted, under the route token it already has (7.5 Webhooks; Q5)', async ({
      subject,
      driver,
    }) => {
      const { id } = await driver.save({ ...openAi(ORG_A, 1), webhookSecret: null });
      expect(await driver.status(id)).toBe('unverified');
      expect(await subject.credentialFor(ORG_A, 'openai')).toMatchObject({ id: 'env:openai', source: 'default' });
      const pending = await subject.byId(id);
      expect(pending).toMatchObject({ id, vendor: 'openai', webhookSecret: null });
      const routeToken = pending?.routeToken ?? '';
      expect(await subject.byRouteToken('openai', routeToken)).toMatchObject({ id });
      await driver.save(openAi(ORG_A, 2));
      const ready = await subject.credentialFor(ORG_A, 'openai');
      expect(ready).toMatchObject({ id, source: 'org', routeToken });
      expect(revealed(ready.webhookSecret)).toBe(openAi(ORG_A, 2).webhookSecret);
    });

    test('uses only a valid credential: an unverified or invalid one gives the default (7.5 Resolution)', async ({
      subject,
      driver,
    }) => {
      const { id } = await driver.save(openAi(ORG_A, 1));
      await driver.setStatus(id, 'unverified');
      expect((await subject.credentialFor(ORG_A, 'openai')).source).toBe('default');
      await driver.setStatus(id, 'invalid');
      expect((await subject.credentialFor(ORG_A, 'openai')).source).toBe('default');
      await driver.setStatus(id, 'valid');
      expect((await subject.credentialFor(ORG_A, 'openai')).id).toBe(id);
    });

    test("returns the default while the breaker on the organization's own account is open (7.3, 7.5)", async ({
      subject,
      driver,
    }) => {
      const { id } = await driver.save(openAi(ORG_A, 1));
      await driver.setBreakerOpen(id, true);
      expect(await subject.credentialFor(ORG_A, 'openai')).toMatchObject({ id: 'env:openai', source: 'default' });
      expect(await subject.credentialFor(ORG_A, 'openai', { probe: false })).toMatchObject({ source: 'default' });
      await driver.setBreakerOpen(id, false);
      expect((await subject.credentialFor(ORG_A, 'openai')).id).toBe(id);
      expect((await subject.credentialFor(ORG_A, 'openai', { probe: false })).id).toBe(id);
    });

    // A reader that records no outcome on the account, such as the keeper that points an organization's
    // trunks (7.5 "Trunks"), must not take the half-open breaker's probe place: the probe would never
    // report, and the place would be lost to the work that does (QUESTIONS.md Q272).
    test('with { probe: false }, a half-open breaker counts as open, and its probe place stays for the next caller that may probe (7.3; Q272)', async ({
      subject,
      driver,
    }) => {
      const { id } = await driver.save(openAi(ORG_A, 1));
      await driver.setBreakerHalfOpen(id);
      expect(await subject.credentialFor(ORG_A, 'openai', { probe: false })).toMatchObject({ source: 'default' });
      expect(await subject.credentialFor(ORG_A, 'openai', { probe: false })).toMatchObject({ source: 'default' });
      for (let i = 0; i < BREAKER_RULE.PROBES_AFTER_OPEN; i += 1) {
        expect((await subject.credentialFor(ORG_A, 'openai')).id).toBe(id);
      }
      expect(await subject.credentialFor(ORG_A, 'openai')).toMatchObject({ source: 'default' });
      expect(await subject.credentialFor(ORG_A, 'openai', { probe: true })).toMatchObject({ source: 'default' });
      await driver.setBreakerOpen(id, false);
      expect((await subject.credentialFor(ORG_A, 'openai', { probe: false })).id).toBe(id);
    });

    test("with { probe: false }, an organization's own Twilio account whose breaker is half-open throws OwnCarrierUnavailableError, as while it is open (7.3; Q202, Q272)", async ({
      subject,
      driver,
    }) => {
      const { id } = await driver.save(twilio(ORG_A, 1));
      await driver.setBreakerHalfOpen(id);
      const error = await refusalOf(subject.credentialFor(ORG_A, 'twilio', { probe: false }));
      expect(error).toBeInstanceOf(OwnCarrierUnavailableError);
      expect(error).toMatchObject({ orgId: ORG_A, vendor: 'twilio', credentialId: id, reason: 'account_open' });
      expect((await subject.credentialFor(ORG_A, 'twilio')).id).toBe(id);
    });

    // 7.5 "Resolution" and NF-5 make one exception, for the phone carriers (Yuri, 8 December 2026,
    // review item 64; QUESTIONS.md Q202): the operator's account holds none of the numbers in an
    // organization's own carrier account, so it can't stand in for it. While the organization's own
    // carrier credential can't be used, credentialFor throws OwnCarrierUnavailableError, and the
    // organization's texts and outbound calls wait. Every other vendor still falls back.
    test("never falls back to the operator's default for an organization's own Twilio credential that is unverified or invalid: its texts and outbound calls wait (7.5 Resolution, NF-5; review item 64; Q202)", async ({
      subject,
      driver,
    }) => {
      const { id } = await driver.save(twilio(ORG_A, 1));
      expect(await subject.credentialFor(ORG_A, 'twilio')).toMatchObject({ id, source: 'org', orgId: ORG_A });
      for (const status of ['unverified', 'invalid'] as const) {
        await driver.setStatus(id, status);
        const error = await refusalOf(subject.credentialFor(ORG_A, 'twilio'));
        expect(error).toBeInstanceOf(OwnCarrierUnavailableError);
        expect(error).toMatchObject({ orgId: ORG_A, vendor: 'twilio', credentialId: id, reason: status });
        // Not a VendorError, so it never counts toward a breaker (7.3).
        expect(error).not.toBeInstanceOf(VendorError);
      }
      await driver.setStatus(id, 'valid');
      expect((await subject.credentialFor(ORG_A, 'twilio')).id).toBe(id);
    });

    test("never falls back to the operator's default while the breaker on an organization's own Twilio account is open (7.3, 7.5; review item 64; Q202)", async ({
      subject,
      driver,
    }) => {
      const { id } = await driver.save(twilio(ORG_A, 1));
      await driver.setBreakerOpen(id, true);
      const error = await refusalOf(subject.credentialFor(ORG_A, 'twilio'));
      expect(error).toBeInstanceOf(OwnCarrierUnavailableError);
      expect(error).toMatchObject({ orgId: ORG_A, vendor: 'twilio', credentialId: id, reason: 'account_open' });
      await driver.setBreakerOpen(id, false);
      expect((await subject.credentialFor(ORG_A, 'twilio')).id).toBe(id);
    });

    test("holds an organization's own Telnyx credential to the same rule, while other vendors and organizations without a carrier credential fall back as before (7.5; review item 64; Q202)", async ({
      subject,
      driver,
    }) => {
      const telnyx = await driver.save(apiKeySeed(ORG_A, 'telnyx', 'contract-telnyx-webhook-secret'));
      const openai = await driver.save(openAi(ORG_A, 1));
      await driver.setStatus(telnyx.id, 'invalid');
      await driver.setStatus(openai.id, 'invalid');
      const error = await refusalOf(subject.credentialFor(ORG_A, 'telnyx'));
      expect(error).toBeInstanceOf(OwnCarrierUnavailableError);
      expect(error).toMatchObject({ orgId: ORG_A, vendor: 'telnyx', credentialId: telnyx.id, reason: 'invalid' });
      expect(await subject.credentialFor(ORG_A, 'openai')).toMatchObject({ id: 'env:openai', source: 'default' });
      expect(await subject.credentialFor(ORG_A, 'twilio')).toMatchObject({ id: 'env:twilio', source: 'default' });
      expect(await subject.credentialFor(ORG_B, 'telnyx')).toMatchObject({ id: 'env:telnyx', source: 'default' });
    });

    test('applies a saved key from the next piece of work, as a new version of the same credential (7.5 Cache)', async ({
      subject,
      driver,
    }) => {
      const { id } = await driver.save(openAi(ORG_A, 1));
      const first = await subject.credentialFor(ORG_A, 'openai');
      await driver.save(openAi(ORG_A, 2));
      const second = await subject.credentialFor(ORG_A, 'openai');
      expect(second.id).toBe(id);
      expect(second.version).toBeGreaterThan(first.version);
      expect(second.apiKey.reveal()).toBe(openAi(ORG_A, 2).apiKey);
    });

    test("keeps each organization's credentials apart (7.5, 12)", async ({ subject, driver }) => {
      const a = await driver.save(openAi(ORG_A, 1));
      const b = await driver.save(openAi(ORG_B, 1));
      expect(a.id).not.toBe(b.id);
      const forA = await subject.credentialFor(ORG_A, 'openai');
      const forB = await subject.credentialFor(ORG_B, 'openai');
      expect(forA).toMatchObject({ id: a.id, orgId: ORG_A });
      expect(forA.apiKey.reveal()).toBe(openAi(ORG_A, 1).apiKey);
      expect(forB).toMatchObject({ id: b.id, orgId: ORG_B });
      expect(forB.apiKey.reveal()).toBe(openAi(ORG_B, 1).apiKey);
      expect((await subject.credentialFor(ORG_WITHOUT, 'openai')).source).toBe('default');
    });

    test('byId returns the version a call started with after the key is rotated, and the newest without a version (7.5 Per call; 16 Credentials)', async ({
      subject,
      driver,
    }) => {
      const { id } = await driver.save(openAi(ORG_A, 1));
      const started = credentialRef(await subject.credentialFor(ORG_A, 'openai'));
      await driver.save(openAi(ORG_A, 2));
      const current = await subject.credentialFor(ORG_A, 'openai');
      await driver.save(openAi(ORG_A, 3));
      const kept = await subject.byId(started.id, started.version);
      expect(kept).toMatchObject({ id, version: started.version, vendor: 'openai' });
      expect(secretOf(kept)).toBe(openAi(ORG_A, 1).apiKey);
      expect(secretOf(await subject.byId(id, current.version))).toBe(openAi(ORG_A, 2).apiKey);
      const newest = await subject.byId(id);
      expect(newest?.version).toBeGreaterThan(current.version);
      expect(secretOf(newest)).toBe(openAi(ORG_A, 3).apiKey);
    });

    test('byId still reads a credential that is no longer valid, for the call that holds it (7.5 Per call)', async ({
      subject,
      driver,
    }) => {
      const { id } = await driver.save(openAi(ORG_A, 1));
      const started = await subject.credentialFor(ORG_A, 'openai');
      await driver.setStatus(id, 'invalid');
      expect(secretOf(await subject.byId(id, started.version))).toBe(openAi(ORG_A, 1).apiKey);
    });

    test("byId reads the operator's default by its env ID (7.5)", async ({ subject }) => {
      const fallback = await subject.credentialFor(ORG_WITHOUT, 'openai');
      const read = await subject.byId(fallback.id, fallback.version);
      expect(read).toMatchObject({ id: 'env:openai', source: 'default', orgId: null, version: fallback.version });
      expect(secretOf(read)).toBe(fallback.apiKey.reveal());
    });

    test('byId returns null for a credential or a version that was never saved (7.5)', async ({ subject, driver }) => {
      const { id } = await driver.save(openAi(ORG_A, 1));
      const current = await subject.credentialFor(ORG_A, 'openai');
      expect(await subject.byId('cred_contract_missing')).toBeNull();
      expect(await subject.byId(id, current.version + 1000)).toBeNull();
    });

    test('byRouteToken finds the credential a webhook path names, for its vendor only (10.1)', async ({
      subject,
      driver,
    }) => {
      const { id } = await driver.save(openAi(ORG_A, 1));
      const credential = await subject.credentialFor(ORG_A, 'openai');
      expect(await subject.byRouteToken('openai', credential.routeToken)).toMatchObject({ id, vendor: 'openai' });
      expect(await subject.byRouteToken('twilio', credential.routeToken)).toBeNull();
      expect(await subject.byRouteToken('openai', `${credential.routeToken}-unknown`)).toBeNull();
    });

    test("byRouteToken finds the operator's default by its own route token (10.1, 7.5)", async ({ subject }) => {
      const fallback = await subject.credentialFor(ORG_WITHOUT, 'openai');
      expect(await subject.byRouteToken('openai', fallback.routeToken)).toMatchObject({
        id: fallback.id,
        source: 'default',
      });
    });

    test('gives each credential its own route token (10.1)', async ({ subject, driver }) => {
      await driver.save(openAi(ORG_A, 1));
      await driver.save(openAi(ORG_B, 1));
      const tokens = [
        (await subject.credentialFor(ORG_A, 'openai')).routeToken,
        (await subject.credentialFor(ORG_B, 'openai')).routeToken,
        (await subject.credentialFor(ORG_WITHOUT, 'openai')).routeToken,
      ];
      expect(new Set(tokens).size).toBe(3);
    });

    test('keeps the route token across saves, so the webhook set up at the vendor keeps working (7.5 Webhooks, 10.1)', async ({
      subject,
      driver,
    }) => {
      await driver.save(openAi(ORG_A, 1));
      const before = await subject.credentialFor(ORG_A, 'openai');
      await driver.save(openAi(ORG_A, 2));
      const after = await subject.credentialFor(ORG_A, 'openai');
      expect(after.routeToken).toBe(before.routeToken);
      expect(await subject.byRouteToken('openai', before.routeToken)).toMatchObject({ version: after.version });
    });

    test('reportFailure with auth marks the credential invalid, so new work uses the default (7.5 On failure)', async ({
      subject,
      driver,
    }) => {
      const { id } = await driver.save(openAi(ORG_A, 1));
      await subject.reportFailure(id, 'auth', 'the vendor answered 401');
      expect(await driver.status(id)).toBe('invalid');
      expect(await subject.credentialFor(ORG_A, 'openai')).toMatchObject({ id: 'env:openai', source: 'default' });
    });

    test("reportFailure leaves other organizations' credentials alone (7.5, 12)", async ({ subject, driver }) => {
      const a = await driver.save(openAi(ORG_A, 1));
      const b = await driver.save(openAi(ORG_B, 1));
      await subject.reportFailure(a.id, 'auth', 'the vendor answered 401');
      await subject.reportFailure(a.id, 'quota', 'the vendor answered 429 insufficient_quota');
      expect(await driver.status(b.id)).toBe('valid');
      expect((await subject.credentialFor(ORG_B, 'openai')).id).toBe(b.id);
      expect((await driver.alerts()).filter((alert) => alert.credentialId === b.id)).toEqual([]);
    });

    test('reportFailure with auth alerts the owners and the operator (7.5 On failure)', async ({ subject, driver }) => {
      const { id } = await driver.save(openAi(ORG_A, 1));
      await subject.reportFailure(id, 'auth', 'the vendor answered 401');
      const raised = (await driver.alerts()).filter((alert) => alert.credentialId === id);
      expect(raised.length).toBeGreaterThan(0);
      expect(raised[0]).toMatchObject({ orgId: ORG_A, vendor: 'openai', kind: 'auth' });
    });

    test("reportFailure with quota alerts the owners and the operator but leaves the credential valid: the account's breaker moves work meanwhile (7.5 On failure, 7.3; Q6)", async ({
      subject,
      driver,
    }) => {
      const { id } = await driver.save(openAi(ORG_A, 1));
      await subject.reportFailure(id, 'quota', 'the vendor answered 429 insufficient_quota');
      expect(await driver.status(id)).toBe('valid');
      const raised = (await driver.alerts()).filter((alert) => alert.credentialId === id);
      expect(raised.length).toBeGreaterThan(0);
      expect(raised[0]).toMatchObject({ orgId: ORG_A, vendor: 'openai', kind: 'quota' });
      expect((await subject.credentialFor(ORG_A, 'openai')).id).toBe(id);
      await driver.setBreakerOpen(id, true);
      expect(await subject.credentialFor(ORG_A, 'openai')).toMatchObject({ id: 'env:openai', source: 'default' });
    });

    test('reportFailure for a version the owner has replaced changes nothing and alerts no one; for the latest it marks it (7.5 On failure; Q248)', async ({
      subject,
      driver,
    }) => {
      const { id } = await driver.save(openAi(ORG_A, 1));
      const old = await subject.credentialFor(ORG_A, 'openai');
      await driver.save(openAi(ORG_A, 2));
      const latest = await subject.credentialFor(ORG_A, 'openai');
      expect(latest).toMatchObject({ id });
      expect(latest.version).toBeGreaterThan(old.version);
      await subject.reportFailure(id, 'auth', 'the vendor answered 401', old.version);
      await subject.reportFailure(id, 'quota', 'the vendor answered 429 insufficient_quota', old.version);
      expect(await driver.status(id)).toBe('valid');
      expect((await driver.alerts()).filter((alert) => alert.credentialId === id)).toEqual([]);
      expect(await subject.credentialFor(ORG_A, 'openai')).toMatchObject({ id, version: latest.version });
      await subject.reportFailure(id, 'auth', 'the vendor answered 401', latest.version);
      expect(await driver.status(id)).toBe('invalid');
      expect((await driver.alerts()).filter((alert) => alert.credentialId === id).length).toBeGreaterThan(0);
    });

    test("returns to the organization's own key once a re-check passes (7.5 On failure)", async ({
      subject,
      driver,
    }) => {
      const { id } = await driver.save(openAi(ORG_A, 1));
      await subject.reportFailure(id, 'auth', 'the vendor answered 401');
      await driver.setStatus(id, 'valid');
      expect((await subject.credentialFor(ORG_A, 'openai')).id).toBe(id);
    });

    test('uses the default once the organization removes its credential, and finds no version of it by ID or route token (7.5, 10.1, 10.4)', async ({
      subject,
      driver,
    }) => {
      const { id } = await driver.save(openAi(ORG_A, 1));
      const first = await subject.credentialFor(ORG_A, 'openai');
      await driver.save(openAi(ORG_A, 2));
      await driver.remove(id);
      expect(await subject.credentialFor(ORG_A, 'openai')).toMatchObject({ id: 'env:openai', source: 'default' });
      expect(await subject.byId(id, first.version)).toBeNull();
      expect(await subject.byId(id)).toBeNull();
      expect(await subject.byRouteToken('openai', first.routeToken)).toBeNull();
    });

    test('never shows a secret when a credential is printed or serialized (7.5 Access, Q5)', async ({
      subject,
      driver,
    }) => {
      const openAiSeed = openAi(ORG_A, 1);
      const twilioSeed = twilio(ORG_A, 1);
      await driver.save(openAiSeed);
      await driver.save(twilioSeed);
      const own = await subject.credentialFor(ORG_A, 'openai');
      const ownTwilio = await subject.credentialFor(ORG_A, 'twilio');
      const fallback = await subject.credentialFor(ORG_WITHOUT, 'openai');
      const shown = [
        JSON.stringify(own),
        JSON.stringify(ownTwilio),
        JSON.stringify(fallback),
        `${own.apiKey} ${own.webhookSecret} ${ownTwilio.apiKeySecret} ${ownTwilio.authToken}`,
        `${fallback.apiKey} ${fallback.webhookSecret}`,
      ].join('\n');
      const secrets = [
        openAiSeed.apiKey,
        openAiSeed.webhookSecret,
        twilioSeed.apiKeySecret,
        twilioSeed.authToken,
        fallback.apiKey.reveal(),
      ];
      const fallbackWebhookSecret = revealed(fallback.webhookSecret);
      if (fallbackWebhookSecret !== null) secrets.push(fallbackWebhookSecret);
      for (const secret of secrets) expect(shown.includes(secret)).toBe(false);
      expect(JSON.stringify(own)).toContain('[secret]');
      expect(JSON.stringify(own)).toContain(openAiSeed.projectId);
    });
  });
}

/** An OpenAI seed whose owner has pasted the webhook secret (7.5 "Webhooks"). */
function openAi(orgId: OrgId, n: number): Extract<OrgCredentialSeed, { vendor: 'openai' }> & { webhookSecret: string } {
  return {
    orgId,
    vendor: 'openai',
    projectId: `proj_${orgId}_${n}`,
    apiKey: `contract-openai-key-${orgId}-${n}`,
    webhookSecret: `contract-openai-webhook-secret-${orgId}-${n}`,
  };
}

function apiKeySeed<V extends ApiKeyVendor, S extends string | null>(
  orgId: OrgId,
  vendor: V,
  webhookSecret: S,
): { orgId: OrgId; vendor: V; apiKey: string; webhookSecret: S } {
  return { orgId, vendor, apiKey: `contract-${vendor}-key-${orgId}`, webhookSecret };
}

/** A secret's value, or null where there is none. */
/** The error the promise rejects with, or undefined when it resolves. */
async function refusalOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined;
}

function revealed(secret: Secret | null): string | null {
  return secret === null ? null : secret.reveal();
}

function twilio(orgId: OrgId, n: number): Extract<OrgCredentialSeed, { vendor: 'twilio' }> {
  return {
    orgId,
    vendor: 'twilio',
    accountSid: `AC-contract-${orgId}-${n}`,
    apiKeySid: `SK-contract-${orgId}-${n}`,
    apiKeySecret: `contract-twilio-key-secret-${orgId}-${n}`,
    authToken: `contract-twilio-auth-token-${orgId}-${n}`,
  };
}

/** The API key of an OpenAI credential, or null when there is none or it is another vendor's. */
function secretOf(credential: Credential | null): string | null {
  return credential !== null && credential.vendor === 'openai' ? credential.apiKey.reveal() : null;
}
