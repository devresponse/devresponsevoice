// W1-APPT's jobs (AGENTS.md rule 4). Job data carries IDs only.
// - `appointments.staff_email`: one call's staff email (staff-emails.ts; 10.4 "Staff emails").
// The safety-net voicemail's email and the messages' retention purge are the calls module's
// (@devresponse/voice-calls-messages).

import { staffEmailJob } from './staff-emails.ts';

export { staffEmailJob };

export const jobs = [staffEmailJob];
