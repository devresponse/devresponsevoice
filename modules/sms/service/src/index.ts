// The sms module (W2-SMS; db/README.md "sms"): texts in and out on the organization's numbers. The
// server wires `createSmsService(services)` as `domains.sms` (the contracts' SmsService); its routes,
// jobs and consumers are discovered from routes.ts, jobs.ts and consumers.ts.

import type { Services } from '@devresponse/voice-api-kit';
import { depsFromServices } from './deps.ts';
import { PostgresSmsService } from './service.ts';

export { deliverQueued, SEND_RETRY, sendJob } from './deliver.ts';
export { depsFromServices, type SmsDeps } from './deps.ts';
export { maskCode, SMS_EVENTS } from './events.ts';
export { PostgresSmsService, SMS_MAX_BODY_CHARS } from './service.ts';
export { isOptIn, isOptOut, OPT_IN_WORDS, OPT_OUT_WORDS } from './words.ts';

/**
 * The `sms` service. It holds no state of its own, so one per process is enough. Each text's status
 * URL starts with `publicOrigin`, or the API kit's `VOICE_PUBLIC_ORIGIN` when not given.
 */
export function createSmsService(services: Services, options: { publicOrigin?: string } = {}): PostgresSmsService {
  return new PostgresSmsService(depsFromServices(services, options));
}
