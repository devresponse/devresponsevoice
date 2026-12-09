# packages/adapters/kms-aws

`@devresponse/voice-adapter-kms-aws` (W1-CRED; design 7.5, 12; contracts Q11): the AWS KMS `KeyWrapper`. It wraps each organization credential row's 256-bit data key with our own key in AWS KMS (ca-central-1, imported key material), the row's IDs as the encryption context, so a wrapped key unwraps only for its own row. The credentials package caches unwrapped data keys, so KMS is not on the call path.

- `KmsKeyWrapper`: `wrap` is KMS `Encrypt`, `unwrap` is KMS `Decrypt` naming the key the row was wrapped with. A wrapped key names the key's ARN, not the alias, so pointing the alias at a new key rotates without re-wrapping.
- One attempt per call, with a time limit (`KMS_TIMEOUT_MS`); failures are `VendorError`s: throttling `rate_limited`, `LimitExceededException` `quota`, refused credentials `auth`, a bad ciphertext or context `invalid_request`, KMS's own failures and a disabled key `unavailable`.
- `kmsKeyWrapperFromEnv()`: from `KMS_KEY_ID`, `KMS_REGION` (default ca-central-1), and `KMS_AWS_ACCESS_KEY_ID` with `KMS_AWS_SECRET_ACCESS_KEY` (an IAM user allowed only `kms:Encrypt` and `kms:Decrypt` on that key), or the AWS SDK's default chain without them.

## Testing

`bun test packages/adapters/kms-aws` and `node toolchain/testing/src/run-node.ts packages/adapters/kms-aws`. `test/fake-kms.ts` is an HTTP-level fake of KMS's `Encrypt` and `Decrypt` (AWS JSON 1.1), with aliases, rotation and injected failures; the adapter passes `keyWrapperContract` against it with every feature. No AWS account or real key is used.
