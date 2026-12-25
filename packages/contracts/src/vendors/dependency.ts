// Dependencies, bindings and the adapter lookup (7.2, 7.3, 10.6). Code never names a vendor: it
// asks the lookup for an adapter of a dependency, by the binding or by an ID it read from data.
// `adapterFor` is built by F5, `withFailover` and the breakers by W1-FAIL, the probes by W1-OPS.

import { z } from 'zod';
import type { CredentialId, OrgId } from '../common.ts';
import type { BillingProvider } from './billing-provider.ts';
import type { BlobStore } from './blob-store.ts';
import type { Carrier } from './carrier.ts';
import type { ChatModel } from './chat-model.ts';
import type { Credential } from './credentials.ts';
import type { DocumentExtractor } from './document-extractor.ts';
import type { Embedder } from './embedder.ts';
import type { VendorFailureKind } from './errors.ts';
import type { Mailer } from './mailer.ts';
import type { OutboundRoute } from './outbound-route.ts';
import type { SearchIndex } from './search-index.ts';
import type { TextModel } from './text-model.ts';
import type { VoiceEngine } from './voice-engine.ts';

/**
 * One `vendor_bindings` row each (7.2). Two are named here, because 7.2 lists no name for them
 * (QUESTIONS.md Q1): `document.extraction`, and `carrier.numbers`, the carrier new numbers are bought
 * from, which only an operator switches (7.1 "new numbers by operator"; `MANUAL_ONLY_DEPENDENCIES`).
 * `payments` is switched only by an operator too, and `search.index` moves automatically only back to
 * Postgres (`AUTO_SWITCH_TARGETS`).
 */
export const DEPENDENCIES = [
  'voice.inbound',
  'voice.outbound',
  'carrier',
  'carrier.numbers',
  'outbound.routes',
  'email',
  'llm.jobs',
  'llm.chat',
  'embeddings',
  'search.index',
  'storage',
  'payments',
  'document.extraction',
] as const;
export const DependencySchema = z.enum(DEPENDENCIES);
export type Dependency = z.infer<typeof DependencySchema>;

/**
 * Dependencies whose binding is always `manual`: an automatic switch never moves them (7.1).
 * - `carrier.numbers`: "new numbers by operator". New numbers, with the trunk a new number needs, follow
 *   `carrier.numbers`; `carrier` switches automatically, and `drv ops failover carrier` moves both. A
 *   text follows neither: it goes out through the carrier and the account that hold its number, and
 *   waits while that carrier is down (Yuri, 8 December 2026, review item 65; QUESTIONS.md Q199).
 * - `payments`: 7.1's "Automatic?" column says "Operator". New checkouts move to another provider only
 *   when an operator decides, and Stripe needs our own tax registrations first (14.2).
 */
export const MANUAL_ONLY_DEPENDENCIES: readonly Dependency[] = ['carrier.numbers', 'payments'];

/**
 * Dependencies an automatic switch moves only to the adapters listed (7.1 "Search index": "Back to
 * Postgres: yes. To an external index: operator"). The binding may be `auto`, so a failing external
 * index hands new searches back to Postgres by itself, but a breaker that opens on Postgres never
 * moves them to an external index: that needs a backfill and an operator (QUESTIONS.md Q197).
 */
export const AUTO_SWITCH_TARGETS: { readonly [K in Dependency]?: readonly string[] } = {
  'search.index': ['postgres'],
};

/** Whether an automatic switch may move the dependency's new work to this adapter (7.1; AUTO_SWITCH_TARGETS). */
export function autoSwitchAllowed(dependency: Dependency, to: string): boolean {
  if (MANUAL_ONLY_DEPENDENCIES.includes(dependency)) return false;
  const targets = AUTO_SWITCH_TARGETS[dependency];
  return targets === undefined || targets.includes(to);
}

