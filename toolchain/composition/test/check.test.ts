import { describe, expect, it } from '@devresponse/voice-testing';
import { checkRepository, type Rule } from '../src/check.ts';
import { importsOf } from '../src/imports.ts';
import { LayoutSchema } from '../src/layout.ts';
import { matches, packageOf } from '../src/patterns.ts';
import { baseLayout, C, CORE, DB, Fixture, type FixturePackage } from './fixture.ts';

const contracts = { path: 'packages/contracts', name: C, owner: 'F3', kind: 'contracts' };
const core = { path: 'packages/core', name: CORE, owner: 'F2', kind: 'platform' };
const knowledge = {
  path: 'packages/knowledge',
  name: '@devresponse/voice-knowledge',
  owner: 'W1-KNOW',
  kind: 'domain',
};
const events = { path: 'packages/events', name: '@devresponse/voice-events', owner: 'W1-EVT', kind: 'domain' };
const twilio = {
  path: 'packages/adapters/carrier-twilio',
  name: '@devresponse/voice-adapter-carrier-twilio',
  owner: 'W1-TW',
  kind: 'adapter',
};

const WORKSPACES = ['packages/*', 'packages/adapters/*'];

function rulesFor(packages: FixturePackage[], layoutPackages = [contracts, core, knowledge, events, twilio]): Rule[] {
  const fixture = new Fixture(WORKSPACES, baseLayout(layoutPackages), packages);
  try {
    return checkRepository(fixture.repo).map((v) => v.rule);
  } finally {
    fixture.dispose();
  }
}

const ok: FixturePackage[] = [
  { path: 'packages/contracts', name: C, files: { 'src/index.ts': 'export type X = 1;\n' } },
  {
    path: 'packages/core',
    name: CORE,
    deps: { [C]: 'workspace:*' },
    files: { 'src/index.ts': `import type { X } from '${C}';\nexport type Y = X;\n` },
  },
  {
    path: 'packages/knowledge',
    name: '@devresponse/voice-knowledge',
    deps: { [C]: 'workspace:*', kysely: '0.29.9' },
    files: {
      'src/index.ts': `import { sql } from 'kysely';\nimport type { X } from '${C}';\nimport { join } from 'node:path';\nexport { sql, join };\nexport type Z = X;\n`,
    },
  },
  {
    path: 'packages/adapters/carrier-twilio',
    name: twilio.name,
    deps: { [C]: 'workspace:*', twilio: '5.0.0' },
    files: { 'src/index.ts': "import twilio from 'twilio';\nexport default twilio;\n" },
  },
];

