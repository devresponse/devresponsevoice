# toolchain/composition

`@devresponse/voice-composition`: checks that the repository is composed the way the design says. Owned by F1. Run it with `bun run composition`; CI runs it on every pull request.

It reads `workspace-layout.json`, the machine-readable form of design 20.2 (folders and owners) and the 20.5 cards, checks it against the design itself, then checks every workspace package against it. It also reads the files outside the packages (the root, `.github/`, `docs/` except the design, and `infra/`) for the TODO and kit-database rules.

It checks the tree as it stands. Which files a pull request may change (AGENTS.md rules 1 and 2, and the approval a design change needs) is a separate CI check, `toolchain/ci/src/ownership.ts`, which reads the pull request's changed files and its branch name.

## Rules

| Rule | Fails when |
| --- | --- |
| `design.missing-folder` | A folder in the 20.2 tree or a 20.5 card has no entry in `workspace-layout.json` |
| `design.owner-mismatch` | The layout gives a folder a different owner than the design |
| `design.unknown-folder` | The layout lists a folder the design doesn't have (toolchain folders excepted) |
| `layout.unlisted-package` | A workspace package isn't in the layout: every folder needs an owner |
| `layout.name-mismatch` | A `package.json` name differs from the layout |
| `layout.not-a-workspace` | A layout folder has a `package.json` but no root `workspaces` entry covers it |
| `layout.unsupported-glob` | A root `workspaces` entry isn't `dir` or `dir/*` |
| `layout.no-package` | A layout folder such as `infra` holds TypeScript or JavaScript, but neither it nor a folder above it is a workspace package, so nothing typechecks, tests or boundary-checks the code |
| `layout.not-typechecked` | A package's `src` or `test` folder holds code that no `include` entry of the root `tsconfig.json` covers |
| `imports.undeclared` | Code imports a package its `package.json` doesn't declare (including a bare `fs` instead of `node:fs`) |
| `imports.internal-boundary` | Code imports an internal package its kind may not use, such as one domain importing another (AGENTS.md rules 2 and 3) |
| `imports.vendor-sdk` | A vendor SDK is imported outside an adapter (design 3, 7.2) |
| `imports.database` | Database code where the kind has none (contracts, adapters, the parser, the CLI), or a driver where only Kysely is allowed (design 10.8, 7.7) |
| `imports.escapes-package` | A relative import reaches into another package |
| `imports.bun` | `bun` or `bun:*` is imported; Node 24 must run the same code (design 5) |
| `imports.test-only` | Product code imports a path the layout lists under `testOnlyImports`, such as `@devresponse/voice-contracts/fakes`, or imports a test file of its own package by a relative path, such as `./d.test.ts` or `../test/helper.ts`. Only test files may do either: files in a package's `test/` folder, or named `*.test.ts` (AGENTS.md rule 3). A test file may load fakes, so product code that imported one would carry them into the image |
| `deps.internal-boundary` | A `package.json` declares an internal package its kind may not use |
| `deps.workspace-protocol` | An internal dependency isn't `"workspace:*"` |
| `deps.exact-version` | A third-party dependency, in a package or in the root `package.json`, isn't one exact version such as `4.6.7`: a range, a tag such as `latest`, an alias or a URL |
| `deps.cycle` | Internal dependencies form a cycle |
| `env.kit-database` | Code, a workflow or a configuration file names the kit's database URL; Voice never connects to it (design 6.4) |
| `package.docs` | A package has no `README.md` or no `runbook.md` (AGENTS.md rule 7) |
| `package.license` | A `package.json`, in a package or at the root, lacks `"license": "UNLICENSED"` or `"private": true`. The code is all rights reserved and never published ([LICENSE](../../LICENSE)) |
| `todo.issue-link` | A TODO or FIXME has no issue link on the same line (AGENTS.md rule 7). Outside the packages it counts when it stands in a comment or is written as `TODO:` or `TODO(` |

## Kinds

Each package has a kind in the layout, which sets what it may import, whether it may use vendor SDKs and its database access (`none`, `kysely` or `driver`). A package can narrow its kind with its own `internal`, `vendorSdks` or `database`. The kinds are `app`, `contracts`, `platform`, `domain`, `service`, `adapter`, `generated`, `client`, `scripts`, `infra` and `toolchain`; their descriptions are in `workspace-layout.json`.

## Changing the layout

Only F1 and the integrator edit `workspace-layout.json`. A new package needs a card in design 20.5 first.
