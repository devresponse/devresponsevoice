// The OpenAI embedder against an HTTP-level fake of OpenAI (test/fake-openai.ts), with the contracts'
// FakeCredentialResolver standing in for W1-CRED's: embedderContract with every feature, and what the
// suite doesn't cover. Keys are made-up test values.

import type { CredentialBinding, OpenAiCredential } from '@devresponse/voice-contracts';
import { EMBEDDING_DIMENSIONS, type VendorError } from '@devresponse/voice-contracts';
import { FakeCredentialResolver } from '@devresponse/voice-contracts/fakes';
import { type EmbedderDriver, embedderContract } from '@devresponse/voice-contracts/suites';
import { describe, expect, it } from '@devresponse/voice-testing';
import { createOpenAiEmbedder, openAiEmbedderFactory } from '../src/index.ts';
import { FakeOpenAi } from './fake-openai.ts';

const ORG = 'org_embed_test';
const BASE_URL = 'https://api.openai.test/v1';

function setup() {
  const vendor = new FakeOpenAi();
  const resolver = new FakeCredentialResolver();
  let version = 0;
  const saveKey = async (): Promise<OpenAiCredential> => {
    version += 1;
    resolver.save({
      orgId: ORG,
      vendor: 'openai',
      projectId: 'proj_test_org',
      apiKey: `test-openai-org-key-v${version}`,
      webhookSecret: 'test-openai-org-webhook-secret',
    });
    const saved = await resolver.credentialFor(ORG, 'openai');
    vendor.accept(saved);
    return saved;
  };
  const defaultCredential = resolver.defaultCredential('openai');
  vendor.accept(defaultCredential);
  const factory = openAiEmbedderFactory({
    credentials: resolver,
    baseUrl: BASE_URL,
    fetch: vendor.fetch,
    timeoutMs: 200,
  });
  return { vendor, resolver, saveKey, defaultCredential, factory };
}

embedderContract('openai (HTTP fake)', {
  create: async () => {
    const { vendor, saveKey, defaultCredential, factory } = setup();
    const org = await saveKey();
    const driver: EmbedderDriver = {
      credentials: () => ({ default: defaultCredential, org }),
      bound: (binding?: CredentialBinding) => factory(binding),
      saveNewKey: () => saveKey(),
      requests: () => vendor.requests,
      failNext: (kind) => vendor.failNext(kind),
    };
    return { subject: factory(undefined), driver };
  },
});

describe('openai embedder', () => {
  it('names its model and dimensions in its fingerprint, and embeds for the organization', async () => {
    const { factory, saveKey, vendor } = setup();
    await saveKey();
    const embedder = factory({ orgId: ORG });
    expect(embedder.fingerprint).toBe(`openai:text-embedding-3-small:${EMBEDDING_DIMENSIONS}`);
    expect(embedder.vendor).toBe('openai');
    await embedder.embed(['a']);
    expect(vendor.requests.at(-1)?.credential.id).not.toBe('env:openai');
  });

  it('splits 2,100 texts into requests of at most 2,048 (Q83)', async () => {
    const { factory, vendor } = setup();
    await factory(undefined).embed(Array.from({ length: 2100 }, (_, i) => `text ${i}`));
    expect(vendor.batchSizes).toEqual([2048, 52]);
  });

  it('keeps a request under 300,000 tokens by splitting long texts across requests', async () => {
    const { factory, vendor } = setup();
    const long = 'word '.repeat(20_000);
    const vectors = await factory(undefined).embed(Array.from({ length: 30 }, (_, i) => `${i} ${long}`));
    expect(vectors).toHaveLength(30);
    expect(vendor.batchSizes.length).toBeGreaterThan(1);
  });

  it('refuses a credential of another vendor before any request (Q17)', async () => {
    const { factory, resolver, vendor } = setup();
    const twilio = resolver.defaultCredential('twilio');
    const failure = await factory({ credential: twilio })
      .embed(['a'])
      .catch((error: unknown) => error);
    expect((failure as VendorError).kind).toBe('invalid_request');
    expect(vendor.requests).toEqual([]);
  });

  it('reads a 429 whose body names an exhausted quota as quota, and a plain 429 as rate_limited (Q6, Q194)', async () => {
    const answer = (code: string) => async () =>
      new Response(JSON.stringify({ error: { code, type: code, message: '' } }), { status: 429 });
    const { resolver } = setup();
    for (const [code, kind] of [
      ['insufficient_quota', 'quota'],
      ['rate_limit_exceeded', 'rate_limited'],
    ] as const) {
      const embedder = createOpenAiEmbedder({ credentials: resolver, fetch: answer(code) });
      expect(await embedder.embed(['a']).catch((error: unknown) => (error as VendorError).kind)).toBe(kind);
    }
  });

  it('never puts the key in an error message', async () => {
    const { resolver } = setup();
    const embedder = createOpenAiEmbedder({
      credentials: resolver,
      fetch: async () => new Response('{"error":{"code":"invalid_api_key"}}', { status: 401 }),
    });
    const failure = (await embedder.check().catch((error: unknown) => error)) as VendorError;
    expect(failure.kind).toBe('auth');
    expect(failure.message).not.toMatch(resolver.defaultCredential('openai').apiKey.reveal());
  });

  it('scales a vector that is not of unit length, and refuses one of the wrong length (Q82)', async () => {
    const { resolver } = setup();
    const answering = (embedding: number[]) =>
      createOpenAiEmbedder({
        credentials: resolver,
        fetch: async () => new Response(JSON.stringify({ data: [{ index: 0, embedding }] }), { status: 200 }),
      });
    const [vector] = await answering(new Array(EMBEDDING_DIMENSIONS).fill(3)).embed(['a']);
    expect(Math.hypot(...(vector ?? []))).toBeCloseTo(1, 6);
    expect(
      await answering([1, 2])
        .embed(['a'])
        .catch((error: unknown) => (error as VendorError).kind),
    ).toBe('unavailable');
  });
});
