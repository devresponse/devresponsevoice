// Publishing the checked images (src/publish.ts), against a fake registry, a fake GitHub API and a
// fake docker. Nothing here reaches a real registry.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import {
  bearerChallenge,
  type CommandResult,
  commitPaths,
  createRegistry,
  type Docker,
  decide,
  digestOf,
  type Fetch,
  IMAGE,
  imageFile,
  type Manifest,
  mainHead,
  mainTag,
  moveTag,
  publish,
  REVISION_LABEL,
  type Registry,
  RegistryError,
  type RunFacts,
  type Runtime,
  shaTag,
  summary,
} from '../src/publish.ts';

const repo = resolve(import.meta.dirname, '../../..');
const COMMIT = '3f9a1c0d5e7b2a4c6e8f0a1b3c5d7e9f1a2b3c4d';
const NEWER = '9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d4e3f2a1b0c';
const JOB_TOKEN = 'job-token-for-the-publish-tests';
const REGISTRY_TOKEN = 'registry-token-for-the-publish-tests';
const OCI_MANIFEST = 'application/vnd.oci.image.manifest.v1+json';
const NAME = 'devresponse/devresponsevoice';

const utf8 = new TextEncoder();

/** An image manifest's bytes; the content only has to differ between images. */
function manifestBytes(seed: string): Uint8Array {
  return utf8.encode(
    JSON.stringify({ schemaVersion: 2, mediaType: OCI_MANIFEST, config: { digest: digestOf(utf8.encode(seed)) } }),
  );
}

function errorBody(code: string, message: string): string {
  return JSON.stringify({ errors: [{ code, message }] });
}

interface FakeRegistry {
  fetch: Fetch;
  /** Tag to digest. */
  tags: Map<string, string>;
  /** Digest to manifest. */
  manifests: Map<string, { mediaType: string; bytes: Uint8Array }>;
  /** Every token request's URL and Authorization header. */
  tokenRequests: { url: URL; authorization: string }[];
  /** Every manifest request: method, reference and Authorization header. */
  requests: { method: string; reference: string; authorization: string }[];
  /** Stores a manifest under a tag, as a push does. */
  store(tag: string, mediaType: string, bytes: Uint8Array): string;
}

interface FakeRegistryOptions {
  /** Answer 401 with a Bearer challenge until a request carries the token. */
  auth?: boolean;
  /** The token service's status; 200 by default. */
  tokenStatus?: number;
  /** Answer 403 DENIED to reads while the repository holds no tag, as GHCR does for a new package. */
  deniedWhileEmpty?: boolean;
  /** The digest a read states, when not the bytes' own. */
  statedDigest?: string;
  /** The content type a read states, when not the stored one. */
  statedType?: string;
  /** The digest a write states, when not the bytes' own. */
  storedDigest?: string;
}

function fakeRegistry(options: FakeRegistryOptions = {}): FakeRegistry {
  const tags = new Map<string, string>();
  const manifests = new Map<string, { mediaType: string; bytes: Uint8Array }>();
  const tokenRequests: FakeRegistry['tokenRequests'] = [];
  const requests: FakeRegistry['requests'] = [];
  const store = (tag: string, mediaType: string, bytes: Uint8Array): string => {
    const digest = digestOf(bytes);
    manifests.set(digest, { mediaType, bytes });
    tags.set(tag, digest);
    return digest;
  };
  const fetcher: Fetch = async (url, init) => {
    const parsed = new URL(url);
    const headers = new Headers(init.headers);
    const authorization = headers.get('authorization') ?? '';
    if (parsed.pathname === '/token') {
      tokenRequests.push({ url: parsed, authorization });
      const status = options.tokenStatus ?? 200;
      if (status !== 200)
        return new Response(errorBody('DENIED', 'requested access to the resource is denied'), { status });
      return Response.json({ token: REGISTRY_TOKEN });
    }
    const prefix = `/v2/${NAME}/manifests/`;
    if (!parsed.pathname.startsWith(prefix)) return new Response('', { status: 404 });
    const reference = parsed.pathname.slice(prefix.length);
    const method = init.method ?? 'GET';
    requests.push({ method, reference, authorization });
    if (options.auth && authorization !== `Bearer ${REGISTRY_TOKEN}`) {
      return new Response(errorBody('UNAUTHORIZED', 'authentication required'), {
        status: 401,
        headers: {
          'www-authenticate': `Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:${NAME}:pull"`,
        },
      });
    }
    if (method === 'PUT') {
      const bytes = new Uint8Array(await new Response(init.body as Uint8Array).arrayBuffer());
      const digest = store(reference, headers.get('content-type') ?? '', bytes);
      return new Response('', { status: 201, headers: { 'docker-content-digest': options.storedDigest ?? digest } });
    }
    if (options.deniedWhileEmpty && tags.size === 0) {
      return new Response(errorBody('DENIED', 'requested access to the resource is denied'), { status: 403 });
    }
    const digest = reference.startsWith('sha256:') ? reference : tags.get(reference);
    const found = digest === undefined ? undefined : manifests.get(digest);
    if (digest === undefined || found === undefined) {
      return new Response(errorBody('MANIFEST_UNKNOWN', 'manifest unknown'), { status: 404 });
    }
    return new Response(found.bytes, {
      headers: {
        'content-type': options.statedType ?? found.mediaType,
        'docker-content-digest': options.statedDigest ?? digest,
      },
    });
  };
  return { fetch: fetcher, tags, manifests, tokenRequests, requests, store };
}

