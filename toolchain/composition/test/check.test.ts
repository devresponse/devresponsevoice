import { describe, expect, it } from '@devresponse/voice-testing';
import { checkRepository, includedBy, isTestFile, type Rule } from '../src/check.ts';
import { importsOf } from '../src/imports.ts';
import { LayoutSchema } from '../src/layout.ts';
import { matches, packageOf } from '../src/patterns.ts';
import { coveredByGlobs } from '../src/workspace.ts';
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

/** Each violation's rule and file, without the line number, sorted. */
function violationsFor(packages: FixturePackage[]): [Rule, string][] {
  const fixture = new Fixture(WORKSPACES, baseLayout([contracts, core, knowledge, events, twilio]), packages);
  try {
    return checkRepository(fixture.repo)
      .map((v): [Rule, string] => [v.rule, (v.file ?? '').replace(/:\d+$/, '')])
      .sort((a, b) => a[1].localeCompare(b[1]));
  } finally {
    fixture.dispose();
  }
}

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

  it('finds a fake imported by product code, and lets tests import it', () => {
    const product: FixturePackage = {
      path: 'packages/events',
      name: events.name,
      deps: { [C]: 'workspace:*' },
      files: { 'src/index.ts': `import { FakeMailer } from '${C}/fakes';\nexport const mailer = new FakeMailer();\n` },
    };
    expect(rulesFor([...ok, product])).toEqual(['imports.test-only']);
    const deeper: FixturePackage = {
      ...product,
      files: { 'src/local.ts': `export * from '${C}/fakes/mailer.ts';\n` },
    };
    expect(rulesFor([...ok, deeper])).toEqual(['imports.test-only']);
    const tests: FixturePackage = {
      ...product,
      files: {
        'src/index.ts': `import type { X } from '${C}';\nexport type Y = X;\n`,
        'src/index.test.ts': `import { FakeMailer } from '${C}/fakes';\nexport { FakeMailer };\n`,
        'test/helpers.ts': `export * from '${C}/fakes';\n`,
        'test/a.test.ts': `import { FakeMailer } from '${C}/fakes';\nexport { FakeMailer };\n`,
      },
    };
    expect(rulesFor([...ok, tests])).toEqual([]);
  });

  it('finds product code that imports a test file, and lets tests import their helpers', () => {
    // Test code may load fakes and suites, so a product file that imports it would carry them into the image.
    const base: FixturePackage = { path: 'packages/events', name: events.name, deps: { [C]: 'workspace:*' } };
    const helper = `export * from '${C}/fakes';\n`;
    const named: FixturePackage = {
      ...base,
      files: {
        'src/index.ts': "export { d } from './d.test.ts';\n",
        'src/d.test.ts': `import '${C}/fakes';\nexport const d = 1;\n`,
      },
    };
    expect(violationsFor([...ok, named])).toEqual([['imports.test-only', 'packages/events/src/index.ts']]);
    const folder: FixturePackage = {
      ...base,
      files: {
        'src/index.ts': "import { helper } from '../test/helper.ts';\nexport const h = helper;\n",
        'src/deep/lazy.ts': "export const load = () => import('../../test/helper.ts');\n",
        'routes.ts': "export type { Helper } from './test/helper.ts';\n",
        'test/helper.ts': `${helper}export const helper = 1;\nexport type Helper = number;\n`,
      },
    };
    expect(violationsFor([...ok, folder])).toEqual([
      ['imports.test-only', 'packages/events/routes.ts'],
      ['imports.test-only', 'packages/events/src/deep/lazy.ts'],
      ['imports.test-only', 'packages/events/src/index.ts'],
    ]);
    const tests: FixturePackage = {
      ...base,
      files: {
        'src/index.ts': "export { real } from './real.ts';\n",
        'src/real.ts': 'export const real = 1;\n',
        'src/real.test.ts':
          "import { helper } from '../test/helper.ts';\nimport { real } from './real.ts';\nexport const both = [helper, real];\n",
        'test/helper.ts': `${helper}export const helper = 1;\n`,
        'test/deep/other.ts': "export { helper } from '../helper.ts';\n",
        'test/a.test.ts':
          "import { helper } from './helper.ts';\nimport { both } from '../src/real.test.ts';\nexport const all = [helper, both];\n",
      },
    };
    expect(violationsFor([...ok, tests])).toEqual([]);
  });

  it('knows a test file by its folder or its name', () => {
    expect(isTestFile('packages/events', 'packages/events/test/helpers.ts')).toBe(true);
    expect(isTestFile('packages/events', 'packages/events/src/a.test.ts')).toBe(true);
    expect(isTestFile('packages/events', 'packages/events/src/test/a.ts')).toBe(false);
    expect(isTestFile('packages/events', 'packages/events/src/testing.ts')).toBe(false);
  });

  it('finds a third-party dependency that is not one exact version', () => {
    const exact: FixturePackage = {
      path: 'packages/events',
      name: events.name,
      deps: { [C]: 'workspace:*', zod: '4.6.7', hono: '5.0.0-rc.1', kysely: '0.29.9+build.5' },
    };
    expect(rulesFor([...ok, exact])).toEqual([]);
    const ranges = ['^4.0.0', '~4.6.7', 'latest', '4.x', '4.6', '>=4.6.7', '*', '', 'npm:zod@4.6.7'];
    const loose: FixturePackage = {
      path: 'packages/events',
      name: events.name,
      deps: {
        ...Object.fromEntries(ranges.map((range, index) => [`library-${index}`, range])),
        'from-git': 'github:example/library#main',
        'from-url': 'https://example.com/library.tgz',
        'from-disk': 'file:../library',
      },
    };
    const found = rulesFor([...ok, loose]);
    expect(found).toEqual(Array.from({ length: ranges.length + 3 }, () => 'deps.exact-version'));
  });

  it('holds the root package.json to exact versions too', () => {
    const fixture = new Fixture(WORKSPACES, baseLayout([contracts, core, knowledge, events, twilio]), ok);
    try {
      fixture.write(
        'package.json',
        JSON.stringify({
          name: 'fixture',
          private: true,
          license: 'UNLICENSED',
          workspaces: WORKSPACES,
          devDependencies: { typescript: '^5.9.3' },
        }),
      );
      const found = checkRepository(fixture.repo);
      expect(found.map((v) => `${v.rule} ${v.package}`)).toEqual(['deps.exact-version (root)']);
    } finally {
      fixture.dispose();
    }
  });

  describe('the licence field', () => {
    /** The rule and package of each violation, after `edit` has rewritten the package files it names. */
    function licenceViolations(edit: Record<string, Record<string, unknown>>): string[] {
      const fixture = new Fixture(WORKSPACES, baseLayout([contracts, core, knowledge, events, twilio]), ok);
      try {
        for (const [path, json] of Object.entries(edit)) fixture.write(path, JSON.stringify(json));
        return checkRepository(fixture.repo)
          .map((v) => `${v.rule} ${v.package}`)
          .sort();
      } finally {
        fixture.dispose();
      }
    }

    it('accepts packages that are private and UNLICENSED, the root included', () => {
      expect(licenceViolations({})).toEqual([]);
    });

    it('finds a package or a root package.json without the licence field, or with another licence', () => {
      expect(
        licenceViolations({
          'package.json': { name: 'fixture', private: true, workspaces: WORKSPACES },
          'packages/core/package.json': { name: CORE, private: true, dependencies: { [C]: 'workspace:*' } },
          'packages/contracts/package.json': { name: C, private: true, license: 'MIT' },
        }),
      ).toEqual(['package.license (root)', 'package.license packages/contracts', 'package.license packages/core']);
    });

    it('finds a package that could be published', () => {
      const found = licenceViolations({
        'packages/contracts/package.json': { name: C, license: 'UNLICENSED' },
        'packages/core/package.json': {
          name: CORE,
          private: false,
          license: 'UNLICENSED',
          dependencies: { [C]: 'workspace:*' },
        },
      });
      expect(found).toEqual(['package.license packages/contracts', 'package.license packages/core']);
    });

    it('names both fields when both are missing', () => {
      const fixture = new Fixture(WORKSPACES, baseLayout([contracts, core, knowledge, events, twilio]), ok);
      try {
        fixture.write('packages/contracts/package.json', JSON.stringify({ name: C }));
        const [violation] = checkRepository(fixture.repo);
        expect(violation?.message).toContain('"license": "UNLICENSED" and "private": true');
      } finally {
        fixture.dispose();
      }
    });
  });

  describe('code outside every workspace package', () => {
    const infra = { path: 'infra', name: '@devresponse/voice-infra', owner: 'W1-INFRA', kind: 'domain' };
    const aws = { path: 'infra/aws', name: '@devresponse/voice-infra-aws', owner: 'W3-AWS', kind: 'domain' };
    const layoutPackages = [contracts, core, knowledge, events, twilio, infra, aws];

    function found(files: Record<string, string>, packages: FixturePackage[] = ok, workspaces = WORKSPACES) {
      const fixture = new Fixture(workspaces, baseLayout(layoutPackages), packages);
      try {
        for (const [file, body] of Object.entries(files)) fixture.write(file, body);
        return checkRepository(fixture.repo).map((v) => `${v.rule} ${v.file ?? v.package}`);
      } finally {
        fixture.dispose();
      }
    }

    it('finds a listed folder that holds code but is not a package', () => {
      expect(found({ 'infra/railway.toml': '[deploy]\n' })).toEqual([]);
      expect(found({ 'infra/restore.ts': 'export {};\n' })).toEqual(['layout.no-package infra/restore.ts']);
      expect(found({ 'infra/aws/drill.ts': 'export {};\n' })).toEqual(['layout.no-package infra/aws/drill.ts']);
    });

    it('checks the folder like any other once it is a package', () => {
      const restore =
        "import pg from 'pg';\n// TODO replay the deletions\nexport const url = process.env.KIT_DATABASE_URL;\nexport { pg };\n";
      const pkg: FixturePackage = {
        path: 'infra',
        name: infra.name,
        deps: { pg: '8.0.0' },
        files: { 'src/restore.ts': restore, 'aws/drill.ts': 'export {};\n' },
      };
      expect(found({}, [...ok, pkg], [...WORKSPACES, 'infra']).sort()).toEqual([
        'env.kit-database infra/src/restore.ts',
        'imports.database infra/src/restore.ts',
        'todo.issue-link infra/src/restore.ts:2',
      ]);
      expect(found({}, [...ok, pkg])).toContain('layout.not-a-workspace infra');
    });

    it("finds the kit database's URL in a workflow, a root file or infrastructure configuration", () => {
      expect(
        found({
          '.github/workflows/deploy.yml': 'env:\n  KIT_DATABASE_URL: x\n',
          'infra/railway.toml': 'KIT_DATABASE_URL = "x"\n',
          Dockerfile: 'ENV KIT_DATABASE_URL=x\n',
          'docs/briefs/F9.md': 'Voice never reads KIT_DATABASE_URL.\n',
          'docs/design/notes.yml': 'KIT_DATABASE_URL: x\n',
        }).sort(),
      ).toEqual([
        'env.kit-database .github/workflows/deploy.yml',
        'env.kit-database Dockerfile',
        'env.kit-database infra/railway.toml',
      ]);
    });

    it('finds a TODO without an issue link outside the packages, but not prose about the rule', () => {
      expect(
        found({
          '.github/workflows/deploy.yml': 'steps:\n  # TODO pin this action\n  - name: Check the TODO links\n',
          '.github/pull_request_template.md': '- [ ] No TODO without an issue link\n<!-- FIXME reword -->\n',
          'infra/restore.sh': '#!/bin/sh\n# FIXME(#7) verify the checksum\n# TODO verify the checksum\n',
          'infra/zone.tf': '// TODO: add the second provider\n',
          'AGENTS.md': 'No TODOs without a link, such as `// TODO(#12): ...`.\nTODO: write the rest\n',
          'docs/design/research/notes.md': 'TODO: ask the vendor\n',
        }).sort(),
      ).toEqual([
        'todo.issue-link .github/pull_request_template.md:2',
        'todo.issue-link .github/workflows/deploy.yml:2',
        'todo.issue-link AGENTS.md:2',
        'todo.issue-link infra/restore.sh:3',
        'todo.issue-link infra/zone.tf:1',
      ]);
    });

    it('finds a package whose code the root typecheck does not include', () => {
      const tsconfig = (include: string[]) => ({
        'tsconfig.json': `{\n  // the root typecheck\n  "include": ${JSON.stringify(include)}\n}\n`,
      });
      const pkg: FixturePackage = {
        path: 'infra',
        name: infra.name,
        files: { 'src/restore.ts': 'export {};\n', 'test/restore.test.ts': 'export {};\n' },
      };
      const all = ['packages/*/src', 'packages/*/*/src'];
      const workspaces = [...WORKSPACES, 'infra'];
      expect(found(tsconfig(all), [...ok, pkg], workspaces)).toEqual([
        'layout.not-typechecked infra',
        'layout.not-typechecked infra',
      ]);
      expect(found(tsconfig([...all, 'infra/src']), [...ok, pkg], workspaces)).toEqual([
        'layout.not-typechecked infra',
      ]);
      expect(found(tsconfig([...all, 'infra/src', './infra/test/']), [...ok, pkg], workspaces)).toEqual([]);
      expect(found(tsconfig(['**/*.ts']), [...ok, pkg], workspaces)).toEqual([]);
    });

    it('matches tsconfig include entries one path segment at a time', () => {
      expect(includedBy(['packages/*/src'], 'packages/events/src')).toBe(true);
      expect(includedBy(['packages/*/src'], 'packages/adapters/kms-aws/src')).toBe(false);
      expect(includedBy(['packages/*/*/src'], 'packages/adapters/kms-aws/src')).toBe(true);
      expect(includedBy(['infra'], 'infra/src')).toBe(true);
      expect(includedBy(['infra'], 'infrastructure/src')).toBe(false);
      expect(includedBy(['phase0/src'], 'phase0/test')).toBe(false);
    });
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

describe('module packages, one folder deep under modules/<module>/', () => {
  it('expands and covers modules/*/* like Bun', () => {
    expect(coveredByGlobs(['modules/*/*'], 'modules/calls/runner')).toBe(true);
    expect(coveredByGlobs(['modules/*/*'], 'modules/calls')).toBe(false);
    expect(coveredByGlobs(['modules/*/*'], 'modules/calls/runner/src')).toBe(false);
    expect(coveredByGlobs(['packages/*'], 'packages/db')).toBe(true);
  });
});
