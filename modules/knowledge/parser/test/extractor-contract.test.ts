// The `local` DocumentExtractor against documentExtractorContract (10.6; 7.7), on Bun and Node 24:
// the client talks to the parser role's app over loopback, and every file is parsed in a real child.

import { documentExtractorContract } from '@devresponse/voice-contracts/suites';
import { LocalDocumentExtractor } from '../src/client.ts';
import { fixtures } from './fixtures/corpus.ts';
import { startHarness } from './harness.ts';

documentExtractorContract('local', {
  create: async () => {
    const harness = await startHarness();
    return {
      subject: new LocalDocumentExtractor({ url: harness.url, fetch: harness.fetch }),
      driver: {
        failNext: (kind) => harness.failNext(kind),
        killNext: (by) => harness.killNext(by),
      },
      dispose: () => harness.close(),
    };
  },
  fixtures: fixtures(),
  testTimeoutMs: 60_000,
});
