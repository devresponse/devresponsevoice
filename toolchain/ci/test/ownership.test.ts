import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from '@devresponse/voice-testing';
import {
  CONTRACTS_FOLDER,
  CONTRACTS_OWNER,
  classifyBranch,
  DESIGN_FOLDER,
  foldersOf,
  GENERATED_OWNER,
  INTEGRATOR,
  type OwnedFolder,
  ownerOf,
  ownershipRefusals,
  ROOT_OWNER,
} from '../src/ownership.ts';

const KNOWLEDGE = 'modules/knowledge/service';
const SEARCH = 'packages/adapters/search-postgres';
const EVENTS = 'modules/webhooks/service';
const INFRA = 'infra';
const INFRA_AWS = 'infra/aws';
const CLIENT = 'packages/api-client';
const DESIGN = `${DESIGN_FOLDER}/devresponse-voice-design.md`;

const folders: OwnedFolder[] = [
  { path: CONTRACTS_FOLDER, owner: CONTRACTS_OWNER },
  { path: KNOWLEDGE, owner: 'W1-KNOW' },
  { path: SEARCH, owner: 'W1-KNOW' },
  { path: EVENTS, owner: 'W1-EVT' },
  { path: 'packages/adapters/email-ses', owner: 'W1-SUPA' },
  { path: 'packages/adapters/storage-r2', owner: 'W1-SUPB' },
  { path: 'modules/ops/observability', owner: 'W1-OPS' },
  { path: INFRA, owner: 'W1-INFRA' },
  { path: INFRA_AWS, owner: 'W3-AWS' },
  { path: 'phase0', owner: 'P0-1' },
  { path: CLIENT, owner: GENERATED_OWNER },
  { path: 'toolchain/ci', owner: ROOT_OWNER },
];

function refused(branch: string, changed: string[]): string[] {
  return ownershipRefusals({ branch, changed, folders }).map((refusal) => refusal.path);
}

describe('ownership: the branch', () => {
  it('reads the work package from wp/<id>-<slug>, in any letter case', () => {
    expect(classifyBranch('wp/w1-know-search', folders)).toEqual({ kind: 'work-package', owner: 'W1-KNOW' });
    expect(classifyBranch('wp/W1-KNOW-search', folders)).toEqual({ kind: 'work-package', owner: 'W1-KNOW' });
    expect(classifyBranch('WP/W1-Know-Search', folders)).toEqual({ kind: 'work-package', owner: 'W1-KNOW' });
    expect(classifyBranch('wp/f3-rules', folders)).toEqual({ kind: 'work-package', owner: CONTRACTS_OWNER });
    expect(classifyBranch('wp/p0-1-recorder', folders)).toEqual({ kind: 'work-package', owner: 'P0-1' });
    expect(classifyBranch('wp/f1-ci', folders)).toEqual({ kind: 'work-package', owner: ROOT_OWNER });
  });

  it('tells apart IDs that begin alike', () => {
    expect(classifyBranch('wp/w1-supa-email', folders)).toEqual({ kind: 'work-package', owner: 'W1-SUPA' });
    expect(classifyBranch('wp/w1-supb-storage', folders)).toEqual({ kind: 'work-package', owner: 'W1-SUPB' });
    expect(classifyBranch('wp/w1-sup-email', folders)).toEqual({ kind: 'unknown' });
    const alike: OwnedFolder[] = [
      { path: 'packages/a', owner: 'W1-A' },
      { path: 'packages/b', owner: 'W1-A-B' },
    ];
    expect(classifyBranch('wp/w1-a-b-fix', alike)).toEqual({ kind: 'work-package', owner: 'W1-A-B' });
    expect(classifyBranch('wp/w1-a-fix', alike)).toEqual({ kind: 'work-package', owner: 'W1-A' });
  });

  it("knows the integrator's branches and the design branch", () => {
    for (const branch of ['wp/integrator-wave-1', 'wp/review-fixes', 'wp/int-status', 'wp/Review-fixes']) {
      expect(classifyBranch(branch, folders)).toEqual({ kind: 'integrator' });
    }
    expect(classifyBranch('wp/design-v2', folders)).toEqual({ kind: 'design' });
  });

  it('knows no other branch', () => {
    const unknown = [
      'main',
      'feature/search',
      'w1-know-search',
      'wp/w1-know',
      'wp/w1-know-',
      'wp/w9-nope-x',
      'wp/ci-client',
      'wp/integrator-',
      'wp/integrator',
      'wp/design-',
      'wp/reviewer',
      'wp/interim',
      'x/wp/review-fixes',
      'wp/',
      '',
    ];
    for (const branch of unknown) expect(classifyBranch(branch, folders)).toEqual({ kind: 'unknown' });
  });

  it('refuses every change from a branch it does not know, naming the branch', () => {
    const refusals = ownershipRefusals({ branch: 'feature/search', changed: [`${KNOWLEDGE}/src/a.ts`], folders });
    expect(refusals.map((refusal) => refusal.path)).toEqual(['feature/search']);
    expect(refusals[0]?.reason).toMatch(/wp\/<id>-<slug>/);
    expect(refused('wp/ci-client', [])).toEqual(['wp/ci-client']);
  });
});

