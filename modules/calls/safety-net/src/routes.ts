// W1-SAFE's route (design 10.4 "Messages", 9.1 "Safety net"): `GET /v1/messages/{id}/recording`
// plays a voicemail the safety net recorded. It redirects to a signed URL valid 5 minutes, served as
// an attachment, from the first store that holds the recording (contracts storesThatMayHold), as
// W1-API's `GET /v1/calls/{id}/recording` does, or answers the URL as JSON when asked with
// `Accept: application/json` (10.4 "Files"; api-kit `answerSignedUrl`). Decided by Yuri on
// 9 December 2026 (packages/contracts QUESTIONS.md Q266). It is implemented with the catalog's own
// route object, so its schema and scope stay as declared: reading messages, `voice.calls.read` or
// `voice.calls.manage`, which staff acting for the organization may do too.
//
// The voicemail is found through the message, the calls module's callback request whose
// `voicemail_id` names it (`calls.callback_requests` joined to `calls.voicemails`, source
// `safety_net`), under `withOrg` as the calls module, so another organization's message answers 404
// like one that never was. A message the agent took on a call has no voicemail, and the nightly purge
// clears `recording_key` once the organization's recording retention has passed (src/purge.ts): both
// answer 404. Both lookups go by primary key.

import { answerSignedUrl, calls, createRouter, services, signedUrlExpiry } from '@devresponse/voice-api-kit';
import { DomainError, storesThatMayHold, UPLOAD_LIMITS } from '@devresponse/voice-contracts';
import { inModule, withOrg } from '@devresponse/voice-db';
import { SAFETY_NET_SOURCE } from './tables.ts';

export const routes = createRouter();

routes.openapi(calls.getMessageRecording, async (c) => {
  const { id } = c.req.valid('param');
  const s = services(c);
  const voicemail = await withOrg(s.db, c.get('orgId'), (tx) =>
    inModule(tx, 'calls', (trx) =>
      trx
        .selectFrom('calls.callback_requests as m')
        .innerJoin('calls.voicemails as v', (join) =>
          join.onRef('v.org_id', '=', 'm.org_id').onRef('v.id', '=', 'm.voicemail_id'),
        )
        .select(['v.id', 'v.recording_key'])
        .where('m.id', '=', id)
        .where('v.source', '=', SAFETY_NET_SOURCE)
        .executeTakeFirst(),
    ),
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
