-- Staff emails (W1-APPT; design 10.4 "Staff emails"; contracts Q241, Q243; QUESTIONS.md Q18).
--
-- call_staff_emails: what a call's staff email has already told, as counts, so a later run for the
-- same call (a change made after the email went) tells only what is new, and a retried run sends
-- nothing twice. IDs and counts only, never the caller's details. Goes with its call.

CREATE TABLE call_staff_emails (
  org_id text NOT NULL REFERENCES orgs (id),
  call_id text NOT NULL,
  messages int NOT NULL DEFAULT 0 CHECK (messages >= 0),
  bookings int NOT NULL DEFAULT 0 CHECK (bookings >= 0),
  changes int NOT NULL DEFAULT 0 CHECK (changes >= 0),
  -- `sent`, or `no_recipients` when the organization had nobody to email (an error line was logged).
  outcome text NOT NULL CHECK (outcome IN ('sent', 'no_recipients')),
  sent_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, call_id),
  FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE CASCADE
);
SELECT voice_track_updated_at('call_staff_emails');
SELECT voice_org_table('call_staff_emails');
