import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from '@devresponse/voice-testing';
import {
  CANARY_SCRIPT,
  canaryOffset,
  newerReleases,
  TZ_CANARY,
  TZ_FILES,
  TZ_LICENSE_FILE,
  TZ_VERSION,
  tzProblem,
} from '../src/tz.ts';

const folder = resolve(import.meta.dirname, '../tz');
const repo = resolve(import.meta.dirname, '../../..');

describe('time zone data', () => {
  it('is the pinned release on this runtime, so both runtimes agree on local times', () => {
    expect(tzProblem()).toBeNull();
  });

  it('checks the image with the same canary it checks here', () => {
    const printed: string[] = [];
    new Function('console', CANARY_SCRIPT)({ log: (value: string) => printed.push(value) });
    expect(printed).toEqual([canaryOffset()]);
    expect(TZ_CANARY.offset).toMatch(/^GMT[+-]\d\d:\d\d$/);
  });

  it('holds exactly the pinned files, each with its recorded SHA-256, and the licence notice', () => {
    expect(readdirSync(folder).sort()).toEqual([TZ_LICENSE_FILE, ...Object.keys(TZ_FILES)].sort());
    const actual: Record<string, string> = {};
    for (const name of Object.keys(TZ_FILES)) {
      actual[name] = createHash('sha256')
        .update(readFileSync(resolve(folder, name)))
        .digest('hex');
    }
    expect(actual).toEqual({ ...TZ_FILES });
  });

  it('ships the Unicode licence notice with the files, in the folder the image copies', () => {
    const notice = readFileSync(resolve(folder, TZ_LICENSE_FILE), 'utf8');
    expect(notice).toMatch(/^UNICODE LICENSE V3\n/);
    expect(notice).toContain('COPYRIGHT AND PERMISSION NOTICE');
    expect(notice).toContain('SPDX-License-Identifier: Unicode-3.0');
    expect(
      readFileSync(resolve(repo, 'Dockerfile'), 'utf8').match(/^COPY toolchain\/ci\/tz \/opt\/icu-tz$/gm),
    ).toHaveLength(2);
  });

  it('lists the same checksums in the README', () => {
    const readme = readFileSync(resolve(import.meta.dirname, '../README.md'), 'utf8');
    for (const [name, sha] of Object.entries(TZ_FILES)) expect(readme).toContain(`| \`${name}\` | \`${sha}\` |`);
  });

  it('is the release and the canary the server checks at start', () => {
    const server = readFileSync(resolve(repo, 'apps/server/src/tz.ts'), 'utf8');
    expect(server).toContain(`export const TZ_VERSION = '${TZ_VERSION}';`);
    expect(server).toContain(
      `export const TZ_CANARY = { zone: '${TZ_CANARY.zone}', at: '${TZ_CANARY.at}', offset: '${TZ_CANARY.offset}' } as const;`,
    );
  });
});

describe('the weekly watch for newer time zone data', () => {
  it('finds releases newer than the pinned one, oldest first, and ignores other names', () => {
    const names = ['2025b', '2026e', '2026f', '2027a', '2026a', 'README.md', '44', '2026za', '2026z'];
    expect(newerReleases('2026e', names)).toEqual(['2026f', '2026z', '2026za', '2027a']);
    expect(newerReleases('2027a', names)).toEqual([]);
    expect(newerReleases(TZ_VERSION, [TZ_VERSION])).toEqual([]);
  });

  it('refuses a pinned value that is not a release', () => {
    expect(() => newerReleases('latest', ['2026e'])).toThrow('not an IANA tz release');
  });
});
