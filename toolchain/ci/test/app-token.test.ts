// The merge bot's GitHub App token (src/app-token.ts), against a fake GitHub API and keys made for
// each run. No key is ever committed.

import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from '@devresponse/voice-testing';
import { API_VERSION, type AppToken, appJwt, type Fetch, mintAppToken, writeOutputs } from '../src/app-token.ts';

// The key format GitHub hands out for an app: PKCS #1 PEM.
const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const NOW = new Date('2026-12-08T20:00:00Z');
const SECONDS = NOW.getTime() / 1000;
const TOKEN = 'fake-installation-token-for-the-merge-bot-tests';

function decode(part: string | undefined): Record<string, unknown> {
  return JSON.parse(Buffer.from(part ?? '', 'base64url').toString('utf8')) as Record<string, unknown>;
}

interface Call {
  method: string;
  url: string;
  authorization: string;
  version: string;
  body: unknown;
}

/** A fake GitHub API: the answers by "METHOD path", and every call made. Unknown paths answer 404. */
function fakeGitHub(
  answers: Record<string, { status?: number; body: unknown }>,
  base = '',
): { fetch: Fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetcher: Fetch = async (url, init) => {
    const headers = new Headers(init.headers);
    const method = init.method ?? 'GET';
    calls.push({
      method,
      url,
      authorization: headers.get('authorization') ?? '',
      version: headers.get('x-github-api-version') ?? '',
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    const path = new URL(url).pathname.slice(base.length);
    const answer = answers[`${method} ${path}`] ?? { status: 404, body: { message: 'Not Found' } };
    return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200 });
  };
  return { fetch: fetcher, calls };
}

const HAPPY = {
  'GET /app': { body: { id: 1234567, slug: 'voice-merge-bot' } },
  'GET /repos/devresponse/devresponsevoice/installation': { body: { id: 42 } },
  'POST /app/installations/42/access_tokens': {
    status: 201,
    body: { token: TOKEN, expires_at: '2026-12-08T21:00:00Z' },
  },
  'GET /users/voice-merge-bot%5Bbot%5D': { body: { id: 987654, login: 'voice-merge-bot[bot]' } },
};

const options = { appId: '1234567', privateKey, repository: 'devresponse/devresponsevoice', now: NOW };

describe('the app JSON Web Token', () => {
  it('is RS256, signed with the app key, for the app ID, valid from a minute ago for ten minutes', () => {
    const jwt = appJwt('1234567', privateKey, NOW);
    const [header, payload, signature] = jwt.split('.');
    expect(decode(header)).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(decode(payload)).toEqual({ iat: SECONDS - 60, exp: SECONDS + 540, iss: 1234567 });
    const signed = verify(
      'sha256',
      Buffer.from(`${header}.${payload}`),
      publicKey,
      Buffer.from(signature ?? '', 'base64url'),
    );
    expect(signed).toBe(true);
  });

  it('accepts the key as PKCS #8 too', () => {
    const { privateKey: pkcs8 } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    expect(appJwt('1', pkcs8, NOW).split('.')).toHaveLength(3);
  });

  it('refuses an app ID that is not a number, a key that is not a key, and a key that is not RSA', () => {
    expect(() => appJwt('voice-merge-bot', privateKey, NOW)).toThrow(/numeric ID/);
    expect(() => appJwt('1', 'not a key', NOW)).toThrow(/paste the whole \.pem file/);
    const { privateKey: ec } = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    expect(() => appJwt('1', ec, NOW)).toThrow(/not an RSA key/);
  });

  it('never quotes the key when it refuses one', () => {
    const broken = privateKey.slice(0, 200);
    try {
      appJwt('1', broken, NOW);
      throw new Error('accepted a broken key');
    } catch (error) {
      expect(String(error)).not.toContain(broken.slice(40, 80));
    }
  });
});

