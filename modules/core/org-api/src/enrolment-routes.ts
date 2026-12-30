// `PUT`, `GET` and `DELETE /v1/orgs/{id}/enrolment` (docs/design/billing-design.md, sections 1 and 10; contracts
// Q285): another DevResponse product's own server, such as AlloPages', says that an organization stands for
// a business it verified. The token is for the product's organization, one of `VOICE_PRODUCT_ORG_IDS`; the
// path names the business's. An organization new to Voice is turned on as an operator would, after the kit
// answered `active` for it; billing's `enrolments` service then records the enrolment and opens the
// account. Each step is safe to repeat, so the product tries again after any failure.

import { type createRouter, domain, enrolments, services } from '@devresponse/voice-api-kit';
import { DomainError, type Enrolment, type OrgId, productOrgAllowed } from '@devresponse/voice-contracts';
import { withPlatform } from '@devresponse/voice-db';
import { core } from './db.ts';
import { env } from './env.ts';
import { enableOrg } from './ops-org-routes.ts';

type Router = ReturnType<typeof createRouter>;
type ServicesOf = Parameters<typeof domain>[0];

const products = new WeakMap<ServicesOf, readonly string[]>();

/** Sets the trusted products of one `Services`, for tests; otherwise the setting says which. */
export function useProductOrgs(services: ServicesOf, orgIds: readonly string[]): void {
  products.set(services, orgIds);
}

/** The product whose server calls, or `not_allowed`. */
export function callingProduct(s: ServicesOf, orgId: OrgId): OrgId {
  if (productOrgAllowed(orgId, products.get(s) ?? env.read().VOICE_PRODUCT_ORG_IDS)) return orgId;
  throw new DomainError('not_allowed', "Only another DevResponse product's own organization may do this.");
}

function enrolmentJson({ trial, ...enrolment }: Enrolment) {
  return {
    org_id: enrolment.orgId,
    business: enrolment.business,
    version: enrolment.version,
    claim_final_at: enrolment.claimFinalAt?.toISOString() ?? null,
    state: enrolment.state,
    plan: enrolment.plan,
    limits: enrolment.limits,
    trial: {
      status: trial.status,
      available_from: trial.availableFrom?.toISOString() ?? null,
      ends_at: trial.endsAt?.toISOString() ?? null,
    },
  };
}

async function isEnabled(s: ServicesOf, id: OrgId): Promise<boolean> {
  const row = await withPlatform(s.db, (tx) =>
    core(tx, (db) => db.selectFrom('core.orgs').select('id').where('id', '=', id).executeTakeFirst()),
  );
  return row !== undefined;
}

export function registerEnrolmentRoutes(routes: Router): void {
  routes.openapi(enrolments.putEnrolment, async (c) => {
    const s = services(c);
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');
    const productOrgId = callingProduct(s, c.get('orgId'));
    if (id === productOrgId) throw new DomainError('invalid_input', 'The path names your own organization.');
    if (!(await isEnabled(s, id))) await enableOrg(s, id, body);
    const enrolment = await domain(s, 'enrolments').enrol(id, {
      productOrgId,
      business: body.business,
      version: body.version,
      claimFinalAt: body.claim_final_at === null ? null : new Date(body.claim_final_at),
    });
    return c.json(enrolmentJson(enrolment), 200);
  });

  routes.openapi(enrolments.getEnrolment, async (c) => {
    const s = services(c);
    const { id } = c.req.valid('param');
    const productOrgId = callingProduct(s, c.get('orgId'));
    const found = (await isEnabled(s, id)) ? await domain(s, 'enrolments').read(id, productOrgId) : null;
    if (found === null) throw new DomainError('not_found', 'You enrolled no organization with that ID.');
    return c.json(enrolmentJson(found), 200);
  });

  routes.openapi(enrolments.deleteEnrolment, async (c) => {
    const s = services(c);
    const { id } = c.req.valid('param');
    const productOrgId = callingProduct(s, c.get('orgId'));
    if (!(await isEnabled(s, id))) throw new DomainError('not_found', 'You enrolled no organization with that ID.');
    await domain(s, 'enrolments').end(id, productOrgId);
    return c.body(null, 204);
  });
}
