// Small helpers shared by the call, its finish and the jobs.

import { isDomainError, isVendorError } from '@devresponse/voice-contracts';

/** Who pays for the call's engine (8 `usage.paid_by`; 7.5): the default credentials are `env:<vendor>`. */
export function paidBy(credentialId: string | null): 'deployment' | 'org' {
  return credentialId === null || credentialId.startsWith('env:') ? 'deployment' : 'org';
}

/** An error's name and kind, never its message, which may carry what a vendor echoed (12). */
export function errorName(error: unknown): string {
  if (isVendorError(error)) return `VendorError:${error.kind}`;
  if (isDomainError(error)) return `DomainError:${error.code}`;
  return error instanceof Error ? error.name : typeof error;
}
