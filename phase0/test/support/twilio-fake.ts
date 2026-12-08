// Test doubles for the Twilio checks: a fetch function that behaves like the parts of Twilio's REST
// API the checks use (and keeps trunks, origination URLs and calls), a small local stand-in for
// OpenAI's Live API, and a context built by hand around a real recorder on a free port. Nothing here
// reaches a vendor.

import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { trunkBeforeFile } from '../../src/checks/twilio-common.ts';
import { type CheckContext, Interrupts } from '../../src/context.ts';
import type { Env } from '../../src/env.ts';
import { type FixtureInput, type FixtureRecord, FixtureWriter } from '../../src/fixture.ts';
import type { Fetch } from '../../src/http.ts';
import { LiveApi } from '../../src/openai-live.ts';
import { type Recorder, startRecorder } from '../../src/recorder.ts';
import { Redactor } from '../../src/redact.ts';
import { Report } from '../../src/report.ts';
import { standardWebhookSignature, twilioSignature } from '../../src/signatures.ts';
import { TwilioApi } from '../../src/twilio.ts';

export const ORIGIN = 'https://tunnel.example';
const hex32 = (): string => randomBytes(16).toString('hex');

/** Made-up values in the shapes env.ts asks for. The numbers are fictional (555-01xx). */
export const TEST_ENV: Env = {
  P0_PUBLIC_URL: ORIGIN,
  P0_PORT: 8787,
  OPENAI_API_KEY: 'test-openai-key-not-real',
  OPENAI_PROJECT_ID: 'proj_phase0test',
  OPENAI_WEBHOOK_SECRET: `whsec_${Buffer.from('phase0-test-webhook-secret').toString('base64')}`,
  TWILIO_ACCOUNT_SID: `AC${'0'.repeat(32)}`,
  TWILIO_API_KEY_SID: `SK${'0'.repeat(32)}`,
  TWILIO_API_KEY_SECRET: 'test-twilio-key-secret-not-real',
  TWILIO_AUTH_TOKEN: 'test-twilio-auth-token-not-real',
  P0_TWILIO_NUMBER: '+14155550100',
  P0_CALLEE_NUMBER: '+14155550101',
  P0_SECOND_NUMBER: '+14155550102',
  P0_VERIFIED_CALLER_ID: '+14155550103',
  P0_TRUNK_USERNAME: 'phase0user',
  P0_TRUNK_PASSWORD: 'Test-password-0123',
  P0_TRUNK_SID: `TK${'1'.repeat(32)}`,
  P0_TRUNK_DOMAIN: 'phase0-test.pstn.twilio.com',
  P0_KEEP_TRANSCRIPTS: '',
};

type Row = Record<string, unknown>;

export interface FakeRequest {
  method: string;
  url: string;
  path: string;
  /** Form parameters of a POST, or the query of a GET. */
  params: Record<string, string>;
  body: string;
}

interface FakeTrunk {
  record: Row;
  originationUrls: Row[];
  credentialLists: Row[];
  phoneNumbers: Row[];
}

function json(status: number, body: unknown): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

export class FakeTwilio {
  readonly requests: FakeRequest[] = [];
  readonly trunks = new Map<string, FakeTrunk>();
  readonly credentialLists: Row[] = [];
  readonly credentials: Row[] = [];
  readonly incomingNumbers: Row[] = [
    { sid: `PN${'2'.repeat(32)}`, phone_number: TEST_ENV.P0_TWILIO_NUMBER, capabilities: { voice: true } },
  ];
  readonly calls = new Map<string, Row>();
  /** The SIDs of the calls the check hung up. */
  readonly ended: string[] = [];
  accountType = 'Full';
  /** Extra properties of every call record, such as `stir_verstat`. */
  callExtras: Row = {};
  /** What a POST to the Webhooks configuration API answers. */
  webhooksPost: { status: number; body: unknown } = {
    status: 400,
    body: { code: 20001, message: 'Missing required field' },
  };
  /** When true, posting an empty DisasterRecoveryUrl is accepted but changes nothing. */
  keepsDisasterRecoveryUrl = false;
  /** When true, the origination URLs a check adds are accepted but never listed. */
  dropsOriginationUrls = false;
  /** Answers of the Webhooks configuration API by resource (`SharedKeys`, `Settings`, `Rules`), over `webhooksPost`. */
  webhooksPostBy: Record<string, { status: number; body: unknown }> = {};
  /** When set, Twilio refuses to place calls with this answer. */
  callRefusal: { status: number; body: unknown } | null = null;
  readonly #listeners: Array<{ method: string; path: RegExp; fn: (request: FakeRequest) => void }> = [];

