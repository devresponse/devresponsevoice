// `bun run composition` (or `node toolchain/composition/src/cli.ts`): checks the workspace
// against workspace-layout.json and the design, and exits non-zero on any violation.

import { resolve } from 'node:path';
import { checkRepository, formatViolation } from './check.ts';
import { checkDesign } from './design.ts';
import { loadLayout } from './layout.ts';

const repo = resolve(import.meta.dirname, '../../..');
const layout = loadLayout(repo);
const violations = [...checkRepository(repo, layout), ...checkDesign(repo, layout)];

if (violations.length === 0) {
  console.log(
    `Composition OK: ${layout.packages.length} folders in workspace-layout.json match the design and the workspace.`,
  );
} else {
  for (const violation of violations) console.error(formatViolation(violation));
  console.error(`\n${violations.length} composition violation(s).`);
  process.exitCode = 1;
}
