// The merge bot's GitHub App token (review item 3; README, "Protecting main"). The rule on main
// lets only the merge bot's GitHub App push to it, so the merge bot's job that pushes mints a
// token for the app here:
//   APP_ID=<the app's ID> APP_PRIVATE_KEY=<its private key, PEM> bun toolchain/ci/src/app-token.ts
// It signs a JSON Web Token with the app's private key, finds the app's installation on this
// repository (GITHUB_REPOSITORY), and asks for a token that can only write this one repository's
// contents, for an hour. It masks the token in the log and writes it to $GITHUB_OUTPUT as `token`,
// with the commit identity of the app's bot user as `name` and `email`.
// This file imports only node: modules, like generated.ts, so the merge bot's job that may write
// to the repository runs it without installing anything. It never prints the key or the token.

import { createPrivateKey, type KeyObject, sign } from 'node:crypto';
import { appendFileSync } from 'node:fs';

/** What the merge bot pushes with, and who it commits as. */
export interface AppToken {
  token: string;
  /** The app's bot user, such as `voice-merge-bot[bot]`. */
  name: string;
  /** The bot user's no-reply address, which GitHub links to the bot: `<id>+<name>@users.noreply.github.com`. */
  email: string;
  expiresAt: string;
}

/** All the token may do: write the contents of the one repository. */
export const TOKEN_PERMISSIONS: Readonly<Record<string, string>> = { contents: 'write' };

export const API_VERSION = '2022-11-28';

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export interface MintOptions {
  /** The app's numeric ID: the repository variable MERGE_BOT_APP_ID. */
  appId: string;
  /** The app's private key as GitHub hands it out, PEM: the repository secret MERGE_BOT_PRIVATE_KEY. */
  privateKey: string;
  /** `owner/name`, as GITHUB_REPOSITORY gives it. */
  repository: string;
  /** GITHUB_API_URL; GitHub's own API when absent. */
  apiUrl?: string;
  fetch?: Fetch;
  now?: Date;
}

function privateKeyOf(pem: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    // The parser's own message is dropped: it could quote part of the secret.
    throw new Error(
      'MERGE_BOT_PRIVATE_KEY is not a private key: paste the whole .pem file GitHub gave for the app, from "-----BEGIN" to the last "-----".',
    );
  }
  if (key.asymmetricKeyType !== 'rsa') {
    throw new Error('MERGE_BOT_PRIVATE_KEY is not an RSA key: use the private key GitHub generated for the app.');
  }
  return key;
}

/**
 * The JSON Web Token that authenticates as the app, signed RS256. GitHub refuses one that expires
 * more than 10 minutes ahead, so it is issued a minute in the past, for clock drift, and expires
 * nine minutes from now.
 */
export function appJwt(appId: string, privateKey: string, now: Date = new Date()): string {
  if (!/^\d+$/.test(appId)) {
    throw new Error(`MERGE_BOT_APP_ID must be the app's numeric ID, from the app's settings page, not "${appId}".`);
  }
  const key = privateKeyOf(privateKey);
  const issuedAt = Math.floor(now.getTime() / 1000) - 60;
  const part = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${part({ alg: 'RS256', typ: 'JWT' })}.${part({ iat: issuedAt, exp: issuedAt + 600, iss: Number(appId) })}`;
  return `${unsigned}.${sign('sha256', Buffer.from(unsigned), key).toString('base64url')}`;
}

/** What to check when GitHub refuses a step, by step and HTTP status. */
const HINTS: Record<string, Record<number, string>> = {
  app: {
    401: 'The private key does not belong to the app MERGE_BOT_APP_ID names, or the key was revoked.',
  },
  installation: {
    404: 'The app is not installed on this repository: install it, on this repository only.',
  },
  token: {
    422: 'The app may not write contents: give it "Contents: Read and write", then accept the new permission on its installation.',
  },
};

async function github(
  step: string,
  what: string,
  url: string,
  bearer: string,
  fetcher: Fetch,
  body?: unknown,
): Promise<Record<string, unknown>> {
  const response = await fetcher(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${bearer}`,
      'user-agent': 'devresponse-voice-merge-bot',
      'x-github-api-version': API_VERSION,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  if (!response.ok) {
    const message =
      typeof parsed === 'object' && parsed !== null && typeof (parsed as { message?: unknown }).message === 'string'
        ? ` (${(parsed as { message: string }).message})`
        : '';
    const hint = HINTS[step]?.[response.status];
    throw new Error(`Could not ${what}: GitHub answered ${response.status}${message}.${hint ? ` ${hint}` : ''}`);
  }
  if (typeof parsed !== 'object' || parsed === null) throw new Error(`Could not ${what}: GitHub's answer is not JSON.`);
  return parsed as Record<string, unknown>;
}

