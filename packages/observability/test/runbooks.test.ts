// Every runbook a rule names exists, with the section it points at, and every relative link in
// docs/runbooks resolves (docs/briefs/W1-OPS.md, "Runbooks": "a test checks that every link resolves").

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DEAD_MANS_SWITCH_NAMES, SLOS } from '@devresponse/voice-contracts';
import { findRepoRoot } from '@devresponse/voice-core';
import { describe, expect, it } from '@devresponse/voice-testing';
import { BURN_RUNBOOK, PAGE_RULES, PAGED_LOG_LINES, switchCondition } from '../src/index.ts';

const ROOT = findRepoRoot();
const RUNBOOKS = join(ROOT, 'docs', 'runbooks');

/** GitHub's anchor for a heading: lowercase, punctuation dropped, spaces as hyphens. */
function slug(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

function anchors(file: string): Set<string> {
  const text = readFileSync(file, 'utf8');
  const found = new Set<string>();
  for (const line of text.split('\n')) {
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    if (heading?.[1] !== undefined) found.add(slug(heading[1]));
  }
  return found;
}

/** Problems with a repository path with an optional `#anchor`, from `base`. */
function problem(target: string, base: string): string | null {
  const [path = '', anchor] = target.split('#');
  const file = path === '' ? base : resolve(dirname(base), path);
  if (!existsSync(file)) return `${target}: no such file`;
  if (anchor !== undefined && file.endsWith('.md') && !anchors(file).has(anchor))
    return `${target}: no section #${anchor}`;
  return null;
}

describe('runbooks', () => {
  it('every page rule and every switch names a runbook section that exists', () => {
    const named = [
      ...PAGE_RULES.map((rule) => rule.runbook),
      ...DEAD_MANS_SWITCH_NAMES.map(
        (name) => switchCondition(name, undefined, { now: new Date(0), firstRunAt: new Date(0) }).runbook ?? '',
      ),
      ...SLOS.map((slo) => `${BURN_RUNBOOK}#${slo.name.replaceAll('_', '-')}`),
      ...Object.values(PAGED_LOG_LINES).map((line) => line.runbook),
    ];
    const problems = named.map((target) => problem(target, join(ROOT, 'README.md'))).filter((p) => p !== null);
    expect(problems).toEqual([]);
  });

  it('the index links every runbook in the repository', () => {
    const index = join(RUNBOOKS, 'README.md');
    const linked = new Set(
      [...readFileSync(index, 'utf8').matchAll(/\]\(([^)\s#]+)(?:#[^)\s]*)?\)/g)].map((m) =>
        resolve(RUNBOOKS, m[1] ?? ''),
      ),
    );
    const runbooks: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.name === 'runbook.md') runbooks.push(path);
      }
    };
    for (const top of ['apps', 'packages', 'infra', 'phase0', 'toolchain']) {
      if (existsSync(join(ROOT, top))) walk(join(ROOT, top));
    }
    for (const name of readdirSync(RUNBOOKS)) {
      if (name.endsWith('.md') && name !== 'README.md') runbooks.push(join(RUNBOOKS, name));
    }
    expect(runbooks.length).toBeGreaterThan(30);
    expect(runbooks.filter((file) => !linked.has(file)).map((file) => file.slice(ROOT.length + 1))).toEqual([]);
  });

  it('every relative link in docs/runbooks resolves', () => {
    const problems: string[] = [];
    for (const name of readdirSync(RUNBOOKS).filter((file) => file.endsWith('.md'))) {
      const file = join(RUNBOOKS, name);
      for (const match of readFileSync(file, 'utf8').matchAll(/\]\(([^)\s]+)\)/g)) {
        const target = match[1] ?? '';
        if (/^[a-z]+:/i.test(target)) continue;
        const found = problem(target, file);
        if (found !== null) problems.push(`${name}: ${found}`);
      }
    }
    expect(problems).toEqual([]);
  });
});
