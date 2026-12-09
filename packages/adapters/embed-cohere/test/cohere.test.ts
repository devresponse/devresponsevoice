// The Cohere embedder against an HTTP-level fake of Cohere (test/fake-cohere.ts): embedderContract
// with every feature, and what the suite doesn't cover. Keys are made-up test values.

import { EMBEDDING_DIMENSIONS, Secret, type VendorError } from '@devresponse/voice-contracts';
import { FakeCredentialResolver } from '@devresponse/voice-contracts/fakes';
import { type EmbedderDriver, embedderContract } from '@devresponse/voice-contracts/suites';
import { describe, expect, it } from '@devresponse/voice-testing';
import { cohereSettingsFromEnv, createCohereEmbedder } from '../src/index.ts';
import { FakeCohere } from './fake-cohere.ts';

const KEY = 'test-cohere-platform-key';
const ORG = 'org_embed_test';

function setup() {
  const vendor = new FakeCohere(KEY);
  const make = () =>
    createCohereEmbedder({
      apiKey: new Secret(KEY),
      baseUrl: 'https://api.cohere.test',
      fetch: vendor.fetch,
      timeoutMs: 200,
    });
  return { vendor, make };
}

embedderContract('cohere (HTTP fake)', {
  create: async () => {
    const { vendor, make } = setup();
    // Credentials of a vendor Cohere doesn't hold: the suite binds with them and expects them ignored.
    const resolver = new FakeCredentialResolver();
    let version = 0;
    const save = async () => {
      version += 1;
      resolver.save({
        orgId: ORG,
        vendor: 'openai',
        projectId: 'proj_test',
        apiKey: `test-org-key-v${version}`,
        webhookSecret: 'test-secret',
      });
      return resolver.credentialFor(ORG, 'openai');
    };
    const org = await save();
    const driver: EmbedderDriver = {
      credentials: () => ({ default: resolver.defaultCredential('openai'), org }),
      bound: () => make(),
      saveNewKey: () => save(),
      requests: () => vendor.requests,
      failNext: (kind) => vendor.failNext(kind),
    };
    return { subject: make(), driver };
  },
});

describe('cohere embedder', () => {
  it('builds without COHERE_API_KEY, so a role starts, and fails every call as auth naming it (QUESTIONS.md Q2)', async () => {
    const embedder = createCohereEmbedder(cohereSettingsFromEnv({}));
    expect(embedder.id).toBe('cohere');
    expect(embedder.vendor).toBeNull();
    expect(embedder.fingerprint).toBe(`cohere:embed-v4.0:${EMBEDDING_DIMENSIONS}`);
    const failure = (await embedder.check().catch((error: unknown) => error)) as VendorError;
    expect(failure.kind).toBe('auth');
    expect(failure.message).toMatch(/COHERE_API_KEY/);
  });

  it('sends documents and queries as search_document and search_query, a call naming neither as a document (Q84)', async () => {
    const { vendor, make } = setup();
    const embedder = make();
    await embedder.embed(['a']);
    await embedder.embed(['a'], { inputType: 'document' });
    await embedder.embed(['a'], { inputType: 'query' });
    expect(vendor.embeds.map((call) => call.inputType)).toEqual(['search_document', 'search_document', 'search_query']);
  });

  it('splits texts into requests of at most 96 (Q83)', async () => {
    const { vendor, make } = setup();
    await make().embed(Array.from({ length: 200 }, (_, i) => `text ${i}`));
    expect(vendor.embeds.map((call) => call.count)).toEqual([96, 96, 8]);
  });

  it('reads a 402 as quota and a per-minute 429 as rate_limited (Q6, Q194)', async () => {
    const { vendor, make } = setup();
    vendor.failNext('quota');
    expect(
      await make()
        .embed(['a'])
        .catch((error: unknown) => (error as VendorError).kind),
    ).toBe('quota');
    vendor.failNext('rate_limited');
    expect(
      await make()
        .embed(['a'])
        .catch((error: unknown) => (error as VendorError).kind),
    ).toBe('rate_limited');
  });
});
