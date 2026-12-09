import { ConfigError, checkEnv } from '@devresponse/voice-core';
import { describe, expect, it } from '@devresponse/voice-testing';
import { env } from '../src/env.ts';

const declared = [{ package: '@devresponse/voice-api-kit', declaration: env }];
// Made at run time, so no secret-looking literal sits in the file (AGENTS.md "Secrets and data").
const SECRET_A = 'a'.repeat(43);
const SECRET_B = 'b'.repeat(43);
const KIT = { KIT_URL: 'https://kit.example.test', CALL_TOKEN_KEYS: `k1:${SECRET_A}` };

describe("the API kit's settings (QUESTIONS.md Q14)", () => {
  it('asks the edge and the runner for the kit, never the parser', () => {
    expect(() => checkEnv(declared, 'edge', {})).toThrow(ConfigError);
    expect(() => checkEnv(declared, 'runner', {})).toThrow(ConfigError);
    expect(checkEnv(declared, 'runner', KIT)).toMatchObject({ KIT_URL: 'https://kit.example.test' });
    expect('KIT_URL' in checkEnv(declared, 'parser', {})).toBe(false);
  });

  it('takes the public origin as an https origin, or http on this computer, and leaves it unset by default', () => {
    expect(env.read(KIT).VOICE_PUBLIC_ORIGIN).toBeUndefined();
    const origin = (value: string) => env.read({ ...KIT, VOICE_PUBLIC_ORIGIN: value }).VOICE_PUBLIC_ORIGIN;
    expect(origin('https://voice.example.test')).toBe('https://voice.example.test');
    expect(origin('https://voice.example.test:8443')).toBe('https://voice.example.test:8443');
    expect(origin('http://localhost:8080')).toBe('http://localhost:8080');
    for (const refused of [
      'http://voice.example.test',
      'https://voice.example.test/',
      'https://voice.example.test/hooks',
      'https://voice.example.test?x=1',
      'ftp://voice.example.test',
    ]) {
      expect(() => origin(refused)).toThrow(ConfigError);
    }
  });

  it('takes the kit over https, or over http on this computer only', () => {
    const kit = (value: string) => env.read({ ...KIT, KIT_URL: value }).KIT_URL;
    expect(kit('https://kit.example.test')).toBe('https://kit.example.test');
    expect(kit('http://127.0.0.1:3000')).toBe('http://127.0.0.1:3000');
    expect(() => kit('http://kit.example.test')).toThrow(ConfigError);
  });

  it('takes one or two call token keys, newest first, and never repeats a secret in its refusal (QUESTIONS.md Q16)', () => {
    expect(() => env.read({ KIT_URL: 'https://kit.example.test' })).toThrow(ConfigError);
    expect(env.read(KIT).CALL_TOKEN_KEYS).toBe(`k1:${SECRET_A}`);
    expect(env.read({ ...KIT, CALL_TOKEN_KEYS: `k2:${SECRET_B},k1:${SECRET_A}` }).CALL_TOKEN_KEYS).toBe(
      `k2:${SECRET_B},k1:${SECRET_A}`,
    );
    for (const refused of [
      '',
      SECRET_A,
      `k1:${'a'.repeat(42)}`,
      `k1:${SECRET_A},k1:${SECRET_B}`,
      `k3:${SECRET_A},k2:${SECRET_B},k1:${SECRET_A}`,
      `bad kid:${SECRET_A}`,
      `k1:${'a'.repeat(21)} ${'a'.repeat(22)}`,
    ]) {
      let message = '';
      try {
        env.read({ ...KIT, CALL_TOKEN_KEYS: refused });
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        message = (error as Error).message;
      }
      expect(message).toContain('CALL_TOKEN_KEYS');
      expect(message).not.toContain(SECRET_A);
      expect(message).not.toContain(SECRET_B);
      expect(message).not.toContain('a'.repeat(42));
    }
  });
});
