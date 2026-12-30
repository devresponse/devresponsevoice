import { resolve } from 'node:path';
import { describe, expect, it } from '@devresponse/voice-testing';
import { checkRepository, formatViolation } from '../src/check.ts';
import { checkDesign, designFolders } from '../src/design.ts';
import { loadLayout, rulesFor } from '../src/layout.ts';

const repo = resolve(import.meta.dirname, '../../..');

describe('the design (docs/design)', () => {
  const folders = designFolders(repo) ?? [];

  it('yields the 20.2 tree and the folders the 20.5 cards own', () => {
    const find = (path: string, source: string) => folders.find((f) => f.path === path && f.source === source);
    expect(find('packages/contracts', '20.2')?.owner).toBe('F3');
    expect(find('apps/server', '20.2')?.owner).toBe('F4');
    expect(find('modules/calls/runner', '20.2')?.owner).toBe('W1-RUN');
    expect(find('packages/api-client', '20.2')?.owner).toBe('CI');
    expect(find('phase0', '20.2')?.owner).toBe('P0-1');
    expect(find('infra', '20.2')?.owner).toBe('W1-INFRA');
    expect(find('infra', '20.5')?.owner).toBe('W1-INFRA');
    expect(find('infra/aws', '20.5')?.owner).toBe('W3-AWS');
    expect(find('infra/dns-2', '20.5')?.owner).toBe('W3-AWS');
    expect(find('modules/billing/service', '20.2')?.owner).toBe('W4-BILL');
    expect(find('packages/adapters/email-postmark', '20.5')?.owner).toBe('W1-SUPA');
    expect(find('packages/adapters/search-postgres', '20.5')?.owner).toBe('W1-KNOW');
    expect(find('modules/ops/drills', '20.5')?.owner).toBe('W3-DRILL');
    expect(folders.some((f) => f.path.startsWith('packages/docs') || f.path.startsWith('packages/infra'))).toBe(false);
  });

  it('counts infra/ as code, so a layout without it fails', () => {
    const layout = loadLayout(repo);
    const without = { ...layout, packages: layout.packages.filter((p) => !p.path.startsWith('infra')) };
    // Only what leaving infra/ out adds: whatever else the repository and the design disagree on is
    // the next test's.
    const already = new Set(checkDesign(repo, layout).map((v) => `${v.rule} ${v.package}`));
    const added = checkDesign(repo, without)
      .map((v) => `${v.rule} ${v.package}`)
      .filter((violation) => !already.has(violation));
    expect(added).toEqual([
      'design.missing-folder infra',
      'design.missing-folder infra',
      'design.missing-folder infra/aws',
      'design.missing-folder infra/dns-2',
    ]);
  });
});

describe('this repository', () => {
  const layout = loadLayout(repo);

  it('matches the design: every folder, with its owner', () => {
    expect(checkDesign(repo, layout).map(formatViolation)).toEqual([]);
  });

  it('lets the phase 0 scripts use a database driver, for the section 19 check of the jobs library on Bun', () => {
    const phase0 = layout.packages.find((p) => p.path === 'phase0');
    expect(phase0?.owner).toBe('P0-1');
    if (!phase0) return;
    const rules = rulesFor(layout, phase0);
    expect(rules.database).toBe('driver');
    expect(layout.databaseLibraries.driver).toContain('pg-boss');
    expect(rules.internal).toEqual(new Set(['@devresponse/voice-contracts', '@devresponse/voice-testing']));
  });

  it('keeps the fakes and the contract suites out of product code', () => {
    expect(layout.testOnlyImports).toEqual([
      '@devresponse/voice-contracts/fakes',
      '@devresponse/voice-contracts/suites',
    ]);
  });

  it('follows its own layout and import rules', () => {
    expect(checkRepository(repo, layout).map(formatViolation)).toEqual([]);
  });
});
