// Small helpers shared by the call, its finish and the jobs.

import { isDomainError, isVendorError, VendorError } from '@devresponse/voice-contracts';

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

/**
 * `work`, or a `timeout` VendorError once `ms` pass first (review item 15): an engine request that
 * hangs can't hold the call's work queue. The request itself isn't cancelled; `late` receives what it
 * resolves to if it does so after the timeout (a session to detach, say).
 */
export function withTimeout<T>(
  work: Promise<T>,
  ms: number,
  adapter: string,
  what: string,
  late?: (value: T) => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new VendorError({ kind: 'timeout', adapter, message: `${what} took longer than ${ms} ms` }));
    }, ms);
  });
  work.then(
    (value) => {
      if (timedOut) late?.(value);
    },
    () => undefined,
  );
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}