describe('ownership: who owns a path', () => {
  it('is the deepest owned folder that holds it', () => {
    expect(ownerOf(`${KNOWLEDGE}/src/index.ts`, folders)).toBe('W1-KNOW');
    expect(ownerOf(`${SEARCH}/src/index.ts`, folders)).toBe('W1-KNOW');
    expect(ownerOf(`${INFRA}/restore.ts`, folders)).toBe('W1-INFRA');
    expect(ownerOf(`${INFRA_AWS}/main.tf`, folders)).toBe('W3-AWS');
    expect(ownerOf('infra/aws-notes.md', folders)).toBe('W1-INFRA');
    expect(ownerOf('packages/knowledge-base/src/a.ts', folders)).toBe(null);
    expect(ownerOf('packages/billing/new/src/a.ts', folders)).toBe(null);
    expect(ownerOf('scripts/a.sh', folders)).toBe(null);
  });

  it('gives the root, the toolchain and the workflows to F1, and the status board and docs to the integrator', () => {
    for (const path of ['AGENTS.md', 'package.json', 'bun.lock', 'workspace-layout.json', 'tsconfig.json']) {
      expect(ownerOf(path, folders)).toBe(ROOT_OWNER);
    }
    expect(ownerOf('toolchain/new-tool/src/a.ts', folders)).toBe(ROOT_OWNER);
    expect(ownerOf('.github/workflows/ci.yml', folders)).toBe(ROOT_OWNER);
    expect(ownerOf('STATUS.md', folders)).toBe(INTEGRATOR);
    expect(ownerOf('docs/briefs/F1.md', folders)).toBe(INTEGRATOR);
    expect(ownerOf('docs/README.md', folders)).toBe(INTEGRATOR);
    expect(ownerOf(DESIGN, folders)).toBe(INTEGRATOR);
    expect(ownerOf('docs/runbooks/README.md', folders)).toBe('W1-OPS');
  });
});

