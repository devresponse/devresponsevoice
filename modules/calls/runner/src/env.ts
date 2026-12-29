// The runner's own settings (AGENTS.md rule 4): all optional, with defaults, so no deployment needs
// a value for them (briefs W1-RUN "Required settings").

import { boolVar, defineEnv } from '@devresponse/voice-core';

export const env = defineEnv({
  roles: ['runner'],
  vars: {
    /**
     * Client delegation (10.2; SessionPlan.delegation): the runner answers the model's questions.
     * Off until phase 0 decides (20.1 row 10). Call setup and the dialer choose the delegation of
     * each call; this only lets the runner answer a call that was set up that way.
     */
    RUNNER_CLIENT_DELEGATION: boolVar({ default: false }),
  },
});
