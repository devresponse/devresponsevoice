// The composition check (F1: "lint ... import boundaries"; AGENTS.md rule 3, the import side of
// rules 1 and 2, and rule 7; design 10.8, 6.4). It reads the tree as it stands. Which files a pull
// request may change (rules 1 and 2, and the approval a design change needs) is checked by
// toolchain/ci/src/ownership.ts, which reads the pull request's changed files.
// Each rule returns plain violations so the CLI, CI and tests all read the same result.

import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, normalize, relative } from 'node:path';
import ts from 'typescript';
import { filesIn, importSites, isBuiltin, isRelative, sourceFiles } from './imports.ts';
import { LAYOUT_FILE, type Layout, type LayoutPackage, loadLayout, rulesFor } from './layout.ts';
import { matchesAny, packageOf } from './patterns.ts';
import {
  coveredByGlobs,
  declaredDependencies,
  discoverWorkspace,
  readPackageJson,
  type WorkspacePackage,
} from './workspace.ts';

export type Rule =
  | 'layout.unlisted-package'
  | 'layout.name-mismatch'
  | 'layout.not-a-workspace'
  | 'layout.unsupported-glob'
  | 'layout.no-package'
  | 'layout.not-typechecked'
  | 'imports.undeclared'
  | 'imports.internal-boundary'
  | 'imports.vendor-sdk'
  | 'imports.database'
  | 'imports.escapes-package'
  | 'imports.bun'
  | 'imports.test-only'
  | 'deps.internal-boundary'
  | 'deps.workspace-protocol'
  | 'deps.exact-version'
  | 'deps.cycle'
  | 'env.kit-database'
  | 'package.docs'
  | 'package.license'
  | 'todo.issue-link'
  | 'design.missing-folder'
  | 'design.owner-mismatch'
  | 'design.unknown-folder';

export interface Violation {
  rule: Rule;
  package: string;
  message: string;
  file?: string;
}

const INTERNAL = /^@devresponse\/voice-/;
const ROOT = '(root)';

interface Context {
  repo: string;
  layout: Layout;
  byPath: Map<string, LayoutPackage>;
  byName: Map<string, LayoutPackage>;
  workspace: WorkspacePackage[];
}

function checkLayout(ctx: Context, globs: string[], unsupported: string[]): Violation[] {
  const out: Violation[] = [];
  for (const glob of unsupported) {
    out.push({
      rule: 'layout.unsupported-glob',
      package: ROOT,
      message: `workspace glob "${glob}" is not "dir" or "dir/*"`,
    });
  }
  for (const pkg of ctx.workspace) {
    const listed = ctx.byPath.get(pkg.path);
    if (!listed) {
      out.push({
        rule: 'layout.unlisted-package',
        package: pkg.path,
        message: `${pkg.path} is a workspace package but is not in workspace-layout.json; every folder needs an owner (design 20.2)`,
      });
    } else if (pkg.json.name !== listed.name) {
      out.push({
        rule: 'layout.name-mismatch',
        package: pkg.path,
        message: `package.json names it ${JSON.stringify(pkg.json.name)}; workspace-layout.json says ${listed.name}`,
      });
    }
  }
  for (const listed of ctx.layout.packages) {
    if (existsSync(join(ctx.repo, listed.path, 'package.json')) && !coveredByGlobs(globs, listed.path)) {
      out.push({
        rule: 'layout.not-a-workspace',
        package: listed.path,
        message: `${listed.path} has a package.json but no root "workspaces" entry covers it`,
      });
    }
  }
  for (const listed of ctx.layout.packages) {
    // A folder with its own package.json is either a workspace package or reported just above.
    if (!existsSync(join(ctx.repo, listed.path)) || existsSync(join(ctx.repo, listed.path, 'package.json'))) continue;
    if (ctx.workspace.some((pkg) => listed.path === pkg.path || listed.path.startsWith(`${pkg.path}/`))) continue;
    // Code under a deeper listed folder is that folder's to report.
    const deeper = ctx.layout.packages.filter((other) => other.path.startsWith(`${listed.path}/`));
    const first = sourceFiles(ctx.repo, listed.path).find(
      (file) => !deeper.some((other) => file.startsWith(`${other.path}/`)),
    );
    if (first !== undefined) {
      out.push({
        rule: 'layout.no-package',
        package: listed.path,
        file: first,
        message: `${listed.path} holds code, but neither it nor a folder above it is a workspace package, so the code is not typechecked, tested or boundary-checked; give ${listed.path} a package.json named ${listed.name}`,
      });
    }
  }
  return out;
}

