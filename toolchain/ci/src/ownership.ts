// Ownership (AGENTS.md rules 1, 2 and 8; design 20.2, 20.3.3): a pull request changes only the
// folders its work package owns. The work package is read from the head branch, wp/<id>-<slug>,
// and the folders from workspace-layout.json as it is on the base, so a pull request can't give
// itself a folder. The integrator decided the exceptions:
//   - the integrator's branches (wp/integrator-*, wp/review-*, wp/int-*) may change anything but the design;
//   - docs/design/ changes only on a branch named wp/design-*, which is the integrator's branch for
//     a design change that Yuri approves. It may also change what must follow in the same pull
//     request, such as workspace-layout.json, which the composition check holds to the design;
//   - a contract change request touches only packages/contracts, from any work package's branch.
//   PR_HEAD_REF=<branch> bun toolchain/ci/src/ownership.ts [base]
// The base defaults to HEAD^1, the base side of the merge commit GitHub checks out for a pull
// request. The branch name comes from the environment (or a second argument), never from a shell
// line built out of it, because the author of the pull request chooses it.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

export interface OwnedFolder {
  path: string;
  owner: string;
}

/** The owner written for what only the integrator changes. No branch is named after it. */
export const INTEGRATOR = 'integrator';
/** Generated code has this owner in workspace-layout.json. It is not a work package. */
export const GENERATED_OWNER = 'CI';

export const DESIGN_FOLDER = 'docs/design';
export const CONTRACTS_FOLDER = 'packages/contracts';
export const CONTRACTS_OWNER = 'F3';
/** F1 owns the workspace root: every file directly in it, except the status board (design 20.2). */
export const ROOT_OWNER = 'F1';
export const ROOT_FILES_OF_THE_INTEGRATOR: readonly string[] = ['STATUS.md'];

/** Folders with an owner that are not packages (design 20.2; AGENTS.md "Where things go"). */
export const SHARED_FOLDERS: readonly OwnedFolder[] = [
  { path: 'toolchain', owner: ROOT_OWNER },
  { path: '.github', owner: ROOT_OWNER },
  { path: 'docs', owner: INTEGRATOR },
  { path: 'docs/runbooks', owner: 'W1-OPS' },
];

export const INTEGRATOR_BRANCHES: readonly string[] = ['wp/integrator-', 'wp/review-', 'wp/int-'];
export const DESIGN_BRANCHES: readonly string[] = ['wp/design-'];
export const BRANCH_PREFIX = 'wp/';

export type Branch =
  | { kind: 'integrator' }
  /** The integrator's branch for a design change that Yuri approves. */
  | { kind: 'design' }
  | { kind: 'work-package'; owner: string }
  | { kind: 'unknown' };

export interface Refusal {
  /** The changed path, or the branch name when the branch itself is the problem. */
  path: string;
  reason: string;
}

export interface OwnershipInput {
  /** The pull request's head branch. */
  branch: string;
  /** Changed paths, relative to the repository root, with both sides of a rename. */
  changed: readonly string[];
  /** The `packages` of workspace-layout.json: each folder and its owner. */
  folders: readonly OwnedFolder[];
}

function inside(folder: string, path: string): boolean {
  return path === folder || path.startsWith(`${folder}/`);
}

/** Reads the work package from wp/<id>-<slug>. The ID matches in any letter case; the slug is required. */
export function classifyBranch(branch: string, folders: readonly OwnedFolder[]): Branch {
  const name = branch.toLowerCase();
  if (INTEGRATOR_BRANCHES.some((prefix) => name.startsWith(prefix) && name.length > prefix.length)) {
    return { kind: 'integrator' };
  }
  if (DESIGN_BRANCHES.some((prefix) => name.startsWith(prefix) && name.length > prefix.length)) {
    return { kind: 'design' };
  }
  const owners = new Set([...folders, ...SHARED_FOLDERS].map((folder) => folder.owner));
  owners.add(ROOT_OWNER);
  owners.delete(INTEGRATOR);
  owners.delete(GENERATED_OWNER);
  // The longest ID wins, so an ID that begins with another ID is never taken for the shorter one.
  const matching = [...owners]
    .filter((owner) => {
      const prefix = `${BRANCH_PREFIX}${owner.toLowerCase()}-`;
      return name.startsWith(prefix) && name.length > prefix.length;
    })
    .sort((a, b) => b.length - a.length);
  const owner = matching[0];
  return owner === undefined ? { kind: 'unknown' } : { kind: 'work-package', owner };
}

/** The owner of a path: the deepest owned folder that holds it. Null when no folder does. */
export function ownerOf(path: string, folders: readonly OwnedFolder[]): string | null {
  if (!path.includes('/')) return ROOT_FILES_OF_THE_INTEGRATOR.includes(path) ? INTEGRATOR : ROOT_OWNER;
  let best: OwnedFolder | null = null;
  for (const folder of [...SHARED_FOLDERS, ...folders]) {
    if (inside(folder.path, path) && (best === null || folder.path.length >= best.path.length)) best = folder;
  }
  return best?.owner ?? null;
}