interface FakeDocker {
  run: Docker;
  calls: string[][];
}

/**
 * A fake docker: `load` makes `voice:<runtime>` exist with the given revision label, and `push`
 * stores that image's manifest in the fake registry under the pushed tag.
 */
function fakeDocker(
  registry: FakeRegistry,
  options: { revision?: (runtime: Runtime) => string | undefined; pushStores?: boolean } = {},
): FakeDocker {
  const calls: string[][] = [];
  const loaded = new Set<string>();
  const tagged = new Map<string, string>();
  const ok = (stdout = ''): CommandResult => ({ status: 0, stdout, stderr: '' });
  const fail = (stderr: string): CommandResult => ({ status: 1, stdout: '', stderr });
  const run: Docker = (args) => {
    calls.push([...args]);
    const [command] = args;
    const last = args[args.length - 1] ?? '';
    if (command === 'load') {
      const runtime = /voice-(bun|node)\.tar$/.exec(last)?.[1];
      if (!runtime) return fail('open: no such file');
      loaded.add(`voice:${runtime}`);
      return ok(`Loaded image: voice:${runtime}\n`);
    }
    if (command === 'image') {
      if (!loaded.has(last)) return fail(`Error: No such image: ${last}`);
      const runtime = last.split(':')[1] as Runtime;
      const revision = options.revision ? options.revision(runtime) : COMMIT;
      return ok(`${JSON.stringify(revision === undefined ? null : { [REVISION_LABEL]: revision })}\n`);
    }
    if (command === 'tag') {
      tagged.set(args[2] ?? '', args[1] ?? '');
      return ok();
    }
    if (command === 'push') {
      const source = tagged.get(last);
      if (!source) return fail(`An image does not exist locally with the tag: ${last}`);
      if (options.pushStores !== false) {
        registry.store(last.slice(last.lastIndexOf(':') + 1), OCI_MANIFEST, manifestBytes(`${source}@${COMMIT}`));
      }
      return ok(`${last}: digest: pushed\n`);
    }
    return fail(`unknown command ${command}`);
  };
  return { run, calls };
}

let folder = '';

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'voice-publish-'));
  for (const runtime of ['bun', 'node'] as const) writeFileSync(join(folder, imageFile(runtime)), 'saved image');
});

afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});

const run = (overrides: Partial<RunFacts> = {}): RunFacts => ({
  event: 'push',
  ref: 'refs/heads/main',
  commit: COMMIT,
  head: COMMIT,
  regeneration: false,
  ...overrides,
});

