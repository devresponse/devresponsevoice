// Configuration from the environment, with env schema discovery (design 20.2 F2; AGENTS.md rule 4).
// Each package that reads environment variables declares them in its own `src/env.ts`, which
// exports `env = defineEnv({ ... })`. Nobody edits a central list: at start the server discovers
// every package's declaration (`discoverEnv`) and checks the variables its role needs at once
// (`checkEnv`), so a missing or malformed variable stops the process before it takes traffic, with
// every problem named and no value printed. Each package then reads its own typed values with
// `env.read()`.
//
// Roles. The parser holds no secrets and no database URL (7.7), so a declaration names the roles
// that need it, and a role is never asked for another role's variables.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { findRepoRoot, listPackages } from './workspace.ts';

/** The roles of the one image (design 4.4, 7.7, 20.2, 21.2). */
export const ROLES = ['edge', 'runner', 'parser', 'chat'] as const;
export type Role = (typeof ROLES)[number];
export const RoleSchema = z.enum(ROLES);

export type EnvSource = Readonly<Record<string, string | undefined>>;

/** A variable's schema. It receives the raw string, or undefined when unset or empty. */
export type EnvShape = Record<string, z.ZodType>;

const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
const BRAND = Symbol.for('@devresponse/voice-core/env');

export interface EnvDeclaration<S extends EnvShape> {
  readonly [BRAND]: true;
  /** The roles that read these variables. */
  readonly roles: readonly Role[];
  readonly vars: S;
  /** Parses this declaration's variables from `source` (default `process.env`). Throws a ConfigError. */
  read(source?: EnvSource): { [K in keyof S]: z.output<S[K]> };
}

/**
 * Declares a package's environment variables: UPPER_SNAKE names, each with a Zod schema that takes
 * the raw string (or undefined when unset or empty) and gives the typed value, with any default.
 * `roles` defaults to edge and runner: the parser gets a variable only when a declaration names it.
 */
export function defineEnv<S extends EnvShape>(spec: { roles?: readonly Role[]; vars: S }): EnvDeclaration<S> {
  const roles = spec.roles ?? ['edge', 'runner'];
  for (const role of roles) RoleSchema.parse(role);
  for (const name of Object.keys(spec.vars)) {
    if (!ENV_NAME.test(name)) throw new TypeError(`env: "${name}" is not an UPPER_SNAKE name`);
  }
  return {
    [BRAND]: true,
    roles,
    vars: spec.vars,
    read(source: EnvSource = process.env) {
      return parseVars(spec.vars, source, null) as { [K in keyof S]: z.output<S[K]> };
    },
  };
}

function isDeclaration(value: unknown): value is EnvDeclaration<EnvShape> {
  return typeof value === 'object' && value !== null && (value as { [BRAND]?: unknown })[BRAND] === true;
}

/** Thrown when variables are missing or malformed. Names each one and why, never its value. */
export class ConfigError extends Error {
  override readonly name = 'ConfigError';
  readonly problems: ReadonlyArray<{ variable: string; package: string | null; message: string }>;

  constructor(problems: ConfigError['problems']) {
    super(
      `invalid configuration:\n${problems
        .map((p) => `  ${p.variable}${p.package === null ? '' : ` (${p.package})`}: ${p.message}`)
        .join('\n')}`,
    );
    this.problems = problems;
  }
}

function parseVars(vars: EnvShape, source: EnvSource, pkg: string | null, owners?: Map<string, string>) {
  const values: Record<string, unknown> = {};
  const problems: Array<{ variable: string; package: string | null; message: string }> = [];
  for (const [name, schema] of Object.entries(vars)) {
    const raw = source[name];
    const result = schema.safeParse(raw === '' ? undefined : raw);
    if (result.success) {
      values[name] = result.data;
    } else {
      // Zod's messages describe the expected value; none of them repeats the input.
      const message = result.error.issues.map((issue) => issue.message).join('; ');
      problems.push({ variable: name, package: owners?.get(name) ?? pkg, message });
    }
  }
  if (problems.length > 0) throw new ConfigError(problems);
  return values;
}

/** A package's declaration, as discovery found it. */
export interface DiscoveredEnv {
  /** The package's name, such as `@devresponse/voice-db`. */
  package: string;
  declaration: EnvDeclaration<EnvShape>;
}

