// blobStoreContract against a real R2 bucket (README "Running the suite on a sandbox"; Q81). Never
// run in CI: no vendor key is in GitHub (AGENTS.md, "Where keys live"). The operator runs it with a
// test bucket's settings in the shell:
//   R2_ACCOUNT_ID=... R2_BUCKET=... R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=... \
//     bun test ./packages/adapters/storage-r2/test/sandbox.ts
// Every key it writes is under `voice-contract/<run>/`, deleted at the end. A live bucket's clock can't
// be moved, nor a delete or a request made to fail on demand, so those features are skipped.

import { type BlobStoreDriver, blobStoreContract } from '@devresponse/voice-contracts/suites';
import { afterAll } from '@devresponse/voice-testing';
import { AwsV4Signer } from 'aws4fetch';
import { createR2Store, r2SettingsFromEnv } from '../src/index.ts';

const settings = r2SettingsFromEnv();
if (
  settings.accountId === undefined ||
  settings.bucket === undefined ||
  settings.accessKeyId === undefined ||
  settings.secretAccessKey === undefined
) {
  throw new Error('Set the R2_* settings in the shell to run the suite against a bucket (README).');
}
const store = createR2Store(settings);
const runPrefix = `voice-contract/${Date.now().toString(36)}/`;

/** The Content-Disposition stored with a key, read with a signed HEAD. */
async function storedDisposition(key: string): Promise<string | null> {
  const url = new URL(await store.signGet(key, 60));
  const signer = new AwsV4Signer({
    method: 'HEAD',
    url: `${url.origin}${url.pathname}`,
    accessKeyId: settings.accessKeyId ?? '',
    secretAccessKey: settings.secretAccessKey?.reveal() ?? '',
    service: 's3',
    region: url.searchParams.get('X-Amz-Credential')?.split('/')[2] ?? 'auto',
  });
  const signed = await signer.sign();
  const response = await fetch(signed.url, { method: 'HEAD', headers: signed.headers });
  return response.ok ? response.headers.get('content-disposition') : null;
}

blobStoreContract('r2 (sandbox)', {
  skip: ['clock', 'delete-errors', 'failures'],
  keyPrefix: runPrefix,
  testTimeoutMs: 120_000,
  create: () => {
    const driver: BlobStoreDriver = {
      storedDisposition,
      uploadThroughSignedUrl: async (url, upload) => {
        const response = await fetch(url, {
          method: 'PUT',
          headers: { 'content-type': upload.contentType },
          body: upload.body,
        });
        await response.body?.cancel();
        return response.ok;
      },
      downloadThroughSignedUrl: async (url) => {
        const response = await fetch(url);
        if (!response.ok) return null;
        return {
          body: new Uint8Array(await response.arrayBuffer()),
          contentType: response.headers.get('content-type') ?? '',
          disposition: response.headers.get('content-disposition') ?? '',
        };
      },
    };
    return { subject: store, driver };
  },
});

afterAll(async () => {
  await store.deletePrefix(runPrefix);
});
