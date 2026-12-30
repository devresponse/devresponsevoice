// Organization credentials (design 7.5, 12; contracts Q5, Q73, Q202): the contracts'
// CredentialResolver, and the saves, checks and removals behind /v1/credentials and
// /v1/ops/credentials.
//
// - Storage: one row per version, envelope-encrypted (envelope.ts). Unwrapped data keys are cached in
//   process memory by row, so KMS is not on the call path once a row has been read.
// - Resolution: the organization's current version when it is `valid` and the breaker on its own
//   account is closed (BreakerState, 7.3), otherwise the operator's default; for a phone carrier,
//   OwnCarrierUnavailableError instead of the default (Q202).
// - Cache: which version is current, and its status, per organization and vendor, for
//   ORG_CREDENTIALS.CACHE_TTL_MS. Every change sends `NOTIFY credentials_changed` with the
//   organization's ID in the same transaction; each process's listener (changes.ts) clears that
//   organization's entries, and this process clears them at once.

import type { AdapterLookup } from '@devresponse/voice-contracts';
import {
  type BreakerState,
  CARRIER_VENDORS,
  type Credential,
  type CredentialForOptions,
  type CredentialId,
  type CredentialOf,
  type CredentialResolver,
  type CredentialStatus,
  CredentialStatusSchema,
  type DefaultCredentialId,
  DomainError,
  type EventSink,
  type KeyWrapper,
  ORG_CREDENTIALS,
  type OrgId,
  type OrgTransaction,
  OwnCarrierUnavailableError,
  type Vendor,
  VendorSchema,
} from '@devresponse/voice-contracts';
import { type Logger, newId } from '@devresponse/voice-core';
import { type AnyTransaction, emit, type VoiceDatabase, withOrg, withPlatform } from '@devresponse/voice-db';
import { type Kysely, type Selectable, sql, type Transaction } from 'kysely';
import { type CredentialAlert, type QueueOwnerNotice, queueSafely, REASON_MAX, raiseAlert } from './alerts.ts';
import {
  awaitsWebhookSecret,
  type CredentialInput,
  credentialFrom,
  type RowIdentity,
  rowValues,
  shownSecret,
} from './codec.ts';
import { DEFAULT_VERSION, type DefaultCredentials, isDefaultId } from './defaults.ts';
import { type AesKey, fieldLabel, importDataKey, newRowKey, open, seal, wrapContext } from './envelope.ts';
import { type CredentialDatabase, type CredentialsTable, scoped } from './tables.ts';
import { type CheckOutcome, checkCredential } from './validation.ts';

/** The NOTIFY channel every process listens on (7.5 "Cache"). */
export const CREDENTIALS_CHANGED_CHANNEL = 'credentials_changed';

/**
 * The ops module's internal event for every change of an organization's credential (ops.outbox):
 * `change` is `saved` (a new version), `status` (checked or refused) or `removed`. It carries no
 * secret and no public field.
 */
export const CREDENTIAL_UPDATED_EVENT = 'ops.credential.updated.v1';

/** How many unwrapped data keys a process keeps. */
const DATA_KEY_CACHE_MAX = 10_000;

type Row = Selectable<CredentialsTable>;

/** What the API shows of a credential (10.4 `Credential`): never more than the last 4 characters. */
export interface CredentialView {
  vendor: Vendor;
  source: 'org' | 'default';
  status: CredentialStatus;
  public: Record<string, string>;
  secret_last4: string | null;
  checked_at: string | null;
  updated_at: string | null;
}

/** What the operator sees (10.4 `OpsCredential`): status only, never secrets. */
export interface OpsCredentialView {
  id: string;
  org_id: string;
  vendor: Vendor;
  status: CredentialStatus;
  checked_at: string | null;
}

export interface OrgCredentialsOptions {
  /** The Voice database (packages/db `createDatabase`). */
  db: Kysely<VoiceDatabase> | Kysely<unknown>;
  /** Wraps each row's data key: AWS KMS, or the local wrapper outside production (7.5). */
  wrapper: KeyWrapper;
  /** The operator's defaults (defaults.ts). */
  defaults: DefaultCredentials;
  /** Whether the breaker on an organization credential's own account is open (W1-FAIL; 7.3). */
  breakers: BreakerState;
  /** Finds the adapter that checks a vendor's credentials (validation.ts). */
  lookup: AdapterLookup;
  /** `credential.invalid` (10.5): W1-EVT's sink. */
  events: EventSink<OrgTransaction>;
  /** Queues the owners' emails (the `credentials.notify_owners` job). */
  queueOwnerNotice: QueueOwnerNotice;
  /**
   * Queues a re-check of a credential (the `credentials.recheck` job), after a save whose check got no
   * answer. Left out, such a credential waits for the daily re-check.
   */
  queueRecheck?: (orgId: OrgId, credentialId: CredentialId) => Promise<void>;
  /**
   * Whether the organization's tier has its own vendor keys (`own_keys`). Asked at each use of one, so a
   * change of tier applies at once: without it, work runs on the operator's account and its price. A
   * phone carrier's account is used whatever the tier, since the organization's numbers are in it.
   * Default: always.
   */
  mayUseOwnKeys?: (orgId: OrgId) => Promise<boolean>;
  logger: Logger;
  now?: () => Date;
  /** Default ORG_CREDENTIALS.CACHE_TTL_MS. */
  cacheTtlMs?: number;
  /** Sees every alert raised, after the operator's log line (tests read them). */
  onAlert?: (alert: CredentialAlert) => void;
}

