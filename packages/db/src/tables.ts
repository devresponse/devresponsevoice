// Kysely types of the shared tables (migrations/; SCHEMA.md). A package that owns other tables
// declares their types in its own code and widens the database type with `db.withTables<...>()` or
// `orgDb<MyTables & VoiceDatabase>(tx)`, so no package edits this list (AGENTS.md rule 4).
//
// `Generated` columns may be left out on insert. bigint columns read back as strings (database.ts).

import type { ColumnType, Generated, JSONColumnType } from 'kysely';

/** A `timestamptz`: read as a Date, written as a Date or an ISO string. */
export type Timestamp = ColumnType<Date, Date | string, Date | string>;
/** A `timestamptz` with a default. */
export type TimestampDefault = ColumnType<Date, Date | string | undefined, Date | string>;
/** A bigint: read as a string, so nothing loses precision. */
export type Int8 = ColumnType<string, string | number | bigint, string | number | bigint>;
/** A generated bigint identity: read as a string, never written. */
export type Int8Identity = ColumnType<string, never, never>;
/**
 * A JSON column with a default: a select reads `T`, an insert may leave it out or give JSON text, an update
 * gives JSON text. `Generated<JSONColumnType<T>>` left a select's type wrapped (org-api QUESTIONS.md Q17).
 */
export type JsonDefault<T> = ColumnType<T, string | undefined, string>;

export interface OrgsTable {
  id: string;
  name: string;
  timezone: string;
  locale: string;
  outbound_enabled_at: Timestamp | null;
  outbound_terms_version: string | null;
  outbound_route_order: string[] | null;
  auto_callback: Generated<boolean>;
  backup_number: string | null;
  safety_net_mode: Generated<'forward' | 'voicemail' | 'message'>;
  recording_retention_days: number | null;
  transcript_retention_days: number | null;
  operator_suspended_at: Timestamp | null;
  kit_status: Generated<'active' | 'suspended' | 'deleted'>;
  kit_status_at: Timestamp | null;
  kit_synced_at: Timestamp | null;
  created_at: TimestampDefault;
  updated_at: TimestampDefault;
  // Added after the first migration, so after the timestamps (contracts Q252).
  /** contracts `OrgCallingWindow`, or null when the organization set none. */
  outbound_window: JSONColumnType<
    { weekdays: { start: string; end: string } | null; weekends: { start: string; end: string } | null } | null,
    string | null | undefined,
    string | null
  >;
  outbound_calls_at_once: number | null;
  outbound_calls_per_day: number | null;
  outbound_minutes_percent: number | null;
  outbound_leave_voicemail: Generated<boolean>;
}

export interface AgentsTable {
  id: string;
  org_id: string;
  name: string;
  voices: JsonDefault<Record<string, string>>;
  languages: Generated<string[]>;
  greeting: string | null;
  greeting_upload_id: string | null;
  extra_instructions: string | null;
  transfer_targets: JsonDefault<Array<{ name: string; e164: string }>>;
  deleted_at: Timestamp | null;
  created_at: TimestampDefault;
  updated_at: TimestampDefault;
}

export interface TrunksTable {
  id: string;
  org_id: string | null;
  carrier: string;
  carrier_trunk_id: string;
  origination: JsonDefault<Array<{ uri: string; priority: number }>>;
  termination_uri: string | null;
  credential_id: string;
  disaster_recovery_url: string | null;
  created_at: TimestampDefault;
  updated_at: TimestampDefault;
  /** The trunk's name at the carrier (`TrunkSpec.name`; contracts Q250). */
  name: string;
  /** The carrier's credential list of the termination (`TrunkSpec.termination.credentialRef`), or null. */
  termination_credential_ref: string | null;
}

export interface PhoneNumbersTable {
  id: string;
  org_id: string;
  agent_id: string | null;
  e164: string;
  carrier: string;
  carrier_number_id: string;
  credential_id: string;
  trunk_id: string | null;
  verified_caller_id_on: Generated<string[]>;
  created_at: TimestampDefault;
  updated_at: TimestampDefault;
}

export interface ContactsTable {
  id: string;
  org_id: string;
  e164: string | null;
  name: string | null;
  email: string | null;
  timezone: string | null;
  locale: string | null;
  blocked_at: Timestamp | null;
  created_at: TimestampDefault;
  updated_at: TimestampDefault;
}

export interface CallsTable {
  id: string;
  org_id: string;
  agent_id: string;
  direction: 'inbound' | 'outbound';
  from_number: string | null;
  to_number: string;
  phone_number_id: string | null;
  engine: string;
  engine_call_id: string | null;
  carrier: string | null;
  carrier_call_id: string | null;
  route: string | null;
  credential_id: string | null;
  credential_version: number | null;
  task_id: string | null;
  status: string;
  outcome: string | null;
  started_at: TimestampDefault;
  answered_at: Timestamp | null;
  ended_at: Timestamp | null;
  billed_seconds: Generated<number>;
  recording_key: string | null;
  summary: string | null;
  created_at: TimestampDefault;
  updated_at: TimestampDefault;
  // Added after the first migration, so after the timestamps (contracts Q252).
  archived_at: Timestamp | null;
  contact_id: string | null;
}

