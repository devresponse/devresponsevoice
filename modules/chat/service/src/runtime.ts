// What this package keeps per process: its settings, the human check and the limits' counter, whose
// counts every copy shares.
// Routes are module-level routers, so it hangs on the process's one `Services` (api-kit services.ts),
// and a test gives its own with `setChatRuntime`.

import {
  env as apiKitEnv,
  MemoryRateLimitStore,
  type RateLimitStore,
  type Services,
  sharedRateLimits,
} from '@devresponse/voice-api-kit';
import type { ChatChannels } from '@devresponse/voice-contracts';
import { type WidgetFiles, widgetFiles } from './assets.ts';
import { createTelegramChannel } from './channels/telegram.ts';
import { env } from './env.ts';
import { type HumanCheck, humanCheckFrom } from './human-check.ts';

export interface ChatRuntime {
  /** The header that carries the visitor's address. */
  addressHeader: string;
  humanCheck: HumanCheck | null;
  counters: RateLimitStore;
  /** The messaging apps an organization can connect. */
  channels: ChatChannels;
  /** Where the apps send their messages; undefined when the server doesn't say. */
  publicOrigin: string | undefined;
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
      counters: sharedRateLimits(s),
      channels: { telegram: createTelegramChannel() },
      publicOrigin: apiKitEnv.read().VOICE_PUBLIC_ORIGIN,
      files: widgetFiles(values.CHAT_WIDGET_DIR),
    };
    if (runtime.files === null) {
      s.logger.warn('chat: the widget is not built; run `bun run build` in modules/chat/widget');
    }
    runtimes.set(s, runtime);
  }
  return runtime;
}

/** A test that reaches a messaging app gives its own. */
const refused = async (): Promise<Response> => {
  throw new Error('no messaging app in tests');
};

/** For tests: replaces parts of the runtime of `s`. */
export function setChatRuntime(s: Services, parts: Partial<ChatRuntime>): void {
  runtimes.set(s, {
    addressHeader: 'x-real-ip',
    humanCheck: null,
    counters: new MemoryRateLimitStore(),
    channels: { telegram: createTelegramChannel({ fetch: refused }) },
    publicOrigin: undefined,
    files: null,
    ...parts,
  });
}
