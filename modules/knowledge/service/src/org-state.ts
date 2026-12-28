// Whether an organization still takes knowledge work (QUESTIONS.md Q37, Q42). The kit's deletion of an
// organization (`orgs.kit_status`, contracts Q255) is final for Voice: the organization takes no calls,
// and its purge comes once its transcript retention has passed since the deletion (7.7 "Organization
// purge"; modules/core/org-api src/org-purge.ts). Until then its knowledge waits as it is: nothing is sent
// to an external index for it, and nothing is embedded for it, which would only spend the embedder's
// money on knowledge no call will search.

import type { Services } from '@devresponse/voice-api-kit';
import { platformDb, withPlatform } from '@devresponse/voice-db';

/** `live` (active or suspended, which may come back), `deleted` by the kit, or `missing` altogether. */
export type OrgState = 'live' | 'deleted' | 'missing';

export async function orgState(s: Pick<Services, 'db'>, orgId: string): Promise<OrgState> {
  const org = await withPlatform(s.db, (tx) =>
    platformDb(tx).selectFrom('orgs').select('kit_status').where('id', '=', orgId).executeTakeFirst(),
  );
  if (org === undefined) return 'missing';
  return org.kit_status === 'deleted' ? 'deleted' : 'live';
}
