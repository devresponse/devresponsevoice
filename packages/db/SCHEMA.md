# Schema spec

<!-- Generated from packages/db/src/spec/tables.ts by `bun run spec:schema` in packages/db. Edit that file, not this one. -->

Every table of design sections 8 and 14.7 (46 entries), the tables the merged contracts add, and the migration runner's own table: its owner, who may read it, and every column (design 20.5 F2). F2 creates the shared tables in `packages/db/migrations`; every other table is created by its owner package, in its own `migrations/` folder, as written here. Column names the design doesn't give are proposals (`packages/db/QUESTIONS.md`), which the owner may settle with the integrator.

Conventions: IDs are text, made by `newId` in `@devresponse/voice-core` (`con_…`), and organizations keep the kit's IDs. Times are `timestamptz`. Money is integer minor units with its currency. Codes are text with a `CHECK`. A child references its parent on `(org_id, parent_id)`, so a row never points into another organization. Organization tables call `voice_org_table` in their migration, platform tables `voice_platform_table` (`packages/db/README.md`, "Row-level security").

Owners: F2, W1-CRED, W1-KNOW, W1-UPL, W1-APPT, W2-TASK, W2-CONS, W5-CAMP, W1-LIM, W4-CAT, W4-RATE, W4-BAPI, W1-EVT, W1-SAFE, F5.

