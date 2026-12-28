// Checking a credential with its vendor (design 7.5 "Validation"; contracts Q13): on save, daily, at
// once after a failure, and when an owner or the operator asks. The check is the `check(credential)`
// of the coded adapter whose `vendor` is the credential's, found through the adapter lookup: code
// never names a vendor (AGENTS.md "No vendor lock-in").

import {
  type AdapterLookup,
  type Credential,
  type Dependency,
  isVendorError,
  type Vendor,
} from '@devresponse/voice-contracts';

/** The dependencies whose adapters check a credential: the voice engines and the carriers (Q13). */
const CHECKING_DEPENDENCIES: readonly Dependency[] = ['voice.inbound', 'voice.outbound', 'carrier', 'carrier.numbers'];

/**
 * - `valid`: the vendor accepted it.
 * - `refused`: the vendor refused it (`auth`): it becomes `invalid`.
 * - `unchecked`: no answer either way (the vendor failed, its quota ran out, or no coded adapter
 *   checks this vendor): the status stays as it is.
 */
export type CheckOutcome =
  | { result: 'valid' }
  | { result: 'refused'; reason: string }
  | { result: 'unchecked'; reason: string };

interface CheckingAdapter {
  readonly vendor: Vendor;
  check(credential: Credential): Promise<void>;
}

/** The first coded adapter, in binding order, that checks credentials of this vendor; null when none. */
export function checkerFor(lookup: AdapterLookup, credential: Credential): CheckingAdapter | null {
  for (const dependency of CHECKING_DEPENDENCIES) {
    let adapters: Array<{ adapter: unknown }>;
    try {
      adapters = lookup.adapters(dependency, { credential });
    } catch {
      // No binding for the dependency yet (F5 refuses one with none): look in the next.
      continue;
    }
    for (const { adapter } of adapters) {
      const candidate = adapter as Partial<CheckingAdapter>;
      if (candidate.vendor === credential.vendor && typeof candidate.check === 'function') {
        return candidate as CheckingAdapter;
      }
    }
  }
  return null;
}

/** Checks the credential with its vendor, bound to exactly this credential (CredentialBinding). */
export async function checkCredential(lookup: AdapterLookup, credential: Credential): Promise<CheckOutcome> {
  const checker = checkerFor(lookup, credential);
  if (checker === null)
    return { result: 'unchecked', reason: `no coded adapter checks ${credential.vendor} credentials` };
  try {
    await checker.check(credential);
    return { result: 'valid' };
  } catch (error) {
    if (isVendorError(error)) {
      if (error.kind === 'auth') return { result: 'refused', reason: error.message };
      return { result: 'unchecked', reason: `${error.kind}: ${error.message}` };
    }
    return { result: 'unchecked', reason: error instanceof Error ? error.message : String(error) };
  }
}
