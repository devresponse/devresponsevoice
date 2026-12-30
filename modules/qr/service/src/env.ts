// The QR codes' settings (AGENTS.md rule 4). Both are optional.

import { defineEnv, urlVar } from '@devresponse/voice-core';
import { z } from 'zod';

export const env = defineEnv({
  roles: ['edge'],
  vars: {
    /**
     * The origin printed in new and old codes' addresses, such as https://go.example.com, which must
     * reach the edge. Default: VOICE_PUBLIC_ORIGIN. Codes that are on paper keep the origin they were
     * printed with, so whatever was ever set here must keep answering (runbook.md).
     */
    QR_PUBLIC_ORIGIN: urlVar(['https:', 'http:'])
      .refine((value) => new URL(value).origin === value, 'an origin only, such as https://go.example.com')
      .optional(),
    /**
     * The header the hosting platform's proxy puts the visitor's address in, for the limit per address.
     * It must be one the proxy sets itself. Default `x-real-ip`, as for the text chat.
     */
    QR_CLIENT_IP_HEADER: z
      .string()
      .regex(/^[a-z0-9-]{1,64}$/, "a header's name in lower case, such as x-real-ip")
      .optional()
      .transform((name) => name ?? 'x-real-ip'),
  },
});
