// Deleting a knowledge document and reading a deletion's evidence (design 10.4 "Knowledge",
// "Deletions"; 7.7 "Deletion"; src/deletion.ts).

import { type createRouter, files, services } from '@devresponse/voice-api-kit';
import { DomainError } from '@devresponse/voice-contracts';
import { withKnowledge } from './db.ts';
import { findDeletion, startDeletion } from './deletion.ts';
import { queueDeletion } from './jobs.ts';

type Router = ReturnType<typeof createRouter>;

export function registerDeletionRoutes(routes: Router): void {
  // Step 1 (QUESTIONS.md Q26): 202 with the deletion's ID, the same one again while it runs, and 404
  // once the document is a tombstone.
  routes.openapi(files.deleteKnowledgeDocument, async (c) => {
    const { id } = c.req.valid('param');
    const s = services(c);
    const { deletionId } = await withKnowledge(s.db, c.get('orgId'), (tx) =>
      startDeletion(s, tx, id, c.get('caller').userId, (inTx, task) => queueDeletion(s.jobs.send, inTx, task)),
    );
    return c.json({ deletion_id: deletionId }, 202);
  });

  // Any deletion of the organization: a document's, or its own purge's (subject `org`).
  routes.openapi(files.getDeletion, async (c) => {
    const { id } = c.req.valid('param');
    const { db } = services(c);
    const record = await withKnowledge(db, c.get('orgId'), (tx) => findDeletion(tx, id));
    if (record === null) throw new DomainError('not_found', 'This organization has no deletion with that ID.');
    return c.json(record, 200);
  });
}
