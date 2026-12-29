// What takeMessage does beyond the MessageService contract (W1-APPT): `message.created` in the same
// transaction (10.5), the contact the caller's number belongs to, the error line a failed callback
// logs (QUESTIONS.md Q11; contracts Q234), and a message kept when its call is deleted (SCHEMA.md).

import type { CallContext } from '@devresponse/voice-contracts';
import { inModule, withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { scoped } from '../src/db.ts';
import { clearMessages, type Harness, harness, memoryLogger, seedContact, startCall } from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_messages_extra';
const CALLER = '+15145550161';
const ctx: CallContext = {
  orgId: ORG,
  agentId: `agt_${ORG}`,
  callId: 'call_messages_extra',
  direction: 'inbound',
  taskId: null,
  phone: CALLER,
  keypad: true,
};

let h: Harness;
let log: ReturnType<typeof memoryLogger>;

beforeEach(async () => {
  await database.ready();
  await clearMessages(database);
  log = memoryLogger();
  h = harness({ logger: log.logger });
  await startCall(database, ctx);
});

describe('takeMessage beyond the contract', () => {
  it('emits message.created with the call, urgency and callback task (10.5)', async () => {
    const output = await withOrg(database.db, ORG, (tx) =>
      h.messages.takeMessage(tx, ctx, { body: 'Please call me.', urgent: true, wants_callback: true }),
    );
    expect(h.events.forOrg(ORG).map((event) => ({ type: event.type, data: event.data }))).toEqual([
      {
        type: 'message.created',
        data: {
          message_id: output.message_id,
          call_id: ctx.callId,
          urgent: true,
          callback_task_id: output.callback_task_id,
        },
      },
    ]);
  });

  it("links the message to the contact the caller's number belongs to", async () => {
    const contact = await seedContact(database, ORG, { phone: CALLER, name: 'Jane Doe' });
    const output = await withOrg(database.db, ORG, (tx) => h.messages.takeMessage(tx, ctx, { body: 'Hello.' }));
    const row = await withOrg(database.db, ORG, (tx) =>
      scoped(tx, (db) =>
        db
          .selectFrom('calls.callback_requests')
          .select('contact_id')
          .where('id', '=', output.message_id)
          .executeTakeFirst(),
      ),
    );
    expect(row?.contact_id).toBe(contact);
  });

  it('logs a failed callback as an error line with the organization and the message, never the body', async () => {
    h.callbacks.failNext(ORG);
    const output = await withOrg(database.db, ORG, (tx) =>
      h.messages.takeMessage(tx, ctx, { body: 'Secret plans for the party.', wants_callback: true }),
    );
    expect(output.callback).toBe('not_arranged');
    const errors = log.lines.filter((line) => line.level === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ orgId: ORG, messageId: output.message_id, callId: ctx.callId });
    expect(JSON.stringify(errors[0])).not.toContain('Secret plans');
    // The event still says there is no task.
    expect(h.events.forOrg(ORG)[0]?.data).toMatchObject({ callback_task_id: null });
  });

  it('keeps the message when its call is deleted, with no call (SCHEMA.md `calls`)', async () => {
    const output = await withOrg(database.db, ORG, (tx) => h.messages.takeMessage(tx, ctx, { body: 'Hello.' }));
    await withOrg(database.db, ORG, (tx) =>
      inModule(tx, 'calls', (db) => db.deleteFrom('calls.calls').where('id', '=', ctx.callId).execute()),
    );
    const kept = await withOrg(database.db, ORG, (tx) => h.messages.get(tx, output.message_id));
    expect(kept).toMatchObject({ id: output.message_id, callId: null, body: 'Hello.' });
  });
});
