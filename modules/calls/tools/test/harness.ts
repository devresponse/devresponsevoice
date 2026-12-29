// The tool server for tests: the API kit with this package's router, real call tokens signed with a
// made-up key built at run time, the test database holding two organizations' calls, and the
// contracts' fakes as the tool services (AGENTS.md rule 3), wired with the dispatcher as the server
// wires it. Both organizations get the same shapes of data, with different words, so a test can
// show that a token for one never reaches the other's.

import {
  type CallTokens,
  createApiApp,
  createCallTokens,
  type KitTokenVerifier,
  type Services,
} from '@devresponse/voice-api-kit';
import {
  type AgentId,
  type AppointmentId,
  type CallContext,
  type CallId,
  type CallTaskId,
  type CallTokenClaims,
  type ContactId,
  type E164,
  type OrgId,
  Secret,
  type ToolCallResult,
  type ToolName,
  type ToolServices,
} from '@devresponse/voice-contracts';
import {
  FakeAdapterLookup,
  FakeAppointmentBook,
  FakeAppointmentService,
  FakeCallCommands,
  FakeCallerVerification,
  FakeConsentService,
  FakeKnowledgeService,
  FakeMessageService,
  FakeTaskService,
  FakeVoiceEngine,
  fakeOrgTransaction,
} from '@devresponse/voice-contracts/fakes';
import { createLogger, type Logger } from '@devresponse/voice-core';
import { FakeNotifications, inModule, type VoiceDatabase, withOrg, withPlatform } from '@devresponse/voice-db';
import { sendNothing, type TestDatabaseHandle } from '@devresponse/voice-db/testing';
import type { Kysely } from 'kysely';
import { createToolDispatcher, orgTransactions } from '../src/dispatcher.ts';
import { routes } from '../src/routes.ts';

export const silentLogger: Logger = createLogger({ write: () => {} });

/** FakeAppointmentBook's clock: Monday 5 January 2026, 09:00 in Toronto. */
export const NOW = new Date('2026-01-05T14:00:00Z');
export const TOMORROW = '2026-01-06';

/** The engines the calls run on: one reports key presses, one doesn't (7.1 "Per call"). */
export const ENGINE_WITH_KEYPAD = 'gpt-live';
export const ENGINE_WITHOUT_KEYPAD = 'ultravox';

/** One organization's calls and the IDs of what the fakes hold for it. */
export interface OrgFixture {
  orgId: OrgId;
  agentId: AgentId;
  /** Live inbound call from `caller`, on the engine with a keypad. */
  inboundCall: CallId;
  /** Live inbound call with the number withheld, on the engine without a keypad. */
  withheldCall: CallId;
  /** Live outbound call for `task`, to `callee`. */
  outboundCall: CallId;
  /** An inbound call that has ended. */
  endedCall: CallId;
  /** Live outbound call for `plainTask`: a follow-up that doesn't allow transfers. */
  plainOutboundCall: CallId;
  caller: E164;
  callee: E164;
  /** The caller's contact and appointment (on `slots[0]`). */
  callerContact: ContactId;
  callerAppointment: AppointmentId;
  /** The callee's contact and appointment (on `slots[1]`), the subject of `task`. */
  calleeContact: ContactId;
  calleeAppointment: AppointmentId;
  /** A reschedule task that allows transfers. */
  task: CallTaskId;
  plainTask: CallTaskId;
  serviceName: string;
  /** Open slots tomorrow, in order; 0 and 1 are held by the appointments above. */
  slots: string[];
  /** What searchKnowledge answers for `question`. */
  question: string;
  answer: string;
  transferTarget: string;
}

export interface ToolServer {
  app: { request(request: Request): Response | Promise<Response> };
  tokens: CallTokens;
  services: Services;
  fakes: ToolServices & {
    book: FakeAppointmentBook;
    knowledge: FakeKnowledgeService;
    messages: FakeMessageService;
    appointments: FakeAppointmentService;
    verification: FakeCallerVerification;
    consent: FakeConsentService;
    calls: FakeCallCommands;
    tasks: FakeTaskService;
  };
  /** The texted codes, newest last. */
  codes: string[];
  a: OrgFixture;
  b: OrgFixture;
  /** A signed token for one of the fixture's calls, with every tool its direction offers unless `tools` says. */
  token(ctx: CallContext, tools?: readonly ToolName[]): Promise<string>;
  /** The CallContext of a fixture's call, as the routes build it. */
  ctx(org: OrgFixture, call: 'inbound' | 'withheld' | 'outbound' | 'plainOutbound' | 'ended'): CallContext;
}

