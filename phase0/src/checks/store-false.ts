// Design 19, row 7: "store: false on GPT-Live: the recording download and the sideband still work".
// How: two short Out-A calls, one with store false and one with store true for comparison. On each
// the sideband must deliver the answer; after session.closed the recording is requested every 5 s for
// up to a minute, and the status codes are printed. A download is checked for a WAV header and its
// channel count. The row passes only if the store:false call's recording downloads.

import type { Check, CheckContext } from '../context.ts';
import {
  CALL_TIMING,
  type CallTiming,
  choiceFlag,
  LIVE_CALL_NEEDS,
  message,
  requireAnswered,
  round,
  runTestCall,
  testSession,
} from './live-common.ts';

const ROW = 'store: false on GPT-Live: the recording download and the sideband still work';

export interface StoreFalseTiming extends CallTiming {
  /** How long each call stays up once answered. */
  talkMs: number;
  /** The pause between two requests for the recording, and how long to keep asking. */
  pollMs: number;
  pollTotalMs: number;
}
export const STORE_FALSE_TIMING: StoreFalseTiming = {
  ...CALL_TIMING,
  talkMs: 8_000,
  pollMs: 5_000,
  pollTotalMs: 60_000,
};

export interface WavInfo {
  riff: boolean;
  channels: number | null;
}

/** Reads the RIFF/WAVE marker and the channel count from the `fmt ` chunk. */
export function wavInfo(bytes: Uint8Array): WavInfo {
  const ascii = (from: number) => String.fromCharCode(...bytes.subarray(from, from + 4));
  if (bytes.length < 12 || ascii(0) !== 'RIFF' || ascii(8) !== 'WAVE') return { riff: false, channels: null };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 12;
  while (at + 8 <= bytes.length) {
    const size = view.getUint32(at + 4, true);
    if (ascii(at) === 'fmt ')
      return { riff: true, channels: at + 12 <= bytes.length ? view.getUint16(at + 10, true) : null };
    // Chunks are padded to an even length.
    at += 8 + size + (size % 2);
  }
  return { riff: true, channels: null };
}

interface CallResult {
  answered: boolean;
  downloaded: boolean;
}

async function oneCall(ctx: CheckContext, store: boolean, timing: StoreFalseTiming): Promise<CallResult> {
  const { report } = ctx;
  const label = `store: ${store}`;
  const sidebandItem = store ? `${label} (comparison): the sideband` : 'store: false on GPT-Live: the sideband';
  const downloadItem = store
    ? `${label} (comparison): the recording download`
    : 'store: false on GPT-Live: the recording download';
  let answered = false;
  ctx.say(`${label}: answer the phone, say a few words and stay on the line: the script hangs up.`);
  const outcome = await runTestCall(
    ctx,
    { item: sidebandItem, session: testSession({ store }), channel: `store-${store}` },
    timing,
    async (call) => {
      if ((await requireAnswered(ctx, sidebandItem, call, timing)) === null) return;
      answered = true;
      report.pass(
        sidebandItem,
        `the sideband attached and delivered ${call.sideband.events.length} event(s), transport.answered among them`,
      );
      await call.sideband.waitForType(['transport.failed', 'session.closed'], timing.talkMs);
    },
  );
  if (outcome.call === null) return { answered: false, downloaded: false };
  if (outcome.closed === null)
    report.note(downloadItem, 'no session.closed event arrived; asking for the recording anyway');

  const statuses: string[] = [];
  const polls = Math.max(1, Math.floor(timing.pollTotalMs / timing.pollMs));
  for (let poll = 0; poll < polls; poll += 1) {
    if (poll > 0) await ctx.sleep(timing.pollMs);
    try {
      const got = await ctx.live.content(outcome.call.sessionId);
      statuses.push(String(got.status));
      if (got.ok && got.bytes !== null) {
        const wav = wavInfo(got.bytes);
        report.measured(
          downloadItem,
          `GET content answered ${statuses.join(', ')}: ${got.bytes.length} bytes, ${wav.riff ? 'a RIFF/WAVE file' : 'not a RIFF/WAVE file'}, ` +
            `${wav.channels === null ? 'channel count not found' : `${wav.channels} channel(s)`} (content-type ${got.headers['content-type'] ?? 'absent'})`,
        );
        return { answered, downloaded: true };
      }
    } catch (error) {
      statuses.push(`no answer (${ctx.redactor.text(message(error))})`);
    }
  }
  report.measured(
    downloadItem,
    `GET content never succeeded in ${round(timing.pollTotalMs / 1000)} s; status codes seen: ${statuses.join(', ')}`,
  );
  return { answered, downloaded: false };
}

export async function runStoreFalse(ctx: CheckContext, timing: StoreFalseTiming = STORE_FALSE_TIMING): Promise<void> {
  const { report } = ctx;
  const only = choiceFlag(ctx.args, 'only', ['false', 'true', 'both'] as const, 'both');
  if (only === null) {
    report.fail(ROW, '--only must be false or true; no call was placed');
    return;
  }
  const off = only === 'true' ? null : await oneCall(ctx, false, timing);
  const on = only === 'false' ? null : await oneCall(ctx, true, timing);
  if (off === null) {
    report.note(ROW, 'only the store: true call was run, so the row is not decided: run without --only');
    return;
  }
  if (!off.answered) {
    report.fail(ROW, 'the store: false call was not answered, so there was nothing to record: run it again');
    return;
  }
  if (off.downloaded) {
    report.pass(ROW, 'the recording of the store: false call downloaded and its sideband worked');
    return;
  }
  const compare =
    on === null
      ? ''
      : on.downloaded
        ? " The store: true call's recording did download."
        : " The store: true call's recording did not download either, so storage may not be the reason: read the status codes.";
  report.fail(
    ROW,
    `the sideband worked but the recording of the store: false call did not download.${compare} OpenAI's documentation says the download needs storage enabled (kept 30 days), which the design's privacy default has to weigh`,
  );
}

export const storeFalse: Check = {
  name: 'store-false',
  row: ROW,
  proves:
    'Whether a call created with store: false still has a sideband and a recording to download, next to one with store: true',
  operator: 'Answer each of the two calls, say a few words and stay on the line',
  needs: LIVE_CALL_NEEDS,
  places_call: true,
  run: (ctx) => runStoreFalse(ctx),
};
