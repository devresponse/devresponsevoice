# Schema spec

<!-- Generated from packages/db/src/spec/tables.ts by `bun run spec:schema` in packages/db. Edit that file, not this one. -->

Every table of design sections 8 and 14.7 (54 entries), the tables the merged contracts add, the tables owner packages added of their own (each note names the question that records why), and the migration runner's own table: its owner, who may read it, and every column (design 20.5 F2). F2 creates the shared tables in `packages/db/migrations`; every other table is created by its owner package, in its own `migrations/` folder, as written here. Column names the design doesn't give are proposals (`packages/db/QUESTIONS.md`), which the owner may settle with the integrator.

Conventions: IDs are text, made by `newId` in `@devresponse/voice-core` (`con_…`), and organizations keep the kit's IDs. Times are `timestamptz`. Money is integer minor units with its currency. Codes are text with a `CHECK`. A child references its parent on `(org_id, parent_id)`, so a row never points into another organization. Organization tables call `voice_org_table` in their migration, platform tables `voice_platform_table` (`packages/db/README.md`, "Row-level security").

Owners: F2, W1-CRED, W1-FAIL, W1-API, W1-KNOW, W1-UPL, W1-APPT, W1-RUN, W1-OPS, W2-TASK, W2-CHAT, W2-CONS, W5-CAMP, W1-LIM, W4-CAT, W4-RATE, W4-BAPI, W1-EVT, W1-SAFE, F5.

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
| [`dead_mans_switches`](#dead_mans_switches) | F2 | platform |
| [`volume_reports`](#volume_reports) | F2 | platform |
| [`credentials`](#credentials) | W1-CRED | org |
| [`termination_credentials`](#termination_credentials) | W1-CRED | platform |
| [`failover_breakers`](#failover_breakers) | W1-FAIL | platform |
| [`org_api_copies`](#org_api_copies) | W1-API | platform |
| [`org_facts`](#org_facts) | W1-KNOW | org |
| [`kb_docs`](#kb_docs) | W1-KNOW | org |
| [`kb_chunks`](#kb_chunks) | W1-KNOW | org |
| [`kb_vectors`](#kb_vectors) | W1-KNOW | org |
| [`kb_index_state`](#kb_index_state) | W1-KNOW | org |
| [`kb_index_outbox`](#kb_index_outbox) | W1-KNOW | org |
| [`kb_drift_state`](#kb_drift_state) | W1-KNOW | org |
| [`kb_unanswered_questions`](#kb_unanswered_questions) | W1-KNOW | org |
| [`uploads`](#uploads) | W1-UPL | org |
| [`staff`](#staff) | W1-APPT | org |
| [`appointments`](#appointments) | W1-APPT | org |
| [`availability_rules`](#availability_rules) | W1-APPT | org |
| [`messages`](#messages) | W1-APPT | org |
| [`contact_pins`](#contact_pins) | W1-APPT | org |
| [`contact_text_codes`](#contact_text_codes) | W1-APPT | org |
| [`appointment_change_requests`](#appointment_change_requests) | W1-APPT | org |
| [`appointment_tool_changes`](#appointment_tool_changes) | W1-APPT | org |
| [`call_verifications`](#call_verifications) | W1-APPT | org |
| [`call_verified_contacts`](#call_verified_contacts) | W1-APPT | org |
| [`call_staff_emails`](#call_staff_emails) | W1-APPT | org |
| [`call_engine_events`](#call_engine_events) | W1-RUN | org |
| [`observability_metric_points`](#observability_metric_points) | W1-OPS | platform |
| [`observability_evaluator`](#observability_evaluator) | W1-OPS | platform |
| [`observability_alerts`](#observability_alerts) | W1-OPS | platform |
| [`observability_probes`](#observability_probes) | W1-OPS | platform |
| [`call_tasks`](#call_tasks) | W2-TASK | org |
| [`chat_widgets`](#chat_widgets) | W2-CHAT | org |
| [`chat_channels`](#chat_channels) | W2-CHAT | org |
| [`chat_conversations`](#chat_conversations) | W2-CHAT | org |
| [`chat_messages`](#chat_messages) | W2-CHAT | org |
| [`chat_usage`](#chat_usage) | W2-CHAT | org |
| [`chat_org_settings`](#chat_org_settings) | W2-CHAT | org |
| [`chat_platform_settings`](#chat_platform_settings) | W2-CHAT | platform |
| [`chat_platform_usage`](#chat_platform_usage) | W2-CHAT | platform |
| [`consents`](#consents) | W2-CONS | org |
| [`do_not_call`](#do_not_call) | W2-CONS | org |
| [`dncl_scrubs`](#dncl_scrubs) | W2-CONS | org |
| [`campaigns`](#campaigns) | W5-CAMP | org |
| [`billing_accounts`](#billing_accounts) | W1-LIM | org |
| [`billing_periods`](#billing_periods) | W1-LIM | org |
| [`billing_live_calls`](#billing_live_calls) | W1-LIM | org |
| [`billing_counted_calls`](#billing_counted_calls) | W1-LIM | org |
| [`billing_text_counts`](#billing_text_counts) | W1-LIM | org |
| [`billing_alerts`](#billing_alerts) | W1-LIM | org |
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
| [`safety_net_accounts`](#safety_net_accounts) | W1-SAFE | platform |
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
- `CHECK (length(id) BETWEEN 1 AND 128)`
- `CHECK (recording_retention_days > 0)`
- `CHECK (transcript_retention_days > 0)`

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
- `CHECK (jsonb_typeof(transfer_targets) = 'array')`
- `CHECK (jsonb_typeof(voices) = 'object')`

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
- `CHECK (jsonb_typeof(origination) = 'array')`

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
| `email` | `text` | yes |  | Unique within the organization, whatever its capitals. |
| `timezone` | `text` | yes |  | Their zone when known; outbound calling windows use it before the organization's (L-3). |
| `locale` | `text` | yes |  | BCP 47 tag of the language they speak. |
| `blocked_at` | `timestamptz` | yes |  | When staff blocked them: their calls are refused (IN-7). |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (org_id, id)`
- `UNIQUE (org_id, e164) WHERE e164 IS NOT NULL`
- `UNIQUE INDEX (org_id, lower(email)) WHERE email IS NOT NULL`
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
| `contact_id` | `text` | yes |  | The contact whose number called or was called, for the inbox. A caller ID proves nobody: `call_verified_contacts` says who did. A contact added or given the number later takes the calls without one (`voice_link_contact_calls`). Null once the contact is deleted. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (org_id, id)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `FOREIGN KEY (org_id, agent_id) REFERENCES agents (org_id, id)`
- `FOREIGN KEY (org_id, phone_number_id) REFERENCES phone_numbers (org_id, id) ON DELETE SET NULL (phone_number_id)`
- `FOREIGN KEY (org_id, contact_id) REFERENCES contacts (org_id, id) ON DELETE SET NULL (contact_id)`
- `CHECK (direction IN ('inbound', 'outbound'))`
- `CHECK (direction = 'inbound' OR task_id IS NOT NULL)`
- `CHECK (direction = 'outbound' OR (task_id IS NULL AND route IS NULL))`
- `CHECK ((credential_id IS NULL) = (credential_version IS NULL))`
- `CHECK (billed_seconds >= 0)`
- `CHECK (outcome ~ '^[a-z][a-z0-9_]*$')`
- `CHECK (status ~ '^[a-z][a-z0-9_]*$')`
- `INDEX (org_id, started_at DESC)`
- `INDEX (org_id, contact_id, started_at DESC) WHERE contact_id IS NOT NULL`
- `INDEX (org_id, (CASE direction WHEN 'inbound' THEN from_number ELSE to_number END)) WHERE contact_id IS NULL`
- `UNIQUE INDEX (engine, engine_call_id) WHERE engine_call_id IS NOT NULL`
- `INDEX (carrier, carrier_call_id) WHERE carrier_call_id IS NOT NULL`
- `INDEX (org_id, task_id) WHERE task_id IS NOT NULL`
- `INDEX (org_id, started_at DESC) WHERE archived_at IS NULL`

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
- `CHECK (at_ms >= 0)`
- `CHECK (seq >= 0)`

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
- `CHECK (status IN ('queued', 'running', 'done', 'failed'))`
- `CHECK (kind ~ '^[a-z][a-z0-9_]*$')`
- `CHECK (status ~ '^[a-z][a-z0-9_]*$')`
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
- `CHECK (dependency IN ('voice.inbound', 'voice.outbound', 'carrier', 'carrier.numbers', 'outbound.routes', 'email', 'llm.jobs', 'llm.chat', 'embeddings', 'search.index', 'storage', 'payments', 'document.extraction'))`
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

### `dead_mans_switches`

Owner: **F2** (`packages/db`). Design: 13.4 "Detection"; contracts `DEAD_MANS_SWITCHES`, Q269. Access: Platform only (`voice_platform_table`).

Each dead man's switch's newest report: one row per switch, written only through `voice_report_dead_mans_switch(name, age_ms)` (`reportDeadMansSwitch` in `src/switches.ts`, or the Postgres image's backup loop by SQL), timed by the database's clock. Its owner reports a beat (0) or the age of the oldest thing waiting; W1-OPS pages when a report is older than the switch's `staleAfterMs` or its age passes `maxAgeMs`.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `name` | `text` | no |  | Primary key: a name of the contracts' `DEAD_MANS_SWITCHES`. |
| `age_ms` | `bigint` | no | `0` | The age reported, in milliseconds: 0 for a beat. |
| `reported_at` | `timestamptz` | no | `now()` | When the newest report came, by the database's clock. |

Keys and constraints:

- `PRIMARY KEY (name)`
- `CHECK (name ~ '^[a-z][a-z0-9_]{0,62}$')`
- `CHECK (age_ms >= 0)`

### `volume_reports`

Owner: **F2** (`packages/db`). Design: 13.4 "Detection"; contracts `DATABASE_VOLUME`; briefs Q44. Access: Platform only (`voice_platform_table`).

Each volume's newest report of what it holds: one row per volume, written only through `voice_report_volume(volume, used_bytes, size_bytes)` (the Postgres image's backup loop by SQL every 10 minutes, or `reportVolume` in `src/volumes.ts`), timed by the database's clock. W1-OPS pages while the newest report is at 80% of the size or more; with no size, or no report for an hour, nothing pages and the digest says why.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `volume` | `text` | no |  | Primary key: the volume, such as `postgres` (contracts `DATABASE_VOLUME.volume`). |
| `used_bytes` | `bigint` | no |  | What the volume holds, in bytes: every file under its mount. |
| `size_bytes` | `bigint` | yes |  | The volume's size in bytes (`VOICE_VOLUME_BYTES`); null when not set. |
| `reported_at` | `timestamptz` | no | `now()` | When the newest report came, by the database's clock. |

Keys and constraints:

- `PRIMARY KEY (volume)`
- `CHECK (volume ~ '^[a-z][a-z0-9_]{0,62}$')`
- `CHECK (used_bytes >= 0)`
- `CHECK (size_bytes > 0)`

### `credentials`

Owner: **W1-CRED** (`packages/credentials`). Design: 8, 7.5, 12; contracts Q5, Q11. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

An organization's own key at a vendor, envelope-encrypted per row (12). One row per version: a superseded version stays readable until every call and leg that started on it is final (contracts Q5). The operator's defaults are environment variables (`env:<vendor>`), never rows. Every version carries its credential's `route_token`, so the token is unique among current versions only (credentials QUESTIONS.md Q1).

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
| `quota_told_at` | `timestamptz` | yes |  | When the owners were last emailed that the account's quota ran out: at most once per `ORG_CREDENTIALS.RECHECK_INTERVAL_MS` per credential (credentials QUESTIONS.md Q2). |
| `superseded_at` | `timestamptz` | yes |  | Set when a newer version is saved. |
| `removed_at` | `timestamptz` | yes |  | Set on every version by `DELETE /v1/credentials/{vendor}`. |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |
| `invalid_told_at` | `timestamptz` | yes |  | When the owners were last emailed that the vendor refused the key: at most once per `ORG_CREDENTIALS.RECHECK_INTERVAL_MS`. |
| `carrier_told_at` | `timestamptz` | yes |  | When the owners were last emailed that their own carrier account's breaker opened (`carrier_waiting`): at most once per `ORG_CREDENTIALS.RECHECK_INTERVAL_MS`. |

Keys and constraints:

- `PRIMARY KEY (id, version)`
- `UNIQUE (org_id, id, version)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `CHECK (jsonb_typeof(public_fields) = 'object')`
- `CHECK (version >= 1)`
- `UNIQUE (org_id, vendor) WHERE superseded_at IS NULL AND removed_at IS NULL`
- `UNIQUE (route_token) WHERE superseded_at IS NULL AND removed_at IS NULL`
- `INDEX (route_token)`
- `INDEX (status, id) WHERE superseded_at IS NULL AND removed_at IS NULL`
- `CHECK (vendor IN ('openai', 'twilio', 'ultravox', 'elevenlabs', 'telnyx'))`
- `CHECK (status IN ('unverified', 'valid', 'invalid'))`

### `termination_credentials`

Owner: **W1-CRED** (`packages/credentials`). Design: 7.3, 7.5, 12; contracts Q244; briefs QUESTIONS.md Q7. Access: Platform only (`voice_platform_table`).

A trunk's termination password (12: rotated monthly), one row per version, behind `TerminationSecrets` (contracts Q244). A version is waiting (issued, not yet active), active, or retired (replaced while waiting, or superseded once a newer one is active). Envelope-encrypted as `credentials` are, with a data key per row bound to the row; a retired row keeps no password. A platform table, since a trunk may be the platform's. No foreign key to `trunks`: a version may be written before its trunk's row, and removing a trunk forgets its versions (credentials QUESTIONS.md Q16, Q19).

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `trunk_id` | `text` | no |  | The trunk (`trunks.id`). |
| `version` | `int` | no |  | From 1. |
| `username` | `text` | no |  | Letters, digits and underscores. |
| `password_ciphertext` | `bytea` | yes |  | The password, encrypted with the data key; null once retired. |
| `wrapped_data_key` | `bytea` | yes |  | The data key, wrapped by the key wrapper (7.5); null once retired. |
| `key_ref` | `text` | yes |  | Which wrapping key wrapped it; null once retired. |
| `issued_at` | `timestamptz` | no |  |  |
| `activated_at` | `timestamptz` | yes |  | When it became the active version. |
| `retired_at` | `timestamptz` | yes |  |  |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (trunk_id, version)`
- `UNIQUE (trunk_id) WHERE activated_at IS NULL AND retired_at IS NULL`
- `UNIQUE (trunk_id) WHERE activated_at IS NOT NULL AND retired_at IS NULL`
- `INDEX (activated_at, trunk_id) WHERE activated_at IS NOT NULL AND retired_at IS NULL`
- `CHECK (version >= 1)`
- `CHECK (username ~ '^[A-Za-z0-9_]+$')`
- `CHECK ((retired_at IS NULL) = (password_ciphertext IS NOT NULL AND wrapped_data_key IS NOT NULL AND key_ref IS NOT NULL))`

### `failover_breakers`

Owner: **W1-FAIL** (`packages/failover`). Design: 7.3 "Breakers per account", `vendor_health`; review item 63; contracts Q70. Access: Platform only (`voice_platform_table`).

The breakers' own state, kept beside `vendor_health`, one row per breaker: the platform's default account has one per dependency and adapter, and each organization account (one organization credential) has one, whatever adapter its samples came from (contracts Q70). A breaker's attempts are its account's `vendor_health` rows with an `id` above `counted_after_id`, so opening or closing it starts the count again without deleting a sample. Every writer locks the row before it inserts the sample.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `breaker_key` | `text` | no |  | Primary key, made by `breakerKeyOf`: the default account's dependency and adapter, or the organization credential. |
| `account_kind` | `text` | no |  | `default` or `org`. |
| `dependency` | `text` | yes |  | Set for the default account only. |
| `adapter` | `text` | yes |  | Set for the default account only. |
| `credential_id` | `text` | yes |  | Set for an organization account only: the credential whose account it is. |
| `opened_at` | `timestamptz` | yes |  | When it opened; null while closed. |
| `counted_after_id` | `bigint` | no | `0` | The last `vendor_health` row that no longer counts: the one that opened or closed the breaker. |
| `failed_probes_in_a_row` | `int` | no | `0` | Failed probes in a row on the platform's own account (review item 63; `BREAKER_RULE.FAILED_PROBES_IN_A_ROW`). |
| `probes_in_flight` | `timestamptz[]` | no | `'{}'` | When each call let through as the probe after `OPEN_MS` started (`BREAKER_RULE.PROBES_AFTER_OPEN`). |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (breaker_key)`
- `CHECK (account_kind IN ('default', 'org'))`
- `CHECK ((account_kind = 'default' AND dependency IS NOT NULL AND adapter IS NOT NULL AND credential_id IS NULL) OR (account_kind = 'org' AND dependency IS NULL AND adapter IS NULL AND credential_id IS NOT NULL))`
- `CHECK (failed_probes_in_a_row >= 0)`

### `org_api_copies`

Owner: **W1-API** (`packages/org-api`). Design: 10.4 "Health", 13.4; briefs QUESTIONS.md Q11. Access: Platform only (`voice_platform_table`).

The running copies of the server, for `GET /v1/ops/health`. Each edge, runner and chat copy writes its row when it starts and refreshes `last_seen_at` on a short interval; the route lists the copies seen lately. The parser has no database, so its copies are never here.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `copy_` and a random UUID, unless the server names the copy. |
| `role` | `text` | no |  | `edge`, `runner`, `parser` or `chat`. |
| `runtime` | `text` | no |  | `bun` or `node`. |
| `version` | `text` | no |  | The build it runs, 1 to 128 characters. |
| `started_at` | `timestamptz` | no |  |  |
| `last_seen_at` | `timestamptz` | no |  |  |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `CHECK (role IN ('edge', 'runner', 'parser', 'chat'))`
- `CHECK (runtime IN ('bun', 'node'))`
- `CHECK (length(version) BETWEEN 1 AND 128)`
- `INDEX (last_seen_at)`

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
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `UNIQUE (org_id) WHERE kind = 'hours'`
- `CHECK (kind IN ('hours', 'closure', 'service', 'faq'))`
- `CHECK (jsonb_typeof(payload) = 'object')`
- `INDEX (org_id, kind, created_at, id)`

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
| `parse_kills` | `int` | no | `0` | How many times the parser was killed on this document. At `PARSER_LIMITS.KILLS_BEFORE_FAILURE` the document fails as `parse_limit_exceeded` and is never tried again, across job attempts and reprocessing. |
| `progress_event_at` | `timestamptz` | yes |  | When the last `knowledge_document.progress` event went out: at most one every `DOC_PROGRESS_EVENT_MIN_INTERVAL_MS`, whichever runner works the document. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (org_id, id)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `CHECK (type IN ('pdf', 'docx', 'txt', 'md'))`
- `CHECK (status IN ('queued', 'processing', 'ready', 'failed', 'deleting'))`
- `CHECK (stage IN ('extracting', 'chunking', 'embedding', 'indexing'))`
- `CHECK (progress BETWEEN 0 AND 100)`
- `CHECK (jsonb_typeof(warnings) = 'array')`
- `CHECK (parse_kills >= 0)`
- `INDEX (org_id, status, created_at, id)`
- `INDEX (updated_at) WHERE status = 'queued'`

### `kb_chunks`

Owner: **W1-KNOW** (`packages/knowledge`). Design: 8, 7.6, 7.7; knowledge QUESTIONS.md Q7. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

With `kb_docs`, the system of record for every search index (7.6). It holds the chunks of documents and of FAQs and services (`kind`, `IndexedChunk.kind`): a document's chunk names its document, and a FAQ's or service's names its `org_facts` row and goes with it (knowledge QUESTIONS.md Q7). Tighter autovacuum settings (7.7).

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `chk_…` (core `newId`). |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `kind` | `text` | no | `'document'` | `document`, `faq` or `service`. |
| `doc_id` | `text` | yes |  | Set exactly for a document chunk. |
| `fact_id` | `text` | yes |  | Set exactly for a FAQ or service chunk. |
| `seq` | `int` | no |  | Order within the document or fact. |
| `text` | `text` | no |  |  |
| `language` | `text` | no |  | `en` or `fr` (`DocumentLangSchema`). |
| `tsv` | `tsvector` | yes |  | Full-text vector, by the chunk's language: generated (`STORED`) from `text` and `language`, so never written, and never null in practice. |
| `token_count` | `int` | no |  |  |
| `page` | `int` | yes |  |  |
| `source` | `text` | no | `'text_layer'` | `text_layer`, `ocr` or `fact`. |
| `ocr_confidence` | `int` | yes |  | 0 to 100, for OCR text. |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (org_id, id)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `FOREIGN KEY (org_id, doc_id) REFERENCES kb_docs (org_id, id)`
- `FOREIGN KEY (org_id, fact_id) REFERENCES org_facts (org_id, id) ON DELETE CASCADE`
- `CHECK (kind IN ('document', 'faq', 'service'))`
- `CHECK ((kind = 'document') = (doc_id IS NOT NULL))`
- `CHECK ((kind = 'document') = (fact_id IS NULL))`
- `CHECK (language IN ('en', 'fr'))`
- `CHECK (source IN ('text_layer', 'ocr', 'fact'))`
- `CHECK (ocr_confidence BETWEEN 0 AND 100)`
- `GIN INDEX (tsv)`
- `INDEX (org_id, doc_id, seq)`
- `INDEX (org_id, fact_id)`

### `kb_vectors`

Owner: **W1-KNOW** (`packages/knowledge`). Design: 8, 7.6 "Generations"; knowledge QUESTIONS.md Q8, Q9. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

One row per chunk and index generation, with the generation's embedding model fingerprint: a chunk is in a generation exactly when it has a row for it (knowledge QUESTIONS.md Q8). `embedding` is null while the chunk is in the generation by keyword only, during a re-embed (7.6). Built with one HNSW index on every row (inner product on unit vectors), which searches filter by organization and generation, where design 8 has one partial index per active fingerprint (knowledge Q9); whether to keep the index at all is knowledge Q19. Tighter autovacuum settings (7.7).

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `chunk_id` | `text` | no |  |  |
| `generation` | `int` | no |  | The index generation (`kb_index_state.generation`). |
| `fingerprint` | `text` | no |  | The embedding model fingerprint. |
| `embedding` | `vector(1024)` | yes |  | `EMBEDDING_DIMENSIONS`; null while the chunk is in the generation by keyword only. |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |

Keys and constraints:

- `PRIMARY KEY (chunk_id, generation)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `FOREIGN KEY (org_id, chunk_id) REFERENCES kb_chunks (org_id, id) ON DELETE CASCADE`
- `CHECK (generation >= 1)`
- `INDEX (org_id, generation)`
- `HNSW INDEX (embedding vector_ip_ops)`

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
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `CHECK (status IN ('building', 'active', 'retired'))`
- `CHECK (generation >= 1)`

### `kb_index_outbox`

Owner: **W1-KNOW** (`packages/knowledge`). Design: 8, 7.6 "Writes". Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

Writes for the external indexes, in the transaction of the chunk change: one row per external space that holds the generation, so one index's backfill or resync targets its own rows, and an index that fails keeps them without holding back another's (knowledge QUESTIONS.md Q36). Applied and coalesced per document by a job. A row with no adapter, as deletion step 1 wrote before the column, needs no applying: the deletion's own job removes the document from every index.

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
| `adapter` | `text` | yes |  | The external index the row is for (`search.index` adapter ID); null on rows written before the column. |

Keys and constraints:

- `PRIMARY KEY (id) GENERATED ALWAYS AS IDENTITY`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `CHECK (operation IN ('upsert', 'remove', 'drop_space'))`
- `INDEX (created_at) WHERE applied_at IS NULL`
- `INDEX (org_id, adapter, id) WHERE applied_at IS NULL`

### `kb_drift_state`

Owner: **W1-KNOW** (`packages/knowledge`). Design: 13.4 "Detection"; contracts `DEAD_MANS_SWITCHES`; knowledge QUESTIONS.md Q41. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

The last daily drift run (`knowledge.drift`) each organization finished, every step included: its drift job writes the row once all its steps are done, then counts the organizations that finished the same run, so the last to finish beats the `storage_reconciler` switch.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `org_id` | `text` | no |  | Primary key: the kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `run_id` | `text` | no |  | The drift run: the `knowledge.drift` job's ID. |
| `finished_at` | `timestamptz` | no | `now()` | When the organization finished that run. |

Keys and constraints:

- `PRIMARY KEY (org_id)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `INDEX (run_id)`

### `kb_unanswered_questions`

Owner: **W1-KNOW** (`packages/knowledge`). Design: 10.3 `noteUnansweredQuestion`; knowledge QUESTIONS.md Q1. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

A question a caller asked that the knowledge couldn't answer, kept with the call it was asked on for the organization to add the answer. It is call content: deleting the call for good takes it, and a purge by the organization's transcript retention is to follow (knowledge QUESTIONS.md Q1). No route reads it yet.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `unq_…` (core `newPrefixedId`). |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `call_id` | `text` | no |  | The call it was asked on. |
| `question` | `text` | no |  | 1 to 500 characters. |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (org_id, id)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE CASCADE`
- `CHECK (length(question) BETWEEN 1 AND 500)`
- `INDEX (org_id, created_at, id)`
- `INDEX (org_id, call_id)`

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
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `CHECK (kind IN ('knowledge_document', 'greeting'))`
- `CHECK (status IN ('pending', 'ready', 'rejected', 'attached'))`
- `CHECK (((status IN ('ready', 'attached')) = (checked_type IS NOT NULL)) AND ((checked_type IS NULL) = (size_bytes IS NULL)) AND ((checked_type IS NULL) = (final_key IS NULL)))`
- `CHECK (checked_type IN ('pdf', 'docx', 'txt', 'md', 'wav', 'mp3'))`
- `CHECK (declared_size_bytes > 0)`
- `CHECK (length(btrim(file_name)) > 0)`
- `CHECK (size_bytes > 0)`
- `INDEX (expires_at) WHERE status <> 'attached'`
- `INDEX (org_id, status)`

### `staff`

Owner: **W1-APPT** (`packages/appointments`). Design: 8, 10.4; appointments QUESTIONS.md Q1; briefs QUESTIONS.md Q17. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

The people appointments are with, whom `findOpenings` names and `/v1/staff` manages. Removing one takes their availability rules with them and leaves their appointments with nobody named.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `stf_…` (core `newPrefixedId`). |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `name` | `text` | no |  | 1 to 120 characters, trimmed. |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (org_id, id)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `CHECK (char_length(btrim(name)) BETWEEN 1 AND 120)`
- `INDEX (org_id, lower(btrim(name)))`

### `appointments`

Owner: **W1-APPT** (`packages/appointments`). Design: 8, 10.3, IN-3; appointments QUESTIONS.md Q3. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

A booking. A withheld caller books under the number they give (review item 26). A slot is held by one live appointment at most, so two bookings of one slot end with one appointment (contracts Q137).

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `appt_…` (core `newId`). |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `contact_id` | `text` | no |  |  |
| `service_id` | `text` | no |  | The service fact, read through `KnowledgeService.findService`. |
| `staff_id` | `text` | yes |  |  |
| `name` | `text` | no |  | The name it is under, as the caller or the organization gave it; 1 to 120 characters. |
| `starts_at` | `timestamptz` | no |  |  |
| `ends_at` | `timestamptz` | no |  |  |
| `status` | `text` | no |  | `requested`, `booked`, `confirmed` or `cancelled` (`AppointmentStatusSchema`). |
| `reminder_call` | `bool` | no | `false` |  |
| `call_id` | `text` | yes |  | The call it was booked on. |
| `slot_key` | `text` | yes |  | The slot it holds (`findOpenings`' slot ID); null for a time of its own, which holds none. |
| `version` | `int` | no | `0` | Grows with every change, so a retried change is told from a new one. |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (org_id, id)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `FOREIGN KEY (org_id, contact_id) REFERENCES contacts (org_id, id)`
- `FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE SET NULL (call_id)`
- `FOREIGN KEY (org_id, staff_id) REFERENCES staff (org_id, id) ON DELETE SET NULL (staff_id)`
- `CHECK (status IN ('requested', 'booked', 'confirmed', 'cancelled'))`
- `CHECK (starts_at < ends_at)`
- `CHECK (char_length(btrim(name)) BETWEEN 1 AND 120)`
- `CHECK (version >= 0)`
- `UNIQUE (org_id, slot_key) WHERE slot_key IS NOT NULL AND status <> 'cancelled'`
- `INDEX (org_id, starts_at)`
- `INDEX (org_id, contact_id, starts_at)`
- `INDEX (org_id, staff_id, starts_at) WHERE staff_id IS NOT NULL`
- `INDEX (org_id, call_id) WHERE call_id IS NOT NULL`

### `availability_rules`

Owner: **W1-APPT** (`packages/appointments`). Design: 8, IN-3. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

Weekly opening rules from which findOpenings builds slots, in the organization's time zone, managed through `/v1/availability-rules` (briefs QUESTIONS.md Q17).

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `avr_…` (core `newId`). |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `service_id` | `text` | yes |  | The service the window is for; null for every service. |
| `staff_id` | `text` | yes |  | Who the slots are with; null when it doesn't matter. |
| `weekday` | `int` | no |  | 0 (Sunday) to 6. |
| `start_time` | `time` | no |  |  |
| `end_time` | `time` | no |  | `24:00:00` is midnight at the end of the day. |
| `valid_from` | `date` | yes |  | The first date the rule holds; null for no bound. |
| `valid_to` | `date` | yes |  | The last date the rule holds, inclusive; null for no bound. |
| `slot_minutes` | `int` | yes |  | How long each slot is; null for the service's duration, or the whole window when it has none (appointments QUESTIONS.md Q2). |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (org_id, id)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `FOREIGN KEY (org_id, staff_id) REFERENCES staff (org_id, id) ON DELETE CASCADE`
- `CHECK (valid_from IS NULL OR valid_to IS NULL OR valid_from <= valid_to)`
- `CHECK (slot_minutes > 0)`
- `CHECK (weekday BETWEEN 0 AND 6 AND start_time < end_time)`
- `INDEX (org_id, weekday)`

### `messages`

Owner: **W1-APPT** (`packages/appointments`). Design: 8, IN-2; contracts messages.ts. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

A message taken on a call (`source` `call`), or imported from a safety-net voicemail through `MessageService.recordVoicemail` (`source` `voicemail`, `call_id` null; IN-10; contracts Q266), or left in a text chat through `MessageService.recordChatMessage` (`source` `chat`; 21.1; contracts Q276), whose erasure takes it along. A call's message stays when its call is deleted, with `call_id` set to null; its body and the caller's name go when the organization's transcripts do (appointments QUESTIONS.md Q12).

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
| `callback` | `text` | no |  | What the caller asked for and what was arranged (`MessageCallback`; contracts Q18). |
| `callback_task_id` | `text` | yes |  |  |
| `handled_at` | `timestamptz` | yes |  |  |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |
| `source` | `text` | no | `'call'` | `call`, `voicemail` or `chat` (contracts `MessageSource`, Q266, Q276). Only `call` has a call. |
| `chat_conversation_id` | `text` | yes |  | The text chat it was left in. |
| `email` | `text` | yes |  | A chat visitor's. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (org_id, id)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE SET NULL (call_id)`
- `CHECK (callback IN ('not_requested', 'automatic', 'staff_will_call', 'not_possible', 'not_arranged'))`
- `CHECK ((callback_task_id IS NOT NULL) = (callback IN ('automatic', 'staff_will_call')))`
- `CHECK (source IN ('call', 'voicemail', 'chat'))`
- `CHECK (source = 'call' OR call_id IS NULL)`
- `INDEX (org_id, created_at DESC, id DESC)`
- `INDEX (org_id, created_at DESC, id DESC) WHERE handled_at IS NULL`
- `CHECK ((source = 'chat') = (chat_conversation_id IS NOT NULL))`
- `FOREIGN KEY (org_id, chat_conversation_id) REFERENCES chat_conversations (org_id, id) ON DELETE CASCADE`
- `INDEX (org_id, call_id) WHERE call_id IS NOT NULL`
- `INDEX (org_id, chat_conversation_id) WHERE chat_conversation_id IS NOT NULL`

### `contact_pins`

Owner: **W1-APPT** (`packages/appointments`). Design: IN-5; contracts Q239 (`CallerPinSchema`, `CALLER_VERIFICATION`). Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

A contact's keypad PIN and its lock, counted over all calls (the lock can't live in a call's state). Only staff setting a new PIN unlock it. It goes with its contact (appointments QUESTIONS.md Q13).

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
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `FOREIGN KEY (org_id, contact_id) REFERENCES contacts (org_id, id) ON DELETE CASCADE`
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
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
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
| `seq` | `bigint` | no |  | Insertion order, generated, which orders requests made at the same instant (appointments QUESTIONS.md Q3). |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (seq) GENERATED ALWAYS AS IDENTITY`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `FOREIGN KEY (org_id, appointment_id) REFERENCES appointments (org_id, id) ON DELETE CASCADE`
- `FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE CASCADE`
- `CHECK (action IN ('cancel', 'reschedule', 'confirm'))`
- `CHECK ((action = 'reschedule') = (slot_id IS NOT NULL))`
- `INDEX (org_id, appointment_id, requested_at)`

### `appointment_tool_changes`

Owner: **W1-APPT** (`packages/appointments`). Design: 10.3 `changeAppointment`; appointments QUESTIONS.md Q4. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

What `changeAppointment` answered on a call, so a retried tool call changes nothing more. Goes with its call and with its appointment.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `bigint` | no |  | Primary key, generated. |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `call_id` | `text` | no |  |  |
| `appointment_id` | `text` | no |  |  |
| `input_key` | `text` | no |  | The tool input, as JSON `[action, slot, mode]`. |
| `version` | `int` | no |  | The appointment's version after the change: a retry answers `result` only while it still holds. |
| `result` | `text` | no |  | `cancelled`, `rescheduled`, `confirmed` or `requested`. |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |

Keys and constraints:

- `PRIMARY KEY (id) GENERATED ALWAYS AS IDENTITY`
- `UNIQUE (org_id, call_id, appointment_id, input_key)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `FOREIGN KEY (org_id, appointment_id) REFERENCES appointments (org_id, id) ON DELETE CASCADE`
- `FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE CASCADE`
- `CHECK (result IN ('cancelled', 'rescheduled', 'confirmed', 'requested'))`

### `call_verifications`

Owner: **W1-APPT** (`packages/appointments`). Design: IN-5, OUT-6, 10.3 `verifyCaller`, 11.3; contracts Q131, Q134, Q239; appointments QUESTIONS.md Q13, Q14. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

What one call has verified so far: its attempts left, the check waiting for its value (a texted code only as a hash) and the proof words of `confirm_subject`. Goes with its call.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `call_id` | `text` | no |  |  |
| `attempts_left` | `int` | no |  |  |
| `subject_confirmed` | `bool` | no | `false` | `confirm_subject` succeeded on this outbound call (OUT-6). |
| `proof` | `text` | yes |  | The person's own words `confirm_subject` verified with (contracts Q134); gone with the organization's transcripts (appointments QUESTIONS.md Q14). |
| `pending_method` | `text` | yes |  | The check waiting for its value: `pin` (keypad) or `text_code`. |
| `pending_contact_id` | `text` | yes |  |  |
| `pending_since` | `timestamptz` | yes |  |  |
| `pending_code_hash` | `text` | yes |  | The texted code's hash, while a `text_code` check waits. |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (org_id, call_id)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE CASCADE`
- `CHECK (attempts_left >= 0)`
- `CHECK (pending_method IN ('pin', 'text_code'))`
- `CHECK ((pending_method IS NULL) = (pending_contact_id IS NULL))`
- `CHECK ((pending_method IS NULL) = (pending_since IS NULL))`
- `CHECK ((pending_code_hash IS NOT NULL) = (pending_method IS NOT DISTINCT FROM 'text_code'))`

### `call_verified_contacts`

Owner: **W1-APPT** (`packages/appointments`). Design: IN-5, 10.3 `verifyCaller`; appointments QUESTIONS.md Q13. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

Each contact a call has verified, and how. Goes with its call.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `seq` | `bigint` | no |  | Insertion order, generated. |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `call_id` | `text` | no |  |  |
| `contact_id` | `text` | no |  |  |
| `method` | `text` | no |  | `pin`, `text_code` or `confirm_subject`. |
| `verified_at` | `timestamptz` | no |  |  |

Keys and constraints:

- `PRIMARY KEY (org_id, call_id, contact_id, method)`
- `UNIQUE (seq) GENERATED ALWAYS AS IDENTITY`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `FOREIGN KEY (org_id, call_id) REFERENCES call_verifications (org_id, call_id) ON DELETE CASCADE`
- `CHECK (method IN ('pin', 'text_code', 'confirm_subject'))`

### `call_staff_emails`

Owner: **W1-APPT** (`packages/appointments`). Design: 10.4 "Staff emails"; contracts Q241, Q243; appointments QUESTIONS.md Q18. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

What a call's staff email has already told, as counts, so a later run for the same call tells only what is new and a retried run sends nothing twice. IDs and counts only, never the caller's details. Goes with its call.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `call_id` | `text` | no |  |  |
| `messages` | `int` | no | `0` |  |
| `bookings` | `int` | no | `0` |  |
| `changes` | `int` | no | `0` |  |
| `outcome` | `text` | no |  | `sent`, or `no_recipients` when the organization had nobody to email (an error line is logged). |
| `sent_at` | `timestamptz` | no |  |  |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (org_id, call_id)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE CASCADE`
- `CHECK (outcome IN ('sent', 'no_recipients'))`
- `CHECK (bookings >= 0)`
- `CHECK (changes >= 0)`
- `CHECK (messages >= 0)`

### `call_engine_events`

Owner: **W1-RUN** (`packages/calls/runner`). Design: 9.1 4b, 10.1; contracts QUESTIONS.md Q260. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

Call events an engine sent by webhook, kept for the runner that follows the call: once per provider event ID within the call, in the order given. Call setup writes them in its own transaction (`CallHandoff.deliverEvents`); the runner reads those past its cursor in `call_state.state` and deletes them when it finishes the call. Deleted with their call.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `call_id` | `text` | no |  |  |
| `event_id` | `text` | no |  | The provider's event ID, unique within the call. |
| `seq` | `bigint` | no |  | Insertion order, generated; the runner reads in this order. |
| `event` | `jsonb` | no |  | The event, a JSON object. |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |

Keys and constraints:

- `PRIMARY KEY (call_id, event_id)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `seq GENERATED ALWAYS AS IDENTITY`
- `FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE CASCADE`
- `CHECK (jsonb_typeof(event) = 'object')`
- `INDEX (call_id, seq)`

### `observability_metric_points`

Owner: **W1-OPS** (`packages/observability`). Design: 13.4 "SLOs", 7.1 "Monitoring"; docs/briefs QUESTIONS.md Q30. Access: Platform only (`voice_platform_table`), append-only for `voice_app`.

Voice's own store of the SLO metrics: every edge and runner copy inserts one row per metric and attribute set each minute, with delta temporality, and readers add the rows up, so copies that write the same minute never lose each other's counts. The roll-up job (`observability.roll_up`) turns minute rows older than 4 days into hour rows, kept 396 days, deleting as the platform (`voice_platform_may_purge`). Attributes are the catalog's low-cardinality codes only: no organization, call, number, name or words (12).

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `period_start` | `timestamptz` | no |  | The start of the minute, or hour, the data point closed in (UTC). |
| `span_seconds` | `int` | no |  | 60 or 3600. |
| `metric` | `text` | no |  | A metric of the contracts' `METRICS`, or W1-OPS's own `voice.log.lines`. |
| `attributes` | `jsonb` | no | `'{}'` | The data point's attributes, as an object. |
| `value` | `double precision` | no |  | A counter's sum, or a histogram's count. |
| `sum` | `double precision` | yes |  | A histogram's sum of values; null for a counter. |
| `buckets` | `bigint[]` | yes |  | A histogram's count per bucket, on the contracts' `LATENCY_BOUNDARIES_MS`; null for a counter. |

Keys and constraints:

- `CHECK (span_seconds IN (60, 3600))`
- `CHECK (metric ~ '^[a-z][a-z0-9_.]{0,127}$')`
- `CHECK (value >= 0)`
- `CHECK ((sum IS NULL) = (buckets IS NULL))`
- `CHECK (jsonb_typeof(attributes) = 'object')`
- `CHECK (period_start = date_trunc(CASE WHEN span_seconds = 60 THEN 'minute' ELSE 'hour' END, period_start, 'UTC'))`
- `INDEX (metric, period_start)`
- `INDEX (span_seconds, period_start)`

### `observability_evaluator`

Owner: **W1-OPS** (`packages/observability`). Design: 13.4 "Paging and response"; docs/briefs QUESTIONS.md Q31, Q36. Access: Platform only (`voice_platform_table`).

The alert evaluator's lease, one row: every runner copy runs the evaluator on a timer, and only the copy holding the lease evaluates the dead man's switches and the alert rules, renewing it each minute; another copy takes over once it lapses (observability QUESTIONS.md Q4).

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `smallint` | no | `1` | Primary key: always 1. |
| `holder` | `text` | no |  | The runner copy holding the lease. |
| `lease_expires_at` | `timestamptz` | no |  | Another copy may take the lease from then. |
| `first_run_at` | `timestamptz` | no |  | When any evaluator first ran on this database: a switch that never reported fires once this is older than its `staleAfterMs`. |
| `last_run_at` | `timestamptz` | no |  |  |

Keys and constraints:

- `PRIMARY KEY (id)`
- `CHECK (id = 1)`

### `observability_alerts`

Owner: **W1-OPS** (`packages/observability`). Design: 13.4 "Paging and response"; docs/briefs QUESTIONS.md Q31, Q34. Access: Platform only (`voice_platform_table`).

One row per alert: it fires when its rule's condition turns true and resolves once the condition has been false for 5 minutes; a page goes out on each, under a subject that stays the same for the alert, and a page that couldn't be sent stays owed (observability QUESTIONS.md Q5). `summary` holds codes, names, counts and times only, never a caller's number, name or words (12).

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `key` | `text` | no |  | Primary key: the alert, such as `switch:job_queue`; the page subject names it. |
| `rule` | `text` | no |  | The rule that raised it (packages/observability `src/rules.ts`). |
| `firing` | `bool` | no |  |  |
| `fired_at` | `timestamptz` | no |  | When it last fired. |
| `false_since` | `timestamptz` | yes |  | When its condition last turned false while firing. |
| `resolved_at` | `timestamptz` | yes |  |  |
| `summary` | `text` | no |  | The page's text. |
| `runbook` | `text` | no |  | The runbook the page names: a repository path with an optional `#anchor`. |
| `fired_page_sent_at` | `timestamptz` | yes |  |  |
| `resolved_page_sent_at` | `timestamptz` | yes |  |  |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (key)`
- `CHECK (key ~ '^[a-z][a-z0-9_.:-]{0,127}$')`
- `CHECK (firing OR resolved_at IS NOT NULL)`

### `observability_probes`

Owner: **W1-OPS** (`packages/observability`). Design: 13.4 "Detection"; docs/briefs QUESTIONS.md Q32, Q33. Access: Platform only (`voice_platform_table`).

One row per synthetic probe call placed (job `observability.probe_call`): the engine and carrier adapters, whether it passed, the first check that failed, the agent's first turn's time, and the test organization's call when Voice recorded it. Nothing said on the call is kept. Deleted by `observability.roll_up` after 30 days (observability QUESTIONS.md Q7).

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key (`prb_`). |
| `placed_at` | `timestamptz` | no |  |  |
| `engine` | `text` | no |  | The `voice.inbound` adapter: the call's, or the active one when Voice recorded no call. |
| `carrier` | `text` | no |  | The `carrier` adapter that placed it. |
| `ok` | `bool` | no |  |  |
| `failure` | `text` | yes |  | The first check that failed (`PROBE_FAILURES`); null when it passed. |
| `latency_ms` | `int` | yes |  | The agent's first turn's `at_ms`. |
| `call_id` | `text` | yes |  | The test organization's `calls` row. |
| `created_at` | `timestamptz` | no | `now()` |  |

Keys and constraints:

- `PRIMARY KEY (id)`
- `CHECK (failure ~ '^[a-z][a-z0-9_]{0,63}$')`
- `CHECK (latency_ms >= 0)`
- `CHECK (ok = (failure IS NULL))`
- `INDEX (placed_at DESC)`

### `call_tasks`

Owner: **W2-TASK** (`packages/outbound/tasks`). Design: 8, 9.2, 11.2; contracts `CallTask`. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

An outbound call to make, with its retries; every outbound call runs for one (L-5).

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `task_…` (core `newId`). |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `contact_id` | `text` | no |  |  |
| `phone` | `text` | no |  | E.164 to call: the contact's number when the task was made. |
| `purpose` | `text` | no |  | `OutboundPurposeSchema`. |
| `goal` | `text` | no |  |  |
| `subject_ref` | `jsonb` | yes |  | What the call is about (`CallTaskSubject`). |
| `campaign_id` | `text` | yes |  | No foreign key until W5-CAMP creates `campaigns`. |
| `not_before` | `timestamptz` | no |  | The window's start. |
| `not_after` | `timestamptz` | yes |  | The window's end; null for none, as a callback's (contracts Q111, Q114). |
| `allow_transfer` | `bool` | no | `false` |  |
| `status` | `text` | no |  | `CallTaskStatusSchema`. |
| `attempts` | `int` | no | `0` |  |
| `route_failures` | `int` | no | `0` | Attempts skipped because every route failed (contracts Q232). |
| `next_attempt_at` | `timestamptz` | yes |  | Set only while `scheduled`. |
| `last_attempt_at` | `timestamptz` | yes |  | When the last attempt that placed a call was claimed. |
| `last_attempt_outcome` | `text` | yes |  | That attempt's outcome (`TaskOutcomeSchema`). |
| `last_reason` | `text` | yes |  | `CallTaskReasonSchema`: why the last attempt reached no phone. |
| `last_call_id` | `text` | yes |  |  |
| `agent_outcome` | `text` | yes |  | What the agent set with setTaskOutcome during the attempt in progress (contracts Q20). |
| `note` | `text` | yes |  | The agent's latest note from setTaskOutcome. |
| `outcome` | `text` | yes |  | The final outcome (`TaskOutcomeSchema`). |
| `claimed_at` | `timestamptz` | yes |  | When the attempt in progress was claimed (startAttempt); a retry's 4-hour gap counts from it. Set only while `in_progress` (tasks QUESTIONS.md Q1). |
| `agent_call_id` | `text` | yes |  | The call that set `agent_outcome`, whose outcome counts only for that call's attempt. Set only while `in_progress` (tasks QUESTIONS.md Q1). |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (org_id, id)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `FOREIGN KEY (org_id, contact_id) REFERENCES contacts (org_id, id)`
- `CHECK (phone ~ '^\+[1-9][0-9]{1,14}$')`
- `CHECK (attempts >= 0 AND route_failures >= 0)`
- `CHECK (status IN ('held', 'scheduled', 'in_progress', 'done', 'expired', 'not_callable', 'cancelled'))`
- `CHECK ((status = 'scheduled') = (next_attempt_at IS NOT NULL))`
- `CHECK (status = 'in_progress' OR (claimed_at IS NULL AND agent_outcome IS NULL AND agent_call_id IS NULL))`
- `CHECK (length(btrim(goal)) > 0)`
- `CHECK (subject_ref IS NULL OR jsonb_typeof(subject_ref) = 'object')`
- `INDEX (next_attempt_at) WHERE status = 'scheduled'`
- `INDEX (org_id, status, created_at DESC)`
- `INDEX (org_id, created_at DESC, id DESC)`
- `INDEX (org_id, phone) WHERE status IN ('held', 'scheduled', 'in_progress')`

### `chat_widgets`

Owner: **W2-CHAT** (`packages/chat`). Design: 21.5. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

A text chat an organization puts on its websites (21.2). Deleting one sets `deleted_at`: its conversations stay until their retention ends, and the nightly purge then removes it.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `chw_…` (core `newId`). |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `public_key` | `text` | no |  | What the website's script names: random, unique, not a secret (21.3). |
| `agent_id` | `text` | yes |  | The agent whose instructions AI answers follow; null when it has none, or it was deleted. |
| `name` | `text` | no |  | Shown to staff. |
| `websites` | `text[]` | no | `'{}'` | Origins that may frame the panel (contracts `ChatWebsiteSchema`). |
| `color` | `text` | no |  | As `#rrggbb`. |
| `texts` | `jsonb` | no |  | Per language, the default first: `[{ language, title, greeting, suggestions }]`; null words are the chat's own. |
| `answer_level` | `text` | no |  | `instant` or `ai` (21.1). |
| `enabled` | `bool` | no | `true` | Off: the widget answers as if it did not exist. |
| `deleted_at` | `timestamptz` | yes |  |  |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (org_id, id)`
- `UNIQUE (public_key)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `FOREIGN KEY (org_id, agent_id) REFERENCES agents (org_id, id) ON DELETE SET NULL (agent_id)`
- `CHECK (answer_level IN ('instant', 'ai'))`

### `chat_channels`

Owner: **W2-CHAT** (`packages/chat`). Design: 21.5, 21.7. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

An organization's account in a messaging app, whose people a widget's chat answers there (contracts Q277). Deleting it keeps its conversations.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `cha_…` (core `newId`). |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `widget_id` | `text` | no |  | The widget whose agent, words and answer level it answers with. |
| `kind` | `text` | no |  | The app: `ChatChannelKindSchema`. |
| `account_id` | `text` | no |  | The app's own ID of the account. |
| `name` | `text` | no |  | As the app shows it, such as `@maple_dental_bot`. |
| `url` | `text` | no |  | Opens a chat with the account. |
| `secrets_ciphertext` | `bytea` | no |  | The account's key and the webhook's secret as JSON, sealed for this row (api-kit `sealRowSecret`; 7.5). |
| `key_last4` | `text` | no |  | What the API shows of the key. |
| `route_token` | `text` | no |  | In the address the app sends messages to: `/hooks/chat/{route_token}`. |
| `secret_hash` | `bytea` | no |  | SHA-256 of the webhook's secret, which each request is checked against. |
| `failed_at` | `timestamptz` | yes |  | Since when the app refuses the key; null while it works. |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (org_id, id)`
- `UNIQUE (route_token)`
- `UNIQUE (kind, account_id)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `FOREIGN KEY (org_id, widget_id) REFERENCES chat_widgets (org_id, id)`
- `CHECK (kind IN ('telegram'))`
- `INDEX (org_id, widget_id)`

### `chat_conversations`

Owner: **W2-CHAT** (`packages/chat`). Design: 21.5, 21.6. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

A visitor's conversation. Deleted with its messages 90 days after its last message (21.6). No network address is stored.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `chc_…` (core `newId`). AG-UI's `threadId`. |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `widget_id` | `text` | no |  |  |
| `channel` | `text` | no | `'web'` | `web`, or the messaging app it takes place in (21.7). |
| `session_hash` | `bytea` | yes |  | SHA-256 of the visitor's session token; the token itself is never stored. Null in a messaging app. |
| `session_expires_at` | `timestamptz` | no |  | After it the visitor can't read an answer: the token's end, or the last moment the app delivers one. |
| `language` | `text` | no |  | `en` or `fr`. |
| `page_url` | `text` | yes |  | The website's page it was opened on, without query or fragment. |
| `message_count` | `int` | no | `0` | The last message's `seq`; 0 before the first. |
| `answering_until` | `timestamptz` | yes |  | Set while an answer is being written, so a conversation has one at a time; past, it no longer counts. |
| `last_message_at` | `timestamptz` | no |  | When the last message was stored; at first, when it started. |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `answering` | `text` | no | `'agent'` | Who answers: `agent`, or `staff` once one of the team has written. |
| `staff_at` | `timestamptz` | yes |  | The last time the team wrote or took over; 24 hours later the agent answers again. |
| `waiting_since` | `timestamptz` | yes |  | Set while a visitor waits for the team: since a request, or a message staff has to answer. |
| `visitor_name` | `text` | yes |  | As the visitor gave it in a request; never verified, like the next two. |
| `visitor_phone` | `text` | yes |  |  |
| `visitor_email` | `text` | yes |  |  |
| `request_count` | `int` | no | `0` | The visitor's requests so far. |
| `channel_id` | `text` | yes |  | Messaging apps only: the account; null once it is disconnected. |
| `channel_conversation` | `text` | yes |  | Messaging apps only: the app's ID of the conversation, to answer to. |
| `answered_seq` | `int` | no | `0` | Messaging apps only: the visitor's messages up to this `seq` need no automated answer any more. |
| `contact_id` | `text` | yes |  | The contact with the number, or else the address, that the visitor gave, for the inbox. Never verified. A contact added or corrected later takes the conversations without one (`voice_link_contact_chats`). Null once the contact is deleted. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (org_id, id)`
- `UNIQUE (session_hash)`
- `FOREIGN KEY (org_id, contact_id) REFERENCES contacts (org_id, id) ON DELETE SET NULL (contact_id)`
- `INDEX (org_id, contact_id, last_message_at DESC) WHERE contact_id IS NOT NULL`
- `INDEX (org_id, visitor_phone) WHERE contact_id IS NULL AND visitor_phone IS NOT NULL`
- `INDEX (org_id, lower(btrim(visitor_email))) WHERE contact_id IS NULL AND visitor_email IS NOT NULL`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `FOREIGN KEY (org_id, widget_id) REFERENCES chat_widgets (org_id, id)`
- `CHECK (channel IN ('web', 'telegram'))`
- `CHECK ((channel = 'web') = (session_hash IS NOT NULL))`
- `FOREIGN KEY (org_id, channel_id) REFERENCES chat_channels (org_id, id) ON DELETE SET NULL (channel_id)`
- `INDEX (org_id, channel_id, channel_conversation, created_at DESC) WHERE channel_id IS NOT NULL`
- `CHECK (language IN ('en', 'fr'))`
- `CHECK (answering IN ('agent', 'staff'))`
- `INDEX (org_id, last_message_at DESC, id DESC)`
- `INDEX (org_id, last_message_at DESC, id DESC) WHERE waiting_since IS NOT NULL`
- `INDEX (last_message_at)`
- `INDEX (org_id, widget_id)`

### `chat_messages`

Owner: **W2-CHAT** (`packages/chat`). Design: 21.5. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

One message of a conversation. Its tokens are the record of what an AI answer cost.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `chm_…` (core `newId`). |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `conversation_id` | `text` | no |  |  |
| `seq` | `int` | no |  | Its place in the conversation, from 1. |
| `sender` | `text` | no |  | `visitor`, `agent` or `staff`. |
| `text` | `text` | no |  |  |
| `client_id` | `text` | yes |  | The ID the visitor's client gave the message, so one sent twice is stored once. |
| `answered_by` | `text` | yes |  | The agent's messages only: `instant`, `ai`, or `none` when nothing was found. |
| `sources` | `jsonb` | no | `'[]'` | Where the answer comes from: `[{ kind, title }]`. |
| `model` | `text` | yes |  | AI answers: the vendor's model ID. |
| `paid_by` | `text` | yes |  | AI answers: `deployment` or `org`, whose key it ran on (7.5). |
| `input_tokens` | `int` | yes |  | AI answers: every token read, the cached ones included; null when the vendor gave no count. |
| `cached_input_tokens` | `int` | yes |  |  |
| `output_tokens` | `int` | yes |  |  |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `author_id` | `text` | yes |  | The team's messages only: the kit user, or key, that wrote it. |
| `helpful` | `bool` | yes |  | The agent's messages only: what the visitor said of it. |
| `delivery` | `text` | yes |  | Our messages in a messaging app only: `waiting` until the app took it, then `sent`; `failed` when it never will. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (org_id, id)`
- `UNIQUE (org_id, conversation_id, seq)`
- `UNIQUE (org_id, conversation_id, client_id)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `FOREIGN KEY (org_id, conversation_id) REFERENCES chat_conversations (org_id, id) ON DELETE CASCADE`
- `CHECK (sender IN ('visitor', 'agent', 'staff'))`
- `CHECK (answered_by IN ('instant', 'ai', 'none'))`
- `CHECK (paid_by IN ('deployment', 'org'))`
- `INDEX (org_id, conversation_id) WHERE answered_by = 'none'`
- `INDEX (org_id, conversation_id) WHERE helpful = false`
- `CHECK (delivery IN ('waiting', 'sent', 'failed'))`
- `INDEX (org_id, conversation_id, seq) WHERE delivery = 'waiting'`

### `chat_usage`

Owner: **W2-CHAT** (`packages/chat`). Design: 21.1, 21.5. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

AI replies per organization and month. The organization may read it; only the platform writes it.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `month` | `text` | no |  | The calendar month in the organization's time zone, such as `2027-01`. |
| `ai_replies` | `int` | no |  | Counted before the model is asked, given back when it fails before its first word. |

Keys and constraints:

- `PRIMARY KEY (org_id, month)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `CHECK (ai_replies >= 0)`

### `chat_org_settings`

Owner: **W2-CHAT** (`packages/chat`). Design: 21.1, 21.5. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

An organization's own allowance, set by the operator. It may read it; only the platform writes it.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `monthly_ai_replies` | `int` | yes |  | Free AI replies in a month; null for the platform's default. |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (org_id)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `CHECK (monthly_ai_replies >= 0)`

### `chat_platform_settings`

Owner: **W2-CHAT** (`packages/chat`). Design: 21.1, 21.5. Access: Platform only (`voice_platform_table`).

One row: what applies to every organization. The migration writes it, `PATCH /v1/ops/chat/settings` changes it.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `bool` | no | `true` | Always true: there is one row. |
| `monthly_ai_replies` | `int` | no |  | Free AI replies of an organization in a month (300 at first). |
| `daily_ai_replies` | `int` | no |  | AI replies of the whole platform in a UTC day (2,000 at first). |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `CHECK (id)`
- `CHECK (monthly_ai_replies >= 0)`
- `CHECK (daily_ai_replies >= 0)`

### `chat_platform_usage`

Owner: **W2-CHAT** (`packages/chat`). Design: 21.1, 21.5. Access: Platform only (`voice_platform_table`).

AI replies of the whole platform per UTC day.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `day` | `date` | no |  |  |
| `ai_replies` | `int` | no |  |  |

Keys and constraints:

- `PRIMARY KEY (day)`
- `CHECK (ai_replies >= 0)`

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
| `wording` | `text` | no |  | The question asked and the answer, or the consent text, word for word: the proof (L-1). |
| `in_writing` | `bool` | no | `false` | Given in writing; never true for a call (contracts Q233). |
| `at` | `timestamptz` | no |  | When it was given, from the service clock or the import; orders the records (contracts Q125). |
| `seq` | `bigint` | no |  | Append order, generated, never written or returned: breaks ties between records with the same `at` (consent QUESTIONS.md Q1). |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (org_id, id)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `seq GENERATED ALWAYS AS IDENTITY`
- `CHECK (channel IN ('voice', 'sms'))`
- `CHECK (status IN ('granted', 'withdrawn'))`
- `CHECK (source_kind IN ('call', 'message', 'api', 'import'))`
- `CHECK (btrim(wording, E' \t\n\r') <> '')`
- `CHECK (source_kind <> 'call' OR NOT in_writing)`
- `CHECK (purpose <> 'any' OR status = 'withdrawn')`
- `INDEX (org_id, e164, channel, at DESC)`

### `do_not_call`

Owner: **W2-CONS** (`packages/outbound/consent`). Design: 8, L-2, 12. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

Numbers never to call, by HMAC only, with no link to contacts so it survives their deletion. Kept 1 year for every number (Yuri, review item 42), then purged nightly. The keys are `DO_NOT_CALL_HMAC_KEYS`, newest first; a lookup tries every one, and adding a number again replaces its row under an older key (contracts Q161, Q162).

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `e164_hmac` | `bytea` | no |  | HMAC-SHA-256 of the E.164 number, under the key `key_id`. |
| `key_id` | `text` | no |  | The kid of the key the HMAC was made with (`DO_NOT_CALL_HMAC_KEYS`). |
| `source_kind` | `text` | no |  | `call`, `message`, `api` or `import`. |
| `source_ref` | `text` | no |  |  |
| `at` | `timestamptz` | no |  | When the number was last added, from the service clock. |
| `expires_at` | `timestamptz` | no |  | 1 calendar year after `at`, in UTC (contracts Q161). |

Keys and constraints:

- `PRIMARY KEY (org_id, e164_hmac)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `CHECK (length(e164_hmac) = 32)`
- `CHECK (source_kind IN ('call', 'message', 'api', 'import'))`
- `CHECK (expires_at > at)`
- `INDEX (expires_at)`

### `dncl_scrubs`

Owner: **W2-CONS** (`packages/outbound/consent`). Design: 8, L-2. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

National do-not-call list checks, by HMAC, under the same keys as `do_not_call`. W2-CONS reads them; the scrub that writes them comes with selling (W5-CAMP).

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `e164_hmac` | `bytea` | no |  | As in `do_not_call`. |
| `key_id` | `text` | no |  | As in `do_not_call`. |
| `checked_at` | `timestamptz` | no |  |  |
| `result` | `bool` | no |  | True when the number is on the National DNCL (`DnclScrub.listed`). |

Keys and constraints:

- `PRIMARY KEY (org_id, e164_hmac, checked_at)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `CHECK (length(e164_hmac) = 32)`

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

Owner: **W1-LIM** (`packages/billing-limits`). Design: 8, 14.5, 14.7; contracts Q196, Q235, Q253; billing-limits QUESTIONS.md Q1, Q2. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

An organization's plan state; used from phase 1 for managed plans. Opened as `free` the first time the limits read it (contracts Q253), or by `PUT /v1/ops/billing/accounts/{org}/managed`.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `org_id` | `text` | no |  | Primary key. References `orgs`. |
| `state` | `text` | no |  | `BillingAccountState`: `free`, `managed`, `active`, `past_due` or `canceled`. |
| `provider` | `text` | yes |  |  |
| `provider_customer_id` | `text` | yes |  |  |
| `provider_subscription_id` | `text` | yes |  |  |
| `price_id` | `text` | yes |  | With its version. |
| `currency` | `text` | no |  | Three capital letters, such as `CAD`. |
| `cycle_start` | `timestamptz` | no |  |  |
| `cycle_end` | `timestamptz` | no |  |  |
| `cycle_anchor` | `timestamptz` | no |  | Cycles end on whole months from this instant, on its day of the month or the month's last (BL-6). |
| `cap_minor` | `bigint` | yes |  | The overage cap, in minor units. |
| `managed_allowances` | `jsonb` | yes |  | A managed account's allowances, set by the operator: `{ voice_minutes, text_segments, transfers, phone_numbers }`. |
| `plan_allowances` | `jsonb` | yes |  | A paid plan's allowances, in the same shape, until W4-CAT's catalog answers them from `price_id` (billing-limits QUESTIONS.md Q2). |
| `overage_prices` | `jsonb` | yes |  | Unit prices past the allowance, in `currency`: `{ per_minute, per_text_segment, per_transfer }` (billing-limits QUESTIONS.md Q2). |
| `call_limit_seconds` | `int` | yes |  | The longest one call may last: the operator's on a managed account, the plan's on a paid one; null for `PLAN_CALL_LIMIT_SECONDS` (review item 47; contracts Q196). |
| `outbound` | `text` | no | `'off'` | The plan's or the operator's outbound (14.3): `off`, `callbacks_and_reminders` or `all`. `paused` is a state's effect, never stored. |
| `overage_allowed` | `bool` | no | `false` | A managed account's calls may go past its allowance (contracts Q128). |
| `past_due_since` | `timestamptz` | yes |  | When the payment failed: its 7 days of grace run from then (14.5). |
| `paid_until` | `timestamptz` | yes |  | The end of the paid period of a canceled account; null in every other state (contracts Q235). |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (org_id)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `CHECK (state IN ('free', 'managed', 'active', 'past_due', 'canceled'))`
- `CHECK (currency ~ '^[A-Z]{3}$')`
- `CHECK (cycle_end > cycle_start)`
- `CHECK (cap_minor >= 0)`
- `CHECK (call_limit_seconds > 0)`
- `CHECK (state = 'canceled' OR paid_until IS NULL)`
- `CHECK (state = 'past_due' OR past_due_since IS NULL)`
- `CHECK ((state = 'managed') = (managed_allowances IS NOT NULL))`
- `CHECK (state IN ('free', 'managed') OR plan_allowances IS NOT NULL)`
- `CHECK (outbound IN ('off', 'callbacks_and_reminders', 'all'))`
- `CHECK (jsonb_typeof(managed_allowances) = 'object')`
- `CHECK (jsonb_typeof(overage_prices) = 'object')`
- `CHECK (jsonb_typeof(plan_allowances) = 'object')`
- `INDEX (cycle_end)`

### `billing_periods`

Owner: **W1-LIM** (`packages/billing-limits`). Design: 8, 14.4, 14.7; contracts Q236; billing-limits QUESTIONS.md Q1, Q3. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

Each allowance cycle's allowance and counters (14.4). Ended cycles are kept as they were, for `billing.closeCycle` to rate (14.8; contracts Q236).

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `cycle_start` | `timestamptz` | no |  |  |
| `cycle_end` | `timestamptz` | no |  |  |
| `included_seconds` | `bigint` | no |  | The included seconds of the allowances that applied at the last count; answers compute it afresh (billing-limits QUESTIONS.md Q3). |
| `used_seconds` | `bigint` | no | `0` | Seconds counted against the allowance, inbound and outbound together. |
| `overage_seconds` | `bigint` | no | `0` | Seconds past the allowance, rated per cycle (14.4 "Overage minutes"). |
| `outbound_seconds` | `bigint` | no | `0` | Every counted outbound second, whoever paid: what outbound's 50% share is measured by (contracts Q118). |
| `own_key_seconds` | `bigint` | no | `0` |  |
| `segments` | `bigint` | no | `0` |  |
| `own_key_segments` | `bigint` | no | `0` |  |
| `transfers` | `bigint` | no | `0` |  |
| `reserved_seconds` | `bigint` | no | `0` | The outbound reservations held in this cycle and not yet settled (14.5). |
| `overage_minor` | `bigint` | no | `0` | The cycle's overage priced as the spending cap counts it (BL-8; contracts Q130), in `currency`. |
| `currency` | `text` | no |  |  |
| `inbound_blocked` | `bool` | no | `false` | Not set in Wave 1 (billing-limits QUESTIONS.md Q3). |
| `outbound_blocked` | `bool` | no | `false` | Not set in Wave 1 (billing-limits QUESTIONS.md Q3). |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (org_id, cycle_start)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `CHECK (cycle_end > cycle_start)`
- `CHECK (currency ~ '^[A-Z]{3}$')`
- `CHECK (included_seconds >= 0)`
- `CHECK (outbound_seconds >= 0)`
- `CHECK (overage_minor >= 0)`
- `CHECK (overage_seconds >= 0)`
- `CHECK (own_key_seconds >= 0)`
- `CHECK (own_key_segments >= 0)`
- `CHECK (reserved_seconds >= 0)`
- `CHECK (segments >= 0)`
- `CHECK (transfers >= 0)`
- `CHECK (used_seconds >= 0)`

### `billing_live_calls`

Owner: **W1-LIM** (`packages/billing-limits`). Design: 14.5 "Dialer", "During a call"; billing-limits QUESTIONS.md Q1. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

Each call in progress, with its outbound reservation and its latest reading; deleted when the call is counted. No foreign key to `calls`: the dialer reserves before it writes the call row (9.2), and a deleted call is still counted.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `call_id` | `text` | no |  |  |
| `direction` | `text` | no |  | `inbound` or `outbound`. |
| `paid_by` | `text` | no |  | `deployment` or `org`. |
| `reserved_seconds` | `int` | no | `0` | The outbound reservation it holds. |
| `connected_seconds` | `int` | no | `0` | The latest reading of its running clock. |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (org_id, call_id)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `CHECK (direction IN ('inbound', 'outbound'))`
- `CHECK (paid_by IN ('deployment', 'org'))`
- `CHECK (connected_seconds >= 0)`
- `CHECK (reserved_seconds >= 0)`

### `billing_counted_calls`

Owner: **W1-LIM** (`packages/billing-limits`). Design: 14.4, 14.5; contracts `BillingLimits.countCall`, Q261; billing-limits QUESTIONS.md Q1. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

What `countCall` counted for each call, so a second count answers what the first did.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `call_id` | `text` | no |  |  |
| `cycle_start` | `timestamptz` | no |  | The cycle it was counted in. |
| `direction` | `text` | no |  | `inbound` or `outbound`. |
| `paid_by` | `text` | no |  | `deployment` or `org`. |
| `allowance_seconds` | `int` | no |  |  |
| `overage_seconds` | `int` | no |  |  |
| `own_key_seconds` | `int` | no |  |  |
| `transfers` | `int` | no |  |  |
| `free` | `text` | yes |  | Why the call cost nothing, when it didn't: `rejected`, `unanswered` or `under_10_seconds`. |
| `counted_at` | `timestamptz` | no | `now()` |  |

Keys and constraints:

- `PRIMARY KEY (org_id, call_id)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `FOREIGN KEY (org_id, cycle_start) REFERENCES billing_periods (org_id, cycle_start)`
- `CHECK (direction IN ('inbound', 'outbound'))`
- `CHECK (paid_by IN ('deployment', 'org'))`
- `CHECK (free IN ('rejected', 'unanswered', 'under_10_seconds'))`
- `CHECK (allowance_seconds >= 0)`
- `CHECK (overage_seconds >= 0)`
- `CHECK (own_key_seconds >= 0)`
- `CHECK (transfers >= 0)`

### `billing_text_counts`

Owner: **W1-LIM** (`packages/billing-limits`). Design: 14.4 "Text segments"; billing-limits QUESTIONS.md Q1. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

Each text's last settled segment count, so a correction moves the cycle's counter by the difference.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `carrier_message_id` | `text` | no |  | The carrier's message ID, 1 to 200 characters. |
| `segments` | `int` | no |  |  |
| `paid_by` | `text` | no |  | `deployment` or `org`. |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (org_id, carrier_message_id)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `CHECK (length(carrier_message_id) BETWEEN 1 AND 200)`
- `CHECK (segments >= 0)`
- `CHECK (paid_by IN ('deployment', 'org'))`

### `billing_alerts`

Owner: **W1-LIM** (`packages/billing-limits`). Design: 14.5; contracts Q35; billing-limits QUESTIONS.md Q1. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

The allowance and cap alerts of each cycle, each at most once per cycle, and the outbox the billing managers' emails are sent from (`billing-limits.email_alert`).

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `balert_…` (core `newPrefixedId`). |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `cycle_start` | `timestamptz` | no |  |  |
| `kind` | `text` | no |  | `voice_80`, `voice_100`, `text_segments_80`, `text_segments_100`, `transfers_80`, `transfers_100` or `cap_reached`. |
| `data` | `jsonb` | no |  | The event's payload, as emitted (contracts Q35): what the email says. |
| `emailed_at` | `timestamptz` | yes |  | When the email job finished with it: sent, or nobody to send to (the operator was alerted). |
| `email_outcome` | `text` | yes |  | `sent` or `no_billing_managers`. |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (org_id, id)`
- `UNIQUE (org_id, cycle_start, kind)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `FOREIGN KEY (org_id, cycle_start) REFERENCES billing_periods (org_id, cycle_start)`
- `CHECK (kind IN ('voice_80', 'voice_100', 'text_segments_80', 'text_segments_100', 'transfers_80', 'transfers_100', 'cap_reached'))`
- `CHECK (jsonb_typeof(data) = 'object')`
- `CHECK (email_outcome IN ('sent', 'no_billing_managers'))`
- `INDEX (created_at) WHERE emailed_at IS NULL`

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
| `event_types` | `text[]` | no | `'{}'` |  |
| `enabled` | `bool` | no | `true` |  |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (org_id, id)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `CHECK (url ~ '^https://' AND char_length(url) <= 2000)`
- `CHECK (char_length(secret_last4) = 4)`
- `INDEX (org_id, id)`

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
| `status` | `text` | no | `'pending'` | `pending`, `delivered` or `failed`. |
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
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `FOREIGN KEY (endpoint_id) REFERENCES webhook_endpoints (id) ON DELETE CASCADE`
- `FOREIGN KEY (org_id, endpoint_id) REFERENCES webhook_endpoints (org_id, id) ON DELETE CASCADE`
- `CHECK (attempts >= 0)`
- `CHECK (status IN ('pending', 'delivered', 'failed'))`
- `INDEX (endpoint_id, id)`
- `INDEX (next_attempt_at) WHERE status = 'pending'`
- `INDEX (updated_at) WHERE status <> 'pending'`

### `safety_net_accounts`

Owner: **W1-SAFE** (`packages/safety-net`). Design: 9.1, IN-10; briefs Q24, Q25; safety-net Q6, Q8, Q11, Q14. Access: Platform only (`voice_platform_table`).

One row per Twilio account that holds Voice's trunks or numbers, the operator's and each organization's own: the Functions service, environment and Function deployed there, the hash of the code deployed (a new deploy only when it changes), the Sync service holding the account's map and list, the hash of each map item last pushed, and when the map was last confirmed (13.4: the map sync's dead man's switch). The import's progress through the account's list rides on it too.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `credential_id` | `text` | no |  | Primary key: `env:twilio` for the operator's account, or the `credentials` ID of an organization's own. |
| `sync_service_sid` | `text` | yes |  | The Sync service holding the map and the list. |
| `service_sid` | `text` | yes |  | The Functions service. |
| `environment_sid` | `text` | yes |  |  |
| `function_sid` | `text` | yes |  |  |
| `domain_name` | `text` | yes |  | The environment's domain; the Function's URL is `https://<domain_name>/safety-net`. |
| `url` | `text` | yes |  | The Function's URL, which the account's trunks and numbers fall back to. |
| `function_hash` | `text` | yes |  | SHA-256 of the code deployed. |
| `deployed_at` | `timestamptz` | yes |  |  |
| `map_item_hashes` | `jsonb` | no | `'{}'` | E.164 to SHA-256 of the item last written to the account's Sync map. |
| `map_checked_at` | `timestamptz` | yes |  | When every item of the map was last confirmed at Twilio. |
| `map_rewritten_at` | `timestamptz` | yes |  | The last daily rewrite of every item. |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |
| `calls_counted_through` | `bigint` | yes |  | The highest list index whose call item was counted (safety-net Q11). |
| `reported_through` | `bigint` | yes |  | The highest list index already reported to the operator (safety-net Q14). |

Keys and constraints:

- `PRIMARY KEY (credential_id)`
- `CHECK (url IS NULL OR url ~ '^https://')`

### `safety_net_voicemails`

Owner: **W1-SAFE** (`packages/safety-net`). Design: 8, 9.1, IN-10; briefs Q26; safety-net Q10, Q12, Q13. Access: Organization: `org_id` not null, forced row-level security (`voice_org_table`).

Voicemails the carrier safety net recorded, imported as messages. A row is inserted before the recording is fetched, and is done once `message_id` is set, in the transaction that calls `MessageService.recordVoicemail`. `phone_number_id` and `message_id` carry no foreign key: the number may be released and the message may go with the organization's transcripts, while the row stays the record that the voicemail was imported, so it is never imported again.

| Column | Type | Null | Default | Note |
| --- | --- | --- | --- | --- |
| `id` | `text` | no |  | Primary key: `vm_…` (core `newId`). |
| `org_id` | `text` | no |  | The kit's organization ID (6.4). References `orgs`; row-level security filters on it. |
| `phone_number_id` | `text` | no |  | The number called, one the account holds (safety-net Q13). |
| `from_number` | `text` | yes |  | E.164, or null when the caller ID was withheld or odd. |
| `carrier` | `text` | no |  |  |
| `carrier_call_id` | `text` | no |  | The call's SID, or the recording's when the item has none. |
| `recording_key` | `text` | yes |  | The MP3 in object storage; null when the carrier no longer had it (safety-net Q12), and cleared by the nightly purge once the object is gone from every store. |
| `duration_seconds` | `int` | yes |  |  |
| `received_at` | `timestamptz` | no |  | When the carrier recorded it. |
| `message_id` | `text` | yes |  | The message created on import. |
| `created_at` | `timestamptz` | no | `now()` | When the row was inserted. |
| `updated_at` | `timestamptz` | no | `now()` | When the row last changed; kept by the `voice_touch_updated_at` trigger. |

Keys and constraints:

- `PRIMARY KEY (id)`
- `UNIQUE (carrier, carrier_call_id)`
- `UNIQUE (org_id, id)`
- `FOREIGN KEY (org_id) REFERENCES orgs (id)`
- `CHECK (from_number ~ '^\+[1-9][0-9]{1,14}$')`
- `CHECK (duration_seconds >= 0)`
- `INDEX (org_id, received_at) WHERE recording_key IS NOT NULL`

### `pgboss.*`

Owner: **F5** (`packages/jobs`). Design: 8, 4.4. Access: The library's own schema.

pg-boss's own tables, in its own schema, created and migrated by pg-boss. A job's data carries IDs only; work that touches an organization opens `withOrg` inside the job.
