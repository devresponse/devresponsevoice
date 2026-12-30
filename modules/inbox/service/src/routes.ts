// The inbox's routes (/v1/inbox; api-kit catalog v1/inbox.ts), each implemented with the catalog's own
// route object, so its schema and scope stay as declared. Every handler works in the organization's
// transaction, as the inbox module.

import {
  assertIfMatch,
  createRouter,
  decodeCursor,
  domain,
  encodeCursor,
  etagOf,
  inbox,
  services,
} from '@devresponse/voice-api-kit';
import { DomainError, type KitCaller, PeopleLookupError, type PlanFeature } from '@devresponse/voice-contracts';
import { withOrg } from '@devresponse/voice-db';
import {
  addLabel,
  addNote,
  type ConversationFilter,
  getConversationDetail,
  listConversations,
  markRead,
  patchConversation,
  removeLabel,
  requestReply,
  type Sort,
  type Status,
} from './conversations.ts';
import { createLabel, deleteLabel, listLabels, type OrderPosition, patchLabel } from './labels.ts';
import { createView, deleteView, listViews, patchView, requireView } from './views.ts';

export const routes = createRouter();

/** Who acts: the person, or the API key or OAuth client the token came from (as chat names an author). */
export function actorOf(caller: KitCaller): string {
  return caller.source.kind === 'session' ? caller.userId : `${caller.source.kind}:${caller.source.id}`;
}

const POSITION = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

function invalidCursor(): DomainError {
  return new DomainError('invalid_input', 'The cursor is not one this list wrote.');
}

/** A time-and-ID cursor this package wrote, with a date the calendar has. */
function timePosition(cursor: string): { at: string; id: string; na?: number } {
  const p = decodeCursor(cursor);
  const at = p.at;
  const id = p.id;
  if (typeof at !== 'string' || !POSITION.test(at) || typeof id !== 'string' || id === '') throw invalidCursor();
  const millis = new Date(`${at.slice(0, 23)}Z`);
  if (Number.isNaN(millis.getTime()) || millis.toISOString().slice(0, 23) !== at.slice(0, 23)) throw invalidCursor();
  const na = p.na;
  if (na !== undefined && na !== 0 && na !== 1) throw invalidCursor();
  return { at, id, ...(na === undefined ? {} : { na }) };
}

function orderPosition(cursor: string): OrderPosition {
  const p = decodeCursor(cursor);
  if (typeof p.p !== 'number' || !Number.isInteger(p.p) || typeof p.id !== 'string' || p.id === '') {
    throw invalidCursor();
  }
  return { p: p.p, id: p.id };
}

const flag = (value: 'true' | 'false' | undefined): boolean | undefined =>
  value === undefined ? undefined : value === 'true';

// Conversations -------------------------------------------------------------------------------------

routes.openapi(inbox.listInboxConversations, async (c) => {
  const query = c.req.valid('query');
  const s = services(c);
  const actor = actorOf(c.get('caller'));
  const after = query.cursor === undefined ? undefined : timePosition(query.cursor);
  const page = await withOrg(s.db, c.get('orgId'), async (tx) => {
    let base: ConversationFilter = {};
    let sort: Sort = 'newest';
    if (query.view_id !== undefined) {
      const view = await requireView(tx, actor, query.view_id);
      base = view.filter;
      sort = view.sort;
    }
    const filter: ConversationFilter = { ...base };
    if (query.status !== undefined) filter.status = query.status.split(',') as Status[];
    if (query.assignee !== undefined) filter.assignee = query.assignee;
    if (query.channel !== undefined) filter.channel = query.channel;
    if (query.needs_action !== undefined) filter.needs_action = flag(query.needs_action);
    if (query.label_id !== undefined) filter.label_id = query.label_id;
    if (query.contact_id !== undefined) filter.contact_id = query.contact_id;
    if (query.unread !== undefined) filter.unread = flag(query.unread);
    if (query.starred !== undefined) filter.starred = flag(query.starred);
    if (query.q !== undefined) filter.q = query.q;
    if (query.sort !== undefined) sort = query.sort;
    return listConversations(tx, actor, {
      filter,
      sort,
      limit: query.limit,
      ...(after === undefined ? {} : { after }),
    });
  });
  return c.json({ items: page.items, next_cursor: page.next === null ? null : encodeCursor({ ...page.next }) }, 200);
});

