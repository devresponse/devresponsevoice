import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from '@devresponse/voice-testing';
import { z } from 'zod';
import { boolVar, ConfigError, checkEnv, defineEnv, discoverEnv, intVar, urlVar } from '../src/config.ts';
import { findRepoRoot, listPackages, shortName } from '../src/workspace.ts';

const configModule = new URL('../src/config.ts', import.meta.url).pathname;

/** A throwaway workspace: a root package.json and packages whose src/env.ts holds `body`. */
function workspace(packages: Record<string, string | null>): string {
  const root = mkdtempSync(join(tmpdir(), 'voice-env-'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'root', workspaces: ['packages/*'] }));
  for (const [name, body] of Object.entries(packages)) {
    const dir = join(root, 'packages', name);
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `@devresponse/voice-${name}` }));
    if (body !== null)
      writeFileSync(
        join(dir, 'src', 'env.ts'),
        `import { boolVar, defineEnv, urlVar } from '${configModule}';\n${body}\n`,
      );
  }
  roots.push(root);
  return root;
}
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

describe('defineEnv', () => {
  const env = defineEnv({
    vars: {
      PORT: intVar({ min: 1, max: 65_535, default: 8080 }),
      DEBUG_SQL: boolVar({ default: false }),
      DATABASE_URL: urlVar(['postgres:', 'postgresql:']),
    },
  });

  it('parses typed values and applies defaults; an empty value counts as unset', () => {
    expect(env.read({ DATABASE_URL: 'postgres://db/voice', PORT: '' })).toEqual({
      PORT: 8080,
      DEBUG_SQL: false,
      DATABASE_URL: 'postgres://db/voice',
    });
    expect(env.read({ DATABASE_URL: 'postgres://db/voice', PORT: '9000', DEBUG_SQL: 'true' }).PORT).toBe(9000);
  });

  it('names every bad variable and never prints a value', () => {
    let error: unknown;
    try {
      env.read({ DATABASE_URL: 'mysql://user:hunter2@db/voice', PORT: 'eighty' });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ConfigError);
    const message = (error as Error).message;
    expect(message).toContain('DATABASE_URL');
    expect(message).toContain('PORT');
    expect(message).not.toContain('hunter2');
    expect(message).not.toContain('eighty');
  });

  it('refuses a value that is no URL at all with a ConfigError that never repeats it', () => {
    // Without it, `new URL` threw a TypeError whose `input` held the whole value.
    let error: unknown;
    try {
      env.read({ DATABASE_URL: 'postgres://user:hunter2@[db/voice' });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).problems).toEqual([{ variable: 'DATABASE_URL', package: null, message: 'a URL' }]);
    expect((error as Error).message).not.toContain('hunter2');
    expect(JSON.stringify(error)).not.toContain('hunter2');
  });

  it('refuses a name that is not UPPER_SNAKE and a role that does not exist', () => {
    expect(() => defineEnv({ vars: { databaseUrl: z.string() } })).toThrow(TypeError);
    expect(() => defineEnv({ roles: ['worker' as 'edge'], vars: {} })).toThrow();
  });

  it('gives edge and runner by default, never the parser', () => {
    expect(defineEnv({ vars: {} }).roles).toEqual(['edge', 'runner']);
  });
});

describe('discoverEnv and checkEnv (AGENTS.md rule 4)', () => {
  it('finds each package declaration and checks only what the role needs', async () => {
    const root = workspace({
      a: `export const env = defineEnv({ vars: { A_URL: urlVar(['https:']) } });`,
      b: `export const env = defineEnv({ roles: ['parser'], vars: { B_ON: boolVar({ default: false }) } });`,
      c: null,
    });
    const found = await discoverEnv(root);
    expect(found.map((d) => d.package)).toEqual(['@devresponse/voice-a', '@devresponse/voice-b']);
    expect(checkEnv(found, 'parser', {})).toEqual({ B_ON: false });
    expect(checkEnv(found, 'edge', { A_URL: 'https://kit' })).toEqual({ A_URL: 'https://kit' });
    expect(() => checkEnv(found, 'runner', {})).toThrow(/A_URL \(@devresponse\/voice-a\): required/);
  });

  it('refuses a variable declared by two packages', async () => {
    const body = `export const env = defineEnv({ vars: { SHARED: boolVar() } });`;
    const found = await discoverEnv(workspace({ a: body, b: body }));
    expect(() => checkEnv(found, 'edge', { SHARED: 'true' })).toThrow(/declared by both/);
  });

  it('refuses an env.ts that does not export a declaration', async () => {
    const root = workspace({ a: 'export const env = { A: 1 };' });
    await expect(discoverEnv(root)).rejects.toThrow(/must export env/);
  });

  it('discovers this repository, core and db included', async () => {
    const names = (await discoverEnv()).map((d) => d.package);
    expect(names).toContain('@devresponse/voice-core');
    expect(names).toContain('@devresponse/voice-db');
  });
});

describe('workspace', () => {
  it('finds the repository root and its packages', () => {
    const root = findRepoRoot();
    const paths = listPackages(root).map((p) => p.path);
    expect(paths).toContain('packages/core');
    expect(paths).toContain('packages/contracts');
  });

  it('shortens package names', () => {
    expect(shortName('@devresponse/voice-calls-setup')).toBe('calls-setup');
    expect(shortName('other')).toBe('other');
  });
});
