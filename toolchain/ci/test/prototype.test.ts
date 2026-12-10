// The prototype's CI scripts: which kit commit the boot job builds (src/prototype-kit.ts) and the
// publishing of the images it checked (src/publish-prototype.ts), against a fake registry and a fake
// docker. Nothing here reaches a real registry or GitHub.

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from '@devresponse/voice-testing';
import { kitToBuild, newestCommit, readPin } from '../src/prototype-kit.ts';
import { digestOf, type Manifest, REVISION_LABEL, type Registry } from '../src/publish.ts';
import { type Docker, PARTS, partFile, partMainTag, partShaTag, publishParts } from '../src/publish-prototype.ts';

const repo = resolve(import.meta.dirname, '../../..');
const COMMIT = '3f9a1c0d5e7b2a4c6e8f0a1b3c5d7e9f1a2b3c4d';
const KIT_MAIN = '0123456789abcdef0123456789abcdef01234567';

function root(pin: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'prototype-kit-'));
  mkdirSync(join(dir, 'infra/railway'), { recursive: true });
  writeFileSync(join(dir, 'infra/railway/prototype-kit.json'), JSON.stringify(pin));
  return dir;
}

describe('the kit commit the prototype job builds', () => {
  it("is the pinned one, except on the daily run, which builds the kit's newest commit on main", () => {
    const pin = readPin(repo);
    const lsRemote = () => `${KIT_MAIN}\trefs/heads/main\n`;
    expect(kitToBuild('pull_request', repo, lsRemote)).toBe(
      `repository=${pin.repository}\ncommit=${pin.commit}\nsource=pinned`,
    );
    expect(kitToBuild('push', repo, lsRemote)).toContain(`commit=${pin.commit}`);
    expect(kitToBuild('schedule', repo, lsRemote)).toBe(
      `repository=${pin.repository}\ncommit=${KIT_MAIN}\nsource=main`,
    );
  });

  it('refuses a pin that names another repository or no full commit', () => {
    expect(() => readPin(root({ repository: 'https://github.com/someone/else.git', commit: KIT_MAIN }))).toThrow(
      /repository/,
    );
    expect(() =>
      readPin(root({ repository: 'https://github.com/devresponse/devresponsekit.git', commit: 'main' })),
    ).toThrow(/40-character/);
    expect(() => newestCommit('')).toThrow(/no commit/);
  });
});

function fakeRegistry(existing: Record<string, string> = {}) {
  const tags = new Map<string, Manifest>();
  for (const [tag, seed] of Object.entries(existing)) {
    const bytes = new TextEncoder().encode(seed);
    tags.set(tag, { mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: digestOf(bytes), bytes });
  }
  const registry: Registry = {
    async manifest(reference) {
      return tags.get(reference);
    },
    async putManifest(tag, manifest) {
      tags.set(tag, manifest);
    },
  };
  return { registry, tags };
}

/** A docker that loads, labels and pushes into the fake registry; `revision` is the label every image carries. */
function fakeDocker(tags: Map<string, Manifest>, revision: string) {
  const calls: string[][] = [];
  const docker: Docker = (args) => {
    calls.push([...args]);
    if (args[0] === 'load') {
      const part = PARTS.find((p) => String(args[2]).endsWith(partFile(p)));
      return { status: 0, stdout: `Loaded image: prototype-${part}:check\n`, stderr: '' };
    }
    if (args[0] === 'image') return { status: 0, stdout: JSON.stringify({ [REVISION_LABEL]: revision }), stderr: '' };
    if (args[0] === 'push') {
      const tag = String(args[1]).split(':').pop() ?? '';
      const bytes = new TextEncoder().encode(`pushed ${tag}`);
      tags.set(tag, { mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: digestOf(bytes), bytes });
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  return { docker, calls };
}

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'prototype-images-'));
  for (const part of PARTS) writeFileSync(join(dir, partFile(part)), 'tar');
  return dir;
}

describe("publishing the prototype's checked images", () => {
  it('pushes each part under its commit tag, then points its main- tag at exactly that manifest', async () => {
    const { registry, tags } = fakeRegistry();
    const { docker, calls } = fakeDocker(tags, COMMIT);
    const published = await publishParts({
      commit: COMMIT,
      folder: folder(),
      registry,
      docker,
      isHead: async () => true,
      log: () => {},
    });
    expect(published.map((p) => [p.part, p.tag, p.pushed, p.movedMain])).toEqual(
      PARTS.map((part) => [part, partShaTag(COMMIT, part), true, true]),
    );
    for (const part of PARTS)
      expect(tags.get(partMainTag(part))?.digest).toBe(tags.get(partShaTag(COMMIT, part))?.digest);
    expect(calls.filter((c) => c[0] === 'push').length).toBe(3);
  });

  it('keeps a commit tag the registry has already, and moves no main- tag once main has moved on', async () => {
    const { registry, tags } = fakeRegistry({ [partShaTag(COMMIT, 'kit')]: 'earlier run' });
    const { docker, calls } = fakeDocker(tags, COMMIT);
    const published = await publishParts({
      commit: COMMIT,
      folder: folder(),
      registry,
      docker,
      isHead: async () => false,
      log: () => {},
    });
    expect(published.find((p) => p.part === 'kit')?.pushed).toBe(false);
    expect(published.every((p) => !p.movedMain)).toBe(true);
    expect(calls.filter((c) => c[0] === 'push').length).toBe(2);
    expect(tags.has(partMainTag('kit'))).toBe(false);
  });

  it('refuses an image built from another commit', async () => {
    const { registry, tags } = fakeRegistry();
    const { docker } = fakeDocker(tags, KIT_MAIN);
    await expect(
      publishParts({ commit: COMMIT, folder: folder(), registry, docker, isHead: async () => true, log: () => {} }),
    ).rejects.toThrow(/not 3f9a1c0d/);
  });

  it("moves the very tags the prototype's Railway services follow (infra/src/prototype.ts)", () => {
    const topology = readFileSync(join(repo, 'infra/src/prototype.ts'), 'utf8');
    for (const part of PARTS) expect(topology).toContain(`'${partMainTag(part)}'`);
  });
});
