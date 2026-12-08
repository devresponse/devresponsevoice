// Design 19, row 18: "Bun against the real vendors: Twilio and OpenAI REST calls, a live sideband for
// a full call, a 24-hour runner soak for memory growth".
// How: for `--minutes` (default 1440), once every `--interval-seconds` (default 60), one read-only
// request to OpenAI and one to Twilio with the same fetch code the other checks use, and a sample of
// the process's memory. It passes when no request failed and resident memory grew by less than 50 MB.
// It places no call. Run it once on Bun and once on Node 24 to compare.

import type { Check, CheckContext } from '../context.ts';
import type { VendorResponse } from '../http.ts';
import { median } from '../report.ts';
import { errorText, message, numberFlag } from './live-common.ts';

const ROW =
  'Bun against the real vendors: Twilio and OpenAI REST calls, a live sideband for a full call, a 24-hour runner soak for memory growth';
const REST = 'Twilio and OpenAI REST calls';
const SOAK = 'a 24-hour runner soak for memory growth';
const SIDEBAND = 'a live sideband for a full call';
export const RSS_GROWTH_LIMIT_MB = 50;
const MB = 1024 * 1024;

export interface SoakOptions {
  /** Replaces `--interval-seconds` in tests. */
  intervalMs?: number;
  /** How many intervals pass between two progress lines. */
  sayEvery?: number;
}

function mb(bytes: number): string {
  return `${(bytes / MB).toFixed(1)} MB`;
}

export async function runSoak(ctx: CheckContext, options: SoakOptions = {}): Promise<void> {
  const { report } = ctx;
  const minutes = numberFlag(ctx.args, 'minutes', 1440);
  const intervalMs = options.intervalMs ?? numberFlag(ctx.args, 'interval-seconds', 60) * 1000;
  const intervals = Math.max(1, Math.round((minutes * 60_000) / (numberFlag(ctx.args, 'interval-seconds', 60) * 1000)));
  const sayEvery = options.sayEvery ?? 10;
  const runtime =
    typeof process.versions.bun === 'string' ? `Bun ${process.versions.bun}` : `Node ${process.versions.node}`;
  ctx.say(`Soak on ${runtime}: ${intervals} interval(s), ${round1(intervalMs / 1000)} s apart. Leave it running.`);

  let requests = 0;
  const failures: string[] = [];
  const rss: number[] = [];
  const heap: number[] = [];
  const attempt = async (name: string, send: () => Promise<VendorResponse>): Promise<void> => {
    requests += 1;
    try {
      const got = await send();
      if (!got.ok) failures.push(`${name} answered ${got.status}: ${ctx.redactor.text(errorText(got))}`);
    } catch (error) {
      failures.push(`${name} got no answer: ${ctx.redactor.text(message(error))}`);
    }
  };
  for (let i = 1; i <= intervals; i += 1) {
    await attempt('OpenAI GET /models', () => ctx.live.request('GET', '/models'));
    await attempt('Twilio GET account', () => ctx.twilio.get(`${ctx.twilio.account}.json`));
    const memory = process.memoryUsage();
    rss.push(memory.rss);
    heap.push(memory.heapUsed);
    if (i % sayEvery === 0 || i === intervals)
      ctx.say(
        `  interval ${i} of ${intervals}: rss ${mb(memory.rss)}, heap ${mb(memory.heapUsed)}, ${failures.length} failed request(s)`,
      );
    if (i < intervals) await ctx.sleep(intervalMs);
  }

  const distinct = [...new Set(failures)];
  const counted = `${requests} request(s) on ${runtime}, ${failures.length} failed`;
  if (failures.length === 0) report.pass(REST, counted);
  else
    report.fail(
      REST,
      `${counted}: ${distinct.slice(0, 5).join('; ')}${distinct.length > 5 ? `; and ${distinct.length - 5} other kind(s)` : ''}`,
    );

  const first = rss[0] as number;
  const last = rss.at(-1) as number;
  const growth = last - first;
  const memory =
    `over ${intervals} interval(s) on ${runtime}: rss ${mb(first)} at the start, ${mb(median(rss) ?? first)} at the median, ${mb(last)} at the end ` +
    `(growth ${mb(growth)}, limit ${RSS_GROWTH_LIMIT_MB} MB); heap ${mb(heap[0] as number)} at the start, ${mb(heap.at(-1) as number)} at the end`;
  if (failures.length === 0 && growth < RSS_GROWTH_LIMIT_MB * MB) report.pass(SOAK, memory);
  else report.fail(SOAK, failures.length === 0 ? memory : `${memory}; ${failures.length} request(s) failed`);
  if (minutes < 1440) report.note(SOAK, `this run lasted ${round1(minutes)} minute(s), not the row's 24 hours`);
  report.note(
    SIDEBAND,
    'the soak places no call. The sideband over a whole call is exercised by out-a, opening, reattach and store-false; run those on Bun and on Node 24',
  );
  report.note(ROW, `this result is for ${runtime} only: run the soak on the other runtime to compare`);
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export const soak: Check = {
  name: 'soak',
  row: ROW,
  proves: 'The runtime keeps calling OpenAI and Twilio for a day without a failed request or memory growth above 50 MB',
  operator: '',
  needs: ['OPENAI_API_KEY', 'TWILIO_ACCOUNT_SID', 'TWILIO_API_KEY_SID', 'TWILIO_API_KEY_SECRET'],
  places_call: false,
  run: (ctx) => runSoak(ctx),
};
