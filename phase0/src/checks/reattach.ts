// Design 19, row 5: "Sideband re-attach from another runner mid-call".
// How: an Out-A call with a sideband named runner-a. Five seconds after the answer runner-a drops its
// socket; two seconds later runner-b attaches to the same session, must receive an event, and must get
// session.instructions.appended back for an instruction it sends. Events runner-b receives that
// runner-a had already seen are counted by event_id (the documented 3 s replay). A third attachment
// then opens while runner-b is still attached, to see whether two can listen at once.

import type { Check, CheckContext } from '../context.ts';
import { str } from '../http.ts';
import type { Sideband } from '../openai-live.ts';
import {
  CALL_TIMING,
  type CallTiming,
  LIVE_CALL_NEEDS,
  message,
  requireAnswered,
  round,
  runTestCall,
  testSession,
} from './live-common.ts';

const ROW = 'Sideband re-attach from another runner mid-call';
const TWO_AT_ONCE = `${ROW}: two attachments at once`;

export interface ReattachTiming extends CallTiming {
  /** How long runner-a stays attached after the answer. */
  holdMs: number;
  /** How long nobody is attached. */
  gapMs: number;
  /** How long runner-b gets to receive its first event, and its acknowledgement. */
  eventMs: number;
  /** How long both attachments are watched. */
  bothMs: number;
}
export const REATTACH_TIMING: ReattachTiming = {
  ...CALL_TIMING,
  holdMs: 5_000,
  gapMs: 2_000,
  eventMs: 10_000,
  bothMs: 5_000,
};

function ids(side: Sideband): Set<string> {
  const out = new Set<string>();
  for (const event of side.events) {
    const id = str(event.raw, 'event_id');
    if (id !== undefined) out.add(id);
  }
  return out;
}

export async function runReattach(ctx: CheckContext, timing: ReattachTiming = REATTACH_TIMING): Promise<void> {
  const { report, live } = ctx;
  const clean = (text: string) => ctx.redactor.text(text);
  ctx.say('Answer the phone and keep talking now and then for about 30 s: the script hangs up.');
  await runTestCall(ctx, { item: ROW, session: testSession({}), channel: 'runner-a' }, timing, async (call) => {
    const a = call.sideband;
    if ((await requireAnswered(ctx, ROW, call, timing)) === null) return;
    await ctx.sleep(timing.holdMs);
    if (a.first('session.closed') !== undefined) {
      report.fail(ROW, 'the call ended before the re-attach could be tried: stay on the line and run it again');
      return;
    }
    const seenByA = ids(a);
    a.detach();
    ctx.say('  runner-a detached.');
    await ctx.sleep(timing.gapMs);

    let b: Sideband;
    try {
      b = await live.attach(call.sessionId, 'runner-b', timing.attachMs);
    } catch (error) {
      report.fail(
        ROW,
        `runner-b could not attach ${round(timing.gapMs / 1000)} s after runner-a left: ${clean(message(error))}`,
      );
      return;
    }
    // From here the call is closed through runner-b: runner-a's socket is gone.
    call.sideband = b;
    const first = await b.waitFor(() => true, timing.eventMs);
    const sent = b.send({
      type: 'session.instructions.append',
      delegation_id: null,
      content: 'This is a connection test. Carry on exactly as before.',
    });
    const acked = await b.waitFor(
      (e) => e.type === 'session.instructions.appended' && str(e.raw, 'client_event_id') === sent,
      timing.eventMs,
    );
    const refused = b.events.find((e) => e.type === 'error');
    const got = `runner-b attached and received ${b.events.length} event(s)`;
    if (first !== null && acked !== null)
      report.pass(ROW, `${got}, the first a ${first.type}; its session.instructions.append was acknowledged`);
    else if (first === null)
      report.fail(ROW, `runner-b attached but received no event within ${round(timing.eventMs / 1000)} s`);
    else
      report.fail(
        ROW,
        `${got}, but no session.instructions.appended came back within ${round(timing.eventMs / 1000)} s` +
          (refused === undefined ? '' : ` (error event: ${clean(JSON.stringify(refused.raw.error ?? null))})`),
      );
    const replayed = b.events.filter((e) => seenByA.has(str(e.raw, 'event_id') ?? ''));
    report.measured(
      ROW,
      `runner-b received ${replayed.length} event(s) that runner-a had already seen, by event_id` +
        (replayed.length === 0 ? '' : ` (${[...new Set(replayed.map((e) => e.type))].join(', ')})`) +
        `, after ${round(timing.gapMs / 1000)} s with nobody attached. The documentation says an attach replays the last 3 s; audio events carry no event_id and are not counted`,
    );

    let c: Sideband;
    try {
      c = await live.attach(call.sessionId, 'runner-c', timing.attachMs);
    } catch (error) {
      report.measured(
        TWO_AT_ONCE,
        `a second attachment was refused while runner-b was attached: ${clean(message(error))}`,
      );
      return;
    }
    call.others.push(c);
    const from = b.events.length;
    let bDropped: { code: number; reason: string } | null = null;
    void b.closed.then((close) => {
      bDropped = close;
    });
    await ctx.sleep(timing.bothMs);
    const dropped = bDropped as { code: number; reason: string } | null;
    const bGot = b.events.length - from;
    const window = `in ${round(timing.bothMs / 1000)} s`;
    if (dropped !== null) {
      // runner-b is gone, so the call has to be closed through the attachment that is left.
      call.sideband = c;
      report.measured(
        TWO_AT_ONCE,
        `when runner-c attached, runner-b's socket was closed (code ${dropped.code}${dropped.reason === '' ? '' : `, ${clean(dropped.reason)}`}); runner-c received ${c.events.length} event(s) ${window}: one attachment at a time`,
      );
    } else {
      report.measured(
        TWO_AT_ONCE,
        `runner-c attached while runner-b stayed attached; ${window} runner-b received ${bGot} event(s) and runner-c ${c.events.length}` +
          (bGot > 0 && c.events.length > 0 ? ': both receive events' : ': not both received events') +
          ". runner-c's count includes whatever was replayed to it on attaching",
      );
    }
  });
}

export const reattach: Check = {
  name: 'reattach',
  row: ROW,
  proves:
    'A second sideband can take over a live call after the first one drops, what it is replayed, and whether two can be attached at once',
  operator: 'Answer the phone and keep talking now and then for about 30 s',
  needs: LIVE_CALL_NEEDS,
  places_call: true,
  run: (ctx) => runReattach(ctx),
};
