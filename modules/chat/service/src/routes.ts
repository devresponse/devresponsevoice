// W2-CHAT's routes: the public chat (design 21.3) and the admin and operator endpoints (21.4), each
// implemented with the catalog's own route object (packages/api-kit README, "Implementing a route").
// The widget's files (loader, frame and assets) are built by modules/chat/widget.

import {
  ApiProblem,
  assertIfMatch,
  chat,
  chatAsset,
  chatChannelHook,
  chatFrame,
  chatLoader,
  chatWidget,
  createRouter,
  decodeCursor,
  domain,
  encodeCursor,
  etagOf,
  listChatMessages,
  opsChat,
  rateChatMessage,
  requestChatTeam,
  type Services,
  sendChatMessage,
  services,
  startChatSession,
} from '@devresponse/voice-api-kit';
import { CHAT_LIMITS, chatRunMessage, DomainError, encodeChatEvent, type OrgId } from '@devresponse/voice-contracts';
import { withOrg, withPlatform } from '@devresponse/voice-db';
import type { Context } from 'hono';
import { orgAllowance, platformSettings, setOrgAllowance, setPlatformSettings } from './allowance.ts';
import { answerEvents, noAnswer } from './answer.ts';
import { queueAppChat, takeWebhook } from './app-chats.ts';
import { fileResponse, frameResponse, type WidgetFiles } from './assets.ts';
import { changeChannel, channelJson, connectChannel, disconnectChannel, getChannel, listChannels } from './channels.ts';
import {
  conversationJson,
  eraseConversation,
  findSession,
  getConversation,
  listConversations,
  publicConversation,
  rateAnswer,
  type Session,
  startConversation,
  takeQuestion,
} from './conversations.ts';
import { limitAddress, limitConversation } from './limits.ts';
import { chatRuntime } from './runtime.ts';
import { queueStaffEmail, reply, setAnswering, takeRequest } from './team.ts';
import {
  allowsWebsite,
  createWidget,
  deleteWidget,
  getWidget,
  type LiveWidget,
  listWidgets,
  liveWidget,
  publicWidgetJson,
  updateWidget,
  widgetJson,
} from './widgets.ts';

export const routes = createRouter();

// The public chat -------------------------------------------------------------------------------------

async function requireWidget(s: Services, key: string): Promise<LiveWidget> {
  const live = await liveWidget(s.db, key);
  if (live === null) throw new ApiProblem('not_found', { detail: 'No chat with that key.' });
  return live;
}

async function requireSession(s: Services, c: Context): Promise<Session> {
  const token = /^Bearer (\S+)$/i.exec(c.req.header('authorization') ?? '')?.[1];
  const session = token === undefined ? null : await findSession(s.db, token, s.now());
  if (session === null) {
    throw new ApiProblem('unauthorized', {
      detail: 'This chat has ended. Start a new one.',
      headers: { 'www-authenticate': 'Bearer' },
    });
  }
  return session;
}

function requireFiles(s: Services): WidgetFiles {
  const { files } = chatRuntime(s);
  if (files === null) throw new ApiProblem('unavailable', { detail: 'The chat widget is not built on this server.' });
  return files;
}

routes.openapi(chatLoader, (c) => {
  const { loader } = requireFiles(services(c));
  // A website's page names this file for good, so a new version is picked up within the hour.
  return fileResponse(c, loader, 'public, max-age=3600') as never;
});

routes.openapi(chatAsset, (c) => {
  const file = requireFiles(services(c)).assets.get(c.req.valid('param').file);
  if (file === undefined) throw new ApiProblem('not_found', { detail: 'No such file.' });
  return fileResponse(c, file, 'public, max-age=31536000, immutable') as never;
});

routes.openapi(chatFrame, async (c) => {
  const s = services(c);
  await limitAddress(s, c, 'reads');
  const files = requireFiles(s);
  const live = await requireWidget(s, c.req.valid('param').key);
  return frameResponse(c, files, live, chatRuntime(s).humanCheck) as never;
});