describe('composition check', () => {
  it('passes a workspace that follows the layout', () => {
    expect(rulesFor(ok)).toEqual([]);
  });

  it('finds a workspace package with no owner in the layout', () => {
    expect(rulesFor([...ok, { path: 'packages/stray', name: '@devresponse/voice-stray' }])).toEqual([
      'layout.unlisted-package',
    ]);
  });

  it('finds a package.json name that disagrees with the layout', () => {
    const renamed = ok.map((p) => (p.path === 'packages/core' ? { ...p, name: '@devresponse/voice-kernel' } : p));
    expect(rulesFor(renamed)).toContain('layout.name-mismatch');
  });

  it('finds a domain importing another domain directly', () => {
    const pkg: FixturePackage = {
      path: 'packages/events',
      name: events.name,
      deps: { [knowledge.name]: 'workspace:*' },
      files: { 'src/index.ts': `import { sql } from '${knowledge.name}';\nexport { sql };\n` },
    };
    expect(rulesFor([...ok, pkg]).sort()).toEqual(['deps.internal-boundary', 'imports.internal-boundary']);
  });

  it('finds a vendor SDK outside an adapter', () => {
    const pkg: FixturePackage = {
      path: 'packages/events',
      name: events.name,
      deps: { openai: '6.0.0' },
      files: { 'src/index.ts': "import OpenAI from 'openai';\nexport { OpenAI };\n" },
    };
    expect(rulesFor([...ok, pkg])).toEqual(['imports.vendor-sdk']);
  });

  it('finds scoped vendor SDKs by pattern', () => {
    const pkg: FixturePackage = {
      path: 'packages/events',
      name: events.name,
      deps: { '@aws-sdk/client-s3': '3.0.0' },
      files: { 'src/a.ts': "export * from '@aws-sdk/client-s3/dist';\n" },
    };
    expect(rulesFor([...ok, pkg])).toEqual(['imports.vendor-sdk']);
  });

  it('finds database code where the kind has none, and drivers where only Kysely is allowed', () => {
    const contractsWithDb: FixturePackage = {
      path: 'packages/contracts',
      name: C,
      deps: { kysely: '0.29.9' },
      files: { 'src/index.ts': "import { sql } from 'kysely';\nexport { sql };\n" },
    };
    expect(rulesFor([contractsWithDb, ...ok.slice(1)])).toEqual(['imports.database']);
    const domainWithDriver: FixturePackage = {
      path: 'packages/events',
      name: events.name,
      deps: { pg: '8.0.0' },
      files: { 'src/index.ts': "import pg from 'pg';\nexport { pg };\n" },
    };
    expect(rulesFor([...ok, domainWithDriver])).toEqual(['imports.database']);
    const adapterWithVoiceDb: FixturePackage = {
      path: 'packages/adapters/carrier-twilio',
      name: twilio.name,
      deps: { [DB]: 'workspace:*' },
      files: { 'src/index.ts': `export * from '${DB}';\n` },
    };
    expect(rulesFor([...ok.slice(0, 3), adapterWithVoiceDb]).sort()).toEqual([
      'deps.internal-boundary',
      'imports.database',
      'imports.internal-boundary',
    ]);
  });

  it('finds undeclared imports, including a bare node builtin', () => {
    const pkg: FixturePackage = {
      path: 'packages/events',
      name: events.name,
      files: { 'src/index.ts': "import { z } from 'zod';\nimport fs from 'fs';\nexport { z, fs };\n" },
    };
    expect(rulesFor([...ok, pkg])).toEqual(['imports.undeclared', 'imports.undeclared']);
  });

  it('finds relative imports that leave the package', () => {
    const pkg: FixturePackage = {
      path: 'packages/events',
      name: events.name,
      files: { 'src/index.ts': "export * from '../../knowledge/src/index.ts';\n" },
    };
    expect(rulesFor([...ok, pkg])).toEqual(['imports.escapes-package']);
  });

  it('finds Bun-only modules', () => {
    const pkg: FixturePackage = {
      path: 'packages/events',
      name: events.name,
      files: { 'test/a.test.ts': "import { test } from 'bun:test';\ntest('x', () => {});\n" },
    };
    expect(rulesFor([...ok, pkg])).toEqual(['imports.bun']);
  });

  it('finds internal dependencies not declared with the workspace protocol', () => {
    const pkg: FixturePackage = { path: 'packages/events', name: events.name, deps: { [C]: '^0.0.0' } };
    expect(rulesFor([...ok, pkg])).toEqual(['deps.workspace-protocol']);
  });

  it('finds dependency cycles', () => {
    const layoutPackages = [
      { ...contracts, kind: 'app' },
      { ...core, kind: 'app' },
    ];
    const packages: FixturePackage[] = [
      { path: 'packages/contracts', name: C, deps: { [CORE]: 'workspace:*' } },
      { path: 'packages/core', name: CORE, deps: { [C]: 'workspace:*' } },
    ];
    expect(rulesFor(packages, layoutPackages)).toEqual(['deps.cycle']);
  });

  it("finds the kit database's URL in Voice code", () => {
    const pkg: FixturePackage = {
      path: 'packages/events',
      name: events.name,
      files: { 'src/env.ts': 'export const url = process.env.KIT_DATABASE_URL;\n' },
    };
    expect(rulesFor([...ok, pkg])).toEqual(['env.kit-database']);
  });

  it('finds a package without its README.md or runbook.md, except generated code', () => {
    const undocumented: FixturePackage = { path: 'packages/events', name: events.name, docs: false };
    expect(rulesFor([...ok, undocumented])).toEqual(['package.docs']);
    const client = {
      path: 'packages/api-client',
      name: '@devresponse/voice-api-client',
      owner: 'CI',
      kind: 'generated',
    };
    const generated: FixturePackage = { path: 'packages/api-client', name: client.name, docs: false };
    expect(rulesFor([...ok, generated], [contracts, core, knowledge, events, twilio, client])).toEqual([]);
  });

  it('finds a TODO or FIXME without an issue link on the same line', () => {
    const pkg: FixturePackage = {
      path: 'packages/events',
      name: events.name,
      files: {
        'src/index.ts': '// TODO retry on 429\n// TODO(#12) batch the writes\nexport {};\n',
        'migrations/20261204000000_events_init.sql':
          '-- FIXME index https://github.com/devresponse/devresponsevoice/issues/3\n',
        'runbook.md': '# Runbook\n\nFIXME: write the restore steps\n',
      },
    };
    const fixture = new Fixture(WORKSPACES, baseLayout([contracts, core, knowledge, events, twilio]), [...ok, pkg]);
    try {
      const found = checkRepository(fixture.repo).filter((v) => v.rule === 'todo.issue-link');
      expect(found.map((v) => v.file).sort()).toEqual([
        'packages/events/runbook.md:3',
        'packages/events/src/index.ts:1',
      ]);
    } finally {
      fixture.dispose();
    }
  });

  it('finds a layout folder with a package.json that no workspace glob covers', () => {
    const fixture = new Fixture(['packages/*'], baseLayout([contracts, { ...twilio }]), [
      { path: 'packages/contracts', name: C },
      { path: 'packages/adapters/carrier-twilio', name: twilio.name },
    ]);
    try {
      expect(checkRepository(fixture.repo).map((v) => v.rule)).toEqual(['layout.not-a-workspace']);
    } finally {
      fixture.dispose();
    }
  });
});