/**
 * Where an automatic switch away from `from` may go, best first (7.3; QUESTIONS.md Q246): the
 * adapters after `from` in the binding's order, never an earlier one, because switching back is the
 * operator's. A dependency in AUTO_SWITCH_TARGETS goes only to those targets, wherever they stand in
 * the order: a failing external search index hands searches back to Postgres, which is first in 7.1's
 * order (`[postgres, turbopuffer, kosha]`), so "later in the order" would never reach it. Empty for a
 * manual-only dependency. The caller still checks that a candidate is Ready, that its platform
 * breaker is closed, and the capacity check.
 */
export function autoSwitchCandidates(
  binding: { readonly dependency: Dependency; readonly order: readonly string[] },
  from: string,
): string[] {
  const { dependency, order } = binding;
  if (AUTO_SWITCH_TARGETS[dependency] !== undefined) {
    return order.filter((id) => id !== from && autoSwitchAllowed(dependency, id));
  }
  const at = order.indexOf(from);
  if (at < 0) return [];
  return order.slice(at + 1).filter((id) => autoSwitchAllowed(dependency, id));
}

/** The interface each dependency's adapters implement. */
export interface AdapterMap {
  'voice.inbound': VoiceEngine;
  'voice.outbound': VoiceEngine;
  carrier: Carrier;
  'carrier.numbers': Carrier;
  'outbound.routes': OutboundRoute;
  email: Mailer;
  'llm.jobs': TextModel;
  'llm.chat': ChatModel;
  embeddings: Embedder;
  'search.index': SearchIndex;
  storage: BlobStore;
  payments: BillingProvider;
  'document.extraction': DocumentExtractor;
}
export type AdapterOf<K extends Dependency> = AdapterMap[K];
export type Adapter = AdapterMap[Dependency];

/** `coded`: implemented and contract-tested; `ready`: can take traffic; `live`: the active adapter (7.4). */
export const AdapterLevelSchema = z.enum(['coded', 'ready', 'live']);
export type AdapterLevel = z.infer<typeof AdapterLevelSchema>;

export const BindingModeSchema = z.enum(['auto', 'manual']);
export type BindingMode = z.infer<typeof BindingModeSchema>;

/**
 * A `vendor_bindings` row as the process reads it (7.2): camelCase and Date. The ops API's JSON shape
 * (`GET /v1/ops/vendors`, 10.4) is snake_case and belongs to its route.
 */
export const BindingSchema = z
  .strictObject({
    dependency: DependencySchema,
    /** Adapter IDs in priority order, such as `["gpt-live", "ultravox", "elevenlabs"]`. */
    order: z.array(z.string().min(1)).min(1),
    /** Each adapter's level, exactly the adapters in `order` (7.4). */
    levels: z.record(z.string(), AdapterLevelSchema),
    mode: BindingModeSchema,
    /** The adapter new work uses: the only `live` one (7.2; NF-0a "only one vendor per dependency runs live"). */
    active: z.string().min(1),
    switchedAt: z.date().nullable(),
    /** A kit user ID, or `auto` for an automatic switch. */
    switchedBy: z.string().nullable(),
    reason: z.string().nullable(),
  })
  .superRefine((binding, ctx) => {
    if (new Set(binding.order).size !== binding.order.length) {
      ctx.addIssue({ code: 'custom', path: ['order'], message: 'an adapter appears twice in order' });
    }
    if (!binding.order.includes(binding.active)) {
      ctx.addIssue({ code: 'custom', path: ['active'], message: 'the active adapter is not in order' });
    }
    const levelled = Object.keys(binding.levels);
    if (levelled.length !== binding.order.length || !binding.order.every((id) => levelled.includes(id))) {
      ctx.addIssue({ code: 'custom', path: ['levels'], message: 'levels must name exactly the adapters in order' });
    }
    if (binding.levels[binding.active] !== 'live') {
      ctx.addIssue({ code: 'custom', path: ['levels'], message: 'the active adapter must be live' });
    }
    if (Object.entries(binding.levels).some(([id, level]) => level === 'live' && id !== binding.active)) {
      ctx.addIssue({ code: 'custom', path: ['levels'], message: 'only the active adapter is live' });
    }
    if (MANUAL_ONLY_DEPENDENCIES.includes(binding.dependency) && binding.mode !== 'manual') {
      ctx.addIssue({
        code: 'custom',
        path: ['mode'],
        message: `${binding.dependency} is switched only by an operator`,
      });
    }
  });
