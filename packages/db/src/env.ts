// The database's environment variables (core config.ts). Edge and runner reach the Voice database;
// the parser never does (design 7.7), so it isn't asked for them.

import { defineEnv, intVar, urlVar } from '@devresponse/voice-core';

export const env = defineEnv({
  vars: {
    /**
     * The Voice database (design 6.4), never DevResponse Kit's. The user must be able to SET ROLE to
     * voice_app and voice_platform (roles.ts): the migrations grant both to the user that runs them.
     */
    DATABASE_URL: urlVar(['postgres:', 'postgresql:']),
    /** Connections per process. Two transactions at once need two (TransactionDriver). */
    DATABASE_POOL_MAX: intVar({ min: 2, max: 100, default: 10 }),
  },
});