/**
 * The ETag of a conversation read with its items: `"<the conversation's>.<the whole answer's>"`. The second
 * part changes with the items, so a cached answer is never stale; the first is what a change compares, so
 * the tag of any page of the items serves as its If-Match (`readTag`).
 */
function detailTag(conversation: unknown, answer: unknown): string {
  return `${etagOf(conversation).slice(0, -1)}.${etagOf(answer).slice(1)}`;
}

/** The tag in `If-Match` that was read with the items of the conversation as it is now, else its own tag. */
function readTag(header: string | undefined, current: string): string {
  const tags = (header ?? '').split(',').map((tag) => tag.trim());
  return tags.find((tag) => tag.startsWith(`${current.slice(0, -1)}.`)) ?? current;
}

routes.openapi(inbox.getInboxConversation, async (c) => {
  const { id } = c.req.valid('param');
  const query = c.req.valid('query');
  const s = services(c);
  const before = query.cursor === undefined ? undefined : timePosition(query.cursor);
  const detail = await withOrg(s.db, c.get('orgId'), (tx) =>
    getConversationDetail(tx, actorOf(c.get('caller')), id, {
      limit: query.limit,
      ...(before === undefined ? {} : { before: { at: before.at, id: before.id } }),
    }),
  );
  const answer = {
    ...detail.conversation,
    items: detail.items,
    older_items_cursor: detail.older === null ? null : encodeCursor({ ...detail.older }),
  };
  c.header('etag', detailTag(detail.conversation, answer));
  return c.json(answer, 200);
});

routes.openapi(inbox.patchInboxConversation, async (c) => {
  const { id } = c.req.valid('param');
  const body = c.req.valid('json');
  const s = services(c);
  const changed = await withOrg(s.db, c.get('orgId'), (tx) =>
    patchConversation(tx, actorOf(c.get('caller')), id, body, s.now(), (current) =>
      assertIfMatch(c, readTag(c.req.header('if-match'), etagOf(current))),
    ),
  );
  c.header('etag', etagOf(changed));
  return c.json(changed, 200);
});

routes.openapi(inbox.createInboxNote, async (c) => {
  const { id } = c.req.valid('param');
  const { body } = c.req.valid('json');
  const s = services(c);
  const note = await withOrg(s.db, c.get('orgId'), (tx) => addNote(tx, actorOf(c.get('caller')), id, body, s.now()));
  return c.json(note, 201);
});

/** What the organization's tier needs for a reply (docs/design/billing-design.md, section 3). */
const REPLY_FEATURES: Readonly<Partial<Record<string, PlanFeature>>> = { sms: 'texts', email: 'email' };

routes.openapi(inbox.createInboxReply, async (c) => {
  const { id } = c.req.valid('param');
  const body = c.req.valid('json');
  const s = services(c);
  const reply = await withOrg(s.db, c.get('orgId'), async (tx) => {
    const requested = await requestReply(
      tx,
      actorOf(c.get('caller')),
      id,
      {
        body_text: body.body_text,
        ...(body.channel === undefined ? {} : { channel: body.channel }),
        ...(body.source_thread_id === undefined ? {} : { source_thread_id: body.source_thread_id }),
        ...(body.to === undefined ? {} : { to: body.to }),
        ...(body.subject === undefined ? {} : { subject: body.subject }),
      },
      s.now(),
    );
    // The channel is only known now. A refusal undoes the request; an answer in a chat works on every tier.
    const feature = REPLY_FEATURES[requested.channel];
    if (feature !== undefined) await domain(s, 'limits').requireFeature(tx, feature);
    return requested;
  });
  return c.json(reply, 202);
});

routes.openapi(inbox.markInboxConversationRead, async (c) => {
  const { id } = c.req.valid('param');
  const body = c.req.valid('json');
  const s = services(c);
  const conversation = await withOrg(s.db, c.get('orgId'), (tx) =>
    markRead(
      tx,
      actorOf(c.get('caller')),
      id,
      { unread: body.unread, ...(body.starred === undefined ? {} : { starred: body.starred }) },
      s.now(),
    ),
  );
  return c.json(conversation, 200);
});