routes.openapi(chatWidget, async (c) => {
  const s = services(c);
  await limitAddress(s, c, 'reads');
  const live = await requireWidget(s, c.req.valid('param').key);
  // A site that isn't on the widget's list would get a button whose panel the browser refuses to show.
  const origin = c.req.header('origin');
  if (origin !== undefined && !allowsWebsite(live.widget.websites, origin)) {
    throw new ApiProblem('not_allowed', { detail: `${origin} is not one of this chat's websites.` });
  }
  c.header('vary', 'origin', { append: true });
  c.header('cache-control', 'public, max-age=60');
  return c.json(publicWidgetJson(live, chatRuntime(s).humanCheck?.siteKey ?? null), 200);
});

routes.openapi(startChatSession, async (c) => {
  const s = services(c);
  const body = c.req.valid('json');
  await limitAddress(s, c, 'sessions');
  const live = await requireWidget(s, body.widget_key);
  await chatRuntime(s).humanCheck?.verify(body.human_check_token);
  c.header('cache-control', 'no-store');
  return c.json(await startConversation(s.db, live, body, s.now()), 201);
});

routes.openapi(sendChatMessage, async (c) => {
  const s = services(c);
  const input = c.req.valid('json');
  await limitAddress(s, c, 'messages');
  const session = await requireSession(s, c);
  if (input.threadId !== session.conversation.id) {
    throw new ApiProblem('invalid_input', { detail: "threadId is not this session's conversation." });
  }
  const message = chatRunMessage(input);
  if (message === null || message.id === '' || message.id.length > 128) {
    throw new ApiProblem('invalid_input', {
      detail: "The last message must be the user's, with text and an ID of at most 128 characters.",
    });
  }
  if (message.text.length > CHAT_LIMITS.MESSAGE_MAX_CHARS) {
    throw new ApiProblem('invalid_input', {
      detail: `A message has at most ${CHAT_LIMITS.MESSAGE_MAX_CHARS} characters.`,
    });
  }
  await limitConversation(s, session.conversation.id);
  const { history, answering } = await withOrg(s.db, session.orgId, async (tx) => {
    const taken = await takeQuestion(tx, session, message, s.now());
    if (taken.waitingSince !== null) {
      await queueStaffEmail(s, tx, session.conversation.id, { why: 'waiting', at: taken.waitingSince });
    }
    return taken;
  });

  // Ends when the visitor's connection does, so the model stops writing for nobody.
  const gone = new AbortController();
  const events =
    answering === 'staff'
      ? noAnswer(session, input.runId)
      : answerEvents(s, session, { runId: input.runId, text: message.text, history }, gone.signal);
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await events.next();
      if (gone.signal.aborted) return;
      if (next.done) controller.close();
      else controller.enqueue(encoder.encode(encodeChatEvent(next.value)));
    },
    async cancel() {
      gone.abort();
      await events.return();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
    },
  }) as never;
});

routes.openapi(listChatMessages, async (c) => {
  const s = services(c);
  await limitAddress(s, c, 'polls');
  const session = await requireSession(s, c);
  const { after } = c.req.valid('query');
  const body = await withOrg(s.db, session.orgId, (tx) =>
    publicConversation(tx, session.conversation.id, after, s.now()),
  );
  c.header('cache-control', 'no-store');
  return c.json(body, 200);
});

routes.openapi(requestChatTeam, async (c) => {
  const s = services(c);
  const input = c.req.valid('json');
  await limitAddress(s, c, 'requests');
  const session = await requireSession(s, c);
  const body = await withOrg(s.db, session.orgId, async (tx) => {
    const before = await takeRequest(s, tx, session, input);
    return publicConversation(tx, session.conversation.id, before, s.now());
  });
  c.header('cache-control', 'no-store');
  return c.json(body, 201);
});

routes.openapi(rateChatMessage, async (c) => {
  const s = services(c);
  const { helpful } = c.req.valid('json');
  await limitAddress(s, c, 'messages');
  const session = await requireSession(s, c);
  await withOrg(s.db, session.orgId, (tx) => rateAnswer(tx, session.conversation.id, c.req.valid('param').id, helpful));
  return c.body(null, 204);
});

// The organization's endpoints (21.4) ---------------------------------------------------------------

