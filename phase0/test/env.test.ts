import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from '@devresponse/voice-testing';
import { EnvError, EnvSchema, parseEnvFile, readRawEnv, requireEnv, SECRET_NAMES } from '../src/env.ts';

describe('parseEnvFile', () => {
  it('reads keys and values, and skips blanks, comments and lines without a key', () => {
    const parsed = parseEnvFile(
      ['# a comment', '', 'A=1', '   # indented comment', '  B = two words  ', 'no equals sign', '=novalue', 'C='].join(
        '\n',
      ),
    );
    expect(parsed).toEqual({ A: '1', B: 'two words', C: '' });
  });

  it('keeps everything after the first equals sign', () => {
    expect(parseEnvFile('SECRET=abc=def==\nURL=https://x.example/?a=b&c=d')).toEqual({
      SECRET: 'abc=def==',
      URL: 'https://x.example/?a=b&c=d',
    });
  });

  it('drops one pair of matching quotes and nothing else', () => {
    const parsed = parseEnvFile(
      [
        `A="double quoted"`,
        `B='single quoted'`,
        `C="mismatched'`,
        `D="`,
        `E=""`,
        `F="in "the" middle"`,
        `G= " padded " `,
      ].join('\n'),
    );
    expect(parsed).toEqual({
      A: 'double quoted',
      B: 'single quoted',
      C: `"mismatched'`,
      D: '"',
      E: '',
      F: 'in "the" middle',
      G: ' padded ',
    });
  });

  it('reads Windows line endings without keeping the carriage return', () => {
    expect(parseEnvFile('A=1\r\nB="two"\r\n\r\n# c\r\nC=3')).toEqual({ A: '1', B: 'two', C: '3' });
  });

  it('keeps a hash inside a value, such as in a password', () => {
    expect(parseEnvFile('P0_TRUNK_PASSWORD=Abc#123456789')).toEqual({ P0_TRUNK_PASSWORD: 'Abc#123456789' });
  });

  it('lets the last of two lines for one key win', () => {
    expect(parseEnvFile('A=1\nA=2')).toEqual({ A: '2' });
  });
});

describe('readRawEnv', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase0-env-'));
  const file = join(dir, '.env.local');
  writeFileSync(file, 'P0_PORT=9000\nOPENAI_API_KEY=from-file\nP0_CALLEE_NUMBER=+14155550100\nNOT_OURS=1\n');

  it('lets the shell win over the file, and reads only the variables the schema names', () => {
    const raw = readRawEnv(file, { OPENAI_API_KEY: 'from-shell', NOT_OURS: '2', P0_TWILIO_NUMBER: '+14155550101' });
    expect(raw).toEqual({
      P0_PORT: '9000',
      OPENAI_API_KEY: 'from-shell',
      P0_CALLEE_NUMBER: '+14155550100',
      P0_TWILIO_NUMBER: '+14155550101',
    });
  });

  it('counts an empty value as not set, in the shell and in the file', () => {
    writeFileSync(join(dir, 'empty'), 'OPENAI_API_KEY=\nP0_PORT=9000\n');
    expect(readRawEnv(join(dir, 'empty'), { P0_PORT: '' })).toEqual({});
  });

  it('reads the shell alone when there is no file', () => {
    expect(readRawEnv(join(dir, 'missing'), { P0_PORT: '1234' })).toEqual({ P0_PORT: '1234' });
  });
});

