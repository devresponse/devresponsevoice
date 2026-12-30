// The operator's organizations (design 10.4 "Operator endpoints": `/v1/ops/orgs`; 6.4). Enabling reads
// the kit first and refuses an organization it doesn't answer `active` for; it opens no billing account
// (contracts Q253: W1-LIM treats an organization without one as `free`). Allowances and the outbound
// switch of a managed account go through W1-LIM's `limits` service; for any other account
// `allowances` is null and `outbound_allowed` is whether `effect().outbound` is anything but `off`.
// Suspend and resume set and clear `operator_suspended_at` (contracts Q255). Enabling also gives the
// organization its call settings row with the defaults (`writeCallSettings`, a nested calls write).

import {
  assertIfMatch,
  type createRouter,
  decodeCursor,
  domain,
  encodeCursor,
  etagOf,
  opsPlatform,
  services,
} from '@devresponse/voice-api-kit';
import {
  DomainError,
  extraPermissionAllowed,
  type ManagedTermsChanges,
  OPS_ORG_CHANGE_EXTRA_PERMISSIONS,
  type OrgId,
  type OrgTransaction,
} from '@devresponse/voice-contracts';
import { type CoreOrgsTable, withOrg, withPlatform } from '@devresponse/voice-db';
import type { Selectable } from 'kysely';
import { core } from './db.ts';
import { kitClientFor } from './kit.ts';
import { KitLookupError } from './kit-client.ts';
import { writeCallSettings } from './org-settings.ts';

type OrgRow = Selectable<CoreOrgsTable>;

type Router = ReturnType<typeof createRouter>;
type ServicesOf = Parameters<typeof domain>[0];