describe('deciding whether a run publishes', () => {
  it("publishes a merge to main while it is main's head", () => {
    expect(decide(run())).toEqual({ publish: true });
  });

  it('publishes in the run the merge bot starts, which checks its own commit with the lock frozen', () => {
    expect(decide(run({ event: 'workflow_dispatch', regeneration: true }))).toEqual({ publish: true });
    expect(decide(run({ event: 'workflow_dispatch' }))).toEqual({ publish: true });
  });

  it("leaves the merge bot's own commit to the run the merge bot starts", () => {
    const decision = decide(run({ regeneration: true }));
    expect(decision.publish).toBe(false);
    expect(decision.publish === false && decision.reason).toContain("the merge bot's own commit");
  });

  it('publishes nothing for a commit main has moved past', () => {
    const decision = decide(run({ head: NEWER }));
    expect(decision.publish).toBe(false);
    expect(decision.publish === false && decision.reason).toContain(NEWER);
  });

  it('publishes nothing outside main, and nothing for a pull request or a merge queue', () => {
    expect(decide(run({ ref: 'refs/heads/wp/w1-infra-image-promotion' })).publish).toBe(false);
    expect(decide(run({ event: 'pull_request', ref: 'refs/pull/59/merge' })).publish).toBe(false);
    expect(decide(run({ event: 'merge_group' })).publish).toBe(false);
  });
});

describe('the registry', () => {
  it('reads a Bearer challenge', () => {
    expect(
      bearerChallenge(`Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:${NAME}:pull"`),
    ).toEqual({ realm: 'https://ghcr.io/token', service: 'ghcr.io', scope: `repository:${NAME}:pull` });
    expect(bearerChallenge('Basic realm="registry"')).toBeUndefined();
    expect(bearerChallenge('Bearer service="ghcr.io"')).toBeUndefined();
    expect(bearerChallenge(null)).toBeUndefined();
  });

  it('logs in with the token service the refusal names, asking to read and write, and keeps the token', async () => {
    const fake = fakeRegistry({ auth: true });
    const registry = createRegistry({
      image: IMAGE,
      username: 'github-actions[bot]',
      password: JOB_TOKEN,
      fetch: fake.fetch,
    });
    expect(await registry.manifest(shaTag(COMMIT, 'bun'))).toBeUndefined();
    expect(await registry.manifest(shaTag(COMMIT, 'node'))).toBeUndefined();
    expect(fake.tokenRequests).toHaveLength(1);
    const [request] = fake.tokenRequests;
    expect(request?.url.searchParams.get('service')).toBe('ghcr.io');
    expect(request?.url.searchParams.get('scope')).toBe(`repository:${NAME}:pull,push`);
    expect(request?.authorization).toBe(`Basic ${Buffer.from(`github-actions[bot]:${JOB_TOKEN}`).toString('base64')}`);
    expect(fake.requests.map((item) => item.authorization)).toEqual([
      '',
      `Bearer ${REGISTRY_TOKEN}`,
      `Bearer ${REGISTRY_TOKEN}`,
    ]);
  });

  it('says what the token service refused, and what the job needs', async () => {
    const fake = fakeRegistry({ auth: true, tokenStatus: 403 });
    const registry = createRegistry({ image: IMAGE, username: 'actor', password: JOB_TOKEN, fetch: fake.fetch });
    const failure = await registry.manifest('main-bun').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(RegistryError);
    expect((failure as RegistryError).status).toBe(403);
    expect((failure as Error).message).toContain('403 (DENIED');
    expect((failure as Error).message).toContain('packages: write');
    expect((failure as Error).message).not.toContain(JOB_TOKEN);
  });

  it('reads a manifest with its exact bytes, type and digest, and nothing for a tag it lacks', async () => {
    const fake = fakeRegistry();
    const bytes = manifestBytes('bun');
    const digest = fake.store('main-bun', OCI_MANIFEST, bytes);
    const registry = createRegistry({ image: IMAGE, fetch: fake.fetch });
    const manifest = await registry.manifest('main-bun');
    expect(manifest?.digest).toBe(digest);
    expect(manifest?.mediaType).toBe(OCI_MANIFEST);
    expect(manifest?.bytes).toEqual(bytes);
    expect(await registry.manifest('main-node')).toBeUndefined();
  });

  it('refuses bytes that are not the digest the registry states', async () => {
    const fake = fakeRegistry({ statedDigest: `sha256:${'0'.repeat(64)}` });
    fake.store('main-bun', OCI_MANIFEST, manifestBytes('bun'));
    const registry = createRegistry({ image: IMAGE, fetch: fake.fetch });
    await expect(registry.manifest('main-bun')).rejects.toThrow(/but the bytes it sent are sha256:/);
  });

  it('refuses an answer that is not a manifest or an index', async () => {
    const fake = fakeRegistry({ statedType: 'application/json' });
    fake.store('main-bun', OCI_MANIFEST, manifestBytes('bun'));
    const registry = createRegistry({ image: IMAGE, fetch: fake.fetch });
    await expect(registry.manifest('main-bun')).rejects.toThrow(/application\/json, not an image manifest/);
  });

  it('stores the exact bytes and type under a tag', async () => {
    const fake = fakeRegistry({ auth: true });
    const bytes = manifestBytes('node');
    const source: Manifest = { mediaType: OCI_MANIFEST, digest: digestOf(bytes), bytes };
    const registry = createRegistry({ image: IMAGE, username: 'actor', password: JOB_TOKEN, fetch: fake.fetch });
    await registry.putManifest('main-node', source);
    expect(fake.tags.get('main-node')).toBe(source.digest);
    expect(fake.manifests.get(source.digest)).toEqual({ mediaType: OCI_MANIFEST, bytes });
  });

  it('refuses a write the registry stored as another digest', async () => {
    const fake = fakeRegistry({ storedDigest: `sha256:${'1'.repeat(64)}` });
    const bytes = manifestBytes('node');
    const registry = createRegistry({ image: IMAGE, fetch: fake.fetch });
    await expect(
      registry.putManifest('main-node', { mediaType: OCI_MANIFEST, digest: digestOf(bytes), bytes }),
    ).rejects.toThrow(/it changed the manifest/);
  });

  it('refuses an image name without a host', () => {
    expect(() => createRegistry({ image: 'devresponsevoice' })).toThrow(/<host>\/<name>/);
  });
});

