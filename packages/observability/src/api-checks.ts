// The API checks (design 13.4 "Detection": "API checks against each vendor run every minute, including
// a search on the active search index's test space"; docs/briefs QUESTIONS.md Q33). Every minute, for
// every dependency, `check()` runs on each adapter the binding holds at Ready or Live, with the
// platform's default credential where the method takes one, and each outcome is recorded as a health
// sample (`probe: true`, the default account), so failed checks feed the breakers (7.3) and the
// switch-back screen. Coded adapters aren't checked.

import {
  type AdapterLookup,
  type CredentialResolver,
  DEPENDENCIES,
  type DefaultCredentialId,
  type Dependency,
  type HealthRecorder,
  isVendorError,
  type VendorFailureKind,
} from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';

/** How long one adapter's check may take before it counts as a `timeout`. */
export const API_CHECK_TIMEOUT_MS = 10_000;

/** Dependencies whose adapters' `check` takes a credential: the voice engines and the carriers (10.6). */
const CREDENTIALED: ReadonlySet<Dependency> = new Set([
  'voice.inbound',
  'voice.outbound',
  'carrier',
  'carrier.numbers',
]);

/** One adapter's check. */
export interface ApiCheckResult {
  dependency: Dependency;
  adapter: string;
  /** `ok`, a failure kind, or `skipped` when the platform has no default credential for its vendor. */
  outcome: 'ok' | VendorFailureKind | 'skipped';
  latencyMs: number;
}

export interface ApiCheckDeps {
  lookup: AdapterLookup;
  health: HealthRecorder;
  credentials: CredentialResolver;
  now: () => Date;
  logger: Logger;
  timeoutMs?: number;
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new CheckTimeout()), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

class CheckTimeout extends Error {}

/** A thrown error's failure kind: a VendorError's own, a timeout's, and `unavailable` for anything else. */
function failureOf(error: unknown): VendorFailureKind {
  if (isVendorError(error)) return error.kind;
  if (error instanceof CheckTimeout) return 'timeout';
  return 'unavailable';
}

/** Runs every check once and records a sample for each. Never throws; every check runs at once. */
export async function runApiChecks(deps: ApiCheckDeps): Promise<ApiCheckResult[]> {
  const results: ApiCheckResult[] = [];
  const timeoutMs = deps.timeoutMs ?? API_CHECK_TIMEOUT_MS;
  const checks: Array<{ dependency: Dependency; entry: ReturnType<AdapterLookup['adapters']>[number] }> = [];
  for (const dependency of DEPENDENCIES) {
    try {
      for (const entry of deps.lookup.adapters(dependency)) checks.push({ dependency, entry });
    } catch {
      // No binding for this dependency: nothing is bound, so nothing to check.
    }
  }
  // Every check at once, each with its own timeout, so one minute's checks end within about one
  // timeout whatever hangs (QUESTIONS.md Q8).
  await Promise.all(
    checks
      .filter(({ entry }) => entry.level !== 'coded')
      .map(async ({ dependency, entry }) => {
        const adapter = entry.adapter as { check: (credential?: unknown) => Promise<void>; vendor?: unknown };
        const started = deps.now().getTime();
        let outcome: ApiCheckResult['outcome'] = 'ok';
        let credentialFailed = false;
        try {
          if (CREDENTIALED.has(dependency)) {
            const vendor = String(adapter.vendor);
            // Reading the credential is Voice's own work, not the vendor's: when it fails, the check is
            // skipped rather than counted against the vendor.
            const credential = await withTimeout(
              deps.credentials.byId(`env:${vendor}` as DefaultCredentialId),
              timeoutMs,
            ).catch((error: unknown) => {
              deps.logger.warn('observability.api_check_credential_failed', { dependency, adapter: entry.id, error });
              credentialFailed = true;
              return null;
            });
            if (credential === null) {
              outcome = 'skipped';
            } else {
              await withTimeout(adapter.check(credential), timeoutMs);
            }
          } else {
            await withTimeout(adapter.check(), timeoutMs);
          }
        } catch (error) {
          outcome = failureOf(error);
        }
        const latencyMs = Math.max(0, deps.now().getTime() - started);
        results.push({ dependency, adapter: entry.id, outcome, latencyMs });
        if (outcome === 'skipped') {
          if (!credentialFailed) {
            deps.logger.warn('observability.api_check_no_credential', { dependency, adapter: entry.id });
          }
          return;
        }
        const base = {
          dependency,
          adapter: entry.id,
          account: { kind: 'default' as const },
          latencyMs,
          probe: true,
          at: deps.now(),
        };
        try {
          await deps.health.record(outcome === 'ok' ? { ...base, ok: true } : { ...base, ok: false, failure: outcome });
        } catch (error) {
          deps.logger.warn('observability.health_record_failed', { dependency, adapter: entry.id, error });
        }
      }),
  );
  return results.sort((a, b) =>
    a.dependency === b.dependency ? (a.adapter < b.adapter ? -1 : 1) : a.dependency < b.dependency ? -1 : 1,
  );
}
