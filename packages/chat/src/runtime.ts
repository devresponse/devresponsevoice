// What this package keeps per process: its settings, the human check and the counters of the limits.
// Routes are module-level routers, so it hangs on the process's one `Services` (api-kit services.ts),
// and a test gives its own with `setChatRuntime`.

import { MemoryRateLimitStore, type RateLimitStore, type Services } from '@devresponse/voice-api-kit';
import { env } from './env.ts';
import { type HumanCheck, humanCheckFrom } from './human-check.ts';

export interface ChatRuntime {
  /** The header that carries the visitor's address. */
  addressHeader: string;
  humanCheck: HumanCheck | null;
  counters: RateLimitStore;
}

const runtimes = new WeakMap<Services, ChatRuntime>();

export function chatRuntime(s: Services): ChatRuntime {
  let runtime = runtimes.get(s);
  if (runtime === undefined) {
    const values = env.read();
    runtime = {
      addressHeader: values.CHAT_CLIENT_IP_HEADER,
      humanCheck: humanCheckFrom(values),
      counters: new MemoryRateLimitStore(),
    };
    runtimes.set(s, runtime);
  }
  return runtime;
}

/** For tests: replaces parts of the runtime of `s`. */
export function setChatRuntime(s: Services, parts: Partial<ChatRuntime>): void {
  runtimes.set(s, {
    addressHeader: 'x-real-ip',
    humanCheck: null,
    counters: new MemoryRateLimitStore(),
    ...parts,
  });
}
