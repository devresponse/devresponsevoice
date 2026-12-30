// `/v1/agents` (design 10.4 "Agents"). A recorded greeting is attached, released and queued for
// conversion in the transaction that saves the agent (agents.ts). The conversion job is sent in that
// transaction (`{ tx }`), so it exists only once the agent does; a job that finds the agent holding
// another upload by then does nothing (greetings.ts, `stale`).

import {
  assertIfMatch,
  type createRouter,
  decodeCursor,
  encodeCursor,
  etagOf,
  org,
  services,
} from '@devresponse/voice-api-kit';
import { withOrg } from '@devresponse/voice-db';
import {
  agentJson,
  createAgent,
  deleteAgent,
  getAgent,
  listAgents,
  type QueueGreeting,
  updateAgent,
  workingAgents,
} from './agents.ts';
import { convertGreetingJob } from './jobs.ts';

type Router = ReturnType<typeof createRouter>;
type ServicesOf = ReturnType<typeof services>;

/** Sends `greetings.convert` in the agent's transaction, keyed by the upload. */
export function greetingQueue(s: ServicesOf): QueueGreeting {
  return async (tx, input) => {
    await s.jobs.send(convertGreetingJob, input, { singletonKey: input.uploadId, tx });
  };
}

export function registerAgentRoutes(routes: Router): void {
  routes.openapi(org.listAgents, async (c) => {
    const query = c.req.valid('query');
    const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor).id;
    const s = services(c);
    const { page, working } = await withOrg(s.db, c.get('orgId'), async (tx) => ({
      page: await listAgents(tx, { limit: query.limit, ...(typeof after === 'string' ? { after } : {}) }),
      working: await workingAgents(s, tx),
    }));
    return c.json(
      {
        items: page.items.map((row) => agentJson(row, working)),
        next_cursor: page.nextAfter === null ? null : encodeCursor({ id: page.nextAfter }),
      },
      200,
    );
  });

  routes.openapi(org.createAgent, async (c) => {
    const body = c.req.valid('json');
    const s = services(c);
    const agent = await withOrg(s.db, c.get('orgId'), async (tx) => {
      const row = await createAgent(s, tx, body, greetingQueue(s));
      return agentJson(row, await workingAgents(s, tx));
    });
    return c.json(agent, 201);
  });

  routes.openapi(org.getAgent, async (c) => {
    const { id } = c.req.valid('param');
    const s = services(c);
    const agent = await withOrg(s.db, c.get('orgId'), async (tx) =>
      agentJson(await getAgent(tx, id), await workingAgents(s, tx)),
    );
    return c.json(agent, 200);
  });

  routes.openapi(org.patchAgent, async (c) => {
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');
    const s = services(c);
    const agent = await withOrg(s.db, c.get('orgId'), async (tx) => {
      const current = await getAgent(tx, id, true);
      const working = await workingAgents(s, tx);
      assertIfMatch(c, etagOf(agentJson(current, working)));
      return agentJson(await updateAgent(s, tx, current, body, greetingQueue(s)), working);
    });
    return c.json(agent, 200);
  });

  routes.openapi(org.deleteAgent, async (c) => {
    const { id } = c.req.valid('param');
    const s = services(c);
    await withOrg(s.db, c.get('orgId'), async (tx) => {
      const current = await getAgent(tx, id, true);
      assertIfMatch(c, etagOf(agentJson(current, await workingAgents(s, tx))));
      await deleteAgent(s, tx, current);
    });
    return c.body(null, 204);
  });
}
