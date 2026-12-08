// Builds throwaway repositories for the composition tests.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Layout } from '../src/layout.ts';

export const T = '@devresponse/voice-testing';
export const C = '@devresponse/voice-contracts';
export const CORE = '@devresponse/voice-core';
export const DB = '@devresponse/voice-db';

export function baseLayout(packages: Layout['packages']): Layout {
  return {
    version: 1,
    design: 'test',
    kinds: {
      app: { description: 'root', internal: 'any', vendorSdks: false, database: 'kysely' },
      contracts: { description: 'contracts', internal: [T], vendorSdks: false, database: 'none' },
      platform: { description: 'platform', internal: [C, T], vendorSdks: false, database: 'none' },
      domain: { description: 'domain', internal: [C, CORE, DB, T], vendorSdks: false, database: 'kysely' },
      adapter: { description: 'adapter', internal: [C, CORE, T], vendorSdks: true, database: 'none' },
      toolchain: { description: 'toolchain', internal: [], vendorSdks: false, database: 'none' },
      generated: { description: 'generated', internal: [], vendorSdks: false, database: 'none', docs: false },
    },
    vendorSdks: ['openai', 'twilio', '@aws-sdk/*'],
    databaseLibraries: { driver: ['pg', 'pg-boss'], kysely: ['kysely', DB] },
    forbiddenEverywhere: {
      imports: ['bun', 'bun:*'],
      exceptFiles: ['toolchain/testing/src/bun.ts'],
      envNames: ['KIT_DATABASE_URL'],
    },
    testOnlyImports: [`${C}/fakes`],
    packages,
  };
}

export interface FixturePackage {
  path: string;
  name: string;
  deps?: Record<string, string>;
  files?: Record<string, string>;
  /** Write README.md and runbook.md (AGENTS.md rule 7). Default true. */
  docs?: boolean;
}

export class Fixture {
  readonly repo = mkdtempSync(join(tmpdir(), 'voice-composition-'));

  constructor(workspaces: string[], layout: Layout, packages: FixturePackage[]) {
    this.write('package.json', JSON.stringify({ name: 'fixture', private: true, license: 'UNLICENSED', workspaces }));
    this.write('workspace-layout.json', JSON.stringify(layout));
    for (const pkg of packages) {
      this.write(
        `${pkg.path}/package.json`,
        JSON.stringify({ name: pkg.name, private: true, license: 'UNLICENSED', dependencies: pkg.deps ?? {} }),
      );
      for (const [file, body] of Object.entries(pkg.files ?? { 'src/index.ts': 'export {};\n' })) {
        this.write(`${pkg.path}/${file}`, body);
      }
      if (pkg.docs ?? true) {
        for (const doc of ['README.md', 'runbook.md']) {
          if (!pkg.files?.[doc]) this.write(`${pkg.path}/${doc}`, `# ${pkg.name} ${doc}\n`);
        }
      }
    }
  }

  write(path: string, body: string): void {
    const full = join(this.repo, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body);
  }

  dispose(): void {
    rmSync(this.repo, { recursive: true, force: true });
  }
}
