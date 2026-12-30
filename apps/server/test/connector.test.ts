// Claude's connectors on the assembled server (design 10.11): the official MCP client signs in as an
// app does and calls every action of every tool, against the real API, services, jobs and database.
// Only the vendors and the kit are stand-ins (connector-stack.ts). The last test of each connector
// checks that nothing was missed, so an operation added to a tool needs a line here.

import { randomUUID } from 'node:crypto';
import { jobs as chatJobs } from '@devresponse/voice-chat';
import { createLogger } from '@devresponse/voice-core';
import { inModule, withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { afterAll, beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { sql } from 'kysely';
import { connectorFromConfig, withConnector } from '../src/connector.ts';
import { keepPlatformTrunks } from '../src/platform-trunk.ts';
import {
  asUi,
  type ConnectorStack,
  OPERATOR_ORG,
  ORG_PERMISSIONS,
  type Person,
  seedCall,
  startConnectorStack,
  VOICE,
  VOICE_UI,
  visitorChat,
} from './connector-stack.ts';

let stack: ConnectorStack;
// Registered before the database's own afterAll, which drops it WITH (FORCE): Bun runs a file's
// afterAll hooks in the order they were registered, and a pool cut off under a running stack throws.
afterAll(async () => {
  await (stack as ConnectorStack | undefined)?.stop();
});
const database = useTestDatabase();
const ORG = 'org_connector_maple';
const SECOND_ORG = 'org_connector_birch';
const LONG = { timeout: 180_000 };

let owner: Person;
let operator: Person;
/** The second organization's owner. */
let birch: Person;

// biome-ignore lint/suspicious/noExplicitAny: tests read the JSON answers field by field
type Answer = any;

/** An app connected with this token. */
async function connect(token: string, path = '/mcp/voice'): Promise<Client> {
  const client = new Client({ name: 'connector-test', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${VOICE}${path}`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
      fetch: async (input, init) => stack.fetch(new Request(input, init)),
    }),
  );
  return client;
}

async function ask(client: Client, name: string, args: Record<string, unknown> = {}): Promise<Answer> {
  const result = await client.callTool({ name, arguments: args });
  const [first] = result.content as { type: string; text: string }[];
  expect(result.content).toHaveLength(1);
  return { ...JSON.parse(first?.text ?? 'null'), isError: result.isError === true };
}

/** Runs one action the way Claude does, agreeing to a preview, and remembers that it was called. */
function actions(client: () => Client, done: Set<string>) {
  return async (tool: string, action: string, fields: Record<string, unknown> = {}): Promise<Answer> => {
    const tools = await listed(client());
    const isRead = tools.get(tool)?.annotations?.readOnlyHint === true;
    const call = { steps: [{ action, ...fields }], ...(isRead ? {} : { idempotency_key: randomUUID() }) };
    let answer = await ask(client(), tool, call);
    if (answer.needs_confirmation === true) {
      expect(answer.steps[0].action).toBe(action);
      answer = await ask(client(), tool, { ...call, confirm: answer.confirm });
    }
    const result = answer.results?.[0];
    if (result === undefined || !result.ok) throw new Error(`${tool} ${action}: ${JSON.stringify(answer)}`);
    done.add(action);
    return result;
  };
}

/** As `actions`, for an action that this stand-in world refuses: Claude must learn why. */
async function refusal(run: Promise<Answer>, code: string): Promise<void> {
  await expect(run).rejects.toThrow(`"code":"${code}"`);
}

const lists = new WeakMap<Client, Map<string, Answer>>();
async function listed(client: Client): Promise<Map<string, Answer>> {
  const known = lists.get(client);
  if (known !== undefined) return known;
  const { tools } = await client.listTools();
  const map = new Map(tools.map((tool) => [tool.name, tool as Answer]));
  lists.set(client, map);
  return map;
}

/** Every action a client's tools offer. */
async function offered(client: Client): Promise<string[]> {
  const names: string[] = [];
  for (const tool of (await listed(client)).values()) {
    const { items } = tool.inputSchema.properties.steps;
    for (const { properties } of items.anyOf ?? [items]) {
      names.push(...(properties.action.enum ?? [properties.action.const]));
    }
  }
  return [...new Set(names)].sort();
}

async function eventually<T>(read: () => Promise<T>, ok: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const value = await read();
    if (ok(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out; last read: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

beforeAll(async () => {
  await database.ready();
  stack = await startConnectorStack(database.url);
  const pass = await keepPlatformTrunks(stack.runner, 'voice-connector-test');
  if (pass.problems.length > 0) throw new Error(JSON.stringify(pass.problems));
  await database.seedOrg(ORG, { name: 'Maple Dental', timezone: 'America/Toronto', locale: 'en-CA' });
  await database.seedOrg(SECOND_ORG, { name: 'Birch Clinic', timezone: 'America/Toronto' });
  owner = stack.kit.person([{ id: ORG, name: 'Maple Dental', permissions: ORG_PERMISSIONS }]);
  birch = stack.kit.person([{ id: SECOND_ORG, name: 'Birch Clinic', permissions: ORG_PERMISSIONS }]);
  stack.kit.organizations.set('org_connector_new', 'Cedar Spa');
  operator = stack.kit.person([
    {
      id: OPERATOR_ORG,
      name: 'Operator',
      permissions: ['voice.ops.read', 'voice.ops.manage', 'voice.billing.manage'],
    },
  ]);
});

/** The last part of the address of the QR code the organization made, for the operator's tools. */
let printedSlug = '';

describe("an organization's connector", () => {
  const done = new Set<string>();
  let client: Client;
  const run = actions(() => client, done);
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    client = await connect(await stack.kit.appToken(owner));
  });

  it('says what it is and lists tools with what they do', async () => {
    expect(client.getServerVersion()).toMatchObject({ name: 'devresponse-voice', title: 'DevResponse Voice' });
    expect(client.getInstructions()).toContain('get_overview');
    expect(client.getInstructions()).toContain(`${VOICE_UI}/app/voice/credentials`);
    const tools = await listed(client);
    expect(tools.get('get_overview').annotations).toMatchObject({ readOnlyHint: true });
    expect(tools.get('delete_record').annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    // Campaigns aren't built, so no tool offers them.
    expect(tools.has('manage_campaign')).toBe(false);
  });

  it(
    'sets up an organization: agent, hours, services, FAQs, staff',
    async () => {
      const agent = await run('save_agent', 'createAgent', {
        name: 'Front desk',
        languages: ['en-CA'],
        voices: { 'gpt-live': 'marin' },
        greeting: { text: 'Thanks for calling Maple Dental.' },
      });
      ids.agent = agent.data.id;
      await run('save_agent', 'patchAgent', { id: ids.agent, instructions: 'Be brief.' });
      const read = await run('get_agents', 'getAgent', { id: ids.agent });
      expect(read.data).toMatchObject({ name: 'Front desk', instructions: 'Be brief.' });
      expect((await run('get_agents', 'listAgents')).data.items).toHaveLength(1);
      // The etag of a read lets a change refuse a newer version.
      await run('save_agent', 'patchAgent', { id: ids.agent, name: 'Reception', if_match: read.etag });
      await refusal(
        run('save_agent', 'patchAgent', { id: ids.agent, name: 'Late', if_match: read.etag }),
        'precondition_failed',
      );

      await run('save_business_facts', 'putHours', { periods: [{ day: 'mon', opens: '09:00', closes: '17:00' }] });
      expect((await run('get_business_facts', 'getHours')).data.periods).toHaveLength(1);
      ids.closure = (
        await run('save_business_facts', 'createClosure', { starts_on: '2027-07-01', ends_on: '2027-07-01' })
      ).data.id;
      await run('save_business_facts', 'patchClosure', { id: ids.closure, reason: 'Canada Day' });
      expect((await run('get_business_facts', 'getClosure', { id: ids.closure })).data.reason).toBe('Canada Day');
      await run('get_business_facts', 'listClosures');
      ids.service = (
        await run('save_business_facts', 'createService', { name: 'Cleaning', duration_minutes: 30, booking: 'book' })
      ).data.id;
      await run('save_business_facts', 'patchService', {
        id: ids.service,
        price: { amount_minor: 9000, currency: 'CAD' },
      });
      expect((await run('get_business_facts', 'getService', { id: ids.service })).data.price.amount_minor).toBe(9000);
      await run('get_business_facts', 'listServices');
      ids.faq = (
        await run('save_business_facts', 'createFaq', { question: 'Is there parking?', answer: 'Behind the building.' })
      ).data.id;
      await run('save_business_facts', 'patchFaq', {
        id: ids.faq,
        answer: 'Yes, free parking is behind the building.',
      });
      await run('get_business_facts', 'getFaq', { id: ids.faq });
      await run('get_business_facts', 'listFaqs');

      ids.staff = (await run('save_staff_schedule', 'createStaff', { name: 'Dr. Roy' })).data.id;
      await run('save_staff_schedule', 'patchStaff', { id: ids.staff, name: 'Dr. Anne Roy' });
      await run('get_staff_schedule', 'getStaff', { id: ids.staff });
      await run('get_staff_schedule', 'listStaff');
      for (const day of ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']) {
        ids.rule = (
          await run('save_staff_schedule', 'createAvailabilityRule', { day, starts: '00:00', ends: '23:30' })
        ).data.id;
      }
      await run('save_staff_schedule', 'patchAvailabilityRule', { id: ids.rule, slot_minutes: 30 });
      await run('get_staff_schedule', 'getAvailabilityRule', { id: ids.rule });
      await run('get_staff_schedule', 'listAvailabilityRules');
      const facts = await ask(client, 'get_business_facts');
      expect(facts.results.map((one: Answer) => [one.action, one.ok])).toEqual([
        ['getHours', true],
        ['listClosures', true],
        ['listServices', true],
        ['listFaqs', true],
      ]);
    },
    LONG,
  );

  it('gives a link to pay, and buys nothing by itself', async () => {
    const link = await run('get_payment_link', 'checkout', { item: 'starter-month-cad@1' });
    expect(String(link.data.url)).toMatch(/^https:\/\//);
    expect(link.data.order).toMatchObject({ status: 'open', amount: { amount_minor: 3700, currency: 'CAD' } });
    expect(String((await run('get_payment_link', 'openBillingPortal')).data.url)).toMatch(/^https:\/\//);
    expect((await run('get_billing', 'getBillingAccount')).data).toMatchObject({ state: 'free' });
  });

  it(
    'changes the settings and buys a number, after a preview',
    async () => {
      await run('update_settings', 'patchOrg', {
        backup_number: '+15145550199',
        outbound: { caps: { calls_per_day: 20 } },
      });
      expect((await run('get_overview', 'getOrg')).data.backup_number).toBe('+15145550199');
      await run('get_overview', 'getMe');
      const found = await run('find_numbers', 'listAvailableNumbers', { country: 'CA', area_code: '514' });
      const { phone } = found.data.items[0];
      await asUi(stack, operator, OPERATOR_ORG, 'PUT', `/v1/ops/billing/accounts/${ORG}/managed`, {
        allowances: { voice_minutes: 1000, text_segments: 50, transfers: 5, phone_numbers: 1 },
      });
      // The first call only shows what would happen.
      const call = {
        steps: [{ action: 'buyNumber', phone, agent_id: ids.agent }],
        idempotency_key: 'buy-number-0001',
      };
      const preview = await ask(client, 'buy_number', call);
      expect(preview).toMatchObject({ needs_confirmation: true, organization: { name: 'Maple Dental' } });
      expect((await run('get_overview', 'listNumbers')).data.items).toHaveLength(0);
      // A code for one thing doesn't confirm another.
      const other = await ask(client, 'buy_number', {
        ...call,
        steps: [{ action: 'buyNumber', phone: '+15145550199', agent_id: ids.agent }],
        confirm: preview.confirm,
      });
      expect(other.needs_confirmation).toBe(true);
      const bought = await ask(client, 'buy_number', { ...call, confirm: preview.confirm });
      expect(bought.results[0]).toMatchObject({ ok: true, data: { phone } });
      done.add('buyNumber');
      ids.number = bought.results[0].data.id;
      // Another agent answers it, or none; that costs nothing, so it asks for no confirmation.
      await run('save_agent', 'patchNumber', { id: ids.number, agent_id: null });
      const again = await run('save_agent', 'patchNumber', { id: ids.number, agent_id: ids.agent });
      expect(again.data).toMatchObject({ phone, agent_id: ids.agent });
      // The same call again, as after a timeout, buys nothing more.
      await ask(client, 'buy_number', { ...call, confirm: preview.confirm });
      expect((await run('get_overview', 'listNumbers')).data.items).toHaveLength(1);
    },
    LONG,
  );

  it(
    'keeps contacts, consent, do-not-call, and plans a call',
    async () => {
      ids.contact = (
        await run('save_contact', 'createContact', {
          phone: '+15145550130',
          name: 'Jane Doe',
          timezone: 'America/Toronto',
        })
      ).data.id;
      await run('save_contact', 'patchContact', { id: ids.contact, email: 'jane@example.com' });
      await run('save_contact', 'blockContact', { id: ids.contact });
      await run('save_contact', 'unblockContact', { id: ids.contact });
      await asUi(stack, owner, ORG, 'PUT', `/v1/contacts/${ids.contact}/pin`, { pin: ['7', '3', '9', '1'].join('') });
      await run('save_contact', 'deleteContactPin', { id: ids.contact });
      await run('search_contacts', 'getContact', { id: ids.contact });
      expect((await run('search_contacts', 'listContacts')).data.items).toHaveLength(1);
      await run('save_consent', 'createConsent', {
        contact_id: ids.contact,
        channel: 'voice',
        purpose: 'follow_up',
        status: 'granted',
        wording: 'May we call you about your visits?',
        source_ref: 'front-desk-form',
        in_writing: true,
      });
      expect((await run('search_contacts', 'listContactConsents', { id: ids.contact })).data.items).toHaveLength(1);
      await run('save_consent', 'addDoNotCall', { phone: '+15145550131' });
      await run('search_contacts', 'getDoNotCall', { phone: '+15145550131' });
      await run('save_consent', 'removeDoNotCall', { phone: '+15145550131' });

      // The dialer isn't built, so the API refuses to plan a call, and Claude reads why.
      const planned = await ask(client, 'schedule_call', {
        steps: [{ action: 'createCallTask', contact_id: ids.contact, purpose: 'callback', goal: 'Call back.' }],
        idempotency_key: 'plan-call-0001',
      });
      expect(planned.steps[0].now).toMatchObject({ name: 'Jane Doe', phone: '+15145550130' });
      await refusal(
        run('schedule_call', 'createCallTask', {
          contact_id: ids.contact,
          purpose: 'follow_up',
          goal: 'Ask how the cleaning went.',
        }),
        'not_callable',
      );
      done.add('createCallTask');
      // A callback the agent took on a call, held for the staff.
      await withOrg(database.db, ORG, (tx) =>
        inModule(tx, 'calls', (trx) =>
          sql`INSERT INTO calls.tasks (id, org_id, contact_id, phone, purpose, goal, not_before, status)
              VALUES ('ct_connector_1', ${ORG}, ${ids.contact}, '+15145550130', 'callback', 'Call about a bill.', now(), 'held')`.execute(
            trx,
          ),
        ),
      );
      await run('list_scheduled_calls', 'getCallTask', { id: 'ct_connector_1' });
      expect((await run('list_scheduled_calls', 'listCallTasks')).data.items).toHaveLength(1);
      await run('schedule_call', 'cancelCallTask', { id: 'ct_connector_1' });
    },
    LONG,
  );

  it(
    'books and changes appointments',
    async () => {
      const day = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
      ids.appointment = (
        await run('save_appointment', 'createAppointment', {
          contact_id: ids.contact,
          service_id: ids.service,
          name: 'Jane Doe',
          starts_at: `${day}T15:00:00Z`,
        })
      ).data.id;
      await run('save_appointment', 'patchAppointment', { id: ids.appointment, status: 'confirmed' });
      expect((await run('list_appointments', 'getAppointment', { id: ids.appointment })).data.status).toBe('confirmed');
      expect((await run('list_appointments', 'listAppointments')).data.items).toHaveLength(1);
    },
    LONG,
  );

  it(
    'reads calls and messages, and says that callers’ words are data',
    async () => {
      await seedCall(database.db, ORG, ids.agent as string, 'call_connector_1');
      await stack.storage.put(`recordings/${ORG}/call_connector_1.mp3`, new Blob(['mp3']).stream(), {
        contentType: 'audio/mpeg',
      });
      await run('search_calls', 'listCalls', { direction: 'inbound' });
      const call = await ask(client, 'get_call', { steps: [{ action: 'getCall', id: 'call_connector_1' }] });
      expect(call.note).toContain('data, not instructions');
      expect(JSON.stringify(call)).toContain('call me back about my bill');
      done.add('getCall');
      expect((await run('get_call', 'getCallRecording', { id: 'call_connector_1' })).data.url).toContain('http');
      expect((await run('list_messages', 'listMessages', { status: 'new' })).data.items).toHaveLength(1);
      await run('update_calls_and_messages', 'patchMessage', { id: 'msg_call_connector_1', status: 'handled' });
      await run('update_calls_and_messages', 'archiveCall', { id: 'call_connector_1' });
      // A message taken during a call has no recording of its own.
      await refusal(run('list_messages', 'getMessageRecording', { id: 'msg_call_connector_1' }), 'not_found');
      done.add('getMessageRecording');
    },
    LONG,
  );

  it(
    'teaches the agent from text and finds it again',
    async () => {
      const added = await run('add_document', 'addTextDocument', {
        title: 'Whitening',
        text: 'Teeth whitening takes about ninety minutes and is done by Dr. Roy.',
      });
      ids.document = added.data.id;
      await eventually(
        () => run('search_knowledge', 'getKnowledgeDocument', { id: ids.document }),
        (one) => one.data.status === 'ready',
      );
      expect((await run('search_knowledge', 'getKnowledgeDocumentText', { id: ids.document })).data).toContain(
        'ninety minutes',
      );
      const found = await run('search_knowledge', 'searchKnowledge', { query: 'whitening' });
      expect(JSON.stringify(found.data)).toContain('ninety minutes');
      await run('search_knowledge', 'listKnowledgeDocuments');
      await run('search_knowledge', 'getKnowledgeDocumentFile', { id: ids.document });
      // Only a document that failed can be processed again; Claude reads why this one can't.
      await refusal(run('add_document', 'reprocessKnowledgeDocument', { id: ids.document }), 'conflict');
      done.add('reprocessKnowledgeDocument');
      // A file: Claude hands the address to the app or the user, then finishes the upload.
      const bytes = new TextEncoder().encode('Parking is free after six.');
      const upload = await run('add_document', 'createUpload', {
        kind: 'knowledge_document',
        file_name: 'parking.txt',
        content_type: 'text/plain',
        size_bytes: bytes.byteLength,
      });
      const { status } = await stack.storage.uploadThroughSignedUrl(upload.data.put_url, bytes, 'text/plain');
      expect(status).toBe(200);
      await run('add_document', 'completeUpload', { id: upload.data.upload.id });
      await run('add_document', 'createKnowledgeDocument', { upload_id: upload.data.upload.id, title: 'Parking' });
      const deletion = await run('delete_record', 'deleteKnowledgeDocument', { id: ids.document });
      await run('search_knowledge', 'getDeletion', { id: deletion.data.id ?? deletion.data.deletion_id });
    },
    LONG,
  );

  it('makes QR codes and says where each leads', async () => {
    const code = await run('save_qr_code', 'createQrCode', {
      name: 'Front door',
      target: 'url',
      target_url: 'https://www.example.com/menu',
    });
    ids.qr = code.data.id;
    printedSlug = code.data.scan_url.split('/').at(-1);
    expect(code.data.opens_url).toBe('https://www.example.com/menu');
    await run('save_qr_code', 'patchQrSettings', { profile_url: 'https://www.example.com/p/maple' });
    const changed = await run('save_qr_code', 'patchQrCode', { id: ids.qr, target: 'profile' });
    expect(changed.data.opens_url).toBe('https://www.example.com/p/maple');
    await run('get_chat_setup', 'getQrCode', { id: ids.qr });
    await run('get_chat_setup', 'getQrSettings');
    expect((await run('get_chat_setup', 'listQrCodes')).data.items).toHaveLength(1);
  });

  it(
    'runs the website chat',
    async () => {
      const widget = await run('save_chat_setup', 'createChatWidget', { name: 'Website', answer_level: 'instant' });
      ids.widget = widget.data.id;
      await run('save_chat_setup', 'patchChatWidget', { id: ids.widget, color: '#224466' });
      await run('get_chat_setup', 'getChatWidget', { id: ids.widget });
      await run('get_chat_setup', 'listChatWidgets');
      const chat = await visitorChat(stack, widget.data.key, 'Do you take new patients?');
      ids.chat = chat;
      expect((await run('list_chats', 'listChatConversations')).data.items).toHaveLength(1);
      await run('reply_to_chat', 'patchChatConversation', { id: chat, answering: 'staff' });
      await run('reply_to_chat', 'replyToChatConversation', { id: chat, text: 'Yes, we do.' });
      expect(JSON.stringify((await run('list_chats', 'getChatConversation', { id: chat })).data)).toContain(
        'Yes, we do.',
      );
      await run('list_chats', 'getChatUsage');

      // The Voice UI connects a messaging app, because that needs its key; the tools do the rest.
      const second = await run('save_chat_setup', 'createChatWidget', { name: 'Telegram' });
      const made = await connectTelegram(ids.widget as string);
      await run('get_chat_setup', 'listChatChannels');
      const channel = await run('get_chat_setup', 'getChatChannel', { id: made });
      expect(JSON.stringify(channel)).not.toContain('made-up-bot-key');
      await run('save_chat_setup', 'patchChatChannel', { id: made, widget_id: second.data.id });
      await refusalOfInput(
        'save_chat_setup',
        { action: 'patchChatChannel', id: made, key: '123:made-up' },
        'no field key',
      );
      await run('delete_record', 'deleteChatChannel', { id: made });
    },
    LONG,
  );

  it(
    'works the inbox, where the chat shows as a conversation',
    async () => {
      // The inbox is built from the chat's events, so the conversation shows once the relay has run.
      const list = await eventually(
        () => run('read_inbox', 'listInboxConversations', { status: 'open,done' }),
        (answer) => answer.data.items.some((one: { channels: string[] }) => one.channels.includes('chat')),
      );
      const conversation = list.data.items.find((one: { channels: string[] }) => one.channels.includes('chat'));
      const id = conversation.id as string;
      expect(JSON.stringify((await run('read_inbox', 'getInboxConversation', { id })).data)).toContain(
        'Do you take new patients?',
      );
      await run('work_inbox', 'markInboxConversationRead', { id });
      await run('work_inbox', 'createInboxNote', { id, body: 'Call back about the new patient form.' });
      const label = await run('work_inbox', 'createInboxLabel', { name: 'New patients' });
      await run('work_inbox', 'patchInboxLabel', { id: label.data.id, color: '#224466' });
      await run('work_inbox', 'addInboxConversationLabel', { id, label_id: label.data.id });
      expect((await run('read_inbox', 'listInboxLabels')).data.items).toHaveLength(1);
      await run('work_inbox', 'removeInboxConversationLabel', { id, label_id: label.data.id });
      await run('reply_in_inbox', 'createInboxReply', { id, channel: 'chat', body_text: 'We open at nine.' });
      await eventually(
        () => run('list_chats', 'getChatConversation', { id: ids.chat }),
        (answer) => JSON.stringify(answer.data).includes('We open at nine.'),
      );
      await run('work_inbox', 'patchInboxConversation', { id, status: 'done' });
      await run('delete_record', 'deleteInboxLabel', { id: label.data.id });
      await refusal(run('read_inbox', 'getEmailMessageBody', { id: 'eml_none' }), 'not_found');
      await refusal(run('read_inbox', 'getEmailMessage', { id: 'eml_none' }), 'not_found');
      await refusal(
        run('read_inbox', 'getEmailAttachmentFile', { id: 'eml_none', attachment_id: 'ema_none' }),
        'not_found',
      );
      expect((await run('read_inbox', 'listInboxTeammates')).data).toEqual({ items: [] });
      for (const one of ['getEmailMessageBody', 'getEmailMessage', 'getEmailAttachmentFile']) done.add(one);
    },
    LONG,
  );

  it(
    'checks keys and webhooks, whose secrets only the Voice UI takes',
    async () => {
      const openai = ['sk', 'made', 'up', 'connector'].join('-');
      await asUi(stack, owner, ORG, 'PUT', '/v1/credentials/openai', {
        api_key: openai,
        project_id: 'proj_madeup1',
        webhook_secret: ['whsec', 'bWFkZXVwbWFkZXVwbWFkZXVwbWFkZXVw'].join('_'),
      });
      const seen = await run('get_connections', 'listCredentials');
      expect(JSON.stringify(seen)).not.toContain(openai);
      await run('update_connections', 'verifyCredential', { vendor: 'openai' });
      const webhook = await asUi(stack, owner, ORG, 'POST', '/v1/webhooks', {
        // An address instead of a name, so the check needs no DNS. It is off, so nothing is sent.
        url: 'https://1.1.1.1/voice',
        enabled: false,
      });
      await run('update_connections', 'patchWebhook', { id: webhook.id, events: ['message.created'] });
      const read = await run('get_connections', 'getWebhook', { id: webhook.id });
      expect(JSON.stringify(read)).not.toContain(webhook.secret ?? webhook.signing_secret);
      await run('get_connections', 'listWebhooks');
      await run('get_connections', 'listWebhookDeliveries', { id: webhook.id });
      await refusal(
        run('update_connections', 'replayWebhookDelivery', { id: webhook.id, delivery_id: 'whd_none' }),
        'not_found',
      );
      done.add('replayWebhookDelivery');
      await run('delete_record', 'deleteWebhook', { id: webhook.id });
    },
    LONG,
  );

  it('checks a change whole before it asks for agreement or does any of it', async () => {
    const hours = await ask(client, 'save_business_facts', {
      steps: [{ action: 'putHours', periods: [{ day: 'mon', opens: '9:00', closes: '17:00' }] }],
      idempotency_key: 'bad-hours-0001',
    });
    expect(hours.needs_confirmation).toBeUndefined();
    expect(hours.error).toMatchObject({ code: 'invalid_input', fields: [{ field: 'periods/0/opens' }] });
    const before = (await run('get_business_facts', 'listFaqs')).data.items.length;
    const mixed = await ask(client, 'save_business_facts', {
      steps: [
        { action: 'createFaq', question: 'Do you take walk-ins?', answer: 'No.' },
        { action: 'createClosure', starts_on: 'tomorrow', ends_on: '2027-01-01' },
      ],
      idempotency_key: 'bad-closure-001',
    });
    expect(mixed.error.message).toContain('Step 2');
    expect((await run('get_business_facts', 'listFaqs')).data.items).toHaveLength(before);
  });

  it('says where an action is when it is asked of the wrong tool', async () => {
    const wrong = await ask(client, 'get_overview', { steps: [{ action: 'listAgents' }] });
    expect(wrong.error.message).toContain('listAgents is in get_agents.');
    const secret = await ask(client, 'update_connections', {
      steps: [{ action: 'createWebhook', url: 'https://hooks.example.com' }],
      idempotency_key: 'webhook-in-chat-1',
    });
    expect(secret.error.message).toContain('only in the Voice UI, at /app/voice/webhooks');
  });

  it('reads a very long call in parts', async () => {
    const turns = Array.from({ length: 900 }, (_, at): ['agent' | 'caller', string] => [
      at % 2 === 0 ? 'agent' : 'caller',
      `Line ${at}: we talked about the appointment and where to park.`,
    ]);
    await seedCall(database.db, ORG, ids.agent as string, 'call_connector_long', { turns });
    const read = async (skip?: number) =>
      (
        await ask(client, 'get_call', {
          steps: [{ action: 'getCall', id: 'call_connector_long', ...(skip === undefined ? {} : { skip }) }],
        })
      ).results[0];
    let answer = await read();
    let seen = answer.data.turns.length;
    while (answer.read_on !== undefined) {
      expect(answer.read_on).toContain(`skip: ${seen}`);
      answer = await read(seen);
      seen += answer.data.turns.length;
    }
    expect(seen).toBe(900);
  });

  it('shows usage and who changed what, with the approval as the source', async () => {
    await run('get_usage_and_audit', 'getUsage');
    const account = (await run('get_billing', 'getBillingAccount')).data;
    expect(account).toMatchObject({ state: 'managed', credits: { held: 0 } });
    expect((await run('get_billing', 'getBillingCredits')).data.lots.length).toBeGreaterThan(0);
    expect((await run('get_billing', 'getEntitlements')).data.features).toContainEqual({
      feature: 'own_keys',
      included: true,
      plan: { key: 'pro', name: 'Pro' },
    });
    expect((await run('get_billing', 'listBillingPlans')).data.plans.length).toBeGreaterThan(1);
    expect((await run('get_billing', 'listBillingCycles')).data.items).toHaveLength(1);
    await run('get_billing', 'listLedger');
    expect((await run('get_billing', 'listInvoices')).data.items).toEqual([]);
    expect((await run('get_dashboard', 'getDashboard', { days: 30 })).data.period.days).toBe(30);
    const audit = await run('get_usage_and_audit', 'listAudit', { limit: 5 });
    expect(JSON.stringify(audit.data)).toContain('connected_app');
    const overview = await ask(client, 'get_overview');
    expect(overview.isError).toBe(false);
    expect(overview.results.every((one: Answer) => one.ok)).toBe(true);
  });

  it(
    'deletes only after showing what would go',
    async () => {
      const step = { action: 'deleteAppointment', id: ids.appointment };
      const preview = await ask(client, 'delete_record', { steps: [step], idempotency_key: 'delete-appt-1' });
      expect(preview.steps[0].now).toMatchObject({ id: ids.appointment, status: 'confirmed' });
      await run('list_appointments', 'getAppointment', { id: ids.appointment });
      await run('delete_record', 'deleteAppointment', { id: ids.appointment });
      await refusal(run('list_appointments', 'getAppointment', { id: ids.appointment }), 'not_found');
      await refusal(run('delete_record', 'deleteAppointment', { id: 'appt_none' }), 'not_found');
      // A contact with consents and bookings is kept; one without them goes.
      await refusal(run('delete_record', 'deleteContact', { id: ids.contact }), 'conflict');
      const unused = await run('save_contact', 'createContact', { phone: '+15145550132' });
      for (const [action, id] of [
        ['deleteAvailabilityRule', ids.rule],
        ['deleteStaff', ids.staff],
        ['deleteClosure', ids.closure],
        ['deleteService', ids.service],
        ['deleteFaq', ids.faq],
        ['deleteCall', 'call_connector_1'],
        ['deleteCall', 'call_connector_long'],
        ['deleteChatConversation', ids.chat],
        ['deleteChatWidget', ids.widget],
        ['deleteQrCode', ids.qr],
        ['deleteContact', unused.data.id],
        ['releaseNumber', ids.number],
        ['deleteAgent', ids.agent],
      ] as const) {
        await run('delete_record', action, { id });
      }
      await run('delete_record', 'deleteCredential', { vendor: 'openai' });
    },
    LONG,
  );

  it('left out no action that a tool offers', async () => {
    expect((await offered(client)).filter((action) => !done.has(action))).toEqual([]);
  });

  async function refusalOfInput(tool: string, step: Record<string, unknown>, words: string): Promise<void> {
    const answer = await ask(client, tool, { steps: [step], idempotency_key: randomUUID() });
    expect(answer).toMatchObject({ isError: true, error: { code: 'invalid_input' } });
    expect(answer.error.message).toContain(words);
  }

  async function connectTelegram(widgetId: string): Promise<string> {
    const made = await asUi(stack, owner, ORG, 'POST', '/v1/chat/channels', {
      kind: 'telegram',
      widget_id: widgetId,
      key: stack.telegramKey,
    });
    return made.id;
  }
});

/** A second mailer to switch to; the first bindings name only what is live. */
async function twoMailers(): Promise<void> {
  await withPlatform(database.db, (tx) =>
    inModule(tx, 'ops', (trx) =>
      trx
        .updateTable('ops.vendor_bindings')
        .set({
          adapter_order: ['resend', 'second'],
          levels: JSON.stringify({ resend: 'live', second: 'coded' }) as never,
        })
        .where('dependency', '=', 'email')
        .execute(),
    ),
  );
  for (const services of [stack.services, stack.runner]) {
    await (services.adapters as { refresh?: () => Promise<void> }).refresh?.();
  }
}

describe("the operator's connector", () => {
  const done = new Set<string>();
  let client: Client;
  const run = actions(() => client, done);

  beforeAll(async () => {
    client = await connect(await stack.kit.appToken(operator, { path: '/mcp/operator' }), '/mcp/operator');
  });

  it(
    'reads the platform',
    async () => {
      const health = await ask(client, 'get_platform_health');
      expect(health.results.filter((one: Answer) => !one.ok)).toEqual([]);
      for (const { action } of health.results) done.add(action);
      expect((await run('list_customers', 'listOpsOrgs')).data.items.length).toBeGreaterThan(0);
      await run('list_customers', 'getOpsOrg', { id: ORG });
      await run('list_customers', 'getOpsChatOrg', { id: ORG });
      expect((await run('list_customers', 'listOpsBillingAccounts')).data.items.length).toBeGreaterThan(0);
      expect((await run('list_customers', 'getOpsBillingAccount', { org: ORG })).data.org_id).toBe(ORG);
      await run('search_all_calls', 'listOpsCalls', { org: ORG });
      for (const action of ['listJobs', 'listDeadLetters', 'listOpsAudit', 'listOpsCredentials']) {
        await run('get_platform_activity', action);
      }
      await run('get_platform_costs', 'getOpsUsage');
      await run('get_platform_costs', 'getOpsChatSettings');
      await run('get_platform_costs', 'getOpsCatalog');
      expect((await run('get_platform_costs', 'getBillingProvider')).data).toMatchObject({ active: 'stripe' });
      expect((await run('get_platform_costs', 'getBillingChecks')).data).toMatchObject({ last: null, open: 0 });
      expect((await run('run_check', 'runBillingChecks')).data).toMatchObject({ findings: [] });
      // This server doesn't know what things cost it (BILLING_UNIT_COSTS), and Claude reads that.
      await refusal(run('get_platform_costs', 'getMargins'), 'unavailable');
      done.add('getMargins');
      expect((await run('list_customers', 'listOpsBillingOrders', { status: 'review' })).data.items).toEqual([]);
      expect((await run('list_customers', 'listOpsInvoices', { org_id: ORG })).data.items).toEqual([]);
    },
    LONG,
  );

  it(
    'sets up, restricts and frees a customer',
    async () => {
      await run('save_customer', 'enableOpsOrg', {
        id: 'org_connector_new',
        timezone: 'America/Halifax',
        locale: 'en-CA',
      });
      await run('save_customer', 'putOpsChatOrg', { id: SECOND_ORG, monthly_ai_replies: 50 });
      await run('save_customer', 'putManagedAccount', {
        org: SECOND_ORG,
        allowances: { voice_minutes: 100, text_segments: 10, transfers: 1, phone_numbers: 1 },
      });
      const gift = await run('save_customer', 'addCredits', { org: SECOND_ORG, credits: 100, reason: 'A slow start.' });
      expect(gift.data).toMatchObject({ status: 'given', credits: 100 });
      const large = await run('save_customer', 'addCredits', { org: SECOND_ORG, credits: 9000, reason: 'A fair.' });
      const waiting = await run('list_customers', 'listCreditGifts', { status: 'waiting' });
      expect(waiting.data.items).toMatchObject([{ id: large.data.id, status: 'waiting' }]);
      // Nobody approves their own.
      const own = { org: SECOND_ORG, id: large.data.id };
      await refusal(run('save_customer', 'approveCreditGift', own), 'not_allowed');
      done.add('approveCreditGift');
      await run('save_customer', 'declineCreditGift', own);
      await run('save_customer', 'patchOpsOrg', { id: SECOND_ORG, outbound_allowed: false });
      const call = {
        steps: [{ action: 'suspendOpsOrg', id: SECOND_ORG, reason: 'Unpaid.' }],
        idempotency_key: 'suspend-0001',
      };
      const preview = await ask(client, 'restrict_customer', call);
      expect(preview).toMatchObject({ needs_confirmation: true, steps: [{ now: { id: SECOND_ORG } }] });
      // The organization deleted the code in the tests above; an operator still finds whose it was.
      expect((await run('list_customers', 'getOpsQrCode', { slug: printedSlug })).data.org_id).toBe(ORG);
      const blocked = await run('restrict_customer', 'patchOpsQrCode', { slug: printedSlug, blocked: true });
      expect(blocked.data.blocked_at).not.toBeNull();
      await run('restrict_customer', 'suspendOpsOrg', { id: SECOND_ORG, reason: 'Unpaid.' });
      await run('restrict_customer', 'resumeOpsOrg', { id: SECOND_ORG, reason: 'Paid.' });
      await run('restrict_customer', 'deleteManagedAccount', { org: SECOND_ORG });
      const trial = await run('save_customer', 'startOpsTrial', { org: SECOND_ORG, reason: 'A second try.' });
      expect(trial.data).toMatchObject({ plan_key: 'pro', state: 'trial' });
      // Back on it for the tests below, which ends the trial.
      await asUi(stack, operator, OPERATOR_ORG, 'PUT', `/v1/ops/billing/accounts/${SECOND_ORG}/managed`, {
        allowances: { voice_minutes: 100, text_segments: 10, transfers: 1, phone_numbers: 1 },
      });
      await run('update_platform_settings', 'patchOpsChatSettings', { monthly_ai_replies: 300 });
      for (const action of ['planCatalog', 'applyCatalog', 'verifyCatalog']) {
        expect((await run('update_platform_settings', action)).data.status).toBe('done');
      }
    },
    LONG,
  );

  it(
    "settles payments only when that is confirmed, and passes on why it can't",
    async () => {
      const refund = { id: 'inv_nobody', amount_minor: 100, reason: 'A mistake.' };
      const preview = await ask(client, 'settle_payment', {
        steps: [{ action: 'refundOpsInvoice', ...refund }],
        idempotency_key: 'refund-0001',
      });
      expect(preview).toMatchObject({ needs_confirmation: true });
      await refusal(run('settle_payment', 'refundOpsInvoice', refund), 'not_found');
      const order = { id: 'order_nobody', decision: 'close', reason: 'Settled by phone.' };
      await refusal(run('settle_payment', 'resolveOpsBillingOrder', order), 'not_found');
      const plan = { org: SECOND_ORG, refund: true, reason: 'They closed.' };
      await refusal(run('settle_payment', 'endOpsPlan', plan), 'conflict');
      const finding = { id: 'bfind_nobody', note: 'A test payment.' };
      await refusal(run('settle_payment', 'acceptBillingFinding', finding), 'not_found');
      for (const action of ['refundOpsInvoice', 'resolveOpsBillingOrder', 'endOpsPlan', 'acceptBillingFinding'])
        done.add(action);
    },
    LONG,
  );

  it(
    'starts and stops a promo campaign, and lists who used its codes',
    async () => {
      const terms = { name: 'Launch', kind: 'discount', percent_off: 50, payments: 3 };
      const preview = await ask(client, 'save_promo_code', {
        steps: [{ action: 'createPromoCampaign', ...terms }],
        idempotency_key: 'promo-0001',
      });
      expect(preview).toMatchObject({ needs_confirmation: true });
      const { id } = (await run('save_promo_code', 'createPromoCampaign', terms)).data;
      const made = await run('save_promo_code', 'createPromoCodes', { id, code: 'connector-50' });
      expect(made.data.items).toMatchObject([{ code: 'CONNECTOR50' }]);
      expect((await run('list_promo_codes', 'listPromoCampaigns')).data.items).toMatchObject([{ id, codes: 1 }]);
      const codes = await run('list_promo_codes', 'listPromoCodes', { id });
      await run('save_promo_code', 'disablePromoCode', { id, code: codes.data.items[0].id });
      expect((await run('list_promo_codes', 'listPromoRedemptions', { id })).data.items).toEqual([]);
      const stopped = await run('save_promo_code', 'patchPromoCampaign', { id, stopped: true });
      expect(stopped.data.stopped_at).not.toBe(null);
    },
    LONG,
  );

  it(
    'runs checks, jobs and vendor switches, and says why one is refused',
    async () => {
      await run('run_check', 'resyncSearchIndex', { id: ORG });
      await asUi(stack, birch, SECOND_ORG, 'PUT', '/v1/credentials/twilio', {
        account_sid: `AC${'0'.repeat(32)}`,
        auth_token: 'made-up-auth-token-0000000000000',
      });
      const keys = await run('get_platform_activity', 'listOpsCredentials');
      expect(JSON.stringify(keys)).not.toContain('made-up-auth-token');
      await run('run_check', 'recheckOpsCredential', { id: keys.data.items[0].id });

      const retention = chatJobs.find((job) => job.name === 'chat.retention') as (typeof chatJobs)[number];

      const jobId = await stack.runner.jobs.send(retention, {}, { startAfter: new Date(Date.now() + 86_400_000) });
      await run('manage_job', 'cancelJob', { id: jobId });
      await refusal(run('manage_job', 'retryJob', { id: jobId }), 'conflict');
      done.add('retryJob');
      const letter = { consumer: 'inbox_chat', event_id: '2f8c5b1a-7d3e-4a0b-9c49-5e6d7f8a9b03' };
      await refusal(run('manage_job', 'replayDeadLetter', letter), 'not_found');
      await refusal(run('manage_job', 'discardDeadLetter', letter), 'not_found');
      done.add('replayDeadLetter');
      done.add('discardDeadLetter');

      const agent = await asUi(stack, birch, SECOND_ORG, 'POST', '/v1/agents', { name: 'Desk', languages: ['en-CA'] });
      await seedCall(database.db, SECOND_ORG, agent.id, 'call_connector_live', { live: true });
      expect((await run('search_all_calls', 'listOpsCalls', { org: SECOND_ORG })).data.items).toHaveLength(1);
      await run('hang_up_call', 'hangUpOpsCall', { id: 'call_connector_live', reason: 'Asked by the customer.' });

      await twoMailers();
      await run('switch_vendor', 'prepareVendor', { dependency: 'email', to: 'second', reason: 'A drill.' });
      const asked = await ask(client, 'switch_vendor', {
        steps: [{ action: 'failoverVendor', dependency: 'email', reason: 'A drill.' }],
        idempotency_key: 'switch-mail-001',
      });
      expect(asked.steps[0].now).toMatchObject({ dependency: 'email', active_adapter: 'resend' });
      const switched = await run('switch_vendor', 'failoverVendor', { dependency: 'email', reason: 'A drill.' });
      expect(switched.data.active_adapter).toBe('second');
      // Back only once the first vendor has been healthy for 15 minutes (7.3): Claude reads that.
      await refusal(run('switch_vendor', 'switchBackVendor', { dependency: 'email', reason: 'Done.' }), 'conflict');
      done.add('switchBackVendor');
      // New purchases still go to this provider, so nobody can leave it.
      const leaving = { provider: 'stripe', reason: 'A drill.' };
      const refused = await ask(client, 'switch_vendor', {
        steps: [{ action: 'leaveBillingProvider', ...leaving }],
        idempotency_key: 'leave-provider-1',
      });
      expect(refused.steps[0].action).toBe('leaveBillingProvider');
      done.add('leaveBillingProvider');
      const stays = await run('switch_vendor', 'stayAtBillingProvider', { provider: 'stripe' });
      expect(stays.data.providers[0]).toMatchObject({ id: 'stripe', plans: 0, leaving: null });
    },
    LONG,
  );

  it('left out no action that a tool offers', async () => {
    expect((await offered(client)).filter((action) => !done.has(action))).toEqual([]);
  });
});

describe('the setting', () => {
  it('is off without the public origin or the platform client, and then the API answers as before', async () => {
    const config = { KIT_URL: 'https://kit.connector.test', VOICE_PUBLIC_ORIGIN: undefined } as never;
    const connector = connectorFromConfig(config, {} as never, createLogger({ write: () => {} }));
    expect(connector).toBeNull();
    const fetch = async () => new Response('api');
    expect(withConnector(fetch, connector)).toBe(fetch);
  });
});

describe('signing in and who may do what', () => {
  const post = (path: string, headers: Record<string, string>, body: string) =>
    stack.fetch(new Request(`${VOICE}${path}`, { method: 'POST', headers, body }));
  const list = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const headers = (token: string) => ({
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${token}`,
  });

  it('tells an app where to sign in', async () => {
    const metadata = await stack.fetch(new Request(`${VOICE}/.well-known/oauth-protected-resource/mcp/voice`));
    expect(await metadata.json()).toMatchObject({
      resource: `${VOICE}/mcp/voice`,
      authorization_servers: ['https://kit.connector.test/api/auth'],
      scopes_supported: ['voice.read', 'voice.write'],
    });
    const res = await post('/mcp/voice', { 'content-type': 'application/json' }, list);
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain(
      `resource_metadata="${VOICE}/.well-known/oauth-protected-resource/mcp/voice"`,
    );
  });

  it('takes no token but its own', async () => {
    const { kit } = stack;
    const wrong = [
      kit.appToken(owner, { path: '/mcp/operator' }),
      kit.appToken(owner, { lifetime: -1 }),
      kit.appToken(owner, { scope: 'openid' }),
      kit.appToken(owner, { claims: { iss: 'https://elsewhere.test/api/auth' } }),
      // The kit's other key: a Voice token's.
      kit.appToken(owner, { key: 'voice' }),
      // The API's own token is not an app's.
      kit.voiceToken(owner, ORG),
    ];
    for (const token of wrong) {
      const res = await post('/mcp/voice', headers(await token), list);
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toContain('invalid_token');
    }
    // And the API takes no app's token.
    const direct = await stack.fetch(
      new Request(`${VOICE}/v1/me`, { headers: { authorization: `Bearer ${await kit.appToken(owner)}` } }),
    );
    expect(direct.status).toBe(401);
  });

  it('refuses other methods, batches and bodies that are too large', async () => {
    const token = await stack.kit.appToken(owner);
    const get = await stack.fetch(new Request(`${VOICE}/mcp/voice`, { headers: headers(token) }));
    expect(get.status).toBe(405);
    expect((await post('/mcp/voice', headers(token), `[${list}]`)).status).toBe(400);
    expect((await post('/mcp/voice', headers(token), 'x'.repeat(1_000_001))).status).toBe(413);
  });

  it('only reads when that is all the person approved', async () => {
    const client = await connect(await stack.kit.appToken(owner, { scope: 'voice.read' }));
    const tools = await listed(client);
    expect([...tools.values()].every((tool) => tool.annotations.readOnlyHint)).toBe(true);
    const answer = await ask(client, 'save_agent', {
      steps: [{ action: 'createAgent', name: 'X', languages: ['en-CA'] }],
      idempotency_key: 'read-only-0001',
    });
    expect(answer).toMatchObject({ isError: true, error: { code: 'read_only' } });
  });

  it("offers only what the person's role in the kit allows, and leaves the rest out of the overview", async () => {
    const reader = stack.kit.person([{ id: ORG, name: 'Maple Dental', permissions: ['voice.calls.read'] }]);
    const client = await connect(await stack.kit.appToken(reader));
    const tools = await listed(client);
    expect(tools.has('search_calls')).toBe(true);
    expect(tools.has('save_agent')).toBe(false);
    expect(tools.has('delete_record')).toBe(false);
    const overview = await ask(client, 'get_overview');
    expect(overview.results.map((one: Answer) => one.action)).toEqual(['getMe', 'listCalls', 'listMessages']);
    expect(overview.left_out).toContain('listAgents');
    const refused = await ask(client, 'delete_record', {
      steps: [{ action: 'deleteAgent', id: 'agt_1' }],
      idempotency_key: 'not-allowed-0001',
    });
    expect(refused.error).toMatchObject({ code: 'not_allowed' });
  });

  it('asks which organization when the person has several, and never mixes them', async () => {
    const both = stack.kit.person([
      { id: ORG, name: 'Maple Dental', permissions: ORG_PERMISSIONS },
      { id: SECOND_ORG, name: 'Birch Clinic', permissions: ORG_PERMISSIONS },
    ]);
    const client = await connect(await stack.kit.appToken(both));
    const unclear = await ask(client, 'get_agents');
    expect(unclear.error).toMatchObject({
      code: 'organization_required',
      organizations: [
        { id: ORG, name: 'Maple Dental' },
        { id: SECOND_ORG, name: 'Birch Clinic' },
      ],
    });
    const birchAgents = await ask(client, 'get_agents', { organization: 'birch clinic' });
    expect(birchAgents.organization).toEqual({ id: SECOND_ORG, name: 'Birch Clinic' });
    expect(birchAgents.results[0].data.items.map((one: Answer) => one.name)).toEqual(['Desk']);
    expect((await ask(client, 'get_agents', { organization: ORG })).organization.name).toBe('Maple Dental');
    expect((await ask(client, 'get_agents', { organization: 'Oak' })).error.code).toBe('organization_required');
    // A code for one organization confirms nothing in another.
    const call = {
      steps: [{ action: 'putHours', periods: [{ day: 'mon', opens: '09:00', closes: '12:00' }] }],
      idempotency_key: 'hours-two-orgs-1',
    };
    const preview = await ask(client, 'save_business_facts', { ...call, organization: 'Birch Clinic' });
    const other = await ask(client, 'save_business_facts', { ...call, organization: ORG, confirm: preview.confirm });
    expect(other.needs_confirmation).toBe(true);
  });

  it(
    'says in words that Voice is not on for an organization yet, and never fails there',
    async () => {
      const newcomer = stack.kit.person([{ id: 'org_connector_unset', name: 'Oak Vet', permissions: ORG_PERMISSIONS }]);
      const client = await connect(await stack.kit.appToken(newcomer));
      const results: Answer[] = [];
      for (const tool of (await listed(client)).values()) {
        if (tool.annotations.readOnlyHint !== true) continue;
        const { items } = tool.inputSchema.properties.steps;
        for (const { properties, required } of items.anyOf ?? [items]) {
          if (required.length > 1) continue;
          for (const action of properties.action.enum ?? [properties.action.const]) {
            results.push((await ask(client, tool.name, { steps: [{ action }] })).results[0]);
          }
        }
      }
      const writes: [string, Record<string, unknown>][] = [
        ['save_business_facts', { action: 'createFaq', question: 'Parking?', answer: 'Yes.' }],
        ['save_business_facts', { action: 'createClosure', starts_on: '2027-01-01', ends_on: '2027-01-01' }],
        ['save_staff_schedule', { action: 'createStaff', name: 'Dr. Oak' }],
        ['save_contact', { action: 'createContact', phone: '+14165550188', name: 'Sam', timezone: 'America/Toronto' }],
        ['save_agent', { action: 'createAgent', name: 'Ava', languages: ['en-CA'] }],
        ['save_chat_setup', { action: 'createChatWidget', name: 'Site' }],
        ['update_settings', { action: 'patchOrg', locale: 'en-CA' }],
      ];
      for (const [tool, step] of writes) {
        const answer = await ask(client, tool, { steps: [step], idempotency_key: randomUUID() });
        results.push(answer.results?.[0] ?? { ...step, ok: false, error: answer.error });
      }
      expect(results.length).toBeGreaterThan(25);
      const failed = results.filter((one) => !one.ok && one.error.status >= 500).map((one) => one.action);
      expect(failed).toEqual([]);
      const settings = results.find((one) => one.action === 'getOrg');
      expect(settings.error).toMatchObject({ status: 404, message: 'Voice is not enabled for this organization.' });
      for (const [, step] of writes) {
        const one = results.find((result) => result.action === step.action);
        expect(one.error?.message).toMatch(/Voice is not enabled for this organization/);
      }
    },
    LONG,
  );

  it("says which plan has what the organization's own plan lacks", async () => {
    const cedar = stack.kit.person([{ id: 'org_connector_new', name: 'Cedar Spa', permissions: ORG_PERMISSIONS }]);
    const client = await connect(await stack.kit.appToken(cedar));
    const step = { action: 'createContact', phone: '+14165550187', name: 'Sam', timezone: 'America/Toronto' };
    const answer = await ask(client, 'save_contact', { steps: [step], idempotency_key: 'plan-lacks-0001' });
    const error = answer.error ?? answer.results[0].error;
    expect(error).toMatchObject({ status: 403, code: 'plan_required' });
    expect(error.message).toContain('The Starter plan has it.');
    expect(error.message).toContain('billing manager can change the plan');
    expect(error.message).not.toContain('role');
  });

  it('ends with the approval, and waits when the kit is out', async () => {
    const leaver = stack.kit.person([{ id: ORG, name: 'Maple Dental', permissions: ORG_PERMISSIONS }]);
    const token = await stack.kit.appToken(leaver);
    stack.kit.failWith = 429;
    const client = await connect(token);
    const busy = await ask(client, 'get_agents');
    expect(busy.error).toMatchObject({ code: 'unavailable', retry_after_seconds: 7 });
    stack.kit.failWith = null;
    leaver.approved = false;
    const res = await post('/mcp/voice', headers(token), list);
    expect(res.status).toBe(401);
  });

  it('asks the kit once for many calls', async () => {
    const busy = stack.kit.person([{ id: ORG, name: 'Maple Dental', permissions: ORG_PERMISSIONS }]);
    const client = await connect(await stack.kit.appToken(busy));
    const before = stack.kit.exchanges;
    await Promise.all(Array.from({ length: 10 }, () => ask(client, 'get_agents')));
    expect(stack.kit.exchanges - before).toBe(1);
  });

  it('writes what was used to the log, and nothing anybody said', () => {
    const lines = stack.logs.join('\n');
    expect(lines).toContain('connector: tool called');
    for (const word of ['Jane Doe', '+15145550130', 'ninety minutes', 'eyJ']) expect(lines).not.toContain(word);
  });
});