export type Binding = z.infer<typeof BindingSchema>;

/**
 * Whose credential an adapter's vendor requests use (7.5: "Every request to those vendors uses the
 * credential resolved for that organization at that moment"). It matters to adapters whose vendor
 * holds organization credentials (`vendor` on VoiceEngine, Carrier, TextModel, ChatModel and Embedder: the OpenAI
 * adapters of `llm.jobs` and `embeddings` too, QUESTIONS.md Q17); the others ignore it.
 * - `{ orgId }`: `credentialFor(orgId, vendor)` at each request, so a saved key applies from the next
 *   piece of work (7.5 "Cache"). For new work only.
 * - `{ credential }`: exactly this credential, whatever its status. For work on something that already
 *   started with it: a call's accept, sideband, hang-up, transfer and recording (7.5 "Per call"), a
 *   dialled leg, a trunk in an organization's own account, or a credential being validated.
 * - Absent: the operator's default.
 * Both forms are objects, so an adapter ID or a credential ID passed by mistake doesn't compile
 * (`adapterFor('voice.inbound', call.engine)` is a slip for `adapter(...)`).
 */
export type CredentialBinding = { orgId: OrgId } | { credential: Credential };

/** `adapterFor` (10.6), built by F5. Reads the binding with a 5-second cache (7.2). */
export interface AdapterLookup {
  /** The active adapter of the dependency, for new work. */
  adapterFor<K extends Dependency>(dependency: K, bind?: CredentialBinding): AdapterOf<K>;
  /**
   * A named adapter, active or not, or null when no adapter with that ID is coded. Callers pass an ID
   * read from data, never a literal: the engine a call is on (`calls.engine`; inbound failover is per
   * call at the carrier, 7.1), the carrier that holds a number (7.1), the provider that holds a
   * subscriber (14.2), the store an object may be in (7.1 "reads try both"; 7.7 deletion step 4).
   */
  adapter<K extends Dependency>(dependency: K, id: string, bind?: CredentialBinding): AdapterOf<K> | null;
  /**
   * Every coded adapter of the dependency in the binding's order, with its level: the route list
   * (9.2), probes of each Ready fallback (13.4), `drv ops prepare` (7.3), deleting from every store.
   */
  adapters<K extends Dependency>(
    dependency: K,
    bind?: CredentialBinding,
  ): Array<{ id: string; level: AdapterLevel; adapter: AdapterOf<K> }>;
}

/**
 * The account work ran on (7.3, "breakers per account"): the platform's default, or one organization's
 * own credential at a vendor, such as its own OpenAI project or Twilio account.
 */
export type HealthAccount = { kind: 'default' } | { kind: 'org'; orgId: OrgId; credentialId: CredentialId };

/** The account a credential belongs to. Adapters without organization credentials run on `default`. */
export function healthAccountOf(credential: Pick<Credential, 'source' | 'orgId' | 'id'> | null): HealthAccount {
  if (credential === null || credential.source === 'default' || credential.orgId === null) return { kind: 'default' };
  return { kind: 'org', orgId: credential.orgId, credentialId: credential.id };
}

export interface FailoverOptions<T> {
  /**
   * New work for an organization. On a dependency whose adapters hold organization credentials, W1-FAIL
   * resolves `credentialFor(orgId, adapter.vendor)` for the adapter it picks, runs `fn` on that adapter
   * bound to it, and records the outcome on that credential's account (7.3, 7.5). When it throws
   * OwnCarrierUnavailableError (an organization's own carrier account that can't be used now), the error
   * passes through unchanged: `fn` isn't called, nothing is recorded, nothing falls back to the
   * operator's account, and the caller keeps the work for later (review item 64; QUESTIONS.md Q202).
   */
  orgId?: OrgId;
  /**
   * Reads a failure out of a result that reports one as a value (AnswerResult, PlaceResult,
   * Extraction), so it counts like a thrown VendorError (7.3 "every adapter call records success or
   * failure"). Return null for a success.
   */
  failureOf?: (result: T) => VendorFailureKind | null;
}

