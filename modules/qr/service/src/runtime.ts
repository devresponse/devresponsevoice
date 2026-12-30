// What this package keeps per process: its settings and the counters of the limit. It hangs on the
// process's one `Services`, as the text chat's does, and a test gives its own with `setQrRuntime`.

import { env as apiKitEnv, MemoryRateLimitStore, type RateLimitStore, type Services } from '@devresponse/voice-api-kit';
import { DomainError } from '@devresponse/voice-contracts';
import { env } from './env.ts';

export interface QrRuntime {
  /** The origin of the printed addresses; undefined when the server doesn't say. */
  origin: string | undefined;
  /** The header that carries the visitor's address. */
  addressHeader: string;
  counters: RateLimitStore;
}

const runtimes = new WeakMap<Services, QrRuntime>();

export function qrRuntime(s: Services): QrRuntime {
  let runtime = runtimes.get(s);
  if (runtime === undefined) {
    const values = env.read();
    runtime = {
      origin: values.QR_PUBLIC_ORIGIN ?? apiKitEnv.read().VOICE_PUBLIC_ORIGIN,
      addressHeader: values.QR_CLIENT_IP_HEADER,
      counters: new MemoryRateLimitStore(),
    };
    runtimes.set(s, runtime);
  }
  return runtime;
}

/** The origin of the printed addresses. Throws `unavailable` when there is none: a code can't be printed. */
export function requireOrigin(s: Services): string {
  const { origin } = qrRuntime(s);
  if (origin === undefined) {
    throw new DomainError('unavailable', 'QR codes need QR_PUBLIC_ORIGIN or VOICE_PUBLIC_ORIGIN on this server.');
  }
  return origin;
}

/** For tests: replaces parts of the runtime of `s`. */
export function setQrRuntime(s: Services, parts: Partial<QrRuntime>): void {
  runtimes.set(s, { origin: undefined, addressHeader: 'x-real-ip', counters: new MemoryRateLimitStore(), ...parts });
}