describe('minting the token', () => {
  it('asks for a token that can only write this one repository, and commits as the app bot', async () => {
    const github = fakeGitHub(HAPPY);
    const result = await mintAppToken({ ...options, fetch: github.fetch });
    expect(result).toEqual({
      token: TOKEN,
      name: 'voice-merge-bot[bot]',
      email: '987654+voice-merge-bot[bot]@users.noreply.github.com',
      expiresAt: '2026-12-08T21:00:00Z',
    });
    const post = github.calls.find((call) => call.method === 'POST');
    expect(post?.url).toBe('https://api.github.com/app/installations/42/access_tokens');
    expect(post?.body).toEqual({ repositories: ['devresponsevoice'], permissions: { contents: 'write' } });
  });

  it('authenticates as the app with the JSON Web Token, and reads the bot user with the new token', async () => {
    const github = fakeGitHub(HAPPY);
    await mintAppToken({ ...options, fetch: github.fetch });
    const jwt = `Bearer ${appJwt('1234567', privateKey, NOW)}`;
    expect(github.calls.map((call) => [call.method, new URL(call.url).pathname, call.authorization])).toEqual([
      ['GET', '/app', jwt],
      ['GET', '/repos/devresponse/devresponsevoice/installation', jwt],
      ['POST', '/app/installations/42/access_tokens', jwt],
      ['GET', '/users/voice-merge-bot%5Bbot%5D', `Bearer ${TOKEN}`],
    ]);
    for (const call of github.calls) expect(call.version).toBe(API_VERSION);
  });

  it("uses the runner's API address, with or without a trailing slash", async () => {
    for (const apiUrl of ['https://ghe.example.test/api/v3', 'https://ghe.example.test/api/v3/']) {
      const github = fakeGitHub(HAPPY, '/api/v3');
      expect((await mintAppToken({ ...options, apiUrl, fetch: github.fetch })).token).toBe(TOKEN);
      expect(github.calls.map((call) => call.url)).toEqual([
        'https://ghe.example.test/api/v3/app',
        'https://ghe.example.test/api/v3/repos/devresponse/devresponsevoice/installation',
        'https://ghe.example.test/api/v3/app/installations/42/access_tokens',
        'https://ghe.example.test/api/v3/users/voice-merge-bot%5Bbot%5D',
      ]);
    }
  });

  it('refuses a repository that is not owner/name before calling GitHub', async () => {
    const github = fakeGitHub(HAPPY);
    for (const repository of ['devresponsevoice', 'a/b/c', '/devresponsevoice']) {
      await expect(mintAppToken({ ...options, repository, fetch: github.fetch })).rejects.toThrow(/owner\/name/);
    }
    expect(github.calls).toHaveLength(0);
  });

  it('says what to check when GitHub refuses a step, and never quotes the JSON Web Token or the token', async () => {
    const cases: [string, { status: number; body: unknown }, RegExp][] = [
      [
        'GET /app',
        { status: 401, body: { message: 'A JSON web token could not be decoded' } },
        /does not belong to the app/,
      ],
      [
        'GET /repos/devresponse/devresponsevoice/installation',
        { status: 404, body: { message: 'Not Found' } },
        /not installed/,
      ],
      [
        'POST /app/installations/42/access_tokens',
        { status: 422, body: { message: 'The permissions requested are not granted to this installation.' } },
        /Contents: Read and write/,
      ],
    ];
    for (const [route, answer, hint] of cases) {
      const github = fakeGitHub({ ...HAPPY, [route]: answer });
      const failure = await mintAppToken({ ...options, fetch: github.fetch }).then(
        () => new Error('minted a token'),
        (error: unknown) => error as Error,
      );
      expect(failure.message).toMatch(hint);
      expect(failure.message).toContain(`GitHub answered ${answer.status}`);
      expect(failure.message).not.toContain(appJwt('1234567', privateKey, NOW).split('.')[2]);
      expect(failure.message).not.toContain(TOKEN);
    }
  });

  it('refuses an answer without the fields it needs', async () => {
    const github = fakeGitHub({ ...HAPPY, 'POST /app/installations/42/access_tokens': { status: 201, body: {} } });
    await expect(mintAppToken({ ...options, fetch: github.fetch })).rejects.toThrow(/has no token/);
  });
});

describe('handing the token on', () => {
  it('masks the token before anything else, then writes it and the identity to the step outputs', () => {
    const folder = mkdtempSync(join(tmpdir(), 'voice-app-token-'));
    try {
      const output = join(folder, 'output');
      const lines: string[] = [];
      const result: AppToken = {
        token: TOKEN,
        name: 'voice-merge-bot[bot]',
        email: '987654+voice-merge-bot[bot]@users.noreply.github.com',
        expiresAt: '2026-12-08T21:00:00Z',
      };
      writeOutputs(result, output, (line) => lines.push(line));
      expect(lines[0]).toBe(`::add-mask::${TOKEN}`);
      expect(lines.slice(1).join('\n')).not.toContain(TOKEN);
      expect(readFileSync(output, 'utf8')).toBe(
        `token=${TOKEN}\nname=voice-merge-bot[bot]\nemail=987654+voice-merge-bot[bot]@users.noreply.github.com\n`,
      );
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('imports only node: modules, so the job that can write runs it without installing anything', () => {
    const source = readFileSync(resolve(import.meta.dirname, '../src/app-token.ts'), 'utf8');
    const imports = [...source.matchAll(/^import .* from '([^']+)';$/gm)].map((match) => match[1]);
    expect(imports.length).toBeGreaterThan(0);
    for (const specifier of imports) expect(specifier).toMatch(/^node:/);
  });
});
