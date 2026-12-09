// W2-TASK's routes (design 10.4 "Call tasks"), each implemented with the catalog's own route object,
// so its schema and scope stay as declared (packages/api-kit README, "Implementing a route"). Making
// and cancelling a task needs `voice.outbound.manage`; reading them, that or `voice.calls.read` or
// `voice.calls.manage` (QUESTIONS.md Q5). Acting for an organization (`DR-Act-As`), staff read every
// task and may only cancel one (contracts Q242; ACT_AS_WRITES), which the scope check enforces from
// the path.

import {
  ApiProblem,
  createRouter,
  decodeCursor,
  domain,
  encodeCursor,
  outbound,
  services,
} from '@devresponse/voice-api-kit';
import { DomainError } from '@devresponse/voice-contracts';
import { withOrg } from '@devresponse/voice-db';
import { isTaskPosition, listTasks, requireTaskJson, type TaskPosition } from './api.ts';
import { cancelTask } from './service.ts';

export const routes = createRouter();

routes.openapi(outbound.createCallTask, async (c) => {
  const body = c.req.valid('json');
  const s = services(c);
  const tasks = domain(s, 'tasks');
  const created = await withOrg(s.db, c.get('orgId'), async (tx) => {
    const result = await tasks.create(tx, {
      contactId: body.contact_id,
      purpose: body.purpose,
      goal: body.goal,
      subject: body.subject ?? null,
      ...(body.not_before === undefined ? {} : { notBefore: new Date(body.not_before) }),
      notAfter: body.not_after === undefined || body.not_after === null ? null : new Date(body.not_after),
      allowTransfer: body.allow_transfer ?? false,
    });
    if (!result.created) return result;
    return { created: true as const, json: await requireTaskJson(tx, result.task.id) };
  });
  // The rules engine's standing reason, such as `do_not_call`: a 422 whose body carries it (10.4).
  if (!created.created) {
    throw new ApiProblem('not_callable', {
      reason: created.reason,
      detail: `This number may not be called now: ${created.reason}.`,
    });
  }
  return c.json(created.json, 201);
});

routes.openapi(outbound.listCallTasks, async (c) => {
  const query = c.req.valid('query');
  let after: TaskPosition | undefined;
  if (query.cursor !== undefined) {
    const position = decodeCursor(query.cursor);
    if (!isTaskPosition(position.c, position.id)) {
      throw new DomainError('invalid_input', 'The cursor is not one this list wrote.');
    }
    after = { createdAt: String(position.c), id: String(position.id) };
  }
  const page = await withOrg(services(c).db, c.get('orgId'), (tx) =>
    listTasks(tx, {
      limit: query.limit,
      ...(query.status === undefined ? {} : { status: query.status }),
      ...(query.campaign_id === undefined ? {} : { campaignId: query.campaign_id }),
      ...(after === undefined ? {} : { after }),
    }),
  );
  return c.json(
    {
      items: page.items,
      next_cursor: page.next === null ? null : encodeCursor({ c: page.next.createdAt, id: page.next.id }),
    },
    200,
  );
});

routes.openapi(outbound.getCallTask, async (c) => {
  const { id } = c.req.valid('param');
  const task = await withOrg(services(c).db, c.get('orgId'), (tx) => requireTaskJson(tx, id));
  return c.json(task, 200);
});

routes.openapi(outbound.cancelCallTask, async (c) => {
  const { id } = c.req.valid('param');
  const s = services(c);
  const task = await withOrg(s.db, c.get('orgId'), async (tx) => {
    await cancelTask(tx, id, domain(s, 'events'));
    return requireTaskJson(tx, id);
  });
  return c.json(task, 200);
});
