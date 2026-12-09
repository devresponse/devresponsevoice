// The adapter against a real OpenAI project, for the operator (README "Running against OpenAI";
// contracts Q81). Never run in CI: no vendor key is in GitHub (AGENTS.md, "Where keys live"). Run it
// with a test project's key, capped in spending, in the shell:
//   OPENAI_API_KEY=... OPENAI_PROJECT_ID=proj_... bun test ./packages/adapters/engine-gptlive/test/sandbox.ts
//
// The whole contract suite can't run here: its driver announces calls and emits call events on
// demand, which only a real phone call does (phase 0's scripts make those, P0-2). This runs what a
// live account can show without a call: the key check, the SIP address, a clip, and the answers for
// a session that doesn't exist. It places no call and creates nothing.

import { type OpenAiCredential, Secret } from '@devresponse/voice-contracts';
import { describe, expect, it } from '@devresponse/voice-testing';
import { createGptLive } from '../src/engine.ts';

const key = process.env.OPENAI_API_KEY;
const projectId = process.env.OPENAI_PROJECT_ID;
if (key === undefined || key === '' || projectId === undefined || projectId === '') {
  throw new Error('Set OPENAI_API_KEY and OPENAI_PROJECT_ID in the shell to run against OpenAI.');
}

const credential: OpenAiCredential = {
  id: 'env:openai',
  source: 'default',
  orgId: null,
  routeToken: 'rt_sandbox',
  version: 1,
  vendor: 'openai',
  projectId,
  apiKey: new Secret(key),
  webhookSecret: null,
};
const engine = createGptLive({
  credentials: {
    byId: async () => credential,
    credentialFor: async () => credential as never,
    byRouteToken: async () => credential,
  },
});
const LIVE = { timeout: 60_000 };

describe('gpt-live against OpenAI (sandbox)', () => {
  it(
    'check passes with the key, and fails auth with a key OpenAI refuses',
    async () => {
      await engine.check(credential);
      const refused = { ...credential, apiKey: new Secret(['sk', 'refused', 'by', 'design'].join('-')) };
      await expect(engine.check(refused)).rejects.toMatchObject({ kind: 'auth' });
    },
    LIVE,
  );

  it("sipUri names the project's SIP address", async () => {
    expect(await engine.sipUri(credential)).toBe(`sip:${projectId}@sip.api.openai.com;transport=tls`);
  });

  it(
    "renderClip returns WAV at the engine's fixtureFormat",
    async () => {
      const clip = await engine.renderClip('This is a test of the clip renderer.', 'marin', 'en');
      const bytes = new Uint8Array(await new Response(clip.body).arrayBuffer());
      expect(String.fromCharCode(...bytes.subarray(0, 4))).toBe('RIFF');
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      expect({ channels: view.getUint16(22, true), rate: view.getUint32(24, true) }).toEqual({
        channels: engine.can.fixtureFormat?.channels,
        rate: engine.can.fixtureFormat?.sampleRateHz,
      });
    },
    LIVE,
  );

  it(
    'a session that does not exist: its recording is pending or none, and following it fails with a VendorError',
    async () => {
      const missing = 'sess_does_not_exist';
      // Prints what OpenAI answers, for QUESTIONS.md Q10 and Q1.
      console.log(
        'recording of a missing session:',
        JSON.stringify(await engine.recording(missing).catch((e) => String(e))),
      );
      const followed = await engine
        .follow(missing, () => {})
        .then(
          async (session) => {
            await session.detach();
            return 'attached';
          },
          (error: unknown) => error,
        );
      console.log('follow of a missing session:', String(followed));
      expect(followed).toMatchObject({ name: 'VendorError' });
    },
    LIVE,
  );
});