routes.openapi(inbox.addInboxConversationLabel, async (c) => {
  const { id, label_id } = c.req.valid('param');
  const s = services(c);
  const conversation = await withOrg(s.db, c.get('orgId'), (tx) =>
    addLabel(tx, actorOf(c.get('caller')), id, label_id),
  );
  return c.json(conversation, 200);
});

routes.openapi(inbox.removeInboxConversationLabel, async (c) => {
  const { id, label_id } = c.req.valid('param');
  await withOrg(services(c).db, c.get('orgId'), (tx) => removeLabel(tx, id, label_id));
  return c.body(null, 204);
});

// Teammates ------------------------------------------------------------------------------------------

routes.openapi(inbox.listInboxTeammates, async (c) => {
  const s = services(c);
  try {
    const people = await domain(s, 'people').list(c.get('orgId'), 'call_readers');
    c.header('cache-control', 'no-store');
    return c.json({ items: people.map(({ userId, name, email }) => ({ id: userId, name, email })) }, 200);
  } catch (error) {
    if (!(error instanceof PeopleLookupError)) throw error;
    s.logger.warn('the inbox could not read the teammates', { error: error.message });
    throw new DomainError('unavailable', "The list of teammates can't be read right now. Try again in a minute.");
  }
});

// Labels ---------------------------------------------------------------------------------------------

routes.openapi(inbox.listInboxLabels, async (c) => {
  const query = c.req.valid('query');
  const after = query.cursor === undefined ? undefined : orderPosition(query.cursor);
  const page = await withOrg(services(c).db, c.get('orgId'), (tx) =>
    listLabels(tx, { limit: query.limit, ...(after === undefined ? {} : { after }) }),
  );
  return c.json({ items: page.items, next_cursor: page.next === null ? null : encodeCursor({ ...page.next }) }, 200);
});

routes.openapi(inbox.createInboxLabel, async (c) => {
  const body = c.req.valid('json');
  const s = services(c);
  const label = await withOrg(s.db, c.get('orgId'), (tx) => createLabel(tx, body, s.now()));
  return c.json(label, 201);
});

routes.openapi(inbox.patchInboxLabel, async (c) => {
  const { id } = c.req.valid('param');
  const body = c.req.valid('json');
  const label = await withOrg(services(c).db, c.get('orgId'), (tx) =>
    patchLabel(tx, id, body, (current) => assertIfMatch(c, etagOf(current))),
  );
  c.header('etag', etagOf(label));
  return c.json(label, 200);
});

routes.openapi(inbox.deleteInboxLabel, async (c) => {
  const { id } = c.req.valid('param');
  await withOrg(services(c).db, c.get('orgId'), (tx) => deleteLabel(tx, id));
  return c.body(null, 204);
});

// Saved views ----------------------------------------------------------------------------------------

routes.openapi(inbox.listInboxViews, async (c) => {
  const query = c.req.valid('query');
  const after = query.cursor === undefined ? undefined : orderPosition(query.cursor);
  const page = await withOrg(services(c).db, c.get('orgId'), (tx) =>
    listViews(tx, actorOf(c.get('caller')), { limit: query.limit, ...(after === undefined ? {} : { after }) }),
  );
  return c.json({ items: page.items, next_cursor: page.next === null ? null : encodeCursor({ ...page.next }) }, 200);
});

routes.openapi(inbox.createInboxView, async (c) => {
  const body = c.req.valid('json');
  const s = services(c);
  const view = await withOrg(s.db, c.get('orgId'), (tx) =>
    createView(tx, actorOf(c.get('caller')), body as Parameters<typeof createView>[2], s.now()),
  );
  return c.json(view, 201);
});

routes.openapi(inbox.patchInboxView, async (c) => {
  const { id } = c.req.valid('param');
  const body = c.req.valid('json');
  const view = await withOrg(services(c).db, c.get('orgId'), (tx) =>
    patchView(tx, actorOf(c.get('caller')), id, body as Parameters<typeof patchView>[3], (current) =>
      assertIfMatch(c, etagOf(current)),
    ),
  );
  c.header('etag', etagOf(view));
  return c.json(view, 200);
});

routes.openapi(inbox.deleteInboxView, async (c) => {
  const { id } = c.req.valid('param');
  await withOrg(services(c).db, c.get('orgId'), (tx) => deleteView(tx, actorOf(c.get('caller')), id));
  return c.body(null, 204);
});