describe('layout schema', () => {
  it('refuses unknown kinds, duplicate paths and owners that are not work packages', () => {
    const bad = baseLayout([
      { ...contracts, kind: 'mystery' },
      { ...core, path: 'packages/contracts' },
      { ...knowledge, owner: 'someone' },
    ]);
    const result = LayoutSchema.safeParse(bad);
    expect(result.success).toBe(false);
    const messages = result.error?.issues.map((i) => i.message).join('\n') ?? '';
    expect(messages).toMatch(/unknown kind "mystery"/);
    expect(messages).toMatch(/duplicate path packages\/contracts/);
    expect(messages).toMatch(/owners are work package IDs/);
  });
});

describe('helpers', () => {
  it('reads every kind of module reference', () => {
    const source = [
      "import a from 'a';",
      "import type { B } from 'b';",
      "export * from './c.ts';",
      "const d = await import('d');",
      "const e = require('e');",
      "// import x from 'not-this';",
      'const s = "import y from \'nor-this\'";',
    ].join('\n');
    expect(importsOf(source).sort()).toEqual(['./c.ts', 'a', 'b', 'd', 'e']);
  });

  it('matches package names and patterns', () => {
    expect(packageOf('@aws-sdk/client-s3/dist/x')).toBe('@aws-sdk/client-s3');
    expect(packageOf('twilio/lib/rest')).toBe('twilio');
    expect(matches('@aws-sdk/*', '@aws-sdk/client-kms')).toBe(true);
    expect(matches('ultravox*', 'ultravox-client')).toBe(true);
    expect(matches('pg', 'pg-boss')).toBe(false);
  });
});
