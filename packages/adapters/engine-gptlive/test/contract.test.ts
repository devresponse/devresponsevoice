// The GPT-Live engine against the VoiceEngine contract suite (10.6), over the HTTP and WebSocket fake
// of OpenAI in fake-openai.ts, with every feature: clock, failures and pending-recording.

import { voiceEngineContract } from '@devresponse/voice-contracts/suites';
import { setup } from './setup.ts';

voiceEngineContract('gpt-live (HTTP fake of OpenAI)', {
  create: async () => {
    const { factory, driver, stop } = await setup();
    return { subject: factory(undefined), driver, dispose: stop };
  },
});
