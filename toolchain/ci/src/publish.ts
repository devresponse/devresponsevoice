// Publishes the images CI checked on main to GitHub's container registry (design 9.3; infra
// QUESTIONS.md Q3: production runs the exact image staging tested, Yuri, 9 December 2026).
//   GITHUB_TOKEN=<the job's token> bun toolchain/ci/src/publish.ts <folder>
// The folder holds voice-bun.tar and voice-node.tar, which the image job saved once its check
// passed, so what is published is the image that was checked, never a rebuild. For a commit that is
// main's head:
//   1. each image is pushed as `sha-<commit>-<runtime>`, unless the registry has that tag already:
//      the first image published for a commit keeps its tag, so a digest never loses its commit;
//   2. while the commit is still main's head, `main-bun` and `main-node` are pointed at exactly
//      those manifests, copied byte for byte, so each pair of tags names one digest.
// Staging follows `main-bun`. Production runs a digest a person promotes, and finds its commit by
// the `sha-` tag beside it (infra/runbook.md, "Promote to production").
// Nothing is published for a commit main has moved past, or by the push run of the merge bot's own
// commit: the run the merge bot starts publishes that commit, with the lock frozen.
// This file imports only node: modules and other files that do, so the job that can write packages
// installs nothing and runs no dependency. It never prints a token.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { API_VERSION, type Fetch } from './app-token.ts';
import { isRegeneration } from './generated.ts';

export type { Fetch };

/** Where the images go (infra/src/topology.ts, `IMAGE`): the repository owner's namespace on GHCR. */
export const IMAGE = 'ghcr.io/devresponse/devresponsevoice';

export const RUNTIMES = ['bun', 'node'] as const;
export type Runtime = (typeof RUNTIMES)[number];

/** The tag that names the commit an image was built from. */
export const shaTag = (commit: string, runtime: Runtime): string => `sha-${commit}-${runtime}`;

/** The tag that follows main's newest checked image. Staging runs `main-bun` (infra/src/topology.ts). */
export const mainTag = (runtime: Runtime): string => `main-${runtime}`;

/** The file in the folder that holds the image the image job checked for this runtime. */
export const imageFile = (runtime: Runtime): string => `voice-${runtime}.tar`;

/** The label the image job builds with (ci.yml): the commit the image was built from. */
export const REVISION_LABEL = 'org.opencontainers.image.revision';

/** What a tag may name: an image manifest, or an index of them, in the OCI or the Docker format. */
export const MANIFEST_TYPES: readonly string[] = [
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
];

const USER_AGENT = 'devresponse-voice-ci';

/** The run, as GitHub Actions describes it. */
export interface RunFacts {
  /** GITHUB_EVENT_NAME. */
  event: string;
  /** GITHUB_REF. */
  ref: string;
  /** GITHUB_SHA: the commit this run checked. */
  commit: string;
  /** main's newest commit, read now. */
  head: string;
  /** The commit changed only generated files: the merge bot's own commit (generated.ts). */
  regeneration: boolean;
}

export type Decision = { publish: true } | { publish: false; reason: string };

/** Whether this run publishes its images. */
export function decide(run: RunFacts): Decision {
  if (run.ref !== 'refs/heads/main') return { publish: false, reason: `${run.ref} is not main` };
  if (run.event !== 'push' && run.event !== 'workflow_dispatch') {
    return { publish: false, reason: `a ${run.event} run publishes nothing` };
  }
  if (run.event === 'push' && run.regeneration) {
    return {
      publish: false,
      reason: "this is the merge bot's own commit, and the run the merge bot starts publishes it, with the lock frozen",
    };
  }
  if (run.commit !== run.head) {
    return { publish: false, reason: `main has moved on to ${run.head}, and the run for that commit publishes` };
  }
  return { publish: true };
}

/** A manifest exactly as the registry holds it. */
export interface Manifest {
  /** The type the registry stored it with, which a copy sends again. */
  mediaType: string;
  /** `sha256:<hex>` of the bytes: the digest that names it. */
  digest: string;
  bytes: Uint8Array;
}

/** The registry refused or failed a request. */
export class RegistryError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'RegistryError';
    this.status = status;
  }
}

/** The two calls of the registry's API that publishing needs. */
export interface Registry {
  /** The manifest a tag or a digest names, or undefined when the registry has none. */
  manifest(reference: string): Promise<Manifest | undefined>;
  /** Stores the manifest's exact bytes under the tag, so the tag names the same digest. */
  putManifest(tag: string, manifest: Manifest): Promise<void>;
}

