# Runbooks

Every runbook in the repository, and what each alert pages with. Owned by W1-OPS (AGENTS.md "Where things go"); each package keeps its own `runbook.md`.

## Alerts that page

| Page subject | Rule | Runbook |
| --- | --- | --- |
| `[DevResponse Voice] switch:<name>` | `dead_mans_switch` | [dead-mans-switches.md](dead-mans-switches.md) |
| `[DevResponse Voice] probe:<engine>:<carrier>` | `probe_failed` | [probe-failed.md](probe-failed.md) |
| The paging tool's own heartbeat check | (the evaluator's heartbeat) | [heartbeat-quiet.md](heartbeat-quiet.md) |

## Incidents

The full index (each row of design 13.1 and each situation of 13.4) follows with W1-OPS's last pull request.