// Fictional numbers (555-0100 to 555-0199), never real ones (AGENTS.md "Secrets and data").
const NUMBERS = {
  a: { caller: '+15145550111', callee: '+15145550112', desk: '+15145550113', org: '+15145550114' },
  b: { caller: '+15145550121', callee: '+15145550122', desk: '+15145550123', org: '+15145550124' },
} as const;

/** A made-up key, built at run time from short parts so no secret-looking literal is committed. */
function madeUpKey(): Secret {
  return new Secret(['tools', 'test', 'key', 'only'].join('-').repeat(3).slice(0, 48));
}

/** Every tool a direction offers. */
export function offeredTools(direction: 'inbound' | 'outbound'): ToolName[] {
  const inbound: ToolName[] = [
    'getOrgHours',
    'getServices',
    'searchKnowledge',
    'takeMessage',
    'findOpenings',
    'bookAppointment',
    'findMyAppointment',
    'verifyCaller',
    'changeAppointment',
    'recordPreference',
    'noteUnansweredQuestion',
    'transferCall',
    'endCall',
  ];
  const outbound: ToolName[] = [
    'getOrgHours',
    'getServices',
    'searchKnowledge',
    'takeMessage',
    'findOpenings',
    'findMyAppointment',
    'verifyCaller',
    'changeAppointment',
    'recordPreference',
    'noteUnansweredQuestion',
    'transferCall',
    'endCall',
    'setTaskOutcome',
  ];
  return direction === 'inbound' ? inbound : outbound;
}

/** Servers started in this file: each gets organizations of its own in the file's database. */
let servers = 0;