  readonly #before: Array<{ method: string; path: RegExp; fn: (request: FakeRequest) => void | Promise<void> }> = [];

  /**
   * Runs `fn` when a matching request has been sent and before the fake acts on it, and waits for
   * what `fn` returns. A test uses it to do something at an exact moment (press Ctrl+C while a
   * request is in flight, deliver a webhook before the call is placed) without a timer.
   */
  before(method: string, path: RegExp, fn: (request: FakeRequest) => void | Promise<void>): void {
    this.#before.push({ method, path, fn });
  }

  /** Runs `fn` shortly after each matching request was answered: how a test plays the vendor's next move. */
  after(method: string, path: RegExp, fn: (request: FakeRequest) => void): void {
    this.#listeners.push({ method, path, fn });
  }

  addTrunk(sid: string, record: Row = {}): FakeTrunk {
    const trunk: FakeTrunk = {
      record: {
        sid,
        friendly_name: 'phase0-test',
        domain_name: TEST_ENV.P0_TRUNK_DOMAIN,
        secure: true,
        disaster_recovery_url: null,
        disaster_recovery_method: 'POST',
        ...record,
      },
      originationUrls: [],
      credentialLists: [],
      phoneNumbers: [],
    };
    this.trunks.set(sid, trunk);
    return trunk;
  }

  sent(method: string, path: RegExp): FakeRequest[] {
    return this.requests.filter((request) => request.method === method && path.test(request.path));
  }

