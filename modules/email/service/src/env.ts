// The email channel's settings (AGENTS.md rule 4), for the roles that receive mail (the edge, which
// serves the webhook) and send it (the runner, which runs `email.send`). Both are optional: with no
// inbound secret every inbound mail is refused, and with no sending domain every mail goes from the
// deployment's own sender with Reply-To the organization's mailbox.

import { defineEnv } from '@devresponse/voice-core';
import { z } from 'zod';

export const env = defineEnv({
  roles: ['edge', 'runner'],
  vars: {
    /**
     * The secret the receiving mail service sends as `Authorization: Bearer <secret>` with every post to
     * /hooks/email/{routeToken}: at least 32 characters (`openssl rand -base64 32`). Only in the hosting
     * platform's secret store. Unset: the webhook refuses every post.
     */
    EMAIL_INBOUND_SECRET: z.string().min(32).optional(),
    /**
     * The domains the deployment's mail vendors may send from, separated by commas, such as
     * `mail.devresponse.com`. A mailbox on one of them is verified when it is added, and its mail goes
     * from its own address. Default: none.
     */
    EMAIL_SENDING_DOMAINS: z
      .string()
      .optional()
      .transform((list) =>
        (list ?? '')
          .split(',')
          .map((one) => one.trim().toLowerCase())
          .filter((one) => one !== ''),
      ),
  },
});
export type EmailEnvValues = ReturnType<typeof env.read>;
