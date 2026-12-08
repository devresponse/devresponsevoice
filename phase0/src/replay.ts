// Turns a recording into what the fakes in packages/contracts replay (brief: "the recorder writes
// fixtures the fakes can replay"). `sidebandEvents` picks the vendor's sideband messages out of a
// recording, and `toVoiceEvents` maps them to the contracts' VoiceEvent, ready for
// FakeVoiceEngine.emit. A recorded webhook goes through `toRawRequest` in fixture.ts.
//
// PROVISIONAL until P0-2: the mapping covers only the Live events OpenAI's documentation described on
// 2026-12-08, and no real recording has been through it yet. Everything it does not map is returned by
// name in `skipped`, so the first real recordings show what is missing instead of losing it.

import type { VoiceEvent } from '@devresponse/voice-contracts';
import type { FixtureRecord } from './fixture.ts';
import { field, num, str } from './http.ts';

/** A VoiceEvent as the vendor side emits it: the engine gives it its `id` and `at` (design 10.6). */
export type ReplayEvent = VoiceEvent extends infer E ? (E extends VoiceEvent ? Omit<E, 'id' | 'at'> : never) : never;

export interface Replay {
  events: ReplayEvent[];
  /** The type of every message that was not mapped, in order, one entry per message. */
  skipped: string[];
}

/**
 * The messages the vendor sent on the sideband, oldest first; of one session when `session` is given
 * (as the recording names it, which is the redacted ID). The recording keeps the events a new
 * attachment replays, so a message whose `event_id` was already seen is left out, as the runner
 * leaves it out (the sideband guide: "dedupe by event_id"). Messages without one, such as audio, all stay.
 */
export function sidebandEvents(records: readonly FixtureRecord[], session?: string): unknown[] {
  const seen = new Set<string>();
  const out: unknown[] = [];
  for (const record of records) {
    if (record.kind !== 'sideband' || record.direction !== 'in') continue;
    if (session !== undefined && record.session !== session) continue;
    const id = str(record.message, 'event_id');
    if (id !== undefined) {
      // Event IDs are the session's own, so two sessions may use the same one.
      const key = `${record.session}\n${id}`;
      if (seen.has(key)) continue;
      seen.add(key);
    }
    out.push(record.message);
  }
  return out;
}

/** The final SIP response, when the vendor's error code is one: a whole number from 300 to 699. */
function sipCodeOf(code: unknown): number | null {
  const value =
    typeof code === 'number' ? code : typeof code === 'string' && /^[0-9]{3}$/.test(code) ? Number(code) : null;
  return value !== null && Number.isInteger(value) && value >= 300 && value <= 699 ? value : null;
}

/**
 * Maps the messages of ONE call, in order, to VoiceEvents. Only documented Live events are mapped:
 *
 *   session.started                   started
 *   transport.ringing                 ringing
 *   transport.answered                answered
 *   transport.failed                  failed: `phase` from what came before it; `sipCode` when
 *                                     error.code is a SIP status, else null; `code` is error.code as text
 *   session.input_transcript.delta    said by the caller, not final
 *   session.output_transcript.delta   said by the agent, not final
 *   session.delegation.created        question, for target `client` only; its text is empty, because
 *                                     the documented event carries no request text
 *   session.usage.updated             usage, seconds rounded up
 *   session.closed                    ended, with the vendor's reason
 *
 * A mapped type whose documented fields are missing is skipped too, never guessed.
 */
export function toVoiceEvents(messages: readonly unknown[]): Replay {
  const events: ReplayEvent[] = [];
  const skipped: string[] = [];
  let phase: 'pre_ring' | 'ringing' | 'after_answer' = 'pre_ring';
  for (const message of messages) {
    const type = str(message, 'type') ?? '(no type)';
    const event = ((): ReplayEvent | null => {
      switch (type) {
        case 'session.started':
          return { type: 'started' };
        case 'transport.ringing':
          if (phase === 'pre_ring') phase = 'ringing';
          return { type: 'ringing' };
        case 'transport.answered':
          phase = 'after_answer';
          return { type: 'answered' };
        case 'transport.failed': {
          const code = field(message, 'error', 'code');
          const hasCode = typeof code === 'string' || typeof code === 'number';
          return { type: 'failed', phase, sipCode: sipCodeOf(code), ...(hasCode ? { code: String(code) } : {}) };
        }
        case 'session.input_transcript.delta':
        case 'session.output_transcript.delta': {
          const text = str(message, 'delta');
          if (text === undefined) return null;
          return {
            type: 'said',
            who: type === 'session.input_transcript.delta' ? 'caller' : 'agent',
            text,
            final: false,
          };
        }
        case 'session.delegation.created': {
          const delegationId = str(message, 'delegation', 'id');
          if (str(message, 'delegation', 'target') !== 'client' || delegationId === undefined || delegationId === '') {
            return null;
          }
          return { type: 'question', delegationId, text: '' };
        }
        case 'session.usage.updated': {
          const seconds = num(message, 'usage', 'seconds');
          if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return null;
          return { type: 'usage', billedSeconds: Math.ceil(seconds) };
        }
        case 'session.closed': {
          const reason = str(message, 'reason');
          return reason === undefined ? null : { type: 'ended', reason };
        }
        default:
          return null;
      }
    })();
    if (event === null) skipped.push(type);
    else events.push(event);
  }
  return { events, skipped };
}