  readonly fetch: Fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? init.body : '';
    const params = Object.fromEntries(method === 'GET' ? url.searchParams : new URLSearchParams(body));
    const request: FakeRequest = { method, url: url.toString(), path: url.pathname, params, body };
    this.requests.push(request);
    for (const hold of this.#before) {
      if (hold.method !== method || !hold.path.test(request.path)) continue;
      const held = hold.fn(request);
      if (held !== undefined) await held;
    }
    const response = this.#route(request, url.host);
    for (const listener of this.#listeners) {
      if (listener.method === method && listener.path.test(request.path)) setTimeout(() => listener.fn(request), 2);
    }
    return response;
  }) as Fetch;

  #route(request: FakeRequest, host: string): Response {
    const { method, path, params } = request;
    if (host === 'webhooks.twilio.com') {
      if (method === 'GET') return json(200, { items: [] });
      if (method === 'DELETE') return json(204, null);
      const answer = this.webhooksPostBy[path.split('/').at(-1) ?? ''] ?? this.webhooksPost;
      return json(answer.status, answer.body);
    }
    if (host === 'trunking.twilio.com') return this.#trunking(method, path, params);
    const account = `/2010-04-01/Accounts/${TEST_ENV.TWILIO_ACCOUNT_SID}`;
    if (!path.startsWith(account)) return json(404, { message: 'no such account' });
    const rest = path.slice(account.length);
    if (rest === '.json')
      return json(200, { sid: TEST_ENV.TWILIO_ACCOUNT_SID, type: this.accountType, status: 'active' });
    if (rest === '/IncomingPhoneNumbers.json')
      return json(200, {
        incoming_phone_numbers: this.incomingNumbers.filter((number) => number.phone_number === params.PhoneNumber),
      });
    if (rest === '/SIP/CredentialLists.json') {
      if (method === 'GET') return json(200, { credential_lists: this.credentialLists });
      const list = { sid: `CL${hex32()}`, friendly_name: params.FriendlyName };
      this.credentialLists.push(list);
      return json(201, list);
    }
    const credential = /^\/SIP\/CredentialLists\/(CL[0-9a-f]{32})\/Credentials\.json$/.exec(rest);
    if (credential !== null && method === 'GET')
      return json(200, { credentials: this.credentials.filter((row) => row.credential_list_sid === credential[1]) });
    if (credential !== null && method === 'POST') {
      const row = { sid: `CR${hex32()}`, credential_list_sid: credential[1], username: params.Username };
      this.credentials.push(row);
      return json(201, row);
    }
    const list = /^\/SIP\/CredentialLists\/(CL[0-9a-f]{32})\.json$/.exec(rest);
    if (list !== null && method === 'DELETE') return this.#remove(this.credentialLists, list[1]);
    if (rest === '/Calls.json') {
      if (method === 'GET') return json(200, { calls: [...this.calls.values()].reverse() });
      if (this.callRefusal !== null) return json(this.callRefusal.status, this.callRefusal.body);
      const call = {
        sid: `CA${hex32()}`,
        status: 'completed',
        to: params.To,
        from: params.From,
        start_time: new Date().toUTCString(),
        ...this.callExtras,
      };
      this.calls.set(call.sid, call);
      return json(201, { ...call, status: 'queued' });
    }
    const call = /^\/Calls\/(CA[0-9a-f]{32})\.json$/.exec(rest);
    if (call !== null) {
      const sid = call[1] ?? '';
      const record = this.calls.get(sid);
      if (record === undefined) return json(404, { message: 'The requested resource was not found' });
      if (method === 'POST' && params.Status === 'completed') this.ended.push(sid);
      return json(200, record);
    }
    return json(404, { message: `the fake has no ${method} ${path}` });
  }

  #remove(rows: Row[], sid: string | undefined): Response {
    const index = rows.findIndex((row) => row.sid === sid);
    if (index < 0) return json(404, { message: 'The requested resource was not found' });
    rows.splice(index, 1);
    return json(204, null);
  }

  #trunking(method: string, path: string, params: Record<string, string>): Response {
    if (path === '/v1/Trunks') {
      if (method === 'GET') return json(200, { trunks: [...this.trunks.values()].map((trunk) => trunk.record) });
      const trunk = this.addTrunk(`TK${hex32()}`, {
        friendly_name: params.FriendlyName,
        domain_name: params.DomainName,
        secure: params.Secure === 'true',
      });
      return json(201, trunk.record);
    }
    const match =
      /^\/v1\/Trunks\/(TK[0-9a-f]{32})(?:\/(OriginationUrls|CredentialLists|PhoneNumbers)(?:\/([A-Z]{2}[0-9a-f]{32}))?)?$/.exec(
        path,
      );
    const trunk = match === null ? undefined : this.trunks.get(match[1] ?? '');
    if (match === null || trunk === undefined) return json(404, { message: 'The requested resource was not found' });
    const [, trunkSid, kind, itemSid] = match;
    if (kind === undefined) {
      if (method === 'DELETE') {
        this.trunks.delete(trunkSid ?? '');
        return json(204, null);
      }
      if (method === 'POST') {
        if (
          params.DisasterRecoveryUrl !== undefined &&
          !(this.keepsDisasterRecoveryUrl && params.DisasterRecoveryUrl === '')
        )
          trunk.record.disaster_recovery_url = params.DisasterRecoveryUrl || null;
        if (params.DisasterRecoveryMethod !== undefined)
          trunk.record.disaster_recovery_method = params.DisasterRecoveryMethod;
      }
      return json(200, trunk.record);
    }
    const rows =
      kind === 'OriginationUrls'
        ? trunk.originationUrls
        : kind === 'CredentialLists'
          ? trunk.credentialLists
          : trunk.phoneNumbers;
    const key =
      kind === 'OriginationUrls'
        ? 'origination_urls'
        : kind === 'CredentialLists'
          ? 'credential_lists'
          : 'phone_numbers';
    if (itemSid !== undefined)
      return method === 'DELETE' ? this.#remove(rows, itemSid) : json(405, { message: 'not in the fake' });
    if (method === 'GET') return json(200, { [key]: rows, meta: { key } });
    let row: Row;
    if (kind === 'OriginationUrls') {
      row = {
        sid: `OU${hex32()}`,
        sip_url: params.SipUrl,
        priority: Number(params.Priority),
        weight: Number(params.Weight),
        enabled: params.Enabled !== 'false',
        friendly_name: params.FriendlyName,
      };
    } else if (kind === 'CredentialLists') {
      row = { sid: params.CredentialListSid, friendly_name: 'phase0-test' };
    } else {
      const number = this.incomingNumbers.find((candidate) => candidate.sid === params.PhoneNumberSid);
      row = { sid: params.PhoneNumberSid, phone_number: number?.phone_number };
    }
    if (!(kind === 'OriginationUrls' && this.dropsOriginationUrls)) rows.push(row);
    return json(201, row);
  }
}