function describeOwner(owner: string | null): string {
  if (owner === null) return 'no work package (it has no entry in workspace-layout.json)';
  if (owner === INTEGRATOR) return 'the integrator';
  if (owner === GENERATED_OWNER) return 'CI, which generates it';
  return owner;
}

/** The changes a pull request may not make. An empty list means the pull request stays in its folders. */
export function ownershipRefusals(input: OwnershipInput): Refusal[] {
  const branch = classifyBranch(input.branch, input.folders);
  if (branch.kind === 'unknown') {
    return [
      {
        path: input.branch,
        reason: `the branch is not wp/<id>-<slug> with the ID of a work package that owns a folder here (AGENTS.md rule 8), so nothing says which folders it may change`,
      },
    ];
  }
  const changed = [...new Set(input.changed)];
  const out: Refusal[] = [];
  const contractsOnly = changed.length > 0 && changed.every((path) => inside(CONTRACTS_FOLDER, path));

  for (const path of changed) {
    if (inside(DESIGN_FOLDER, path)) {
      if (branch.kind !== 'design') {
        out.push({
          path,
          reason: `the design changes only with Yuri's approval, on a branch named ${DESIGN_BRANCHES[0]}<slug>. Raise the question in your package's QUESTIONS.md instead (AGENTS.md rule 9)`,
        });
      }
      continue;
    }
    if (branch.kind !== 'work-package') continue;
    const owner = ownerOf(path, input.folders);
    if (owner === branch.owner) continue;
    if (inside(CONTRACTS_FOLDER, path)) {
      if (contractsOnly) continue;
      out.push({
        path,
        reason: `contracts are read-only (AGENTS.md rule 2). A contract change request is its own pull request that touches only ${CONTRACTS_FOLDER}/ (design 20.3.3); this one also changes other files`,
      });
      continue;
    }
    out.push({
      path,
      reason: `${branch.owner} does not own it; it belongs to ${describeOwner(owner)}. Write only in your folders, and ask the owner or the integrator for this change (AGENTS.md rule 1)`,
    });
  }
  return out;
}

/** Reads the folders and owners out of the text of workspace-layout.json. */
export function foldersOf(layoutJson: string): OwnedFolder[] {
  const layout: unknown = JSON.parse(layoutJson);
  const packages = typeof layout === 'object' && layout !== null && 'packages' in layout ? layout.packages : null;
  if (!Array.isArray(packages)) throw new Error('workspace-layout.json has no "packages" list');
  return packages.map((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null || !('path' in entry) || !('owner' in entry)) {
      throw new Error('a workspace-layout.json package has no path or no owner');
    }
    const { path, owner } = entry;
    if (typeof path !== 'string' || typeof owner !== 'string') {
      throw new Error('a workspace-layout.json package has a path or an owner that is not text');
    }
    return { path, owner };
  });
}

function git(args: readonly string[]): { status: number | null; stdout: string } {
  const result = spawnSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout };
}

const LAYOUT_FILE = 'workspace-layout.json';

function main(base: string, branch: string | undefined): number {
  if (!branch) {
    console.error('No head branch: set PR_HEAD_REF to the pull request branch (github.head_ref).');
    return 2;
  }
  const diff = git(['diff', '--name-only', '--no-renames', '-z', `${base}...HEAD`]);
  if (diff.status !== 0) {
    console.error(`git diff against ${base} failed; is the base fetched?`);
    return 2;
  }
  const changed = diff.stdout.split('\0').filter(Boolean);
  // The base's layout decides. The working tree's is used only while the base has none.
  const onBase = git(['show', `${base}:${LAYOUT_FILE}`]);
  if (onBase.status !== 0 && !existsSync(LAYOUT_FILE)) {
    console.error(`${LAYOUT_FILE} is neither on ${base} nor in the working tree; run this from the repository root.`);
    return 2;
  }
  const folders = foldersOf(onBase.status === 0 ? onBase.stdout : readFileSync(LAYOUT_FILE, 'utf8'));
  const refusals = ownershipRefusals({ branch, changed, folders });
  if (refusals.length === 0) {
    console.log(
      `All ${changed.length} changed file(s) are ones a pull request from ${JSON.stringify(branch)} may change.`,
    );
    return 0;
  }
  for (const refusal of refusals) console.error(`${JSON.stringify(refusal.path)}: ${refusal.reason}.`);
  console.error(`\n${refusals.length} change(s) outside what this branch owns (AGENTS.md rules 1 and 2; design 20.2).`);
  return 1;
}

if (import.meta.main) {
  process.exitCode = main(process.argv[2] ?? 'HEAD^1', process.env.PR_HEAD_REF || process.argv[3]);
}
