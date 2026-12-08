// doctor: no row of design section 19. It checks that everything is in place before the first call:
// each variable of .env.example, the recorder and the tunnel to it, both vendors' keys, the Twilio
// number and the test trunk. It places no call, and it never prints a value, only names.

import type { Check, CheckContext } from '../context.ts';
import { type Env, type EnvName, EnvSchema, readRawEnv, requireEnv } from '../env.ts';
import { type Fetch, field, str } from '../http.ts';
import { LiveApi } from '../openai-live.ts';
import { type Recorder, startRecorder } from '../recorder.ts';
import { TwilioApi } from '../twilio.ts';
import { ENV_FILE, listOf, problem, trunkUrl } from './twilio-common.ts';

export interface DoctorOptions {
  /** Reaches the recorder, directly and through the tunnel. */
  fetch?: Fetch;
  /** Used by the vendor clients this check builds itself when the context's hold no credentials. */
  vendorFetch?: Fetch;
  /** The variables of the shell and the file; the context's own win over them. */
  readEnv?: () => Record<string, string>;
  tunnelTimeoutMs?: number;
}

/** Variables a run can do without; not set is a note, not a failure. */
const OPTIONAL: ReadonlySet<EnvName> = new Set([
  'P0_PORT',
  'P0_SECOND_NUMBER',
  'P0_VERIFIED_CALLER_ID',
  'P0_KEEP_TRANSCRIPTS',
]);

/** The longest server name printed; the rest is cut. */
const SERVER_NAME_MAX = 60;

/**
 * Who gave an answer that is not the recorder's, from what is safe to print: the status, an ngrok
 * error code in the body and the `Server` header's printable characters. Never the body itself,
 * which could be anything, such as a page that names the computer's user.
 */
export function describeAnswer(res: Response, body: string): string {
  const parts = [`HTTP ${res.status}`];
  const ngrok = /ERR_NGROK_\d{1,5}/.exec(body)?.[0];
  if (ngrok !== undefined) parts.push(`ngrok's error ${ngrok} (https://ngrok.com/docs/errors/${ngrok.toLowerCase()})`);
  const server = (res.headers.get('server') ?? '')
    .replace(/[^\x20-\x7e]/g, '')
    .trim()
    .slice(0, SERVER_NAME_MAX);
  if (server !== '') parts.push(`from a server that calls itself "${server}"`);
  return `${parts.join(', ')}, and not the recorder's answer`;
}