/** An organization as `/v1/ops/orgs` shows it (OpsOrgSchema). */
export async function opsOrgJson(s: ServicesOf, row: OrgRow, inTx?: OrgTransaction) {
  const limits = domain(s, 'limits');
  const read = async (tx: OrgTransaction) => ({
    terms: await limits.managedTerms(tx),
    effect: await limits.effect(tx),
  });
  const { terms, effect } = inTx === undefined ? await withOrg(s.db, row.id, read) : await read(inTx);
  return {
    id: row.id,
    name: row.name,
    kit_status: row.kit_status as 'active' | 'suspended' | 'deleted',
    suspended_at: row.operator_suspended_at?.toISOString() ?? null,
    outbound_allowed: terms === null ? effect.outbound !== 'off' : terms.outboundAllowed,
    allowances:
      terms === null
        ? null
        : {
            voice_minutes: terms.allowances.voiceMinutes,
            text_segments: terms.allowances.textSegments,
            transfers: terms.allowances.transfers,
            phone_numbers: terms.allowances.phoneNumbers,
            ...(terms.allowances.aiCredits == null ? {} : { ai_credits: terms.allowances.aiCredits }),
          },
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

async function readOpsOrg(s: ServicesOf, id: OrgId): Promise<OrgRow> {
  const row = await withPlatform(s.db, (tx) =>
    core(tx, (db) => db.selectFrom('core.orgs').selectAll().where('id', '=', id).executeTakeFirst()),
  );
  if (row === undefined) throw new DomainError('not_found', 'Voice is not enabled for that organization.');
  return row;
}

export function registerOpsOrgRoutes(routes: Router): void {
  routes.openapi(opsPlatform.listOpsOrgs, async (c) => {
    const s = services(c);
    const query = c.req.valid('query');
    const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor).id;
    const rows = await withPlatform(s.db, (tx) =>
      core(tx, (db) => {
        let select = db
          .selectFrom('core.orgs')
          .selectAll()
          .orderBy('id')
          .limit(query.limit + 1);
        if (typeof after === 'string') select = select.where('id', '>', after);
        if (query.suspended !== undefined) {
          // Suspended in Voice: by the operator, or by the kit's explicit answer (contracts Q255).
          select =
            query.suspended === 'true'
              ? select.where((eb) =>
                  eb.or([
                    eb('operator_suspended_at', 'is not', null),
                    eb('kit_status', 'in', ['suspended', 'deleted']),
                  ]),
                )
              : select.where('operator_suspended_at', 'is', null).where('kit_status', '=', 'active');
        }
        return select.execute();
      }),
    );
    const page = rows.slice(0, query.limit);
    const items = [];
    for (const row of page) items.push(await opsOrgJson(s, row));
    const last = page.at(-1);
    return c.json(
      { items, next_cursor: rows.length > query.limit && last !== undefined ? encodeCursor({ id: last.id }) : null },
      200,
    );
  });

  routes.openapi(opsPlatform.enableOpsOrg, async (c) => {
    const s = services(c);
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');
    let answer: Awaited<ReturnType<ReturnType<typeof kitClientFor>['organization']>>;
    try {
      answer = await kitClientFor(s).organization(id);
    } catch (error) {
      if (error instanceof KitLookupError) {
        s.logger.warn('could not read the kit to enable an organization', { org_id: id, reason: error.reason });
        throw new DomainError('unavailable', 'The kit could not be read; try again shortly.', { cause: error });
      }
      throw error;
    }
    if (!answer.found) throw new DomainError('not_found', 'The kit has no organization with that ID.');
    if (answer.value.status !== 'active') {
      throw new DomainError(
        'conflict',
        `The kit answers ${answer.value.status} for that organization, so Voice can't be enabled.`,
      );
    }
    const now = s.now();
    const row = await withPlatform(s.db, async (tx) => {
      const enabled = await core(tx, (db) =>
        db
          .insertInto('core.orgs')
          .values({
            id,
            name: answer.value.name,
            timezone: body.timezone,
            locale: body.locale,
            kit_status: 'active',
            kit_status_at: now,
            kit_synced_at: now,
          })
          .onConflict((oc) =>
            oc.column('id').doUpdateSet({
              name: answer.value.name,
              timezone: body.timezone,
              locale: body.locale,
              kit_status: 'active',
              kit_synced_at: now,
            }),
          )
          .returningAll()
          .executeTakeFirstOrThrow(),
      );
      // The call settings with their defaults; an organization enabled again keeps the ones it has.
      await writeCallSettings(tx, id, {});
      return enabled;
    });
    return c.json(await opsOrgJson(s, row), 200);
  });

  routes.openapi(opsPlatform.getOpsOrg, async (c) => {
    const s = services(c);
    const { id } = c.req.valid('param');
    return c.json(await opsOrgJson(s, await readOpsOrg(s, id)), 200);
  });

  routes.openapi(opsPlatform.patchOpsOrg, async (c) => {
    const s = services(c);
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');
    if (
      body.allowances !== undefined &&
      !extraPermissionAllowed(c.get('caller').permissions, OPS_ORG_CHANGE_EXTRA_PERMISSIONS.allowances)
    ) {
      throw new DomainError('not_allowed', 'Changing allowances also needs voice.billing.manage (14.9).');
    }
    const changes: ManagedTermsChanges = {};
    if (body.outbound_allowed !== undefined) changes.outboundAllowed = body.outbound_allowed;
    if (body.allowances !== undefined) {
      changes.allowances = {
        voiceMinutes: body.allowances.voice_minutes,
        textSegments: body.allowances.text_segments,
        transfers: body.allowances.transfers,
        phoneNumbers: body.allowances.phone_numbers,
        ...(body.allowances.ai_credits === undefined ? {} : { aiCredits: body.allowances.ai_credits }),
      };
    }
    await readOpsOrg(s, id);
    // One transaction, with the organization's row locked before the If-Match comparison, so no other
    // change of it slips in between the comparison and the write (review item 32).
    await withOrg(s.db, id, async (tx) => {
      const row = await core(tx, (db) =>
        db.selectFrom('core.orgs').selectAll().where('id', '=', id).forUpdate().executeTakeFirstOrThrow(),
      );
      assertIfMatch(c, etagOf(await opsOrgJson(s, row, tx)));
      // W1-LIM refuses `conflict` for an account that isn't managed (contracts Q253).
      if (Object.keys(changes).length > 0) await domain(s, 'limits').changeManagedTerms(tx, changes);
    });
    return c.json(await opsOrgJson(s, await readOpsOrg(s, id)), 200);
  });

  routes.openapi(opsPlatform.suspendOpsOrg, async (c) => {
    const s = services(c);
    const { id } = c.req.valid('param');
    const { reason } = c.req.valid('json');
    const row = await setSuspended(s, id, true);
    s.logger.warn('organization suspended by the operator', { org_id: id, by: c.get('caller').userId, reason });
    return c.json(await opsOrgJson(s, row), 200);
  });

  routes.openapi(opsPlatform.resumeOpsOrg, async (c) => {
    const s = services(c);
    const { id } = c.req.valid('param');
    const { reason } = c.req.valid('json');
    const row = await setSuspended(s, id, false);
    s.logger.warn('organization resumed by the operator', { org_id: id, by: c.get('caller').userId, reason });
    return c.json(await opsOrgJson(s, row), 200);
  });
}

/** Sets or clears `operator_suspended_at`; suspending again keeps the first time. */
async function setSuspended(s: ServicesOf, id: OrgId, suspended: boolean): Promise<OrgRow> {
  const now = s.now();
  const changed = await withPlatform(s.db, (tx) =>
    core(tx, (db) =>
      db
        .updateTable('core.orgs')
        .set({ operator_suspended_at: suspended ? now : null })
        .where('id', '=', id)
        .where('operator_suspended_at', suspended ? 'is' : 'is not', null)
        .returningAll()
        .executeTakeFirst(),
    ),
  );
  return changed ?? readOpsOrg(s, id);
}
