// The roles of the one image (design 4.4, 7.7, 20.2, 21.2): edge serves HTTP, runner runs calls and
// jobs, parser opens uploaded files and holds no secrets, chat serves only the public text chat.

export const ROLES = ['edge', 'runner', 'parser', 'chat'] as const;
export type Role = (typeof ROLES)[number];

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

export function parseRole(value: string | undefined): Role {
  if (isRole(value)) return value;
  throw new Error(
    `ROLE must be one of ${ROLES.join(', ')}; got ${value === undefined ? 'nothing' : JSON.stringify(value)}`,
  );
}

export type Runtime = 'bun' | 'node';

/** Which runtime runs this process. Uses process.versions, never the Bun global (design 5). */
export function currentRuntime(): Runtime {
  return typeof process.versions.bun === 'string' ? 'bun' : 'node';
}