| Table | Owner | Access |
| --- | --- | --- |
| [`orgs`](#orgs) | F2 | org |
| [`agents`](#agents) | F2 | org |
| [`trunks`](#trunks) | F2 | org-or-platform |
| [`phone_numbers`](#phone_numbers) | F2 | org |
| [`contacts`](#contacts) | F2 | org |
| [`calls`](#calls) | F2 | org |
| [`call_attempt_legs`](#call_attempt_legs) | F2 | org |
| [`call_turns`](#call_turns) | F2 | org |
| [`call_state`](#call_state) | F2 | org |
| [`call_commands`](#call_commands) | F2 | org |
| [`usage`](#usage) | F2 | org |
| [`events`](#events) | F2 | org-or-platform |
| [`audit_log`](#audit_log) | F2 | org-or-platform |
| [`vendor_bindings`](#vendor_bindings) | F2 | platform |
| [`vendor_health`](#vendor_health) | F2 | platform |
| [`deletions`](#deletions) | F2 | org |
| [`voice_migrations`](#voice_migrations) | F2 | platform |
| [`credentials`](#credentials) | W1-CRED | org |
| [`org_facts`](#org_facts) | W1-KNOW | org |
| [`kb_docs`](#kb_docs) | W1-KNOW | org |
| [`kb_chunks`](#kb_chunks) | W1-KNOW | org |
| [`kb_vectors`](#kb_vectors) | W1-KNOW | org |
| [`kb_index_state`](#kb_index_state) | W1-KNOW | org |
| [`kb_index_outbox`](#kb_index_outbox) | W1-KNOW | org |
| [`uploads`](#uploads) | W1-UPL | org |
| [`appointments`](#appointments) | W1-APPT | org |
| [`availability_rules`](#availability_rules) | W1-APPT | org |
| [`messages`](#messages) | W1-APPT | org |
| [`contact_pins`](#contact_pins) | W1-APPT | org |
| [`contact_text_codes`](#contact_text_codes) | W1-APPT | org |
| [`appointment_change_requests`](#appointment_change_requests) | W1-APPT | org |
| [`call_tasks`](#call_tasks) | W2-TASK | org |
| [`consents`](#consents) | W2-CONS | org |
| [`do_not_call`](#do_not_call) | W2-CONS | org |
| [`dncl_scrubs`](#dncl_scrubs) | W2-CONS | org |
| [`campaigns`](#campaigns) | W5-CAMP | org |
| [`billing_accounts`](#billing_accounts) | W1-LIM | org |
| [`billing_periods`](#billing_periods) | W1-LIM | org |
| [`billing_plans`](#billing_plans) | W4-CAT | platform |
| [`billing_prices`](#billing_prices) | W4-CAT | platform |
| [`billing_runs`](#billing_runs) | W4-CAT | platform |
| [`billing_ledger`](#billing_ledger) | W4-RATE | org |
| [`cost_ledger`](#cost_ledger) | W4-RATE | org |
| [`billing_checkouts`](#billing_checkouts) | W4-BAPI | org |
| [`billing_provider_events`](#billing_provider_events) | W4-BAPI | platform |
| [`billing_invoices`](#billing_invoices) | W4-BAPI | org |
| [`webhook_endpoints`](#webhook_endpoints) | W1-EVT | org-or-platform |
| [`webhook_deliveries`](#webhook_deliveries) | W1-EVT | org-or-platform |
| [`safety_net_voicemails`](#safety_net_voicemails) | W1-SAFE | org |
| [`pgboss.*`](#pgboss) | F5 | library |

## Tables

### `orgs`

Owner: **F2** (`packages/db`). Design: 8, 6.4. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

One row per kit organization Voice is enabled for, created by the operator (8). Its key is `id`, not `org_id`: `voice_app` sees only its own row, can update only its settings (`timezone`, `locale`, the outbound settings, `auto_callback`, `backup_number`, `safety_net_mode` and the two retention columns), and can never insert or delete one. `name`, the suspension and the kit's status are the operator's and the organization sync's (`withPlatform`). The plan lives in `billing_accounts`.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | The kit's organization ID, unchanged (6.4). Primary key. |
| `name` | `text` | no |  | Copied from the kit by the organization sync every 5 minutes (6.4). |
| `timezone` | `text` | no |  | A zone such as America/Toronto (contracts `TimeZoneSchema`): calling windows and hours. |
| `locale` | `text` | no |  | A BCP 47 tag such as fr-CA (contracts `LanguageTagSchema`). |
| `outbound_enabled_at` | `timestamptz` | yes |  | When outbound calling was turned on; null while off (11.2). |
| `outbound_terms_version` | `text` | yes |  | The outbound terms version the organization accepted; null before it accepts any. |
| `outbound_route_order` | `text[]` | yes |  | The organization's own order of outbound routes (9.2); null keeps the platform's. |
| `auto_callback` | `bool` | no | `true` | Whether a callback asked for on a call is placed automatically (default on). |
| `backup_number` | `text` | yes |  | E.164 number the safety net forwards to (9.1). |
| `safety_net_mode` | `text` | no | `'voicemail'` | `forward`, `voicemail` or `message` (9.1). `forward` needs a backup number, so with none the mode is `voicemail`. |
| `recording_retention_days` | `int` | yes |  | Days recordings are kept; null for the default, 90 (12; `RETENTION_DEFAULTS`). |
| `transcript_retention_days` | `int` | yes |  | Days transcripts, turns and summaries are kept; null for the default, 1 year counted on the calendar (12). |
| `operator_suspended_at` | `timestamptz` | yes |  | Set by `POST /v1/ops/orgs/{id}/suspend` (10.4); null when not suspended. |
| `kit_status` | `text` | no | `'active'` | The kit's answer at the last sync: `active`, `suspended` or `deleted` (6.4). Only an explicit answer changes it, never a failed read. |
| `kit_status_at` | `timestamptz` | yes |  | `kit_status` last changed; for a deleted organization, the purge counts its retention from here (6.4). |
| `kit_synced_at` | `timestamptz` | yes |  | The last successful read from the kit; the operator is alerted after 30 minutes without one (6.4). |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |
| `outbound_window` | `jsonb` | yes |  | The organization's narrower outbound window in the callee's local time (10.4; contracts `OrgCallingWindow`): `{ "weekdays", "weekends" }`, each `{ "start", "end" }` or null for no calls; null when it set none, so L-3's applies alone (contracts Q120, Q252). |
| `outbound_calls_at_once` | `int` | yes |  | Outbound calls at once; null for the default, 2 (`OUTBOUND_CAPS.ORG_CALLS_AT_ONCE`; contracts Q119). |
| `outbound_calls_per_day` | `int` | yes |  | Outbound calls placed per day, the organization's local day; null for the default, 50 (`OUTBOUND_CAPS.ORG_CALLS_PER_DAY`). |
| `outbound_minutes_percent` | `double precision` | yes |  | The share of the cycle's included minutes outbound may use, in percent; null for the default, 50 (contracts `OrgOutboundCaps.monthlyMinutesPercent`). A higher setting changes nothing (Q119). |
| `outbound_leave_voicemail` | `bool` | no | `true` | Whether an outbound call that reaches a machine leaves the voicemail (9.2 step 4; 10.4 "voicemail"); default on. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `CHECK (safety_net_mode IN ('forward', 'voicemail', 'message'))`
- `CHECK (safety_net_mode <> 'forward' OR backup_number IS NOT NULL)`
- `CHECK (kit_status IN ('active', 'suspended', 'deleted'))`
- `CHECK (backup_number ~ '^\+[1-9][0-9]{1,14}$')`
- `CHECK (jsonb_typeof(outbound_window) = 'object')`
- `CHECK (outbound_calls_at_once >= 0)`
- `CHECK (outbound_calls_per_day >= 0)`
- `CHECK (outbound_minutes_percent BETWEEN 0 AND 100)`
- `CHECK (recording_retention_days > 0 AND transcript_retention_days > 0)`

### `agents`

Owner: **F2** (`packages/db`). Design: 8. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

An organization's AI agent: how it sounds and what it says. Deleting one that has calls only sets `deleted_at`, because `calls` keeps referring to it.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `agt_…` (core `newId`). |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `name` | `text` | no |  | Shown to staff. |
| `voices` | `jsonb` | no | `'{}'` | The voice per engine: an object from adapter ID (`gpt-live`, `ultravox`…) to that engine's voice name. |
| `languages` | `text[]` | no | `'{}'` | BCP 47 tags the agent speaks; the first is its default. |
| `greeting` | `text` | yes |  | What the agent says first, after the fixed notice (IN-1). |
| `greeting_upload_id` | `text` | yes |  | A recorded greeting: an `uploads` row of kind `greeting` (10.9). No foreign key: W1-UPL creates `uploads` later. |
| `extra_instructions` | `text` | yes |  | The organization's own instructions, added to the session's. |
| `transfer_targets` | `jsonb` | no | `'[]'` | Where a call may be transferred: an array of `{ "name", "e164" }` (IN-4). |
| `deleted_at` | `timestamptz` | yes |  | When the agent was deleted; it takes no calls from then on. |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (org_id, id)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`

### `trunks`

Owner: **F2** (`packages/db`). Design: 8, 7.1, 7.3; contracts Q8, Q9, Q244, Q250. Access: Organization, or the operator's when `org_id` is null (`voice_org_table`).

A SIP trunk at a carrier. `org_id` is null for a trunk in the operator's default account, which numbers of many organizations use; set for a trunk in an organization's own carrier account (7.5 "Trunks"). The termination password is not here: it is in W1-CRED's `termination_credentials`, through `TerminationSecrets` (contracts Q244).

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `trk_…` (core `newId`). |
| `org_id` | `text` | yes |  | The kit's organization ID (6.4), or null for the operator's own rows. References `orgs`. |
| `carrier` | `text` | no |  | The carrier adapter ID, such as `twilio` or `telnyx` (7.2). |
| `carrier_trunk_id` | `text` | no |  | The carrier's own trunk ID (`TrunkRef.carrierTrunkId`). |
| `origination` | `jsonb` | no | `'[]'` | Engine SIP addresses in priority order, lowest first: an array of `{ "uri", "priority" }` (7.1; `TrunkSpec.origination`). |
| `termination_uri` | `text` | yes |  | Set when the trunk has termination (Out-A; `TrunkRef.terminationUri`). |
| `credential_id` | `text` | no |  | The Voice credential whose account holds the trunk: a `credentials` ID or `env:<vendor>` for the default (`TrunkRef.credentialId`). |
| `disaster_recovery_url` | `text` | yes |  | The safety net the carrier calls when every origination address fails (9.1; `TrunkSpec.disasterRecoveryUrl`). |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |
| `name` | `text` | no |  | The trunk's name at the carrier, unique within its account (`TrunkSpec.name`): a later `ensureTrunk` patches the trunk by it (contracts Q250). |
| `termination_credential_ref` | `text` | yes |  | The carrier's credential list the termination uses (`TrunkSpec.termination.credentialRef`), set when the trunk has termination: the monthly rotation sends it again with the new password. Each trunk has its own (contracts Q250). |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (carrier, carrier_trunk_id)`
- `UNIQUE (carrier, credential_id, name)`
- `UNIQUE (carrier, credential_id, termination_credential_ref)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`

### `phone_numbers`

Owner: **F2** (`packages/db`). Design: 8, 7.1, 9.1. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

A number an organization's calls come in on and go out from. A number belongs to one organization, so `e164` is unique across all of them. It stays with the carrier and the account that hold it: texts go out through both (review items 64, 65).

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `num_…` (core `newId`). |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `agent_id` | `text` | yes |  | The agent that answers it; null while unassigned. |
| `e164` | `text` | no |  | The number, in E.164. |
| `carrier` | `text` | no |  | The carrier adapter ID that holds it (7.1: existing numbers stay with their carrier). |
| `carrier_number_id` | `text` | no |  | The carrier's own ID for the number. |
| `credential_id` | `text` | no |  | The account at that carrier that holds it: a `credentials` ID or `env:<vendor>`. |
| `trunk_id` | `text` | yes |  | The trunk its calls arrive on; null for a number that only forwards. |
| `verified_caller_id_on` | `text[]` | no | `'{}'` | Carrier adapter IDs where the number is a verified caller ID (11.3). |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (org_id, id)`
- `UNIQUE (e164)`
- `UNIQUE (carrier, carrier_number_id)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `FOREIGN KEY (org_id, agent_id) REFERENCES agents (org_id, id)`
- `FOREIGN KEY (trunk_id) REFERENCES trunks (id)`
- `CHECK (e164 ~ '^\+[1-9][0-9]{1,14}$')`

### `contacts`

Owner: **F2** (`packages/db`). Design: 8; contracts Q24. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

A person the organization talks to, shared by appointments, messages, tasks, consent and the dialer. A contact may have no number. Its keypad PIN is in `contact_pins` (W1-APPT).

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `con_…` (core `newId`). |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `e164` | `text` | yes |  | Their number, unique within the organization. |
| `name` | `text` | yes |  |  |
| `email` | `text` | yes |  |  |
| `timezone` | `text` | yes |  | Their zone when known; outbound calling windows use it before the organization's (L-3). |
| `locale` | `text` | yes |  | BCP 47 tag of the language they speak. |
| `blocked_at` | `timestamptz` | yes |  | When staff blocked them: their calls are refused (IN-7). |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (org_id, id)`
- `UNIQUE (org_id, e164) WHERE e164 IS NOT NULL`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `CHECK (e164 ~ '^\+[1-9][0-9]{1,14}$')`

### `calls`

Owner: **F2** (`packages/db`). Design: 8, 9.1, 9.2, 7.5; contracts Q5. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

One row per call, inbound or outbound. `status` and `outcome` use the vocabulary of the call packages (W1-SETUP, W1-RUN, W2-DIAL), so they are checked as codes, not listed (contracts `DomainCode`). A call is deleted for good (10.4 "Calls"; 12: "immediately for calls") with one `DELETE` under `withOrg`: its legs, turns, state and commands go with it (`ON DELETE CASCADE`), and its `usage` rows stay, kept 7 years, with `call_id` set to null. Other owners' tables that point at a call: `messages` and `appointments` keep the message or booking with `call_id` set to null (`ON DELETE SET NULL (call_id)`); `appointment_change_requests` and `contact_text_codes`, whose `call_id` is required, go with the call (`ON DELETE CASCADE`); `safety_net_voicemails` names the carrier's call, not a `calls` row, so it is untouched. Deleting the recording object is the deleting package's job (W1-API).

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `call_…` (core `newId`). |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `agent_id` | `text` | no |  | The agent on the call. |
| `direction` | `text` | no |  | `inbound` or `outbound`. |
| `from_number` | `text` | yes |  | E.164 of the caller; null when withheld. (`from` is a reserved word.) |
| `to_number` | `text` | no |  | E.164 dialled. |
| `phone_number_id` | `text` | yes |  | The organization's number: the one called inbound, the caller ID outbound. |
| `engine` | `text` | no |  | The voice engine adapter ID the call runs on (7.1 "Per call"). |
| `engine_call_id` | `text` | yes |  | The engine's call ID, once known. |
| `carrier` | `text` | yes |  | The carrier adapter ID, once known. |
| `carrier_call_id` | `text` | yes |  | The carrier's call ID, once known. |
| `route` | `text` | yes |  | The outbound route the call is on now, such as `A-oa-tw` (9.2); null inbound. |
| `credential_id` | `text` | yes |  | The engine credential resolved when the call started (7.5 "Per call"): a `credentials` ID or `env:<vendor>`. |
| `credential_version` | `int` | yes |  | Its version, so the call reads it back as it started (contracts Q5; `CredentialRef`). |
| `task_id` | `text` | yes |  | The call task an outbound call runs for (L-5); null inbound. No foreign key: W2-TASK creates `call_tasks` later. |
| `status` | `text` | no |  | The call's status code (`call.updated`). |
| `outcome` | `text` | yes |  | The call's outcome code (IN-8; `call.ended`); null until recorded. |
| `started_at` | `timestamptz` | no | `now()` | When the call reached Voice. |
| `answered_at` | `timestamptz` | yes |  |  |
| `ended_at` | `timestamptz` | yes |  |  |
| `billed_seconds` | `int` | no | `0` | Connected time rounded up to the whole second (14.4). |
| `recording_key` | `text` | yes |  | The object key of the recording, once stored. |
| `summary` | `text` | yes |  | The summary written after the call. |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |
| `archived_at` | `timestamptz` | yes |  | When the organization archived the call (10.4 "Calls": archive): it leaves the default list and keeps everything else; null while not archived. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (org_id, id)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `FOREIGN KEY (org_id, agent_id) REFERENCES agents (org_id, id)`
- `FOREIGN KEY (org_id, phone_number_id) REFERENCES phone_numbers (org_id, id) ON DELETE SET NULL (phone_number_id)`
- `CHECK (direction IN ('inbound', 'outbound'))`
- `CHECK (direction = 'inbound' OR task_id IS NOT NULL)`
- `CHECK (direction = 'outbound' OR (task_id IS NULL AND route IS NULL))`
- `CHECK ((credential_id IS NULL) = (credential_version IS NULL))`
- `CHECK (billed_seconds >= 0)`
- `CHECK (status ~ '^[a-z][a-z0-9_]*$' AND outcome ~ '^[a-z][a-z0-9_]*$')`
- `INDEX (org_id, started_at DESC)`
- `UNIQUE INDEX (engine, engine_call_id) WHERE engine_call_id IS NOT NULL`
- `INDEX (carrier, carrier_call_id) WHERE carrier_call_id IS NOT NULL`
- `INDEX (org_id, task_id) WHERE task_id IS NOT NULL`

### `call_attempt_legs`

Owner: **F2** (`packages/db`). Design: 8, 9.2; contracts Q5. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

Each route an outbound call tried, in order (9.2, OUT-7), with the carrier credential that placed it, so the leg is hung up with the account that placed it. One call can have legs on different accounts.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `leg_…` (core `newId`). The leg the dialer records (`PlaceResult.legId`). |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `call_id` | `text` | no |  |  |
| `seq` | `int` | no |  | The attempt's order within the call, from 1. |
| `route` | `text` | no |  | The route tried, such as `B-tw-uv`. |
| `credential_id` | `text` | yes |  | The carrier credential that placed the leg; null when the route failed before using one (`config`). |
| `credential_version` | `int` | yes |  | Its version (contracts Q5). |
| `engine_call_id` | `text` | yes |  |  |
| `carrier_call_id` | `text` | yes |  |  |
| `failure_class` | `text` | yes |  | `pre_ring`, `config`, `auth` or `rate_limited` (`PlaceFailureClass`); null when the leg connected. |
| `failure_kind` | `text` | yes |  | The `VendorFailureKind` the route's breaker counted. |
| `detail` | `text` | yes |  | What went wrong, such as a SIP code; never personal data. |
| `started_at` | `timestamptz` | no | `now()` |  |
| `ended_at` | `timestamptz` | yes |  |  |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (call_id, seq)`
- `FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE CASCADE`
- `CHECK ((credential_id IS NULL) = (credential_version IS NULL))`
- `CHECK (failure_class IN ('pre_ring', 'config', 'auth', 'rate_limited'))`
- `CHECK (failure_kind IN ('unavailable', 'timeout', 'quota', 'rate_limited', 'auth', 'invalid_request', 'not_found'))`
- `CHECK (seq >= 1)`

### `call_turns`

Owner: **F2** (`packages/db`). Design: 8, 10.9. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`), append-only for `voice_app`.

Final transcript turns, one per row, never word by word (`call.turn`). Kept as long as transcripts (12).

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `call_id` | `text` | no |  |  |
| `seq` | `int` | no |  | The turn's number in the call, from 0. |
| `speaker` | `text` | no |  | `caller` or `agent` (the other party is `caller` outbound too). |
| `text` | `text` | no |  |  |
| `at_ms` | `int` | no |  | Milliseconds into the call. |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |

Keys and constraints:

- `PRIMARY KEY (call_id, seq)`
- `FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE CASCADE`
- `CHECK (speaker IN ('caller', 'agent'))`
- `CHECK (seq >= 0 AND at_ms >= 0)`

### `call_state`

Owner: **F2** (`packages/db`). Design: 8, 4.4, 9.3. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

A live call's lease and state (W1-RUN): one runner holds a call at a time, and a newer epoch fences out the old holder after a crash or a deploy.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `call_id` | `text` | no |  | Primary key. |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `holder` | `text` | yes |  | The runner copy holding the lease; null when none does. |
| `epoch` | `bigint` | no | `0` | Raised by each new holder; writes with an older epoch are refused. |
| `lease_until` | `timestamptz` | yes |  | When the lease lapses unless renewed. |
| `state` | `jsonb` | no | `'{}'` | The runner's own state for the call. |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (call_id)`
- `FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE CASCADE`
- `CHECK (epoch >= 0)`
- `INDEX (lease_until) WHERE holder IS NOT NULL`

### `call_commands`

Owner: **F2** (`packages/db`). Design: 8, 4.4, 10.3. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

Commands for the runner that holds a call, such as transfer or end, written by tools (W1-TOOLS) and read by the runner (W1-RUN). `LISTEN/NOTIFY` only wakes the runner (4.4).

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `cmd_…` (core `newId`). |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `call_id` | `text` | no |  |  |
| `kind` | `text` | no |  | What to do, as a code, such as `transfer` or `end`. |
| `payload` | `jsonb` | no | `'{}'` |  |
| `status` | `text` | no | `'queued'` | `queued` until the runner sends it, `running` while a transfer waits for its outcome, then `done` or `failed` (contracts `CallCommandStatus`; briefs QUESTIONS.md Q22). |
| `handled_at` | `timestamptz` | yes |  |  |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE CASCADE`
- `CHECK (kind ~ '^[a-z][a-z0-9_]*$' AND status ~ '^[a-z][a-z0-9_]*$')`
- `CHECK (status IN ('queued', 'running', 'done', 'failed'))`
- `INDEX (call_id, created_at) WHERE status IN ('queued', 'running')`

### `usage`

Owner: **F2** (`packages/db`). Design: 8, 14.4. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`), append-only for `voice_app`.

Metered usage, one row per reading; billing counts from it (14.4). Kept 7 years (12).

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `bigint` | no |  | Primary key, generated. |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `kind` | `text` | no |  | `voice_in_seconds`, `voice_out_seconds`, `transfers`, `sms` or `amd`. |
| `quantity` | `bigint` | no |  |  |
| `call_id` | `text` | yes |  | The call it was used on; null for a text sent outside one. |
| `vendor` | `text` | no |  | The adapter ID that was used. |
| `paid_by` | `text` | no |  | `deployment` (the platform's default account) or `org` (its own key; 7.5). |
| `at` | `timestamptz` | no | `now()` |  |

Keys and constraints:

- `PRIMARY KEY (id) GENERATED ALWAYS AS IDENTITY`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE SET NULL (call_id)`
- `CHECK (kind IN ('voice_in_seconds', 'voice_out_seconds', 'transfers', 'sms', 'amd'))`
- `CHECK (paid_by IN ('deployment', 'org'))`
- `CHECK (quantity >= 0)`
- `INDEX (org_id, at)`

### `events`

Owner: **F2** (`packages/db`). Design: 8, 10.5, 10.9; contracts Q40. Access: Organization, or the operator's when `org_id` is null (`voice_org_table`), append-only for `voice_app`.

Every event, written in the transaction of the change it reports (W1-EVT `emit`). Read in commit order: only rows whose `xid` is below the safe horizon (10.9), so an ID that commits late is never skipped. `org_id` is null for operator events. Kept 24 hours (`EVENT_DELIVERY.EVENTS_RETENTION_MS`).

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `bigint` | no |  | Primary key, a bigserial: the SSE `id` and `webhook-id` (`EventIdSchema`). |
| `xid` | `xid8` | no | `pg_current_xact_id()` | The writing transaction (`pg_current_xact_id()`). |
| `org_id` | `text` | yes |  | The kit's organization ID (6.4), or null for the operator's own rows. References `orgs`. |
| `type` | `text` | no |  | The event name (contracts `EVENT_CATALOG`). |
| `payload` | `jsonb` | no |  | The envelope's `data`. |
| `at` | `timestamptz` | no | `now()` | The envelope's `timestamp`. |

Keys and constraints:

- `PRIMARY KEY (id) GENERATED ALWAYS AS IDENTITY: the bigserial of design 8, with no grant on a sequence needed`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `CHECK (type ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$')`
- `INDEX (org_id, id)`
- `INDEX (at)`
- `INDEX (xid, id): the stream reads from a cursor in this order (packages/events QUESTIONS.md Q1, Q11)`

### `audit_log`

Owner: **F2** (`packages/db`). Design: 8, 10.4, 12. Access: Organization, or the operator's when `org_id` is null (`voice_org_table`), append-only for `voice_app`.

Every write through `/v1` and every `/v1/ops` call, with the kit user and the token's source credential (8). An organization reads its own, act-as writes by operator staff included (`/v1/audit`; 12). `org_id` is null for an `/v1/ops` call that names no organization. No foreign key to `orgs`, so the record can outlive a purge.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `bigint` | no |  | Primary key, generated. |
| `org_id` | `text` | yes |  | The kit's organization ID (6.4), or null for the operator's own rows. References `orgs`. |
| `at` | `timestamptz` | no | `now()` |  |
| `actor` | `text` | no |  | The kit user ID, or `system`. |
| `actor_source` | `text` | no |  | The token's source credential: the kit session or API key it was minted from (contracts `KitCaller`). |
| `act_as` | `bool` | no | `false` | Written by operator staff acting for the organization (`DR-Act-As`, 10.4). |
| `method` | `text` | no |  | HTTP method. |
| `route` | `text` | no |  | The route template, such as `/v1/agents/{id}`: IDs only, never a query string. |
| `target_id` | `text` | yes |  | The ID the route names, when it names one. |
| `status` | `int` | no |  | The HTTP status answered. |
| `request_id` | `text` | yes |  | The request ID in the logs and traces. |

Keys and constraints:

- `PRIMARY KEY (id) GENERATED ALWAYS AS IDENTITY`
- `CHECK (method IN ('GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'))`
- `CHECK (status BETWEEN 100 AND 599)`
- `INDEX (org_id, at DESC)`

### `vendor_bindings`

Owner: **F2** (`packages/db`). Design: 8, 7.2, 7.4; contracts `BindingSchema`. Access: Platform only (`voice_platform_table`).

One row per dependency: its adapters in order, their levels, and the active one (7.2). F5's `adapterFor` reads it with a 5-second cache; W1-FAIL switches it.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `dependency` | `text` | no |  | Primary key: one of contracts `DEPENDENCIES`. |
| `adapter_order` | `text[]` | no |  | Adapter IDs in priority order (`Binding.order`; `order` is a reserved word). |
| `levels` | `jsonb` | no |  | Each adapter's level, `coded`, `ready` or `live`, exactly the adapters in `adapter_order` (7.4). |
| `mode` | `text` | no |  | `auto` or `manual`. |
| `active` | `text` | no |  | The one `live` adapter new work uses. |
| `switched_at` | `timestamptz` | yes |  |  |
| `switched_by` | `text` | yes |  | A kit user ID, or `auto`. |
| `reason` | `text` | yes |  |  |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (dependency)`
- `CHECK (dependency IN ('voice.inbound', 'voice.outbound', 'carrier', 'carrier.numbers', 'outbound.routes', 'email', 'llm.jobs', 'embeddings', 'search.index', 'storage', 'payments', 'document.extraction'))`
- `CHECK (mode IN ('auto', 'manual'))`
- `CHECK (dependency NOT IN ('carrier.numbers', 'payments') OR mode = 'manual')`
- `CHECK (cardinality(adapter_order) >= 1 AND active = ANY (adapter_order))`
- `CHECK (jsonb_typeof(levels) = 'object' AND levels ->> active = 'live')`

### `vendor_health`

Owner: **F2** (`packages/db`). Design: 8, 7.3, 13.4; contracts `HealthSample`. Access: Platform only (`voice_platform_table`), append-only for `voice_app`.

One adapter call's outcome or probe result (`HealthRecorder.record`), keyed by adapter and account: the platform's default, or one organization's own credential (7.3 "breakers per account"). W1-FAIL computes the breakers from it and keeps any state of its own in its own table. `org_id` names the account's organization, but only the platform reads these rows.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `bigint` | no |  | Primary key, generated. |
| `dependency` | `text` | no |  |  |
| `adapter` | `text` | no |  |  |
| `account_kind` | `text` | no |  | `default` or `org` (`HealthAccount`). |
| `org_id` | `text` | yes |  | Set with `account_kind` `org`. |
| `credential_id` | `text` | yes |  | Set with `account_kind` `org`. |
| `ok` | `bool` | no |  |  |
| `failure_kind` | `text` | yes |  | The `VendorFailureKind`, exactly when not `ok`. |
| `latency_ms` | `int` | no |  |  |
| `probe` | `bool` | no | `false` | A synthetic probe or API check (13.4). |
| `at` | `timestamptz` | no |  |  |

Keys and constraints:

- `PRIMARY KEY (id) GENERATED ALWAYS AS IDENTITY`
- `CHECK ((account_kind = 'default' AND org_id IS NULL AND credential_id IS NULL) OR (account_kind = 'org' AND org_id IS NOT NULL AND credential_id IS NOT NULL))`
- `CHECK (ok = (failure_kind IS NULL))`
- `CHECK (failure_kind IN ('unavailable', 'timeout', 'quota', 'rate_limited', 'auth', 'invalid_request', 'not_found'))`
- `CHECK (latency_ms >= 0)`
- `INDEX (dependency, adapter, account_kind, credential_id, at DESC)`
- `INDEX (at)`

### `deletions`

Owner: **F2** (`packages/db`). Design: 8, 7.7 "Deletion"; contracts `DeletionRecordSchema`. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

The evidence of a verified deletion: a knowledge document, or a whole organization when its retention ends. IDs only, never a title or a file name; each row is also written to the deletion log outside the database (7.7). Written by W1-KNOW and W1-API: `voice_app` may insert and update a record, never delete one. No foreign key to `orgs`, so an organization's purge record outlives it.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `del_…` (core `newId`). The `deletion_id` returned with the 202. |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `subject` | `text` | no |  | `knowledge_document` or `org`. |
| `subject_id` | `text` | no |  | The document's ID, or the organization's own ID. |
| `actor` | `text` | no |  | The kit user who asked, or `system` for a retention purge. |
| `status` | `text` | no | `'running'` | `running`, `verified` or `failed`. |
| `requested_at` | `timestamptz` | no | `now()` |  |
| `verified_at` | `timestamptz` | yes |  | Set exactly when `verified`. |
| `stores` | `jsonb` | no | `'[]'` | Each store's counts and verification time (`DeletionStoreRecordSchema[]`). |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `CHECK (subject IN ('knowledge_document', 'org'))`
- `CHECK (subject <> 'org' OR subject_id = org_id)`
- `CHECK (status IN ('running', 'verified', 'failed'))`
- `CHECK ((status = 'verified') = (verified_at IS NOT NULL))`
- `CHECK (jsonb_typeof(stores) = 'array')`
- `INDEX (org_id, requested_at DESC)`

### `voice_migrations`

Owner: **F2** (`packages/db`). Design: 20.5 F2 "the migration runner". Access: Platform only (`voice_platform_table`).

Which migration files have run, with each file's checksum, so an edited or deleted migration stops the runner (migrations.ts). Created by the runner itself; no role but the migrating user reads it.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `name` | `text` | no |  | Primary key: the file name, `<timestamp>_<package>_<what>.sql`. |
| `package` | `text` | no |  | The package's short name. |
| `checksum` | `text` | no |  | SHA-256 of the file, hex. |
| `applied_at` | `timestamptz` | no | `now()` |  |

Keys and constraints:

- `PRIMARY KEY (name)`

### `credentials`

Owner: **W1-CRED** (`packages/credentials`). Design: 8, 7.5, 12; contracts Q5, Q11. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

An organization's own key at a vendor, envelope-encrypted per row (12). One row per version: a superseded version stays readable until every call and leg that started on it is final (contracts Q5). The operator's defaults are environment variables (`env:<vendor>`), never rows.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `cred_…` (core `newId`). The same for every version. |
| `version` | `int` | no |  | From 1; a new version on each save. |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `vendor` | `text` | no |  | The vendor, such as `openai` or `twilio`. |
| `public_fields` | `jsonb` | no | `'{}'` | What may be shown, such as an account SID. |
| `secret_ciphertext` | `bytea` | no |  | The secret, encrypted with the data key. |
| `wrapped_data_key` | `bytea` | no |  | The data key, wrapped by the key wrapper (7.5). |
| `key_ref` | `text` | no |  | Which wrapping key wrapped it. |
| `webhook_secret_ciphertext` | `bytea` | yes |  | The vendor webhook secret, encrypted; null until the owner pastes it (contracts Q2, Q5). |
| `route_token` | `text` | no |  | The token in webhook paths that names this credential (10.1). |
| `status` | `text` | no | `'unverified'` | `unverified`, `valid` or `invalid`. |
| `validated_at` | `timestamptz` | yes |  |  |
| `superseded_at` | `timestamptz` | yes |  | Set when a newer version is saved. |
| `removed_at` | `timestamptz` | yes |  | Set on every version by `DELETE /v1/credentials/{vendor}`. |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (id, version)`
- `UNIQUE (org_id, vendor) WHERE superseded_at IS NULL AND removed_at IS NULL`
- `UNIQUE (route_token)`
- `CHECK (status IN ('unverified', 'valid', 'invalid'))`

### `org_facts`

Owner: **W1-KNOW** (`packages/knowledge`). Design: 8, 4.3. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

Hours, closures, services and FAQs, as structured facts the session and the tools read.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `fact_…` (core `newId`). A service fact's ID is the service ID the tools use. |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `kind` | `text` | no |  | `hours`, `closure`, `service` or `faq`. |
| `payload` | `jsonb` | no |  | The fact, in the shape of its kind. |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (org_id, id)`
- `CHECK (kind IN ('hours', 'closure', 'service', 'faq'))`

### `kb_docs`

Owner: **W1-KNOW** (`packages/knowledge`). Design: 8, 7.7; contracts documents.ts. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

A knowledge document. After a verified purge it stays as a tombstone with IDs only: `title`, `file_prefix`, `error` and `warnings` are cleared and `purged_at` is set (7.7).

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `doc_…` (core `newId`). |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `upload_id` | `text` | no |  | The upload it was made from. |
| `title` | `text` | yes |  | Null after the purge. |
| `type` | `text` | no |  | The checked file type: `pdf`, `docx`, `txt` or `md`. |
| `file_prefix` | `text` | yes |  | The upload's folder, `orgs/{org}/files/{upload}/` (`uploadFolder`); null after the purge. |
| `status` | `text` | no | `'queued'` | `queued`, `processing`, `ready`, `failed` or `deleting` (`DOC_STATUSES`). |
| `stage` | `text` | yes |  | `extracting`, `chunking`, `embedding` or `indexing` while `processing`. |
| `progress` | `int` | yes |  | 0 to 100, or null until the total is known. |
| `attempts` | `int` | no | `0` |  |
| `error` | `jsonb` | yes |  | The last error (`DocErrorSchema`). |
| `warnings` | `jsonb` | no | `'[]'` |  |
| `page_count` | `int` | yes |  |  |
| `ocr_page_count` | `int` | yes |  |  |
| `chunk_count` | `int` | yes |  |  |
| `purged_at` | `timestamptz` | yes |  | Set when the purge is verified. |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (org_id, id)`
- `CHECK (status IN ('queued', 'processing', 'ready', 'failed', 'deleting'))`
- `CHECK (progress BETWEEN 0 AND 100)`

### `kb_chunks`

Owner: **W1-KNOW** (`packages/knowledge`). Design: 8, 7.6, 7.7. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

With `kb_docs`, the system of record for every search index (7.6). Tighter autovacuum settings (7.7).

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `chk_…` (core `newId`). |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `doc_id` | `text` | no |  |  |
| `seq` | `int` | no |  | Order within the document. |
| `text` | `text` | no |  |  |
| `tsv` | `tsvector` | no |  | Full-text vector, by the chunk's language. |
| `token_count` | `int` | no |  |  |
| `language` | `text` | no |  | `en` or `fr` (`DocumentLangSchema`). |
| `page` | `int` | yes |  |  |
| `source` | `text` | no |  | `text_layer` or `ocr`. |
| `ocr_confidence` | `int` | yes |  | 0 to 100, for OCR text. |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (org_id, id)`
- `FOREIGN KEY (org_id, doc_id) REFERENCES kb_docs (org_id, id)`
- `GIN INDEX (tsv)`

### `kb_vectors`

Owner: **W1-KNOW** (`packages/knowledge`). Design: 8, 7.6. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

One 1024-dimension vector per chunk and embedding model; one partial HNSW index per active fingerprint (7.6).

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `chunk_id` | `text` | no |  |  |
| `fingerprint` | `text` | no |  | The embedding model fingerprint. |
| `embedding` | `vector(1024)` | no |  | `EMBEDDING_DIMENSIONS`. |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |

Keys and constraints:

- `PRIMARY KEY (chunk_id, fingerprint)`
- `FOREIGN KEY (org_id, chunk_id) REFERENCES kb_chunks (org_id, id)`

### `kb_index_state`

Owner: **W1-KNOW** (`packages/knowledge`). Design: 8, 7.6 "Generations". Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

Each organization's index spaces by adapter and generation.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `adapter` | `text` | no |  |  |
| `generation` | `int` | no |  |  |
| `fingerprint` | `text` | no |  |  |
| `status` | `text` | no |  | `building`, `active` or `retired`. |
| `chunk_count` | `int` | no | `0` |  |
| `verified_at` | `timestamptz` | yes |  |  |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (org_id, adapter, generation)`
- `CHECK (status IN ('building', 'active', 'retired'))`

### `kb_index_outbox`

Owner: **W1-KNOW** (`packages/knowledge`). Design: 8, 7.6 "Writes". Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

Writes for the external index, in the transaction of the chunk change; applied and coalesced per document by a job.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `bigint` | no |  | Primary key, generated: the backfill mark (7.6). |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `generation` | `int` | no |  |  |
| `operation` | `text` | no |  | `upsert`, `remove` or `drop_space`. |
| `chunk_id` | `text` | yes |  |  |
| `doc_id` | `text` | yes |  |  |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `applied_at` | `timestamptz` | yes |  |  |

Keys and constraints:

- `PRIMARY KEY (id) GENERATED ALWAYS AS IDENTITY`
- `CHECK (operation IN ('upsert', 'remove', 'drop_space'))`
- `INDEX (created_at) WHERE applied_at IS NULL`

### `uploads`

Owner: **W1-UPL** (`packages/uploads`). Design: 8, 10.9 "Signed uploads"; contracts uploads.ts. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

A signed upload, from the PUT URL to its attachment. Deleted when released (contracts uploads.ts).

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `upl_…` (core `newId`). |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `kind` | `text` | no |  | `knowledge_document` or `greeting`. |
| `file_name` | `text` | no |  | As declared; gone with the row. |
| `declared_type` | `text` | no |  |  |
| `declared_size_bytes` | `bigint` | no |  | The size `POST /v1/uploads` was given, shown until `/complete` reads the real one (packages/uploads QUESTIONS.md Q2). |
| `checked_type` | `text` | yes |  | What the bytes showed at `/complete`. |
| `size_bytes` | `bigint` | yes |  | The real size read at `/complete`. |
| `staging_key` | `text` | no |  | `staging/{org}/{upload}`. |
| `final_key` | `text` | yes |  | `orgs/{org}/files/{upload}/original`. |
| `storage_id` | `text` | no |  | The object store that signed the PUT URL and holds the staging object and the final copy, so `/complete` and the cleanup reach it after a failover (packages/uploads QUESTIONS.md Q3). |
| `status` | `text` | no | `'pending'` | `pending`, `ready`, `rejected` or `attached`. |
| `expires_at` | `timestamptz` | no |  | 24 hours after creation unless attached. |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (org_id, id)`
- `CHECK (kind IN ('knowledge_document', 'greeting'))`
- `CHECK (status IN ('pending', 'ready', 'rejected', 'attached'))`

### `appointments`

Owner: **W1-APPT** (`packages/appointments`). Design: 8, 10.3, IN-3. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

A booking. A withheld caller books under the number they give (review item 26).

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `appt_…` (core `newId`). |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `contact_id` | `text` | no |  |  |
| `service_id` | `text` | no |  | The service fact. |
| `staff_id` | `text` | yes |  |  |
| `starts_at` | `timestamptz` | no |  |  |
| `ends_at` | `timestamptz` | no |  |  |
| `status` | `text` | no |  | `requested`, `booked`, `confirmed` or `cancelled` (`AppointmentStatusSchema`). |
| `reminder_call` | `bool` | no | `false` |  |
| `call_id` | `text` | yes |  | The call it was booked on. |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (org_id, id)`
- `FOREIGN KEY (org_id, contact_id) REFERENCES contacts (org_id, id)`
- `FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE SET NULL (call_id)`
- `CHECK (status IN ('requested', 'booked', 'confirmed', 'cancelled'))`

### `availability_rules`

Owner: **W1-APPT** (`packages/appointments`). Design: 8, IN-3. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

Weekly opening rules from which findOpenings builds slots, in the organization's time zone.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `avr_…` (core `newId`). |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `service_id` | `text` | yes |  |  |
| `staff_id` | `text` | yes |  |  |
| `weekday` | `int` | no |  | 0 (Sunday) to 6. |
| `start_time` | `time` | no |  |  |
| `end_time` | `time` | no |  |  |
| `valid_from` | `date` | yes |  |  |
| `valid_to` | `date` | yes |  |  |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `CHECK (weekday BETWEEN 0 AND 6 AND start_time < end_time)`

### `messages`

Owner: **W1-APPT** (`packages/appointments`). Design: 8, IN-2; contracts messages.ts. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

A message taken on a call or imported from a safety-net voicemail.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `msg_…` (core `newId`). |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `call_id` | `text` | yes |  |  |
| `contact_id` | `text` | yes |  |  |
| `from_number` | `text` | yes |  |  |
| `name` | `text` | yes |  |  |
| `callback_number` | `text` | yes |  |  |
| `body` | `text` | no |  |  |
| `urgent` | `bool` | no | `false` |  |
| `callback` | `text` | no |  | What the caller asked for (`MessageCallback`). |
| `callback_task_id` | `text` | yes |  |  |
| `handled_at` | `timestamptz` | yes |  |  |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (org_id, id)`
- `FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE SET NULL (call_id)`

### `contact_pins`

Owner: **W1-APPT** (`packages/appointments`). Design: IN-5; contracts Q239 (`CallerPinSchema`, `CALLER_VERIFICATION`). Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

A contact's keypad PIN and its lock, counted over all calls (the lock can't live in a call's state). Only staff setting a new PIN unlock it.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `contact_id` | `text` | no |  | Primary key. |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `pin_hash` | `text` | no |  | A slow hash of the PIN, never the digits. |
| `wrong_entries` | `int` | no | `0` | Wrong entries in a row; the right PIN clears it. |
| `locked_at` | `timestamptz` | yes |  | Set at `PIN_LOCK_AFTER_WRONG_ENTRIES`. |
| `set_by` | `text` | no |  | The kit user who set it. |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (contact_id)`
- `FOREIGN KEY (org_id, contact_id) REFERENCES contacts (org_id, id)`
- `CHECK (wrong_entries >= 0)`

### `contact_text_codes`

Owner: **W1-APPT** (`packages/appointments`). Design: IN-5; contracts Q239 (`TEXT_CODES_PER_CONTACT`, `TEXT_CODES_WINDOW_MS`). Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`), append-only for `voice_app`.

When each code was texted to a contact, to cap codes over all calls in 24 hours. The code itself stays in the call's state.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `bigint` | no |  | Primary key, generated. |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `contact_id` | `text` | no |  |  |
| `call_id` | `text` | no |  |  |
| `sent_at` | `timestamptz` | no | `now()` |  |

Keys and constraints:

- `PRIMARY KEY (id) GENERATED ALWAYS AS IDENTITY`
- `FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE CASCADE`
- `INDEX (contact_id, sent_at)`

### `appointment_change_requests`

Owner: **W1-APPT** (`packages/appointments`). Design: 10.3, 10.4; contracts Q241 (`AppointmentChangeRequest`). Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`), append-only for `voice_app`.

A change the organization makes itself, stored where the API can read it (`change_requests` on `GET /v1/appointments/{id}`; Yuri, review item 21).

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `acr_…` (core `newId`). |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `appointment_id` | `text` | no |  |  |
| `action` | `text` | no |  | `cancel`, `reschedule` or `confirm` (`ChangeAppointmentInput.action`). |
| `slot_id` | `text` | yes |  | The slot asked for, on a reschedule. |
| `call_id` | `text` | no |  |  |
| `requested_at` | `timestamptz` | no | `now()` |  |

Keys and constraints:

- `PRIMARY KEY (id)`
- `FOREIGN KEY (org_id, appointment_id) REFERENCES appointments (org_id, id)`
- `FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE CASCADE`
- `INDEX (appointment_id, requested_at)`

### `call_tasks`

Owner: **W2-TASK** (`packages/outbound/tasks`). Design: 8, 9.2, 11.2; contracts `CallTask`. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

An outbound call to make, with its retries; every outbound call runs for one (L-5).

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `task_…` (core `newId`). |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `contact_id` | `text` | no |  |  |
| `phone` | `text` | no |  | E.164 to call. |
| `purpose` | `text` | no |  | `OutboundPurposeSchema`. |
| `goal` | `text` | no |  |  |
| `subject_ref` | `jsonb` | yes |  | What the call is about (`CallTaskSubject`). |
| `campaign_id` | `text` | yes |  |  |
| `not_before` | `timestamptz` | no |  | The window's start. |
| `not_after` | `timestamptz` | yes |  | The window's end. |
| `allow_transfer` | `bool` | no | `false` |  |
| `status` | `text` | no |  | `CallTaskStatusSchema`. |
| `attempts` | `int` | no | `0` |  |
| `route_failures` | `int` | no | `0` | Attempts skipped because every route failed (contracts Q232). |
| `next_attempt_at` | `timestamptz` | yes |  |  |
| `last_attempt_at` | `timestamptz` | yes |  |  |
| `last_reason` | `text` | yes |  |  |
| `last_call_id` | `text` | yes |  |  |
| `outcome` | `text` | yes |  |  |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (org_id, id)`
- `FOREIGN KEY (org_id, contact_id) REFERENCES contacts (org_id, id)`
- `CHECK (attempts >= 0 AND route_failures >= 0)`
- `INDEX (next_attempt_at) WHERE status = 'scheduled'`

### `consents`

Owner: **W2-CONS** (`packages/outbound/consent`). Design: 8, 11.1, L-1, L-6; contracts Q233. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`), append-only for `voice_app`.

Every grant and withdrawal, append-only, as the proof of consent (L-1). Kept while in use plus 3 years (12).

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `cns_…` (core `newId`). |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `e164` | `text` | no |  |  |
| `channel` | `text` | no |  |  |
| `purpose` | `text` | no |  | `ConsentPurposeSchema`. |
| `status` | `text` | no |  | `granted` or `withdrawn`. |
| `source_kind` | `text` | no |  | `call`, `message`, `api` or `import`. |
| `source_ref` | `text` | no |  |  |
| `wording` | `text` | yes |  |  |
| `in_writing` | `bool` | no | `false` | Given in writing; never true for a call (contracts Q233). |
| `at` | `timestamptz` | no | `now()` |  |

Keys and constraints:

- `CHECK (source_kind <> 'call' OR NOT in_writing)`
- `INDEX (org_id, e164, channel, at DESC)`

### `do_not_call`

Owner: **W2-CONS** (`packages/outbound/consent`). Design: 8, L-2, 12. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

Numbers never to call, by HMAC only, with no link to contacts so it survives their deletion. Kept 1 year for every number (Yuri, review item 42).

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `e164_hmac` | `bytea` | no |  | HMAC-SHA-256 of the number with a secret key. |
| `source` | `text` | no |  |  |
| `at` | `timestamptz` | no | `now()` |  |
| `expires_at` | `timestamptz` | no |  |  |

Keys and constraints:

- `PRIMARY KEY (org_id, e164_hmac)`

### `dncl_scrubs`

Owner: **W2-CONS** (`packages/outbound/consent`). Design: 8, L-2. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

National do-not-call list checks, by HMAC.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `e164_hmac` | `bytea` | no |  |  |
| `checked_at` | `timestamptz` | no |  |  |
| `result` | `text` | no |  |  |

Keys and constraints:

- `PRIMARY KEY (org_id, e164_hmac, checked_at)`

### `campaigns`

Owner: **W5-CAMP** (`packages/campaigns`). Design: 8, 11.1. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

A batch of call tasks with one purpose and its pacing.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `cmp_…` (core `newId`). |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `name` | `text` | no |  |  |
| `purpose` | `text` | no |  |  |
| `consent_basis` | `text` | no |  |  |
| `selling` | `bool` | no |  |  |
| `pacing` | `jsonb` | no | `'{}'` |  |
| `source` | `text` | no |  |  |
| `status` | `text` | no |  |  |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (org_id, id)`

### `billing_accounts`

Owner: **W1-LIM** (`packages/billing-limits`). Design: 8, 14.5, 14.7; contracts Q196, Q235. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

An organization's plan state; used from phase 1 for managed plans.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `org_id` | `text` | no |  | Primary key. References `orgs`. |
| `state` | `text` | no |  | `BillingAccountState`. |
| `provider` | `text` | yes |  |  |
| `provider_customer_id` | `text` | yes |  |  |
| `provider_subscription_id` | `text` | yes |  |  |
| `price_id` | `text` | yes |  | With its version. |
| `currency` | `text` | no |  |  |
| `cycle_start` | `timestamptz` | no |  |  |
| `cycle_end` | `timestamptz` | no |  |  |
| `cap_minor` | `bigint` | yes |  | The overage cap, in minor units. |
| `managed_allowances` | `jsonb` | yes |  | A managed account's allowances, set by the operator. |
| `call_limit_seconds` | `int` | yes |  | A managed account's call limit (review item 47; contracts Q196). |
| `paid_until` | `timestamptz` | yes |  | The end of the paid period of a canceled account; null in every other state (contracts Q235). |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (org_id)`
- `CHECK (state = 'canceled' OR paid_until IS NULL)`

### `billing_periods`

Owner: **W1-LIM** (`packages/billing-limits`). Design: 8, 14.7. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

Each allowance cycle's allowance and counters.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `cycle_start` | `timestamptz` | no |  |  |
| `cycle_end` | `timestamptz` | no |  |  |
| `included_seconds` | `bigint` | no |  |  |
| `used_seconds` | `bigint` | no | `0` |  |
| `outbound_seconds` | `bigint` | no | `0` |  |
| `own_key_seconds` | `bigint` | no | `0` |  |
| `segments` | `bigint` | no | `0` |  |
| `transfers` | `bigint` | no | `0` |  |
| `reserved_seconds` | `bigint` | no | `0` |  |
| `overage_minor` | `bigint` | no | `0` |  |
| `currency` | `text` | no |  |  |
| `inbound_blocked` | `bool` | no | `false` |  |
| `outbound_blocked` | `bool` | no | `false` |  |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (org_id, cycle_start)`

### `billing_plans`

Owner: **W4-CAT** (`packages/billing/catalog`). Design: 14.7, 14.3; contracts `CatalogPlanSchema`, Q196. Access: Platform only (`voice_platform_table`).

The catalog's plans. Retired, never deleted.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `key` | `text` | no |  | Primary key, such as `starter`. |
| `name` | `text` | no |  |  |
| `managed` | `bool` | no |  |  |
| `call_limit_seconds` | `int` | yes |  | Null exactly on a managed plan. |
| `definition` | `jsonb` | no |  | The plan as in `catalog.json`. |
| `retired_at` | `timestamptz` | yes |  |  |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |

Keys and constraints:

- `PRIMARY KEY (key)`
- `CHECK (managed = (call_limit_seconds IS NULL))`

### `billing_prices`

Owner: **W4-CAT** (`packages/billing/catalog`). Design: 14.7. Access: Platform only (`voice_platform_table`).

Versioned prices. Retired, never deleted.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  |  |
| `plan_key` | `text` | no |  |  |
| `interval` | `text` | no |  | `month` or `year`. |
| `currency` | `text` | no |  |  |
| `amount_minor` | `bigint` | no |  |  |
| `version` | `int` | no |  |  |
| `provider_product_ids` | `jsonb` | no | `'{}'` | Per provider. |
| `retired_at` | `timestamptz` | yes |  |  |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (plan_key, interval, currency, version)`

### `billing_runs`

Owner: **W4-CAT** (`packages/billing/catalog`). Design: 14.7. Access: Platform only (`voice_platform_table`).

Each catalog plan, apply and verify, with the file's hash and the result.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `brun_…` (core `newId`). |
| `kind` | `text` | no |  | `plan`, `apply` or `verify`. |
| `catalog_hash` | `text` | no |  |  |
| `result` | `jsonb` | yes |  |  |
| `actor` | `text` | no |  |  |
| `started_at` | `timestamptz` | no | `now()` |  |
| `finished_at` | `timestamptz` | yes |  |  |

Keys and constraints:

- `PRIMARY KEY (id)`

### `billing_ledger`

Owner: **W4-RATE** (`packages/billing/rating`). Design: 14.7, 14.4. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`), append-only for `voice_app`.

Rated charges. Kept 7 years (12).

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `bigint` | no |  | Primary key, generated. |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `cycle_start` | `timestamptz` | no |  |  |
| `kind` | `text` | no |  |  |
| `quantity` | `bigint` | no |  |  |
| `unit_price_minor` | `bigint` | no |  |  |
| `amount_minor` | `bigint` | no |  |  |
| `currency` | `text` | no |  |  |
| `source_key` | `text` | no |  | Unique: rating the same source twice adds nothing. |
| `call_id` | `text` | yes |  |  |
| `reported_at` | `timestamptz` | yes |  |  |
| `provider_reference` | `text` | yes |  |  |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |

Keys and constraints:

- `PRIMARY KEY (id) GENERATED ALWAYS AS IDENTITY`
- `UNIQUE (source_key)`

### `cost_ledger`

Owner: **W4-RATE** (`packages/billing/rating`). Design: 14.7. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`), append-only for `voice_app`.

Our cost per call and vendor, for margins.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `bigint` | no |  | Primary key, generated. |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `call_id` | `text` | yes |  |  |
| `vendor` | `text` | no |  |  |
| `kind` | `text` | no |  |  |
| `quantity` | `bigint` | no |  |  |
| `cost_minor` | `bigint` | no |  |  |
| `currency` | `text` | no |  |  |
| `at` | `timestamptz` | no | `now()` |  |

Keys and constraints:

- `PRIMARY KEY (id) GENERATED ALWAYS AS IDENTITY`

### `billing_checkouts`

Owner: **W4-BAPI** (`packages/billing/api`). Design: 14.7, 14.9. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

Each checkout or plan change requested, its state and who asked.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `chko_…` (core `newId`). |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `kind` | `text` | no |  | `checkout` or `plan_change`. |
| `price_id` | `text` | no |  |  |
| `provider` | `text` | no |  |  |
| `provider_reference` | `text` | yes |  |  |
| `state` | `text` | no |  |  |
| `requested_by` | `text` | no |  | The kit user. |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (id)`

### `billing_provider_events`

Owner: **W4-BAPI** (`packages/billing/api`). Design: 14.7. Access: Platform only (`voice_platform_table`).

Each provider webhook event, stored once.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `provider` | `text` | no |  |  |
| `event_id` | `text` | no |  |  |
| `type` | `text` | no |  |  |
| `org_id` | `text` | yes |  | When the event names one. |
| `payload` | `jsonb` | no |  |  |
| `received_at` | `timestamptz` | no | `now()` |  |
| `processed_at` | `timestamptz` | yes |  |  |

Keys and constraints:

- `PRIMARY KEY (provider, event_id)`

### `billing_invoices`

Owner: **W4-BAPI** (`packages/billing/api`). Design: 14.7. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

A mirror of the provider's invoices. Kept 7 years (12).

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  |  |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `provider` | `text` | no |  |  |
| `provider_invoice_id` | `text` | no |  |  |
| `amount_minor` | `bigint` | no |  |  |
| `tax_minor` | `bigint` | no |  |  |
| `currency` | `text` | no |  |  |
| `status` | `text` | no |  |  |
| `url` | `text` | yes |  |  |
| `issued_at` | `timestamptz` | no |  |  |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (provider, provider_invoice_id)`

### `webhook_endpoints`

Owner: **W1-EVT** (`packages/events`). Design: 8, 10.5. Access: Organization, or the operator's when `org_id` is null (`voice_org_table`).

Where outgoing webhooks go; `org_id` null for the operator's own endpoints.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `whe_…` (core `newId`). |
| `org_id` | `text` | yes |  | The kit's organization ID (6.4), or null for the operator's own rows. References `orgs`. |
| `url` | `text` | no |  |  |
| `secret_ciphertext` | `bytea` | no |  | The Standard Webhooks signing secret, encrypted. |
| `secret_last4` | `text` | no |  | The secret's last 4 characters, which listing shows without unwrapping it (catalog `secret_last4`; packages/events QUESTIONS.md Q4). |
| `event_types` | `text[]` | no |  |  |
| `enabled` | `bool` | no | `true` |  |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (id)`

### `webhook_deliveries`

Owner: **W1-EVT** (`packages/events`). Design: 8, 10.5. Access: Organization, or the operator's when `org_id` is null (`voice_org_table`).

Each delivery holds its own payload copy and is retried for 72 hours (`EVENT_DELIVERY.WEBHOOK_RETRY_WINDOW_MS`).

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `whd_…` (core `newId`). |
| `org_id` | `text` | yes |  | The kit's organization ID (6.4), or null for the operator's own rows. References `orgs`. |
| `endpoint_id` | `text` | no |  |  |
| `event_id` | `bigint` | no |  | The `events` row (`webhook-id`). |
| `payload` | `jsonb` | no |  | Its own copy: `events` keeps 24 hours. |
| `status` | `text` | no |  | `pending`, `delivered` or `failed`. |
| `attempts` | `int` | no | `0` |  |
| `next_attempt_at` | `timestamptz` | yes |  |  |
| `retry_until` | `timestamptz` | no |  | When retrying stops: 72 hours after the delivery was queued, or after a replay (`EVENT_DELIVERY.WEBHOOK_RETRY_WINDOW_MS`; packages/events QUESTIONS.md Q6). |
| `last_status` | `int` | yes |  |  |
| `delivered_at` | `timestamptz` | yes |  |  |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (endpoint_id, event_id)`

### `safety_net_voicemails`

Owner: **W1-SAFE** (`packages/safety-net`). Design: 8, 9.1, IN-10. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

Voicemails the carrier safety net recorded, imported as messages.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `vm_…` (core `newId`). |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `phone_number_id` | `text` | no |  |  |
| `from_number` | `text` | yes |  |  |
| `carrier` | `text` | no |  |  |
| `carrier_call_id` | `text` | no |  |  |
| `recording_key` | `text` | yes |  |  |
| `duration_seconds` | `int` | yes |  |  |
| `received_at` | `timestamptz` | no |  |  |
| `message_id` | `text` | yes |  | The message created on import. |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (carrier, carrier_call_id)`

### `pgboss.*`

Owner: **F5** (`packages/jobs`). Design: 8, 4.4. Access: The library's own schema.

pg-boss's own tables, in its own schema, created and migrated by pg-boss. A job's data carries IDs only; work that touches an organization opens `withOrg` inside the job.
