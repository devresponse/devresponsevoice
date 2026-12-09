// The operator's search index routes (design 10.4 "Search index"; 7.6; briefs QUESTIONS.md Q15;
// QUESTIONS.md Q40): the active adapter, every organization's spaces with their generations and
// counts, and the outbox's lag; and one organization's resync from the database (src/outbox.ts).

import { type createRouter, opsPlatform, services } from '@devresponse/voice-api-kit';
import { DomainError } from '@devresponse/voice-contracts';
import { queueReembed } from './jobs.ts';
import { resyncOrg, searchIndexView } from './outbox.ts';

type Router = ReturnType<typeof createRouter>;

export function registerSearchIndexRoutes(routes: Router): void {
  routes.openapi(opsPlatform.getSearchIndex, async (c) => c.json(await searchIndexView(services(c)), 200));

  // 202 once the rebuild is queued: each external index's space from Postgres, and the organization's
  // re-embed run, which gives any chunk without the active embedder's vector its vector (Q40).
  routes.openapi(opsPlatform.resyncSearchIndex, async (c) => {
    const { id } = c.req.valid('param');
    const s = services(c);
    const found = await resyncOrg(s, id, (tx) => queueReembed(s.jobs.send, tx, id));
    if (!found) throw new DomainError('not_found', 'No organization has that ID.');
    return c.json({ status: 'accepted' as const }, 202);
  });
}
