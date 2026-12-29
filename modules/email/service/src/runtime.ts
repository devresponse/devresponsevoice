// The email module's settings for one set of services, read from the environment once (env.ts, and the
// API kit's VOICE_PUBLIC_ORIGIN for the inbound URL a mailbox shows). Tests set their own with
// `setEmailRuntime`.

import { env as apiKitEnv, type Services } from '@devresponse/voice-api-kit';
import { env } from './env.ts';

export interface EmailRuntime {
  /** EMAIL_INBOUND_SECRET; undefined refuses every inbound post. */
  inboundSecret: string | undefined;
  /** EMAIL_SENDING_DOMAINS, in lower case. */
  sendingDomains: readonly string[];
  /** VOICE_PUBLIC_ORIGIN, where the inbound webhook is reached. */
  publicOrigin: string | undefined;
}

const runtimes = new WeakMap<Services, EmailRuntime>();

export function emailRuntime(s: Services): EmailRuntime {
  let runtime = runtimes.get(s);
  if (runtime === undefined) {
    const values = env.read();
    runtime = {
      inboundSecret: values.EMAIL_INBOUND_SECRET,
      sendingDomains: values.EMAIL_SENDING_DOMAINS,
      publicOrigin: apiKitEnv.read().VOICE_PUBLIC_ORIGIN,
    };
    runtimes.set(s, runtime);
  }
  return runtime;
}

/** Replaces the settings for these services (tests). */
export function setEmailRuntime(s: Services, runtime: Partial<EmailRuntime>): void {
  runtimes.set(s, {
    inboundSecret: undefined,
    sendingDomains: [],
    publicOrigin: undefined,
    ...runtime,
  });
}
