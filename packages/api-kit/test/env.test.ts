import { ConfigError, checkEnv } from '@devresponse/voice-core';
import { describe, expect, it } from '@devresponse/voice-testing';
import { env } from '../src/env.ts';

const declared = [{ package: '@devresponse/voice-api-kit', declaration: env }];
const KIT = { KIT_URL: 'https://kit.example.test' };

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
    const kit = (value: string) => env.read({ KIT_URL: value }).KIT_URL;
    expect(kit('https://kit.example.test')).toBe('https://kit.example.test');
    expect(kit('http://127.0.0.1:3000')).toBe('http://127.0.0.1:3000');
    expect(() => kit('http://kit.example.test')).toThrow(ConfigError);
  });
});