describe('ownership: a work package writes only in its folders (AGENTS.md rule 1)', () => {
  it('passes changes inside its own folders, its documents and questions included', () => {
    const own = [
      `${KNOWLEDGE}/src/index.ts`,
      `${KNOWLEDGE}/test/a.test.ts`,
      `${KNOWLEDGE}/migrations/20261204000000_knowledge_init.sql`,
      `${KNOWLEDGE}/package.json`,
      `${KNOWLEDGE}/QUESTIONS.md`,
      `${KNOWLEDGE}/README.md`,
      `${KNOWLEDGE}/runbook.md`,
      `${SEARCH}/src/index.ts`,
    ];
    expect(refused('wp/w1-know-search', own)).toEqual([]);
    expect(refused('wp/w1-know-search', [])).toEqual([]);
  });

  it("refuses another package's file, a folder with no owner, the root and the toolchain", () => {
    const others = [
      `${EVENTS}/src/index.ts`,
      `${EVENTS}/QUESTIONS.md`,
      'packages/knowledge-base/src/a.ts',
      'packages/new/src/a.ts',
      'package.json',
      'workspace-layout.json',
      'tsconfig.json',
      'AGENTS.md',
      'STATUS.md',
      'docs/briefs/W1-KNOW.md',
      'toolchain/ci/src/ownership.ts',
      '.github/workflows/ci.yml',
      `${CLIENT}/src/schema.ts`,
    ];
    expect(refused('wp/w1-know-search', [`${KNOWLEDGE}/src/index.ts`, ...others])).toEqual(others);
  });

  it('says whose the file is', () => {
    const reasons = ownershipRefusals({
      branch: 'wp/w1-know-search',
      changed: [`${EVENTS}/src/a.ts`, 'STATUS.md', 'packages/new/a.ts', `${CLIENT}/a.ts`],
      folders,
    }).map((refusal) => refusal.reason);
    expect(reasons[0]).toMatch(/W1-KNOW does not own it; it belongs to W1-EVT\./);
    expect(reasons[1]).toMatch(/belongs to the integrator\./);
    expect(reasons[2]).toMatch(/belongs to no work package/);
    expect(reasons[3]).toMatch(/belongs to CI/);
  });

  it('keeps a folder inside another folder with its own owner', () => {
    expect(refused('wp/w1-infra-restore', [`${INFRA}/restore.ts`, `${INFRA_AWS}/main.tf`])).toEqual([
      `${INFRA_AWS}/main.tf`,
    ]);
    expect(refused('wp/w3-aws-terraform', [`${INFRA}/restore.ts`, `${INFRA_AWS}/main.tf`])).toEqual([
      `${INFRA}/restore.ts`,
    ]);
  });

  it('lets F1 change the root, the toolchain and the workflows, and nothing else', () => {
    const own = [
      'package.json',
      'AGENTS.md',
      'workspace-layout.json',
      'toolchain/ci/src/a.ts',
      '.github/workflows/ci.yml',
    ];
    expect(refused('wp/f1-ci', own)).toEqual([]);
    expect(refused('wp/f1-ci', [...own, 'STATUS.md', `${EVENTS}/src/a.ts`, 'docs/briefs/F1.md'])).toEqual([
      'STATUS.md',
      `${EVENTS}/src/a.ts`,
      'docs/briefs/F1.md',
    ]);
  });

  it('lets W1-OPS keep the runbook index', () => {
    expect(refused('wp/w1-ops-slos', ['docs/runbooks/README.md', 'modules/ops/observability/src/a.ts'])).toEqual([]);
    expect(refused('wp/w1-know-search', ['docs/runbooks/knowledge.md'])).toEqual(['docs/runbooks/knowledge.md']);
  });

  it('no longer lets the phase 0 package add itself to the root', () => {
    expect(refused('wp/p0-1-recorder', ['phase0/src/cli.ts'])).toEqual([]);
    expect(refused('wp/p0-1-recorder', ['phase0/src/cli.ts', 'package.json', 'tsconfig.json'])).toEqual([
      'package.json',
      'tsconfig.json',
    ]);
  });

  it('counts a path once', () => {
    expect(refused('wp/w1-know-search', [`${EVENTS}/a.ts`, `${EVENTS}/a.ts`])).toEqual([`${EVENTS}/a.ts`]);
  });
});

describe('ownership: contracts are read-only (AGENTS.md rule 2)', () => {
  const contract = `${CONTRACTS_FOLDER}/src/knowledge.ts`;

  it('refuses a contract edited inside a work package pull request', () => {
    const refusals = ownershipRefusals({
      branch: 'wp/w1-know-search',
      changed: [`${KNOWLEDGE}/src/index.ts`, contract],
      folders,
    });
    expect(refusals.map((refusal) => refusal.path)).toEqual([contract]);
    expect(refusals[0]?.reason).toMatch(/contract change request/);
  });

  it('passes a contract change request: a pull request that touches only the contracts', () => {
    expect(refused('wp/w1-know-contract-change', [contract, `${CONTRACTS_FOLDER}/test/knowledge.test.ts`])).toEqual([]);
  });

  it('refuses a contract change request that touches anything else, even a file nobody may change', () => {
    expect(refused('wp/w1-know-contract-change', [contract, 'STATUS.md'])).toEqual([contract, 'STATUS.md']);
    expect(refused('wp/w1-know-contract-change', [contract, 'packages/contracts-extra/a.ts'])).toEqual([
      contract,
      'packages/contracts-extra/a.ts',
    ]);
  });

  it('lets F3 change the contracts with its other work, but not other folders', () => {
    expect(refused('wp/f3-rules', [contract])).toEqual([]);
    expect(refused('wp/f3-rules', [contract, `${EVENTS}/src/index.ts`])).toEqual([`${EVENTS}/src/index.ts`]);
  });
});

