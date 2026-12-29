// Ties workspace-layout.json to the design itself: every code folder in the 20.2 tree and every
// folder a 20.5 card owns must be in the layout with the same owner, and the layout may not add
// product folders the design doesn't have. When the design changes, this check says where.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Violation } from './check.ts';
import type { Layout } from './layout.ts';

export const DESIGN_FILE = 'docs/design/devresponse-voice-design.md';

export interface DesignFolder {
  path: string;
  /** A work package ID, CI for generated code, or null when the design names no single owner. */
  owner: string | null;
  source: '20.2' | '20.5';
  /** A folder shared by a wave's packages (e.g. billing/, "W4-*"): its subfolders are the packages. */
  umbrella?: boolean;
}

const OWNER = /^(F[1-5]|P0-[12]|W[1-6]-[A-Z]+)$/;

function section(markdown: string, heading: string, next: RegExp): string {
  const start = markdown.indexOf(heading);
  if (start < 0) throw new Error(`design section "${heading}" not found`);
  const rest = markdown.slice(start + heading.length);
  const end = rest.search(next);
  return end < 0 ? rest : rest.slice(0, end);
}

/** Folders in the 20.2 tree under apps/, modules/, packages/, infra/ and phase0/, with the owner written beside each. */
export function treeFolders(markdown: string): DesignFolder[] {
  const block = /```\n([\s\S]*?)```/.exec(section(markdown, '### 20.2', /\n### /))?.[1];
  if (!block) throw new Error('the 20.2 tree code block was not found');
  const folders: DesignFolder[] = [];
  const parents: string[] = [];
  for (const line of block.split('\n')) {
    const match = /^( *)(\S+)(?:\s+(\S+))?/.exec(line);
    if (!match?.[2]) continue;
    const depth = (match[1] ?? '').length / 2;
    const name = match[2];
    if (!name.endsWith('/')) continue;
    parents.length = Math.max(0, depth - 1);
    const path = [...parents.slice(0, depth - 1), name.slice(0, -1)].join('/');
    parents[depth - 1] = name.slice(0, -1);
    if (depth === 0) continue;
    const ownerToken = (match[3] ?? '').replace(/,$/, '');
    // infra/ holds code too (the restore script and the deletion replay, card W1-INFRA). The tree
    // names two owners for it; the first owns the folder and the 20.5 cards give the other its subfolders.
    const isCode =
      path.startsWith('apps/') ||
      path.startsWith('modules/') ||
      path.startsWith('packages/') ||
      path === 'phase0' ||
      path === 'infra';
    // A module's own folder (modules/calls) holds packages; only its subfolders are packages.
    const moduleFolder = /^modules\/[^/]+$/.test(path);
    if (!isCode || moduleFolder || path === 'packages' || path.includes('<')) continue;
    let owner: string | null = OWNER.test(ownerToken) ? ownerToken : null;
    if (path === 'packages/api-client') owner = 'CI';
    if (/^W[1-6]-\*$/.test(ownerToken)) folders.push({ path, owner: null, source: '20.2', umbrella: true });
    else folders.push({ path, owner, source: '20.2' });
  }
  return folders;
}

function cells(row: string): string[] {
  return row
    .trim()
    .replace(/^\||\|$/g, '')
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim());
}

/** Folders each 20.5 card says it owns (code folders in this repository only). */
export function cardFolders(markdown: string): DesignFolder[] {
  const text = section(markdown, '### 20.5', /\n### /);
  const folders: DesignFolder[] = [];
  let ownsColumn = -1;
  for (const line of text.split('\n')) {
    if (!line.startsWith('|')) {
      ownsColumn = -1;
      continue;
    }
    const row = cells(line);
    if (row[0] === 'ID') {
      ownsColumn = row.indexOf('Owns');
      continue;
    }
    const id = /^\*\*(.+?)\*\*$/.exec(row[0] ?? '')?.[1];
    if (!id || ownsColumn < 0 || !OWNER.test(id)) continue;
    let adapterContext = false;
    for (const token of (row[ownsColumn] ?? '').match(/`[^`]+`/g) ?? []) {
      const raw = token.slice(1, -1).replace(/\/$/, '');
      if (/^(AGENTS\.md|docs|devresponse|app-voice)/.test(raw) || raw.includes('.')) continue;
      let path: string;
      if (raw === 'infra' || raw.startsWith('infra/')) {
        path = raw;
      } else if (raw.startsWith('adapters/')) {
        adapterContext = true;
        path = `packages/${raw}`;
      } else if (adapterContext && !raw.includes('/')) {
        path = `packages/adapters/${raw}`;
      } else if (raw.startsWith('apps/') || raw.startsWith('modules/')) {
        path = raw;
      } else {
        path = `packages/${raw}`;
      }
      folders.push({ path, owner: id, source: '20.5' });
    }
  }
  return folders;
}

export function designFolders(repo: string): DesignFolder[] | null {
  const file = join(repo, DESIGN_FILE);
  if (!existsSync(file)) return null;
  const markdown = readFileSync(file, 'utf8');
  return [...treeFolders(markdown), ...cardFolders(markdown)];
}

export function checkDesign(repo: string, layout: Layout): Violation[] {
  const folders = designFolders(repo);
  if (folders === null) return [];
  const out: Violation[] = [];
  const layoutByPath = new Map(layout.packages.map((p) => [p.path, p]));
  const designPaths = new Set(folders.filter((f) => !f.umbrella).map((f) => f.path));
  for (const folder of folders) {
    if (folder.umbrella) {
      if (!layout.packages.some((p) => p.path.startsWith(`${folder.path}/`))) {
        out.push({
          rule: 'design.missing-folder',
          package: folder.path,
          message: `design ${folder.source} has ${folder.path}/ with a package per subfolder, but workspace-layout.json has none`,
        });
      }
      continue;
    }
    const listed = layoutByPath.get(folder.path);
    if (!listed) {
      out.push({
        rule: 'design.missing-folder',
        package: folder.path,
        message: `design ${folder.source} has ${folder.path}, but workspace-layout.json doesn't`,
      });
    } else if (folder.owner !== null && listed.owner !== folder.owner) {
      out.push({
        rule: 'design.owner-mismatch',
        package: folder.path,
        message: `design ${folder.source} gives ${folder.path} to ${folder.owner}; workspace-layout.json says ${listed.owner}`,
      });
    }
  }
  for (const listed of layout.packages) {
    if (listed.kind === 'toolchain' || designPaths.has(listed.path)) continue;
    out.push({
      rule: 'design.unknown-folder',
      package: listed.path,
      message: `${listed.path} is in workspace-layout.json but in neither design 20.2 nor any 20.5 card`,
    });
  }
  return out;
}
