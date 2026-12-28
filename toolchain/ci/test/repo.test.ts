// Checks on the root files CI depends on: the pinned runtime versions, what the typecheck covers,
// the lint rule against the Bun global, and the shape of the workflows.

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

  /** Packages that run in a browser: they have the DOM's types, in a project of their own that `typecheck` runs too. */
  const BROWSER = ['modules/chat/widget'];

  /** The files `tsc -p <project>/tsconfig.json` would check in a repository that holds exactly `files`. */
  function typechecked(files: readonly string[], project = '.'): string[] {
    const root = mkdtempSync(join(tmpdir(), 'voice-tsconfig-'));
    try {
      for (const file of files) {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), 'export {};\n');
      }
      const config = ts.readConfigFile(join(repo, project, 'tsconfig.json'), ts.sys.readFile);
      const raw = config.config as { include: string[]; exclude?: string[] };
      const parsed = ts.parseJsonConfigFileContent(
        { include: raw.include, exclude: raw.exclude },
        ts.sys,
        join(root, project),
      );
      const real = ts.sys.realpath?.(root) ?? root;
      return parsed.fileNames.map((name) => name.replace(`${real}/`, '').replace(`${root}/`, '')).sort();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it('covers the conventional files at a package root, and src and test, in every package of the layout', () => {
    const layout = JSON.parse(read('workspace-layout.json')) as Layout;
    const files = layout.packages
      .filter(({ path }) => !BROWSER.includes(path))
      .flatMap(({ path }) => [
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

  it('covers src, test and tools of a browser package, in its own project', () => {
    const { scripts } = JSON.parse(read('package.json')) as { scripts: { typecheck: string } };
    for (const path of BROWSER) {
      expect(scripts.typecheck).toContain(`tsc -p ${path}/tsconfig.json`);
      const files = [`${path}/src/deep/er.tsx`, `${path}/src/index.ts`, `${path}/test/a.test.ts`, `${path}/tools/b.ts`];
      expect(typechecked(files, path)).toEqual(files);
    }
  });

  it('covers phase0 and every script under infra', () => {
    const files = ['infra/aws/restore.ts', 'infra/restore.ts', 'infra/scripts/deep/replay.ts', 'phase0/run.ts'];
    expect(typechecked(files)).toEqual(files);
  });

  it('leaves out installed packages and the one Bun-only file, which has its own project', () => {
    const files = ['modules/webhooks/service/node_modules/x/index.ts', 'toolchain/testing/src/bun.ts'];
    expect(typechecked([...files, 'modules/webhooks/service/src/a.ts'])).toEqual(['modules/webhooks/service/src/a.ts']);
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

  const workflowFiles = ['ci.yml', 'merge-bot.yml', 'tz-watch.yml', 'security.yml', 'prototype.yml'].map(
    (name) => `.github/workflows/${name}`,
  );

  it('pin every action by a full commit hash', () => {
    for (const file of workflowFiles) {
      const uses = read(file).match(/uses: .*/g) ?? [];
      expect(uses.length).toBeGreaterThan(0);
      // An action may sit in a folder of its repository, such as github/codeql-action/upload-sarif.
      for (const use of uses) expect(use).toMatch(/^uses: [\w-]+\/[\w-]+(?:\/[\w-]+)*@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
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
      // The workflow's token reaches the two steps that need it and no other: the push, when the app
      // is not set up, and the start of CI.
      expect(push.match(/\bgithub\.token\b/g)).toHaveLength(2);
      expect(push.indexOf('generated.ts --staged')).toBeLessThan(push.indexOf('git commit'));
      expect(push.indexOf('git commit')).toBeLessThan(push.indexOf('github.token'));
    });

    it("pushes as the merge bot's GitHub App once it is set up, and gives its key to one step", () => {
      const push = code(bot.push);
      // The key: one step, which runs only node: modules from the checked-out main, after the check.
      expect(whole.match(/secrets\./g)).toEqual(['secrets.']);
      const mint = push.slice(push.indexOf("- name: Get the merge bot's token"), push.indexOf('- name: Commit\n'));
      expect(mint).toContain("if: steps.stage.outputs.ready == 'true' && vars.MERGE_BOT_APP_ID != ''");
      expect(mint).toContain(`APP_ID: ${expression('vars.MERGE_BOT_APP_ID')}`);
      expect(mint).toContain(`APP_PRIVATE_KEY: ${expression('secrets.MERGE_BOT_PRIVATE_KEY')}`);
      expect(mint).toContain('run: bun toolchain/ci/src/app-token.ts');
      expect(push.indexOf('generated.ts --staged')).toBeLessThan(push.indexOf('secrets.MERGE_BOT_PRIVATE_KEY'));
      // The app's token: only the push, which falls back to the workflow's token without the app.
      expect(push.match(/steps\.app\.outputs\.token/g)).toHaveLength(1);
      const pushStep = push.slice(push.indexOf('- name: Push\n'));
      expect(pushStep).toContain(`PUSH_TOKEN: ${expression('steps.app.outputs.token || github.token')}`);
      // The commit is the app bot's, and the step that makes it holds no token.
      const commit = push.slice(push.indexOf('- name: Commit\n'), push.indexOf('- name: Push\n'));
      expect(commit).toContain(`BOT_NAME: ${expression("steps.app.outputs.name || 'github-actions[bot]'")}`);
      expect(commit).not.toMatch(/token|secrets\./i);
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

    it('checks the order of new migrations on pull requests, after ownership', () => {
      const checks = code(ci.checks);
      const step = [
        '      - name: "Migration order: new migrations sort after main\'s, and none on main changes (AGENTS.md rule 5)"',
        "        if: github.event_name == 'pull_request'",
        '        run: bun toolchain/ci/src/migration-order.ts HEAD^1',
      ].join('\n');
      expect(checks).toContain(step);
      expect(checks.indexOf('ownership.ts HEAD^1')).toBeLessThan(checks.indexOf(step));
    });

    it('opens an issue when main fails, publishing included, and gives no job that checks a right to write', () => {
      expect(whole).toMatch(/^permissions:\n {2}contents: read$/m);
      for (const job of ['checks', 'test', 'image']) expect(code(ci[job])).not.toMatch(/: write/);
      const report = code(ci.report);
      expect(report).toMatch(/needs: \[checks, test, image, publish\]/);
      expect(report).toContain("if: failure() && github.event_name != 'pull_request'");
      expect(report).toMatch(/permissions:\n\s+issues: write\n/);
    });

    describe('publishing the checked images', () => {
      const when =
        "github.repository == 'devresponse/devresponsevoice' && github.ref == 'refs/heads/main' && (github.event_name == 'push' || github.event_name == 'workflow_dispatch')";
      const count = (text: string, part: string): number => text.split(part).length - 1;

      it("runs only in main's own runs in this repository, once the checks, the tests and both image checks passed", () => {
        const publish = code(ci.publish);
        expect(publish).toContain('    needs: [checks, test, image]\n');
        expect(publish).toContain(`    if: ${when}\n`);
      });

      it('may write packages and nothing else, keeps no token on disk and runs no dependency', () => {
        const publish = code(ci.publish);
        expect(publish).toContain('    permissions:\n      contents: read\n      packages: write\n    steps:\n');
        expect(count(publish, ': write')).toBe(1);
        expect(publish).not.toMatch(/bun install|bun run|bunx|npm /);
        expect(publish).toContain('persist-credentials: false');
        // publish.ts recognizes the merge bot's own commit by comparing it with its parent.
        expect(publish).toContain('fetch-depth: 2');
        // The token reaches the one step that publishes.
        expect(count(publish, 'github.token')).toBe(1);
        expect(publish).toContain(
          `        env:\n          GITHUB_TOKEN: ${expression('github.token')}\n        run: bun toolchain/ci/src/publish.ts "$RUNNER_TEMP/images"\n`,
        );
      });

      it('publishes the very images the image job checked, labelled with their commit, one manifest each', () => {
        const image = code(ci.image);
        expect(image).toContain('--label "org.opencontainers.image.revision=$GITHUB_SHA"');
        expect(image).toContain('--label "org.opencontainers.image.source=$GITHUB_SERVER_URL/$GITHUB_REPOSITORY"');
        expect(image).toContain('--provenance=false --sbom=false');
        // Saved after the check, and only in the runs that publish.
        expect(image.indexOf('src/image.ts voice:')).toBeLessThan(image.indexOf('docker save'));
        expect(count(image, `        if: ${when}\n`)).toBe(2);
        expect(image).toContain(`docker save --output "$RUNNER_TEMP/image/voice-${expression('matrix.runtime')}.tar"`);
        expect(image).toContain(`name: image-${expression('matrix.runtime')}`);
        expect(code(ci.publish)).toContain('pattern: image-*');
      });
    });
  });

  describe('the prototype (docs/deployment/railway-prototype.md)', () => {
    const prototype = jobs('.github/workflows/prototype.yml');
    const whole = read('.github/workflows/prototype.yml');
    const when =
      "github.repository == 'devresponse/devresponsevoice' && github.ref == 'refs/heads/main' && github.event_name == 'push'";
    const count = (text: string, part: string): number => text.split(part).length - 1;

    it('boots on every pull request, every merge, in a merge queue, daily and by hand', () => {
      const triggers = whole.slice(whole.indexOf('\non:\n'), whole.indexOf('\npermissions:'));
      for (const trigger of ['pull_request', 'merge_group', 'workflow_dispatch', 'schedule']) {
        expect(triggers).toMatch(new RegExp(`^ {2}${trigger}:$`, 'm'));
      }
      expect(triggers).toMatch(/^ {2}push:\n {4}branches: \[main\]$/m);
      expect(whole).toMatch(/^permissions:\n {2}contents: read$/m);
      expect(code(prototype.boot)).not.toMatch(/: write/);
      expect(code(prototype.boot)).toContain('run: bun infra/src/prototype-check.ts');
    });

    it("builds the kit from its own Dockerfile at the commit prototype-kit.ts names, the daily run at the kit's newest", () => {
      const boot = code(prototype.boot);
      expect(boot).toContain(`EVENT: ${expression('github.event_name')}`);
      expect(boot).toContain('run: bun toolchain/ci/src/prototype-kit.ts >> "$GITHUB_OUTPUT"');
      expect(boot).toContain('for target in builder runner; do');
      expect(boot).toContain('--label "org.opencontainers.image.revision=$GITHUB_SHA"');
    });

    it('publishes only on a merge to main, the very images the boot job checked, from a job that runs no dependency', () => {
      const publish = code(prototype.publish);
      expect(publish).toContain('    needs: [boot]\n');
      expect(publish).toContain(`    if: ${when}\n`);
      expect(publish).toContain('    permissions:\n      contents: read\n      packages: write\n    steps:\n');
      expect(count(publish, ': write')).toBe(1);
      expect(publish).not.toMatch(/bun install|bun run|bunx|npm /);
      expect(publish).toContain('persist-credentials: false');
      expect(count(publish, 'github.token')).toBe(1);
      expect(publish).toContain('run: bun toolchain/ci/src/publish-prototype.ts "$RUNNER_TEMP/images"');
      const boot = code(prototype.boot);
      expect(boot.indexOf('prototype-check.ts')).toBeLessThan(boot.indexOf('docker save'));
      expect(count(boot, `        if: ${when}\n`)).toBe(2);
    });

    it('opens an issue when main or the daily run fails', () => {
      const report = code(prototype.report);
      expect(report).toMatch(/needs: \[boot, publish\]/);
      expect(report).toContain("if: failure() && github.event_name != 'pull_request'");
      expect(report).toMatch(/permissions:\n\s+issues: write\n/);
    });
  });

  describe('security checks', () => {
    const file = '.github/workflows/security.yml';
    const security = jobs(file);
    const whole = read(file);
    /** The step of a job that starts with `- name: <name>`, up to the next step. */
    const step = (job: string, name: string): string => {
      const start = job.indexOf(`- name: ${name}\n`);
      expect(start).toBeGreaterThan(-1);
      const next = job.indexOf('\n      - ', start);
      return job.slice(start, next === -1 ? undefined : next);
    };

    it('run on every pull request and change to main, in a merge queue, weekly and by hand', () => {
      const triggers = whole.slice(whole.indexOf('\non:\n'), whole.indexOf('\npermissions:'));
      for (const trigger of ['pull_request', 'merge_group', 'workflow_dispatch']) {
        expect(triggers).toMatch(new RegExp(`^ {2}${trigger}:$`, 'm'));
      }
      expect(triggers).toMatch(/^ {2}push:\n {4}branches: \[main\]$/m);
      expect(triggers).toMatch(/^ {2}schedule:\n(?: {4}#.*\n)* {4}- cron: "\d+ \d+ \* \* \d"$/m);
    });

    it('keeps the weekly run out of the group that a push to main cancels', () => {
      expect(whole).toContain(
        [
          'concurrency:',
          `  group: security-${expression('github.event_name')}-${expression('github.ref')}`,
          '  cancel-in-progress: true',
        ].join('\n'),
      );
    });

    it('gives no job a right by default, and each job only the right to write what it uploads or opens', () => {
      expect(whole).toMatch(/^permissions: \{\}$/m);
      const writes = Object.fromEntries(
        Object.entries(security).map(([id, job]) => [id, code(job).match(/[\w-]+: write/g) ?? []]),
      );
      expect(writes).toEqual({
        secrets: ['security-events: write'],
        audit: [],
        alerts: [],
        image: ['security-events: write'],
        codeql: ['security-events: write'],
        report: ['issues: write'],
      });
    });

    it('keeps the names the rule on main requires', () => {
      const names = Object.fromEntries(
        Object.entries(security).map(([id, job]) => [id, /^ {4}name: (.+)$/m.exec(job)?.[1]]),
      );
      expect(names).toMatchObject({
        secrets: 'Secret scan',
        audit: 'Dependency audit',
        image: `Image scan on ${expression('matrix.runtime')}`,
        codeql: 'Analyze (javascript-typescript)',
      });
    });

    it("scans the tree, a pull request's commits and the whole history with the pinned gitleaks, redacted", () => {
      const secrets = code(security.secrets);
      expect(whole).toMatch(/^ {2}GITLEAKS_IMAGE: ghcr\.io\/gitleaks\/gitleaks:v\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/m);
      expect(secrets).toContain('fetch-depth: 0');
      expect(step(secrets, 'Scan the tree')).toContain(
        'detect --source=/repo --no-git --config=/repo/.gitleaks.toml --redact',
      );
      const history = step(secrets, 'Scan the history');
      expect(history).toContain(
        "if: github.event_name == 'pull_request' || github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'",
      );
      // The range comes through the environment, never written into the shell line.
      expect(history).toContain(`BASE_SHA: ${expression('github.event.pull_request.base.sha')}`);
      expect(history).toContain(`HEAD_SHA: ${expression('github.event.pull_request.head.sha')}`);
      expect(history).toContain('git /repo "$@" --config=/repo/.gitleaks.toml --redact');
      // Public run logs: every scan redacts what it finds.
      expect(secrets.match(/"\$GITLEAKS_IMAGE"/g)).toHaveLength(2);
      expect(secrets.match(/ --redact /g)).toHaveLength(2);
      const gate = step(secrets, 'Fail when a secret was found');
      expect(gate).toContain("if: steps.tree.outcome == 'failure' || steps.history.outcome == 'failure'");
      expect(gate).toContain('exit 1');
      for (const scan of ['Scan the tree', 'Scan the history']) {
        expect(step(secrets, scan)).toContain('continue-on-error: true');
      }
    });

    it('audits the libraries a pull request brings, after the install that holds back young versions', () => {
      const audit = code(security.audit);
      expect(audit).toMatch(/permissions:\n\s+contents: read\n/);
      expect(audit).not.toMatch(/vulnerability-alerts|github\.token|secrets\./);
      expect(step(audit, 'Install dependencies')).toContain('run: bun install\n');
      expect(audit).toContain('run: bun audit --audit-level=high');
      expect(audit.indexOf('run: bun install')).toBeLessThan(audit.indexOf('run: bun audit'));
    });

    it('reads the Dependabot alerts weekly and by hand only, in a job that runs no code from the repository', () => {
      const alerts = code(security.alerts);
      expect(alerts).toContain("if: github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'");
      expect(alerts).toMatch(/permissions:\n\s+vulnerability-alerts: read\n/);
      expect(alerts).not.toMatch(/actions\/checkout|bun /);
      for (const [id, job] of Object.entries(security)) {
        if (id !== 'alerts') expect(code(job)).not.toContain('vulnerability-alerts');
      }
    });

    it('scans both images and fails on a fixable high or critical vulnerability that .trivyignore does not accept', () => {
      const image = code(security.image);
      expect(image).toContain('runtime: [bun, node]');
      const gate = step(image, 'Fail on a fixable high or critical vulnerability');
      for (const line of [
        `image-ref: voice-scan:${expression('matrix.runtime')}`,
        'scanners: vuln',
        'ignore-unfixed: true',
        'severity: HIGH,CRITICAL',
        'trivyignores: .trivyignore',
        'exit-code: "1"',
      ]) {
        expect(gate).toContain(line);
      }
      expect(gate).not.toContain('continue-on-error');
    });

    it("runs CodeQL's security-extended queries over the TypeScript", () => {
      const codeql = code(security.codeql);
      expect(codeql).toContain('languages: javascript-typescript');
      expect(codeql).toContain('queries: security-extended');
    });

    it('opens an issue when any check fails outside a pull request', () => {
      const report = code(security.report);
      const others = Object.keys(security).filter((id) => id !== 'report');
      expect(report).toContain(`needs: [${others.join(', ')}]`);
      expect(report).toContain("if: failure() && github.event_name != 'pull_request'");
      expect(report).toContain('gh issue create');
    });
  });
});

describe('the rule on main', () => {
  interface Rule {
    type: string;
    parameters?: Record<string, unknown>;
  }
  interface Ruleset {
    name: string;
    target: string;
    enforcement: string;
    conditions: { ref_name: { include: string[]; exclude: string[] } };
    rules: Rule[];
    bypass_actors: unknown[];
  }
  const ruleset = JSON.parse(read('toolchain/ci/github/main-ruleset.json')) as Ruleset;
  const parameters = (type: string): Record<string, unknown> =>
    ruleset.rules.find((rule) => rule.type === type)?.parameters ?? {};
  /** GitHub Actions' app, which reports every check of these workflows. */
  const GITHUB_ACTIONS = 15368;

  /**
   * The checks every pull request reports: the jobs with no condition of their own in each workflow
   * that runs on pull requests, by name, with the runtime matrix filled in. A workflow that runs only for
   * some paths reports nothing on the others, which would wait for it for ever if it were required.
   */
  function pullRequestChecks(): string[] {
    const names: string[] = [];
    for (const file of readdirSync(join(repo, '.github/workflows')).filter((name) => name.endsWith('.yml'))) {
      const text = read(`.github/workflows/${file}`);
      const triggers = text.slice(text.indexOf('\non:\n'), text.indexOf('\njobs:\n'));
      if (!/^ {2}pull_request:$/m.test(triggers)) continue;
      if (/^ {2}pull_request:\n(?: {4}.*\n)*? {4}paths:$/m.test(triggers)) continue;
      const body = text.slice(text.indexOf('\njobs:\n') + '\njobs:\n'.length);
      for (const job of body.split(/^ {2}[a-z][\w-]*:\s*$/m).slice(1)) {
        if (/^ {4}if: /m.test(job)) continue;
        const name = /^ {4}name: (.+)$/m.exec(job)?.[1] ?? '';
        const runtimes = /^ {8}runtime: \[([^\]]+)\]$/m.exec(job)?.[1]?.split(', ') ?? [];
        const matrix = `\${{ matrix.runtime }}`;
        if (name.includes(matrix)) for (const runtime of runtimes) names.push(name.replace(matrix, runtime));
        else names.push(name);
      }
    }
    return names.sort();
  }

  it('covers the default branch, active, with nobody written in to bypass it', () => {
    expect(ruleset.target).toBe('branch');
    expect(ruleset.enforcement).toBe('active');
    expect(ruleset.conditions.ref_name).toEqual({ include: ['~DEFAULT_BRANCH'], exclude: [] });
    // The merge bot's app is added in GitHub once it exists (toolchain/ci/README.md, "Protecting main").
    expect(ruleset.bypass_actors).toEqual([]);
  });

  it('refuses deletion and force pushes, and takes changes only through a pull request, with no approval', () => {
    expect(ruleset.rules.map((rule) => rule.type)).toEqual([
      'deletion',
      'non_fast_forward',
      'pull_request',
      'required_status_checks',
    ]);
    expect(parameters('pull_request')).toMatchObject({
      required_approving_review_count: 0,
      require_code_owner_review: false,
      require_last_push_approval: false,
    });
  });

  it('requires every check a pull request reports, from GitHub Actions, on a branch up to date with main', () => {
    const checks = parameters('required_status_checks');
    expect(checks.strict_required_status_checks_policy).toBe(true);
    const required = checks.required_status_checks as { context: string; integration_id: number }[];
    for (const check of required) expect(check.integration_id).toBe(GITHUB_ACTIONS);
    expect(required.map((check) => check.context).sort()).toEqual(pullRequestChecks());
    expect(pullRequestChecks()).toEqual([
      'Analyze (javascript-typescript)',
      'Dependency audit',
      'Image on bun',
      'Image on node',
      'Image scan on bun',
      'Image scan on node',
      'Prototype boots kit and Voice on one Postgres',
      'Secret scan',
      'Tests and roles on bun',
      'Tests and roles on node',
      'Typecheck, lint, composition',
    ]);
  });
});

describe('the secret scan configuration', () => {
  const config = read('.gitleaks.toml');
  /** The text of a TOML table up to the next table, without comment lines. */
  const table = (text: string): string =>
    (text.split(/^\[/m)[0] ?? '')
      .split('\n')
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n');
  const allowlists = config
    .split(/^\[\[allowlists\]\]$/m)
    .slice(1)
    .map(table);
  const ownRules = [...config.matchAll(/^id = "([\w-]+)"$/gm)].map((match) => match[1]);
  /** The '''-quoted strings of a key's array, such as the paths of an allowlist. */
  const strings = (block: string, key: string): string[] => {
    const array = new RegExp(`^${key} = \\[([^\\]]*(?:\\][^\\]]*)*?)\\]$`, 'm').exec(block)?.[1] ?? '';
    return [...array.matchAll(/'''(.*?)'''/g)].map((match) => match[1] ?? '');
  };

  it("keeps gitleaks' bundled rules", () => {
    expect(config).toMatch(/^\[extend\]\nuseDefault = true$/m);
  });

  it('adds the rules for the kit credentials and webhook signing secrets', () => {
    expect(ownRules).toEqual([
      'devresponse-api-key',
      'devresponse-oauth-client-secret',
      'devresponse-oauth-client-id',
      'webhook-signing-secret',
    ]);
  });

  it('allows nothing everywhere except installed packages and scan reports', () => {
    expect(allowlists.length).toBeGreaterThan(1);
    expect(strings(allowlists[0] ?? '', 'paths')).toEqual(['(^|/)node_modules/', '(^|/)[\\w-]+\\.sarif$']);
    expect(allowlists[0]).not.toMatch(/^(?:regexes|stopwords|commits|targetRules) =/m);
  });

  it('fences every other allowance to its rules and one file, and to exact test values or one old commit', () => {
    for (const allowlist of allowlists.slice(1)) {
      expect(allowlist).toMatch(/^condition = "AND"$/m);
      expect(allowlist).not.toMatch(/^(?:stopwords|regexTarget) =/m);
      const rules = strings(allowlist.replace(/"/g, "'''"), 'targetRules');
      expect(rules.length).toBeGreaterThan(0);
      const paths = strings(allowlist, 'paths');
      expect(paths).toHaveLength(1);
      expect(paths[0]).toMatch(/^\(\^\|\/\)(?:[\w.-]+\/)*[\w-]+(?:\\\.[\w-]+)+\$$/);
      const commits = strings(allowlist.replace(/"/g, "'''"), 'commits');
      if (commits.length > 0) {
        // A revoked secret that stays in main's history: that one commit, any rule.
        expect(commits).toHaveLength(1);
        expect(commits[0]).toMatch(/^[0-9a-f]{40}$/);
        continue;
      }
      // A made-up value in a test: the bundled rules only, a test file, the exact values.
      for (const rule of rules) {
        expect(['generic-api-key', 'jwt']).toContain(rule);
        expect(ownRules).not.toContain(rule);
      }
      expect(paths[0]).toMatch(/^\(\^\|\/\)(?:[\w-]+\/)+test\/[\w/-]+\\\.test\\\.ts\$$/);
      const values = strings(allowlist, 'regexes');
      expect(values.length).toBeGreaterThan(0);
      for (const value of values) expect(value).toMatch(/^\^[^*+?|()[\]{}]+\$$/);
    }
  });
});

describe('the 24-hour hold', () => {
  it('never resolves a library version published less than a day ago', () => {
    const bunfig = read('bunfig.toml');
    const install = bunfig.slice(
      bunfig.indexOf('[install]\n'),
      bunfig.indexOf('\n[', bunfig.indexOf('[install]\n') + 1),
    );
    expect(install).toMatch(/^minimumReleaseAge = 86400$/m);
  });
});

describe('the security policy', () => {
  it('sends reports to private vulnerability reporting and publishes no email address', () => {
    const policy = read('SECURITY.md');
    expect(policy).toContain('https://github.com/devresponse/devresponsevoice/security/advisories/new');
    expect(policy).not.toMatch(/[\w.+-]+@[\w-]+\.[a-z]{2,}/i);
  });
});