describe('moving a tag', () => {
  const [before, after] = ['before', 'after'].map((seed): Manifest => {
    const bytes = manifestBytes(seed);
    return { mediaType: OCI_MANIFEST, digest: digestOf(bytes), bytes };
  }) as [Manifest, Manifest];

  /** A registry that goes on naming the old image for its first `stale` answers. */
  function slowRegistry(stale: number) {
    const reads: string[] = [];
    const registry: Registry = {
      putManifest: async () => {},
      manifest: async (tag) => {
        reads.push(tag);
        return reads.length <= stale ? before : after;
      },
    };
    return { registry, reads };
  }

  it('reads again while the registry still names the old image', async () => {
    const { registry, reads } = slowRegistry(2);
    const waits: number[] = [];
    await moveTag(registry, IMAGE, 'main-kit', after, async (ms) => waits.push(ms));
    expect(reads).toHaveLength(3);
    expect(waits).toEqual([3_000, 3_000]);
  });

  it('fails when the tag never names the new image', async () => {
    const { registry, reads } = slowRegistry(Number.POSITIVE_INFINITY);
    await expect(moveTag(registry, IMAGE, 'main-kit', after, async () => {})).rejects.toThrow(
      `${IMAGE}:main-kit names ${before.digest} after the copy, not ${after.digest}.`,
    );
    expect(reads).toHaveLength(10);
  });
});

