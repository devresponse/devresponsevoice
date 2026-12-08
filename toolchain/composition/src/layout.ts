// workspace-layout.json: the machine-readable form of design 20.2 (folders and owners), the
// 20.5 cards (adapter folders) and the import rules of AGENTS.md (rules 1-3) and design 10.8 and 6.4.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

const PackageName = z.string().regex(/^@devresponse\/voice-[a-z0-9-]+$/, 'names look like @devresponse/voice-<name>');

/** A work package ID from design 20.5, or CI for generated code. */
export const OwnerSchema = z
  .string()
  .regex(/^(F[1-5]|P0-[12]|W[1-6]-[A-Z]+|CI)$/, 'owners are work package IDs (20.5) or CI');

export const DatabaseAccessSchema = z.enum(['none', 'kysely', 'driver']);
export type DatabaseAccess = z.infer<typeof DatabaseAccessSchema>;

export const KindSchema = z.strictObject({
  description: z.string().min(1),
  internal: z.union([z.literal('any'), z.array(PackageName)]),
  vendorSdks: z.boolean(),
  database: DatabaseAccessSchema,
  /** Whether packages of this kind need a README.md and a runbook.md (AGENTS.md rule 7). Default true. */
  docs: z.boolean().optional(),
});
export type Kind = z.infer<typeof KindSchema>;

export const PackageSchema = z.strictObject({
  path: z.string().regex(/^[a-z0-9][a-z0-9/-]*[a-z0-9]$/, 'paths are relative, lower case, no trailing slash'),
  name: PackageName,
  owner: OwnerSchema,
  kind: z.string().min(1),
  internal: z.array(PackageName).optional(),
  vendorSdks: z.array(z.string().min(1)).optional(),
  database: DatabaseAccessSchema.optional(),
  note: z.string().optional(),
});
export type LayoutPackage = z.infer<typeof PackageSchema>;

export const LayoutSchema = z
  .strictObject({
    $schema: z.string().optional(),
    version: z.literal(1),
    design: z.string(),
    kinds: z.record(z.string(), KindSchema),
    vendorSdks: z.array(z.string().min(1)),
    databaseLibraries: z.strictObject({ driver: z.array(z.string()), kysely: z.array(z.string()) }),
    forbiddenEverywhere: z.strictObject({
      imports: z.array(z.string()),
      exceptFiles: z.array(z.string()),
      envNames: z.array(z.string()),
    }),
    /**
     * Import paths only tests may use, such as the contracts package's fakes. A file is a test when
     * it sits in its package's `test/` folder or is named `*.test.ts`.
     */
    testOnlyImports: z.array(z.string().min(1)).optional(),
    packages: z.array(PackageSchema).min(1),
  })
  .superRefine((layout, ctx) => {
    const seenPaths = new Set<string>();
    const seenNames = new Set<string>();
    layout.packages.forEach((pkg, index) => {
      if (!(pkg.kind in layout.kinds)) {
        ctx.addIssue({ code: 'custom', path: ['packages', index, 'kind'], message: `unknown kind "${pkg.kind}"` });
      }
      if (seenPaths.has(pkg.path)) {
        ctx.addIssue({ code: 'custom', path: ['packages', index, 'path'], message: `duplicate path ${pkg.path}` });
      }
      if (seenNames.has(pkg.name)) {
        ctx.addIssue({ code: 'custom', path: ['packages', index, 'name'], message: `duplicate name ${pkg.name}` });
      }
      seenPaths.add(pkg.path);
      seenNames.add(pkg.name);
    });
  });
export type Layout = z.infer<typeof LayoutSchema>;

export const LAYOUT_FILE = 'workspace-layout.json';

export function loadLayout(repo: string): Layout {
  const raw: unknown = JSON.parse(readFileSync(join(repo, LAYOUT_FILE), 'utf8'));
  return LayoutSchema.parse(raw);
}

/** The rules that apply to one package: its kind's defaults with the package's own overrides. */
export interface EffectiveRules {
  internal: 'any' | ReadonlySet<string>;
  vendorSdks: boolean | ReadonlySet<string>;
  database: DatabaseAccess;
  docs: boolean;
}

export function rulesFor(layout: Layout, pkg: LayoutPackage): EffectiveRules {
  const kind = layout.kinds[pkg.kind];
  if (!kind) throw new Error(`unknown kind ${pkg.kind}`);
  const internal = pkg.internal ?? kind.internal;
  return {
    internal: internal === 'any' ? 'any' : new Set(internal),
    vendorSdks: pkg.vendorSdks ? new Set(pkg.vendorSdks) : kind.vendorSdks,
    database: pkg.database ?? kind.database,
    docs: kind.docs ?? true,
  };
}