function text(answer: Record<string, unknown>, name: string, what: string): string {
  const value = answer[name];
  if (typeof value !== 'string' || value === '') throw new Error(`Could not ${what}: GitHub's answer has no ${name}.`);
  return value;
}

function number(answer: Record<string, unknown>, name: string, what: string): number {
  const value = answer[name];
  if (typeof value !== 'number') throw new Error(`Could not ${what}: GitHub's answer has no ${name}.`);
  return value;
}

/** Mints the merge bot's token: one repository, contents only, one hour. */
export async function mintAppToken(options: MintOptions): Promise<AppToken> {
  const [owner, name, ...rest] = options.repository.split('/');
  if (!owner || !name || rest.length > 0) {
    throw new Error(`GITHUB_REPOSITORY must be owner/name, not "${options.repository}".`);
  }
  const api = (options.apiUrl || 'https://api.github.com').replace(/\/+$/, '');
  const fetcher = options.fetch ?? fetch;
  const jwt = appJwt(options.appId, options.privateKey, options.now);

  const what = {
    app: 'read the app MERGE_BOT_APP_ID names',
    installation: `find the app's installation on ${owner}/${name}`,
    token: 'create a token for the installation',
    bot: "read the app's bot user",
  };
  const app = await github('app', what.app, `${api}/app`, jwt, fetcher);
  const slug = text(app, 'slug', what.app);
  const installation = await github(
    'installation',
    what.installation,
    `${api}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/installation`,
    jwt,
    fetcher,
  );
  const installationId = number(installation, 'id', what.installation);
  const created = await github(
    'token',
    what.token,
    `${api}/app/installations/${installationId}/access_tokens`,
    jwt,
    fetcher,
    { repositories: [name], permissions: TOKEN_PERMISSIONS },
  );
  const token = text(created, 'token', what.token);
  const expiresAt = text(created, 'expires_at', what.token);
  const login = `${slug}[bot]`;
  const bot = await github('bot', what.bot, `${api}/users/${encodeURIComponent(login)}`, token, fetcher);
  return { token, name: login, email: `${number(bot, 'id', what.bot)}+${login}@users.noreply.github.com`, expiresAt };
}

/** Masks the token in the log first, then hands the token and the identity to the job's next steps. */
export function writeOutputs(result: AppToken, outputFile: string, log: (line: string) => void = console.log): void {
  log(`::add-mask::${result.token}`);
  appendFileSync(outputFile, `token=${result.token}\nname=${result.name}\nemail=${result.email}\n`);
  log(
    `The merge bot commits as ${result.name}. Its token can write this repository's contents until ${result.expiresAt}.`,
  );
}

async function main(): Promise<number> {
  const { APP_ID, APP_PRIVATE_KEY, GITHUB_REPOSITORY, GITHUB_API_URL, GITHUB_OUTPUT } = process.env;
  if (!APP_ID || !APP_PRIVATE_KEY) {
    console.error(
      '::error::APP_ID and APP_PRIVATE_KEY must be set: the variable MERGE_BOT_APP_ID and the secret MERGE_BOT_PRIVATE_KEY (toolchain/ci/README.md, "Protecting main").',
    );
    return 2;
  }
  if (!GITHUB_REPOSITORY || !GITHUB_OUTPUT) {
    console.error('::error::GITHUB_REPOSITORY and GITHUB_OUTPUT must be set; this runs in a GitHub Actions job.');
    return 2;
  }
  try {
    const result = await mintAppToken({
      appId: APP_ID.trim(),
      privateKey: APP_PRIVATE_KEY,
      repository: GITHUB_REPOSITORY,
      ...(GITHUB_API_URL ? { apiUrl: GITHUB_API_URL } : {}),
    });
    writeOutputs(result, GITHUB_OUTPUT);
    return 0;
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (import.meta.main) process.exitCode = await main();
