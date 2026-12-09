// A CredentialResolver (7.5, 10.6) in memory: organization credentials with their versions and
// statuses, the operator's defaults, route tokens (10.1) and the breakers' say (7.3). It stands in for
// W1-CRED's resolver in tests of the code that asks for credentials (adapters, call setup, the
// dialer). It is not a vendor fake, so phase 0 doesn't replace it. Deterministic: IDs and route tokens
// come from counters, and alert times from the clock option.

import type { CredentialId, OrgId } from '../common.ts';
import type { CredentialFailureAlert, CredentialResolverDriver, OrgCredentialSeed } from '../suites/credentials.ts';
import {
  CARRIER_VENDORS,
  CREDENTIAL_VENDORS,
  type Credential,
  type CredentialOf,
  type CredentialResolver,
  type CredentialStatus,
  type DefaultCredentialId,
  OwnCarrierUnavailableError,
  Secret,
  type Vendor,
} from '../vendors/credentials.ts';
import type { BreakerState } from '../vendors/dependency.ts';

/** How a FakeCredentialResolver is built (7.3, 7.5). */
export interface FakeCredentialResolverOptions {
  /**
   * The breakers' state (7.3): while the breaker on an organization credential's own account is
   * open, `credentialFor` returns the default, or for a phone carrier throws
   * OwnCarrierUnavailableError. Default: never open. A FakeHealthRecorder or a FakeFailover fits.
   */
  breakers?: BreakerState;
  /** The clock of alert times. Default: stopped at 2026-01-01T00:00:00Z. */
  now?: () => Date;
}

interface CredentialRow {
  id: CredentialId;
  orgId: OrgId;
  vendor: Vendor;
  routeToken: string;
  status: CredentialStatus;
  /** Every version saved, oldest first: version n is at index n - 1. */
  versions: Credential[];
}

const FAKE_CREDENTIALS_EPOCH_MS = Date.UTC(2026, 0, 1);

const UNVERIFIED_UNTIL_WEBHOOK_SECRET =
  'an OpenAI credential stays unverified until the owner pastes its webhook secret (7.5 Webhooks; Q5)';

/**
 * Organization credentials (7.5) in memory, and the operator's fake defaults for every vendor
 * (`env:openai`, `env:twilio`…, version 1, route token `rt_env_<vendor>`, each with a webhook secret).
 * Saving a credential for an organization and vendor that has one adds a version of the same
 * credential, with the same ID and route token; every version stays readable by `byId` (7.5 "Per
 * call"; 16 "Credentials": a key rotated mid-call), until the credential is removed. An OpenAI
 * credential saved without its webhook secret is `unverified`, and the fake refuses to make it `valid`
 * until a version with the secret is saved (7.5 "Webhooks"; Q5).
 *
 * - `credentialFor`: the organization's latest version when its status is `valid` and the breaker on
 *   its account is closed (the `breakers` option, or `setBreakerOpen`), else the default (7.5
 *   "Resolution"); for a phone carrier (CARRIER_VENDORS) it throws OwnCarrierUnavailableError instead
 *   of the default (review item 64; Q202). The breakers are asked only about a valid credential.
 * - `byRouteToken`: the latest version of the vendor's credential with that token, the defaults'
 *   included, whatever its status (10.1).
 * - `byId`: that version, or the latest; the default only at its own version; null otherwise, and
 *   for every version once the credential is removed.
 * - `reportFailure` (7.5 "On failure"; Q6): `auth` marks the credential `invalid` and raises one alert
 *   for its owners and the operator when it turns invalid; `quota` leaves its status as it is and
 *   raises an alert each time, because the account's breaker, not the status, moves work to the
 *   default meanwhile. A report for a version older than the latest is ignored (Q248), and so are
 *   unknown IDs and the defaults. The owners are the kit's
 *   (KitOrganizationSchema.owners; Q209); the fake keeps the alert and names no person.
 *
 * Secrets are held in Secret, so a credential never prints them. Results are copies.
 *
 * Test controls (CredentialResolverDriver): `save`, `setStatus`, `status`, `setBreakerOpen`, `remove`,
 * `alerts`; and `defaultCredential`.
 */
export class FakeCredentialResolver implements CredentialResolver, CredentialResolverDriver {
  readonly #breakers: BreakerState | undefined;
  readonly #now: () => Date;
  readonly #rows = new Map<CredentialId, CredentialRow>();
  readonly #defaults = new Map<Vendor, Credential>();
  readonly #forcedOpen = new Set<CredentialId>();
  readonly #alerts: CredentialFailureAlert[] = [];
  #count = 0;

