// W1-API's settings (AGENTS.md rule 4): the kit's platform OAuth client, which reads organizations and
// people (design 6.4; contracts `spec/kit-token.json` rule 10), and the one that writes plans
// (contracts Q284). All are optional, so a server without them still starts: the people lookup then
// throws `PeopleLookupError`, the organization sync logs a failed read and changes nothing
// (docs/briefs/W1-API.md), no plan is sent, and no product may enrol a business. The kit's origin is the API kit's `KIT_URL`. The
// secrets are never printed, and the logger redacts them.

import { defineEnv } from '@devresponse/voice-core';
import { z } from 'zod';

export const env = defineEnv({
  roles: ['edge', 'runner'],
  vars: {
    /** The platform client's ID, as the kit showed it when the operator registered the client. */
    KIT_PLATFORM_CLIENT_ID: z.string().min(1).max(256).regex(/^\S+$/, 'no spaces or line breaks').optional(),
    /** The platform client's secret, shown once by the kit. Holds only `platform.voice.lookup`. */
    KIT_PLATFORM_CLIENT_SECRET: z.string().min(1).max(512).regex(/^\S+$/, 'no spaces or line breaks').optional(),
    /** The ID of the client that says which tier an organization is on. Unset: AUTH is told nothing. */
    KIT_PLANS_CLIENT_ID: z.string().min(1).max(256).regex(/^\S+$/, 'no spaces or line breaks').optional(),
    /** Its secret, shown once by the kit. Holds only `platform.plans.write`. */
    KIT_PLANS_CLIENT_SECRET: z.string().min(1).max(512).regex(/^\S+$/, 'no spaces or line breaks').optional(),
    /**
     * The kit IDs of the organizations of other DevResponse products, separated by commas: AlloPages'. Only
     * their servers' tokens may enrol a business (contracts Q285). Unset: nobody's.
     */
    VOICE_PRODUCT_ORG_IDS: z
      .string()
      .max(2_000)
      .optional()
      .transform((list) =>
        (list ?? '')
          .split(',')
          .map((one) => one.trim())
          .filter((one) => one !== ''),
      ),
  },
});
export type OrgApiEnvValues = ReturnType<typeof env.read>;
