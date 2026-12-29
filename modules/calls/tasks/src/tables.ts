// The calls module's table this package owns, from the generated types of db/migrations
// (`calls.tasks`, 20261229000200_calls_baseline.sql). Code reaches it inside `inModule(tx, 'calls')`.

import type { CallsTasksTable } from '@devresponse/voice-db';

export type CallTasksTable = CallsTasksTable;
