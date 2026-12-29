// Workspace discovery (src/workspace.ts): the root package.json's workspaces, including the module
// packages one folder deep under modules/<module>/.

import { describe, expect, test } from '@devresponse/voice-testing';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listPackages } from '../src/workspace.ts';

function repo(workspaces: string[], packages: string[]): string {
  const root = mkdtempSync(join(tmpdir(), 'workspace-'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'root', workspaces }));
  for (const path of packages) {
    mkdirSync(join(root, path), { recursive: true });
    writeFileSync(join(root, path, 'package.json'), JSON.stringify({ name: `@t/${path.replaceAll('/', '-')}` }));
  }
  return root;
}

describe('listPackages', () => {
  test('finds packages under dir, dir/* and dir/*/*, sorted by path', () => {
    const root = repo(
      ['phase0', 'packages/*', 'modules/*/*'],
      ['phase0', 'packages/db', 'modules/calls/runner', 'modules/calls/tools', 'modules/core/uploads'],
    );
    mkdirSync(join(root, 'modules/chat/notes'), { recursive: true });
    expect(listPackages(root).map((p) => p.path)).toEqual([
      'modules/calls/runner',
      'modules/calls/tools',
      'modules/core/uploads',
      'packages/db',
      'phase0',
    ]);
  });

  test('refuses a pattern with a star before a fixed folder', () => {
    const root = repo(['*/service'], []);
    expect(() => listPackages(root)).toThrow('unsupported workspaces pattern');
  });
});
