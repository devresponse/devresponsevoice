// textModelContract against Anthropic's API (README "Running the suite on a sandbox"; Q81). Never run
// in CI: no vendor key is in GitHub (AGENTS.md, "Where keys live"). The operator runs it with a test
// key in the shell:
//   ANTHROPIC_API_KEY=... bun test ./packages/adapters/llm-anthropic/test/sandbox.ts
// A live account can't show its requests, script its answers or fail on demand, so those features
// are skipped. Anthropic holds no organization credentials: the suite's bindings use made-up OpenAI
// credentials, which the model ignores.

import { type Credential, Secret } from '@devresponse/voice-contracts';
import { type TextModelDriver, textModelContract } from '@devresponse/voice-contracts/suites';
import { anthropicSettingsFromEnv, createAnthropicTextModel } from '../src/index.ts';

if ((process.env.ANTHROPIC_API_KEY ?? '') === '') {
  throw new Error('Set ANTHROPIC_API_KEY in the shell to run the suite against Anthropic.');
}

function credential(source: 'default' | 'org', version: number): Credential {
  return {
    id: source === 'default' ? 'env:openai' : 'cred_sandbox_openai',
    source,
    orgId: source === 'default' ? null : 'org_sandbox',
    routeToken: `rt_sandbox_${source}`,
    version,
    vendor: 'openai',
    projectId: 'proj_sandbox',
    apiKey: new Secret('unused'),
    webhookSecret: new Secret('unused'),
  };
}

textModelContract('anthropic (sandbox)', {
  skip: ['vendor-requests', 'scripted-replies', 'failures'],
  testTimeoutMs: 120_000,
  create: () => {
    const model = createAnthropicTextModel(anthropicSettingsFromEnv());
    let org = credential('org', 1);
    const driver: TextModelDriver = {
      credentials: () => ({ default: credential('default', 1), org }),
      bound: () => model,
      saveNewKey: () => {
        org = credential('org', org.version + 1);
        return org;
      },
    };
    return { subject: model, driver };
  },
});
