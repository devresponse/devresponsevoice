// The jobs' environment variables (core config.ts; AGENTS.md rule 4). The edge sends jobs and the
// runner sends and works them (design 6.2), so both read these; the parser never touches jobs (7.7).
// The database itself is DATABASE_URL, owned by packages/db.

import { defineEnv, intVar } from '@devresponse/voice-core';

export const env = defineEnv({
  roles: ['edge', 'runner'],
  vars: {
    /** Connections in pg-boss's own pool, per process, apart from the service's pool (DATABASE_POOL_MAX). */
    JOBS_POOL_MAX: intVar({ min: 2, max: 50, default: 4 }),
    /** How often each queue's worker looks for jobs when it found none, in milliseconds (pg-boss's minimum is 500). */
    JOBS_POLL_INTERVAL_MS: intVar({ min: 500, max: 60_000, default: 2_000 }),
    /** How long the runner waits for running jobs on shutdown before it gives up on them, in milliseconds. */
    JOBS_STOP_TIMEOUT_MS: intVar({ min: 1_000, max: 600_000, default: 30_000 }),
  },
});
