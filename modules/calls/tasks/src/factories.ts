// The factory the composition root wires into `Services` as `tasks` (AGENTS.md "Services"; packages/
// api-kit README, "Reaching the database and other services"). The message service (W1-APPT), the
// tool server (W1-TOOLS), call setup (W1-SETUP), the runner (W1-RUN) and the dialer (W2-DIAL) read it
// as `domain(services, 'tasks')`.

import type { Services } from '@devresponse/voice-api-kit';
import { depsFromServices } from './deps.ts';
import { PostgresTaskService, type TaskMayCall } from './service.ts';

export interface TaskServiceFactoryOptions {
  /** Seconds before a callback may first be dialled: 900 (contracts Q111). */
  callbackDelaySeconds: number;
  /**
   * mayCall as the service asks it when a task is made (briefs Q38): `outboundDisabledMayCall` in
   * Wave 1, W2-DIAL's gatherer over W2-RULES's mayCall from Wave 2.
   */
  mayCall: TaskMayCall;
}

/**
 * The `tasks` service. It holds no state of its own, so one per process is enough; every method runs
 * in the transaction its caller passes, and reads the other services from `services` when it runs
 * (deps.ts), so it may be built before they are wired.
 */
export function createTaskService(services: Services, options: TaskServiceFactoryOptions): PostgresTaskService {
  return new PostgresTaskService({ deps: depsFromServices(services), ...options });
}
