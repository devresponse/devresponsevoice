// What this package keeps per process: its settings, the counters of the limit, and the scans on their
// way. It hangs on the process's one `Services`, as the text chat's does, and a test gives its own with
// `setQrRuntime`.

import { env as apiKitEnv, MemoryRateLimitStore, type RateLimitStore, type Services } from '@devresponse/voice-api-kit';
import { DomainError } from '@devresponse/voice-contracts';
import { hostOf } from './codes.ts';
import { env } from './env.ts';
import { ScanCounter, ScanLookups } from './scans.ts';

export interface QrRuntime {
  /** The origin of the printed addresses; undefined when the server doesn't say. */
  origin: string | undefined;
  /** Host names that serve /q/: no code may open a code. */
  ownHosts: ReadonlySet<string>;
  /** The header that carries the visitor's address. */
  addressHeader: string;
  /** Whether the log said that the header is missing: once is enough. */
  addressMissing: boolean;
  counters: RateLimitStore;
  lookups: ScanLookups;
  scans: ScanCounter;
}

const runtimes = new WeakMap<Services, QrRuntime>();

const hosts = (...origins: (string | undefined)[]): ReadonlySet<string> =>
  new Set(origins.filter((origin) => origin !== undefined).map((origin) => hostOf(new URL(origin))));

function build(s: Services, origin: string | undefined, other: string | undefined, addressHeader: string): QrRuntime {
  return {
    origin,
    ownHosts: hosts(origin, other),
    addressHeader,
    addressMissing: false,
    counters: new MemoryRateLimitStore(),
    lookups: new ScanLookups(),
    scans: new ScanCounter(s.db, s.logger),
  };
}

export function qrRuntime(s: Services): QrRuntime {
  let runtime = runtimes.get(s);
  if (runtime === undefined) {
    const values = env.read();
    const voice = apiKitEnv.read().VOICE_PUBLIC_ORIGIN;
    runtime = build(s, values.QR_PUBLIC_ORIGIN ?? voice, voice, values.QR_CLIENT_IP_HEADER);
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

/** Writes the scans that wait. The server calls it as it stops, before the database closes. */
export async function stopQrScans(s: Services): Promise<void> {
  await runtimes.get(s)?.scans.stop();
}

/** For tests: replaces parts of the runtime of `s`. */
export function setQrRuntime(s: Services, parts: Partial<QrRuntime>): void {
  runtimes.set(s, { ...build(s, parts.origin, undefined, 'x-real-ip'), ...parts });
}