export async function startToolServer(
  database: TestDatabaseHandle,
  options: { logger?: Logger } = {},
): Promise<ToolServer> {
  const db = database.db as Kysely<VoiceDatabase>;
  const codes: string[] = [];
  let codeCount = 0;
  const book = new FakeAppointmentBook();
  const verification = new FakeCallerVerification({
    book,
    attemptsPerCall: 3,
    codes: () => {
      codeCount += 1;
      const code = String(100000 + codeCount * 7919).slice(0, 6);
      codes.push(code);
      return code;
    },
  });
  const appointments = new FakeAppointmentService({ book, verification });
  const tasks = new FakeTaskService({
    callbackDelaySeconds: 900,
    now: () => NOW,
    mayCall: () => ({ allow: true }),
    appointments,
  });
  const fakes = {
    book,
    knowledge: new FakeKnowledgeService({ now: () => NOW }),
    messages: new FakeMessageService({ tasks, now: () => NOW }),
    appointments,
    verification,
    consent: new FakeConsentService({ now: () => NOW, verification }),
    calls: new FakeCallCommands({ now: () => NOW }),
    tasks,
  };
  const logger = options.logger ?? silentLogger;
  const dispatcher = createToolDispatcher({ services: fakes, inTransaction: orgTransactions(db), logger });
  const adapters = new FakeAdapterLookup({
    bindings: [],
    adapters: {
      'voice.inbound': {
        [ENGINE_WITH_KEYPAD]: () => new FakeVoiceEngine({ engine: ENGINE_WITH_KEYPAD }),
        [ENGINE_WITHOUT_KEYPAD]: () => new FakeVoiceEngine({ engine: ENGINE_WITHOUT_KEYPAD }),
      },
    },
  });
  const services: Services = {
    db,
    notifications: new FakeNotifications(),
    adapters,
    jobs: {
      send: sendNothing(),
      retry: async () => false,
      cancel: async () => false,
      metrics: async () => [],
      list: async () => ({ items: [], next: null }),
      get: async () => null,
    },
    now: () => NOW,
    logger,
    domains: { ...fakes, toolDispatcher: dispatcher },
  };
  const tokens = createCallTokens({ keys: [{ kid: 'k1', secret: madeUpKey() }], now: () => NOW });
  const verifier: KitTokenVerifier = {
    verify: async () => {
      throw new Error('no kit tokens on tool routes');
    },
  };
  const { app } = createApiApp({ verifier, routers: [routes], logger, now: () => NOW, services, callTokens: tokens });

  servers += 1;
  const a = await seedOrg(database, db, fakes, 'a', servers);
  const b = await seedOrg(database, db, fakes, 'b', servers);

  const ctx: ToolServer['ctx'] = (org, call) => {
    const base = { orgId: org.orgId, agentId: org.agentId };
    switch (call) {
      case 'inbound':
        return {
          ...base,
          callId: org.inboundCall,
          direction: 'inbound',
          taskId: null,
          phone: org.caller,
          keypad: true,
        };
      case 'withheld':
        return { ...base, callId: org.withheldCall, direction: 'inbound', taskId: null, phone: null, keypad: false };
      case 'ended':
        return { ...base, callId: org.endedCall, direction: 'inbound', taskId: null, phone: org.caller, keypad: true };
      case 'outbound':
        return { ...base, callId: org.outboundCall, direction: 'outbound', taskId: org.task, phone: org.callee };
      case 'plainOutbound':
        return {
          ...base,
          callId: org.plainOutboundCall,
          direction: 'outbound',
          taskId: org.plainTask,
          phone: org.callee,
        };
    }
  };

  const token: ToolServer['token'] = async (call, tools) => {
    const iat = Math.floor(NOW.getTime() / 1000);
    const base = {
      iat,
      exp: iat + 35 * 60,
      org: call.orgId,
      agent: call.agentId,
      call: call.callId,
      tools: [...(tools ?? offeredTools(call.direction))],
    };
    const claims: CallTokenClaims =
      call.direction === 'inbound'
        ? { ...base, direction: 'inbound' }
        : { ...base, direction: 'outbound', task: call.taskId };
    return tokens.sign(claims);
  };

  return { app, tokens, services, fakes, codes, a, b, token, ctx };
}

