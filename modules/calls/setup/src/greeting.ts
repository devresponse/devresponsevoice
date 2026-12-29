// A recorded greeting's clip for the engine (9.1 "Greeting"; contracts Q201, Q256): the clip W1-API's
// conversion wrote in the engine's fixture format, signed for the engine to fetch. A missing clip, an
// engine that plays none, or a store that fails means the engine speaks the greeting's text instead.

import type { Services } from '@devresponse/voice-api-kit';
import { greetingClipKey, UPLOAD_LIMITS, type VoiceEngine } from '@devresponse/voice-contracts';
import { errorFields } from './errors.ts';

export async function greetingClipUrl(
  services: Services,
  engine: VoiceEngine,
  orgId: string,
  uploadId: string | null,
): Promise<string | null> {
  const format = engine.can.fixtureFormat;
  if (!engine.can.fixtures || format === null || uploadId === null) return null;
  try {
    const key = greetingClipKey(orgId, uploadId, format);
    const store = services.adapters.adapterFor('storage');
    if ((await store.head(key)) === null) return null;
    return await store.signGet(key, UPLOAD_LIMITS.SIGNED_GET_TTL_SECONDS);
  } catch (error) {
    services.logger.warn('call_setup.greeting_clip_unavailable', { adapter: engine.id, ...errorFields(error) });
    return null;
  }
}
