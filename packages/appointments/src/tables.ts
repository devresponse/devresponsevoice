// Kysely types of W1-APPT's own tables (migrations/; packages/db SCHEMA.md `appointments`,
// `availability_rules`, `appointment_change_requests`; QUESTIONS.md Q1 to Q4). pg answers `time`
// columns as strings (HH:MM:SS) and `date` columns as local-midnight Dates, so dates are read with
// `::text` (rules.ts), never as Dates.

import type { ColumnType, Generated } from 'kysely';

type Timestamp = ColumnType<Date, Date | string, Date | string>;
type TimestampDefault = ColumnType<Date, Date | string | undefined, Date | string>;
type NullableDateColumn = ColumnType<string | Date | null, string | null | undefined, string | null>;

export interface StaffTable {
  id: string;
  org_id: string;
  name: string;
  created_at: TimestampDefault;
  updated_at: TimestampDefault;
}

export interface AvailabilityRulesTable {
  id: string;
  org_id: string;
  service_id: string | null;
  staff_id: string | null;
  weekday: number;
  /** HH:MM:SS. */
  start_time: string;
  /** HH:MM:SS; 24:00:00 is midnight at the end of the day. */
  end_time: string;
  valid_from: NullableDateColumn;
  valid_to: NullableDateColumn;
  slot_minutes: number | null;
  created_at: TimestampDefault;
  updated_at: TimestampDefault;
}

export interface AppointmentsTable {
  id: string;
  org_id: string;
  contact_id: string;
  service_id: string;
  staff_id: string | null;
  name: string;
  starts_at: Timestamp;
  ends_at: Timestamp;
  status: string;
  reminder_call: ColumnType<boolean, boolean | undefined, boolean>;
  call_id: string | null;
  slot_key: string | null;
  version: ColumnType<number, number | undefined, number>;
  created_at: TimestampDefault;
  updated_at: TimestampDefault;
}

export interface AppointmentChangeRequestsTable {
  id: string;
  org_id: string;
  appointment_id: string;
  action: string;
  slot_id: string | null;
  call_id: string;
  requested_at: TimestampDefault;
  seq: Generated<string>;
}

export interface AppointmentToolChangesTable {
  id: Generated<string>;
  org_id: string;
  call_id: string;
  appointment_id: string;
  input_key: string;
  version: number;
  result: string;
  created_at: TimestampDefault;
}

/** packages/db SCHEMA.md `messages` (migrations/20261209190000_appointments_messages.sql). */
export interface MessagesTable {
  id: string;
  org_id: string;
  call_id: string | null;
  contact_id: string | null;
  from_number: string | null;
  name: string | null;
  callback_number: string | null;
  body: string;
  urgent: ColumnType<boolean, boolean | undefined, boolean>;
  /** contracts MessageCallback. */
  callback: string;
  callback_task_id: string | null;
  handled_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  created_at: TimestampDefault;
  updated_at: TimestampDefault;
  /** contracts MessageSource: `call` (the default), `voicemail` (contracts Q266) or `chat` (Q276). */
  source: ColumnType<string, string | undefined, string>;
  /** The text chat it was left in, and the email address its visitor gave (Q276). */
  chat_conversation_id: string | null;
  email: string | null;
}

/** packages/db SCHEMA.md `contact_pins`. */
export interface ContactPinsTable {
  contact_id: string;
  org_id: string;
  /** A slow hash (pins.ts), never the digits. */
  pin_hash: string;
  wrong_entries: ColumnType<number, number | undefined, number>;
  locked_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  set_by: string;
  created_at: TimestampDefault;
  updated_at: TimestampDefault;
}

/** packages/db SCHEMA.md `contact_text_codes`. */
export interface ContactTextCodesTable {
  id: Generated<string>;
  org_id: string;
  contact_id: string;
  call_id: string;
  sent_at: TimestampDefault;
}

/** A call's verification (QUESTIONS.md Q13). */
export interface CallVerificationsTable {
  org_id: string;
  call_id: string;
  attempts_left: number;
  subject_confirmed: ColumnType<boolean, boolean | undefined, boolean>;
  proof: string | null;
  pending_method: 'pin' | 'text_code' | null;
  pending_contact_id: string | null;
  pending_since: Date | null;
  pending_code_hash: string | null;
  created_at: TimestampDefault;
  updated_at: TimestampDefault;
}

/** Each contact a call verified, in order (`seq`; QUESTIONS.md Q13). */
export interface CallVerifiedContactsTable {
  seq: Generated<string>;
  org_id: string;
  call_id: string;
  contact_id: string;
  method: 'pin' | 'text_code' | 'confirm_subject';
  verified_at: Timestamp;
}

/** What a call's staff email already told (migrations/20261209210000_appointments_staff_emails.sql). */
export interface CallStaffEmailsTable {
  org_id: string;
  call_id: string;
  messages: ColumnType<number, number | undefined, number>;
  bookings: ColumnType<number, number | undefined, number>;
  changes: ColumnType<number, number | undefined, number>;
  outcome: 'sent' | 'no_recipients';
  sent_at: Timestamp;
  created_at: TimestampDefault;
  updated_at: TimestampDefault;
}

export interface AppointmentTables {
  staff: StaffTable;
  availability_rules: AvailabilityRulesTable;
  appointments: AppointmentsTable;
  appointment_change_requests: AppointmentChangeRequestsTable;
  appointment_tool_changes: AppointmentToolChangesTable;
  messages: MessagesTable;
  contact_pins: ContactPinsTable;
  contact_text_codes: ContactTextCodesTable;
  call_verifications: CallVerificationsTable;
  call_verified_contacts: CallVerifiedContactsTable;
  call_staff_emails: CallStaffEmailsTable;
}
