// The keeper of the organizations' trunks (design 7.5 "Trunks"; apps/server QUESTIONS.md Q11, decided
// by Yuri on 9 December 2026; QUESTIONS.md Q34). A call that rings in an organization's own OpenAI
// project can be accepted only with that project's key. So while the key is refused, the organization's
// trunks point at the operator's project, where its calls are taken with the operator's key, and once a
// re-check passes they point back. A call that rang before the switch still goes to the safety net.
//
// The job `orgs.keep_trunks` (jobs.ts) runs `keepOrgTrunks` every minute. For each `trunks` row of an
// organization it works out the origination as chooseTrunk does when a number is bought
// (`orgOrigination`, numbers.ts), and compares it with the row's. Only when they differ does it ask the
// carrier to change the trunk, in the account that holds it, and then update the row. A trunk the
// carrier refused keeps its row, so the next pass finds the difference and tries again. The operator's
// own trunk (org_id null) is the server's (apps/server src/platform-trunk.ts).

import { domain, type Services } from '@devresponse/voice-api-kit';
import { type Carrier, VendorError } from '@devresponse/voice-contracts';
import { withOrg, withPlatform } from '@devresponse/voice-db';
import { core } from './db.ts';
import { type OrgOrigination, type OriginationAddress, orgOrigination } from './numbers.ts';

/** What one pass did, by trunk ID. */
export interface OrgTrunkPass {
  /** Trunks pointed elsewhere, at the carrier and in their row. */
  changed: string[];
  /** Trunks that already pointed where they should: the carrier was asked nothing about them. */
  unchanged: string[];
  /** Trunks left as they were, each with an error line: the next pass tries again. */
  failed: string[];
}

interface TrunkRow {
  id: string;
  org_id: string;
  name: string;
  carrier: string;
  credential_id: string;
  origination: unknown;
}

/** Whether a row's origination is the wanted one, address by address, in order. */
export function sameOrigination(stored: unknown, wanted: readonly OriginationAddress[]): boolean {
  if (!Array.isArray(stored) || stored.length !== wanted.length) return false;
  return stored.every((address: unknown, index) => {
    const want = wanted[index];
    if (want === undefined || typeof address !== 'object' || address === null) return false;
    const { uri, priority } = address as Partial<OriginationAddress>;
    return uri === want.uri && priority === want.priority;
  });
}

function messageOf(error: unknown): string {
  if (error instanceof VendorError) return `${error.kind}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

/**
 * One pass over the organizations' trunks: every organization's, or only those of `orgIds` (a pass for
 * a few organizations, as the tests run). Each organization's origination is worked out once per pass,
 * however many trunks it has. One trunk's failure is logged and leaves the others to run.
 */
export async function keepOrgTrunks(s: Services, options: { orgIds?: readonly string[] } = {}): Promise<OrgTrunkPass> {
  const { orgIds } = options;
  if (orgIds !== undefined && orgIds.length === 0) return { changed: [], unchanged: [], failed: [] };
  const rows = await withPlatform(s.db, (tx) =>
    core(tx, (db) => {
      let query = db
        .selectFrom('core.trunks')
        .select(['id', 'org_id', 'name', 'carrier', 'credential_id', 'origination'])
        .where('org_id', 'is not', null);
      if (orgIds !== undefined) query = query.where('org_id', 'in', [...orgIds]);
      return query.orderBy('org_id').orderBy('id').execute();
    }),
  );
  const pass: OrgTrunkPass = { changed: [], unchanged: [], failed: [] };
  const wanted = new Map<string, Promise<OrgOrigination>>();
  for (const { org_id: orgId, ...rest } of rows) {
    if (orgId === null) continue;
    const row: TrunkRow = { org_id: orgId, ...rest };
    try {
      let answer = wanted.get(orgId);
      if (answer === undefined) {
        answer = orgOrigination(s, orgId);
        wanted.set(orgId, answer);
      }
      const want = await answer;
      if (sameOrigination(row.origination, want.origination)) {
        pass.unchanged.push(row.id);
        continue;
      }
      await pointTrunk(s, row, want);
      pass.changed.push(row.id);
    } catch (error) {
      pass.failed.push(row.id);
      s.logger.error('organization trunk left as it was; the next pass tries again', {
        org_id: orgId,
        trunk_id: row.id,
        carrier: row.carrier,
        name: row.name,
        error: messageOf(error),
      });
    }
  }
  return pass;
}

/**
 * The carrier bound to exactly the credential of the account that holds the trunk
 * (`trunks.credential_id`, whatever its status: CredentialBinding), the operator's or the
 * organization's own. A trunk stays at its carrier, so this never goes through withFailover.
 */
async function trunkCarrier(s: Services, row: TrunkRow): Promise<Carrier> {
  const credential = await domain(s, 'credentials').byId(row.credential_id);
  if (credential === null) {
    throw new Error(`the account that holds the trunk has no credential now (${row.credential_id})`);
  }
  const carrier =
    s.adapters.adapter('carrier', row.carrier, { credential }) ??
    s.adapters.adapter('carrier.numbers', row.carrier, { credential });
  if (carrier === null) throw new Error(`no ${row.carrier} carrier adapter is coded`);
  return carrier;
}

async function pointTrunk(s: Services, row: TrunkRow, want: OrgOrigination): Promise<void> {
  const carrier = await trunkCarrier(s, row);
  // Origination only: `ensureTrunk` patches (TrunkSpec), so the safety net's disaster recovery URL and
  // the dialer's termination stay as they are (QUESTIONS.md Q34).
  const ref = await carrier.ensureTrunk({ name: row.name, origination: want.origination });
  await withOrg(s.db, row.org_id, (tx) =>
    core(tx, (db) =>
      db
        .updateTable('core.trunks')
        .set({
          origination: JSON.stringify(want.origination),
          carrier_trunk_id: ref.carrierTrunkId,
          termination_uri: ref.terminationUri,
        })
        .where('id', '=', row.id)
        .execute(),
    ),
  );
  s.logger.info('organization trunk origination changed', {
    org_id: row.org_id,
    trunk_id: row.id,
    carrier: row.carrier,
    name: row.name,
    carrier_trunk_id: ref.carrierTrunkId,
    own: want.own,
    operator: want.operator,
  });
}
