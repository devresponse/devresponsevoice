// The kit's platform client (design 6.4; contracts `spec/kit-token.json` `endpoints` and rule 10): one
// OAuth client holding only `platform.voice.lookup`, which reads `GET /api/v1/organizations/{id}` and
// `GET /api/v1/users/{id}` for any organization (W1-KIT, devresponsekit #543), over kit-http.ts.
// Answers are checked with the contracts' schemas. A 404 is an answer (`found: false`): the sync never
// takes one for a deletion, and the people lookup throws for an organization and leaves a person out.

import {
  type KitOrganization,
  KitOrganizationResponseSchema,
  KitUserResponseSchema,
  type OrgId,
} from '@devresponse/voice-contracts';
import type { OrgApiEnvValues } from './env.ts';
import { createKitHttp, type KitHttpOptions, KitLookupError } from './kit-http.ts';

/** A user as the kit's lookup gives them: the three fields Voice reads (KitUserResponseSchema). */
export interface KitUser {
  id: string;
  email: string;
  name: string | null;
}

export type KitAnswer<T> = { found: true; value: T } | { found: false };

/** The two lookups. */
export interface KitPlatformClient {
  organization(orgId: OrgId): Promise<KitAnswer<KitOrganization>>;
  user(userId: string): Promise<KitAnswer<KitUser>>;
}

/** The client from this package's settings and the API kit's `KIT_URL`. */
export function kitPlatformClientFromEnv(
  values: Pick<OrgApiEnvValues, 'KIT_PLATFORM_CLIENT_ID' | 'KIT_PLATFORM_CLIENT_SECRET'>,
  kitUrl: string,
  options: Pick<KitHttpOptions, 'fetch' | 'now'> = {},
): KitPlatformClient {
  return createKitPlatformClient({
    kitUrl,
    clientId: values.KIT_PLATFORM_CLIENT_ID,
    clientSecret: values.KIT_PLATFORM_CLIENT_SECRET,
    ...options,
  });
}

export function createKitPlatformClient(options: KitHttpOptions): KitPlatformClient {
  const http = createKitHttp(options, {
    name: 'platform client',
    settings: 'KIT_PLATFORM_CLIENT_ID and KIT_PLATFORM_CLIENT_SECRET',
  });
  return {
    async organization(orgId) {
      const path = `/api/v1/organizations/${encodeURIComponent(orgId)}`;
      const answer = await http.request(path);
      if (answer.status === 404) return { found: false };
      const parsed = KitOrganizationResponseSchema.safeParse(answer.json);
      if (!parsed.success || parsed.data.organization.id !== orgId) {
        throw new KitLookupError('malformed', `the kit's answer for ${path} is not an organization Voice can read`);
      }
      return { found: true, value: parsed.data.organization };
    },
    async user(userId) {
      const path = `/api/v1/users/${encodeURIComponent(userId)}`;
      const answer = await http.request(path);
      if (answer.status === 404) return { found: false };
      const parsed = KitUserResponseSchema.safeParse(answer.json);
      if (!parsed.success || parsed.data.user.id !== userId) {
        throw new KitLookupError('malformed', `the kit's answer for ${path} is not a user Voice can read`);
      }
      const { id, primary_email, display_name } = parsed.data.user;
      return { found: true, value: { id, email: primary_email, name: display_name } };
    },
  };
}
