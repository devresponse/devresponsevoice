// Core's environment variables (config.ts). Every role logs, the parser included.

import { defineEnv } from './config.ts';
import { LogLevelSchema } from './logger.ts';

export const env = defineEnv({
  roles: ['edge', 'runner', 'parser'],
  vars: {
    /** The lowest level written to the log: debug, info, warn or error. */
    LOG_LEVEL: LogLevelSchema.optional().transform((level) => level ?? 'info'),
  },
});
