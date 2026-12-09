// Recorded phase 0 traffic replayed through the adapter (brief W1-OA; phase0/QUESTIONS.md Q2, Q3):
// every recorded webhook and sideband message either parses into the contracts' types or comes back
// with the reason the adapter ignores it. Redaction removes signatures, so this checks parsing, not
// verification.
//
// Recordings are one JSON object per line (phase0/src/fixture.ts). It reads the hand-made one in
// test/fixtures/ and every `traffic.jsonl` under phase0/fixtures/ once reviewed runs are copied there
// (P0-2), so the real recordings run here as soon as they are merged.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { E164Schema, VoiceEventSchema } from '@devresponse/voice-contracts';
import { FakeCredentialResolver } from '@devresponse/voice-contracts/fakes';
import { describe, expect, it } from '@devresponse/voice-testing';
import { field, text } from '../src/http.ts';
import { newSidebandState, type SidebandState, toVoiceEvents } from '../src/sideband.ts';
import { readIncomingOrReason } from '../src/webhook.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const OWN = join(HERE, 'fixtures');
const PHASE0 = join(HERE, '..', '..', '..', '..', 'phase0', 'fixtures');

function recordingsIn(dir: string, match: (name: string) => boolean): string[] {
  if (!existsSync(dir)) return [];
  const found: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) found.push(...recordingsIn(path, match));
    else if (match(name)) found.push(path);
  }
  return found.sort();
}

const RECORDINGS = [
  ...recordingsIn(OWN, (name) => name.endsWith('.jsonl')),
  ...recordingsIn(PHASE0, (name) => name === 'traffic.jsonl'),
];

interface Outcome {
  mapped: string[];
  ignored: string[];
  problems: string[];
  incoming: number;
}

function replay(file: string): Outcome {
  const outcome: Outcome = { mapped: [], ignored: [], problems: [], incoming: 0 };
  const credential = new FakeCredentialResolver().defaultCredential('openai');
  const sessions = new Map<string, { state: SidebandState; seen: Set<string> }>();
  const lines = readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '');
  for (const [index, line] of lines.entries()) {
    const where = `line ${index + 1}`;
    const record = JSON.parse(line) as unknown;
    const kind = text(record, 'kind');
    if (kind === 'webhook' && text(record, 'vendor') === 'openai') {
      const body = text(record, 'request', 'body') ?? '';
      let payload: unknown;
      try {
        payload = JSON.parse(body);
      } catch {
        outcome.problems.push(`${where}: a webhook whose body is not JSON`);
        continue;
      }
      const read = readIncomingOrReason(payload, credential, new Date(0));
      if ('ignored' in read) {
        outcome.ignored.push(read.ignored);
        continue;
      }
      outcome.incoming += 1;
      const { call } = read;
      if (call.to !== null && !E164Schema.safeParse(call.to).success)
        outcome.problems.push(`${where}: to is not E.164`);
      if (call.from === '') outcome.problems.push(`${where}: an empty caller`);
      for (const name of Object.keys(call.sipHeaders)) {
        if (name !== name.toLowerCase()) outcome.problems.push(`${where}: header ${name} not in lower case`);
      }
    } else if (kind === 'sideband' && text(record, 'vendor') === 'openai' && text(record, 'direction') === 'in') {
      const sessionId = text(record, 'session') ?? '';
      const session = sessions.get(sessionId) ?? { state: newSidebandState(), seen: new Set<string>() };
      sessions.set(sessionId, session);
      const message = field(record, 'message');
      const eventId = text(message, 'event_id');
      // A live session drops a repeat of an event_id, as the attach replays the last 3 seconds.
      if (eventId !== undefined) {
        if (session.seen.has(eventId)) continue;
        session.seen.add(eventId);
      }
      const mapped = toVoiceEvents(message, session.state);
      if (mapped.ignored !== null) {
        if (mapped.ignored.trim() === '') outcome.problems.push(`${where}: ignored without a reason`);
        outcome.ignored.push(mapped.ignored);
        continue;
      }
      for (const event of mapped.events) {
        const parsed = VoiceEventSchema.safeParse({ ...event, id: eventId ?? `${where}`, at: 0 });
        if (!parsed.success) outcome.problems.push(`${where}: ${parsed.error.message}`);
        else outcome.mapped.push(event.type);
      }
    }
  }
  return outcome;
}

describe('recorded traffic replays through the adapter (P0-2)', () => {
  it('finds the hand-made recording', () => {
    expect(RECORDINGS.some((file) => file.endsWith('hand-made.traffic.jsonl'))).toBe(true);
  });

  for (const file of RECORDINGS) {
    it(`every webhook and sideband message of ${file.slice(file.lastIndexOf('fixtures'))} parses or is ignored with a reason`, () => {
      const outcome = replay(file);
      expect(outcome.problems).toEqual([]);
      expect(outcome.mapped.length + outcome.ignored.length).toBeGreaterThan(0);
    });
  }

  it('maps the hand-made recording as the adapter reads OpenAI today', () => {
    const outcome = replay(join(OWN, 'hand-made.traffic.jsonl'));
    expect(outcome.incoming).toBe(1);
    expect(outcome.mapped).toEqual(['started', 'audio-level', 'said', 'audio-level', 'said', 'usage', 'ended']);
    expect(outcome.ignored).toEqual([
      'transport.dtmf.received without a key in digit or digits',
      'session.instructions.appended is not a call event',
      'session.delegation.created for target responses: the engine answers it itself',
      'an error for no command of this session',
      'session.updated is not a call event',
      'batch.completed is not an incoming call',
    ]);
  });
});
