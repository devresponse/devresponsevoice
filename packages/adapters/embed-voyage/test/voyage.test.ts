// The Voyage embedder against an HTTP-level fake of Voyage (test/fake-voyage.ts): embedderContract
// with every feature, and what the suite doesn't cover. Keys are made-up test values.

import { EMBEDDING_DIMENSIONS, Secret, type VendorError } from '@devresponse/voice-contracts';
import { FakeCredentialResolver } from '@devresponse/voice-contracts/fakes';
import { type EmbedderDriver, embedderContract } from '@devresponse/voice-contracts/suites';
import { describe, expect, it } from '@devresponse/voice-testing';
import { createVoyageEmbedder, voyageSettingsFromEnv } from '../src/index.ts';
import { FakeVoyage } from './fake-voyage.ts';

const KEY = 'test-voyage-platform-key';
const ORG = 'org_embed_test';

function setup() {
  const vendor = new FakeVoyage(KEY);
  const make = () =>
    createVoyageEmbedder({
      apiKey: new Secret(KEY),
      baseUrl: 'https://api.voyageai.test',
      fetch: vendor.fetch,
      timeoutMs: 200,
    });
  return { vendor, make };
}

embedderContract('voyage (HTTP fake)', {
  create: async () => {
    const { vendor, make } = setup();
    // Credentials of a vendor Voyage doesn't hold: the suite binds with them and expects them ignored.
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

describe('voyage embedder', () => {
  it('builds without VOYAGE_API_KEY, so a role starts, and fails every call as auth naming it (QUESTIONS.md Q2)', async () => {
    const embedder = createVoyageEmbedder(voyageSettingsFromEnv({}));
    expect(embedder.id).toBe('voyage');
    expect(embedder.vendor).toBeNull();
    expect(embedder.fingerprint).toBe(`voyage:voyage-3.5:${EMBEDDING_DIMENSIONS}`);
    const failure = (await embedder.check().catch((error: unknown) => error)) as VendorError;
    expect(failure.kind).toBe('auth');
    expect(failure.message).toMatch(/VOYAGE_API_KEY/);
  });

  it('sends documents and queries as document and query, a call naming neither as a document (Q84)', async () => {
    const { vendor, make } = setup();
    const embedder = make();
    await embedder.embed(['a']);
    await embedder.embed(['a'], { inputType: 'document' });
    await embedder.embed(['a'], { inputType: 'query' });
    expect(vendor.embeds.map((call) => call.inputType)).toEqual(['document', 'document', 'query']);
  });

  it('splits texts into requests of at most 1,000 (Q83)', async () => {
    const { vendor, make } = setup();
    await make().embed(Array.from({ length: 2100 }, (_, i) => `text ${i}`));
    expect(vendor.embeds.map((call) => call.count)).toEqual([1000, 1000, 100]);
  });

  it('reads an answer that asks for a payment method as quota and a per-minute 429 as rate_limited (Q6, Q194)', async () => {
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