// ---- A stand-in for the Live API -----------------------------------------------------------------

export interface FakeLive {
  restBase: string;
  wsBase: string;
  /** `accept live_1`, `reject live_1 486`, `hangup live_1`, in the order they arrived. */
  actions: string[];
  /** How many sidebands were attached. */
  attached(): number;
  /** When true, a sideband's upgrade request is taken and never answered. */
  stallSidebands: boolean;
  close(): Promise<void>;
}

/** REST for accept, reject and hangup, and a sideband that sends one event and then listens. */
export function startFakeLive(): Promise<FakeLive> {
  const actions: string[] = [];
  let attached = 0;
  const sockets = new Set<Duplex>();
  const fake: FakeLive = {
    restBase: '',
    wsBase: '',
    actions,
    attached: () => attached,
    stallSidebands: false,
    close: () =>
      new Promise<void>((done) => {
        // An upgraded socket no longer belongs to the HTTP server, so it is closed by hand.
        for (const socket of sockets) socket.destroy();
        server.close(() => done());
        server.closeAllConnections();
      }),
  };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const action = /^\/live\/sessions\/([^/]+)\/(accept|reject|hangup)$/.exec(req.url ?? '');
      if (req.url === '/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [] }));
      } else if (action !== null && req.method === 'POST') {
        const text = Buffer.concat(chunks).toString('utf8');
        const code = text === '' ? undefined : (JSON.parse(text) as { status_code?: number }).status_code;
        actions.push(`${action[2]} ${action[1]}${code === undefined ? '' : ` ${code}`}`);
        res.writeHead(200);
        res.end();
      } else {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'not in the fake' } }));
      }
    });
  });
  server.on('upgrade', (req, socket) => {
    if (fake.stallSidebands) {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.on('end', () => socket.destroy());
      socket.on('close', () => sockets.delete(socket));
      socket.resume();
      return;
    }
    attached += 1;
    // The WebSocket handshake (RFC 6455): the accept key is the SHA-1 of the client's key and a fixed GUID.
    const accept = createHash('sha1')
      .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const payload = Buffer.from(JSON.stringify({ type: 'transport.answered', event_id: 'evt_fake_1' }));
    // One unmasked text frame; the payload is shorter than 126 bytes, so its length fits the second byte.
    socket.write(Buffer.concat([Buffer.from([0x81, payload.length]), payload]));
    sockets.add(socket);
    // Client frames are masked; the low four bits of the first byte are the opcode, and 8 is "close".
    socket.on('data', (frame: Buffer) => {
      if (((frame[0] ?? 0) & 0x0f) === 8) socket.end();
    });
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      fake.restBase = `http://127.0.0.1:${port}`;
      fake.wsBase = `ws://127.0.0.1:${port}`;
      resolve(fake);
    });
  });
}

// ---- The context ---------------------------------------------------------------------------------

export interface Harness {
  ctx: CheckContext;
  report: Report;
  /** Everything the check printed: findings and `say` lines. */
  lines: string[];
  /** What the check registered through `ctx.onInterrupt`; `interrupts.run()` plays Ctrl+C. */
  interrupts: Interrupts;
  recorder: Recorder;
  twilio: FakeTwilio;
  live: FakeLive;
  dir: string;
  /** Posts a Twilio webhook to the recorder, signed with the test auth token unless `headers` says otherwise. */
  twilioHook(path: string, params: Record<string, string>, headers?: Record<string, string>): Promise<string>;
  /** Posts an OpenAI webhook to the recorder, signed with the test webhook secret. */
  openaiHook(body: unknown): Promise<void>;
  close(): Promise<void>;
}

export interface HarnessInput {
  name: string;
  args?: readonly string[];
  /** The variables the context holds; defaults to all of TEST_ENV. */
  env?: Partial<Env>;
  twilio?: FakeTwilio;
}