async function seedOrg(
  database: TestDatabaseHandle,
  db: Kysely<VoiceDatabase>,
  fakes: ToolServer['fakes'],
  key: 'a' | 'b',
  server: number,
): Promise<OrgFixture> {
  const orgId = `org_tools_${server}_${key}`;
  const agentId = `agt_tools_${server}_${key}`;
  const numbers = NUMBERS[key];
  const label = key === 'a' ? 'Alpha' : 'Beta';
  await database.seedOrg(orgId, { name: `${label} Clinic`, timezone: 'America/Toronto' });

  // The fakes: the same shapes in both organizations, different words.
  const serviceName = 'Haircut';
  fakes.knowledge.addService(orgId, {
    name: serviceName,
    description: `${label} cut`,
    durationMinutes: 30,
    price: null,
    priceNote: null,
    booking: 'book',
  });
  const question = 'Do you take walk-ins?';
  const answer = `${label}: walk-ins are welcome before noon.`;
  fakes.knowledge.setSearchAnswer(orgId, question, [{ text: answer, kind: 'faq', document_id: null }]);

  const serviceId = fakes.book.addService(orgId, { name: serviceName, booking: 'book' });
  const slots = fakes.book.addOpenings(orgId, {
    service: serviceId,
    date: TOMORROW,
    times: [
      { start: '09:00', end: '09:30' },
      { start: '10:00', end: '10:30' },
      { start: '11:00', end: '11:30' },
      { start: '12:00', end: '12:30' },
    ],
  });
  const callerContact = fakes.book.addContact(orgId, {
    id: `con_tools_${server}_${key}_caller`,
    phone: numbers.caller,
    name: `${label} Caller`,
  });
  const calleeContact = fakes.book.addContact(orgId, {
    id: `con_tools_${server}_${key}_callee`,
    phone: numbers.callee,
    name: `${label} Callee`,
  });
  const callerAppointment = fakes.book.addAppointment(orgId, { contactId: callerContact, slot: slots[0] as string });
  const calleeAppointment = fakes.book.addAppointment(orgId, { contactId: calleeContact, slot: slots[1] as string });

  fakes.tasks.seedContact(orgId, { id: calleeContact, phone: numbers.callee, name: `${label} Callee` });
  const tx = fakeOrgTransaction(orgId);
  const subject = { kind: 'appointment', id: calleeAppointment } as const;
  const created = await fakes.tasks.create(tx, {
    contactId: calleeContact,
    purpose: 'reschedule',
    goal: 'Move the appointment',
    subject,
    allowTransfer: true,
  });
  if (!created.created) throw new Error(`the ${label} task was not created: ${created.reason}`);
  const plain = await fakes.tasks.create(tx, {
    contactId: calleeContact,
    purpose: 'reschedule',
    goal: 'Move the appointment, without transfers',
    subject,
  });
  if (!plain.created) throw new Error(`the ${label} plain task was not created: ${plain.reason}`);
  await fakes.tasks.startAttempt(tx, created.task.id);
  await fakes.tasks.startAttempt(tx, plain.task.id);
  fakes.book.addTask(orgId, { id: created.task.id, contactId: calleeContact, subject });
  fakes.book.addTask(orgId, { id: plain.task.id, contactId: calleeContact, subject });
  const transferTarget = `${label} front desk`;
  fakes.calls.setTransferTargets(orgId, agentId, [{ name: transferTarget, number: numbers.desk }]);

  // The calls, in the database, as call setup and the dialer write them: the agent and the callee's
  // contact as the core module, the tasks and calls as the calls module.
  const call = (id: string) => `call_tools_${server}_${key}_${id}`;
  await withOrg(db, orgId, async (dbTx) => {
    await inModule(dbTx, 'core', async (core) => {
      await core
        .insertInto('core.agents')
        .values({ id: agentId, org_id: orgId, name: `${label} desk` })
        .execute();
      await core
        .insertInto('core.contacts')
        .values({ id: calleeContact, org_id: orgId, display_name: `${label} Callee` })
        .execute();
    });
  });
  // Each server's FakeTaskService counts its task IDs from task_1, and calls.tasks keys a task by its
  // ID alone, so an earlier server's tasks in this file's database, and the calls made for them, go
  // first. Each describe starts its own server once the one before has finished with its own.
  const taskIds = [created.task.id, plain.task.id];
  await withPlatform(db, (tx) =>
    inModule(tx, 'calls', async (trx) => {
      await trx.deleteFrom('calls.calls').where('task_id', 'in', taskIds).execute();
      await trx.deleteFrom('calls.tasks').where('id', 'in', taskIds).execute();
    }),
  );
  await withOrg(db, orgId, (dbTx) =>
    inModule(dbTx, 'calls', async (trx) => {
      const task = (id: CallTaskId, goal: string, allowTransfer: boolean) => ({
        id,
        org_id: orgId,
        contact_id: calleeContact,
        phone: numbers.callee,
        purpose: 'reschedule',
        goal,
        not_before: NOW,
        allow_transfer: allowTransfer,
        status: 'in_progress',
      });
      await trx
        .insertInto('calls.tasks')
        .values([
          task(created.task.id, 'Move the appointment', true),
          task(plain.task.id, 'Move the appointment, without transfers', false),
        ])
        .execute();
      const inbound = {
        org_id: orgId,
        agent_id: agentId,
        direction: 'inbound' as const,
        to_number: numbers.org,
        status: 'in_progress',
      };
      const outbound = {
        org_id: orgId,
        agent_id: agentId,
        direction: 'outbound' as const,
        from_number: numbers.org,
        to_number: numbers.callee,
        engine: ENGINE_WITH_KEYPAD,
        status: 'in_progress',
      };
      await trx
        .insertInto('calls.calls')
        .values([
          { ...inbound, id: call('in'), from_number: numbers.caller, engine: ENGINE_WITH_KEYPAD },
          { ...inbound, id: call('withheld'), from_number: null, engine: ENGINE_WITHOUT_KEYPAD },
          {
            ...inbound,
            id: call('ended'),
            from_number: numbers.caller,
            engine: ENGINE_WITH_KEYPAD,
            status: 'ended',
            ended_at: NOW,
          },
          { ...outbound, id: call('out'), task_id: created.task.id },
          { ...outbound, id: call('plain'), task_id: plain.task.id },
        ])
        .execute();
    }),
  );

  return {
    orgId,
    agentId,
    inboundCall: call('in'),
    withheldCall: call('withheld'),
    outboundCall: call('out'),
    endedCall: call('ended'),
    plainOutboundCall: call('plain'),
    caller: numbers.caller,
    callee: numbers.callee,
    callerContact,
    callerAppointment,
    calleeContact,
    calleeAppointment,
    task: created.task.id,
    plainTask: plain.task.id,
    serviceName,
    slots,
    question,
    answer,
    transferTarget,
  };
}

