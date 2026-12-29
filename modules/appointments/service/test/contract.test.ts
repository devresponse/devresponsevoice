// PostgresAppointmentService against the AppointmentService contract suite (W1-APPT; 10.3; contracts
// Q21, Q22, Q137) on Postgres 18, each call in its own transaction, as the suite's double booking
// needs. Openings are seeded as availability rules of one date each (helpers.ts).

import { appointmentServiceContract } from '@devresponse/voice-contracts/suites';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { appointmentDriver, clearAppointments, harness } from './helpers.ts';

const database = useTestDatabase();

appointmentServiceContract('PostgresAppointmentService', {
  create: async () => {
    await database.ready();
    await clearAppointments(database);
    const h = harness();
    return { subject: h.appointments, driver: appointmentDriver(database, h) };
  },
});
