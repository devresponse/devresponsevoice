// The composition root (src/compose.ts): one set of services per edge or runner process. Every
// merged package's service is wired and only Wave 2's are not; the first vendor bindings resolve to
// coded adapters; route handlers reach the services and writes reach W1-API's audit log; the runner
// starts and stops with the jobs worked, its telemetry and its evaluator; the tool services follow the
// wiring when a tool calls them; the capacity check counts the calls in the database.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  env as apiKitEnv,
  type DomainServiceKey,
  domain,
  ServiceNotWiredError,
  type Services,
} from '@devresponse/voice-api-kit';
import { createCallRunner } from '@devresponse/voice-calls-runner';
import {
  type CallContext,
  type Dependency,
  type E164,
  type KitCaller,
  METRICS,
  VOICE_PERMISSIONS,
} from '@devresponse/voice-contracts';
import { countMetric, createLogger, findRepoRoot } from '@devresponse/voice-core';
import { inModule, withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { afterAll, beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import { buildEdgeApp } from '../src/app.ts';
import { callCapacity, ENGINE_CALL_LIMITS, engineCallLimit } from '../src/capacity.ts';
import { type ComposedServices, composeServices, toolServicesWhenCalled } from '../src/compose.ts';
import { discoverRouters, servicePackages } from '../src/discovery.ts';
import { env as serverEnv } from '../src/env.ts';

const database = useTestDatabase();
const quiet = createLogger({ write: () => {} });

// The roles read their settings from the environment, as on Railway: the checks' made-up values
// (check-env.json) for whatever this process lacks, removed again after. The database is the test's.
const placeholders = JSON.parse(readFileSync(join(findRepoRoot(), 'apps/server/check-env.json'), 'utf8')) as Record<
  string,
  string
>;
const added: string[] = [];
beforeAll(() => {
  for (const [name, value] of Object.entries(placeholders)) {
    if (name === 'DATABASE_URL' || process.env[name] !== undefined) continue;
    process.env[name] = value;
    added.push(name);
  }
});
afterAll(() => {
  for (const name of added.splice(0)) delete process.env[name];
});

/** The services this build wires; the dialer (W2-DIAL) comes later. */
const WIRED: readonly DomainServiceKey[] = [
  'appointments',
  'callTokens',
  'calls',
  'codeMessages',
  'consent',
  'contacts',
  'credentials',
  'deletionLog',
  'email',
  'enrolments',
  'events',
  'failover',
  'greetings',
  'handoff',
  'health',
  'keys',
  'knowledge',
  'knowledgePurge',
  'limits',
  'messages',
  'people',
  'planRoles',
  'platformEvents',
  'productHolds',
  'sms',
  'tasks',
  'terminationSecrets',
  'toolDispatcher',
  'uploads',
  'verification',
];

/** apps/server/migrations' first bindings: each dependency's live adapter. */
const FIRST_BINDINGS: Readonly<Record<string, string>> = {
  'voice.inbound': 'gpt-live',
  'voice.outbound': 'gpt-live',
  carrier: 'twilio',
  'carrier.numbers': 'twilio',
  email: 'resend',
  'llm.jobs': 'openai',
  'llm.chat': 'openai',
  embeddings: 'openai',
  'search.index': 'postgres',
  storage: 'r2',
  'document.extraction': 'local',
  payments: 'stripe',
};

async function compose(role: 'edge' | 'runner'): Promise<ComposedServices> {
  await database.ready();
  return composeServices({ role, logger: quiet, version: 'test', connectionString: database.url });
}

describe('composeServices', () => {
  it("wires every merged package's service, and only the dialer is missing", async () => {
    const composed = await compose('edge');
    try {
      expect(Object.keys(composed.services.domains).sort()).toEqual([...WIRED].sort());
      expect(() => domain(composed.services, 'dialer')).toThrow(ServiceNotWiredError);
      // Call setup signs with the instance the tool routes check with (6.3).
      expect(composed.services.domains.callTokens).toBe(composed.callTokens);
      // Nothing may send a job before start().
      await expect(composed.services.jobs.metrics()).rejects.toThrow('have not started');
    } finally {
      await composed.stop();
    }
  });

  it("wires consent with check-env's do-not-call key, and tasks with the stand-in that holds every call (briefs Q38, Q39)", async () => {
    await database.ready();
    await database.seedOrg('org_outbound');
    const composed = await compose('edge');
    try {
      const { services } = composed;
      const phone = '+15145550123' as E164;
      const source = { kind: 'api', ref: 'user_outbound' } as const;
      await withOrg(database.db, 'org_outbound', async (tx) => {
        const contact = await domain(services, 'contacts').findOrCreate(tx, { phone, name: 'Sam' });
        // No task is dialled in Wave 1: the stand-in refuses every one for a standing reason.
        await expect(
          domain(services, 'tasks').create(tx, {
            contactId: contact.id,
            purpose: 'follow_up',
            goal: 'Ask how it went.',
          }),
        ).resolves.toEqual({ created: false, reason: 'outbound_disabled' });
        // The list keeps only an HMAC under DO_NOT_CALL_HMAC_KEYS, and finds the number by it.
        await domain(services, 'consent').addDoNotCall(tx, { phone, source });
        await expect(domain(services, 'consent').doNotCall(tx, phone)).resolves.toMatchObject({ source });
      });
    } finally {
      await composed.stop();
    }
  });

  it('starts the edge: the first bindings resolve to coded adapters, routes reach the services, writes are audited', async () => {
    await database.ready();
    await database.seedOrg('org_wiring');
    const composed = await compose('edge');
    await composed.start();
    try {
      const bound = await withPlatform(database.db, (tx) =>
        inModule(tx, 'ops', (trx) =>
          trx.selectFrom('ops.vendor_bindings').select(['dependency', 'active', 'mode']).execute(),
        ),
      );
      expect(Object.fromEntries(bound.map((row) => [row.dependency, row.active]))).toEqual(FIRST_BINDINGS);
      expect(bound.filter((row) => row.mode === 'manual').map((row) => row.dependency)).toEqual([
        'carrier.numbers',
        'payments',
      ]);
      for (const [dependency, active] of Object.entries(FIRST_BINDINGS)) {
        const adapter = composed.services.adapters.adapterFor(dependency as Dependency) as { id?: unknown };
        if (typeof adapter.id === 'string') expect([dependency, adapter.id]).toEqual([dependency, active]);
      }

      const caller: KitCaller = {
        userId: 'user_wiring',
        orgId: 'org_wiring',
        permissions: [...VOICE_PERMISSIONS],
        source: { kind: 'api_key', id: 'key_wiring' },
        tokenId: 'tok_wiring',
        issuedAt: new Date(),
        expiresAt: new Date(Date.now() + 600_000),
      };
      const routers = (await discoverRouters(servicePackages())).map((found) => found.router);
      const { app } = buildEdgeApp({
        config: { ...serverEnv.read(), ...apiKitEnv.read() },
        routers,
        logger: quiet,
        verifier: { verify: async () => caller },
        services: composed.services,
        audit: composed.audit,
        callTokens: composed.callTokens,
      });
      const list = await app.fetch(
        new Request('http://voice.test/v1/contacts', { headers: { authorization: 'Bearer wiring' } }),
      );
      expect(list.status).toBe(200);
      expect(await list.json()).toEqual({ items: [], next_cursor: null });

      const write = await app.fetch(
        new Request('http://voice.test/v1/contacts', {
          method: 'POST',
          headers: {
            authorization: 'Bearer wiring',
            'content-type': 'application/json',
            'idempotency-key': 'wiring-1',
          },
          body: '{}',
        }),
      );
      await write.body?.cancel();
      const audited = await withPlatform(database.db, (tx) =>
        inModule(tx, 'core', (trx) => trx.selectFrom('core.audit_log').select(['org_id', 'actor', 'status']).execute()),
      );
      expect(audited).toContainEqual({ org_id: 'org_wiring', actor: 'user_wiring', status: write.status });

      // Knowledge search reads the adapter lookup and failover when it runs (W1-KNOW, #116): with
      // nothing indexed yet it answers no passages, where a service built without them refuses.
      const context: CallContext = {
        orgId: 'org_wiring',
        agentId: 'agent_wiring',
        callId: 'call_wiring',
        direction: 'inbound',
        taskId: null,
        phone: null,
        keypad: true,
      };
      const searched = await withOrg(database.db, 'org_wiring', (tx) =>
        domain(composed.services, 'knowledge').searchKnowledge(tx, context, { query: 'When are you open?' }),
      );
      expect(searched).toEqual({ passages: [] });
    } finally {
      await composed.stop();
    }
  });

  it('starts the runner with the jobs worked, the call runner, its telemetry and its evaluator, and stops it', async () => {
    const composed = await compose('runner');
    await composed.start();
    try {
      expect(Array.isArray(await composed.services.jobs.metrics())).toBe(true);
      const runner = createCallRunner({ services: composed.services, timers: false });
      await runner.start();
      await runner.drain();
      await runner.stop();
      // Counted while the telemetry runs: stopping exports it to the metric store before the database closes.
      countMetric(METRICS.INBOUND_CALLS, { answered_by: 'agent' });
    } finally {
      await composed.stop();
    }
    const points = await withPlatform(database.db, (tx) =>
      inModule(tx, 'ops', (trx) =>
        trx
          .selectFrom('ops.metric_points')
          .select(['attributes', 'value'])
          .where('metric', '=', METRICS.INBOUND_CALLS.name)
          .execute(),
      ),
    );
    expect(points).toEqual([{ attributes: { answered_by: 'agent' }, value: 1 }]);
    // The evaluator ran once at start under this copy's lease, and gave the lease up on stop.
    const lease = await withPlatform(database.db, (tx) =>
      inModule(tx, 'ops', (trx) =>
        trx.selectFrom('ops.alert_evaluator').select(['last_run_at', 'lease_expires_at']).execute(),
      ),
    );
    expect(lease).toHaveLength(1);
    expect(lease[0]?.lease_expires_at.getTime()).toBeLessThanOrEqual(Date.now());
  });
});

describe('the tool services', () => {
  it("call the service wired when the tool runs, and refuse one that isn't", async () => {
    const domains: Record<string, unknown> = {
      knowledge: { getOrgHours: async (...args: unknown[]) => ({ first: args }) },
    };
    const services = { domains } as unknown as Services;
    const tools = toolServicesWhenCalled(services);
    await expect(tools.knowledge.getOrgHours('tx' as never, 'ctx' as never, {})).resolves.toEqual({
      first: ['tx', 'ctx', {}],
    });
    domains.knowledge = { getOrgHours: async () => ({ second: true }) };
    await expect(tools.knowledge.getOrgHours('tx' as never, 'ctx' as never, {})).resolves.toEqual({ second: true });
    expect(() => tools.consent.recordFromCall('tx' as never, 'ctx' as never, {} as never)).toThrow(
      ServiceNotWiredError,
    );
    expect(() => (tools.knowledge as unknown as { missing: () => unknown }).missing()).toThrow(TypeError);
    // Not a thenable: awaiting a service never calls it.
    expect((tools.knowledge as unknown as { then?: unknown }).then).toBeUndefined();
  });
});

describe('the capacity check before an automatic switch', () => {
  it("takes 13.2's limits for the voice engines and none for the other dependencies", () => {
    expect(engineCallLimit('voice.inbound', 'gpt-live')).toBe(50);
    expect(engineCallLimit('voice.outbound', 'ultravox')).toBeNull();
    expect(engineCallLimit('voice.inbound', 'elevenlabs')).toBe(4);
    expect(engineCallLimit('voice.inbound', 'unknown-engine')).toBe(0);
    expect(engineCallLimit('email', 'postmark')).toBeNull();
    expect(Object.keys(ENGINE_CALL_LIMITS).sort()).toEqual(['elevenlabs', 'gpt-live', 'ultravox']);
  });

  it('counts the calls not ended in the direction of the dependency', async () => {
    await database.ready();
    await database.seedOrg('org_capacity');
    const check = callCapacity();
    const fits = (dependency: Dependency, to: string) =>
      withPlatform(database.db, (tx) => check({ dependency, from: 'gpt-live', to, tx }));
    expect(await fits('voice.inbound', 'elevenlabs')).toBe(true);
    expect(await fits('voice.inbound', 'unknown-engine')).toBe(false);
    await withPlatform(database.db, async (tx) => {
      await inModule(tx, 'core', async (trx) => {
        await trx
          .insertInto('core.agents')
          .values({ id: 'agent_capacity', org_id: 'org_capacity', name: 'Front desk' })
          .execute();
        await trx.insertInto('core.contacts').values({ id: 'contact_capacity', org_id: 'org_capacity' }).execute();
      });
      // Four inbound calls not ended, one ended, and one outbound: 4 > 80% of ElevenLabs' 4.
      const call = (id: string, direction: 'inbound' | 'outbound', ended: boolean) => ({
        id,
        org_id: 'org_capacity',
        agent_id: 'agent_capacity',
        direction,
        to_number: '+16045550123',
        engine: 'gpt-live',
        status: ended ? 'ended' : 'in_progress',
        ...(direction === 'outbound' ? { task_id: 'task_capacity' } : {}),
        ...(ended ? { ended_at: new Date() } : {}),
      });
      await inModule(tx, 'calls', async (trx) => {
        // An outbound call belongs to its task (calls_outbound_has_task).
        await trx
          .insertInto('calls.tasks')
          .values({
            id: 'task_capacity',
            org_id: 'org_capacity',
            contact_id: 'contact_capacity',
            phone: '+16045550123',
            purpose: 'follow_up',
            goal: 'Ask how it went.',
            not_before: new Date(),
            status: 'in_progress',
          })
          .execute();
        await trx
          .insertInto('calls.calls')
          .values([
            call('call_c1', 'inbound', false),
            call('call_c2', 'inbound', false),
            call('call_c3', 'inbound', false),
            call('call_c4', 'inbound', false),
            call('call_c5', 'inbound', true),
            call('call_c6', 'outbound', false),
          ])
          .execute();
      });
    });
    expect(await fits('voice.inbound', 'elevenlabs')).toBe(false);
    expect(await fits('voice.inbound', 'gpt-live')).toBe(true);
    expect(await fits('voice.outbound', 'elevenlabs')).toBe(true);
    expect(await fits('voice.inbound', 'ultravox')).toBe(true);
  });
});
