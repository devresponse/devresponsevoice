// `GET` and `PATCH /v1/org` (design 10.4 "Organization"). The API kit's `authorize` already asks for
// both keys on the patch (`voice.agents.manage` and `voice.outbound.manage`). Under `DR-Act-As` a
// patch that changes any outbound setting is refused here (contracts Q242): operators turn outbound
// off through `/v1/ops/orgs/{id}`.

import { type createRouter, domain, org, services } from '@devresponse/voice-api-kit';
import { DomainError, type OrgTransaction } from '@devresponse/voice-contracts';
import { withOrg } from '@devresponse/voice-db';
import { changesOutbound, type OrgRow, orgJson, readOrg, settingsChanges, writeSettings } from './org-settings.ts';

type Router = ReturnType<typeof createRouter>;
type ServicesOf = Parameters<typeof domain>[0];

/** Outbound is on: the terms are accepted (`outbound_enabled_at`) and the operator allows it (W1-LIM). */
async function outboundEnabled(s: ServicesOf, tx: OrgTransaction, row: OrgRow): Promise<boolean> {
  if (row.outbound_enabled_at === null) return false;
  const effect = await domain(s, 'limits').effect(tx);
  return effect.outbound !== 'off';
}

export function registerOrgRoutes(routes: Router): void {
  routes.openapi(org.getOrg, async (c) => {
    const s = services(c);
    const json = await withOrg(s.db, c.get('orgId'), async (tx) => {
      const row = await readOrg(tx);
      return orgJson(row, { outboundEnabled: await outboundEnabled(s, tx, row) });
    });
    return c.json(json, 200);
  });

  routes.openapi(org.patchOrg, async (c) => {
    const s = services(c);
    const patch = c.req.valid('json');
    const json = await withOrg(s.db, c.get('orgId'), async (tx) => {
      const row = await readOrg(tx);
      const changes = settingsChanges(row, patch);
      if (c.get('actAs') && changesOutbound(row, changes)) {
        throw new DomainError(
          'not_allowed',
          'Staff acting for an organization may not change its outbound settings; turn outbound off through /v1/ops/orgs/{id} instead.',
        );
      }
      const changed = await writeSettings(tx, changes);
      return orgJson(changed, { outboundEnabled: await outboundEnabled(s, tx, changed) });
    });
    return c.json(json, 200);
  });
}
