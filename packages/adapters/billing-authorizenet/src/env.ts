// Authorize.net's settings (AGENTS.md rule 4). All optional, so a role starts without them: until the
// login ID and the transaction key are set, nothing can be bought there (`BillingProvider.mode` is null)
// and every call fails as `auth`.

import { defineEnv } from '@devresponse/voice-core';
import { z } from 'zod';

export const env = defineEnv({
  roles: ['edge', 'runner'],
  vars: {
    /** The API Login ID of the merchant account. It names the account; the transaction key is the secret. */
    AUTHORIZENET_API_LOGIN_ID: z.string().min(1).max(25).optional(),
    AUTHORIZENET_TRANSACTION_KEY: z.string().min(1).max(16).optional(),
    /**
     * The Signature Key of the account, 128 hexadecimal digits, which signs its webhooks. Only the edge
     * uses it, which takes them (docs/design/billing-design.md, section 10 "Security").
     */
    AUTHORIZENET_SIGNATURE_KEY: z.string().min(1).optional(),
    /** `live` moves real money. The keys don't say which they are of: a sandbox account has its own. */
    AUTHORIZENET_MODE: z.enum(['test', 'live']).default('test'),
    /** The one currency the merchant account takes. */
    AUTHORIZENET_CURRENCY: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .default('CAD'),
  },
});