export interface RegistryOptions {
  /** `<host>/<name>`, such as IMAGE. */
  image: string;
  /** Credentials for the registry's token service: on GHCR, the actor and the job's token. */
  username?: string;
  password?: string;
  /** `http` only for a registry on this machine, in a test. */
  scheme?: 'https' | 'http';
  fetch?: Fetch;
}

export const digestOf = (bytes: Uint8Array): string => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

/** The parameters of a `WWW-Authenticate: Bearer realm="…",service="…"` challenge, or undefined. */
export function bearerChallenge(header: string | null): Record<string, string> | undefined {
  if (!header || !/^bearer\s/i.test(header)) return undefined;
  const params: Record<string, string> = {};
  for (const [, key, value] of header.slice(7).matchAll(/([a-z]+)="([^"]*)"/gi)) {
    if (key !== undefined && value !== undefined) params[key.toLowerCase()] = value;
  }
  return params.realm ? params : undefined;
}

/** ` (CODE: message)` from a registry's error body, or nothing. */
function registryMessage(body: string): string {
  try {
    const parsed = JSON.parse(body) as { errors?: { code?: unknown; message?: unknown }[] };
    const first = parsed.errors?.[0];
    if (first && typeof first.code === 'string') {
      return ` (${first.code}${typeof first.message === 'string' ? `: ${first.message}` : ''})`;
    }
  } catch {
    // Not JSON: say nothing more than the status.
  }
  return '';
}

