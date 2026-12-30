# Briefs

A brief is what an agent gets to build one work package. Each brief here is filled in from the package's card in design section 20.5, in the form of the template in design 20.8. If a card and a brief ever differ, the card wins, except for the differences recorded in [QUESTIONS.md](QUESTIONS.md), which the integrator chose on purpose and Yuri can overrule.

Each brief has two parts: the text block to paste, and notes on the repository as it is today. The state of every package is in [STATUS.md](../../STATUS.md); the table below only says which briefs can still be handed out.

| Brief | Package | State on 9 December 2026 |
| --- | --- | --- |
| [F1.md](F1.md) | Repository and toolchain | Merged. Kept as the record of what was asked |
| [F2.md](F2.md) | Core and database | Merged. Kept as the record of what was asked |
| [F3.md](F3.md) | Contracts | Merged. Kept as the record of what was asked |
| [F4.md](F4.md) | API skeleton | Merged. Kept as the record of what was asked |
| [F5.md](F5.md) | Jobs and adapter lookup | Merged. Kept as the record of what was asked |
| [P0-1.md](P0-1.md) | Phase 0 scripts | Building: the recorder and the OpenAI and Twilio checks are merged, and the brief lists the rows that remain |
| [W1-EVT.md](W1-EVT.md) | Events and webhooks | Merged (Wave 1, first batch) |
| [W1-FAIL.md](W1-FAIL.md) | Failover mechanism | Merged (Wave 1, first batch) |
| [W1-CRED.md](W1-CRED.md) | Organization credentials | Merged (Wave 1, first batch) |
| [W1-INFRA.md](W1-INFRA.md) | Infrastructure | Merged (Wave 1, first batch) |
| [W1-KIT.md](W1-KIT.md) | Kit changes, in `devresponse/devresponsekit` | Merged in the kit (Wave 1, first batch): #541, #542 and #543, after the kit's security fixes in #544, each on Yuri's word, because a kit merge deploys production; the kit's `main` is at `254f42b` |
| [W1-SUPB.md](W1-SUPB.md) | Embeddings and storage adapters | Merged (Wave 1, first batch) |
| [W1-SUPA.md](W1-SUPA.md) | Email and LLM adapters | Merged (Wave 1, second batch) |
| [W1-OA.md](W1-OA.md) | GPT-Live engine adapter | Merged (Wave 1, second batch) |
| [W1-TW.md](W1-TW.md) | Twilio carrier adapter | Merged (Wave 1, second batch) |
| [W1-UPL.md](W1-UPL.md) | Uploads | Merged (Wave 1, second batch) |
| [W1-API.md](W1-API.md) | Organization and operator API | Merged (Wave 1, second batch); a follow-up pull request is coming |
| [W1-LIM.md](W1-LIM.md) | Managed plans and limits | Merged (Wave 1, second batch) |
| [W1-KNOW.md](W1-KNOW.md) | Facts and knowledge | Merged (Wave 1, third batch): facts, documents, search, verified deletion, the drift checks, re-embedding after an embeddings switch, and the search index outbox with its dead man's switches |
| [W1-PARSE.md](W1-PARSE.md) | Parser service | Merged (Wave 1, third batch) |
| [W1-APPT.md](W1-APPT.md) | Appointments, messages, verification | Merged (Wave 1, third batch), with the routes for staff, availability rules and PINs that Yuri added (`QUESTIONS.md` Q17), and the voicemail's message and staff email (#115) |
| [W1-SETUP.md](W1-SETUP.md) | Call setup and call token | Merged (Wave 1, fourth batch) |
| [W1-RUN.md](W1-RUN.md) | Call runner | Merged (Wave 1, fourth batch) |
| [W1-TOOLS.md](W1-TOOLS.md) | Tool server | Merged (Wave 1, fourth batch) |
| [W1-SAFE.md](W1-SAFE.md) | Safety net | Merged (Wave 1, fifth batch) |
| [W1-UI.md](W1-UI.md) | Voice UI shell and first screens, in `devresponse/devresponseapps` | In review (Wave 1, fifth batch): pull requests #36 to #44 there. A merge to that repository's `main` redeploys the demo apps, so merging waits on Yuri |
| [W1-OPS.md](W1-OPS.md) | Observability and probes | Building (Wave 1, fifth batch): telemetry, the dead man's switches, probe calls and API checks are merged (#143 to #145) |
| [W2-CONS.md](W2-CONS.md) | Consent and do-not-call | Handed out (Wave 2, started with Wave 1 for the pilot): builder thread "Build consent and do-not-call" |
| [W2-TASK.md](W2-TASK.md) | Call tasks, the held callbacks first | Handed out (Wave 2, started with Wave 1 for the pilot): builder thread "Build call tasks and held callbacks" |
| [W4-BILL.md](W4-BILL.md) | Billing: tiers, AI credits and payments | Merged (#238 to #259), by the integrator, from the billing design Yuri approved on December 30, 2026 |

Give the agent read access to this repository, then paste the text block from its brief. For any other package, copy the template below and fill it in from the package's card.

## Template (design 20.8)

```text
You are building work package <ID> "<title>" for DevResponse Voice.
Repository: devresponse/devresponsevoice (or <other repo>). Branch: wp/<id>-<slug>, from main.
Read first: AGENTS.md; packages/contracts/README.md, then in packages/contracts only <the files
and QUESTIONS.md entries for this package>; and design sections <list> in
docs/design/devresponse-voice-design.md. Read nothing else of the design unless a question forces you to.
You own: <folders>. Write nowhere else. Need a contract change? Open a contract change request.
Build: <builds column>.
Done when: <done column>, plus the definition of done in AGENTS.md.
Use only the fakes in packages/contracts for vendors and other domains.
Record anything the design doesn't answer in <your package>/QUESTIONS.md, choose the most
conservative reading, and flag it in the pull request.
```

## Filling in the template

- **The contracts to read.** Never write "all of packages/contracts": the package is about 59,000 lines, and its README says not to read it whole. Follow the README's "What to read". For a package that implements an interface, list the interface's file in `src/vendors/` or `src/domains/`, its suite in `src/suites/` with `src/suites/instance.ts`, the fakes of the interfaces it calls, and the `QUESTIONS.md` entries for its area. For a package that only calls an interface, list the interface's file and its fake. Add `src/tools.ts`, `src/events.ts`, `src/permissions.ts`, `src/tokens.ts` or `src/constants.ts` where the package uses them (QUESTIONS.md Q1).
- **What the contracts ask of the package.** Search the "Open items" at the end of `packages/contracts/QUESTIONS.md` for the package's ID and put each match in the brief. Some are things the card does not list, such as the interface a package must implement and the suite it must pass (Q177 there names W1-UPL, W1-API and W2-DIAL).
- **Design sections.** Use the card's "Read" column. Add a section only when the "Builds" column names something that section alone defines, and say so in the brief.
- **Folders.** Take them from `workspace-layout.json`, which `bun run composition` checks against design 20.2. A package in another repository follows that repository's own rules (AGENTS.md, "Other repositories").
- **Questions the owner has not answered.** A brief tells the agent to build what the design and the merged contracts say today. Where the review of 5 December 2026 asked Yuri a question that touches the package, the brief names the reading to build until Yuri answers (QUESTIONS.md Q3 and Q4).
- **Check every citation.** Before a brief is handed out, check that each path, command and section number in it exists in the repository as it is that day.