export interface CallAttemptLegsTable {
  id: string;
  org_id: string;
  call_id: string;
  seq: number;
  route: string;
  credential_id: string | null;
  credential_version: number | null;
  engine_call_id: string | null;
  carrier_call_id: string | null;
  failure_class: 'pre_ring' | 'config' | 'auth' | 'rate_limited' | null;
  failure_kind: string | null;
  detail: string | null;
  started_at: TimestampDefault;
  ended_at: Timestamp | null;
}

export interface CallTurnsTable {
  org_id: string;
  call_id: string;
  seq: number;
  speaker: 'caller' | 'agent';
  text: string;
  at_ms: number;
  created_at: TimestampDefault;
}

export interface CallStateTable {
  call_id: string;
  org_id: string;
  holder: string | null;
  epoch: Generated<Int8>;
  lease_until: Timestamp | null;
  state: JsonDefault<Record<string, unknown>>;
  created_at: TimestampDefault;
  updated_at: TimestampDefault;
}

export interface CallCommandsTable {
  id: string;
  org_id: string;
  call_id: string;
  kind: string;
  payload: JsonDefault<Record<string, unknown>>;
  status: Generated<string>;
  handled_at: Timestamp | null;
  created_at: TimestampDefault;
  updated_at: TimestampDefault;
}

export interface UsageTable {
  id: Int8Identity;
  org_id: string;
  kind: 'voice_in_seconds' | 'voice_out_seconds' | 'transfers' | 'sms' | 'amd';
  quantity: Int8;
  call_id: string | null;
  vendor: string;
  paid_by: 'deployment' | 'org';
  at: TimestampDefault;
}

export interface EventsTable {
  id: Int8Identity;
  /** The writing transaction, as a decimal string. */
  xid: ColumnType<string, never, never>;
  org_id: string | null;
  type: string;
  payload: JSONColumnType<Record<string, unknown>>;
  at: TimestampDefault;
}

export interface AuditLogTable {
  id: Int8Identity;
  org_id: string | null;
  at: TimestampDefault;
  actor: string;
  actor_source: string;
  act_as: Generated<boolean>;
  method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  route: string;
  target_id: string | null;
  status: number;
  request_id: string | null;
}

export interface VendorBindingsTable {
  dependency: string;
  adapter_order: string[];
  levels: JSONColumnType<Record<string, 'coded' | 'ready' | 'live'>>;
  mode: 'auto' | 'manual';
  active: string;
  switched_at: Timestamp | null;
  switched_by: string | null;
  reason: string | null;
  created_at: TimestampDefault;
  updated_at: TimestampDefault;
}

export interface VendorHealthTable {
  id: Int8Identity;
  dependency: string;
  adapter: string;
  account_kind: 'default' | 'org';
  org_id: string | null;
  credential_id: string | null;
  ok: boolean;
  failure_kind: string | null;
  latency_ms: number;
  probe: Generated<boolean>;
  at: Timestamp;
}

export interface DeletionsTable {
  id: string;
  org_id: string;
  subject: 'knowledge_document' | 'org';
  subject_id: string;
  actor: string;
  status: Generated<'running' | 'verified' | 'failed'>;
  requested_at: TimestampDefault;
  verified_at: Timestamp | null;
  stores: JsonDefault<unknown[]>;
  created_at: TimestampDefault;
  updated_at: TimestampDefault;
}

/**
 * A dead man's switch's newest report (switches.ts; 13.4). Written only through the SQL function
 * `voice_report_dead_mans_switch`.
 */
export interface DeadMansSwitchesTable {
  name: string;
  age_ms: ColumnType<string, string | number | bigint | undefined, string | number | bigint>;
  reported_at: TimestampDefault;
}

/**
 * A volume's newest report of what it holds (volumes.ts; 13.4; docs/briefs/QUESTIONS.md Q44).
 * Written only through the SQL function `voice_report_volume`.
 */
export interface VolumeReportsTable {
  volume: string;
  used_bytes: ColumnType<string, string | number | bigint, string | number | bigint>;
  size_bytes: ColumnType<string | null, string | number | bigint | null | undefined, string | number | bigint | null>;
  reported_at: TimestampDefault;
}

/** The shared tables F2 creates. */
export interface VoiceDatabase {
  orgs: OrgsTable;
  agents: AgentsTable;
  trunks: TrunksTable;
  phone_numbers: PhoneNumbersTable;
  contacts: ContactsTable;
  calls: CallsTable;
  call_attempt_legs: CallAttemptLegsTable;
  call_turns: CallTurnsTable;
  call_state: CallStateTable;
  call_commands: CallCommandsTable;
  usage: UsageTable;
  events: EventsTable;
  audit_log: AuditLogTable;
  vendor_bindings: VendorBindingsTable;
  vendor_health: VendorHealthTable;
  deletions: DeletionsTable;
  dead_mans_switches: DeadMansSwitchesTable;
  volume_reports: VolumeReportsTable;
}
