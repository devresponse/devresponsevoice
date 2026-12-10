// Publishes the prototype's own images, the ones the prototype job booted together and checked
// (.github/workflows/prototype.yml; docs/deployment/railway-prototype.md), beside Voice's app image in
// GitHub's container registry:
//   - Voice's Postgres image (infra/postgres/Dockerfile)        sha-<commit>-postgres     -> main-postgres
//   - DevResponse Kit's server, from the kit's own Dockerfile   sha-<commit>-kit          -> main-kit
//   - the kit's migrator, that Dockerfile's `builder` stage      sha-<commit>-kit-migrate  -> main-kit-migrate
// The prototype's Voice roles run `main-bun`, which CI's own publish job moves (publish.ts).
//
//   GITHUB_TOKEN=<the job's token> bun toolchain/ci/src/publish-prototype.ts <folder>
//
// The folder holds postgres.tar, kit.tar and kit-migrate.tar, saved by the prototype job once its
// check passed, each labelled with this commit. As in publish.ts: what is published is what was
// checked, never a rebuild; a `sha-` tag the registry has already keeps its image; the `main-` tags
// move only while the commit is still main's head; nothing is published from a pull request or for a
// commit main has moved past. It reuses publish.ts's registry client, and like it imports only node:
// modules and files that do, so the job that can write packages runs no dependency.

import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createRegistry, decide, IMAGE, mainHead, REVISION_LABEL, type Registry } from './publish.ts';

export const PARTS = ['postgres', 'kit', 'kit-migrate'] as const;
export type Part = (typeof PARTS)[number];

export const partShaTag = (commit: string, part: Part): string => `sha-${commit}-${part}`;
/** The tags Railway follows in the prototype (infra/src/prototype.ts, PROTOTYPE_TAGS). */
export const partMainTag = (part: Part): string => `main-${part}`;
export const partFile = (part: Part): string => `${part}.tar`;

export type Docker = (
  args: readonly string[],
  input?: string,
) => { status: number | null; stdout: string; stderr: string };

const docker: Docker = (args, input) => {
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
    throw new Error(
      `Could not ${what}: docker ${args[0]} exited with ${result.status}.\n${(result.stderr || result.stdout).trim()}`,
    );
  }
  return result.stdout;
}

export interface PublishPartsOptions {
  commit: string;
  folder: string;
  registry: Registry;
  docker: Docker;
  isHead: () => Promise<boolean>;
  image?: string;
  log?: (line: string) => void;
}

export interface PublishedPart {
  part: Part;
  tag: string;
  digest: string;
  pushed: boolean;
  movedMain: boolean;
}

/** Loads the saved image of a part and refuses it unless it was built from the commit. */
export function loadPart(run: Docker, folder: string, part: Part, commit: string): string {
  const file = join(folder, partFile(part));
  if (!existsSync(file)) throw new Error(`${file} is missing: the prototype job saves each image it checked on main.`);
  const output = must(run, ['load', '--input', file], `load ${file}`);
  const local = /Loaded image: (\S+)/.exec(output)?.[1];
  if (!local) throw new Error(`docker load named no image for ${file}.`);
  const labels = JSON.parse(
    must(
      run,
      ['image', 'inspect', '--format', '{{json .Config.Labels}}', local],
      `read the labels of ${local}`,
    ).trim() || 'null',
  ) as Record<string, string> | null;
  if (labels?.[REVISION_LABEL] !== commit) {
    throw new Error(`${local} was built from ${labels?.[REVISION_LABEL] ?? 'an unnamed commit'}, not ${commit}.`);
  }
  return local;
}

