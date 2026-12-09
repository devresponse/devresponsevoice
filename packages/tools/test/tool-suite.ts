// The tests of the 14 tools through a tool route, with a real signed call token, the test database's
// calls and the contracts' service fakes: what each answers, that it reached the fake's data for the
// token's organization, and the gates on the way.

import { TOOL_GATE_MESSAGES } from '@devresponse/voice-contracts';
import { fakeOrgTransaction } from '@devresponse/voice-contracts/fakes';
import type { TestDatabaseHandle } from '@devresponse/voice-db/testing';
import { beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import { type Route, startToolServer, TOMORROW, type ToolServer } from './harness.ts';

/** Registers the tests for each route, over the file's test database. */
export function toolSuite(database: TestDatabaseHandle, routes: ReadonlyArray<[string, Route]>): void {
  for (const [label, route] of routes) {
    describe(`the 14 tools through ${label}`, () => {
      let s: ToolServer;
      beforeAll(async () => {
        s = await startToolServer(database);
      });

      async function inbound(name: string, input: unknown, call: 'inbound' | 'withheld' = 'inbound') {
        const ctx = s.ctx(s.a, call);
        return route(s, await s.token(ctx), name, input);
      }

      async function outbound(name: string, input: unknown, call: 'outbound' | 'plainOutbound' = 'outbound') {
        const ctx = s.ctx(s.a, call);
        return route(s, await s.token(ctx), name, input);
      }

      async function confirmSubject(call: 'outbound' | 'plainOutbound' = 'outbound') {
        const answer = await outbound(
          'verifyCaller',
          { method: 'confirm_subject', value: 'Yes, this is Alpha Callee.' },
          call,
        );
        expect(answer.result).toMatchObject({ ok: true, output: { status: 'verified' } });
      }

      it('getOrgHours answers the hours, and today in the organization', async () => {
        const answer = await inbound('getOrgHours', {});
        expect(answer.status).toBe(200);
        expect(answer.result).toMatchObject({ ok: true, output: { today: '2026-01-05' } });
      });

      it("getServices answers the organization's services", async () => {
        const answer = await inbound('getServices', {});
        expect(answer.result).toMatchObject({
          ok: true,
          output: { services: [{ name: 'Haircut', description: 'Alpha cut' }] },
        });
      });

      it("searchKnowledge answers the organization's passages", async () => {
        const answer = await inbound('searchKnowledge', { query: s.a.question });
        expect(answer.result).toMatchObject({ ok: true, output: { passages: [{ text: s.a.answer }] } });
      });

      it('takeMessage keeps the message for the organization', async () => {
        const answer = await inbound('takeMessage', { name: 'Jane', body: 'Please call about my order.' });
        expect(answer.result).toMatchObject({ ok: true });
        expect(s.fakes.messages.messagesOf(s.a.orgId).map((m) => m.body)).toContain('Please call about my order.');
      });

      it('findOpenings answers the open slots', async () => {
        const answer = await inbound('findOpenings', { service: 'Haircut', date_from: TOMORROW });
        expect(answer.result).toMatchObject({ ok: true });
        const slots = (answer.result as { ok: true; output: { slots: Array<{ id: string }> } }).output.slots;
        expect(slots.map((slot) => slot.id)).toEqual([s.a.slots[2], s.a.slots[3]]);
      });

      it('bookAppointment books an open slot, and is not offered outbound', async () => {
        const answer = await inbound('bookAppointment', {
          service: 'Haircut',
          slot: s.a.slots[3],
          name: 'Jane Booker',
          mode: 'book',
        });
        expect(answer.result).toMatchObject({ ok: true, output: { status: 'booked' } });
        const refused = await outbound('bookAppointment', {
          service: 'Haircut',
          slot: s.a.slots[2],
          name: 'X',
          mode: 'book',
        });
        // The token can't name a tool its direction doesn't offer (CallTokenClaimsSchema), so the route refuses it.
        expect(refused.status).toBe(403);
      });

      it("findMyAppointment finds the caller's appointment by their number", async () => {
        const answer = await inbound('findMyAppointment', {});
        expect(answer.result).toMatchObject({ ok: true });
        const found = (answer.result as { ok: true; output: { appointments: Array<{ id: string }> } }).output;
        expect(found.appointments.map((appointment) => appointment.id)).toContain(s.a.callerAppointment);
      });

      it('verifyCaller texts a code, and changeAppointment waits for it', async () => {
        const before = await inbound('changeAppointment', {
          appointment_id: s.a.callerAppointment,
          action: 'confirm',
          mode: 'book',
        });
        expect(before.result).toEqual({
          ok: false,
          error: { error: { code: 'not_verified', message: TOOL_GATE_MESSAGES.ownerNotVerified } },
        });
        const sent = await inbound('verifyCaller', { method: 'text_code', appointment_id: s.a.callerAppointment });
        expect(sent.result).toMatchObject({ ok: true, output: { status: 'code_sent' } });
        const code = s.codes.at(-1);
        const verified = await inbound('verifyCaller', {
          method: 'text_code',
          appointment_id: s.a.callerAppointment,
          value: code,
        });
        expect(verified.result).toMatchObject({ ok: true, output: { status: 'verified' } });
        const changed = await inbound('changeAppointment', {
          appointment_id: s.a.callerAppointment,
          action: 'confirm',
          mode: 'book',
        });
        expect(changed.result).toMatchObject({ ok: true });
      });

      it('verifyCaller refuses pin on an engine without a keypad', async () => {
        const answer = await inbound('verifyCaller', { method: 'pin' }, 'withheld');
        expect(answer.result).toEqual({
          ok: false,
          error: { error: { code: 'not_allowed', message: TOOL_GATE_MESSAGES.pinWithoutKeypad } },
        });
      });

      it('recordPreference records a withdrawal for the caller, and is refused when the number is withheld', async () => {
        const input = { channel: 'voice', purpose: 'any', status: 'withdrawn', wording: 'Person: "Stop calling me."' };
        const answer = await inbound('recordPreference', input);
        expect(answer.result).toMatchObject({ ok: true });
        expect(s.fakes.consent.recordsOf(s.a.orgId).map((r) => r.phone)).toEqual([s.a.caller]);
        const withheld = await inbound('recordPreference', input, 'withheld');
        expect(withheld.result).toMatchObject({ ok: false, error: { error: { code: 'not_allowed' } } });
      });

      it('noteUnansweredQuestion notes the question for the organization', async () => {
        const answer = await inbound('noteUnansweredQuestion', { question: 'Do you sell gift cards?' });
        expect(answer.result).toMatchObject({ ok: true });
        expect(s.fakes.knowledge.unansweredQuestions(s.a.orgId).map((q) => q.question)).toContain(
          'Do you sell gift cards?',
        );
      });

      it('transferCall queues a transfer to a known target', async () => {
        const answer = await inbound('transferCall', { target: s.a.transferTarget });
        expect(answer.result).toMatchObject({ ok: true, output: { status: 'queued' } });
        expect(s.fakes.calls.commands(s.a.orgId, s.a.inboundCall).map((c) => c.payload.kind)).toContain('transfer');
      });

      it('endCall queues the end of the call', async () => {
        const answer = await inbound('endCall', { reason: 'caller said goodbye' });
        expect(answer.result).toMatchObject({ ok: true, output: { status: 'queued' } });
      });

      it("outbound: the call's subject waits for confirm_subject, then findMyAppointment and findOpenings answer", async () => {
        const before = await outbound('findMyAppointment', {});
        expect(before.result).toEqual({
          ok: false,
          error: { error: { code: 'not_verified', message: TOOL_GATE_MESSAGES.identityNotConfirmed } },
        });
        await confirmSubject();
        const found = await outbound('findMyAppointment', {});
        expect(found.result).toMatchObject({ ok: true });
        const subject = (found.result as { ok: true; output: { appointments: Array<{ id: string }> } }).output;
        expect(subject.appointments.map((appointment) => appointment.id)).toEqual([s.a.calleeAppointment]);
        const openings = await outbound('findOpenings', { service: 'Haircut', date_from: TOMORROW });
        expect(openings.result).toMatchObject({ ok: true });
      });

      it('outbound: transferCall needs a task that allows it', async () => {
        const refused = await outbound('transferCall', { target: s.a.transferTarget }, 'plainOutbound');
        expect(refused.result).toEqual({
          ok: false,
          error: { error: { code: 'not_allowed', message: TOOL_GATE_MESSAGES.transferNotAllowed } },
        });
        const queued = await outbound('transferCall', { target: s.a.transferTarget });
        expect(queued.result).toMatchObject({ ok: true, output: { status: 'queued' } });
      });

      it("setTaskOutcome records the outbound call's outcome, and is not offered inbound", async () => {
        const answer = await outbound('setTaskOutcome', { outcome: 'completed', note: 'Moved.' });
        expect(answer.result).toEqual({ ok: true, output: { ok: true } });
        const refused = await inbound('setTaskOutcome', { outcome: 'completed' });
        expect(refused.status).toBe(403);
      });

      it('input its schema refuses is invalid_input, as a tool answer', async () => {
        const answer = await inbound('searchKnowledge', { query: '   ' });
        expect(answer.status).toBe(200);
        expect(answer.result).toMatchObject({ ok: false, error: { error: { code: 'invalid_input' } } });
      });
    });

    describe(`one organization's token never reaches another's data, through ${label}`, () => {
      let s: ToolServer;
      beforeAll(async () => {
        s = await startToolServer(database);
      });

      /** What organization B holds, read straight from the fakes as B. */
      async function snapshotOfB() {
        const tx = fakeOrgTransaction(s.b.orgId);
        return JSON.stringify({
          messages: s.fakes.messages.messagesOf(s.b.orgId),
          consent: s.fakes.consent.recordsOf(s.b.orgId),
          questions: s.fakes.knowledge.unansweredQuestions(s.b.orgId),
          inCommands: s.fakes.calls.commands(s.b.orgId, s.b.inboundCall),
          outCommands: s.fakes.calls.commands(s.b.orgId, s.b.outboundCall),
          tasks: s.fakes.tasks.tasksOf(s.b.orgId),
          callerAppointment: await s.fakes.appointments.get(tx, s.b.callerAppointment),
          calleeAppointment: await s.fakes.appointments.get(tx, s.b.calleeAppointment),
          requests: s.fakes.book.changeRequests(s.b.orgId),
          verifiedIn: await s.fakes.verification.state(tx, s.b.inboundCall),
          verifiedOut: await s.fakes.verification.state(tx, s.b.outboundCall),
        });
      }

      it("a token naming another organization's call is refused: the call can't be read as the token's organization", async () => {
        // Signed for A, naming B's call: row-level security hides it, so the token is revoked (6.3).
        const forged = { ...s.ctx(s.b, 'inbound'), orgId: s.a.orgId, agentId: s.a.agentId };
        const answer = await route(s, await s.token(forged), 'getOrgHours', {});
        expect(answer.status).toBe(401);
        expect(answer.result).toBeNull();
      });

      it("every tool, called with A's token and B's IDs and words, reads and changes only A's data", async () => {
        const before = await snapshotOfB();
        const inToken = await s.token(s.ctx(s.a, 'inbound'));
        const outToken = await s.token(s.ctx(s.a, 'outbound'));
        const calls: Array<[string, string, unknown]> = [
          [inToken, 'getOrgHours', {}],
          [inToken, 'getServices', {}],
          [inToken, 'searchKnowledge', { query: s.b.question }],
          [inToken, 'takeMessage', { body: 'A message for whoever reads it.', wants_callback: true }],
          [inToken, 'findOpenings', { service: 'Haircut', date_from: TOMORROW }],
          [inToken, 'bookAppointment', { service: 'Haircut', slot: s.b.slots[2], name: 'Intruder', mode: 'book' }],
          [inToken, 'findMyAppointment', {}],
          [inToken, 'findMyAppointment', { name: 'Beta Caller', date: TOMORROW }],
          [inToken, 'verifyCaller', { method: 'text_code', appointment_id: s.b.callerAppointment }],
          [inToken, 'changeAppointment', { appointment_id: s.b.callerAppointment, action: 'cancel', mode: 'book' }],
          [inToken, 'recordPreference', { channel: 'voice', purpose: 'any', status: 'withdrawn', wording: 'Stop.' }],
          [inToken, 'noteUnansweredQuestion', { question: 'Is Beta open late?' }],
          [inToken, 'transferCall', { target: s.b.transferTarget }],
          [inToken, 'endCall', { reason: 'done' }],
          [outToken, 'verifyCaller', { method: 'confirm_subject', value: 'Yes, this is Beta Callee.' }],
          [outToken, 'findMyAppointment', {}],
          [outToken, 'changeAppointment', { appointment_id: s.b.calleeAppointment, action: 'cancel', mode: 'book' }],
          [outToken, 'transferCall', { target: s.a.transferTarget }],
          [outToken, 'setTaskOutcome', { outcome: 'completed', note: 'Done.' }],
        ];
        const bodies: string[] = [];
        for (const [token, name, input] of calls) {
          const answer = await route(s, token, name, input);
          expect(answer.status).toBe(200);
          bodies.push(JSON.stringify(answer.body));
        }
        const all = bodies.join('\n');
        for (const word of ['Beta', s.b.callerAppointment, s.b.calleeAppointment, s.b.caller, s.b.callee, s.b.answer]) {
          expect(all).not.toContain(word);
        }
        // B's slot and appointments are unknown to A's calls.
        expect(JSON.parse(bodies[5] as string)).toMatchObject({ error: { code: 'not_found' } });
        expect(JSON.parse(bodies[12] as string)).toMatchObject({ error: { code: 'not_found' } });
        expect(await snapshotOfB()).toBe(before);
        // A's own data did change, so the calls above did run.
        expect(s.fakes.messages.messagesOf(s.a.orgId)).toHaveLength(1);
        expect(s.fakes.knowledge.unansweredQuestions(s.a.orgId)).toHaveLength(1);
      });
    });

    describe(`the call token, through ${label}`, () => {
      let s: ToolServer;
      beforeAll(async () => {
        s = await startToolServer(database);
      });

      it('no token, or one not signed with our key, is a 401 problem', async () => {
        expect((await route(s, '', 'getOrgHours', {})).status).toBe(401);
        const token = await s.token(s.ctx(s.a, 'inbound'));
        const tampered = `${token.slice(0, -4)}${token.endsWith('AAAA') ? 'BBBB' : 'AAAA'}`;
        expect((await route(s, tampered, 'getOrgHours', {})).status).toBe(401);
      });

      it('a token whose call has ended is a 401 problem, whatever its expiry (6.3), and no tool runs', async () => {
        const answer = await route(s, await s.token(s.ctx(s.a, 'ended')), 'takeMessage', { body: 'After the end.' });
        expect(answer.status).toBe(401);
        expect(answer.body).toMatchObject({ code: 'unauthorized' });
        expect(s.fakes.messages.messagesOf(s.a.orgId)).toEqual([]);
      });

      it("a token whose agent or task doesn't match its call is a 401 problem", async () => {
        const wrongAgent = { ...s.ctx(s.a, 'inbound'), agentId: s.b.agentId };
        expect((await route(s, await s.token(wrongAgent), 'getOrgHours', {})).status).toBe(401);
        const outboundCtx = s.ctx(s.a, 'outbound');
        if (outboundCtx.direction !== 'outbound') throw new Error('expected an outbound call');
        const wrongTask = { ...outboundCtx, taskId: s.a.plainTask };
        expect((await route(s, await s.token(wrongTask), 'getOrgHours', {})).status).toBe(401);
        const wrongDirection = { ...s.ctx(s.a, 'outbound'), callId: s.a.inboundCall };
        expect((await route(s, await s.token(wrongDirection), 'getOrgHours', {})).status).toBe(401);
      });

      it("a tool the token doesn't name is a 403 problem, never a tool error, and no tool runs", async () => {
        const token = await s.token(s.ctx(s.a, 'inbound'), ['getOrgHours']);
        const answer = await route(s, token, 'takeMessage', { body: 'Not allowed.' });
        expect(answer.status).toBe(403);
        expect(answer.body).toMatchObject({ code: 'not_allowed' });
        expect(s.fakes.messages.messagesOf(s.a.orgId)).toEqual([]);
        expect((await route(s, token, 'getOrgHours', {})).status).toBe(200);
      });
    });
  }
}
