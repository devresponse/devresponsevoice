-- Where a message came from (W1-APPT, added by the integrator; contracts MessageSource,
-- QUESTIONS.md Q147 and Q266): `call`, taken by the agent on a call (takeMessage), or `voicemail`, a
-- voicemail the safety net recorded while Voice couldn't answer, imported by W1-SAFE's job through
-- MessageService.recordVoicemail (IN-10). A voicemail has no call, and a call's message loses its call
-- when the call is deleted (SCHEMA.md `calls`), so call_id alone can't tell the two apart. Every
-- existing row was taken on a call.

ALTER TABLE messages ADD COLUMN source text NOT NULL DEFAULT 'call';
ALTER TABLE messages
  ADD CONSTRAINT messages_source_check CHECK (source IN ('call', 'voicemail')),
  ADD CONSTRAINT messages_voicemail_no_call CHECK (source = 'call' OR call_id IS NULL);
