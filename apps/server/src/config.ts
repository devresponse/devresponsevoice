// The service's configuration: every package's `EnvSchema` (discovery.ts), checked against the
// environment once, at start. A missing or invalid variable stops the server with every problem
// listed, never at the first request. F2's core package takes this over once it exists, with the
// same discovered schemas (brief F4, "Notes").

import type { z } from 'zod';
import type { DiscoveredEnv } from './discovery.ts';

export type Config = Record<string, unknown>;

export class ConfigError extends Error {
  readonly problems: readonly string[];
  constructor(problems: readonly string[]) {
    super(`The environment is not valid for this service:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

/** Throws when two packages declare the same variable: one name, one owner. */
export function assertNoSharedNames(schemas: readonly DiscoveredEnv[]): void {
  const owners = new Map<string, string>();
  for (const { package: name, schema } of schemas) {
    for (const key of Object.keys(schema.shape)) {
      const owner = owners.get(key);
      if (owner !== undefined)
        throw new Error(`${key} is declared by both ${owner} and ${name}; one package owns each variable`);
      owners.set(key, name);
    }
  }
}

/** Parses the environment with every discovered schema. Throws a `ConfigError` listing every problem. */
export function loadConfig(schemas: readonly DiscoveredEnv[], env: Record<string, string | undefined>): Config {
  assertNoSharedNames(schemas);
  const config: Config = {};
  const problems: string[] = [];
  for (const { package: name, schema } of schemas) {
    const parsed = (schema as z.ZodObject).safeParse(env);
    if (parsed.success) {
      Object.assign(config, parsed.data);
      continue;
    }
    for (const issue of parsed.error.issues) {
      problems.push(`${issue.path.join('.') || '(root)'} (${name}): ${issue.message}`);
    }
  }
  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}
