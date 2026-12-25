// The text chat's settings (AGENTS.md rule 4), for the roles that serve it (design 21.2). All are
// optional: with none set, the chat works without a human check.

import { defineEnv, urlVar } from '@devresponse/voice-core';
import { z } from 'zod';

export const env = defineEnv({
  roles: ['edge'],
  vars: {
    /**
     * The header the hosting platform's proxy puts the visitor's address in, for the limits per address
     * (21.6). It must be one the proxy sets itself, or a visitor could choose their own. Default
     * `x-real-ip`, which Railway sets (infra QUESTIONS.md).
     */
    CHAT_CLIENT_IP_HEADER: z
      .string()
      .regex(/^[a-z0-9-]{1,64}$/, "a header's name in lower case, such as x-real-ip")
      .optional()
      .transform((name) => name ?? 'x-real-ip'),
    /** The human check before a conversation starts (21.6): a service with a `siteverify` request. All five, or none. */
    CHAT_HUMAN_CHECK_URL: urlVar(['https:']).optional(),
    /** The check's public key, which the panel gives to its script. */
    CHAT_HUMAN_CHECK_SITE_KEY: z.string().max(200).optional(),
    /** The address of the check's browser script. */
    CHAT_HUMAN_CHECK_SCRIPT_URL: urlVar(['https:']).optional(),
    /** The object that script adds to the page, whose `render(element, { sitekey, callback })` shows the check. */
    CHAT_HUMAN_CHECK_OBJECT: z
      .string()
      .regex(/^[A-Za-z_$][\w$]{0,63}$/, "a JavaScript object's name")
      .optional(),
    /** The check's secret key: only in the hosting platform's secret store. */
    CHAT_HUMAN_CHECK_SECRET: z.string().optional(),
    /** The folder of the built widget. Default: packages/chat-widget/dist, where its build puts it. */
    CHAT_WIDGET_DIR: z.string().optional(),
  },
});
export type ChatEnvValues = ReturnType<typeof env.read>;
