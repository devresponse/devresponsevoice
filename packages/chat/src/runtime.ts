// What this package keeps per process: its settings, the human check and the counters of the limits.
// Routes are module-level routers, so it hangs on the process's one `Services` (api-kit services.ts),
// and a test gives its own with `setChatRuntime`.

import { MemoryRateLimitStore, type RateLimitStore, type Services } from '@devresponse/voice-api-kit';
import { type WidgetFiles, widgetFiles } from './assets.ts';
import { env } from './env.ts';
import { type HumanCheck, humanCheckFrom } from './human-check.ts';

export interface ChatRuntime {
  /** The header that carries the visitor's address. */
  addressHeader: string;
  humanCheck: HumanCheck | null;
  counters: RateLimitStore;
  /** The built widget, or null when it isn't built. */
  files: WidgetFiles | null;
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
      files: widgetFiles(values.CHAT_WIDGET_DIR),
    };
    if (runtime.files === null) {
      s.logger.warn('chat: the widget is not built; run `bun run build` in packages/chat-widget');
    }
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
    files: null,
    ...parts,
  });
}