export async function publishParts(options: PublishPartsOptions): Promise<PublishedPart[]> {
  const image = options.image ?? IMAGE;
  const log = options.log ?? console.log;
  const results: { result: PublishedPart; manifest: NonNullable<Awaited<ReturnType<Registry['manifest']>>> }[] = [];
  for (const part of PARTS) {
    const tag = partShaTag(options.commit, part);
    let manifest = await options.registry.manifest(tag);
    const pushed = !manifest;
    if (manifest) {
      log(`${image}:${tag} is published already, as ${manifest.digest}.`);
    } else {
      const local = loadPart(options.docker, options.folder, part, options.commit);
      must(options.docker, ['tag', local, `${image}:${tag}`], `tag ${local}`);
      must(options.docker, ['push', `${image}:${tag}`], `push ${image}:${tag}`);
      manifest = await options.registry.manifest(tag);
      if (!manifest) throw new Error(`docker pushed ${image}:${tag}, but the registry doesn't have it.`);
      log(`Pushed ${image}:${tag} as ${manifest.digest}.`);
    }
    results.push({ result: { part, tag, digest: manifest.digest, pushed, movedMain: false }, manifest });
  }
  if (!(await options.isHead())) {
    log(`::notice::main moved past ${options.commit}: the main- tags stay, and the newer commit's run moves them.`);
    return results.map((r) => r.result);
  }
  for (const { result, manifest } of results) {
    const target = partMainTag(result.part);
    await options.registry.putManifest(target, manifest);
    const moved = await options.registry.manifest(target);
    if (moved?.digest !== manifest.digest)
      throw new Error(`${image}:${target} names ${moved?.digest ?? 'nothing'} after the copy.`);
    result.movedMain = true;
    log(`${image}:${target} names ${manifest.digest} now.`);
  }
  return results.map((r) => r.result);
}

async function main(folder: string | undefined): Promise<number> {
  const { GITHUB_SHA, GITHUB_REF, GITHUB_EVENT_NAME, GITHUB_REPOSITORY, GITHUB_TOKEN, GITHUB_ACTOR } = process.env;
  const { GITHUB_API_URL, GITHUB_STEP_SUMMARY } = process.env;
  if (!folder || !GITHUB_SHA || !GITHUB_REF || !GITHUB_EVENT_NAME || !GITHUB_REPOSITORY || !GITHUB_TOKEN) {
    console.error(
      '::error::Usage: GITHUB_TOKEN=… bun toolchain/ci/src/publish-prototype.ts <folder>; runs in the prototype workflow.',
    );
    return 2;
  }
  const github = {
    repository: GITHUB_REPOSITORY,
    token: GITHUB_TOKEN,
    ...(GITHUB_API_URL ? { apiUrl: GITHUB_API_URL } : {}),
  };
  try {
    // The prototype workflow has no merge bot run of its own, so every checked push to main publishes.
    const decision = decide({
      event: GITHUB_EVENT_NAME,
      ref: GITHUB_REF,
      commit: GITHUB_SHA,
      head: await mainHead(github),
      regeneration: false,
    });
    if (!decision.publish) {
      console.log(`::notice::Nothing published: ${decision.reason}.`);
      return 0;
    }
    const host = IMAGE.slice(0, IMAGE.indexOf('/'));
    const username = GITHUB_ACTOR || 'github-actions';
    must(docker, ['login', host, '--username', username, '--password-stdin'], `log in to ${host}`, GITHUB_TOKEN);
    try {
      const published = await publishParts({
        commit: GITHUB_SHA,
        folder,
        registry: createRegistry({ image: IMAGE, username, password: GITHUB_TOKEN }),
        docker,
        isHead: async () => (await mainHead(github)) === GITHUB_SHA,
      });
      if (GITHUB_STEP_SUMMARY) {
        const rows = published.map(
          (p) =>
            `| ${p.part} | \`${p.tag}\` | \`${p.digest}\` | ${p.movedMain ? `\`${partMainTag(p.part)}\`` : 'not moved'} |`,
        );
        appendFileSync(
          GITHUB_STEP_SUMMARY,
          [
            '### Prototype images',
            '',
            '| Part | Tag | Digest | Main tag |',
            '| --- | --- | --- | --- |',
            ...rows,
            '',
          ].join('\n'),
        );
      }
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