/**
 * Turns one "include" entry into a pattern for folders: `*` is part of one path segment and `**`
 * is any number of segments. A last segment that names files, such as `*.ts`, is dropped.
 */
function includePattern(entry: string): RegExp {
  const segments = entry.replace(/^\.\//, '').replace(/\/+$/, '').split('/');
  const last = segments.at(-1) ?? '';
  if (segments.length > 1 && last.includes('*') && last !== '**') segments.pop();
  const body = segments
    .map((segment) => (segment === '**' ? '.*' : segment.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')))
    .join('/');
  return new RegExp(`^${body}(?:/|$)`);
}

/** Whether a root tsconfig.json "include" entry covers a folder. */
export function includedBy(includes: readonly string[], folder: string): boolean {
  return includes.some((entry) => includePattern(entry).test(folder));
}

const TYPECHECKED_FOLDERS = ['src', 'test'] as const;

/** Every package's src and test folders are in the root typecheck (AGENTS.md rule 7; `bun run typecheck`). */
function checkTypecheckCoverage(ctx: Context): Violation[] {
  const file = join(ctx.repo, 'tsconfig.json');
  if (!existsSync(file)) return [];
  const parsed = ts.parseConfigFileTextToJson(file, readFileSync(file, 'utf8'));
  const config = parsed.config as { include?: unknown } | undefined;
  const includes = Array.isArray(config?.include)
    ? config.include.filter((entry): entry is string => typeof entry === 'string')
    : [];
  const out: Violation[] = [];
  for (const pkg of ctx.workspace) {
    for (const folder of TYPECHECKED_FOLDERS) {
      const path = `${pkg.path}/${folder}`;
      if (sourceFiles(ctx.repo, pkg.path).some((f) => f.startsWith(`${path}/`)) && !includedBy(includes, path)) {
        out.push({
          rule: 'layout.not-typechecked',
          package: pkg.path,
          message: `${path} holds code but no "include" entry of the root tsconfig.json covers it, so \`bun run typecheck\` skips it`,
        });
      }
    }
  }
  return out;
}

function databaseLevelOf(layout: Layout, specifier: string): 'driver' | 'kysely' | null {
  if (matchesAny(layout.databaseLibraries.driver, specifier)) return 'driver';
  if (matchesAny(layout.databaseLibraries.kysely, specifier)) return 'kysely';
  return null;
}

const TEST_FILE = /\.test\.[cm]?[jt]sx?$/;

/** Tests live in the package's `test/` folder as `*.test.ts` (AGENTS.md, "Conventions"), with their helpers. */
export function isTestFile(packagePath: string, file: string): boolean {
  return file.startsWith(`${packagePath}/test/`) || TEST_FILE.test(basename(file));
}

function checkPackageImports(ctx: Context, pkg: WorkspacePackage, listed: LayoutPackage): Violation[] {
  const out: Violation[] = [];
  const rules = rulesFor(ctx.layout, listed);
  const declared = declaredDependencies(pkg.json);
  const forbidden = ctx.layout.forbiddenEverywhere;
  const packageDir = normalize(join(ctx.repo, pkg.path));

  for (const { file, specifier } of importSites(ctx.repo, pkg.path)) {
    const site = { package: pkg.path, file };
    if (isRelative(specifier)) {
      const target = normalize(join(ctx.repo, dirname(file), specifier));
      const rel = relative(packageDir, target);
      if (rel.startsWith('..') || rel === '..') {
        out.push({
          ...site,
          rule: 'imports.escapes-package',
          message: `"${specifier}" reaches outside ${pkg.path}; import the other package by name`,
        });
      } else if (!isTestFile(pkg.path, file) && isTestFile(pkg.path, `${pkg.path}/${rel.split('\\').join('/')}`)) {
        out.push({
          ...site,
          rule: 'imports.test-only',
          message: `"${specifier}" is test code; only tests may import it, because test code may load fakes and suites`,
        });
      }
      continue;
    }
    if (isBuiltin(specifier)) continue;
    if (matchesAny(forbidden.imports, specifier)) {
      if (!forbidden.exceptFiles.includes(file)) {
        out.push({
          ...site,
          rule: 'imports.bun',
          message: `"${specifier}" is Bun-only; Node 24 must run the same code (design 5). Tests import @devresponse/voice-testing`,
        });
      }
      continue;
    }
    const name = packageOf(specifier);
    if (name === pkg.json.name) continue;
    const testOnly = (ctx.layout.testOnlyImports ?? []).find(
      (entry) => specifier === entry || specifier.startsWith(`${entry}/`),
    );
    if (testOnly !== undefined && !isTestFile(pkg.path, file)) {
      out.push({
        ...site,
        rule: 'imports.test-only',
        message: `"${testOnly}" is for tests only (AGENTS.md rule 3); product code asks the composition root for the real implementation. Import it only under ${pkg.path}/test or from a *.test.ts file`,
      });
    }
    if (!declared.has(name)) {
      out.push({
        ...site,
        rule: 'imports.undeclared',
        message: `"${name}" is imported but not declared in ${pkg.path}/package.json`,
      });
    }
    if (INTERNAL.test(name) && rules.internal !== 'any' && !rules.internal.has(name)) {
      out.push({
        ...site,
        rule: 'imports.internal-boundary',
        message: `${listed.kind} package ${listed.name} may not import ${name}; reach other domains through contracts (AGENTS.md rules 2-3)`,
      });
    }
    if (matchesAny(ctx.layout.vendorSdks, specifier)) {
      const allowed =
        rules.vendorSdks === true || (rules.vendorSdks !== false && matchesAny(rules.vendorSdks, specifier));
      if (!allowed) {
        out.push({
          ...site,
          rule: 'imports.vendor-sdk',
          message: `vendor SDK "${name}" belongs in an adapter package; code never names a vendor (design 3, 7.2)`,
        });
      }
    }
    const level = databaseLevelOf(ctx.layout, specifier);
    if (level !== null && (rules.database === 'none' || (level === 'driver' && rules.database !== 'driver'))) {
      out.push({
        ...site,
        rule: 'imports.database',
        message: `"${name}" needs database access "${level}"; ${listed.name} has "${rules.database}" (design 10.8, 7.7)`,
      });
    }
  }
  return out;
}

/** One exact version, such as 4.6.7 or 1.0.0-beta.2: no range, tag, URL, alias or other protocol. */
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** AGENTS.md, "A package": "exact versions for everything else". The root package.json follows it too. */
function checkExactVersions(path: string, json: WorkspacePackage['json']): Violation[] {
  const out: Violation[] = [];
  for (const [name, range] of declaredDependencies(json)) {
    if (INTERNAL.test(name) || EXACT_VERSION.test(range)) continue;
    out.push({
      rule: 'deps.exact-version',
      package: path,
      message: `${name} is declared as "${range}"; declare one exact version such as "1.2.3", so every install resolves the same code (AGENTS.md, "A package")`,
    });
  }
  return out;
}

function checkDeclaredDependencies(ctx: Context, pkg: WorkspacePackage, listed: LayoutPackage): Violation[] {
  const out: Violation[] = checkExactVersions(pkg.path, pkg.json);
  const rules = rulesFor(ctx.layout, listed);
  for (const [name, range] of declaredDependencies(pkg.json)) {
    if (!INTERNAL.test(name)) continue;
    if (!range.startsWith('workspace:')) {
      out.push({
        rule: 'deps.workspace-protocol',
        package: pkg.path,
        message: `${name} must be declared as "workspace:*", not "${range}"`,
      });
    }
    if (rules.internal !== 'any' && !rules.internal.has(name)) {
      out.push({
        rule: 'deps.internal-boundary',
        package: pkg.path,
        message: `${listed.name} declares ${name}, which its kind (${listed.kind}) may not use`,
      });
    }
  }
  return out;
}

function checkCycles(ctx: Context): Violation[] {
  const graph = new Map<string, string[]>();
  for (const pkg of ctx.workspace) {
    if (!pkg.json.name) continue;
    graph.set(
      pkg.json.name,
      [...declaredDependencies(pkg.json).keys()].filter((dep) => INTERNAL.test(dep)),
    );
  }
  const out: Violation[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const stack: string[] = [];
  const visit = (name: string): void => {
    if (state.get(name) === 'done') return;
    if (state.get(name) === 'visiting') {
      const cycle = [...stack.slice(stack.indexOf(name)), name];
      out.push({ rule: 'deps.cycle', package: name, message: `dependency cycle: ${cycle.join(' -> ')}` });
      return;
    }
    state.set(name, 'visiting');
    stack.push(name);
    for (const dep of graph.get(name) ?? []) if (graph.has(dep)) visit(dep);
    stack.pop();
    state.set(name, 'done');
  };
  for (const name of [...graph.keys()].sort()) visit(name);
  return out;
}

/** Files outside every workspace package that can hold code or configuration: scripts, workflows, infrastructure. */
const LOOSE_CODE = /\.(?:[cm]?[jt]sx?|json|ya?ml|toml|sh|tf|sql)$|^Dockerfile$/;
const LOOSE_TEXT = /\.(?:[cm]?[jt]sx?|ya?ml|toml|sh|tf|sql|md)$|^Dockerfile$/;

/**
 * Files that belong to no workspace package: the root files, the workflows, the briefs and any
 * folder (such as infra/) that is not a package yet. The approved design and its research are left
 * out, because nobody edits them in a work package, and so is generated output.
 */
function looseFiles(ctx: Context, keep: RegExp): string[] {
  const skipped = [...ctx.workspace.map((pkg) => `${pkg.path}/`), 'docs/design/'];
  return filesIn(ctx.repo, '.', (name) => keep.test(name)).filter(
    (file) => !skipped.some((prefix) => file.startsWith(prefix)) && file !== 'bun.lock' && file !== LAYOUT_FILE,
  );
}

function checkEnvNames(ctx: Context, pkg: WorkspacePackage | null): Violation[] {
  const names = ctx.layout.forbiddenEverywhere.envNames;
  if (names.length === 0) return [];
  const pattern = new RegExp(`\\b(${names.map((n) => n.replace(/[^A-Z0-9_]/g, '')).join('|')})\\b`);
  const out: Violation[] = [];
  const files = pkg === null ? looseFiles(ctx, LOOSE_CODE) : sourceFiles(ctx.repo, pkg.path);
  for (const file of files) {
    if (file.startsWith('toolchain/composition/')) continue;
    const match = pattern.exec(readFileSync(join(ctx.repo, file), 'utf8'));
    if (match) {
      out.push({
        rule: 'env.kit-database',
        package: pkg?.path ?? ROOT,
        file,
        message: `${match[1]} names DevResponse Kit's database; Voice never connects to it (design 6.4)`,
      });
    }
  }
  return out;
}

/** The licence field every package.json carries: npm's word for "not licensed for use by others" (LICENSE). */
export const UNLICENSED = 'UNLICENSED';

/**
 * The code is all rights reserved and never published (LICENSE; review item 6, decided 8 December 2026),
 * so every package.json, the root's included, says so: "license": "UNLICENSED" and "private": true.
 */
function checkLicence(path: string, json: WorkspacePackage['json']): Violation[] {
  const wrong: string[] = [];
  if (json.license !== UNLICENSED) wrong.push(`"license": "${UNLICENSED}"`);
  if (json.private !== true) wrong.push('"private": true');
  if (wrong.length === 0) return [];
  return [
    {
      rule: 'package.license',
      package: path,
      message: `${path === ROOT ? 'the root package.json' : `${path}/package.json`} needs ${wrong.join(' and ')}: the code is all rights reserved and never published (LICENSE)`,
    },
  ];
}

const DOCS = ['README.md', 'runbook.md'] as const;

/** AGENTS.md rule 7: "a README.md and a runbook.md exist in your package". */
function checkDocs(ctx: Context, pkg: WorkspacePackage, listed: LayoutPackage): Violation[] {
  if (!rulesFor(ctx.layout, listed).docs) return [];
  const missing = DOCS.filter((doc) => !existsSync(join(ctx.repo, pkg.path, doc)));
  if (missing.length === 0) return [];
  return [
    {
      rule: 'package.docs',
      package: pkg.path,
      message: `${pkg.path} has no ${missing.join(' or ')}; every package has both (AGENTS.md rule 7)`,
    },
  ];
}

const TODO = /\b(?:TODO|FIXME)\b/;
const ISSUE_LINK = /#\d+|https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+/;
const TODO_FILES = /\.(?:[cm]?[jt]sx?|md|sql)$/;

/** AGENTS.md rule 7: "no TODOs without an issue link". The link goes on the same line. */
function checkTodos(ctx: Context, pkg: WorkspacePackage): Violation[] {
  const out: Violation[] = [];
  for (const file of filesIn(ctx.repo, pkg.path, (name) => TODO_FILES.test(name))) {
    if (file.startsWith('toolchain/composition/')) continue;
    readFileSync(join(ctx.repo, file), 'utf8')
      .split('\n')
      .forEach((line, index) => {
        if (TODO.test(line) && !ISSUE_LINK.test(line)) {
          out.push({
            rule: 'todo.issue-link',
            package: pkg.path,
            file: `${file}:${index + 1}`,
            message: 'a TODO needs an issue link on the same line (#123 or the issue URL; AGENTS.md rule 7)',
          });
        }
      });
  }
  return out;
}

/** A marker outside a package: the word in a comment, or written as `TODO:` or `TODO(`. Prose about the rule is not one. */
const LOOSE_MARKER = /(?:\/\/|\/\*|<!--|^\s*--|(?:^|\s)#|^\s*\*)\s.*\b(?:TODO|FIXME)\b|\b(?:TODO|FIXME)\b\s*[:(]/;

/** The same rule for the files no package holds, so a marker in a workflow, a root file or infra/ is seen too. */
function checkLooseTodos(ctx: Context): Violation[] {
  const out: Violation[] = [];
  for (const file of looseFiles(ctx, LOOSE_TEXT)) {
    readFileSync(join(ctx.repo, file), 'utf8')
      .split('\n')
      .forEach((line, index) => {
        if (LOOSE_MARKER.test(line) && !ISSUE_LINK.test(line)) {
          out.push({
            rule: 'todo.issue-link',
            package: ROOT,
            file: `${file}:${index + 1}`,
            message: 'a TODO needs an issue link on the same line (#123 or the issue URL; AGENTS.md rule 7)',
          });
        }
      });
  }
  return out;
}

export function checkRepository(repo: string, layout: Layout = loadLayout(repo)): Violation[] {
  const { globs, packages, unsupportedGlobs } = discoverWorkspace(repo);
  const ctx: Context = {
    repo,
    layout,
    byPath: new Map(layout.packages.map((p) => [p.path, p])),
    byName: new Map(layout.packages.map((p) => [p.name, p])),
    workspace: packages,
  };
  const out = checkLayout(ctx, globs, unsupportedGlobs);
  out.push(
    ...checkTypecheckCoverage(ctx),
    ...checkExactVersions(ROOT, readPackageJson(repo)),
    ...checkLicence(ROOT, readPackageJson(repo)),
    ...checkEnvNames(ctx, null),
    ...checkLooseTodos(ctx),
  );
  for (const pkg of packages) {
    const listed = ctx.byPath.get(pkg.path);
    if (!listed) continue;
    out.push(
      ...checkPackageImports(ctx, pkg, listed),
      ...checkDeclaredDependencies(ctx, pkg, listed),
      ...checkEnvNames(ctx, pkg),
      ...checkDocs(ctx, pkg, listed),
      ...checkLicence(pkg.path, pkg.json),
      ...checkTodos(ctx, pkg),
    );
  }
  out.push(...checkCycles(ctx));
  return out;
}

export function formatViolation(v: Violation): string {
  return `${v.rule}  ${v.file ?? v.package}  ${v.message}`;
}
