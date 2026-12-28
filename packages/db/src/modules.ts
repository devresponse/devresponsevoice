// The modules of the Voice database (db/README.md, "Modules"). Each has a schema of the same name and
// two roles: voice_<module> for one organization's work and voice_<module>_platform for work outside
// any organization. A module's code runs its queries only as its own roles (inModule, transactions.ts),
// so a query into another module's schema is refused by Postgres. core is readable by every module.

import { MODULE_NAMES } from './schema/index.ts';

export { MODULE_NAMES };

export type ModuleName = (typeof MODULE_NAMES)[number];

const MODULES: ReadonlySet<string> = new Set(MODULE_NAMES);

export function isModuleName(value: unknown): value is ModuleName {
  return typeof value === 'string' && MODULES.has(value);
}

/** The role a module's work for one organization runs as. */
export function moduleRole(module: ModuleName): string {
  return `voice_${module}`;
}

/** The role a module's work outside any organization runs as. */
export function modulePlatformRole(module: ModuleName): string {
  return `voice_${module}_platform`;
}
