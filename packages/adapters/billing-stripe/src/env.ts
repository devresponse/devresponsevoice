// Stripe's settings (AGENTS.md rule 4). All optional, so a role starts without them: until the secret key
// is set, nothing can be bought (`BillingProvider.mode` is null) and every call fails as `auth`.

import { defineEnv } from '@devresponse/voice-core';
import { z } from 'zod';

export const env = defineEnv({
  roles: ['edge', 'runner'],
  vars: {
    /**
     * A restricted key (`rk_…`) with the permissions runbook.md lists, or a secret key (`sk_…`). Its name
     * says whether it moves real money: `_test_` or `_live_`.
     */
    STRIPE_SECRET_KEY: z
      .string()
      .regex(/^(sk|rk)_(test|live)_\w+$/, 'a Stripe secret or restricted key: sk_test_…, rk_live_…')
      .optional(),
    /**
     * The signing secret of the webhook endpoint in Stripe (`whsec_…`). Only the edge uses
     * it, which takes the webhooks (docs/design/billing-design.md, section 10 "Security").
     */
    STRIPE_WEBHOOK_SECRET: z.string().min(1).optional(),
    /**
     * `on` once our tax registrations are set up in Stripe Tax: Stripe then adds the sales tax to every
     * payment. `off` adds none.
     */
    STRIPE_TAX: z.enum(['on', 'off']).default('off'),
  },
});