describe('ownership: the integrator and the design', () => {
  const anything = [
    `${CONTRACTS_FOLDER}/src/knowledge.ts`,
    `${KNOWLEDGE}/src/index.ts`,
    `${EVENTS}/src/index.ts`,
    'STATUS.md',
    'workspace-layout.json',
    'docs/briefs/W1-KNOW.md',
    'packages/new/src/a.ts',
    '.github/workflows/ci.yml',
  ];

  it("lets the integrator's branches change anything but the design", () => {
    for (const branch of ['wp/integrator-wave-1', 'wp/review-fixes', 'wp/int-status']) {
      expect(refused(branch, anything)).toEqual([]);
      expect(refused(branch, [...anything, DESIGN, `${DESIGN_FOLDER}/research/notes.md`])).toEqual([
        DESIGN,
        `${DESIGN_FOLDER}/research/notes.md`,
      ]);
    }
  });

  it('refuses a design change from every work package, with or without other changes', () => {
    for (const branch of ['wp/w1-know-search', 'wp/f1-ci', 'wp/f3-rules', 'wp/w1-ops-slos']) {
      const refusals = ownershipRefusals({ branch, changed: [DESIGN], folders });
      expect(refusals.map((refusal) => refusal.path)).toEqual([DESIGN]);
      expect(refusals[0]?.reason).toMatch(/Yuri's approval/);
    }
    expect(refused('wp/w1-know-search', [`${KNOWLEDGE}/src/index.ts`, DESIGN])).toEqual([DESIGN]);
    expect(refused('wp/w1-know-change', [`${CONTRACTS_FOLDER}/src/a.ts`, DESIGN])).toEqual([
      `${CONTRACTS_FOLDER}/src/a.ts`,
      DESIGN,
    ]);
  });

  it('passes a design change only on the design branch, with what must follow it', () => {
    expect(refused('wp/design-v2', [DESIGN])).toEqual([]);
    expect(
      refused('wp/design-v2', [DESIGN, 'workspace-layout.json', 'toolchain/composition/test/design.test.ts']),
    ).toEqual([]);
  });

  it('does not take a folder that only begins like the design folder for the design', () => {
    expect(refused('wp/integrator-docs', ['docs/design-notes/a.md', 'docs/designs.md'])).toEqual([]);
  });
});

describe('ownership: workspace-layout.json', () => {
  const repo = resolve(import.meta.dirname, '../../..');
  const real = foldersOf(readFileSync(resolve(repo, 'workspace-layout.json'), 'utf8'));

  it('gives every work package in the layout a branch and its own folders', () => {
    const owners = new Set(real.map((folder) => folder.owner));
    owners.delete(GENERATED_OWNER);
    for (const owner of owners) {
      const branch = `wp/${owner.toLowerCase()}-work`;
      expect(classifyBranch(branch, real)).toEqual({ kind: 'work-package', owner });
      const own = real.filter((folder) => folder.owner === owner).map((folder) => `${folder.path}/src/index.ts`);
      expect(ownershipRefusals({ branch, changed: own, folders: real })).toEqual([]);
      const others = real.filter((folder) => folder.owner !== owner).map((folder) => `${folder.path}/src/index.ts`);
      const refusedPaths = ownershipRefusals({ branch, changed: [...own, ...others], folders: real }).map(
        (refusal) => refusal.path,
      );
      expect(refusedPaths).toEqual(others);
    }
  });

  it('holds the contracts for F3 and the generated client for nobody', () => {
    expect(ownerOf(`${CONTRACTS_FOLDER}/src/index.ts`, real)).toBe(CONTRACTS_OWNER);
    expect(ownerOf(`${CLIENT}/src/index.ts`, real)).toBe(GENERATED_OWNER);
  });

  it('refuses a layout it cannot read', () => {
    expect(() => foldersOf('{}')).toThrow(/no "packages" list/);
    expect(() => foldersOf('{"packages":[{"path":"a"}]}')).toThrow(/no path or no owner/);
    expect(() => foldersOf('{"packages":[{"path":"a","owner":1}]}')).toThrow(/not text/);
    expect(foldersOf('{"packages":[{"path":"a","owner":"F1","kind":"x"}]}')).toEqual([{ path: 'a', owner: 'F1' }]);
  });
});