async function healthz(fetchImpl: Fetch, origin: string, timeoutMs: number): Promise<string | null> {
  const res = await fetchImpl(`${origin}/healthz`, { signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  if (res.status === 200 && str(json, 'recorder') === 'phase0') return null;
  return describeAnswer(res, text);
}

export function makeDoctor(options: DoctorOptions = {}): Check {
  const fetchImpl = options.fetch ?? fetch;
  const vendorFetch = options.vendorFetch ?? fetch;
  const tunnelTimeoutMs = options.tunnelTimeoutMs ?? 10_000;

  async function run(ctx: CheckContext): Promise<void> {
    const { report } = ctx;
    // The context validated nothing (needs is empty), so every variable is read and checked here.
    const raw: Record<string, string> = { ...(options.readEnv ?? (() => readRawEnv(ENV_FILE)))() };
    for (const [name, value] of Object.entries(ctx.env as Partial<Env>)) {
      if (value !== undefined) raw[name] = String(value);
    }
    const good = new Set<EnvName>();
    for (const name of Object.keys(EnvSchema.shape) as EnvName[]) {
      if (raw[name] === undefined && OPTIONAL.has(name)) {
        report.note(name, 'not set (optional)');
        continue;
      }
      try {
        requireEnv(raw, [name]);
        good.add(name);
        report.pass(name, 'set and well formed');
      } catch (error) {
        // requireEnv's message names the variable and the rule, never the value.
        const line = error instanceof Error ? (error.message.split(`${name}: `)[1] ?? 'not valid') : 'not valid';
        report.fail(name, line);
      }
    }
    const missing = (...names: EnvName[]): string | null => {
      const absent = names.filter((name) => !good.has(name));
      return absent.length === 0 ? null : `not checked: ${absent.join(', ')} must be set first`;
    };
    /** One finding per item: a step that throws is a FAIL with the error, never a crash. */
    const step = async (item: string, needs: EnvName[], body: () => Promise<void>): Promise<void> => {
      const absent = missing(...needs);
      if (absent !== null) {
        report.fail(item, absent);
        return;
      }
      try {
        await body();
      } catch (error) {
        report.fail(item, ctx.redactor.text(error instanceof Error ? error.message : String(error)));
      }
    };

    // The recorder and the tunnel.
    let recorder: Recorder | null = null;
    let own = false;
    try {
      // P0_PORT is optional (the recorder falls back to 8787), so it is not asked for here.
      await step('The recorder answers on the local port', ['P0_PUBLIC_URL'], async () => {
        try {
          recorder = await ctx.recorder();
        } catch {
          // The context refuses to start a recorder for a check without P0_PUBLIC_URL in `needs`.
          recorder = await startRecorder({
            port: Number(raw.P0_PORT ?? 8787),
            publicOrigin: raw.P0_PUBLIC_URL ?? '',
            writer: ctx.writer,
          });
          own = true;
        }
        const wrong = await healthz(fetchImpl, `http://127.0.0.1:${recorder.port}`, tunnelTimeoutMs);
        if (wrong === null) report.pass('The recorder answers on the local port', `port ${recorder.port}`);
        else report.fail('The recorder answers on the local port', wrong);
      });
      await step('The tunnel reaches the recorder', ['P0_PUBLIC_URL'], async () => {
        if (recorder === null) {
          report.fail('The tunnel reaches the recorder', 'not checked: the recorder did not start');
          return;
        }
        const wrong = await healthz(fetchImpl, raw.P0_PUBLIC_URL ?? '', tunnelTimeoutMs);
        if (wrong === null)
          report.pass('The tunnel reaches the recorder', 'GET {P0_PUBLIC_URL}/healthz gave the recorder');
        else
          report.fail(
            'The tunnel reaches the recorder',
            `${wrong}. Point the tunnel at 127.0.0.1:${recorder.port}, set P0_PUBLIC_URL to its https address, and see "When the doctor fails" in phase0/README.md`,
          );
      });
    } finally {
      if (own) await (recorder as Recorder | null)?.close();
    }

    // The clients of the context hold empty credentials when `needs` did not name them.
    const held = ctx.env as Partial<Env>;
    await step('The OpenAI key works', ['OPENAI_API_KEY'], async () => {
      const live =
        held.OPENAI_API_KEY === undefined
          ? new LiveApi(ctx.writer, raw.OPENAI_API_KEY ?? '', { fetch: vendorFetch })
          : ctx.live;
      const res = await live.request('GET', '/models');
      if (res.status === 200) report.pass('The OpenAI key works', 'GET /models answered 200');
      else report.fail('The OpenAI key works', problem(ctx, res));
    });

    const twilioNames: EnvName[] = ['TWILIO_ACCOUNT_SID', 'TWILIO_API_KEY_SID', 'TWILIO_API_KEY_SECRET'];
    const twilio =
      held.TWILIO_ACCOUNT_SID === undefined
        ? new TwilioApi(
            ctx.writer,
            raw.TWILIO_ACCOUNT_SID ?? '',
            raw.TWILIO_API_KEY_SID ?? '',
            raw.TWILIO_API_KEY_SECRET ?? '',
            vendorFetch,
          )
        : ctx.twilio;
    await step('The Twilio API key works', twilioNames, async () => {
      const res = await twilio.get(`${twilio.account}.json`);
      if (res.status !== 200) {
        report.fail('The Twilio API key works', problem(ctx, res));
        return;
      }
      report.pass('The Twilio API key works', 'the account resource answered 200');
      const type = str(res.json, 'type');
      if (type === undefined)
        report.note('The Twilio account is not a trial', 'the account resource has no "type"; check it in the Console');
      else if (type.toLowerCase() === 'trial')
        report.fail(
          'The Twilio account is not a trial',
          'the account type is Trial: a trial account can call only verified numbers. Upgrade it before the calls',
        );
      else report.pass('The Twilio account is not a trial', `type ${type}`);
    });
    await step(
      'P0_TWILIO_NUMBER belongs to the account and takes voice calls',
      [...twilioNames, 'P0_TWILIO_NUMBER'],
      async () => {
        const item = 'P0_TWILIO_NUMBER belongs to the account and takes voice calls';
        const res = await twilio.incomingNumber(raw.P0_TWILIO_NUMBER ?? '');
        if (!res.ok) {
          report.fail(item, problem(ctx, res));
          return;
        }
        const number = listOf(res.json, 'incoming_phone_numbers')[0];
        if (number === undefined) report.fail(item, 'the account holds no such number');
        else if (field(number, 'capabilities', 'voice') === true) report.pass(item, 'found, with voice capability');
        else report.fail(item, 'found, but its capabilities do not say voice: true');
      },
    );
    await step('The test trunk is ready', [...twilioNames, 'P0_TRUNK_SID', 'P0_TRUNK_DOMAIN'], async () => {
      const item = 'The test trunk is ready';
      const base = trunkUrl(raw.P0_TRUNK_SID ?? '');
      const res = await twilio.get(base);
      if (!res.ok) {
        report.fail(item, `${problem(ctx, res)}. Run twilio-setup and copy the two lines it prints`);
        return;
      }
      const wrong: string[] = [];
      if (field(res.json, 'secure') !== true) wrong.push('it is not secure (SRTP and TLS)');
      if (str(res.json, 'domain_name') !== raw.P0_TRUNK_DOMAIN)
        wrong.push('its termination domain is not P0_TRUNK_DOMAIN');
      const lists = await twilio.get(`${base}/CredentialLists`);
      if (!lists.ok) wrong.push(`its credential lists could not be read (${problem(ctx, lists)})`);
      else if (listOf(lists.json, 'credential_lists').length === 0) wrong.push('it has no credential list');
      if (wrong.length === 0) report.pass(item, 'exists, secure, with the termination domain and a credential list');
      else report.fail(item, wrong.join('; '));
    });

    report.manual(
      'The OpenAI webhook endpoint',
      'in the OpenAI dashboard (Settings > Project > Webhooks), the endpoint must point at {P0_PUBLIC_URL}/hooks/openai with the event type live.transport.incoming, and its signing secret must be OPENAI_WEBHOOK_SECRET',
    );
  }

  return {
    name: 'doctor',
    row: 'Before the first call',
    proves:
      'Every variable, the recorder, the tunnel, both vendor keys, the Twilio number and the test trunk are in place.',
    operator: '',
    needs: [],
    places_call: false,
    run,
  };
}

export const doctor: Check = makeDoctor();
