// The composition check (F1: "lint ... import boundaries"; AGENTS.md rules 1-3 and 7; design 10.8, 6.4).
// Each rule returns plain violations so the CLI, CI and tests all read the same result.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, normalize, relative } from 'node:path';
import { filesIn, importSites, isBuiltin, isRelative, sourceFiles } from './imports.ts';
import { type Layout, type LayoutPackage, loadLayout, rulesFor } from './layout.ts';
import { matchesAny, packageOf } from './patterns.ts';
import { coveredByGlobs, declaredDependencies, discoverWorkspace, type WorkspacePackage } from './workspace.ts';

export type Rule =
  | 'layout.unlisted-package'
  | 'layout.name-mismatch'
  | 'layout.not-a-workspace'
  | 'layout.unsupported-glob'
  | 'imports.undeclared'
  | 'imports.internal-boundary'
  | 'imports.vendor-sdk'
  | 'imports.database'
  | 'imports.escapes-package'
  | 'imports.bun'
  | 'deps.internal-boundary'
  | 'deps.workspace-protocol'
  | 'deps.cycle'
  | 'env.kit-database'
  | 'package.docs'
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
      package: '(root)',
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
  return out;
}

function databaseLevelOf(layout: Layout, specifier: string): 'driver' | 'kysely' | null {
  if (matchesAny(layout.databaseLibraries.driver, specifier)) return 'driver';
  if (matchesAny(layout.databaseLibraries.kysely, specifier)) return 'kysely';
  return null;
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

function checkDeclaredDependencies(ctx: Context, pkg: WorkspacePackage, listed: LayoutPackage): Violation[] {
  const out: Violation[] = [];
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

function checkEnvNames(ctx: Context, pkg: WorkspacePackage): Violation[] {
  const names = ctx.layout.forbiddenEverywhere.envNames;
  if (names.length === 0) return [];
  const pattern = new RegExp(`\\b(${names.map((n) => n.replace(/[^A-Z0-9_]/g, '')).join('|')})\\b`);
  const out: Violation[] = [];
  for (const file of sourceFiles(ctx.repo, pkg.path)) {
    if (file.startsWith('toolchain/composition/')) continue;
    const match = pattern.exec(readFileSync(join(ctx.repo, file), 'utf8'));
    if (match) {
      out.push({
        rule: 'env.kit-database',
        package: pkg.path,
        file,
        message: `${match[1]} names DevResponse Kit's database; Voice never connects to it (design 6.4)`,
      });
    }
  }
  return out;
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
  for (const pkg of packages) {
    const listed = ctx.byPath.get(pkg.path);
    if (!listed) continue;
    out.push(
      ...checkPackageImports(ctx, pkg, listed),
      ...checkDeclaredDependencies(ctx, pkg, listed),
      ...checkEnvNames(ctx, pkg),
      ...checkDocs(ctx, pkg, listed),
      ...checkTodos(ctx, pkg),
    );
  }
  out.push(...checkCycles(ctx));
  return out;
}

export function formatViolation(v: Violation): string {
  return `${v.rule}  ${v.file ?? v.package}  ${v.message}`;
}