routes.openapi(chat.listChatWidgets, async (c) => {
  const query = c.req.valid('query');
  const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor).id;
  const page = await withOrg(services(c).db, c.get('orgId'), (tx) =>
    listWidgets(tx, { limit: query.limit, ...(typeof after === 'string' ? { after } : {}) }),
  );
  return c.json(
    {
      items: page.items.map(widgetJson),
      next_cursor: page.nextAfter === null ? null : encodeCursor({ id: page.nextAfter }),
    },
    200,
  );
});

routes.openapi(chat.createChatWidget, async (c) => {
  const body = c.req.valid('json');
  const orgId = c.get('orgId');
  const row = await withOrg(services(c).db, orgId, (tx) => createWidget(tx, orgId, body));
  return c.json(widgetJson(row), 201);
});

routes.openapi(chat.getChatWidget, async (c) => {
  const { id } = c.req.valid('param');
  return c.json(widgetJson(await withOrg(services(c).db, c.get('orgId'), (tx) => getWidget(tx, id))), 200);
});

routes.openapi(chat.patchChatWidget, async (c) => {
  const { id } = c.req.valid('param');
  const body = c.req.valid('json');
  const row = await withOrg(services(c).db, c.get('orgId'), async (tx) => {
    const current = await getWidget(tx, id, true);
    assertIfMatch(c, etagOf(widgetJson(current)));
    return updateWidget(tx, current, body);
  });
  return c.json(widgetJson(row), 200);
});

routes.openapi(chat.deleteChatWidget, async (c) => {
  const { id } = c.req.valid('param');
  const s = services(c);
  await withOrg(s.db, c.get('orgId'), async (tx) => {
    const current = await getWidget(tx, id, true);
    assertIfMatch(c, etagOf(widgetJson(current)));
    await deleteWidget(tx, current, s.now());
  });
  return c.body(null, 204);
});

// Messaging apps (21.7) -------------------------------------------------------------------------------

routes.openapi(chatChannelHook, async (c) => {
  await takeWebhook(services(c), c.req.valid('param').routeToken, {
    headers: c.req.header(),
    body: new Uint8Array(await c.req.arrayBuffer()),
  });
  return c.body(null, 200);
});

routes.openapi(chat.listChatChannels, async (c) => {
  const query = c.req.valid('query');
  const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor).id;
  const page = await withOrg(services(c).db, c.get('orgId'), (tx) =>
    listChannels(tx, { limit: query.limit, ...(typeof after === 'string' ? { after } : {}) }),
  );
  return c.json(
    {
      items: page.items.map(channelJson),
      next_cursor: page.nextAfter === null ? null : encodeCursor({ id: page.nextAfter }),
    },
    200,
  );
});

routes.openapi(chat.createChatChannel, async (c) => {
  return c.json(channelJson(await connectChannel(services(c), c.get('orgId'), c.req.valid('json'))), 201);
});

routes.openapi(chat.getChatChannel, async (c) => {
  const { id } = c.req.valid('param');
  return c.json(channelJson(await withOrg(services(c).db, c.get('orgId'), (tx) => getChannel(tx, id))), 200);
});

routes.openapi(chat.patchChatChannel, async (c) => {
  const { id } = c.req.valid('param');
  const row = await changeChannel(services(c), c.get('orgId'), id, c.req.valid('json'), (current) =>
    assertIfMatch(c, etagOf(channelJson(current))),
  );
  return c.json(channelJson(row), 200);
});

routes.openapi(chat.deleteChatChannel, async (c) => {
  const { id } = c.req.valid('param');
  await disconnectChannel(services(c), c.get('orgId'), id, (current) => assertIfMatch(c, etagOf(channelJson(current))));
  return c.body(null, 204);
});

// The organization's conversations ---------------------------------------------------------------------

function positionOf(cursor: string): { at: Date; id: string } {
  const { at, id } = decodeCursor(cursor);
  if (typeof at !== 'string' || Number.isNaN(Date.parse(at)) || typeof id !== 'string') {
    throw new DomainError('invalid_input', 'The cursor is not one this list wrote.');
  }
  return { at: new Date(at), id };
}

