# toolchain/composition

`@devresponse/voice-composition`: checks that the repository is composed the way the design says. Owned by F1. Run it with `bun run composition`; CI runs it on every pull request.

It reads `workspace-layout.json`, the machine-readable form of design 20.2 (folders and owners) and the 20.5 cards, checks it against the design itself, then checks every workspace package against it.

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
| `imports.undeclared` | Code imports a package its `package.json` doesn't declare (including a bare `fs` instead of `node:fs`) |
| `imports.internal-boundary` | Code imports an internal package its kind may not use, such as one domain importing another (AGENTS.md rules 2 and 3) |
| `imports.vendor-sdk` | A vendor SDK is imported outside an adapter (design 3, 7.2) |
| `imports.database` | Database code where the kind has none (contracts, adapters, the parser, the CLI), or a driver where only Kysely is allowed (design 10.8, 7.7) |
| `imports.escapes-package` | A relative import reaches into another package |
| `imports.bun` | `bun` or `bun:*` is imported; Node 24 must run the same code (design 5) |
| `deps.internal-boundary` | A `package.json` declares an internal package its kind may not use |
| `deps.workspace-protocol` | An internal dependency isn't `"workspace:*"` |
| `deps.cycle` | Internal dependencies form a cycle |
| `env.kit-database` | Code names the kit's database URL; Voice never connects to it (design 6.4) |
| `package.docs` | A package has no `README.md` or no `runbook.md` (AGENTS.md rule 7) |
| `todo.issue-link` | A TODO or FIXME has no issue link on the same line (AGENTS.md rule 7) |

## Kinds

Each package has a kind in the layout, which sets what it may import, whether it may use vendor SDKs and its database access (`none`, `kysely` or `driver`). A package can narrow its kind with its own `internal`, `vendorSdks` or `database`. The kinds are `app`, `contracts`, `platform`, `domain`, `service`, `adapter`, `generated`, `client`, `scripts` and `toolchain`; their descriptions are in `workspace-layout.json`.

## Changing the layout

Only F1 and the integrator edit `workspace-layout.json`. A new package needs a card in design 20.5 first.
