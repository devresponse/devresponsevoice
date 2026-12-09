// The S3 API client the R2 and S3 stores share (design 20.2, 20.5 W1-SUPB). Not an adapter of its
// own: `storage-r2` and `storage-s3` build their stores from it and register them. Its HTTP-level
// fake is a test-only export, `@devresponse/voice-adapter-s3-api/fake`.

export {
  amzDate,
  encodeKey,
  type Fetch,
  failureKind,
  S3ApiStore,
  type S3ApiStoreOptions,
  type S3Endpoint,
} from './s3-api.ts';
