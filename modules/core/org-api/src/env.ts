// W1-API's settings (AGENTS.md rule 4): the kit's platform OAuth client, which reads organizations and
// people (design 6.4; contracts `spec/kit-token.json` rule 10). Both are optional, so a server without
// them still starts: the people lookup then throws `PeopleLookupError`, and the organization sync logs
// a failed read and changes nothing (docs/briefs/W1-API.md). The kit's origin is the API kit's
// `KIT_URL`. The secret is never printed, and the logger redacts it.

import { defineEnv } from '@devresponse/voice-core';
import { z } from 'zod';

export const env = defineEnv({
  roles: ['edge', 'runner'],
  vars: {
    /** The platform client's ID, as the kit showed it when the operator registered the client. */
    KIT_PLATFORM_CLIENT_ID: z.string().min(1).max(256).regex(/^\S+$/, 'no spaces or line breaks').optional(),
    /** The platform client's secret, shown once by the kit. Holds only `platform.voice.lookup`. */
    KIT_PLATFORM_CLIENT_SECRET: z.string().min(1).max(512).regex(/^\S+$/, 'no spaces or line breaks').optional(),
  },
});
export type OrgApiEnvValues = ReturnType<typeof env.read>;
