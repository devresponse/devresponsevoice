// embedderContract against Voice's real Voyage account (README "Running the suite on a sandbox"; Q81).
// Never run in CI: no vendor key is in GitHub (AGENTS.md, "Where keys live"). The operator runs it
// with the key in the shell:
//   VOYAGE_API_KEY=... bun test ./packages/adapters/embed-voyage/test/sandbox.ts
// A live account can't be made to fail on demand or show its requests, so those features are skipped.

import { FakeCredentialResolver } from '@devresponse/voice-contracts/fakes';
import { type EmbedderDriver, embedderContract } from '@devresponse/voice-contracts/suites';
import { createVoyageEmbedder, voyageSettingsFromEnv } from '../src/index.ts';

const settings = voyageSettingsFromEnv();
if (settings.apiKey === undefined) throw new Error('Set VOYAGE_API_KEY in the shell to run the suite against Voyage.');

embedderContract('voyage (sandbox)', {
  skip: ['vendor-requests', 'failures'],
  testTimeoutMs: 120_000,
  create: async () => {
    // Credentials Voyage doesn't hold: the suite binds with them and expects them ignored (Q17).
    const resolver = new FakeCredentialResolver();
    const save = async (version: number) => {
      resolver.save({
        orgId: 'org_sandbox',
        vendor: 'openai',
        projectId: 'proj_sandbox',
        apiKey: `unused-v${version}`,
        webhookSecret: 'unused',
      });
      return resolver.credentialFor('org_sandbox', 'openai');
    };
    const org = await save(1);
    const driver: EmbedderDriver = {
      credentials: () => ({ default: resolver.defaultCredential('openai'), org }),
      bound: () => createVoyageEmbedder(settings),
      saveNewKey: () => save(org.version + 1),
    };
    return { subject: createVoyageEmbedder(settings), driver };
  },
});
