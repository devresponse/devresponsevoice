// PostgresTaskService against the TaskService contract suite (W2-TASK; contracts Q18, Q20, Q111, Q114,
// Q160, Q193, Q231, Q232) on Postgres 18, every feature on: each call in its own transaction, as the
// suite's concurrent claims need.

import { taskServiceContract } from '@devresponse/voice-contracts/suites';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { CALLBACK_DELAY_SECONDS, clearTasks, harness, seedOrgs, taskDriver } from './helpers.ts';

const database = useTestDatabase();

taskServiceContract('PostgresTaskService', {
  callbackDelaySeconds: CALLBACK_DELAY_SECONDS,
  create: async () => {
    await seedOrgs(database, 'org_tasks_contract_a', 'org_tasks_contract_b');
    await clearTasks(database);
    const h = harness();
    return { subject: h.service, driver: taskDriver(database, h) };
  },
});
