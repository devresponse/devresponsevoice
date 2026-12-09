// PostgresMessageService against the MessageService contract suite (W1-APPT; 10.3 takeMessage;
// contracts QUESTIONS.md Q18 and Q234) on Postgres 18, each call in its own transaction. The
// TaskService is the contracts' FakeTaskService; a failed callback runs a failing SQL statement
// (helpers.ts RecordingCallbacks), so the suite's "the message is kept" also proves the savepoint.

import { messageServiceContract } from '@devresponse/voice-contracts/suites';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { clearAppointments, harness, messageDriver } from './helpers.ts';

const database = useTestDatabase();

messageServiceContract('PostgresMessageService', {
  create: async () => {
    await database.ready();
    await clearAppointments(database);
    const h = harness();
    return { subject: h.messages, driver: messageDriver(database, h) };
  },
});