routes.openapi(chat.listChatConversations, async (c) => {
  const query = c.req.valid('query');
  const s = services(c);
  const page = await withOrg(s.db, c.get('orgId'), (tx) =>
    listConversations(tx, {
      limit: query.limit,
      unanswered: query.unanswered !== undefined,
      unhelpful: query.unhelpful !== undefined,
      waiting: query.waiting !== undefined,
      ...(query.widget_id === undefined ? {} : { widgetId: query.widget_id }),
      ...(query.cursor === undefined ? {} : { after: positionOf(query.cursor) }),
    }),
  );
  return c.json(
    {
      items: page.items.map((row) => conversationJson(row, s.now())),
      next_cursor: page.next === null ? null : encodeCursor({ at: page.next.at.toISOString(), id: page.next.id }),
    },
    200,
  );
});

routes.openapi(chat.getChatConversation, async (c) => {
  const { id } = c.req.valid('param');
  const s = services(c);
  return c.json(await withOrg(s.db, c.get('orgId'), (tx) => getConversation(tx, id, s.now())), 200);
});

routes.openapi(chat.patchChatConversation, async (c) => {
  const { id } = c.req.valid('param');
  const { answering } = c.req.valid('json');
  const s = services(c);
  return c.json(await withOrg(s.db, c.get('orgId'), (tx) => setAnswering(tx, id, answering, s.now())), 200);
});

routes.openapi(chat.replyToChatConversation, async (c) => {
  const { id } = c.req.valid('param');
  const { text } = c.req.valid('json');
  const s = services(c);
  const { source, userId } = c.get('caller');
  const author = source.kind === 'session' ? userId : `${source.kind}:${source.id}`;
  const message = await withOrg(s.db, c.get('orgId'), async (tx) => {
    const stored = await reply(tx, id, { text, author }, s.now());
    if (stored.delivery === 'waiting') await queueAppChat(s, tx, id);
    return stored;
  });
  return c.json(message, 201);
});

routes.openapi(chat.deleteChatConversation, async (c) => {
  const { id } = c.req.valid('param');
  await withOrg(services(c).db, c.get('orgId'), (tx) => eraseConversation(tx, id));
  return c.body(null, 204);
});

async function requireAllowance(s: Services, orgId: string, change?: { replies: number | null }) {
  const found = await withPlatform(s.db, async (tx) => {
    const before = await orgAllowance(tx, orgId, s.now(), 0);
    if (before !== null && change !== undefined) await setOrgAllowance(tx, orgId, change.replies);
    return before;
  });
  if (found !== null) {
    // Only an organization that exists has credits to read.
    const left = await withOrg(s.db, orgId as OrgId, (tx) => domain(s, 'limits').usesLeft(tx, 'ai_chat_reply'));
    const allowance = await withPlatform(s.db, (tx) => orgAllowance(tx, orgId, s.now(), left ?? 0));
    if (allowance !== null) return allowance;
  }
  throw new DomainError('not_found', 'No organization with that ID.');
}

routes.openapi(chat.getChatUsage, async (c) => {
  return c.json((await requireAllowance(services(c), c.get('orgId'))).usage, 200);
});

// The operators' endpoints (21.4) -------------------------------------------------------------------

routes.openapi(opsChat.getOpsChatSettings, async (c) => {
  const s = services(c);
  return c.json(await withPlatform(s.db, (tx) => platformSettings(tx, s.now())), 200);
});

routes.openapi(opsChat.patchOpsChatSettings, async (c) => {
  const s = services(c);
  const { monthly_ai_replies, daily_ai_replies } = c.req.valid('json');
  const settings = await withPlatform(s.db, async (tx) => {
    await setPlatformSettings(tx, {
      ...(monthly_ai_replies === undefined ? {} : { monthly_ai_replies }),
      ...(daily_ai_replies === undefined ? {} : { daily_ai_replies }),
    });
    return platformSettings(tx, s.now());
  });
  return c.json(settings, 200);
});

routes.openapi(opsChat.getOpsChatOrg, async (c) => {
  return c.json(await requireAllowance(services(c), c.req.valid('param').id), 200);
});

routes.openapi(opsChat.putOpsChatOrg, async (c) => {
  const replies = c.req.valid('json').monthly_ai_replies;
  return c.json(await requireAllowance(services(c), c.req.valid('param').id, { replies }), 200);
});
