// textModelContract against a real OpenAI project (README "Running the suite on a sandbox"; Q81).
// Never run in CI: no vendor key is in GitHub (AGENTS.md, "Where keys live"). The operator runs it
// with a test project's key in the shell:
//   OPENAI_API_KEY=... OPENAI_PROJECT_ID=proj_... bun test ./packages/adapters/llm-openai/test/sandbox.ts
// The operator's default and the organization's own credential both carry that key here, so the suite
// checks the binding and the answers, not which key the vendor saw: a live account can't show its
// requests, script its answers or fail on demand, so those features are skipped.

import type { CredentialResolver, OpenAiCredential } from '@devresponse/voice-contracts';
import { Secret } from '@devresponse/voice-contracts';
import { type TextModelDriver, textModelContract } from '@devresponse/voice-contracts/suites';
import { openAiTextModelFactory } from '../src/index.ts';

const key = process.env.OPENAI_API_KEY;
if (key === undefined || key === '')
  throw new Error('Set OPENAI_API_KEY in the shell to run the suite against OpenAI.');
const apiKey = key;
const projectId = process.env.OPENAI_PROJECT_ID ?? '';

function credential(source: 'default' | 'org', version: number): OpenAiCredential {
  return {
    id: source === 'default' ? 'env:openai' : 'cred_sandbox_openai',
    source,
    orgId: source === 'default' ? null : 'org_sandbox',
    routeToken: `rt_sandbox_${source}`,
    version,
    vendor: 'openai',
    projectId,
    apiKey: new Secret(apiKey),
    webhookSecret: new Secret('unused'),
  };
}

textModelContract('openai (sandbox)', {
  skip: ['vendor-requests', 'scripted-replies', 'failures'],
  testTimeoutMs: 120_000,
  create: () => {
    let org = credential('org', 1);
    const credentials: Pick<CredentialResolver, 'credentialFor' | 'byId'> = {
      credentialFor: async () => org as never,
      byId: async (id) => (id === 'env:openai' ? credential('default', 1) : id === org.id ? org : null),
    };
    const factory = openAiTextModelFactory({ credentials });
    const driver: TextModelDriver = {
      credentials: () => ({ default: credential('default', 1), org }),
      bound: (binding) => factory(binding),
      saveNewKey: () => {
        org = credential('org', org.version + 1);
        return org;
      },
    };
    return { subject: factory(undefined), driver };
  },
});
