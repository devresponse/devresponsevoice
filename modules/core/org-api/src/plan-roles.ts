// The role an organization's tier is in AUTH (docs/design/billing-design.md, section 3; contracts
// Q284): `PUT /api/v1/organizations/{id}/plan`, sent as an OAuth client of its own that holds only
// `platform.plans.write`. The client that reads organizations and people can't write anything, and
// this one can't read them. Billing's job says what to send and when (modules/billing/service).

import { type PlanRole, type PlanRoleAnswer, PlanRoleError, type PlanRoles } from '@devresponse/voice-contracts';
import { z } from 'zod';
import type { OrgApiEnvValues } from './env.ts';
import { createKitHttp, type KitHttpOptions, KitLookupError } from './kit-http.ts';

/** What the kit answers; fields it adds later are fine. */
const PlanAnswerSchema = z.object({
  result: z.enum(['applied', 'unchanged']),
  version: z.number().int().positive(),
  unknownFeatures: z.array(z.string()),
});

/** The service from this package's settings and the API kit's `KIT_URL`. */
export function planRolesFromEnv(
  values: Pick<OrgApiEnvValues, 'KIT_PLANS_CLIENT_ID' | 'KIT_PLANS_CLIENT_SECRET'>,
  kitUrl: string,
  options: Pick<KitHttpOptions, 'fetch' | 'now'> = {},
): PlanRoles {
  return createPlanRoles({
    kitUrl,
    clientId: values.KIT_PLANS_CLIENT_ID,
    clientSecret: values.KIT_PLANS_CLIENT_SECRET,
    ...options,
  });
}

export function createPlanRoles(options: KitHttpOptions): PlanRoles {
  const http = createKitHttp(options, {
    name: 'client that writes plans',
    settings: 'KIT_PLANS_CLIENT_ID and KIT_PLANS_CLIENT_SECRET',
  });
  return {
    configured: options.clientId !== undefined && options.clientSecret !== undefined,
    async set(orgId, role): Promise<PlanRoleAnswer> {
      const path = `/api/v1/organizations/${encodeURIComponent(orgId)}/plan`;
      let answer: { status: number; json: unknown };
      try {
        answer = await http.request(path, { method: 'PUT', body: bodyOf(role) });
      } catch (error) {
        if (!(error instanceof KitLookupError)) throw error;
        throw new PlanRoleError(error.status === null ? error.reason : `http_${error.status}`, error.message);
      }
      if (answer.status === 404) return { known: false };
      const parsed = PlanAnswerSchema.safeParse(answer.json);
      if (!parsed.success) {
        throw new PlanRoleError('malformed', `the kit's answer for ${path} is not one Voice can read`);
      }
      return { known: true, version: parsed.data.version, unknownFeatures: parsed.data.unknownFeatures };
    },
  };
}

function bodyOf(role: PlanRole) {
  return {
    version: role.version,
    plan: { ...role.plan, features: [...role.plan.features] },
    endsAt: role.endsAt?.toISOString() ?? null,
  };
}
