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
    const { db } = services(c);
    const page = await withOrg(db, c.get('orgId'), (tx) =>
      listAgents(tx, { limit: query.limit, ...(typeof after === 'string' ? { after } : {}) }),
    );
    return c.json(
      {
        items: page.items.map(agentJson),
        next_cursor: page.nextAfter === null ? null : encodeCursor({ id: page.nextAfter }),
      },
      200,
    );
  });

  routes.openapi(org.createAgent, async (c) => {
    const body = c.req.valid('json');
    const s = services(c);
    const row = await withOrg(s.db, c.get('orgId'), (tx) => createAgent(s, tx, body, greetingQueue(s)));
    return c.json(agentJson(row), 201);
  });

  routes.openapi(org.getAgent, async (c) => {
    const { id } = c.req.valid('param');
    const { db } = services(c);
    const row = await withOrg(db, c.get('orgId'), (tx) => getAgent(tx, id));
    return c.json(agentJson(row), 200);
  });

  routes.openapi(org.patchAgent, async (c) => {
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');
    const s = services(c);
    const row = await withOrg(s.db, c.get('orgId'), async (tx) => {
      const current = await getAgent(tx, id, true);
      assertIfMatch(c, etagOf(agentJson(current)));
      return updateAgent(s, tx, current, body, greetingQueue(s));
    });
    return c.json(agentJson(row), 200);
  });

  routes.openapi(org.deleteAgent, async (c) => {
    const { id } = c.req.valid('param');
    const s = services(c);
    await withOrg(s.db, c.get('orgId'), async (tx) => {
      const current = await getAgent(tx, id, true);
      assertIfMatch(c, etagOf(agentJson(current)));
      await deleteAgent(s, tx, current);
    });
    return c.body(null, 204);
  });
}
