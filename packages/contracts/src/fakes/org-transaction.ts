// A transaction handle for fakes and their tests. Fakes keep their data in memory and open no
// transaction; they check that the handle runs as the organization the data belongs to.

import type { OrgId, OrgTransaction } from '../common.ts';

/** Stands in for the handle @devresponse/voice-db opens as the organization (12). */
export function fakeOrgTransaction(orgId: OrgId): OrgTransaction {
  const handle: { orgId: OrgId } = { orgId };
  return handle as OrgTransaction;
}