/** The current version of one organization's credential at one vendor, as cached. */
interface Current {
  id: CredentialId;
  version: number;
  status: CredentialStatus;
}

/** A check of a credential got no answer from its vendor; the re-check job is retried. */
export class CredentialCheckUnansweredError extends Error {
  constructor(credentialId: string, reason: string) {
    super(`credential ${credentialId} could not be checked: ${reason.slice(0, REASON_MAX)}`);
    this.name = 'CredentialCheckUnansweredError';
  }
}

/** A save's result: the version stored and the status its check gave. */
export interface SaveResult {
  id: CredentialId;
  version: number;
  status: CredentialStatus;
}

export class OrgCredentials implements CredentialResolver {
  readonly #db: Kysely<unknown>;
  readonly #wrapper: KeyWrapper;
  readonly #defaults: DefaultCredentials;
  readonly #breakers: BreakerState;
  readonly #lookup: AdapterLookup;
  readonly #events: EventSink<OrgTransaction>;
  readonly #queue: QueueOwnerNotice;
  readonly #queueRecheck: ((orgId: OrgId, credentialId: CredentialId) => Promise<void>) | undefined;
  readonly #logger: Logger;
  readonly #now: () => Date;
  readonly #ttlMs: number;
  readonly #onAlert: ((alert: CredentialAlert) => void) | undefined;
  readonly #current = new Map<string, { until: number; current: Current | null }>();
  readonly #dataKeys = new Map<string, Promise<AesKey>>();

  readonly #mayUseOwnKeys: (orgId: OrgId) => Promise<boolean>;

  constructor(options: OrgCredentialsOptions) {
    this.#db = options.db as Kysely<unknown>;
    this.#wrapper = options.wrapper;
    this.#defaults = options.defaults;
    this.#breakers = options.breakers;
    this.#lookup = options.lookup;
    this.#events = options.events;
    this.#queue = options.queueOwnerNotice;
    this.#queueRecheck = options.queueRecheck;
    this.#logger = options.logger.child({ component: 'credentials' });
    this.#now = options.now ?? (() => new Date());
    this.#ttlMs = options.cacheTtlMs ?? ORG_CREDENTIALS.CACHE_TTL_MS;
    this.#onAlert = options.onAlert;
    this.#mayUseOwnKeys = options.mayUseOwnKeys ?? (async () => true);
  }

  /** Runs `work` as the ops module in a platform transaction of its own. */
  #platform<T>(work: (db: Transaction<CredentialDatabase>) => Promise<T>): Promise<T> {
    return withPlatform(this.#db, (tx) => scoped(tx, work));
  }

  /** Runs `work` as the ops module in a transaction of the organization's own. */
  #org<T>(orgId: OrgId, work: (db: Transaction<CredentialDatabase>, tx: OrgTransaction) => Promise<T>): Promise<T> {
    return withOrg(this.#db, orgId, (tx) => scoped(tx, (db) => work(db, tx)));
  }

  // CredentialResolver ------------------------------------------------------------------------------

