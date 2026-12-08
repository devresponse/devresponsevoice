// Checks on the root files CI depends on: the pinned runtime versions, what the typecheck covers,
// the lint rule against the Bun global, and the shape of the workflows.

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from '@devresponse/voice-testing';
import ts from 'typescript';

const repo = resolve(import.meta.dirname, '../../..');
const read = (path: string): string => readFileSync(join(repo, path), 'utf8');

describe('pinned runtime versions', () => {
  const dockerfile = read('Dockerfile');
  const arg = (name: string): string => new RegExp(`^ARG ${name}=(\\S+)$`, 'm').exec(dockerfile)?.[1] ?? '';

  it('tests on the Node release the image ships', () => {
    const tested = read('.node-version').trim();
    expect(tested).toMatch(/^24\.\d+\.\d+$/);
    expect(tested).toBe(arg('NODE_VERSION'));
  });

  it('tests on the Bun release the image ships', () => {
    const manager = (JSON.parse(read('package.json')) as { packageManager: string }).packageManager;
    expect(manager).toBe(`bun@${arg('BUN_VERSION')}`);
  });
});

describe('the typecheck', () => {
  interface Layout {
    packages: { path: string }[];
  }

  /** The files `tsc -p tsconfig.json` would check in a repository that holds exactly `files`. */
  function typechecked(files: readonly string[]): string[] {
    const root = mkdtempSync(join(tmpdir(), 'voice-tsconfig-'));
    try {
      for (const file of files) {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), 'export {};\n');
      }
      const config = ts.readConfigFile(join(repo, 'tsconfig.json'), ts.sys.readFile);
      const raw = config.config as { include: string[]; exclude: string[] };
      const parsed = ts.parseJsonConfigFileContent({ include: raw.include, exclude: raw.exclude }, ts.sys, root);
      const real = ts.sys.realpath?.(root) ?? root;
      return parsed.fileNames.map((name) => name.replace(`${real}/`, '').replace(`${root}/`, '')).sort();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it('covers the conventional files at a package root, and src and test, in every package of the layout', () => {
    const layout = JSON.parse(read('workspace-layout.json')) as Layout;
    const files = layout.packages.flatMap(({ path }) => [
      `${path}/routes.ts`,
      `${path}/jobs.ts`,
      `${path}/env.ts`,
      `${path}/src/index.ts`,
      `${path}/src/deep/er.ts`,
      `${path}/test/index.test.ts`,
    ]);
    expect(layout.packages.length).toBeGreaterThan(40);
    expect(typechecked(files)).toEqual([...files].sort());
  });

  it('covers phase0 and every script under infra', () => {
    const files = ['infra/aws/restore.ts', 'infra/restore.ts', 'infra/scripts/deep/replay.ts', 'phase0/run.ts'];
    expect(typechecked(files)).toEqual(files);
  });

  it('leaves out installed packages and the one Bun-only file, which has its own project', () => {
    const files = ['packages/events/node_modules/x/index.ts', 'toolchain/testing/src/bun.ts'];
    expect(typechecked([...files, 'packages/events/src/a.ts'])).toEqual(['packages/events/src/a.ts']);
  });
});

