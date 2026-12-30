import { FakeAdapterLookup, FakePeopleDirectory } from '@devresponse/voice-contracts/fakes';
import { FakeNotifications, type VoiceDatabase } from '@devresponse/voice-db';
import { sendNothing } from '@devresponse/voice-db/testing';
import { describe, expect, it } from '@devresponse/voice-testing';
import type { Kysely } from 'kysely';
import { createRouter } from '../src/app.ts';
import { org } from '../src/catalog/index.ts';
import {
  domain,
  jobServices,
  ServiceNotWiredError,
  type Services,
  ServicesMissingError,
  services,
} from '../src/services.ts';
import { caller, memoryLogger, NOW, ORG, request, silentLogger, testApp } from './helpers.ts';

const CALLERS = { agents: caller(['voice.agents.manage']) };

const PERSON = { userId: 'user_owner', email: 'owner@example.test', name: 'Owner' };

/** Services built the way a package's tests build them: fakes, and a database the test never queries. */
function testServices(domains: Services['domains'] = {}): Services {
  return {
    db: {} as Kysely<VoiceDatabase>,
    adapters: new FakeAdapterLookup({ bindings: [], adapters: {} }),
    jobs: {
      send: sendNothing(),
      retry: async () => false,
      cancel: async () => false,
      metrics: async () => [],
      list: async () => ({ items: [], next: null }),
      get: async () => null,
    },
    notifications: new FakeNotifications(),
    now: () => NOW,
    logger: silentLogger,
    domains,
  };
}

/** A route that reads the clock from its services and the owners from another package's service. */
function ownersRouter() {
  const router = createRouter();
  router.openapi(org.getAgent, async (c) => {
    const found = services(c);
    const owners = await domain(found, 'people').list(c.get('orgId'), 'owners');
    return c.json(
      {
        id: c.req.valid('param').id,
        name: owners.map((person) => person.email).join(','),
        voices: {},
        languages: ['en'],
        greeting: { text: 'Hello', upload_id: null },
        instructions: null,
        transfer_targets: [],
        paused: false,
        created_at: found.now().toISOString(),
        updated_at: found.now().toISOString(),
      },
      200,
    );
  });
  return router;
}

describe('services: what routes and jobs reach beyond their own package', () => {
  it('hands each request the services the app was built with', async () => {
    const people = new FakePeopleDirectory();
    people.setPeople(ORG, 'owners', [PERSON]);
    const { app } = testApp(CALLERS, { routers: [ownersRouter()], services: testServices({ people }) });

    const response = await app.fetch(request('GET', '/v1/agents/agt_1', { token: 'agents' }));

    expect(response.status).toBe(200);
    const body = (await response.json()) as { name: string; created_at: string };
    expect(body.name).toBe('owner@example.test');
    expect(body.created_at).toBe(NOW.toISOString());
  });

  it('answers 500, and logs why, when a route needs a service the server has not wired', async () => {
    const { logger, lines } = memoryLogger();
    const { app } = testApp(CALLERS, { routers: [ownersRouter()], services: testServices(), logger });

    const response = await app.fetch(request('GET', '/v1/agents/agt_1', { token: 'agents' }));

    expect(response.status).toBe(500);
    expect(response.headers.get('content-type')).toContain('application/problem+json');
    const logged = lines.find((line) => line.msg === 'unhandled error');
    expect(String(logged?.error)).toContain('"people" service is not wired');
  });

  it('answers 500, and logs why, when the app was built without services', async () => {
    const { logger, lines } = memoryLogger();
    const { app } = testApp(CALLERS, { routers: [ownersRouter()], logger });

    const response = await app.fetch(request('GET', '/v1/agents/agt_1', { token: 'agents' }));

    expect(response.status).toBe(500);
    const logged = lines.find((line) => line.msg === 'unhandled error');
    expect(String(logged?.error)).toContain('built without services');
  });

  it('says Voice is not enabled when a row names an organization Voice does not have, and only then', async () => {
    const failing = (constraint: string) => {
      const router = createRouter();
      router.openapi(org.getAgent, () => {
        throw Object.assign(new Error('violates foreign key constraint'), { code: '23503', constraint });
      });
      return testApp(CALLERS, { routers: [router], services: testServices(), logger: silentLogger }).app;
    };
    const ask = () => request('GET', '/v1/agents/agt_1', { token: 'agents' });

    const unknown = await failing('agents_org_id_fkey').fetch(ask());
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({
      code: 'not_found',
      detail: 'Voice is not enabled for this organization.',
    });
    expect((await failing('phone_numbers_agent_id_fkey').fetch(ask())).status).toBe(500);
  });

  it('gives a wired service back, and names the missing one', () => {
    const people = new FakePeopleDirectory();
    const found = testServices({ people });
    expect(domain(found, 'people')).toBe(people);
    expect(() => domain(found, 'contacts')).toThrow(ServiceNotWiredError);
    expect(() => domain(found, 'contacts')).toThrow(/"contacts" service/);
  });

  it("reads a job's services, and refuses a run started without them", () => {
    const found = testServices();
    expect(jobServices({ services: found })).toBe(found);
    expect(() => jobServices({ services: undefined })).toThrow(ServicesMissingError);
    expect(() => jobServices({ services: { db: {} } })).toThrow(/started without services/);
    const { notifications: _dropped, ...withoutNotifications } = found;
    expect(() => jobServices({ services: withoutNotifications })).toThrow(/started without services/);
  });
});
