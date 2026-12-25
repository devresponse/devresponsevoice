// Core's environment variables (config.ts). Every role logs, the parser included.

import { z } from 'zod';
import { defineEnv } from './config.ts';
import { LogLevelSchema } from './logger.ts';

export const env = defineEnv({
  roles: ['edge', 'runner', 'parser', 'chat'],
  vars: {
    /** The lowest level written to the log: debug, info, warn or error. */
    LOG_LEVEL: LogLevelSchema.optional().transform((level) => level ?? 'info'),
    /**
     * The build this copy runs, such as the commit it was built from: the image sets it (the
     * Dockerfile's VOICE_VERSION, which CI sets to the commit). Logged at start, and shown for each
     * copy by the operator's health (W1-API's heartbeat). Default `dev`.
     */
    VOICE_VERSION: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, 'letters, digits, dots, dashes and underscores, at most 64')
      .optional()
      .transform((version) => version ?? 'dev'),
  },
});