describe('lint: no Bun global', () => {
  const biome = join(repo, 'node_modules/@biomejs/biome/bin/biome');

  /** The lines of `source` on which Biome, with this repository's configuration, reports an error. */
  function errorLines(source: string): number[] {
    const root = mkdtempSync(join(tmpdir(), 'voice-lint-'));
    try {
      writeFileSync(join(root, 'probe.ts'), source);
      const args = ['lint', `--config-path=${join(repo, 'biome.json')}`, '--vcs-enabled=false', '--reporter=json'];
      const { NODE_TEST_CONTEXT: _parentRun, ...env } = process.env;
      const run = spawnSync(process.execPath, [biome, ...args, 'probe.ts'], { cwd: root, env, encoding: 'utf8' });
      const report = JSON.parse(run.stdout) as {
        diagnostics: { severity: string; location: { start?: { line: number }; span?: [number, number] } }[];
      };
      const lineOf = (offset: number): number => source.slice(0, offset).split('\n').length;
      const lines = report.diagnostics
        .filter((diagnostic) => diagnostic.severity === 'error')
        .map(({ location }) => location.start?.line ?? lineOf(location.span?.[0] ?? 0));
      return [...new Set(lines)].sort((a, b) => a - b);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it(
    'refuses the global however it is reached, and allows process.versions.bun',
    () => {
      const source = [
        'export const a = Bun.version;',
        'export const b = globalThis.Bun;',
        "export const c = globalThis['Bun'];",
        'export const d = typeof globalThis.Bun?.version;',
        'export const e = globalThis?.Bun;',
        'export const f = (globalThis as Record<string, unknown>).Bun;',
        'export const { Bun: g } = globalThis as never;',
        'export const h = process.versions.bun;',
        'export const i = typeof process.versions.bun === "string" ? "bun" : "node";',
        '',
      ].join('\n');
      expect(errorLines(source)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    },
    { timeout: 30_000 },
  );
});

describe('workflows', () => {
  /** The text of each job in a workflow file, by job id. */
  function jobs(file: string): Record<string, string> {
    const text = read(file);
    const body = text.slice(text.indexOf('\njobs:\n') + '\njobs:\n'.length);
    const result: Record<string, string> = {};
    let current = '';
    for (const line of body.split('\n')) {
      const start = /^ {2}([a-z][\w-]*):\s*$/.exec(line);
      if (start?.[1]) current = start[1];
      else if (current) result[current] = `${result[current] ?? ''}${line}\n`;
    }
    return result;
  }

  /** A job's text without its comment lines. */
  const code = (job: string | undefined): string =>
    (job ?? '')
      .split('\n')
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n');

  /** A GitHub Actions expression, as it is written in a workflow file. */
  const expression = (inner: string): string => `\${{ ${inner} }}`;

  const workflowFiles = ['ci.yml', 'merge-bot.yml', 'tz-watch.yml'].map((name) => `.github/workflows/${name}`);

  it('pin every action by a full commit hash', () => {
    for (const file of workflowFiles) {
      const uses = read(file).match(/uses: .*/g) ?? [];
      expect(uses.length).toBeGreaterThan(0);
      for (const use of uses) expect(use).toMatch(/^uses: [\w-]+\/[\w-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
    }
  });

  it('never put an event field into a shell line', () => {
    for (const file of workflowFiles) {
      const text = read(file);
      const runBlocks = text.match(/run: (?:[|>]-?\n(?: {10,}.*\n|\n)+|.*\n)/g) ?? [];
      expect(runBlocks.length).toBeGreaterThan(0);
      for (const block of runBlocks) expect(block).not.toMatch(/\$\{\{\s*github\.(?:event|head_ref|actor)/);
    }
  });

  describe('merge bot', () => {
    const bot = jobs('.github/workflows/merge-bot.yml');
    const whole = read('.github/workflows/merge-bot.yml');

    it('gives no job a right by default', () => {
      expect(whole).toMatch(/^permissions: \{\}$/m);
    });

    it('runs the install, the generators and the typecheck in a job that can only read', () => {
      const regenerate = code(bot.regenerate);
      expect(regenerate).toContain('bun toolchain/ci/src/regenerate.ts --stage');
      expect(regenerate).toContain('bun run typecheck');
      expect(regenerate).toMatch(/permissions:\n\s+contents: read\n/);
      expect(regenerate).not.toMatch(/: write/);
      expect(regenerate).not.toMatch(/github\.token|secrets\./);
    });

    it('keeps no token on disk in any checkout', () => {
      for (const file of workflowFiles.slice(1)) {
        const checkouts = read(file).match(/uses: actions\/checkout@[^\n]*\n(?: {8,}.*\n)*/g) ?? [];
        expect(checkouts.length).toBeGreaterThan(0);
        for (const checkout of checkouts) expect(checkout).toContain('persist-credentials: false');
      }
    });

    it('runs no dependency and no package script in the job that can write', () => {
      const push = code(bot.push);
      expect(push).toMatch(/contents: write/);
      expect(push).not.toMatch(/bun install|bun run|bunx|npm |regenerate\.ts/);
      expect(push).toContain('bun toolchain/ci/src/generated.ts --staged');
      // The token reaches the two steps that need it and no other.
      expect(push.match(/\$\{\{ github\.token \}\}/g)).toHaveLength(2);
      expect(push.indexOf('generated.ts --staged')).toBeLessThan(push.indexOf('git commit'));
      expect(push.indexOf('git commit')).toBeLessThan(push.indexOf('github.token'));
    });

    it('applies the patch to the index only, so the check that follows is the checked-out one', () => {
      // `git apply --index` would also rewrite the working tree, and the patch could then replace
      // generated.ts itself before it runs, in the one job that can write. With --cached the working
      // tree stays the main that was checked out, so the checker is the reviewed one and it sees
      // every path the patch stages.
      const push = code(bot.push);
      const apply = 'git apply --cached "$RUNNER_TEMP/regenerated/regenerated.patch"';
      expect(push).toContain(apply);
      expect(whole.match(/git apply\b.*/g)).toEqual([apply]);
      expect(whole).not.toMatch(/git apply\b.*--index/);
      const lines = push.split('\n').map((line) => line.trim());
      expect(lines[lines.indexOf(apply) + 1]).toBe('bun toolchain/ci/src/generated.ts --staged');
    });

    it('starts CI on the commit it pushed, which a push with its own token would not', () => {
      expect(code(bot.push)).toContain('gh workflow run ci.yml --repo "$GITHUB_REPOSITORY" --ref main');
      expect(code(bot.push)).toMatch(/actions: write/);
    });

    it('tells somebody when a run fails', () => {
      const report = code(bot.report);
      expect(report).toMatch(/needs: \[regenerate, push\]/);
      expect(report).toMatch(/if: failure\(\)/);
      expect(report).toMatch(/permissions:\n\s+issues: write\n/);
      expect(report).toContain('gh issue create');
    });

    it('does not claim that the actor guard recognizes an App token', () => {
      expect(whole).not.toContain('also covers a future push made with an app token');
      expect(bot.regenerate).toContain('fetch-depth: 2');
    });
  });

  describe('CI', () => {
    const ci = jobs('.github/workflows/ci.yml');
    const whole = read('.github/workflows/ci.yml');

    it('runs for a merge queue and when the merge bot starts it', () => {
      const triggers = whole.slice(whole.indexOf('\non:\n'), whole.indexOf('\npermissions:'));
      for (const trigger of ['pull_request', 'merge_group', 'workflow_dispatch']) {
        expect(triggers).toMatch(new RegExp(`^ {2}${trigger}:$`, 'm'));
      }
      expect(triggers).toMatch(/^ {2}push:\n {4}branches: \[main\]$/m);
    });

    it('keeps the run the merge bot starts out of the group that a push to main cancels', () => {
      // Both runs have the ref refs/heads/main. Without the event name in the group, the next merge's
      // push run would cancel the frozen-lock run of the commit before it, and nobody would be told.
      expect(whole).toContain(
        [
          'concurrency:',
          `  group: ci-${expression('github.workflow')}-${expression('github.event_name')}-${expression('github.ref')}`,
          '  cancel-in-progress: true',
        ].join('\n'),
      );
    });

    it('freezes the lock in the run the merge bot starts, for every install and both image builds', () => {
      expect(whole).toContain(
        `INSTALL_FLAGS: ${expression("github.event_name == 'workflow_dispatch' && '--frozen-lockfile' || ''")}`,
      );
      expect(whole.match(/run: bun install \$INSTALL_FLAGS$/gm)).toHaveLength(2);
      expect(whole).not.toMatch(/run: bun install$/m);
      expect(code(ci.image)).toContain('--build-arg "INSTALL_FLAGS=$INSTALL_FLAGS"');
    });

    it('gives the image check a database to hand to the containers', () => {
      expect(code(ci.image)).toContain('image: pgvector/pgvector:pg18');
      expect(code(ci.image)).toContain('DATABASE_URL: postgres://postgres@localhost:5432/postgres');
    });

    it('checks ownership on pull requests, after the generated-files step', () => {
      const checks = code(ci.checks);
      const step = [
        '      - name: "Ownership: changes stay inside the work package\'s folders (AGENTS.md rules 1 and 2)"',
        "        if: github.event_name == 'pull_request'",
        '        env:',
        `          PR_HEAD_REF: ${expression('github.head_ref')}`,
        '        run: bun toolchain/ci/src/ownership.ts HEAD^1',
      ].join('\n');
      expect(checks).toContain(step);
      expect(checks.indexOf('generated.ts HEAD^1')).toBeLessThan(checks.indexOf(step));
    });

    it('opens an issue when main fails, and only then holds a right to write', () => {
      expect(whole).toMatch(/^permissions:\n {2}contents: read$/m);
      for (const job of ['checks', 'test', 'image']) expect(code(ci[job])).not.toMatch(/: write/);
      const report = code(ci.report);
      expect(report).toMatch(/needs: \[checks, test, image\]/);
      expect(report).toContain("if: failure() && github.event_name != 'pull_request'");
      expect(report).toMatch(/permissions:\n\s+issues: write\n/);
    });
  });
});
