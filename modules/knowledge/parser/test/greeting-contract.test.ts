// The `local` GreetingConverter against greetingConverterContract (7.7 "Greetings"; contracts Q16), on
// Bun and Node 24: the client talks to the parser role's app over loopback, and each greeting is
// converted in a real child.

import { greetingConverterContract } from '@devresponse/voice-contracts/suites';
import { LocalGreetingConverter } from '../src/client.ts';
import { samples } from './fixtures/audio.ts';
import { startHarness } from './harness.ts';

const SAMPLES = samples();

greetingConverterContract('local', {
  create: async () => {
    const harness = await startHarness();
    return {
      subject: new LocalGreetingConverter({ url: harness.url, fetch: harness.fetch }),
      driver: {
        samples: SAMPLES,
        killNext: (by) => harness.killNext(by),
        makeUnreachable: () => harness.makeUnreachable(),
      },
      dispose: () => harness.close(),
    };
  },
  testTimeoutMs: 60_000,
});