/** Where a package declares its variables, relative to its folder. */
export const ENV_FILE = 'src/env.ts';

/**
 * The folders whose packages the server is built from. The phase 0 scripts and the toolchain read
 * their own environment and are never part of a role (QUESTIONS.md Q1).
 */
export const SERVICE_FOLDERS = ['apps/', 'packages/', 'modules/'] as const;

/**
 * Every package's declaration: each workspace package under SERVICE_FOLDERS with a `src/env.ts` must
 * export `env`, made by
 * `defineEnv`. Throws when one doesn't, so a declaration can't be silently skipped.
 */
export async function discoverEnv(root: string = findRepoRoot()): Promise<DiscoveredEnv[]> {
  const found: DiscoveredEnv[] = [];
  for (const pkg of listPackages(root)) {
    if (!SERVICE_FOLDERS.some((folder) => pkg.path.startsWith(folder))) continue;
    const file = join(pkg.dir, ENV_FILE);
    if (!existsSync(file)) continue;
    const module: Record<string, unknown> = await import(pathToFileURL(file).href);
    if (!isDeclaration(module.env)) {
      throw new TypeError(`${pkg.path}/${ENV_FILE} must export env = defineEnv({ ... }) (AGENTS.md rule 4)`);
    }
    found.push({ package: pkg.name, declaration: module.env });
  }
  return found;
}

/**
 * Whether a role reads a declaration's variables: when the declaration names it, and for `chat`, which
 * is the edge serving only the public chat (21.2), also when it names the edge.
 */
export function readsEnv(declaration: { roles: readonly Role[] }, role: Role): boolean {
  return declaration.roles.includes(role) || (role === 'chat' && declaration.roles.includes('edge'));
}

/**
 * Checks every variable the role needs, from every declaration the role reads, and returns
 * their parsed values by name. Throws a ConfigError naming every problem, and a TypeError when two
 * packages declare the same variable: one package owns each variable, and another that needs it
 * imports the owner's `env`.
 */
export function checkEnv(declared: readonly DiscoveredEnv[], role: Role, source: EnvSource = process.env) {
  const vars: EnvShape = {};
  const owners = new Map<string, string>();
  for (const { package: pkg, declaration } of declared) {
    if (!readsEnv(declaration, role)) continue;
    for (const [name, schema] of Object.entries(declaration.vars)) {
      const owner = owners.get(name);
      if (owner !== undefined && owner !== pkg) {
        throw new TypeError(`${name} is declared by both ${owner} and ${pkg}; one package owns each variable`);
      }
      owners.set(name, pkg);
      vars[name] = schema;
    }
  }
  return Object.freeze(parseVars(vars, source, null, owners));
}

// Schemas for common kinds of variable ------------------------------------------------------------

/** A whole number from a string, such as `PORT=8080`. */
export function intVar(options: { min?: number; max?: number; default?: number } = {}) {
  const base = z
    .string()
    .regex(/^-?\d+$/, 'a whole number')
    .transform(Number)
    .pipe(
      z
        .number()
        .int()
        .min(options.min ?? Number.MIN_SAFE_INTEGER)
        .max(options.max ?? Number.MAX_SAFE_INTEGER),
    );
  return options.default === undefined ? base : base.optional().transform((v) => v ?? (options.default as number));
}

/** `true` or `false`, exactly. */
export function boolVar(options: { default?: boolean } = {}) {
  const base = z.enum(['true', 'false'], { message: 'true or false' }).transform((v) => v === 'true');
  return options.default === undefined ? base : base.optional().transform((v) => v ?? (options.default as boolean));
}

/**
 * A URL with one of the protocols given, such as `postgres:` and `postgresql:`. Each check stops the
 * ones after it when it fails, including checks a caller adds, so `new URL` only ever sees a value
 * that parses: the TypeError it throws otherwise carries the value itself, password and all.
 */
export function urlVar(protocols: readonly string[]) {
  return z
    .string({ message: 'required' })
    .refine((value) => URL.canParse(value), { message: 'a URL', abort: true })
    .refine((value) => protocols.includes(new URL(value).protocol), {
      message: `a URL starting with ${protocols.join(' or ')}//`,
      abort: true,
    });
}
