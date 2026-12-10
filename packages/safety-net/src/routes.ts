// W1-SAFE's route (design 10.4 "Messages", 9.1 "Safety net"): `GET /v1/messages/{id}/recording`
// plays a voicemail the safety net recorded. It redirects to a signed URL valid 5 minutes, served as
// an attachment, from the first store that holds the recording (contracts storesThatMayHold), as
// W1-API's `GET /v1/calls/{id}/recording` does, or answers the URL as JSON when asked with
// `Accept: application/json` (10.4 "Files"; api-kit `answerSignedUrl`). Decided by Yuri on
// 9 December 2026 (packages/contracts QUESTIONS.md Q266). It is implemented with the catalog's own
// route object, so its schema and scope stay as declared: reading messages, `voice.calls.read` or
// `voice.calls.manage`, which staff acting for the organization may do too.
//
// The voicemail is found by its `message_id` under `withOrg`, so another organization's message
// answers 404 like one that never was. A message the agent took on a call has no voicemail row, and
// the nightly purge clears `recording_key` once the organization's recording retention has passed
// (src/purge.ts): both answer 404. The lookup needs no index of its own: row-level security keeps it
// to the organization's rows, through `UNIQUE (org_id, id)`, and the safety net records only while
// Voice can't answer.

import { answerSignedUrl, calls, createRouter, services, signedUrlExpiry } from '@devresponse/voice-api-kit';
import { DomainError, storesThatMayHold, UPLOAD_LIMITS } from '@devresponse/voice-contracts';
import { orgDb, type VoiceDatabase, withOrg } from '@devresponse/voice-db';
import type { SafetyNetTables } from './tables.ts';

export const routes = createRouter();

routes.openapi(calls.getMessageRecording, async (c) => {
  const { id } = c.req.valid('param');
  const s = services(c);
  const voicemail = await withOrg(s.db, c.get('orgId'), (tx) =>
    orgDb<SafetyNetTables & VoiceDatabase>(tx)
      .selectFrom('safety_net_voicemails')
      .select(['id', 'recording_key'])
      .where('message_id', '=', id)
      .executeTakeFirst(),
  );
  const key = voicemail?.recording_key ?? null;
  if (voicemail === undefined || key === null) throw new DomainError('not_found', 'This message has no recording.');
  for (const { adapter } of storesThatMayHold(s.adapters)) {
    if ((await adapter.head(key)) !== null) {
      const expiresAt = signedUrlExpiry(s.now(), UPLOAD_LIMITS.SIGNED_GET_TTL_SECONDS);
      return answerSignedUrl(c, await adapter.signGet(key, UPLOAD_LIMITS.SIGNED_GET_TTL_SECONDS), expiresAt);
    }
  }
  s.logger.warn('a voicemail names a recording that is in no store', { voicemail: voicemail.id });
  throw new DomainError('not_found', 'This message has no recording.');
});
