// The AWS KMS key wrapper against keyWrapperContract (7.5), over an HTTP-level fake of KMS, and the
// mapping of KMS exceptions to failure kinds (7.3; contracts Q6).

import { keyWrapperContract } from '@devresponse/voice-contracts/suites';
import { afterAll, beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import { kmsKeyWrapperFromEnv } from '../src/index.ts';
import { failureKind, KmsKeyWrapper } from '../src/kms-key-wrapper.ts';
import { FAKE_KMS_ALIAS, FakeKms } from './fake-kms.ts';

const kms = new FakeKms();
let endpoint = '';

beforeAll(async () => {
  endpoint = await kms.start();
});

afterAll(async () => {
  await kms.close();
});

/** Made-up credentials: the fake checks no signature. */
const TEST_CREDENTIALS = { accessKeyId: 'fake-access-key-id-0001', secretAccessKey: 'fake-secret-access-key-0001' };

function wrapper(timeoutMs = 1_000): KmsKeyWrapper {
  return new KmsKeyWrapper({ keyId: FAKE_KMS_ALIAS, endpoint, credentials: TEST_CREDENTIALS, timeoutMs });
}

keyWrapperContract('kms-aws', {
  create: () => {
    const subject = wrapper(300);
    return {
      subject,
      driver: {
        rotateKey: () => kms.rotate(),
        failNext: (kind) => kms.failNext(kind, 1_000),
      },
      dispose: () => subject.close(),
    };
  },
});

describe('kms-aws', () => {
  it('names the key ARN that wrapped a data key, not the alias, so rows outlive a rotation (7.5)', async () => {
    const subject = wrapper();
    try {
      const wrapped = await subject.wrap(new Uint8Array(32).fill(7), { credential_id: 'cred_1' });
      expect(wrapped.keyId.startsWith('arn:aws:kms:ca-central-1:')).toBe(true);
      expect(wrapped.keyId.includes(':key/')).toBe(true);
    } finally {
      subject.close();
    }
  });

  it('makes one attempt per call: a failure is not retried by the client (7.3)', async () => {
    const subject = wrapper();
    try {
      const before = kms.requests;
      kms.failNext('unavailable');
      await expect(subject.wrap(new Uint8Array(32), { credential_id: 'cred_1' })).rejects.toMatchObject({
        name: 'VendorError',
        kind: 'unavailable',
      });
      expect(kms.requests - before).toBe(1);
    } finally {
      subject.close();
    }
  });

  it('maps KMS exceptions to failure kinds (7.3; contracts Q6)', () => {
    expect(failureKind('ThrottlingException', 400)).toBe('rate_limited');
    expect(failureKind('LimitExceededException', 400)).toBe('quota');
    expect(failureKind('AccessDeniedException', 400)).toBe('auth');
    expect(failureKind('UnrecognizedClientException', 400)).toBe('auth');
    expect(failureKind('InvalidCiphertextException', 400)).toBe('invalid_request');
    expect(failureKind('IncorrectKeyException', 400)).toBe('invalid_request');
    expect(failureKind('NotFoundException', 400)).toBe('not_found');
    expect(failureKind('DisabledException', 400)).toBe('unavailable');
    expect(failureKind('KMSInvalidStateException', 400)).toBe('unavailable');
    expect(failureKind('KMSInternalException', 500)).toBe('unavailable');
    expect(failureKind('ECONNREFUSED', undefined)).toBe('unavailable');
    expect(failureKind(undefined, 503)).toBe('unavailable');
    expect(failureKind(undefined, 402)).toBe('quota');
    expect(failureKind(undefined, 418)).toBe('invalid_request');
  });

  it('is built from its variables, and refuses half an access key', () => {
    const values = {
      KMS_KEY_ID: FAKE_KMS_ALIAS,
      KMS_REGION: 'ca-central-1',
      KMS_AWS_ACCESS_KEY_ID: undefined,
      KMS_AWS_SECRET_ACCESS_KEY: undefined,
      KMS_TIMEOUT_MS: 5_000,
    };
    const built = kmsKeyWrapperFromEnv(values);
    expect(built.id).toBe('kms-aws');
    built.close();
    expect(() => kmsKeyWrapperFromEnv({ ...values, KMS_AWS_ACCESS_KEY_ID: 'fake-access-key-id-0001' })).toThrow(/both/);
  });
});
