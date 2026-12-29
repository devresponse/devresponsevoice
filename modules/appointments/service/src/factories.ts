// The factory the composition root wires into `Services` (AGENTS.md "Services"; packages/api-kit
// README, "Reaching the database and other services"): `appointments`, the contracts'
// AppointmentService. The tool server (W1-TOOLS) and the dialer (W2-DIAL) read it as
// `domain(services, 'appointments')`. `messages` and `verification` are the calls module's
// (@devresponse/voice-calls-messages).

import type { Services } from '@devresponse/voice-api-kit';
import { PostgresAppointmentService } from './appointments.ts';
import { depsFromServices } from './deps.ts';

/**
 * The `appointments` service. It holds no state of its own, so one per process is enough; every
 * method runs in the transaction its caller passes, and reads the other services from `services`
 * when it runs (deps.ts), so it may be built before they are wired.
 */
export function createAppointmentService(services: Services): PostgresAppointmentService {
  return new PostgresAppointmentService({ deps: depsFromServices(services) });
}
