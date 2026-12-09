// @devresponse/voice-adapter-kms-aws: the AWS KMS KeyWrapper (W1-CRED, design 7.5).

import { env, type KmsEnvValues } from './env.ts';
import { KmsKeyWrapper } from './kms-key-wrapper.ts';

export { env as kmsEnv, type KmsEnvValues } from './env.ts';
export * from './kms-key-wrapper.ts';

/**
 * The wrapper the edge and the runner use, from this package's variables (`env.read()` by default).
 * Throws when only one of the two access key variables is set.
 */
export function kmsKeyWrapperFromEnv(values: KmsEnvValues = env.read()): KmsKeyWrapper {
  const id = values.KMS_AWS_ACCESS_KEY_ID;
  const secret = values.KMS_AWS_SECRET_ACCESS_KEY;
  if ((id === undefined) !== (secret === undefined)) {
    throw new TypeError('Set both KMS_AWS_ACCESS_KEY_ID and KMS_AWS_SECRET_ACCESS_KEY, or neither');
  }
  return new KmsKeyWrapper({
    keyId: values.KMS_KEY_ID,
    region: values.KMS_REGION,
    timeoutMs: values.KMS_TIMEOUT_MS,
    ...(id === undefined || secret === undefined ? {} : { credentials: { accessKeyId: id, secretAccessKey: secret } }),
  });
}
