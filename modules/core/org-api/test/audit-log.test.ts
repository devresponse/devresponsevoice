// The audit log's writer (8 `audit_log`; 12 "Operator access"; api-kit QUESTIONS.md Q6), wired into the
// API kit as `createApiApp({ audit })`: which organization each row goes to, its route, target and
// source, and that one organization reads only its own rows.

import { createApiApp, createRouter, type KitTokenVerifier, opsPlatform } from '@devresponse/voice-api-kit';
import type { KitCaller, OrgId, VoicePermission } from '@devresponse/voice-contracts';
import { withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { afterEach, beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import { auditRow, createAuditLog, qrCodeOrg } from '../src/audit-log.ts';
import { routes } from '../src/routes.ts';
import { asOrg, asPlatform, servicesFor, silentLogger } from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_audit_a';
const OTHER = 'org_audit_b';
const OPERATOR = 'org_devresponse';
const NOW = new Date('2026-12-09T09:00:00Z');

beforeAll(async () => {
  for (const id of [ORG, OTHER, OPERATOR]) await database.seedOrg(id);
  await asOrg(database, OTHER, 'core', (db) =>
    db.insertInto('core.agents').values({ id: 'agt_audit_b', org_id: OTHER, name: 'Front desk' }).execute(),
  );
  await asOrg(database, OTHER, 'qr', (db) =>
    db
      .insertInto('qr.codes')
      .values({ id: 'qrc_audit_b', org_id: OTHER, slug: 'abcdefghjk', name: 'Door', target: 'profile' })
      .execute(),
  );
  await asOrg(database, OTHER, 'calls', async (db) => {
    await db
      .insertInto('calls.calls')
      .values({
        id: 'call_audit_b',
        org_id: OTHER,
        agent_id: 'agt_audit_b',
        direction: 'inbound',
        to_number: '+15145550100',
        engine: 'gpt-live',
        status: 'in_progress',
      })
      .execute();
  });
});

afterEach(async () => {
  await asPlatform(database, 'core', (db) => db.deleteFrom('core.audit_log').execute());
});

function caller(
  permissions: VoicePermission[],
  orgId: OrgId,
  source = { kind: 'session' as const, id: 'ses_1' },
): KitCaller {
  return {
    userId: orgId === OPERATOR ? 'usr_staff' : 'usr_1',
    orgId,
    permissions,
    source,
    tokenId: 'tok_1',
    issuedAt: new Date(NOW.getTime() - 60_000),
    expiresAt: new Date(NOW.getTime() + 600_000),
  };
}

const CALLERS: Record<string, KitCaller> = {
  outbound: caller(['voice.outbound.manage'], ORG, { kind: 'api_key', id: 'key_7' } as never),
  operator: caller(['voice.ops.read', 'voice.ops.manage', 'voice.billing.manage'], OPERATOR),
};

const verifier: KitTokenVerifier = {
  verify: async (token) => {
    const found = CALLERS[token];
    if (found === undefined) throw new Error('unknown test token');
    return found;
  },
};

// The operator hang-up moved to the calls module (modules/calls/history); the writer still files it
// under the call's organization, so this stand-in answers the same catalog route and does nothing.
const hangUp = createRouter();
hangUp.openapi(opsPlatform.hangUpOpsCall, (c) => c.json({ status: 'accepted' as const }, 202));

function api() {
  return createApiApp({
    verifier,
    routers: [routes, hangUp],
    audit: createAuditLog({ db: database.db }),
    logger: silentLogger,
    now: () => NOW,
    services: servicesFor(database, { now: () => NOW }),
  }).app;
}

let keys = 0;
async function send(method: string, path: string, token: string, body?: unknown, headers: Record<string, string> = {}) {
  keys += 1;
  const res = await api().request(
    new Request(`http://voice.test${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(method === 'POST' ? { 'idempotency-key': `audit-key-${keys}` } : {}),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  await res.body?.cancel();
  return res.status;
}

async function rows() {
  return asPlatform(database, 'core', (db) =>
    db
      .selectFrom('core.audit_log')
      .select(['org_id', 'actor', 'actor_source', 'act_as', 'method', 'route', 'target_id', 'status', 'at'])
      .orderBy('id')
      .execute(),
  );
}

describe('the audit log writer', () => {
  it('records a write in the organization, with its route template, target, source and status', async () => {
    expect(await send('POST', '/v1/contacts', 'outbound', { phone: '+15145550101' })).toBe(201);
    expect(await send('POST', '/v1/contacts/con_missing/block', 'outbound')).toBe(404);
    expect(await send('GET', '/v1/contacts', 'outbound')).toBe(200);
    expect(await rows()).toEqual([
      {
        org_id: ORG,
        actor: 'usr_1',
        actor_source: 'api_key:key_7',
        act_as: false,
        method: 'POST',
        route: '/v1/contacts',
        target_id: null,
        status: 201,
        at: NOW,
      },
      {
        org_id: ORG,
        actor: 'usr_1',
        actor_source: 'api_key:key_7',
        act_as: false,
        method: 'POST',
        route: '/v1/contacts/{id}/block',
        target_id: 'con_missing',
        status: 404,
        at: NOW,
      },
    ]);
  });

  it('records act-as reads and writes under the organization acted in (10.4)', async () => {
    const actAs = { 'dr-act-as': ORG };
    expect(await send('GET', '/v1/contacts', 'operator', undefined, actAs)).toBe(200);
    const recorded = await rows();
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      org_id: ORG,
      actor: 'usr_staff',
      act_as: true,
      method: 'GET',
      route: '/v1/contacts',
    });
  });

  it('records an /v1/ops call under the organization it names, the call it names, or none (12)', async () => {
    await send('GET', '/v1/ops/orgs/org_audit_a', 'operator');
    await send('POST', '/v1/ops/calls/call_audit_b/hangup', 'operator');
    await send('GET', '/v1/ops/health', 'operator');
    const recorded = await rows();
    expect(recorded.map((row) => [row.org_id, row.route, row.target_id])).toEqual([
      [ORG, '/v1/ops/orgs/{id}', ORG],
      [OTHER, '/v1/ops/calls/{id}/hangup', 'call_audit_b'],
      [null, '/v1/ops/health', null],
    ]);
  });

  it("records an operator's block of a printed code under the code's organization", async () => {
    const row = auditRow({
      caller: CALLERS.operator as KitCaller,
      orgId: OPERATOR,
      actAs: false,
      method: 'PATCH',
      status: 200,
      at: NOW,
      path: '/v1/ops/qr/codes/ABCDEFGHJK',
      route: '/v1/ops/qr/codes/{slug}',
      params: { slug: 'ABCDEFGHJK' },
      group: 'ops.qr',
    });
    expect(await withPlatform(database.db, (tx) => qrCodeOrg(tx, 'abcdefghjk'))).toBe(OTHER);
    expect(row).toMatchObject({ org_id: null, qr_slug: 'abcdefghjk', target_id: 'ABCDEFGHJK', module: 'qr' });
  });

  it("shows an organization its own rows only (12; AGENTS.md 'Tenant isolation')", async () => {
    await send('POST', '/v1/contacts', 'outbound', { phone: '+15145550102' });
    await send('POST', '/v1/ops/calls/call_audit_b/hangup', 'operator');
    const seen = async (orgId: OrgId) =>
      asOrg(database, orgId, 'core', (db) => db.selectFrom('core.audit_log').select('route').execute());
    expect(await seen(ORG)).toEqual([{ route: '/v1/contacts' }]);
    expect(await seen(OTHER)).toEqual([{ route: '/v1/ops/calls/{id}/hangup' }]);
  });

  it('stores the path of a request with no route, and the billing routes under their {org}', () => {
    const base = {
      caller: CALLERS.operator as KitCaller,
      orgId: OPERATOR,
      actAs: false,
      method: 'PUT' as const,
      status: 200,
      at: NOW,
    };
    expect(
      auditRow({
        ...base,
        path: '/v1/ops/billing/accounts/org_x/managed',
        route: '/v1/ops/billing/accounts/{org}/managed',
        params: { org: 'org_x' },
        group: 'ops.billing.accounts',
      }),
    ).toMatchObject({ org_id: 'org_x', target_id: 'org_x', call_id: null });
    expect(
      auditRow({
        ...base,
        caller: CALLERS.outbound as KitCaller,
        orgId: ORG,
        method: 'POST',
        path: '/v1/contacts',
        route: null,
        params: {},
        group: 'contacts',
      }),
    ).toMatchObject({ org_id: ORG, route: '/v1/contacts' });
  });

  it('throws when the row cannot be written, so the API answers 500', async () => {
    const broken = createAuditLog({ db: database.db });
    const error = await Promise.resolve(
      broken.record({
        caller: CALLERS.outbound as KitCaller,
        orgId: ORG,
        actAs: false,
        method: 'POST',
        path: '/v1/contacts',
        route: '/v1/contacts',
        params: {},
        group: 'contacts',
        status: 99,
        at: NOW,
      }),
    ).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(Error);
  });
});