  constructor(options: FakeCredentialResolverOptions = {}) {
    this.#breakers = options.breakers;
    this.#now = options.now ?? (() => new Date(FAKE_CREDENTIALS_EPOCH_MS));
    for (const vendor of CREDENTIAL_VENDORS) this.#defaults.set(vendor, defaultCredentialOf(vendor));
  }

  async credentialFor<V extends Vendor>(orgId: OrgId, vendor: V): Promise<CredentialOf<V>> {
    const row = this.#rowOf(orgId, vendor);
    if (row !== undefined) {
      // The breaker is read only for a valid credential, as W1-CRED does: a half-open breaker lets a
      // set number of callers through, and a credential that can't be used must not take one.
      const usable = row.status === 'valid' && !(await this.#accountOpen(row.id));
      const latest = row.versions.at(-1);
      if (usable && latest !== undefined && isCredentialOf(latest, vendor)) return copyCredential(latest);
      if (!usable && CARRIER_VENDORS.includes(vendor)) {
        const reason = row.status === 'valid' ? 'account_open' : row.status;
        throw new OwnCarrierUnavailableError({ orgId, vendor, credentialId: row.id, reason });
      }
    }
    const fallback = this.#defaults.get(vendor);
    if (fallback === undefined || !isCredentialOf(fallback, vendor))
      throw new Error(`no default credential for ${vendor}`);
    return copyCredential(fallback);
  }

  async byRouteToken(vendor: Vendor, routeToken: string): Promise<Credential | null> {
    for (const row of this.#rows.values()) {
      const latest = row.versions.at(-1);
      if (row.vendor === vendor && row.routeToken === routeToken && latest !== undefined) return copyCredential(latest);
    }
    const fallback = this.#defaults.get(vendor);
    return fallback !== undefined && fallback.routeToken === routeToken ? copyCredential(fallback) : null;
  }

  async byId(id: CredentialId | DefaultCredentialId, version?: number): Promise<Credential | null> {
    const fallback = [...this.#defaults.values()].find((credential) => credential.id === id);
    if (fallback !== undefined) {
      return version === undefined || version === fallback.version ? copyCredential(fallback) : null;
    }
    const row = this.#rows.get(id);
    if (row === undefined) return null;
    const found = version === undefined ? row.versions.at(-1) : row.versions[version - 1];
    return found === undefined || (version !== undefined && found.version !== version) ? null : copyCredential(found);
  }

  async reportFailure(id: CredentialId, kind: 'auth' | 'quota', reason: string, version?: number): Promise<void> {
    const row = this.#rows.get(id);
    if (row === undefined) return;
    // A refusal of a version the owner has replaced since says nothing about the latest (Q248).
    if (version !== undefined && version !== row.versions.length) return;
    if (kind === 'auth') {
      if (row.status === 'invalid') return;
      row.status = 'invalid';
    }
    this.#alerts.push({ credentialId: row.id, orgId: row.orgId, vendor: row.vendor, kind, reason, at: this.#now() });
  }

  /**
   * Test control: saves the organization's credential at the vendor (7.5), with status `valid` unless
   * `options.status` says otherwise; an OpenAI credential without its webhook secret is `unverified`,
   * and asking for `valid` throws (7.5 "Webhooks"; Q5). A credential the organization already has at
   * that vendor gets a new version, with the same ID and route token. Returns the version saved.
   */
  save(seed: OrgCredentialSeed, options: { status?: CredentialStatus } = {}): Credential {
    const awaitingSecret = seed.vendor === 'openai' && seed.webhookSecret === null;
    if (awaitingSecret && options.status === 'valid') throw new Error(UNVERIFIED_UNTIL_WEBHOOK_SECRET);
    let row = this.#rowOf(seed.orgId, seed.vendor);
    if (row === undefined) {
      this.#count += 1;
      row = {
        id: `cred_${this.#count}`,
        orgId: seed.orgId,
        vendor: seed.vendor,
        routeToken: `rt_${this.#count}`,
        status: 'valid',
        versions: [],
      };
      this.#rows.set(row.id, row);
    }
    const credential = credentialFromSeed(seed, {
      id: row.id,
      source: 'org',
      orgId: row.orgId,
      routeToken: row.routeToken,
      version: row.versions.length + 1,
    });
    row.versions.push(credential);
    row.status = options.status ?? (awaitingSecret ? 'unverified' : 'valid');
    return copyCredential(credential);
  }

  /**
   * Test control: sets the credential's status, as validation and the daily re-check do (7.5). Throws
   * for `valid` on an OpenAI credential whose latest version has no webhook secret (7.5 "Webhooks"; Q5).
   */
  setStatus(id: CredentialId, status: CredentialStatus): void {
    const row = this.#rows.get(id);
    if (row === undefined) throw new Error(`no credential ${id}`);
    const latest = row.versions.at(-1);
    if (status === 'valid' && latest?.vendor === 'openai' && latest.webhookSecret === null) {
      throw new Error(UNVERIFIED_UNTIL_WEBHOOK_SECRET);
    }
    row.status = status;
  }

  /** Test control: the credential's status, or null when there is no such credential. */
  status(id: CredentialId): CredentialStatus | null {
    return this.#rows.get(id)?.status ?? null;
  }

  /**
   * Test control: forces the breaker on the credential's account open, or stops forcing it, on top
   * of the `breakers` option (7.3).
   */
  setBreakerOpen(credentialId: CredentialId, open: boolean): void {
    if (open) this.#forcedOpen.add(credentialId);
    else this.#forcedOpen.delete(credentialId);
  }

  /**
   * Test control: removes the credential with all its versions (`DELETE /v1/credentials/{vendor}`,
   * 10.4): the organization is back on the default, and `byId` and `byRouteToken` no longer find it.
   */
  remove(id: CredentialId): void {
    this.#rows.delete(id);
  }

  /** Test control: the alerts raised for owners and the operator, oldest first (7.5 "On failure"). */
  alerts(): CredentialFailureAlert[] {
    return this.#alerts.map((alert) => ({ ...alert, at: new Date(alert.at) }));
  }

  /** Test control: the operator's default credential for the vendor (7.5). */
  defaultCredential<V extends Vendor>(vendor: V): CredentialOf<V> {
    const fallback = this.#defaults.get(vendor);
    if (fallback === undefined || !isCredentialOf(fallback, vendor))
      throw new Error(`no default credential for ${vendor}`);
    return copyCredential(fallback);
  }

  #rowOf(orgId: OrgId, vendor: Vendor): CredentialRow | undefined {
    for (const row of this.#rows.values()) if (row.orgId === orgId && row.vendor === vendor) return row;
    return undefined;
  }

  async #accountOpen(id: CredentialId): Promise<boolean> {
    if (this.#forcedOpen.has(id)) return true;
    return this.#breakers === undefined ? false : this.#breakers.orgAccountOpen(id);
  }
}

type CredentialMeta = Pick<Credential, 'id' | 'source' | 'orgId' | 'routeToken' | 'version'>;

function credentialFromSeed(seed: OrgCredentialSeed, meta: CredentialMeta): Credential {
  switch (seed.vendor) {
    case 'openai':
      return {
        ...meta,
        vendor: 'openai',
        projectId: seed.projectId,
        apiKey: new Secret(seed.apiKey),
        webhookSecret: seed.webhookSecret === null ? null : new Secret(seed.webhookSecret),
      };
    case 'twilio':
      return {
        ...meta,
        vendor: 'twilio',
        accountSid: seed.accountSid,
        apiKeySid: seed.apiKeySid,
        apiKeySecret: new Secret(seed.apiKeySecret),
        authToken: new Secret(seed.authToken),
      };
    default:
      return {
        ...meta,
        vendor: seed.vendor,
        apiKey: new Secret(seed.apiKey),
        webhookSecret: seed.webhookSecret === null ? null : new Secret(seed.webhookSecret),
      };
  }
}

/** The operator's fake default for the vendor (7.5 "Default credential"): obviously fake values. */
function defaultCredentialOf(vendor: Vendor): Credential {
  const meta: CredentialMeta = {
    id: `env:${vendor}`,
    source: 'default',
    orgId: null,
    routeToken: `rt_env_${vendor}`,
    version: 1,
  };
  switch (vendor) {
    case 'openai':
      return credentialFromSeed(
        {
          orgId: '',
          vendor,
          projectId: 'proj_fake_env',
          apiKey: 'fake-openai-env-key',
          webhookSecret: 'fake-openai-env-webhook-secret',
        },
        meta,
      );
    case 'twilio':
      return credentialFromSeed(
        {
          orgId: '',
          vendor,
          accountSid: 'AC-fake-env',
          apiKeySid: 'SK-fake-env',
          apiKeySecret: 'fake-twilio-env-key-secret',
          authToken: 'fake-twilio-env-auth-token',
        },
        meta,
      );
    default:
      return credentialFromSeed(
        { orgId: '', vendor, apiKey: `fake-${vendor}-env-key`, webhookSecret: `fake-${vendor}-env-webhook-secret` },
        meta,
      );
  }
}

function isCredentialOf<V extends Vendor>(credential: Credential, vendor: V): credential is CredentialOf<V> {
  return credential.vendor === vendor;
}

/** A shallow copy: the Secrets are shared, because they never change. */
function copyCredential<C extends Credential>(credential: C): C {
  return { ...credential };
}
