# Briefs

A brief is what an agent gets to build one work package. Each brief here is filled in from the package's card in design section 20.5. If a card and a brief ever differ, the card wins.

| Brief | Package | Can start |
| --- | --- | --- |
| [F1.md](F1.md) | Repository and toolchain | Now, alone |
| [F2.md](F2.md) | Core and database | After F1 merges |
| [F3.md](F3.md) | Contracts | After F1 merges |
| [F4.md](F4.md) | API skeleton | After F1 merges |
| [F5.md](F5.md) | Jobs and adapter lookup | After F2, F3 and F4 merge |
| [P0-1.md](P0-1.md) | Phase 0 scripts | Now, alongside Wave 0 |

Give the agent read access to this repository, then paste the text block from its brief. For any other package, copy the template below and fill it in from the package's card.

## Template (design 20.8)

```text
You are building work package <ID> "<title>" for DevResponse Voice.
Repository: devresponse/devresponsevoice (or <other repo>). Branch: wp/<id>-<slug>, from main.
Read first: AGENTS.md, packages/contracts (all), and design sections <list> in
docs/design/devresponse-voice-design.md. Read nothing else of the design unless a question forces you to.
You own: <folders>. Write nowhere else. Need a contract change? Open a contract change request.
Build: <builds column>.
Done when: <done column>, plus the definition of done in AGENTS.md.
Use only the fakes in packages/contracts for vendors and other domains.
Record anything the design doesn't answer in <your package>/QUESTIONS.md, choose the most
conservative reading, and flag it in the pull request.
```
