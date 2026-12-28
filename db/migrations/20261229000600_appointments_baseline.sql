-- appointments: services, availability and bookings, made from any channel (db/README.md,
-- "appointments"). Worker role: runner.
--
-- Links out of this module: org_id into core.orgs; contact_id into core.contacts; staff_id into
-- core.staff. The call, chat or message a booking came from is source_module and source_id, a
-- plain reference, so a booking can come from any channel.
--
-- Events (appointments.outbox): appointments.appointment.booked.v1, appointments.appointment.updated.v1,
-- appointments.appointment.cancelled.v1, appointments.change.requested.v1.

SELECT voice.create_module('appointments');

CREATE TABLE appointments.services (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  duration_minutes integer NOT NULL CHECK (duration_minutes > 0),
  description text,
  bookable boolean NOT NULL DEFAULT true,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id)
);
SELECT voice.track_updated_at('appointments.services');
SELECT voice.org_table('appointments.services');

CREATE TABLE appointments.availability_rules (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  service_id text,
  staff_id text,
  weekday integer NOT NULL,
  start_time time NOT NULL,
  end_time time NOT NULL,
  valid_from date,
  valid_to date,
  slot_minutes integer CHECK (slot_minutes > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, service_id) REFERENCES appointments.services (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, staff_id) REFERENCES core.staff (org_id, id) ON DELETE CASCADE,
  CHECK (weekday BETWEEN 0 AND 6 AND start_time < end_time),
  CHECK (valid_from IS NULL OR valid_to IS NULL OR valid_from <= valid_to)
);
CREATE INDEX availability_rules_org_weekday ON appointments.availability_rules (org_id, weekday);
SELECT voice.track_updated_at('appointments.availability_rules');
SELECT voice.org_table('appointments.availability_rules');

CREATE TABLE appointments.appointments (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  contact_id text NOT NULL,
  service_id text NOT NULL,
  staff_id text,
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('requested', 'booked', 'confirmed', 'cancelled')),
  reminder_call boolean NOT NULL DEFAULT false,
  source_module text,
  source_id text,
  slot_key text,
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, contact_id) REFERENCES core.contacts (org_id, id),
  FOREIGN KEY (org_id, service_id) REFERENCES appointments.services (org_id, id),
  FOREIGN KEY (org_id, staff_id) REFERENCES core.staff (org_id, id) ON DELETE SET NULL (staff_id),
  CHECK (starts_at < ends_at),
  CONSTRAINT appointments_source_pair CHECK ((source_module IS NULL) = (source_id IS NULL))
);
CREATE UNIQUE INDEX appointments_slot_held ON appointments.appointments (org_id, slot_key)
  WHERE slot_key IS NOT NULL AND status <> 'cancelled';
CREATE INDEX appointments_org_starts ON appointments.appointments (org_id, starts_at);
CREATE INDEX appointments_org_contact ON appointments.appointments (org_id, contact_id, starts_at);
CREATE INDEX appointments_org_staff ON appointments.appointments (org_id, staff_id, starts_at) WHERE staff_id IS NOT NULL;
CREATE INDEX appointments_org_source ON appointments.appointments (org_id, source_module, source_id) WHERE source_id IS NOT NULL;
SELECT voice.track_updated_at('appointments.appointments');
SELECT voice.track_version('appointments.appointments');
SELECT voice.org_table('appointments.appointments');

-- A change asked for in a conversation, waiting for the team (request mode).
CREATE TABLE appointments.change_requests (
  id text PRIMARY KEY,
  org_id text NOT NULL,
  appointment_id text NOT NULL,
  action text NOT NULL CHECK (action IN ('cancel', 'reschedule', 'confirm')),
  slot_id text,
  source_module text NOT NULL,
  source_id text NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  handled_at timestamptz,
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  FOREIGN KEY (org_id, appointment_id) REFERENCES appointments.appointments (org_id, id) ON DELETE CASCADE,
  CHECK ((action = 'reschedule') = (slot_id IS NOT NULL))
);
CREATE INDEX change_requests_appointment ON appointments.change_requests (org_id, appointment_id, requested_at);
SELECT voice.org_table('appointments.change_requests');

-- Each change the agent made through a tool, keyed by its input, so a retried tool call changes once.
CREATE TABLE appointments.tool_changes (
  id bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  org_id text NOT NULL,
  source_module text NOT NULL,
  source_id text NOT NULL,
  appointment_id text NOT NULL,
  input_key text NOT NULL,
  version bigint NOT NULL,
  result text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, source_module, source_id, input_key),
  FOREIGN KEY (org_id, appointment_id) REFERENCES appointments.appointments (org_id, id) ON DELETE CASCADE
);
SELECT voice.org_table('appointments.tool_changes', true);
SELECT voice.platform_may_purge('appointments.tool_changes');
