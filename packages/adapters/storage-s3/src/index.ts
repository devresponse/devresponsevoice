// Amazon S3, the object storage fallback (7.1), as a BlobStore (10.6). W1-SUPB.

import { type Fetch, S3ApiStore } from '@devresponse/voice-adapter-s3-api';
import { type BlobStore, Secret } from '@devresponse/voice-contracts';
import { env } from './env.ts';

export { type Fetch, S3ApiStore } from '@devresponse/voice-adapter-s3-api';
export { env } from './env.ts';

/** The store's settings: the bucket and its keys, read from `env` by `s3SettingsFromEnv`. */
export interface S3StoreSettings {
  bucket?: string | undefined;
  /** Default `ca-central-1`. */
  region?: string | undefined;
  accessKeyId?: string | undefined;
  secretAccessKey?: Secret | undefined;
  /**
   * The bucket's base URL, ending with `/`. Default: virtual-hosted style,
   * `https://{bucket}.s3.{region}.amazonaws.com/`. Tests and S3-compatible servers set it.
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

/** The settings in the environment (`S3_*`, src/env.ts). */
export function s3SettingsFromEnv(source?: Readonly<Record<string, string | undefined>>): S3StoreSettings {
  const vars = env.read(source);
  return {
    bucket: vars.S3_BUCKET,
    region: vars.S3_REGION,
    accessKeyId: vars.S3_ACCESS_KEY_ID,
    secretAccessKey: vars.S3_SECRET_ACCESS_KEY === undefined ? undefined : new Secret(vars.S3_SECRET_ACCESS_KEY),
  };
}

/**
 * The S3 store, registered as `s3` (`AdapterFactory`, packages/jobs). It holds no organization
 * credential, so it ignores any binding. Missing settings don't stop it from being built: each call
 * then fails as `auth`, naming them (QUESTIONS.md Q2).
 */
export function createS3Store(settings: S3StoreSettings = s3SettingsFromEnv()): BlobStore {
  const region = settings.region ?? 'ca-central-1';
  const missing = [
    settings.bucket === undefined ? 'S3_BUCKET' : null,
    settings.accessKeyId === undefined ? 'S3_ACCESS_KEY_ID' : null,
    settings.secretAccessKey === undefined ? 'S3_SECRET_ACCESS_KEY' : null,
  ].filter((name) => name !== null);
  const { bucket, accessKeyId, secretAccessKey } = settings;
  return new S3ApiStore({
    id: 's3',
    endpoint:
      bucket === undefined || accessKeyId === undefined || secretAccessKey === undefined
        ? { missing }
        : {
            bucketUrl: settings.bucketUrl ?? `https://${bucket}.s3.${region}.amazonaws.com/`,
            bucket,
            region,
            accessKeyId,
            secretAccessKey,
          },
    ...(settings.fetch === undefined ? {} : { fetch: settings.fetch }),
    ...(settings.now === undefined ? {} : { now: settings.now }),
    ...(settings.timeoutMs === undefined ? {} : { timeoutMs: settings.timeoutMs }),
    ...(settings.listPageSize === undefined ? {} : { listPageSize: settings.listPageSize }),
  });
}