describe('publishing', () => {
  function setUp(registryOptions: FakeRegistryOptions = {}, dockerOptions: Parameters<typeof fakeDocker>[1] = {}) {
    const fake = fakeRegistry({ auth: true, ...registryOptions });
    const docker = fakeDocker(fake, dockerOptions);
    const lines: string[] = [];
    const registry = createRegistry({ image: IMAGE, username: 'actor', password: JOB_TOKEN, fetch: fake.fetch });
    const options = (isHead = true) => ({
      commit: COMMIT,
      folder,
      registry,
      docker: docker.run,
      isHead: async () => isHead,
      log: (line: string) => lines.push(line),
    });
    return { fake, docker, lines, options };
  }

  it('pushes each checked image under its commit, then points main-bun and main-node at the same digests', async () => {
    const { fake, docker, options } = setUp();
    const published = await publish(options());
    const bun = fake.tags.get(shaTag(COMMIT, 'bun'));
    const node = fake.tags.get(shaTag(COMMIT, 'node'));
    expect(bun).toBeDefined();
    expect(node).toBeDefined();
    expect(bun).not.toBe(node);
    expect(fake.tags.get(mainTag('bun'))).toBe(bun);
    expect(fake.tags.get(mainTag('node'))).toBe(node);
    expect(published).toEqual([
      { runtime: 'bun', tag: shaTag(COMMIT, 'bun'), digest: bun, pushed: true, movedMain: true },
      { runtime: 'node', tag: shaTag(COMMIT, 'node'), digest: node, pushed: true, movedMain: true },
    ]);
    // Both images are loaded and checked before either is pushed.
    expect(docker.calls.map((call) => call[0])).toEqual([
      'load',
      'image',
      'load',
      'image',
      'tag',
      'push',
      'tag',
      'push',
    ]);
    expect(docker.calls).toContainEqual(['push', `${IMAGE}:${shaTag(COMMIT, 'bun')}`]);
    expect(docker.calls).toContainEqual(['load', '--input', join(folder, 'voice-node.tar')]);
  });

  it('keeps the image already published for the commit, and moves main to it', async () => {
    const { fake, docker, options, lines } = setUp();
    const earlier = fake.store(shaTag(COMMIT, 'bun'), OCI_MANIFEST, manifestBytes('an earlier run of this commit'));
    const published = await publish(options());
    expect(fake.tags.get(shaTag(COMMIT, 'bun'))).toBe(earlier);
    expect(fake.tags.get(mainTag('bun'))).toBe(earlier);
    expect(published.map((item) => item.pushed)).toEqual([false, true]);
    expect(docker.calls.filter((call) => call.join(' ').includes('bun'))).toEqual([]);
    expect(lines.some((line) => line.includes('is published already'))).toBe(true);
  });

  it('refuses an image built from another commit, and pushes and moves nothing', async () => {
    const { fake, docker, options } = setUp({}, { revision: (runtime) => (runtime === 'node' ? NEWER : COMMIT) });
    await expect(publish(options())).rejects.toThrow(`voice:node was built from commit ${NEWER}, not ${COMMIT}`);
    expect(fake.tags.size).toBe(0);
    expect(docker.calls.map((call) => call[0])).not.toContain('push');
  });

  it('refuses an image that names no commit', async () => {
    const { fake, options } = setUp({}, { revision: () => undefined });
    await expect(publish(options())).rejects.toThrow('voice:bun was built from a commit it does not name');
    expect(fake.tags.size).toBe(0);
  });

  it('fails when the image job saved no image, before pushing anything', async () => {
    rmSync(join(folder, 'voice-node.tar'));
    const { fake, options } = setUp();
    await expect(publish(options())).rejects.toThrow(/voice-node\.tar is missing: on main's runs the image job saves/);
    expect(fake.tags.size).toBe(0);
  });

  it("publishes under the commit but leaves main's tags where they are once main moved on", async () => {
    const { fake, options, lines } = setUp();
    const published = await publish(options(false));
    expect(fake.tags.has(shaTag(COMMIT, 'bun'))).toBe(true);
    expect(fake.tags.has(shaTag(COMMIT, 'node'))).toBe(true);
    expect(fake.tags.has(mainTag('bun'))).toBe(false);
    expect(fake.tags.has(mainTag('node'))).toBe(false);
    expect(published.map((item) => item.movedMain)).toEqual([false, false]);
    expect(lines.some((line) => line.startsWith('::notice::main moved past'))).toBe(true);
  });

  it("pushes when the registry won't read a package that doesn't exist yet", async () => {
    const { fake, options, lines } = setUp({ deniedWhileEmpty: true });
    const published = await publish(options());
    expect(published.map((item) => [item.pushed, item.movedMain])).toEqual([
      [true, true],
      [true, true],
    ]);
    expect(fake.tags.get(mainTag('bun'))).toBe(fake.tags.get(shaTag(COMMIT, 'bun')));
    // One notice for each tag it wouldn't read.
    expect(lines.filter((line) => line.startsWith('::notice::'))).toHaveLength(2);
  });

  it('fails when the push left no tag in the registry', async () => {
    const { options } = setUp({}, { pushStores: false });
    await expect(publish(options())).rejects.toThrow("but the registry doesn't have it");
  });
});

describe('the job summary', () => {
  const published = [
    {
      runtime: 'bun' as const,
      tag: shaTag(COMMIT, 'bun'),
      digest: `sha256:${'a'.repeat(64)}`,
      pushed: true,
      movedMain: true,
    },
    {
      runtime: 'node' as const,
      tag: shaTag(COMMIT, 'node'),
      digest: `sha256:${'b'.repeat(64)}`,
      pushed: false,
      movedMain: false,
    },
  ];

  it('names each digest, and the value a promotion to production takes', () => {
    const text = summary(COMMIT, { published });
    expect(text).toContain(`### Images for ${COMMIT}`);
    expect(text).toContain(
      `| bun | \`${shaTag(COMMIT, 'bun')}\` | \`sha256:${'a'.repeat(64)}\` | pushed | \`main-bun\` moved here |`,
    );
    expect(text).toContain('| node |');
    expect(text).toContain('published before | not moved: main moved on |');
    expect(text).toContain(`PROMOTE_IMAGE=${IMAGE}@sha256:${'a'.repeat(64)}`);
  });

  it('says why nothing was published', () => {
    expect(summary(COMMIT, { skipped: 'main has moved on' })).toBe(
      `### Images\n\nNothing published for ${COMMIT}: main has moved on.\n`,
    );
  });
});

describe("main's newest commit", () => {
  it('asks GitHub with the job token and the pinned API version', async () => {
    const calls: { url: string; headers: Headers }[] = [];
    const fetcher: Fetch = async (url, init) => {
      calls.push({ url, headers: new Headers(init.headers) });
      return Response.json({ ref: 'refs/heads/main', object: { sha: NEWER, type: 'commit' } });
    };
    const head = await mainHead({
      repository: NAME,
      token: JOB_TOKEN,
      apiUrl: 'https://api.github.test/',
      fetch: fetcher,
    });
    expect(head).toBe(NEWER);
    expect(calls[0]?.url).toBe(`https://api.github.test/repos/${NAME}/git/ref/heads/main`);
    expect(calls[0]?.headers.get('authorization')).toBe(`Bearer ${JOB_TOKEN}`);
    expect(calls[0]?.headers.get('x-github-api-version')).toBe('2022-11-28');
  });

  it('fails rather than guess', async () => {
    const answer =
      (status: number, body: unknown): Fetch =>
      async () =>
        Response.json(body, { status });
    await expect(
      mainHead({ repository: NAME, token: JOB_TOKEN, fetch: answer(404, { message: 'Not Found' }) }),
    ).rejects.toThrow('GitHub answered 404');
    await expect(mainHead({ repository: NAME, token: JOB_TOKEN, fetch: answer(200, { object: {} }) })).rejects.toThrow(
      "GitHub's answer names none",
    );
    await expect(mainHead({ repository: 'devresponsevoice', token: JOB_TOKEN })).rejects.toThrow('owner/name');
  });
});

describe("the commit's changed paths", () => {
  function git(cwd: string, args: readonly string[]): void {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  }

  it('compares the commit with its parent, and needs the parent', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'voice-publish-git-'));
    try {
      git(scratch, ['init', '--quiet', '--initial-branch=main']);
      git(scratch, ['config', 'user.email', 'ci@example.test']);
      git(scratch, ['config', 'user.name', 'CI test']);
      writeFileSync(join(scratch, 'README.md'), 'first\n');
      git(scratch, ['add', '.']);
      git(scratch, ['commit', '--quiet', '-m', 'first']);
      expect(() => commitPaths(scratch)).toThrow('fetch-depth: 2');
      writeFileSync(join(scratch, 'bun.lock'), 'regenerated\n');
      git(scratch, ['add', '.']);
      git(scratch, ['commit', '--quiet', '-m', 'Regenerate generated files']);
      expect(commitPaths(scratch)).toEqual(['bun.lock']);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe('the image name', () => {
  it('is the one infra deploys, and staging follows main-bun', () => {
    const topology = readFileSync(join(repo, 'infra/src/topology.ts'), 'utf8');
    expect(topology).toContain(`export const IMAGE = '${IMAGE}';`);
    expect(topology).toContain(`export const STAGING_TAG = '${mainTag('bun')}';`);
  });
});