describe('requireEnv', () => {
  const good: Record<string, string> = {
    P0_PUBLIC_URL: 'https://tunnel.example.net',
    OPENAI_API_KEY: 'sk-test-not-a-real-key',
    OPENAI_PROJECT_ID: 'proj_Test123',
    TWILIO_ACCOUNT_SID: `AC${'0a'.repeat(16)}`,
    TWILIO_API_KEY_SID: `SK${'0b'.repeat(16)}`,
    P0_TWILIO_NUMBER: '+14155550100',
    P0_TRUNK_USERNAME: 'p0-user',
    P0_TRUNK_PASSWORD: 'Abcdefgh12345',
    P0_TRUNK_SID: `TK${'0c'.repeat(16)}`,
    P0_TRUNK_DOMAIN: 'p0-test.pstn.twilio.com',
  };

  it('returns the named variables, typed, with defaults for the ones that have them', () => {
    const env = requireEnv({ ...good, P0_PORT: '9001' }, ['P0_PUBLIC_URL', 'P0_PORT', 'P0_TWILIO_NUMBER']);
    expect(env).toEqual({
      P0_PUBLIC_URL: 'https://tunnel.example.net',
      P0_PORT: 9001,
      P0_TWILIO_NUMBER: '+14155550100',
    });
    expect(requireEnv({}, ['P0_PORT', 'P0_KEEP_TRANSCRIPTS'])).toEqual({ P0_PORT: 8787, P0_KEEP_TRANSCRIPTS: '' });
  });

  it('accepts every well-formed value', () => {
    const names = Object.keys(good) as Array<keyof typeof EnvSchema.shape>;
    expect(Object.keys(requireEnv(good, names))).toHaveLength(names.length);
    expect(
      requireEnv({ P0_TRUNK_DOMAIN: 'p0-test.pstn.ashburn.twilio.com' }, ['P0_TRUNK_DOMAIN']).P0_TRUNK_DOMAIN,
    ).toBe('p0-test.pstn.ashburn.twilio.com');
  });

  it('does not return variables it was not asked for', () => {
    expect(requireEnv(good, ['P0_TWILIO_NUMBER'])).toEqual({ P0_TWILIO_NUMBER: '+14155550100' });
  });

  it('names every missing and every malformed variable in one error', () => {
    let message = '';
    try {
      requireEnv({ P0_PUBLIC_URL: 'http://tunnel.example.net/', P0_TWILIO_NUMBER: '4155550100' }, [
        'P0_PUBLIC_URL',
        'OPENAI_API_KEY',
        'P0_TWILIO_NUMBER',
        'TWILIO_AUTH_TOKEN',
      ]);
    } catch (error) {
      expect(error).toBeInstanceOf(EnvError);
      message = (error as Error).message;
    }
    expect(message).toContain('P0_PUBLIC_URL: must be');
    expect(message).toContain('OPENAI_API_KEY: not set');
    expect(message).toContain('P0_TWILIO_NUMBER: must be');
    expect(message).toContain('TWILIO_AUTH_TOKEN: not set');
  });

  it('never puts a value in its message, however the value is malformed', () => {
    const bad: Record<string, string> = {
      P0_PUBLIC_URL: 'https://leaky-tunnel.example.net/with/path',
      P0_PORT: 'leaky-port-70000',
      OPENAI_API_KEY: '',
      OPENAI_PROJECT_ID: 'leaky-project',
      OPENAI_WEBHOOK_SECRET: '',
      TWILIO_ACCOUNT_SID: 'leaky-account',
      TWILIO_API_KEY_SID: 'leaky-key-sid',
      TWILIO_API_KEY_SECRET: '',
      TWILIO_AUTH_TOKEN: '',
      P0_TWILIO_NUMBER: '+1 415 555 0100 leaky',
      P0_CALLEE_NUMBER: 'leaky-callee',
      P0_SECOND_NUMBER: '0000leaky',
      P0_VERIFIED_CALLER_ID: 'leaky',
      P0_TRUNK_USERNAME: 'leaky user name',
      P0_TRUNK_PASSWORD: 'leakyshort',
      P0_TRUNK_SID: 'leaky-trunk',
      P0_TRUNK_DOMAIN: 'leaky.example.com',
      P0_KEEP_TRANSCRIPTS: 'leaky-yes',
    };
    const names = Object.keys(EnvSchema.shape) as Array<keyof typeof EnvSchema.shape>;
    let message = '';
    try {
      requireEnv(bad, names);
    } catch (error) {
      message = (error as Error).message;
    }
    for (const name of names) expect(message).toContain(`  ${name}: must be`);
    expect(message.toLowerCase()).not.toContain('leaky');
    expect(message).not.toContain('70000');
    expect(message).not.toContain('555 0100');
  });

  it('does not echo a secret that breaks a later rule of its schema', () => {
    for (const password of ['alllowercase-secret-1', 'ALLUPPERCASE-SECRET-1', 'NoDigitsInThisSecret']) {
      let message = '';
      try {
        requireEnv({ P0_TRUNK_PASSWORD: password }, ['P0_TRUNK_PASSWORD']);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain('P0_TRUNK_PASSWORD: must be');
      expect(message).not.toContain(password);
    }
  });

  it('refuses a secret shorter than 8 characters, named or not, and says why without the value', () => {
    for (const name of [
      'OPENAI_API_KEY',
      'OPENAI_WEBHOOK_SECRET',
      'TWILIO_API_KEY_SECRET',
      'TWILIO_AUTH_TOKEN',
    ] as const) {
      for (const names of [[name], ['P0_TWILIO_NUMBER']] as const) {
        let message = '';
        try {
          requireEnv({ ...good, [name]: 'zq5-7Kp' }, names);
        } catch (error) {
          expect(error).toBeInstanceOf(EnvError);
          message = (error as Error).message;
        }
        expect(message).toContain(`${name}: must be 8 or more characters`);
        expect(message).toContain('cannot be removed safely');
        expect(message).not.toContain('zq5-7Kp');
      }
      // Eight characters are taken.
      expect(requireEnv({ ...good, [name]: 'zq5-7Kp8' }, [name])[name]).toBe('zq5-7Kp8');
    }
    // A short trunk password that the check does not name is refused the same way.
    expect(() => requireEnv({ ...good, P0_TRUNK_PASSWORD: 'Ab1' }, ['P0_TWILIO_NUMBER'])).toThrow(/P0_TRUNK_PASSWORD/);
  });

  it('lists every variable that holds a secret', () => {
    expect([...SECRET_NAMES].sort()).toEqual(
      [
        'OPENAI_API_KEY',
        'OPENAI_WEBHOOK_SECRET',
        'P0_TRUNK_PASSWORD',
        'TWILIO_API_KEY_SECRET',
        'TWILIO_AUTH_TOKEN',
      ].sort(),
    );
  });
});
