-- Appointments (W1-APPT; design 8, 10.3, 10.4, IN-3, IN-5; packages/db SCHEMA.md `appointments`,
-- `availability_rules` and `appointment_change_requests`; contracts src/domains/appointments.ts).
--
-- - staff: the people appointments are with, whom findOpenings' `staff` names. SCHEMA.md has no
--   table for them (QUESTIONS.md Q1).
-- - availability_rules: weekly windows, in the organization's time zone, from which findOpenings
--   builds slots. `slot_minutes` is ours (Q2).
-- - appointments: the bookings. `name`, `slot_key` and `version` are ours (Q3).
-- - appointment_change_requests: changes callers asked for that wait for the staff (contracts Q241).
-- - appointment_tool_changes: what changeAppointment answered on a call, so a retried tool call
--   changes nothing more (Q4).

CREATE TABLE staff (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs (id),
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id)
);
CREATE INDEX staff_org_name ON staff (org_id, lower(btrim(name)));
SELECT voice_track_updated_at('staff');
SELECT voice_org_table('staff');

CREATE TABLE availability_rules (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs (id),
  -- The service the window is for (a W1-KNOW service fact); null for every service.
  service_id text,
  -- Who the slots are with; null when it doesn't matter.
  staff_id text,
  -- 0 (Sunday) to 6.
  weekday int NOT NULL,
  start_time time NOT NULL,
  -- 24:00:00 is midnight at the end of the day.
  end_time time NOT NULL,
  -- The first and last dates the rule holds, inclusive; null for no bound.
  valid_from date,
  valid_to date,
  -- How long each slot is; null: the service's duration, or the whole window when it has none (Q2).
  slot_minutes int CHECK (slot_minutes > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, staff_id) REFERENCES staff (org_id, id) ON DELETE CASCADE,
  CHECK (weekday BETWEEN 0 AND 6 AND start_time < end_time),
  CHECK (valid_from IS NULL OR valid_to IS NULL OR valid_from <= valid_to)
);
CREATE INDEX availability_rules_org_weekday ON availability_rules (org_id, weekday);
SELECT voice_track_updated_at('availability_rules');
SELECT voice_org_table('availability_rules');

CREATE TABLE appointments (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs (id),
  contact_id text NOT NULL,
  -- The service fact (W1-KNOW), read through KnowledgeService.findService.
  service_id text NOT NULL,
  staff_id text,
  -- The name it is under, as the caller or the organization gave it.
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  status text NOT NULL,
  reminder_call bool NOT NULL DEFAULT false,
  -- The call it was booked on.
  call_id text,
  -- The slot it holds (findOpenings' slot ID); null for a time of its own, which holds none.
  slot_key text,
  -- Grows with every change, so a retried change is told from a new one.
  version int NOT NULL DEFAULT 0 CHECK (version >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, contact_id) REFERENCES contacts (org_id, id),
  FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE SET NULL (call_id),
  FOREIGN KEY (org_id, staff_id) REFERENCES staff (org_id, id) ON DELETE SET NULL (staff_id),
  CHECK (status IN ('requested', 'booked', 'confirmed', 'cancelled')),
  CHECK (starts_at < ends_at)
);
-- A slot is never promised twice (contracts Q137): two bookings of one slot at the same time end
-- with one appointment, the other insert finding the slot taken.
CREATE UNIQUE INDEX appointments_slot_held ON appointments (org_id, slot_key)
  WHERE slot_key IS NOT NULL AND status <> 'cancelled';
CREATE INDEX appointments_org_starts ON appointments (org_id, starts_at);
CREATE INDEX appointments_org_contact ON appointments (org_id, contact_id, starts_at);
CREATE INDEX appointments_org_staff ON appointments (org_id, staff_id, starts_at) WHERE staff_id IS NOT NULL;
CREATE INDEX appointments_org_call ON appointments (org_id, call_id) WHERE call_id IS NOT NULL;
SELECT voice_track_updated_at('appointments');
SELECT voice_org_table('appointments');

CREATE TABLE appointment_change_requests (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs (id),
  appointment_id text NOT NULL,
  action text NOT NULL CHECK (action IN ('cancel', 'reschedule', 'confirm')),
  -- The slot asked for, on a reschedule. It isn't held.
  slot_id text,
  call_id text NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  -- Insertion order, which orders requests made at the same instant (Q3).
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  FOREIGN KEY (org_id, appointment_id) REFERENCES appointments (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE CASCADE,
  CHECK ((action = 'reschedule') = (slot_id IS NOT NULL))
);
CREATE INDEX appointment_change_requests_appointment ON appointment_change_requests (org_id, appointment_id, requested_at);
SELECT voice_org_table('appointment_change_requests', true);
-- The platform deletes them with their appointment's organization (purge) and in tests.
SELECT voice_platform_may_purge('appointment_change_requests');

CREATE TABLE appointment_tool_changes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs (id),
  call_id text NOT NULL,
  appointment_id text NOT NULL,
  -- The tool input, as JSON [action, slot, mode].
  input_key text NOT NULL,
  -- The appointment's version after the change: a retry answers `result` only while it still holds.
  version int NOT NULL,
  result text NOT NULL CHECK (result IN ('cancelled', 'rescheduled', 'confirmed', 'requested')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, call_id, appointment_id, input_key),
  FOREIGN KEY (org_id, appointment_id) REFERENCES appointments (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE CASCADE
);
SELECT voice_org_table('appointment_tool_changes');
