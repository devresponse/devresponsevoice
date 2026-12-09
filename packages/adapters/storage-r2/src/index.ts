// Cloudflare R2, the live object storage (7.1), as a BlobStore (10.6) over R2's S3 API. W1-SUPB.

import { type BlobStore, Secret } from '@devresponse/voice-contracts';
import { env } from './env.ts';
import { type Fetch, S3ApiStore } from './s3-api.ts';

export { env } from './env.ts';
export { type Fetch, S3ApiStore } from './s3-api.ts';

/** The store's settings: the account, the bucket and its keys, read from `env` by `r2SettingsFromEnv`. */
export interface R2StoreSettings {
  accountId?: string | undefined;
  bucket?: string | undefined;
  accessKeyId?: string | undefined;
  secretAccessKey?: Secret | undefined;
  /**
   * The bucket's base URL, ending with `/`. Default: path style on the account's endpoint,
   * `https://{account}.r2.cloudflarestorage.com/{bucket}/`, as R2's documentation uses it.
   */
  bucketUrl?: string | undefined;
  /** Default: the global `fetch`. */
  fetch?: Fetch;
  /** The signing clock. Default: the system clock. */
  now?: () => Date;
  /** See S3ApiStoreOptions.timeoutMs. Default 60,000. */
  timeoutMs?: number;
  /** See S3ApiStoreOptions.listPageSize. Default 1,000. */
  listPageSize?: number;
}

/** The settings in the environment (`R2_*`, src/env.ts). */
export function r2SettingsFromEnv(source?: Readonly<Record<string, string | undefined>>): R2StoreSettings {
  const vars = env.read(source);
  return {
    accountId: vars.R2_ACCOUNT_ID,
    bucket: vars.R2_BUCKET,
    accessKeyId: vars.R2_ACCESS_KEY_ID,
    secretAccessKey: vars.R2_SECRET_ACCESS_KEY === undefined ? undefined : new Secret(vars.R2_SECRET_ACCESS_KEY),
  };
}

/**
 * The R2 store, registered as `r2` (`AdapterFactory`, packages/jobs). It holds no organization
 * credential, so it ignores any binding. Missing settings don't stop it from being built: each call
 * then fails as `auth`, naming them (QUESTIONS.md Q2). R2 signs with the region `auto`.
 */
export function createR2Store(settings: R2StoreSettings = r2SettingsFromEnv()): BlobStore {
  const { accountId, bucket, accessKeyId, secretAccessKey } = settings;
  const missing = [
    accountId === undefined && settings.bucketUrl === undefined ? 'R2_ACCOUNT_ID' : null,
    bucket === undefined ? 'R2_BUCKET' : null,
    accessKeyId === undefined ? 'R2_ACCESS_KEY_ID' : null,
    secretAccessKey === undefined ? 'R2_SECRET_ACCESS_KEY' : null,
  ].filter((name) => name !== null);
  const bucketUrl =
    settings.bucketUrl ??
    (accountId === undefined || bucket === undefined
      ? undefined
      : `https://${accountId}.r2.cloudflarestorage.com/${bucket}/`);
  return new S3ApiStore({
    id: 'r2',
    endpoint:
      bucketUrl === undefined || bucket === undefined || accessKeyId === undefined || secretAccessKey === undefined
        ? { missing }
        : { bucketUrl, bucket, region: 'auto', accessKeyId, secretAccessKey },
    ...(settings.fetch === undefined ? {} : { fetch: settings.fetch }),
    ...(settings.now === undefined ? {} : { now: settings.now }),
    ...(settings.timeoutMs === undefined ? {} : { timeoutMs: settings.timeoutMs }),
    ...(settings.listPageSize === undefined ? {} : { listPageSize: settings.listPageSize }),
  });
}