/** `withFailover` (10.6), built by W1-FAIL. */
export interface Failover {
  /**
   * Runs `fn` on the active adapter, for new work, and records one health sample. A failure that
   * counts toward the breaker (`countsTowardBreaker`) may move later work to the first Ready adapter
   * an automatic switch may go to (`autoSwitchCandidates`: never on a manual-only dependency, and on
   * `search.index` only back to Postgres, wherever it stands in the order; 7.1, 7.3). Results and
   * errors pass through unchanged. Work already started is never retried on another adapter here:
   * callers decide that.
   *
   * While the breaker on the adapter's platform account is open and the work can't move (the binding
   * is manual, or no Ready adapter can take it), new work is refused with a VendorError `unavailable`
   * naming the adapter, `retryAfterMs` set to the time the breaker stays open, without calling `fn`
   * or recording a sample. Once `BREAKER_RULE.OPEN_MS` has passed, `BREAKER_RULE.PROBES_AFTER_OPEN`
   * call goes through at a time, and its outcome closes the breaker or opens it again. While an
   * organization account's breaker is open, that organization's new work runs on the default
   * account (7.3, 7.5).
   */
  withFailover<K extends Dependency, T>(
    dependency: K,
    fn: (adapter: AdapterOf<K>) => Promise<T>,
    options?: FailoverOptions<T>,
  ): Promise<T>;
}

/** What every HealthSample carries, whatever its outcome. */
export interface HealthSampleBase {
  dependency: Dependency;
  adapter: string;
  account: HealthAccount;
  latencyMs: number;
  /**
   * A synthetic probe call or API check (13.4): it counts as an attempt like any other (7.3). Probes
   * alone never reach BREAKER_RULE.MIN_ATTEMPTS in one window at the rhythm of SYNTHETIC_PROBES, so
   * BREAKER_RULE.FAILED_PROBES_IN_A_ROW failed probes in a row on the platform's own account open its
   * breaker as well (review item 63; QUESTIONS.md Q195).
   */
  probe: boolean;
  at: Date;
}

/**
 * One adapter call's outcome, as `vendor_health` records it (7.3, 8): `ok`, or a failure that names its
 * kind, never both or neither. Build one branch, such as
 * `failure === null ? { ...base, ok: true } : { ...base, ok: false, failure }`.
 */
export type HealthSample = HealthSampleBase &
  ({ ok: true; failure?: never } | { ok: false; failure: VendorFailureKind });

/**
 * Where outcomes go, built by W1-FAIL. `withFailover` records new work; work pinned to an adapter
 * records its own: call setup's answer and reject on the engine the webhook came from (W1-SETUP), each
 * route leg the dialer places (W2-DIAL; 7.3 "breakers per route"), and W1-OPS's probes and API checks.
 */
export interface HealthRecorder {
  record(sample: HealthSample): Promise<void>;
}

/**
 * The breakers' state (7.3), built by W1-FAIL. W1-CRED reads it: while the breaker on an organization
 * credential's own account is open, `credentialFor` returns the operator's default, and one probe on
 * the organization's credential decides when it closes (7.3, 7.5).
 */
export interface BreakerState {
  /**
   * Whether the breaker on this organization credential's account is open. Once OPEN_MS has passed it
   * answers false to PROBES_AFTER_OPEN callers, whose work is the probe, and true to the others until
   * a sample on the account decides (7.3; Q69).
   */
  orgAccountOpen(credentialId: CredentialId): Promise<boolean>;
  /**
   * Whether the breaker on this organization credential's account is closed, read without taking a
   * probe place: false while it is open, and while it is half-open (OPEN_MS has passed and no sample
   * has decided yet). For a reader that records no outcome on the account, such as the keeper that
   * points an organization's trunks (7.5 "Trunks"), so the probe is left to work that reports one
   * (QUESTIONS.md Q272). An account that never failed, or an unknown credential, answers true.
   */
  orgAccountClosed(credentialId: CredentialId): Promise<boolean>;
}