/** The registry API for one image, logging in with the token service its first refusal names. */
export function createRegistry(options: RegistryOptions): Registry {
  const slash = options.image.indexOf('/');
  const host = options.image.slice(0, slash);
  const name = options.image.slice(slash + 1);
  if (slash <= 0 || name === '') throw new Error(`The image must be <host>/<name>, not "${options.image}".`);
  const manifests = `${options.scheme ?? 'https'}://${host}/v2/${name}/manifests`;
  const fetcher = options.fetch ?? fetch;
  let authorization: string | undefined;

  async function logIn(challenge: Record<string, string>): Promise<void> {
    const url = new URL(challenge.realm ?? '');
    if (challenge.service) url.searchParams.set('service', challenge.service);
    url.searchParams.set('scope', `repository:${name}:pull,push`);
    const headers: Record<string, string> = { 'user-agent': USER_AGENT };
    if (options.username !== undefined && options.password !== undefined) {
      headers.authorization = `Basic ${Buffer.from(`${options.username}:${options.password}`).toString('base64')}`;
    }
    const response = await fetcher(url.toString(), { method: 'GET', headers });
    const body = await response.text();
    if (!response.ok) {
      throw new RegistryError(
        `${host} refused a token to read and write ${name}: it answered ${response.status}${registryMessage(body)}. The job needs "packages: write", and a package that exists already must give this repository write access (toolchain/ci/runbook.md, "Publish the checked images" fails).`,
        response.status,
      );
    }
    let token: unknown;
    try {
      const parsed = JSON.parse(body) as { token?: unknown; access_token?: unknown };
      token = parsed.token ?? parsed.access_token;
    } catch {
      token = undefined;
    }
    if (typeof token !== 'string' || token === '')
      throw new RegistryError(`${host}'s token service sent no token.`, 502);
    authorization = `Bearer ${token}`;
  }

  async function send(
    method: 'GET' | 'PUT',
    reference: string,
    extra: Record<string, string>,
    body?: Uint8Array,
  ): Promise<Response> {
    for (let attempt = 0; ; attempt += 1) {
      const headers: Record<string, string> = { 'user-agent': USER_AGENT, ...extra };
      if (authorization) headers.authorization = authorization;
      const response = await fetcher(`${manifests}/${reference}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body }),
      });
      const challenge = response.status === 401 ? bearerChallenge(response.headers.get('www-authenticate')) : undefined;
      if (attempt > 0 || challenge === undefined) return response;
      await response.arrayBuffer();
      await logIn(challenge);
    }
  }

  return {
    async manifest(reference) {
      const response = await send('GET', reference, { accept: MANIFEST_TYPES.join(', ') });
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (response.status === 404) return undefined;
      if (!response.ok) {
        throw new RegistryError(
          `Could not read ${options.image}:${reference}: the registry answered ${response.status}${registryMessage(new TextDecoder().decode(bytes))}.`,
          response.status,
        );
      }
      const mediaType = (response.headers.get('content-type') ?? '').split(';')[0]?.trim() ?? '';
      if (!MANIFEST_TYPES.includes(mediaType)) {
        throw new RegistryError(
          `${options.image}:${reference} is ${mediaType || 'of no stated type'}, not an image manifest or an index of them.`,
          502,
        );
      }
      const digest = digestOf(bytes);
      const stated = response.headers.get('docker-content-digest');
      if (stated !== null && stated !== digest) {
        throw new RegistryError(
          `The registry says ${options.image}:${reference} is ${stated}, but the bytes it sent are ${digest}.`,
          502,
        );
      }
      return { mediaType, digest, bytes };
    },

    async putManifest(tag, manifest) {
      const response = await send('PUT', tag, { 'content-type': manifest.mediaType }, manifest.bytes);
      const body = await response.text();
      if (!response.ok) {
        throw new RegistryError(
          `Could not point ${options.image}:${tag} at ${manifest.digest}: the registry answered ${response.status}${registryMessage(body)}.`,
          response.status,
        );
      }
      const stated = response.headers.get('docker-content-digest');
      if (stated !== null && stated !== manifest.digest) {
        throw new RegistryError(
          `The registry stored ${options.image}:${tag} as ${stated}, not ${manifest.digest}: it changed the manifest.`,
          502,
        );
      }
    },
  };
}

/** How often and how far apart `moveTag` reads a tag back. */
const READ_BACK = { tries: 10, everyMs: 3_000 };

/**
 * Points a tag at the manifest and reads it back. GitHub's registry can answer with the tag's old image
 * for a moment after it stored the new one, so a different answer is asked again before it fails.
 */
export async function moveTag(
  registry: Registry,
  image: string,
  tag: string,
  manifest: Manifest,
  wait: (ms: number) => Promise<unknown> = sleep,
): Promise<void> {
  await registry.putManifest(tag, manifest);
  let named: string | undefined;
  for (let i = 0; i < READ_BACK.tries; i++) {
    if (i > 0) await wait(READ_BACK.everyMs);
    named = (await registry.manifest(tag))?.digest;
    if (named === manifest.digest) return;
  }
  throw new Error(`${image}:${tag} names ${named ?? 'nothing'} after the copy, not ${manifest.digest}.`);
}

export interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** Runs `docker` with these arguments, and the input on its standard input. */
export type Docker = (args: readonly string[], input?: string) => CommandResult;

export const docker: Docker = (args, input) => {
  const result = spawnSync('docker', args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...(input === undefined ? {} : { input }),
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
};

function must(run: Docker, args: readonly string[], what: string, input?: string): string {
  const result = run(args, input);
  if (result.status !== 0) {
    const output = (result.stderr || result.stdout).trim();
    throw new Error(`Could not ${what}: docker ${args[0]} exited with ${result.status}.${output ? `\n${output}` : ''}`);
  }
  return result.stdout;
}

export interface LoadOptions {
  docker: Docker;
  folder: string;
  runtime: Runtime;
  commit: string;
}

/**
 * Loads the image the image job saved for this runtime, and refuses it unless it was built from the
 * commit. Returns its local name, `voice:<runtime>`.
 */
export function loadImage(options: LoadOptions): string {
  const file = join(options.folder, imageFile(options.runtime));
  if (!existsSync(file)) {
    throw new Error(`${file} is missing: on main's runs the image job saves each image it checked (ci.yml).`);
  }
  const local = `voice:${options.runtime}`;
  must(options.docker, ['load', '--input', file], `load ${file}`);
  const inspected = must(
    options.docker,
    ['image', 'inspect', '--format', '{{json .Config.Labels}}', local],
    `read the labels of ${local}, which ${file} should hold`,
  );
  const labels = JSON.parse(inspected.trim() || 'null') as Record<string, string> | null;
  const revision = labels?.[REVISION_LABEL];
  if (revision !== options.commit) {
    throw new Error(
      `${local} was built from ${revision ? `commit ${revision}` : 'a commit it does not name'}, not ${options.commit}: it is not published under this commit's tag.`,
    );
  }
  return local;
}

export interface PublishOptions {
  /** The commit this run checked: GITHUB_SHA. */
  commit: string;
  /** The folder holding voice-bun.tar and voice-node.tar. */
  folder: string;
  registry: Registry;
  docker: Docker;
  /** Whether the commit is still main's head. Asked once both images are published. */
  isHead: () => Promise<boolean>;
  /** IMAGE, unless a test publishes elsewhere. */
  image?: string;
  log?: (line: string) => void;
}

export interface Published {
  runtime: Runtime;
  /** `sha-<commit>-<runtime>`. */
  tag: string;
  /** The digest the tag names: what staging runs and a person promotes. */
  digest: string;
  /** False when the registry had the tag already, from an earlier run for the same commit. */
  pushed: boolean;
  /** True once `main-<runtime>` names the same digest. */
  movedMain: boolean;
}

/**
 * Publishes both images, then moves `main-bun` and `main-node` to them while the commit is main's
 * head. Both images are loaded and checked before either is pushed, and both are published before
 * either main tag moves.
 */
export async function publish(options: PublishOptions): Promise<Published[]> {
  const image = options.image ?? IMAGE;
  const log = options.log ?? console.log;

  const existing = new Map<Runtime, Manifest>();
  for (const runtime of RUNTIMES) {
    const tag = shaTag(options.commit, runtime);
    try {
      const manifest = await options.registry.manifest(tag);
      if (manifest) existing.set(runtime, manifest);
    } catch (error) {
      // GHCR refuses to read a package that doesn't exist yet. Reading and writing come with the
      // same token, so where the registry refuses to read the tag, the push can't replace it either:
      // the push says whether this job may write.
      if (!(error instanceof RegistryError) || (error.status !== 401 && error.status !== 403)) throw error;
      log(`::notice::${error.message} Pushing it: a package that doesn't exist yet answers so.`);
    }
  }

  const toPush = RUNTIMES.filter((runtime) => !existing.has(runtime));
  const loaded = new Map<Runtime, string>();
  for (const runtime of toPush) {
    loaded.set(runtime, loadImage({ docker: options.docker, folder: options.folder, runtime, commit: options.commit }));
  }

  const found: { result: Published; manifest: Manifest }[] = [];
  for (const runtime of RUNTIMES) {
    const tag = shaTag(options.commit, runtime);
    let manifest = existing.get(runtime);
    const local = loaded.get(runtime);
    if (manifest) {
      log(
        `${image}:${tag} is published already, as ${manifest.digest}: the first image published for a commit keeps its tag.`,
      );
    } else if (local) {
      must(options.docker, ['tag', local, `${image}:${tag}`], `tag ${local} as ${image}:${tag}`);
      must(options.docker, ['push', `${image}:${tag}`], `push ${image}:${tag}`);
      manifest = await options.registry.manifest(tag);
      if (!manifest) throw new Error(`docker pushed ${image}:${tag}, but the registry doesn't have it.`);
      log(`Pushed ${image}:${tag} as ${manifest.digest}.`);
    }
    if (!manifest) throw new Error(`Nothing to publish as ${image}:${tag}.`);
    found.push({
      result: { runtime, tag, digest: manifest.digest, pushed: local !== undefined, movedMain: false },
      manifest,
    });
  }

  if (!(await options.isHead())) {
    log(
      `::notice::main moved past ${options.commit} while this run published: ${RUNTIMES.map(mainTag).join(' and ')} stay where they are, and the run for the newer commit moves them.`,
    );
  } else {
    for (const { result, manifest } of found) {
      const target = mainTag(result.runtime);
      await moveTag(options.registry, image, target, manifest);
      result.movedMain = true;
      log(`${image}:${target} names ${manifest.digest} now, the same image as ${result.tag}.`);
    }
  }
  return found.map(({ result }) => result);
}

/** The job summary: what was published and the value a promotion to production takes. */
export function summary(
  commit: string,
  outcome: { skipped: string } | { published: readonly Published[] },
  image: string = IMAGE,
): string {
  if ('skipped' in outcome) return `### Images\n\nNothing published for ${commit}: ${outcome.skipped}.\n`;
  const rows = outcome.published.map(
    (item) =>
      `| ${item.runtime} | \`${item.tag}\` | \`${item.digest}\` | ${item.pushed ? 'pushed' : 'published before'} | ${item.movedMain ? `\`${mainTag(item.runtime)}\` moved here` : 'not moved: main moved on'} |`,
  );
  const bun = outcome.published.find((item) => item.runtime === 'bun');
  return [
    `### Images for ${commit}`,
    '',
    '| Runtime | Tag | Digest | This run | Main tag |',
    '| --- | --- | --- | --- | --- |',
    ...rows,
    '',
    ...(bun
      ? [
          `To promote this build once staging has run it: \`PROMOTE_IMAGE=${image}@${bun.digest}\` (infra/runbook.md, "Promote to production").`,
          '',
        ]
      : []),
  ].join('\n');
}

export interface GitHubOptions {
  /** `owner/name`: GITHUB_REPOSITORY. */
  repository: string;
  token: string;
  /** GITHUB_API_URL; GitHub's own API when absent. */
  apiUrl?: string;
  fetch?: Fetch;
}

/** main's newest commit, from GitHub rather than the checkout, which a newer merge doesn't update. */
export async function mainHead(options: GitHubOptions): Promise<string> {
  const [owner, name, ...rest] = options.repository.split('/');
  if (!owner || !name || rest.length > 0) {
    throw new Error(`GITHUB_REPOSITORY must be owner/name, not "${options.repository}".`);
  }
  const api = (options.apiUrl || 'https://api.github.com').replace(/\/+$/, '');
  const response = await (options.fetch ?? fetch)(
    `${api}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/git/ref/heads/main`,
    {
      method: 'GET',
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${options.token}`,
        'user-agent': USER_AGENT,
        'x-github-api-version': API_VERSION,
      },
    },
  );
  const text = await response.text();
  if (!response.ok) throw new Error(`Could not read main's newest commit: GitHub answered ${response.status}.`);
  let sha: unknown;
  try {
    sha = (JSON.parse(text) as { object?: { sha?: unknown } }).object?.sha;
  } catch {
    sha = undefined;
  }
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error("Could not read main's newest commit: GitHub's answer names none.");
  }
  return sha;
}

/** The paths the checked-out commit changed against its first parent. The checkout needs fetch-depth: 2. */
export function commitPaths(cwd: string = process.cwd()): string[] {
  const diff = spawnSync('git', ['diff', '--name-only', '--no-renames', 'HEAD^1', 'HEAD'], { cwd, encoding: 'utf8' });
  if (diff.error) throw diff.error;
  if (diff.status !== 0) {
    throw new Error('Could not compare the commit with its parent: the checkout needs fetch-depth: 2.');
  }
  return diff.stdout.split('\n').filter(Boolean);
}

async function main(folder: string | undefined): Promise<number> {
  const { GITHUB_SHA, GITHUB_REF, GITHUB_EVENT_NAME, GITHUB_REPOSITORY, GITHUB_TOKEN, GITHUB_ACTOR } = process.env;
  const { GITHUB_API_URL, GITHUB_STEP_SUMMARY } = process.env;
  if (!folder) {
    console.error('::error::Usage: bun toolchain/ci/src/publish.ts <folder with voice-bun.tar and voice-node.tar>');
    return 2;
  }
  if (!GITHUB_SHA || !GITHUB_REF || !GITHUB_EVENT_NAME || !GITHUB_REPOSITORY || !GITHUB_TOKEN) {
    console.error(
      "::error::GITHUB_SHA, GITHUB_REF, GITHUB_EVENT_NAME, GITHUB_REPOSITORY and GITHUB_TOKEN must be set; this runs in CI's publish job.",
    );
    return 2;
  }
  const report = (text: string): void => {
    if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, text);
  };
  const github: GitHubOptions = {
    repository: GITHUB_REPOSITORY,
    token: GITHUB_TOKEN,
    ...(GITHUB_API_URL ? { apiUrl: GITHUB_API_URL } : {}),
  };
  try {
    const decision = decide({
      event: GITHUB_EVENT_NAME,
      ref: GITHUB_REF,
      commit: GITHUB_SHA,
      head: await mainHead(github),
      regeneration: isRegeneration(commitPaths()),
    });
    if (!decision.publish) {
      console.log(`::notice::Nothing published: ${decision.reason}.`);
      report(summary(GITHUB_SHA, { skipped: decision.reason }));
      return 0;
    }
    const host = IMAGE.slice(0, IMAGE.indexOf('/'));
    const username = GITHUB_ACTOR || 'github-actions';
    must(docker, ['login', host, '--username', username, '--password-stdin'], `log in to ${host}`, GITHUB_TOKEN);
    try {
      const published = await publish({
        commit: GITHUB_SHA,
        folder,
        registry: createRegistry({ image: IMAGE, username, password: GITHUB_TOKEN }),
        docker,
        isHead: async () => (await mainHead(github)) === GITHUB_SHA,
      });
      report(summary(GITHUB_SHA, { published }));
    } finally {
      docker(['logout', host]);
    }
    return 0;
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv[2]);