// The two routes, behind one shape, so every tool test runs through both --------------------------

/** What one route answered. */
export interface RouteAnswer {
  status: number;
  /** The tool's answer, when the route answered one; null for problem+json. */
  result: ToolCallResult<ToolName> | null;
  /** The parsed body, as sent. */
  body: unknown;
}

/** POST /tools/{name} with the token and the input as the JSON body. */
export async function viaHttp(server: ToolServer, token: string, name: string, input: unknown): Promise<RouteAnswer> {
  const res = await server.app.request(
    new Request(`http://voice.test/tools/${name}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(input),
    }),
  );
  const text = await res.text();
  const body: unknown = text === '' ? null : JSON.parse(text);
  if (res.status !== 200) return { status: res.status, result: null, body };
  const answer = body as Record<string, unknown>;
  const result =
    'error' in answer && Object.keys(answer).length === 1
      ? ({ ok: false, error: answer } as ToolCallResult<ToolName>)
      : ({ ok: true, output: answer } as ToolCallResult<ToolName>);
  return { status: res.status, result, body };
}

export type Route = (server: ToolServer, token: string, name: string, input: unknown) => Promise<RouteAnswer>;

let rpcIds = 0;

/** POST /mcp with one JSON-RPC message, as a 2025-era client sends it (Streamable HTTP, no session). */
export async function postMcp(
  server: ToolServer,
  token: string,
  message: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; contentType: string | null; body: unknown }> {
  const res = await server.app.request(
    new Request('http://voice.test/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
        ...headers,
      },
      body: typeof message === 'string' ? message : JSON.stringify(message),
    }),
  );
  const text = await res.text();
  return {
    status: res.status,
    contentType: res.headers.get('content-type'),
    body: text === '' ? null : JSON.parse(text),
  };
}

/** A `tools/call` over /mcp, its MCP result read back as the dispatcher's answer (contracts Q25). */
export async function viaMcp(server: ToolServer, token: string, name: string, input: unknown): Promise<RouteAnswer> {
  rpcIds += 1;
  const answer = await postMcp(server, token, {
    jsonrpc: '2.0',
    id: rpcIds,
    method: 'tools/call',
    params: { name, arguments: input },
  });
  if (answer.status !== 200) return { status: answer.status, result: null, body: answer.body };
  const rpc = answer.body as {
    result?: {
      content: Array<{ type: string; text: string }>;
      structuredContent?: Record<string, unknown>;
      isError?: boolean;
    };
    error?: unknown;
  };
  if (rpc.result === undefined) throw new Error(`a JSON-RPC error, not a tool answer: ${JSON.stringify(rpc.error)}`);
  const { content, structuredContent, isError } = rpc.result;
  if (content.length !== 1 || content[0]?.type !== 'text') throw new Error('a tool answer is one text block');
  const parsed: unknown = JSON.parse(content[0].text);
  if (isError === true) {
    if (structuredContent !== undefined) throw new Error('an error carries no structuredContent (Q25)');
    return { status: 200, result: { ok: false, error: parsed } as ToolCallResult<ToolName>, body: parsed };
  }
  if (JSON.stringify(parsed) !== JSON.stringify(structuredContent)) {
    throw new Error('the text block and structuredContent disagree');
  }
  return { status: 200, result: { ok: true, output: structuredContent } as ToolCallResult<ToolName>, body: parsed };
}
