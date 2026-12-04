import { resolve } from 'node:path';
import { describe, expect, it } from '@devresponse/voice-testing';
import { checkRepository, formatViolation } from '../src/check.ts';
import { checkDesign, designFolders } from '../src/design.ts';
import { loadLayout } from '../src/layout.ts';

const repo = resolve(import.meta.dirname, '../../..');

describe('the design (docs/design)', () => {
  const folders = designFolders(repo) ?? [];

  it('yields the 20.2 tree and the folders the 20.5 cards own', () => {
    const find = (path: string, source: string) => folders.find((f) => f.path === path && f.source === source);
    expect(find('packages/contracts', '20.2')?.owner).toBe('F3');
    expect(find('apps/server', '20.2')?.owner).toBe('F4');
    expect(find('packages/calls/runner', '20.2')?.owner).toBe('W1-RUN');
    expect(find('packages/api-client', '20.2')?.owner).toBe('CI');
    expect(find('phase0', '20.2')?.owner).toBe('P0-1');
    expect(find('packages/billing', '20.2')?.umbrella).toBe(true);
    expect(find('packages/adapters/email-postmark', '20.5')?.owner).toBe('W1-SUPA');
    expect(find('packages/adapters/search-postgres', '20.5')?.owner).toBe('W1-KNOW');
    expect(find('packages/drills', '20.5')?.owner).toBe('W3-DRILL');
    expect(folders.some((f) => f.path.startsWith('packages/docs') || f.path.startsWith('packages/infra'))).toBe(false);
  });
});

describe('this repository', () => {
  const layout = loadLayout(repo);

  it('matches the design: every folder, with its owner', () => {
    expect(checkDesign(repo, layout).map(formatViolation)).toEqual([]);
  });

  it('follows its own layout and import rules', () => {
    expect(checkRepository(repo, layout).map(formatViolation)).toEqual([]);
  });
});