  async credentialFor<V extends Vendor>(
    orgId: OrgId,
    vendor: V,
    options: CredentialForOptions = {},
  ): Promise<CredentialOf<V>> {
    const current = await this.#currentOf(orgId, vendor);
    if (current !== null && (CARRIER_VENDORS.includes(vendor) || (await this.#mayUseOwnKeys(orgId)))) {
      // The breaker is asked only about a valid credential: a half-open breaker lets a set number of
      // callers through, and a credential that can't be used must not take one (7.3). A caller that
      // records no outcome reads it without taking a probe place (`probe: false`; contracts Q272).
      const usable =
        current.status === 'valid' &&
        (options.probe === false
          ? await this.#breakers.orgAccountClosed(current.id)
          : !(await this.#breakers.orgAccountOpen(current.id)));
      if (usable) {
        let credential: Credential | null;
        try {
          credential = await this.byId(current.id, current.version);
        } catch (error) {
          // A verified key that fails to load (KMS down, a damaged row) gets the default (7.5
          // "Resolution"); a phone carrier's never does, so its work waits (Q202). Not a
          // VendorError, so the carrier's breakers don't count it.
          this.#logger.error('credential could not be read', {
            alert: 'credential',
            credential_id: current.id,
            org_id: orgId,
            vendor,
            error: error instanceof Error ? error.message : String(error),
          });
          if (CARRIER_VENDORS.includes(vendor)) {
            // Its work waits, as for the other reasons (contracts Q247; QUESTIONS.md Q18).
            throw new OwnCarrierUnavailableError({ orgId, vendor, credentialId: current.id, reason: 'unreadable' });
          }
          return this.#default(vendor);
        }
        if (credential !== null && credential.vendor === vendor) return credential as CredentialOf<V>;
        // Removed or superseded since it was cached: read again once.
        this.#forget(orgId);
        return this.credentialFor(orgId, vendor, options);
      }
      if (CARRIER_VENDORS.includes(vendor)) {
        const reason = current.status === 'valid' ? 'account_open' : current.status;
        throw new OwnCarrierUnavailableError({ orgId, vendor, credentialId: current.id, reason });
      }
    }
    return this.#default(vendor);
  }

  async byRouteToken(vendor: Vendor, routeToken: string): Promise<Credential | null> {
    const fallback = this.#defaults[vendor];
    if (fallback !== undefined && fallback.routeToken === routeToken) return { ...fallback };
    const row = await this.#platform((db) =>
      db
        .selectFrom('ops.credentials')
        .selectAll()
        .where('route_token', '=', routeToken)
        .where('vendor', '=', vendor)
        .where('superseded_at', 'is', null)
        .where('removed_at', 'is', null)
        .executeTakeFirst(),
    );
    return row === undefined ? null : this.#decode(row);
  }

  async byId(id: CredentialId | DefaultCredentialId, version?: number): Promise<Credential | null> {
    if (isDefaultId(id)) {
      const vendor = VendorSchema.safeParse(id.slice('env:'.length));
      const fallback = vendor.success ? this.#defaults[vendor.data] : undefined;
      if (fallback === undefined) return null;
      return version === undefined || version === DEFAULT_VERSION ? { ...fallback } : null;
    }
    if (version !== undefined && (!Number.isInteger(version) || version < 1)) return null;
    const row = await this.#platform((db) => {
      let query = db.selectFrom('ops.credentials').selectAll().where('id', '=', id).where('removed_at', 'is', null);
      query = version === undefined ? query.orderBy('version', 'desc').limit(1) : query.where('version', '=', version);
      return query.executeTakeFirst();
    });
    return row === undefined ? null : this.#decode(row);
  }

  async reportFailure(id: CredentialId, kind: 'auth' | 'quota', reason: string, version?: number): Promise<void> {
    if (isDefaultId(id)) return; // the platform's breakers and probes watch the operator's keys (Q74)
    const row = await this.#currentRow(id);
    if (row === null) return;
    // A refusal of a version the owner has replaced since says nothing about the current one
    // (contracts Q248; QUESTIONS.md Q17).
    if (version !== undefined && version !== row.version) return;
    const vendor = row.vendor as Vendor;
    if (kind === 'auth') {
      const turned = await this.#markInvalid(row.org_id, id);
      if (turned) await this.#alert({ credentialId: id, orgId: row.org_id, vendor, kind, reason });
    } else {
      // Quota: it stays valid; the breaker the same failure opened moves work meanwhile (Q6).
      await this.#alert({ credentialId: id, orgId: row.org_id, vendor, kind, reason });
    }
  }

  // Saves, checks and removals (/v1/credentials, /v1/ops/credentials) ------------------------------------

  /**
   * Saves a new version of the organization's credential at the vendor (7.5): encrypted, `unverified`
   * until its vendor accepts it, which is checked at once. An OpenAI credential without its webhook
   * secret stays `unverified` (7.5 "Webhooks"; Q5). The owners are emailed (7.5 "Access").
   */
  async save(input: CredentialInput): Promise<SaveResult> {
    const values = rowValues(input);
    const saved = await this.#org(input.orgId, async (db, tx) => {
      const previous = await db
        .selectFrom('ops.credentials')
        .selectAll()
        .where('org_id', '=', input.orgId)
        .where('vendor', '=', input.vendor)
        .where('superseded_at', 'is', null)
        .where('removed_at', 'is', null)
        .forUpdate()
        .executeTakeFirst();
      const id = previous?.id ?? newId('credential');
      const version = (previous?.version ?? 0) + 1;
      const routeToken = previous?.route_token ?? newRouteToken();
      let webhookSecret = values.webhookSecret;
      if (webhookSecret === undefined) {
        webhookSecret = previous === undefined ? null : await this.#openWebhookSecret(previous);
      }
      const { dataKey, wrapped } = await newRowKey(this.#wrapper, {
        orgId: input.orgId,
        credentialId: id,
        version,
        vendor: input.vendor,
      });
      const key = await importDataKey(dataKey);
      dataKey.fill(0);
      const secretCiphertext = await seal(key, fieldLabel(id, version, 'secret'), JSON.stringify(values.secrets));
      const webhookCiphertext =
        webhookSecret === null ? null : await seal(key, fieldLabel(id, version, 'webhook'), webhookSecret);
      const now = this.#now();
      if (previous !== undefined) {
        await db
          .updateTable('ops.credentials')
          .set({ superseded_at: now })
          .where('id', '=', previous.id)
          .where('version', '=', previous.version)
          .execute();
      }
      try {
        await db
          .insertInto('ops.credentials')
          .values({
            id,
            version,
            org_id: input.orgId,
            vendor: input.vendor,
            public_fields: JSON.stringify(values.publicFields),
            secret_ciphertext: secretCiphertext,
            wrapped_data_key: wrapped.ciphertext,
            key_ref: wrapped.keyId,
            webhook_secret_ciphertext: webhookCiphertext,
            route_token: routeToken,
            status: 'unverified',
            event_version: previous === undefined ? 1 : Number(previous.event_version) + 1,
          })
          .execute();
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new DomainError('conflict', 'Another save of this credential happened at the same time. Try again.', {
            cause: error,
          });
        }
        throw error;
      }
      await notifyChanged(db, input.orgId);
      await credentialUpdated(tx, {
        id,
        version,
        eventVersion: previous === undefined ? 1 : Number(previous.event_version) + 1,
        vendor: input.vendor,
        status: 'unverified',
        change: 'saved',
      });
      return { id, version, key };
    });
    // Remembered only once committed: a save that failed after wrapping leaves no key behind (review item 5).
    this.#rememberKey(saved.id, saved.version, saved.key);
    this.#forget(input.orgId);
    const credential = await this.byId(saved.id, saved.version);
    if (credential === null) throw new Error(`credential ${saved.id} version ${saved.version} vanished after its save`);
    const outcome = await checkCredential(this.#lookup, credential);
    // A refusal on save is answered to whoever saved it: no alert, no `credential.invalid` (Q5).
    const status = await this.#applyCheck(credential, outcome, { alertOnRefusal: false });
    if (outcome.result === 'unchecked') await this.#recheckLater(input.orgId, saved.id);
    await queueSafely(
      { logger: this.#logger, queue: this.#queue },
      { orgId: input.orgId, credentialId: saved.id, notice: 'saved' },
    );
    return { id: saved.id, version: saved.version, status: status ?? 'unverified' };
  }

  /**
   * Checks the credential's current version with its vendor now (7.5 "Validation"): the daily
   * re-check, the re-check after a failure, `POST …/verify` and the operator's `…/recheck`. A refusal
   * makes it `invalid`, raising `credential.invalid` and an alert when it wasn't already. Resolves to
   * the status after the check, or null when there is no such current credential. With
   * `requireAnswer` (the re-check job), a check that got no answer throws
   * CredentialCheckUnansweredError, so the job is retried.
   */
  async recheck(id: CredentialId, options: { requireAnswer?: boolean } = {}): Promise<CredentialStatus | null> {
    const row = await this.#currentRow(id);
    if (row === null) return null;
    const credential = await this.#decode(row);
    const outcome = await checkCredential(this.#lookup, credential);
    const status = await this.#applyCheck(credential, outcome, { alertOnRefusal: true });
    if (outcome.result === 'unchecked' && options.requireAnswer === true && status !== null) {
      throw new CredentialCheckUnansweredError(id, outcome.reason);
    }
    return status;
  }

  /**
   * Tells the owners that the breaker on their own carrier account opened (7.5 "also when the
   * account's breaker opens"; contracts Q202; QUESTIONS.md Q12): their texts and outbound calls wait.
   * The integrator forwards W1-FAIL's `alerts.breakerOpened` here. Logs for the operator, and queues
   * the `carrier_waiting` email, at most once a day per credential. Ignores the operator's defaults,
   * other vendors and a credential that is no longer current. Never throws.
   */
  async carrierWaiting(id: CredentialId | DefaultCredentialId, reason: string): Promise<void> {
    if (isDefaultId(id)) return;
    let row: Row | null;
    try {
      row = await this.#currentRow(id);
    } catch (error) {
      this.#logger.error('could not read the credential whose carrier breaker opened', {
        alert: 'credential',
        credential_id: id,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    if (row === null) return;
    const vendor = VendorSchema.parse(row.vendor);
    if (!CARRIER_VENDORS.includes(vendor)) return;
    this.#logger.error("organization's own carrier account is not answering", {
      alert: 'credential',
      credential_id: id,
      org_id: row.org_id,
      vendor,
      reason: reason.slice(0, REASON_MAX),
    });
    await queueSafely(
      { logger: this.#logger, queue: this.#queue },
      { orgId: row.org_id, credentialId: id as CredentialId, notice: 'carrier_waiting' },
    );
  }

  /** Sets the current version's status, as the checks do. `valid` is refused while an OpenAI credential awaits its webhook secret (Q5). */
  async setStatus(id: CredentialId, status: CredentialStatus): Promise<void> {
    const row = await this.#currentRow(id);
    if (row === null) throw new DomainError('not_found', `No credential ${id}.`);
    if (status === 'valid' && row.vendor === 'openai' && row.webhook_secret_ciphertext === null) {
      throw new DomainError('conflict', 'An OpenAI credential stays unverified until its webhook secret is saved.');
    }
    await this.#writeStatus(row.org_id, id, row.version, status, null, { event: true });
  }

  /**
   * A credential and its status, for work that names its account by ID (the termination rotation,
   * rotation.ts): the operator's defaults are always `valid`. Null when there is no such credential.
   */
  async account(
    id: CredentialId | DefaultCredentialId,
  ): Promise<{ credential: Credential; status: CredentialStatus } | null> {
    const credential = await this.byId(id);
    if (credential === null) return null;
    if (isDefaultId(id)) return { credential, status: 'valid' };
    const status = await this.status(id as CredentialId);
    return status === null ? null : { credential, status };
  }

  /** The current version's status, or null when there is none. */
  async status(id: CredentialId): Promise<CredentialStatus | null> {
    const row = await this.#currentRow(id);
    return row === null ? null : CredentialStatusSchema.parse(row.status);
  }

  /**
   * Removes the organization's credential at the vendor with every version
   * (`DELETE /v1/credentials/{vendor}`): it is back on the default, and nothing finds the credential
   * any more (Q73). The owners are emailed. Resolves to whether there was one.
   */
  async remove(orgId: OrgId, vendor: Vendor): Promise<boolean> {
    const removed = await this.#org(orgId, async (db, tx) => {
      const rows = await db
        .updateTable('ops.credentials')
        .set({ removed_at: this.#now(), event_version: sql`event_version + 1` })
        .where('org_id', '=', orgId)
        .where('vendor', '=', vendor)
        .where('removed_at', 'is', null)
        .returning(['id', 'version', 'status', 'superseded_at', 'event_version'])
        .execute();
      if (rows.length > 0) await notifyChanged(db, orgId);
      const current = rows.find((row) => row.superseded_at === null) ?? rows[0];
      if (current !== undefined) {
        await credentialUpdated(tx, {
          id: current.id,
          version: current.version,
          eventVersion: Number(current.event_version),
          vendor,
          status: CredentialStatusSchema.parse(current.status),
          change: 'removed',
        });
      }
      return current?.id ?? null;
    });
    this.#forget(orgId);
    if (removed === null) return false;
    await queueSafely(
      { logger: this.#logger, queue: this.#queue },
      { orgId, credentialId: removed, notice: 'removed' },
    );
    return true;
  }

  /** Removes the credential with this ID, with every version (the contract driver's `remove`). */
  async removeById(id: CredentialId): Promise<boolean> {
    const row = await this.#currentRow(id);
    return row === null ? false : this.remove(row.org_id, row.vendor as Vendor);
  }

  /** The organization's current credential at the vendor, or null. */
  async currentId(orgId: OrgId, vendor: Vendor): Promise<CredentialId | null> {
    return (await this.#currentOf(orgId, vendor))?.id ?? null;
  }

  /**
   * What `GET /v1/credentials` shows: OpenAI and Twilio always, with the organization's own key or
   * the default, and any other vendor where the organization has its own.
   */
  async list(orgId: OrgId): Promise<CredentialView[]> {
    const rows = await this.#org(orgId, (db) =>
      db
        .selectFrom('ops.credentials')
        .selectAll()
        .where('superseded_at', 'is', null)
        .where('removed_at', 'is', null)
        .execute(),
    );
    const views: CredentialView[] = [];
    for (const vendor of ['openai', 'twilio'] as const) {
      const row = rows.find((r) => r.vendor === vendor);
      views.push(row === undefined ? defaultView(vendor) : await this.#view(row));
    }
    for (const row of rows) if (row.vendor !== 'openai' && row.vendor !== 'twilio') views.push(await this.#view(row));
    return views;
  }

  /** The API view of the organization's credential at the vendor, or the default's. */
  async view(orgId: OrgId, vendor: Vendor): Promise<CredentialView> {
    return (await this.list(orgId)).find((view) => view.vendor === vendor) ?? defaultView(vendor);
  }

  /** `GET /v1/ops/credentials`: current versions across organizations, by ID, optionally of one status. */
  async listOps(options: { status?: CredentialStatus; limit: number; after?: string }): Promise<{
    items: OpsCredentialView[];
    next: string | null;
  }> {
    const rows = await this.#platform((db) => {
      let query = db
        .selectFrom('ops.credentials')
        .select(['id', 'org_id', 'vendor', 'status', 'validated_at'])
        .where('superseded_at', 'is', null)
        .where('removed_at', 'is', null);
      if (options.status !== undefined) query = query.where('status', '=', options.status);
      if (options.after !== undefined) query = query.where('id', '>', options.after);
      return query
        .orderBy('id')
        .limit(options.limit + 1)
        .execute();
    });
    const page = rows.slice(0, options.limit);
    return {
      items: page.map((row) => ({
        id: row.id,
        org_id: row.org_id,
        vendor: row.vendor as Vendor,
        status: CredentialStatusSchema.parse(row.status),
        checked_at: row.validated_at?.toISOString() ?? null,
      })),
      next: rows.length > options.limit ? (page.at(-1)?.id ?? null) : null,
    };
  }

  /** The operator's view of one current credential, or null. */
  async opsView(id: CredentialId): Promise<OpsCredentialView | null> {
    const row = await this.#currentRow(id);
    if (row === null) return null;
    return {
      id: row.id,
      org_id: row.org_id,
      vendor: row.vendor as Vendor,
      status: CredentialStatusSchema.parse(row.status),
      checked_at: row.validated_at?.toISOString() ?? null,
    };
  }

  /** The IDs of every current credential, for the daily re-check (jobs.ts). */
  async currentIds(): Promise<Array<{ id: CredentialId; orgId: OrgId }>> {
    const rows = await this.#platform((db) =>
      db
        .selectFrom('ops.credentials')
        .select(['id', 'org_id'])
        .where('superseded_at', 'is', null)
        .where('removed_at', 'is', null)
        .orderBy('id')
        .execute(),
    );
    return rows.map((row) => ({ id: row.id, orgId: row.org_id }));
  }

  /**
   * Clears what this process cached about the organization, or about every organization when null:
   * the listener calls it for each `NOTIFY credentials_changed`, and with null whenever it may have
   * missed some (changes.ts).
   */
  invalidate(orgId: OrgId | null): void {
    if (orgId === null) this.#current.clear();
    else this.#forget(orgId);
  }

  // Internals -------------------------------------------------------------------------------------

  #default<V extends Vendor>(vendor: V): CredentialOf<V> {
    const fallback = this.#defaults[vendor];
    if (fallback === undefined) {
      throw new Error(`No default credential for ${vendor}: set its variables (modules/ops/credentials/src/env.ts)`);
    }
    return { ...fallback } as CredentialOf<V>;
  }

  async #currentOf(orgId: OrgId, vendor: Vendor): Promise<Current | null> {
    const key = cacheKey(orgId, vendor);
    const now = this.#now().getTime();
    const cached = this.#current.get(key);
    if (cached !== undefined && cached.until > now) return cached.current;
    const row = await this.#org(orgId, (db) =>
      db
        .selectFrom('ops.credentials')
        .select(['id', 'version', 'status'])
        .where('org_id', '=', orgId)
        .where('vendor', '=', vendor)
        .where('superseded_at', 'is', null)
        .where('removed_at', 'is', null)
        .executeTakeFirst(),
    );
    const current =
      row === undefined ? null : { id: row.id, version: row.version, status: CredentialStatusSchema.parse(row.status) };
    this.#current.set(key, { until: now + this.#ttlMs, current });
    return current;
  }

  #forget(orgId: OrgId): void {
    const prefix = cacheKey(orgId, '');
    for (const key of this.#current.keys()) if (key.startsWith(prefix)) this.#current.delete(key);
  }

  async #currentRow(id: CredentialId): Promise<Row | null> {
    if (isDefaultId(id)) return null;
    const row = await this.#platform((db) =>
      db
        .selectFrom('ops.credentials')
        .selectAll()
        .where('id', '=', id)
        .where('superseded_at', 'is', null)
        .where('removed_at', 'is', null)
        .executeTakeFirst(),
    );
    return row ?? null;
  }

  async #dataKey(row: Row): Promise<AesKey> {
    const key = keyOf(row.id, row.version);
    let found = this.#dataKeys.get(key);
    if (found === undefined) {
      found = this.#wrapper
        .unwrap(
          { keyId: row.key_ref, ciphertext: new Uint8Array(row.wrapped_data_key) },
          wrapContext({ orgId: row.org_id, credentialId: row.id, version: row.version, vendor: row.vendor }),
        )
        .then(async (dataKey) => {
          const imported = await importDataKey(dataKey);
          dataKey.fill(0);
          return imported;
        });
      this.#dataKeys.set(key, found);
      this.#trimKeys();
      // A failed unwrap isn't kept: the next read tries again.
      found.catch(() => this.#dataKeys.delete(key));
    }
    return found;
  }

  #rememberKey(id: string, version: number, key: AesKey): void {
    this.#dataKeys.set(keyOf(id, version), Promise.resolve(key));
    this.#trimKeys();
  }

  #trimKeys(): void {
    while (this.#dataKeys.size > DATA_KEY_CACHE_MAX) {
      const oldest = this.#dataKeys.keys().next().value;
      if (oldest === undefined) break;
      this.#dataKeys.delete(oldest);
    }
  }

  /**
   * Decrypts a row. A cached data key that no longer opens it (one remembered from a save that
   * failed and was redone with the same ID and version elsewhere) is dropped and the row's own key
   * unwrapped once more (review item 5).
   */
  async #decode(row: Row): Promise<Credential> {
    try {
      return await this.#decodeWith(row);
    } catch (error) {
      if (!this.#dataKeys.delete(keyOf(row.id, row.version))) throw error;
      return this.#decodeWith(row);
    }
  }

  async #decodeWith(row: Row): Promise<Credential> {
    const key = await this.#dataKey(row);
    const secrets = JSON.parse(
      await open(key, fieldLabel(row.id, row.version, 'secret'), new Uint8Array(row.secret_ciphertext)),
    ) as Record<string, string>;
    const webhook =
      row.webhook_secret_ciphertext === null
        ? null
        : await open(key, fieldLabel(row.id, row.version, 'webhook'), new Uint8Array(row.webhook_secret_ciphertext));
    const identity: RowIdentity = {
      id: row.id,
      version: row.version,
      orgId: row.org_id,
      vendor: VendorSchema.parse(row.vendor),
      routeToken: row.route_token,
    };
    return credentialFrom(identity, row.public_fields, secrets, webhook);
  }

  async #openWebhookSecret(row: Row): Promise<string | null> {
    if (row.webhook_secret_ciphertext === null) return null;
    const key = await this.#dataKey(row);
    return open(key, fieldLabel(row.id, row.version, 'webhook'), new Uint8Array(row.webhook_secret_ciphertext));
  }

  async #view(row: Row): Promise<CredentialView> {
    const credential = await this.#decode(row);
    const shown: Record<string, string> = { ...row.public_fields, route_token: row.route_token };
    if (credential.vendor !== 'twilio') shown.webhook_secret = credential.webhookSecret === null ? 'missing' : 'set';
    return {
      vendor: credential.vendor,
      source: 'org',
      status: CredentialStatusSchema.parse(row.status),
      public: shown,
      secret_last4: shownSecret(credential).last4.slice(-ORG_CREDENTIALS.VISIBLE_SUFFIX_CHARS),
      checked_at: row.validated_at?.toISOString() ?? null,
      updated_at: row.created_at.toISOString(),
    };
  }

  /**
   * Applies a check's outcome to the version checked, while it is still current: `valid` (or
   * `unverified` while an OpenAI credential awaits its webhook secret), `invalid` on a refusal, and
   * nothing when the check got no answer. Resolves to the status after it, or null when the version
   * is no longer current.
   */
  async #applyCheck(
    credential: Credential,
    outcome: CheckOutcome,
    options: { alertOnRefusal: boolean },
  ): Promise<CredentialStatus | null> {
    const id = credential.id as CredentialId;
    const orgId = credential.orgId;
    if (orgId === null) return null;
    if (outcome.result === 'unchecked') {
      this.#logger.warn('credential check got no answer', {
        credential_id: id,
        org_id: orgId,
        vendor: credential.vendor,
        reason: outcome.reason.slice(0, REASON_MAX),
      });
      const row = await this.#currentRow(id);
      return row === null || row.version !== credential.version ? null : CredentialStatusSchema.parse(row.status);
    }
    const status: CredentialStatus =
      outcome.result === 'refused' ? 'invalid' : awaitsWebhookSecret(credential) ? 'unverified' : 'valid';
    const before = await this.#writeStatus(orgId, id, credential.version, status, this.#now(), {
      event: options.alertOnRefusal,
    });
    if (before === null) return null;
    if (status === 'invalid' && before !== 'invalid' && options.alertOnRefusal && outcome.result === 'refused') {
      await this.#alert({ credentialId: id, orgId, vendor: credential.vendor, kind: 'auth', reason: outcome.reason });
    }
    return status;
  }

  /**
   * Writes the status of one version while it is current; with `event`, raises `credential.invalid`
   * in the same transaction when it turns invalid (never for a key refused on its save: Q5). Resolves
   * to the status before, or null when not current.
   */
  async #writeStatus(
    orgId: OrgId,
    id: CredentialId,
    version: number,
    status: CredentialStatus,
    checkedAt: Date | null,
    options: { event: boolean },
  ): Promise<CredentialStatus | null> {
    const before = await this.#org(orgId, async (db, tx) => {
      const row = await db
        .selectFrom('ops.credentials')
        .select(['status', 'vendor'])
        .where('id', '=', id)
        .where('version', '=', version)
        .where('superseded_at', 'is', null)
        .where('removed_at', 'is', null)
        .forUpdate()
        .executeTakeFirst();
      if (row === undefined) return null;
      const changed = status !== row.status;
      const { event_version } = await db
        .updateTable('ops.credentials')
        .set({
          status,
          ...(checkedAt === null ? {} : { validated_at: checkedAt }),
          ...(changed ? { event_version: sql`event_version + 1` } : {}),
        })
        .where('id', '=', id)
        .where('version', '=', version)
        .returning('event_version')
        .executeTakeFirstOrThrow();
      if (options.event && status === 'invalid' && row.status !== 'invalid') {
        await this.#events.emit(tx, {
          type: 'credential.invalid',
          data: { credential_id: id, vendor: VendorSchema.parse(row.vendor) },
        });
      }
      if (changed) {
        await notifyChanged(db, orgId);
        await credentialUpdated(tx, {
          id,
          version,
          eventVersion: Number(event_version),
          vendor: VendorSchema.parse(row.vendor),
          status,
          change: 'status',
        });
      }
      return CredentialStatusSchema.parse(row.status);
    });
    this.#forget(orgId);
    return before;
  }

  /** Marks the current version invalid; resolves to whether it turned invalid now. */
  async #markInvalid(orgId: OrgId, id: CredentialId): Promise<boolean> {
    const row = await this.#currentRow(id);
    if (row === null) return false;
    const before = await this.#writeStatus(orgId, id, row.version, 'invalid', null, { event: true });
    return before !== null && before !== 'invalid';
  }

  /** Queues a re-check after a check that got no answer. Never throws. */
  async #recheckLater(orgId: OrgId, id: CredentialId): Promise<void> {
    if (this.#queueRecheck === undefined) return;
    try {
      await this.#queueRecheck(orgId, id);
    } catch (error) {
      this.#logger.error('could not queue a re-check of a credential', {
        alert: 'credential',
        credential_id: id,
        org_id: orgId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async #alert(alert: Omit<CredentialAlert, 'at'>): Promise<void> {
    await raiseAlert(
      { ...alert, reason: alert.reason.slice(0, REASON_MAX), at: this.#now() },
      {
        logger: this.#logger,
        queue: this.#queue,
        ...(this.#onAlert === undefined ? {} : { record: this.#onAlert }),
      },
    );
  }
}

/** Sends `NOTIFY credentials_changed` with the organization's ID, delivered when the transaction commits. */
async function notifyChanged(db: Transaction<CredentialDatabase>, orgId: OrgId): Promise<void> {
  await sql`select pg_notify(${CREDENTIALS_CHANGED_CHANNEL}, ${orgId})`.execute(db);
}

/** Publishes CREDENTIAL_UPDATED_EVENT in the transaction of the change, as the ops module. */
async function credentialUpdated(
  tx: AnyTransaction,
  change: {
    id: CredentialId;
    /** The secret's version (the payload's `version`). */
    version: number;
    /** The aggregate version: the credential's event_version after this change (review item 29). */
    eventVersion: number;
    vendor: Vendor;
    status: CredentialStatus;
    change: 'saved' | 'status' | 'removed';
  },
): Promise<void> {
  await scoped(tx, () =>
    emit(tx, {
      type: CREDENTIAL_UPDATED_EVENT,
      aggregateType: 'credential',
      aggregateId: change.id,
      aggregateVersion: change.eventVersion,
      payload: {
        credential_id: change.id,
        version: change.version,
        vendor: change.vendor,
        status: change.status,
        change: change.change,
      },
    }),
  );
}

function defaultView(vendor: Vendor): CredentialView {
  return {
    vendor,
    source: 'default',
    status: 'valid',
    public: {},
    secret_last4: null,
    checked_at: null,
    updated_at: null,
  };
}

function cacheKey(orgId: string, vendor: string): string {
  return `${orgId}\u0000${vendor}`;
}

function keyOf(id: string, version: number): string {
  return `${id}#${version}`;
}

/** A route token (10.1): 192 random bits, URL-safe. Not a secret: webhooks are verified by signature. */
export function newRouteToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `rt_${btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')}`;
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '23505';
}