/**
 * A writer that stops writing when its harness closes. A sideband whose socket the fake has just
 * destroyed records its close a moment later; by then the run folder is gone, and a write into it
 * would fail whichever test is running at that moment.
 */
class HarnessWriter extends FixtureWriter {
  closed = false;

  override write(input: FixtureInput): FixtureRecord {
    if (this.closed) return { ...input, seq: 1, at: new Date(0).toISOString(), ms: 0 } as FixtureRecord;
    return super.write(input);
  }
}

export async function startHarness(input: HarnessInput): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'phase0-test-'));
  const env = (input.env ?? TEST_ENV) as Env;
  const redactor = new Redactor({ publicOrigin: ORIGIN });
  const writer = new HarnessWriter(dir, redactor);
  const lines: string[] = [];
  const interrupts = new Interrupts();
  const report = new Report(input.name, 'test', (line) => lines.push(line));
  const twilio = input.twilio ?? new FakeTwilio();
  const live = await startFakeLive();
  const recorder = await startRecorder({
    port: 0,
    publicOrigin: ORIGIN,
    writer,
    openaiWebhookSecret: TEST_ENV.OPENAI_WEBHOOK_SECRET,
    twilioAuthToken: TEST_ENV.TWILIO_AUTH_TOKEN,
  });
  const base = `http://127.0.0.1:${recorder.port}`;
  const ctx: CheckContext = {
    env,
    args: input.args ?? [],
    writer,
    redactor,
    report,
    live: new LiveApi(writer, TEST_ENV.OPENAI_API_KEY, { restBase: live.restBase, wsBase: live.wsBase }),
    twilio: new TwilioApi(
      writer,
      TEST_ENV.TWILIO_ACCOUNT_SID,
      TEST_ENV.TWILIO_API_KEY_SID,
      TEST_ENV.TWILIO_API_KEY_SECRET,
      twilio.fetch,
    ),
    recorder: () => Promise.resolve(recorder),
    ask: () => Promise.resolve(''),
    say: (line) => lines.push(line),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    onInterrupt: (cleanup) => interrupts.add(cleanup),
  };
  return {
    ctx,
    report,
    lines,
    interrupts,
    recorder,
    twilio,
    live,
    dir,
    async twilioHook(path, params, headers) {
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          ...(headers ?? {
            'x-twilio-signature': twilioSignature(TEST_ENV.TWILIO_AUTH_TOKEN, `${ORIGIN}${path}`, params),
          }),
        },
        body: new URLSearchParams(params).toString(),
      });
      return res.text();
    },
    async openaiHook(body) {
      const text = JSON.stringify(body);
      const id = `wh_${randomBytes(6).toString('hex')}`;
      const timestamp = String(Math.floor(Date.now() / 1000));
      await fetch(`${base}/hooks/openai`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'webhook-id': id,
          'webhook-timestamp': timestamp,
          'webhook-signature': standardWebhookSignature(TEST_ENV.OPENAI_WEBHOOK_SECRET, id, timestamp, text),
        },
        body: text,
      });
    },
    async close() {
      await recorder.close();
      await live.close();
      writer.closed = true;
      rmSync(dir, { recursive: true, force: true });
      // What `guardTrunk` saves next to the run folder.
      rmSync(trunkBeforeFile(ctx), { force: true });
    },
  };
}

/** An incoming-call webhook as OpenAI's guide shows it. */
export function incomingWebhook(
  sessionId: string,
  headers: Readonly<Record<string, string>>,
  createdAt: number = Math.floor(Date.now() / 1000),
): unknown {
  return {
    object: 'event',
    id: `evt_${randomBytes(6).toString('hex')}`,
    type: 'live.transport.incoming',
    created_at: createdAt,
    data: {
      type: 'sip',
      session_id: sessionId,
      sip_headers: Object.entries(headers).map(([name, value]) => ({ name, value })),
    },
  };
}

/** The verdict lines of a report, such as `PASS item`. */
export function verdicts(report: Report, verdict: string): string[] {
  return report.findings.filter((finding) => finding.verdict === verdict).map((finding) => finding.item);
}
