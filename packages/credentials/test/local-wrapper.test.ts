// The local key wrapper against keyWrapperContract (7.5), and its refusal to run in production.

import { keyWrapperContract } from '@devresponse/voice-contracts/suites';
import { describe, expect, it } from '@devresponse/voice-testing';
import { LocalKeyWrapper, LocalWrapperRefusedError, localKeyWrapperFromEnv } from '../src/local-wrapper.ts';
import { testKey } from './helpers.ts';

/** The keys every instance holds, as every process holds the same key; rotation adds the next one. */
const shared: Record<string, Uint8Array> = { k1: testKey(1) };
let rotations = 1;

keyWrapperContract('local', {
  create: () => {
    const subject = new LocalKeyWrapper({ keys: shared, current: 'k1', nodeEnv: 'test' });
    return {
      subject,
      driver: {
        rotateKey: () => {
          rotations += 1;
          const name = `k${rotations}`;
          shared[name] = testKey(rotations);
          subject.addKey(name, testKey(rotations));
          return subject.rotateTo(name);
        },
      },
    };
  },
  // A key in memory has no service that could fail.
  skip: ['failures'],
});

describe('the local key wrapper', () => {
  it('refuses to run where NODE_ENV is production, which the image sets in every deployment (7.5; QUESTIONS.md Q3)', () => {
    expect(() => new LocalKeyWrapper({ keys: { k1: testKey(1) }, current: 'k1', nodeEnv: 'production' })).toThrow(
      LocalWrapperRefusedError,
    );
    const key = btoa(String.fromCharCode(...testKey(2)));
    expect(() => localKeyWrapperFromEnv({ CREDENTIALS_LOCAL_KEY: key, NODE_ENV: 'production' })).toThrow(
      LocalWrapperRefusedError,
    );
  });

  it('is built from CREDENTIALS_LOCAL_KEY elsewhere, and needs it', async () => {
    const key = btoa(String.fromCharCode(...testKey(2)));
    const wrapper = localKeyWrapperFromEnv({ CREDENTIALS_LOCAL_KEY: key, NODE_ENV: undefined });
    const data = testKey(9);
    const wrapped = await wrapper.wrap(data, { row: '1' });
    expect(wrapped.keyId).toBe('local:env');
    expect(Array.from(await wrapper.unwrap(wrapped, { row: '1' }))).toEqual(Array.from(data));
    expect(() => localKeyWrapperFromEnv({ CREDENTIALS_LOCAL_KEY: undefined, NODE_ENV: 'development' })).toThrow(
      /CREDENTIALS_LOCAL_KEY/,
    );
  });

  it('refuses a key it does not hold', async () => {
    const one = new LocalKeyWrapper({ keys: { k1: testKey(1) }, current: 'k1', nodeEnv: 'test' });
    const other = new LocalKeyWrapper({ keys: { k9: testKey(9) }, current: 'k9', nodeEnv: 'test' });
    const wrapped = await other.wrap(testKey(3), { row: '1' });
    await expect(one.unwrap(wrapped, { row: '1' })).rejects.toMatchObject({ name: 'VendorError' });
  });
});
