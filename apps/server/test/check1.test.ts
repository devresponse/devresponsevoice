// Check 1 on fakes (design 20.7, "Check 1 (inbound)"): whole inbound calls through the assembled
// server. The edge and the runner are composed as main.ts composes them (compose.ts, the discovered
// routers, buildEdgeApp, createCallRunner), each with its own database pool, jobs and LISTEN, over one
// test database. Only what lies outside Voice is replaced: every vendor by the contracts' fakes under
// the adapter IDs the first bindings name (one vendor side for both roles, as one vendor serves both
// processes), AWS KMS by the local key wrapper with a key made here, and the kit's token check by a
// verifier that knows four callers. The parser role is
// Voice's own, so it runs for real in this process, behind the `local` extractor's client: each file
// in a child process of its own, with its limits, as on Railway. The organizations are set up through
// /v1 and /v1/ops: an agent, a service with weekly availability, a managed plan and a number bought
// at the carrier.
//
// Covered here: an answered call followed by the runner, a booking through the tools over /mcp as
// GPT-Live calls them, the turns on /v1/events/stream, the hang-up the agent asks for, and the call
// in /v1/calls with its recording and summary; a callback request held for the staff and "stop
// calling me"; an organization out of minutes refused with 503, which sends the call to the
// carrier's safety net; a document with a scanned page, uploaded, read by the parser (its OCR for
// that page), found by a call's search, then deleted with every store checked empty and the deletion
// logged outside the database (7.7); an organization's own OpenAI key, refused by the vendor in the
// middle of a call, marked invalid with the alerts, its work moved to the operator's default key, and
// used again once a re-check passes (7.5); a runner copy killed mid-call, whose call another copy
// takes over and carries on; and a deploy, whose draining copy keeps its call to the end while the
// new copy takes the next one (9.3). Each runner copy in those two is a process of its own: its own
// composition, pool, LISTEN and jobs. The rest of Check 1 (STATUS.md, "Check 1 evidence") runs
// elsewhere or later.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPostgresSearchIndex } from '@devresponse/voice-adapter-search-postgres';
import { env as apiKitEnv } from '@devresponse/voice-api-kit';
import { type CallRunner, createCallRunner, type RunnerTimings } from '@devresponse/voice-calls-runner';
import {
  type CallId,
  type CredentialRef,
  type E164,
  type KitCaller,
  OPERATOR_PERMISSIONS,
  type SessionPlan,
  type UploadId,
  uploadFolder,
  VOICE_PERMISSIONS,
  type VoicePermission,
} from '@devresponse/voice-contracts';
import {
  FakeBlobStore,
  FakeCarrier,
  FakeChatModel,
  FakeEmbedder,
  FakeMailer,
  FakeTextModel,
  FakeVoiceEngine,
  TELEPHONY_FAKE_EDGE_ORIGIN,
} from '@devresponse/voice-contracts/fakes';
import { createLogger, findRepoRoot } from '@devresponse/voice-core';
import { inModule, withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import type { AdapterFactories } from '@devresponse/voice-jobs';
import { createLocalDocumentExtractor, createParserApp, type ParserApp } from '@devresponse/voice-parser';
import { afterAll, beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import type { CodedAdaptersOptions } from '../src/adapters.ts';
import { buildEdgeApp } from '../src/app.ts';
import { type ComposedServices, composeServices } from '../src/compose.ts';
import { discoverRouters, servicePackages } from '../src/discovery.ts';
import { env as serverEnv } from '../src/env.ts';
import { keepPlatformTrunks } from '../src/platform-trunk.ts';

const database = useTestDatabase();
const quiet = createLogger({ write: () => {} });

const ORG_A = 'org_check1_a';
const ORG_B = 'org_check1_b';
/** The organization with an OpenAI key of its own. */
const ORG_C = 'org_check1_c';
const OPERATOR_ORG = 'org_check1_operator';
const CALLER = '+15145550120' as E164;
const SECOND_CALLER = '+15145550121' as E164;
const THIRD_CALLER = '+15145550122' as E164;
const FOURTH_CALLER = '+15145550123' as E164;
/** The operator's default OpenAI credential's route token (modules/ops/credentials, defaults.ts). */
const ROUTE_TOKEN = 'env_openai';
const EDGE = TELEPHONY_FAKE_EDGE_ORIGIN;
const WEEK = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;

// The settings -----------------------------------------------------------------------------------

// The roles read their settings from the environment, as on Railway: the checks' made-up values
// (check-env.json) for whatever this process lacks, and the fakes' edge as VOICE_PUBLIC_ORIGIN, which
// the fake engine signs its webhooks for and the plan gives the engine for the tools.
const placeholders = JSON.parse(readFileSync(join(findRepoRoot(), 'apps/server/check-env.json'), 'utf8')) as Record<
  string,
  string
>;
const restore: Array<() => void> = [];

function setEnv(name: string, value: string): void {
  const before = process.env[name];
  process.env[name] = value;
  restore.push(() => {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  });
}

// The callers -------------------------------------------------------------------------------------

const ORG_PERMISSIONS: VoicePermission[] = VOICE_PERMISSIONS.filter(
  (permission) => !(OPERATOR_PERMISSIONS as readonly string[]).includes(permission),
);

function caller(orgId: string, permissions: VoicePermission[]): KitCaller {
  return {
    userId: `user_${orgId}`,
    orgId,
    permissions,
    source: { kind: 'api_key', id: `key_${orgId}` },
    tokenId: `tok_${orgId}`,
    issuedAt: new Date(),
    expiresAt: new Date(Date.now() + 3_600_000),
  };
}

/** The kit's token check, which Check 1 on staging does for real: each bearer names its caller. */
const CALLERS: Readonly<Record<string, KitCaller>> = {
  a: caller(ORG_A, ORG_PERMISSIONS),
  b: caller(ORG_B, ORG_PERMISSIONS),
  c: caller(ORG_C, ORG_PERMISSIONS),
  operator: caller(OPERATOR_ORG, [...VOICE_PERMISSIONS]),
};

// The vendors -------------------------------------------------------------------------------------

interface Vendors {
  engine: FakeVoiceEngine;
  carrier: FakeCarrier;
  mailer: FakeMailer;
  textModel: FakeTextModel;
  chatModel: FakeChatModel;
  embedder: FakeEmbedder;
  storage: FakeBlobStore;
}

let vendors: Vendors | undefined;

/**
 * The deletion log's own bucket at R2 (7.7 "Restores"), apart from the files' (`storage`): compose.ts's
 * `deletionLogStore`.
 */
const deletionLogBucket = new FakeBlobStore({ id: 'r2', now: () => new Date() });

/** The parser role's private origin. Its requests go straight to its app, in this process. */
const PARSER_ORIGIN = 'http://parser.check1.test';
let parser: ParserApp | undefined;

/**
 * compose.ts's `adapters`: the contracts' fakes under the coded adapters' IDs, and the parser role
 * behind its `local` client. The first composition makes them with its credential resolver; the
 * others get the same ones, so the runner follows the calls the edge answered and every role reaches
 * one parser.
 */
function fakeAdapters(context: CodedAdaptersOptions): AdapterFactories {
  const now = () => new Date();
  vendors ??= {
    engine: new FakeVoiceEngine({ engine: 'gpt-live', credentials: context.credentials, now }),
    carrier: new FakeCarrier({ carrier: 'twilio', credentials: context.credentials, now }),
    mailer: new FakeMailer({ id: 'ses' }),
    chatModel: new FakeChatModel({ id: 'openai', vendor: 'openai' }),
    textModel: new FakeTextModel({ id: 'openai', vendor: 'openai', credentials: context.credentials }),
    embedder: new FakeEmbedder({ id: 'openai', vendor: 'openai', credentials: context.credentials }),
    storage: new FakeBlobStore({ id: 'r2', now }),
  };
  const { engine, carrier, mailer, textModel, chatModel, embedder, storage } = vendors;
  const search = createPostgresSearchIndex({ db: context.db });
  parser ??= createParserApp({ logger: quiet });
  const parserRole = parser;
  const extractor = createLocalDocumentExtractor({
    url: PARSER_ORIGIN,
    fetch: async (input, init) => parserRole.app.fetch(new Request(input, init)),
  });
  return {
    'voice.inbound': { 'gpt-live': (bind) => engine.bound(bind) },
    'voice.outbound': { 'gpt-live': (bind) => engine.bound(bind) },
    carrier: { twilio: (bind) => carrier.bound(bind) },
    'carrier.numbers': { twilio: (bind) => carrier.bound(bind) },
    email: { ses: () => mailer },
    'llm.jobs': { openai: (bind) => textModel.bound(bind) },
    'llm.chat': { openai: (bind) => chatModel.bound(bind) },
    embeddings: { openai: (bind) => embedder.bound(bind) },
    'search.index': { postgres: () => search },
    storage: { r2: () => storage },
    'document.extraction': { local: () => extractor },
  };
}

function fakes(): Vendors {
  if (vendors === undefined) throw new Error('the fakes are made when the edge is composed');
  return vendors;
}

// The server --------------------------------------------------------------------------------------

let edge: ComposedServices;
let runnerSide: ComposedServices;
let runner: CallRunner;
let fetchEdge: (request: Request) => Response | Promise<Response>;
const RUNNER_TIMINGS = { leaseMs: 60_000, agentQuietMs: 50, turnGapMs: 200 };
/**
 * The lease of the copies the takeover test kills and starts: short, so another copy takes the call
 * soon after. The design's lapse (10 s) on real time is the runner's own test (takeover.test.ts).
 */
const TAKEOVER_LEASE_MS = 1_500;
/** Each test runs whole calls on real time, the runner's jobs included: Bun's default 5 s is short on a busy CI runner. */
const CALL_TEST = { timeout: 60_000 };
/** The document test adds the parser's child processes and OCR, and the deletion's job, to a call. */
const DOCUMENT_TEST = { timeout: 180_000 };

async function compose(role: 'edge' | 'runner'): Promise<ComposedServices> {
  const composed = composeServices({
    role,
    logger: quiet,
    version: 'check1',
    connectionString: database.url,
    adapters: fakeAdapters,
    deletionLogStore: deletionLogBucket,
    // The relay carries a module's events to the others every second, once the scheduler has read its
    // schedule: on a new database that is the scheduler's next pass, so it checks every second here.
    cronMonitorIntervalSeconds: 1,
    // Two roles in one process: the telemetry and the evaluator are W1-OPS's own tests'.
    observability: false,
  });
  await composed.start();
  return composed;
}

/** A runner copy as a process of its own runs it: its own composition (pool, LISTEN, jobs) and call runner. */
interface RunnerCopy {
  composed: ComposedServices;
  runner: CallRunner;
  stopped: boolean;
}

/** Composes another runner process. Its call runner starts when the test starts it. */
async function runnerCopy(timings: Partial<RunnerTimings> = RUNNER_TIMINGS): Promise<RunnerCopy> {
  const composed = await compose('runner');
  return {
    composed,
    runner: createCallRunner({ services: composed.services, timers: false, delegation: false, timings }),
    stopped: false,
  };
}

/**
 * Stops a copy's call runner, then its process's services: the calls it still holds are abandoned
 * without a write and its connections close. What a crash leaves, and what main.ts does on SIGTERM
 * once the drain is done.
 */
async function shutDown(copy: RunnerCopy): Promise<void> {
  if (copy.stopped) return;
  copy.stopped = true;
  await copy.runner.stop();
  await copy.composed.stop();
}

let idempotencyKeys = 0;

/** A request to the edge as a client of /v1 or /v1/ops makes it, with a JSON body when given. */
async function api(
  who: keyof typeof CALLERS,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
  // biome-ignore lint/suspicious/noExplicitAny: tests read the JSON answers field by field
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { authorization: `Bearer ${who}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (method === 'POST') headers['idempotency-key'] = `check1-${++idempotencyKeys}`;
  const res = await fetchEdge(
    new Request(`${EDGE}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
  );
  const text = await res.text();
  return { status: res.status, body: text === '' ? null : JSON.parse(text) };
}

function expectStatus(answer: { status: number; body: unknown }, status: number): void {
  if (answer.status !== status)
    throw new Error(`expected ${status}, got ${answer.status}: ${JSON.stringify(answer.body)}`);
}

// Waiting -----------------------------------------------------------------------------------------

/** Reads until `ok` holds, every 25 ms, or fails after `timeoutMs` with what it read last. */
async function eventually<T>(what: string, read: () => T | Promise<T>, ok: (value: T) => boolean, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (ok(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; last read: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// The events stream -------------------------------------------------------------------------------

interface StreamedEvent {
  id: string;
  type: string;
  data: Record<string, unknown>;
}

/**
 * Opens /v1/events/stream, or the operator's /v1/ops/events/stream, and keeps every event it sends,
 * parsed, until closed.
 */
async function openStream(who: keyof typeof CALLERS, path = '/v1/events/stream') {
  const res = await fetchEdge(new Request(`${EDGE}${path}`, { headers: { authorization: `Bearer ${who}` } }));
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toContain('text/event-stream');
  const body = res.body;
  if (body === null) throw new Error('the stream has no body');
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const events: StreamedEvent[] = [];
  let buffer = '';
  const pumping = (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      for (let end = buffer.indexOf('\n\n'); end !== -1; end = buffer.indexOf('\n\n')) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const fields = new Map<string, string>();
        for (const line of block.split('\n')) {
          if (line.startsWith(':')) continue;
          const colon = line.indexOf(':');
          fields.set(line.slice(0, colon), line.slice(colon + 1).trimStart());
        }
        const data = fields.get('data');
        if (data === undefined) continue;
        const envelope = JSON.parse(data) as { id: string; type: string; data: Record<string, unknown> };
        expect(fields.get('id')).toBe(envelope.id);
        expect(fields.get('event')).toBe(envelope.type);
        events.push({ id: envelope.id, type: envelope.type, data: envelope.data });
      }
    }
  })().catch(() => undefined);
  /** The events whose `field` names `id`, once each (10.9: clients drop a repeated ID). */
  const about = (field: 'call_id' | 'document_id', id: string): StreamedEvent[] => {
    const seen = new Set<string>();
    return events.filter((event) => {
      if (event.data[field] !== id || seen.has(event.id)) return false;
      seen.add(event.id);
      return true;
    });
  };
  return {
    events,
    /** The events of one call. */
    ofCall: (callId: string): StreamedEvent[] => about('call_id', callId),
    /** The events of one knowledge document. */
    ofDocument: (documentId: string): StreamedEvent[] => about('document_id', documentId),
    async close(): Promise<void> {
      await reader.cancel().catch(() => undefined);
      await pumping;
    },
  };
}

// The engine's side of a call ---------------------------------------------------------------------

/** Rings the number as the engine's webhook does (9.1 step 2), and answers the plan it accepted with. */
async function ring(from: E164, to: E164) {
  const { request, engineCallId } = await fakes().engine.signedIncomingCall({ routeToken: ROUTE_TOKEN, from, to });
  const res = await fetchEdge(
    new Request(request.url, {
      method: request.method,
      headers: { ...request.headers },
      body: request.body.slice().buffer as ArrayBuffer,
    }),
  );
  await res.body?.cancel();
  return { status: res.status, engineCallId, plan: fakes().engine.call(engineCallId)?.plan ?? null };
}

let rpcIds = 0;

/** One tool, called over the edge's /mcp with the plan's call token, as GPT-Live calls it (10.3). */
async function tool(plan: SessionPlan, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await fetchEdge(
    new Request(`${plan.tools.edgeUrl}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${plan.tools.callToken}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcIds, method: 'tools/call', params: { name, arguments: args } }),
    }),
  );
  const text = await res.text();
  if (res.status !== 200) throw new Error(`${name}: HTTP ${res.status}: ${text}`);
  const rpc = JSON.parse(text) as {
    result?: {
      content: Array<{ type: string; text: string }>;
      structuredContent?: Record<string, unknown>;
      isError?: boolean;
    };
  };
  if (rpc.result === undefined || rpc.result.isError === true || rpc.result.structuredContent === undefined) {
    throw new Error(`${name} failed: ${text}`);
  }
  return rpc.result.structuredContent;
}

/** A whole turn from the engine's transcript, as the sideband sends it. */
function say(engineCallId: string, who: 'caller' | 'agent', text: string): void {
  fakes().engine.emit(engineCallId, { type: 'said', who, text, final: true });
}

/**
 * Waits for the runner to take the call the edge handed over and to follow it at the engine (the
 * sideband). It holds the call first, then binds the call's engine and warms the organization's
 * knowledge before it follows, so a turn said before then would reach nobody.
 */
async function followed(callId: CallId, engineCallId: string, copy: CallRunner = runner): Promise<void> {
  await eventually(
    'the runner to take the call',
    () => copy.held,
    (held) => held.includes(callId),
  );
  await eventually(
    'the runner to follow the call at the engine',
    () => fakes().engine.call(engineCallId)?.followers,
    (followers) => followers === 1,
  );
}

/** A runner's intervals, run once: what it read is handled, then its timers run. */
async function runnerStep(copy: CallRunner = runner): Promise<void> {
  await copy.poll();
  await copy.tick();
}

/**
 * Lets the agent finish speaking, so the runner carries out the hang-up the agent asked for (10.3
 * endCall). `who` is a caller of the call's organization.
 */
async function hangUpAsAsked(
  callId: string,
  copy: CallRunner = runner,
  who: keyof typeof CALLERS = 'a',
): Promise<void> {
  await eventually(
    'the call to end',
    async () => {
      await copy.poll();
      await pause(RUNNER_TIMINGS.agentQuietMs + 10);
      await copy.tick();
      return (await api(who, 'GET', `/v1/calls/${callId}`)).body as { status: string };
    },
    (call) => call.status === 'ended',
  );
}

/** A call's turns as /v1/calls/{id} gives them: speaker and text, in order. */
function turnsOf(detail: { turns: Array<{ speaker: string; text: string }> }): string[][] {
  return detail.turns.map((turn) => [turn.speaker, turn.text]);
}

/** Who holds a call of the first organization now, and at which epoch (9.3; calls.state, while the call is up). */
async function leaseOf(callId: CallId): Promise<{ holder: string | null; epoch: number } | undefined> {
  const row = await withOrg(database.db, ORG_A, (tx) =>
    inModule(tx, 'calls', (trx) =>
      trx.selectFrom('calls.state').select(['holder', 'epoch']).where('call_id', '=', callId).executeTakeFirst(),
    ),
  );
  return row === undefined ? undefined : { holder: row.holder, epoch: Number(row.epoch) };
}

// A knowledge document ----------------------------------------------------------------------------

/** The scanned-page PDF (fixtures/scanned-page.pdf): page 1 has a text layer; page 2 is only an image of text. */
const SCANNED_PAGE_PDF = new Uint8Array(
  readFileSync(join(findRepoRoot(), 'apps/server/test/fixtures/scanned-page.pdf')),
);

/** A document's text as GET /v1/knowledge/documents/{id}/text gives it: plain text, not JSON. */
async function documentText(documentId: string): Promise<string> {
  const res = await fetchEdge(
    new Request(`${EDGE}/v1/knowledge/documents/${documentId}/text`, { headers: { authorization: 'Bearer a' } }),
  );
  const text = await res.text();
  if (res.status !== 200) throw new Error(`the text answered ${res.status}: ${text}`);
  return text;
}

/** The IDs of a first-organization document's chunks, read as that organization. */
async function chunksOf(documentId: string): Promise<string[]> {
  const { rows } = await withOrg(database.db, ORG_A, (tx) =>
    inModule(tx, 'knowledge', (trx) =>
      sql<{ id: string }>`select id from knowledge.chunks where doc_id = ${documentId} order by id`.execute(trx),
    ),
  );
  return rows.map((row) => row.id);
}

/** How many vectors those chunks have, in every generation, read as the first organization. */
async function vectorsOf(chunkIds: string[]): Promise<number> {
  if (chunkIds.length === 0) return 0;
  const { rows } = await withOrg(database.db, ORG_A, (tx) =>
    inModule(tx, 'knowledge', (trx) =>
      sql<{ n: string }>`select count(*) as n from knowledge.vectors where chunk_id in (${sql.join(chunkIds)})`.execute(
        trx,
      ),
    ),
  );
  return Number(rows[0]?.n ?? 0);
}

/** The keys under a folder of the files' bucket. */
function filesUnder(folder: string): string[] {
  return fakes()
    .storage.keys()
    .filter((key) => key.startsWith(folder));
}

// Setting up an organization ----------------------------------------------------------------------

/** The operator's trunk's name in this environment (`VOICE_PLATFORM_TRUNK_NAME`). */
const PLATFORM_TRUNK = 'voice-check';

/**
 * The operator's own trunk at the carrier, with its row (org_id null), made by the runner's
 * `server.platform_trunk` pass as on a new environment whose `VOICE_PLATFORM_TRUNK_NAME` is
 * `voice-check` (platform-trunk.ts; QUESTIONS.md Q12), pointed at the operator's OpenAI project.
 * Numbers on the operator's accounts go on it (org-api `chooseTrunk`). Its disaster recovery URL is the
 * safety net's to set (W1-SAFE), so the pass leaves it alone.
 */
async function preparePlatformTrunk(): Promise<void> {
  const { carrier, engine } = fakes();
  const openai = await edge.services.domains.credentials?.byId('env:openai');
  if (openai === undefined || openai === null) throw new Error("the operator's OpenAI credential is missing");
  const pass = await keepPlatformTrunks(runnerSide.services, PLATFORM_TRUNK);
  expect(pass.problems).toEqual([]);
  expect(pass.made).toEqual(['twilio']);
  const trunk = carrier.trunks.find((candidate) => candidate.name === PLATFORM_TRUNK);
  expect(trunk?.account).toBe('env:twilio');
  expect(trunk?.origination).toEqual([{ uri: await engine.sipUri(openai), priority: 0 }]);
  const rows = await withPlatform(database.db, (tx) =>
    inModule(tx, 'core', (trx) => trx.selectFrom('core.trunks').selectAll().where('org_id', 'is', null).execute()),
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ name: PLATFORM_TRUNK, carrier: 'twilio', credential_id: 'env:twilio' });
  expect(rows[0]?.carrier_trunk_id).toBe(trunk?.carrierTrunkId);
  // A second pass finds it as it should be and asks the carrier nothing.
  const ensures = carrier.requests().filter((request) => request.method === 'ensureTrunk').length;
  expect((await keepPlatformTrunks(runnerSide.services, PLATFORM_TRUNK)).unchanged).toEqual(['twilio']);
  expect(carrier.requests().filter((request) => request.method === 'ensureTrunk')).toHaveLength(ensures);
}

/**
 * An organization as Check 1 needs it: Voice enabled (the kit's organization, as the kit sync makes
 * it), a managed plan with these voice minutes and no other credits, an agent, a bookable service open
 * every day from 9 to 5, and a number bought for the agent in this area code (the fake carrier sells
 * two in each). Answers the number.
 */
async function setUpOrg(
  who: 'a' | 'b' | 'c',
  orgId: string,
  name: string,
  voiceMinutes: number,
  areaCode = '514',
): Promise<E164> {
  await database.seedOrg(orgId, { name, timezone: 'America/Toronto', locale: 'en-CA' });
  expectStatus(
    await api('operator', 'PUT', `/v1/ops/billing/accounts/${orgId}/managed`, {
      allowances: { voice_minutes: voiceMinutes, text_segments: 0, transfers: 0, phone_numbers: 1 },
    }),
    200,
  );
  const agent = await api(who, 'POST', '/v1/agents', {
    name: 'Front desk',
    languages: ['en-CA'],
    voices: { 'gpt-live': 'marin' },
    greeting: { text: `Thanks for calling ${name}.` },
  });
  expectStatus(agent, 201);
  const service = await api(who, 'POST', '/v1/services', { name: 'Cleaning', duration_minutes: 30, booking: 'book' });
  expectStatus(service, 201);
  for (const day of WEEK) {
    expectStatus(await api(who, 'POST', '/v1/availability-rules', { day, starts: '09:00', ends: '17:00' }), 201);
  }
  const offered = await api(who, 'GET', `/v1/numbers/available?country=CA&area_code=${areaCode}`);
  expectStatus(offered, 200);
  const phone = (offered.body as { items: Array<{ phone: E164 }> }).items[0]?.phone;
  if (phone === undefined) throw new Error('the carrier offers no number');
  expectStatus(await api(who, 'POST', '/v1/numbers', { phone, agent_id: agent.body.id }), 201);
  return phone;
}

/** How many of an organization's chunks have their vector, the embedding job's work, read as that organization. */
async function embeddedChunks(orgId: string): Promise<number> {
  const { rows } = await withOrg(database.db, orgId, (tx) =>
    inModule(tx, 'knowledge', (trx) =>
      sql<{ n: string }>`select count(*) as n from knowledge.vectors where embedding is not null`.execute(trx),
    ),
  );
  return Number(rows[0]?.n ?? 0);
}

/** The credential each embedding of this text carried at the vendor, oldest first, failed ones included. */
function embeddingsOf(text: string): Array<CredentialRef | null> {
  const { embedder } = fakes();
  // The fake logs each `embed` with its credential right after it records its texts.
  const embeds = embedder.vendorRequests.filter((request) => request.method === 'embed');
  return embedder.calls.flatMap((call, i) => (call.texts.includes(text) ? [embeds[i]?.credential ?? null] : []));
}

/** How many times the vendor was asked to check this credential, at this version (7.5 "Validation"). */
function checksOf(credential: CredentialRef): number {
  return fakes()
    .engine.requests()
    .filter(
      (request) =>
        request.method === 'check' &&
        request.credential.id === credential.id &&
        request.credential.version === credential.version,
    ).length;
}

/** Today in Toronto, as the agent's instructions give it to the model. */
function torontoToday(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto' }).format(new Date());
}

// The check ---------------------------------------------------------------------------------------

let numberA: E164;
let numberB: E164;

describe('Check 1 on fakes: inbound calls through the assembled server', () => {
  beforeAll(async () => {
    await database.ready();
    for (const [name, value] of Object.entries(placeholders)) {
      if (name !== 'DATABASE_URL' && process.env[name] === undefined) setEnv(name, value);
    }
    setEnv('VOICE_PUBLIC_ORIGIN', EDGE);
    // Organization keys are wrapped by the local wrapper instead of AWS KMS, with a made-up key built
    // here (the image's NODE_ENV=production refuses it anywhere else).
    setEnv('CREDENTIALS_KEY_WRAPPER', 'local');
    setEnv(
      'CREDENTIALS_LOCAL_KEY',
      btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, i) => (i * 29 + 11) & 0xff))),
    );
    edge = await compose('edge');
    runnerSide = await compose('runner');
    const routers = (await discoverRouters(servicePackages())).map((found) => found.router);
    const { app } = buildEdgeApp({
      config: { ...serverEnv.read(), ...apiKitEnv.read() },
      routers,
      logger: quiet,
      verifier: {
        verify: async (token) => {
          const known = CALLERS[token];
          if (known === undefined) throw new Error('unknown token');
          return known;
        },
      },
      services: edge.services,
      audit: edge.audit,
      callTokens: edge.callTokens,
    });
    fetchEdge = (request) => app.fetch(request);
    // The runner role's call runner, with its timers off: the test runs its intervals (runnerStep).
    runner = createCallRunner({
      services: runnerSide.services,
      timers: false,
      delegation: false,
      timings: RUNNER_TIMINGS,
    });
    await runner.start();
    await preparePlatformTrunk();
    numberA = await setUpOrg('a', ORG_A, 'Clinique Alpha', 100);
    numberB = await setUpOrg('b', ORG_B, 'Bravo Dental', 0);
  });

  afterAll(async () => {
    // A call a failed test left up is abandoned, as a crashed runner leaves it (drain would wait for it).
    await runner?.stop();
    await runnerSide?.stop();
    await edge?.stop();
    await parser?.drain();
    for (const undo of restore.splice(0).reverse()) undo();
  });

  it(
    'answers a call, follows it, books through the tools, streams the turns and hangs up when asked',
    async () => {
      const stream = await openStream('a');
      try {
        const { status, engineCallId, plan } = await ring(CALLER, numberA);
        expect(status).toBe(200);
        if (plan === null) throw new Error('the engine got no plan');
        const engineCall = fakes().engine.call(engineCallId);
        expect(engineCall?.state).toBe('answered');
        expect(plan.orgId).toBe(ORG_A);
        expect(plan.greeting.text).toBe('Thanks for calling Clinique Alpha.');
        expect(plan.tools.edgeUrl).toBe(EDGE);
        for (const name of ['findOpenings', 'bookAppointment', 'takeMessage', 'recordPreference', 'endCall'] as const) {
          expect(plan.tools.allowedTools).toContain(name);
        }
        const { callId } = plan;

        // The edge handed the call over: a runner takes it and follows it at the engine (the sideband).
        await followed(callId, engineCallId);

        say(engineCallId, 'agent', 'Thanks for calling Clinique Alpha. How can I help?');
        say(engineCallId, 'caller', 'I would like to book a cleaning.');
        await runnerStep();

        // The model asks the tools, over /mcp, for an opening and books the first one.
        const openings = (await tool(plan, 'findOpenings', { service: 'Cleaning', date_from: torontoToday() })) as {
          slots: Array<{ id: string; starts_at: string }>;
        };
        expect(openings.slots.length).toBeGreaterThan(0);
        const slot = openings.slots[0];
        if (slot === undefined) throw new Error('no slot');
        const booking = await tool(plan, 'bookAppointment', {
          service: 'Cleaning',
          slot: slot.id,
          name: 'Sam Tremblay',
          mode: 'book',
        });
        expect(booking.status).toBe('booked');

        say(engineCallId, 'agent', 'You are booked. Anything else?');
        say(engineCallId, 'caller', 'No, thanks. Goodbye.');
        await runnerStep();
        expect(await tool(plan, 'endCall', { reason: 'caller said goodbye' })).toBeDefined();
        await hangUpAsAsked(callId);
        expect(fakes().engine.call(engineCallId)?.hungUp).toBe(true);

        // The call, its turns and the booking, as the Voice UI reads them through /v1.
        const call = (await api('a', 'GET', `/v1/calls/${callId}`)).body;
        expect(call).toMatchObject({ id: callId, direction: 'inbound', status: 'ended', outcome: 'completed' });
        expect(
          (call.turns as Array<{ speaker: string; text: string }>).map((turn) => [turn.speaker, turn.text]),
        ).toEqual([
          ['agent', 'Thanks for calling Clinique Alpha. How can I help?'],
          ['caller', 'I would like to book a cleaning.'],
          ['agent', 'You are booked. Anything else?'],
          ['caller', 'No, thanks. Goodbye.'],
        ]);
        const appointments = (await api('a', 'GET', '/v1/appointments')).body as {
          items: Array<Record<string, unknown>>;
        };
        expect(appointments.items).toHaveLength(1);
        expect(appointments.items[0]).toMatchObject({ id: booking.appointment_id, status: 'booked' });

        // What the Voice UI shows live: the stream carried the call from start to end.
        const streamed = await eventually(
          'call.ended on the stream',
          () => stream.ofCall(callId),
          (events) => events.some((event) => event.type === 'call.ended'),
        );
        const types = streamed.map((event) => event.type);
        expect(types[0]).toBe('call.started');
        expect(types.at(-1)).toBe('call.ended');
        expect(streamed.filter((event) => event.type === 'call.turn').map((event) => event.data.seq)).toEqual([
          0, 1, 2, 3,
        ]);
        // The booking's own event names the appointment, not the call.
        await eventually(
          'appointment.created on the stream',
          () => stream.events.filter((event) => event.type === 'appointment.created').map((event) => event.data),
          (booked) => booked.length > 0,
        );
        expect(
          stream.events.filter((event) => event.type === 'appointment.created').map((event) => event.data),
        ).toEqual([{ appointment_id: booking.appointment_id, status: 'booked' }]);

        // After the call (IN-8): the recording is kept and the summary written, by the runner's jobs.
        const done = await eventually(
          'the recording and the summary',
          async () => (await api('a', 'GET', `/v1/calls/${callId}`)).body as Record<string, unknown>,
          (detail) => detail.summary !== null && detail.recording !== null,
          30_000,
        );
        expect(typeof done.summary).toBe('string');
      } finally {
        await stream.close();
      }
    },
    CALL_TEST,
  );

  it(
    'holds a callback the caller asks for, for the staff, and puts "stop calling me" on the do-not-call list',
    async () => {
      const { status, engineCallId, plan } = await ring(SECOND_CALLER, numberA);
      expect(status).toBe(200);
      if (plan === null) throw new Error('the engine got no plan');
      await followed(plan.callId, engineCallId);
      say(engineCallId, 'caller', 'Can someone call me back about my bill? And stop calling me with offers.');
      await runnerStep();

      // No call is dialled in Wave 1: the callback is held for the staff (briefs Q38), and said so.
      const message = await tool(plan, 'takeMessage', {
        name: 'Alex Roy',
        body: 'Wants a call back about the bill.',
        wants_callback: true,
      });
      expect(message.callback).toBe('staff_will_call');
      const task = await api('a', 'GET', `/v1/call-tasks/${String(message.callback_task_id)}`);
      expectStatus(task, 200);
      expect(task.body).toMatchObject({ purpose: 'callback', phone: SECOND_CALLER, status: 'held' });

      const preference = await tool(plan, 'recordPreference', {
        channel: 'voice',
        purpose: 'any',
        status: 'withdrawn',
        wording: 'Agent: Shall we stop calling you? Caller: Yes, stop calling me.',
      });
      expect(typeof preference.consent_id).toBe('string');
      const listed = await api('a', 'GET', `/v1/do-not-call?phone=${encodeURIComponent(SECOND_CALLER)}`);
      expectStatus(listed, 200);
      expect(listed.body).toMatchObject({ listed: true });

      expect(await tool(plan, 'endCall', { reason: 'message taken' })).toBeDefined();
      await hangUpAsAsked(plan.callId);
    },
    CALL_TEST,
  );

  it(
    'refuses a call with 503 when the organization is out of minutes, so the carrier sends it to the safety net',
    async () => {
      const before = fakes().engine.calls.length;
      const { status, engineCallId, plan } = await ring(CALLER, numberB);
      // The engine's webhook is answered; the call itself is refused at the engine with 503 (IN-7), and
      // the carrier then sends it to the trunk's disaster recovery URL, the safety net (13.1).
      expect(status).toBe(200);
      expect(plan).toBeNull();
      expect(fakes().engine.calls).toHaveLength(before + 1);
      expect(fakes().engine.rejectedWith(engineCallId)).toBe(503);
      // The refusal leaves an ended call, never answered, which no runner takes.
      const calls = await withOrg(database.db, ORG_B, (tx) =>
        inModule(tx, 'calls', (trx) =>
          trx.selectFrom('calls.calls').select(['id', 'status', 'outcome', 'answered_at']).execute(),
        ),
      );
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ status: 'ended', outcome: 'out_of_minutes', answered_at: null });
      expect(await runner.sweep()).toBe(0);
      expect(runner.held).not.toContain(calls[0]?.id);
    },
    CALL_TEST,
  );

  it(
    "reads a document with a scanned page, finds it in a call's search, and deletes it from every store",
    async () => {
      const stream = await openStream('a');
      try {
        // The Voice UI's upload (7.7): a signed PUT straight to storage, the upload completed, then
        // the document made from it.
        const target = await api('a', 'POST', '/v1/uploads', {
          kind: 'knowledge_document',
          file_name: 'before-your-visit.pdf',
          content_type: 'application/pdf',
          size_bytes: SCANNED_PAGE_PDF.byteLength,
        });
        expectStatus(target, 201);
        const uploadId = target.body.upload.id as UploadId;
        const put = await fakes().storage.uploadThroughSignedUrl(
          target.body.put_url,
          SCANNED_PAGE_PDF,
          'application/pdf',
        );
        expect(put.status).toBe(200);
        expectStatus(await api('a', 'POST', `/v1/uploads/${uploadId}/complete`), 200);
        const created = await api('a', 'POST', '/v1/knowledge/documents', {
          upload_id: uploadId,
          title: 'Before your visit',
        });
        expectStatus(created, 201);
        expect(created.body).toMatchObject({ upload_id: uploadId, status: 'queued' });
        const documentId = created.body.id as string;

        // The runner's jobs process it: the parser reads page 1's text layer and finds none on page
        // 2, which its OCR then reads; the chunks are embedded and saved in the search index.
        const ready = await eventually(
          'the document to be processed',
          async () => (await api('a', 'GET', `/v1/knowledge/documents/${documentId}`)).body,
          (document) => document.status === 'ready' || document.status === 'failed',
          90_000,
        );
        expect(ready).toMatchObject({ status: 'ready', stage: null, error: null, counts: { pages: 2, ocr_pages: 1 } });
        const text = await documentText(documentId);
        expect(text).toContain('Bring your health card to every appointment.');
        expect(text).toContain('Free parking behind the clinic');
        const chunkIds = await chunksOf(documentId);
        expect(chunkIds).toHaveLength(ready.counts.chunks);
        const vectors = await vectorsOf(chunkIds);
        expect(vectors).toBeGreaterThanOrEqual(chunkIds.length);
        const found = await api('a', 'POST', '/v1/knowledge/search', {
          query: 'Is there free parking behind the clinic?',
        });
        expectStatus(found, 200);
        expect(found.body.results[0]).toMatchObject({ document_id: documentId, page: 2 });
        expect(found.body.results[0].text).toContain('Free parking behind the clinic');

        // What the Voice UI shows live: the document queued, processing, then ready.
        await eventually(
          'knowledge_document.ready on the stream',
          () => stream.ofDocument(documentId).map((event) => event.type),
          (types) => types.includes('knowledge_document.ready'),
        );
        const processed = stream.ofDocument(documentId);
        expect(processed[0]?.type).toBe('knowledge_document.created');
        expect(processed.at(-1)?.type).toBe('knowledge_document.ready');
        expect(
          processed.filter((event) => event.type === 'knowledge_document.progress').map((event) => event.data.stage),
        ).toContain('extracting');

        // A caller asks; the model searches the organization's knowledge over /mcp and finds the
        // scanned page's answer.
        const { status, engineCallId, plan } = await ring(CALLER, numberA);
        expect(status).toBe(200);
        if (plan === null) throw new Error('the engine got no plan');
        expect(plan.tools.allowedTools).toContain('searchKnowledge');
        await followed(plan.callId, engineCallId);
        say(engineCallId, 'agent', 'Thanks for calling Clinique Alpha. How can I help?');
        say(engineCallId, 'caller', 'Is there somewhere to park at the clinic?');
        await runnerStep();
        const searched = (await tool(plan, 'searchKnowledge', {
          query: 'Is there free parking behind the clinic?',
        })) as {
          passages: Array<{ text: string; kind: string; document_id: string | null }>;
        };
        const passage = searched.passages.find((candidate) => candidate.kind === 'document');
        expect(passage?.document_id).toBe(documentId);
        expect(passage?.text).toContain('Free parking behind the clinic');
        say(engineCallId, 'agent', 'Yes, there is free parking behind the clinic.');
        say(engineCallId, 'caller', 'Great, thanks. Goodbye.');
        await runnerStep();
        expect(await tool(plan, 'endCall', { reason: 'caller said goodbye' })).toBeDefined();
        await hangUpAsAsked(plan.callId);

        // The deletion (7.7 "Deletion"): accepted at once, then each store emptied and checked by the
        // runner's job, and the record verified.
        const folder = uploadFolder(ORG_A, uploadId);
        const files = filesUnder(folder);
        expect(files).toContain(`${folder}original`);
        const deletion = await api('a', 'DELETE', `/v1/knowledge/documents/${documentId}`);
        expectStatus(deletion, 202);
        const deletionId = deletion.body.deletion_id as string;
        const record = await eventually(
          'the deletion to be verified',
          async () => (await api('a', 'GET', `/v1/deletions/${deletionId}`)).body,
          (answer) => answer.status === 'verified' || answer.status === 'failed',
          60_000,
        );
        expect(record).toMatchObject({
          id: deletionId,
          org_id: ORG_A,
          subject: 'knowledge_document',
          subject_id: documentId,
          status: 'verified',
        });
        expect(record.verified_at).not.toBeNull();
        const stores = record.stores as Array<{
          store: string;
          adapter: string;
          counts: Record<string, number>;
          verified_at: string | null;
        }>;
        expect(stores.filter((store) => store.verified_at === null)).toEqual([]);
        expect(stores.find((store) => store.store === 'database')).toMatchObject({
          adapter: 'postgres',
          counts: { kb_chunks: chunkIds.length, kb_vectors: vectors },
        });
        expect(stores.find((store) => store.store === 'object_storage')).toMatchObject({
          adapter: 'r2',
          counts: { objects: files.length },
        });

        // Each store checked again from outside: nothing of the document is left.
        expect(await chunksOf(documentId)).toEqual([]);
        expect(await vectorsOf(chunkIds)).toBe(0);
        expect(filesUnder(folder)).toEqual([]);
        expect((await api('a', 'GET', `/v1/knowledge/documents/${documentId}`)).status).toBe(404);
        const after = await api('a', 'POST', '/v1/knowledge/search', {
          query: 'Is there free parking behind the clinic?',
        });
        expectStatus(after, 200);
        expect(
          (after.body.results as Array<{ document_id: string }>).filter((result) => result.document_id === documentId),
        ).toEqual([]);

        // The deletion log, outside the database, which a restore replays: the record running at
        // first, verified last, IDs only.
        const logged = deletionLogBucket
          .keys()
          .filter((key) => key.includes(`.${deletionId}.`))
          .sort();
        expect(logged[0]?.endsWith('.running.json')).toBe(true);
        const last = logged.at(-1);
        if (last === undefined) throw new Error('the deletion was not logged');
        expect(last.endsWith('.verified.json')).toBe(true);
        const entry = JSON.parse(new TextDecoder().decode(deletionLogBucket.bytesOf(last) ?? new Uint8Array())) as {
          record: Record<string, unknown>;
        };
        expect(entry.record).toEqual(record);

        // And the stream: the deletion accepted, then done.
        const gone = await eventually(
          'knowledge_document.deleted on the stream',
          () => stream.ofDocument(documentId),
          (events) => events.some((event) => event.type === 'knowledge_document.deleted'),
        );
        expect(gone.find((event) => event.type === 'knowledge_document.updated')?.data.status).toBe('deleting');
        expect(gone.at(-1)).toMatchObject({
          type: 'knowledge_document.deleted',
          data: { document_id: documentId, deletion_id: deletionId },
        });
      } finally {
        await stream.close();
      }
    },
    DOCUMENT_TEST,
  );

  it(
    "moves an organization's work to the operator's key when the vendor refuses its own, and back once a re-check passes",
    async () => {
      // An organization whose number went on the operator's trunk before it had a key of its own. Its
      // service is searchable by keyword at once, and the runner's job embeds it on the operator's key.
      const numberC = await setUpOrg('c', ORG_C, 'Charlie Optometry', 100, '416');
      await eventually(
        'the service to be embedded',
        () => embeddedChunks(ORG_C),
        (count) => count > 0,
      );
      const { engine, embedder, textModel } = fakes();

      // The owner saves its own OpenAI key: unverified until the project's webhook secret is pasted, whose
      // URL holds the route token the first save shows (7.5 "Webhooks"). Then the vendor checks it.
      const key = { api_key: 'placeholder-org-c-openai-key-not-real', project_id: 'proj_placeholderorgc' };
      const first = await api('c', 'PUT', '/v1/credentials/openai', key);
      expectStatus(first, 200);
      expect(first.body).toMatchObject({ source: 'org', status: 'unverified', public: { webhook_secret: 'missing' } });
      const routeToken = first.body.public.route_token as string;
      const saved = await api('c', 'PUT', '/v1/credentials/openai', {
        ...key,
        webhook_secret: 'whsec_placeholderorgcwebhook',
      });
      expectStatus(saved, 200);
      expect(saved.body).toMatchObject({
        source: 'org',
        status: 'valid',
        secret_last4: 'real',
        public: { project_id: 'proj_placeholderorgc', route_token: routeToken, webhook_secret: 'set' },
      });
      expect(JSON.stringify(saved.body)).not.toContain('placeholderorgcwebhook');
      const own = await edge.services.domains.credentials?.credentialFor(ORG_C, 'openai');
      if (own === undefined || own.source !== 'org') throw new Error("the organization's own key isn't in use");
      expect(checksOf(own)).toBe(1);
      // The runner's process uses it too: it hears of the save by NOTIFY, sooner than its 30 s cache
      // would let it see it (7.5 "Cache").
      await eventually(
        "the runner's process to use the organization's key",
        async () => (await runnerSide.services.domains.credentials?.credentialFor(ORG_C, 'openai'))?.id,
        (id) => id === own.id,
      );

      // The vendor stops accepting it (a revoked key): every OpenAI request that carries it is refused.
      engine.refuseCredential(own);
      embedder.refuseCredential(own);
      textModel.refuseCredential(own);

      const stream = await openStream('c');
      const opsStream = await openStream('operator', '/v1/ops/events/stream');
      try {
        const { status, engineCallId, plan } = await ring(FOURTH_CALLER, numberC);
        expect(status).toBe(200);
        if (plan === null) throw new Error('the engine got no plan');
        expect(plan.orgId).toBe(ORG_C);
        await followed(plan.callId, engineCallId);
        say(engineCallId, 'agent', 'Thanks for calling Charlie Optometry. How can I help?');
        say(engineCallId, 'caller', 'How long does a cleaning take at Charlie Optometry?');
        await runnerStep();

        // The first search asks the vendor with the organization's key, which it refuses: the search
        // still answers, by keyword alone (knowledge Q20), and the key is marked invalid at once.
        const refusedQuery = 'cleaning';
        const firstSearch = (await tool(plan, 'searchKnowledge', { query: refusedQuery })) as {
          passages: Array<{ text: string; kind: string }>;
        };
        expect(firstSearch.passages.find((passage) => passage.kind === 'service')?.text).toContain('Cleaning');
        expect(embeddingsOf(refusedQuery)).toEqual([{ id: own.id, version: own.version }]);
        const listed = await api('c', 'GET', '/v1/credentials');
        expect(
          (listed.body.items as Array<Record<string, unknown>>).find((item) => item.vendor === 'openai'),
        ).toMatchObject({ source: 'org', status: 'invalid' });

        // The owners and the operator are told: credential.invalid on the organization's stream and on
        // the operator's, and the key in the operator's list of invalid keys.
        const invalid = { credential_id: own.id, vendor: 'openai' };
        for (const [who, events] of [
          ['the organization', stream],
          ['the operator', opsStream],
        ] as const) {
          const told = await eventually(
            `credential.invalid on ${who}'s stream`,
            () => events.events.filter((event) => event.type === 'credential.invalid'),
            (found) => found.some((event) => event.data.credential_id === own.id),
          );
          expect(told.filter((event) => event.data.credential_id === own.id).map((event) => event.data)).toEqual([
            invalid,
          ]);
        }
        const ops = await api('operator', 'GET', '/v1/ops/credentials?status=invalid');
        expectStatus(ops, 200);
        expect((ops.body.items as Array<Record<string, unknown>>).find((item) => item.id === own.id)).toMatchObject({
          org_id: ORG_C,
          vendor: 'openai',
          status: 'invalid',
        });

        // The re-check at once after a failure (7.5 "Validation") is refused too, so the key stays invalid.
        await eventually(
          'the re-check after the refusal',
          () => checksOf(own),
          (checks) => checks >= 2,
        );
        const rechecked = await api('c', 'GET', '/v1/credentials');
        expect(
          (rechecked.body.items as Array<Record<string, unknown>>).find((item) => item.vendor === 'openai'),
        ).toMatchObject({ source: 'org', status: 'invalid' });

        // New work moves to the operator's key, in this call and in the runner's process, which hears of
        // the change by NOTIFY again.
        const nextQuery = 'cleaning minutes';
        const secondSearch = (await tool(plan, 'searchKnowledge', { query: nextQuery })) as {
          passages: Array<{ text: string; kind: string }>;
        };
        expect(secondSearch.passages.find((passage) => passage.kind === 'service')?.text).toContain('Cleaning');
        expect(embeddingsOf(nextQuery)).toEqual([{ id: 'env:openai', version: 1 }]);
        await eventually(
          "the runner's process to use the operator's key",
          async () => (await runnerSide.services.domains.credentials?.credentialFor(ORG_C, 'openai'))?.source,
          (source) => source === 'default',
        );

        say(engineCallId, 'agent', 'A cleaning takes 30 minutes. We are open every day.');
        say(engineCallId, 'caller', 'Thank you, that is all.');
        await runnerStep();
        expect(await tool(plan, 'endCall', { reason: 'caller said goodbye' })).toBeDefined();
        await hangUpAsAsked(plan.callId, runner, 'c');

        // The summary is written on the operator's key: the refused key carried no request after its refusal.
        await eventually(
          'the summary',
          async () => (await api('c', 'GET', `/v1/calls/${plan.callId}`)).body as Record<string, unknown>,
          (detail) => typeof detail.summary === 'string',
          30_000,
        );
        const summaries = textModel.vendorRequests.filter(
          (made) => made.request?.purpose === 'call.summary' && made.request.prompt.includes('Charlie Optometry'),
        );
        expect(summaries.map((made) => made.credential)).toEqual([{ id: 'env:openai', version: 1 }]);
        expect(textModel.vendorRequests.some((made) => made.credential?.id === own.id)).toBe(false);
        expect(
          embedder.vendorRequests.filter((made) => made.credential?.id === own.id).map((made) => made.method),
        ).toEqual(['embed']);
      } finally {
        await stream.close();
        await opsStream.close();
      }

      // The owner sets the project right; once the vendor accepts the key again, a re-check makes it
      // valid, and the organization's new work runs on its own key again (7.5 "On failure").
      engine.acceptCredential(own);
      embedder.acceptCredential(own);
      textModel.acceptCredential(own);
      const verified = await api('c', 'POST', '/v1/credentials/openai/verify');
      expectStatus(verified, 200);
      expect(verified.body).toMatchObject({ source: 'org', status: 'valid' });
      const backQuery = 'minutes for a cleaning';
      expectStatus(await api('c', 'POST', '/v1/knowledge/search', { query: backQuery }), 200);
      expect(embeddingsOf(backQuery)).toEqual([{ id: own.id, version: own.version }]);
    },
    CALL_TEST,
  );

  it(
    'lets another runner copy take over a call when the copy following it is killed, and the call goes on',
    async () => {
      // From here on only the copies each test starts take its calls: the first copy drains.
      void runner.drain();
      const timings = { ...RUNNER_TIMINGS, leaseMs: TAKEOVER_LEASE_MS };
      const killed = await runnerCopy(timings);
      const survivor = await runnerCopy(timings);
      try {
        await killed.runner.start();
        const { status, engineCallId, plan } = await ring(CALLER, numberA);
        expect(status).toBe(200);
        if (plan === null) throw new Error('the engine got no plan');
        const { callId } = plan;
        await followed(callId, engineCallId, killed.runner);
        say(engineCallId, 'agent', 'Thanks for calling Clinique Alpha. How can I help?');
        say(engineCallId, 'caller', 'Are you open on Saturday?');
        await runnerStep(killed.runner);
        const before = await leaseOf(callId);
        if (before === undefined) throw new Error('the call has no lease');
        expect(before.holder).toBe(killed.runner.holder);

        // Killed mid-call: the copy writes nothing more and its process's connections close. The
        // engine loses its follower; the call stays up.
        await shutDown(killed);
        expect(fakes().engine.call(engineCallId)).toMatchObject({ state: 'answered', followers: 0 });

        // Another copy takes the call once its lease lapses (9.3), under the next epoch, so the killed
        // copy could write nothing more if it woke up, and follows it again at the engine.
        await survivor.runner.start();
        await eventually(
          'another copy to take the call once its lease lapsed',
          async () => {
            await survivor.runner.sweep();
            return survivor.runner.held;
          },
          (held) => held.includes(callId),
        );
        expect(await leaseOf(callId)).toEqual({ holder: survivor.runner.holder, epoch: before.epoch + 1 });
        await followed(callId, engineCallId, survivor.runner);

        // The call goes on: the copy that took it records the next turns and hangs up when asked.
        say(engineCallId, 'agent', 'Yes, from 9 to 5.');
        say(engineCallId, 'caller', 'Thanks. Goodbye.');
        await runnerStep(survivor.runner);
        expect(await tool(plan, 'endCall', { reason: 'caller said goodbye' })).toBeDefined();
        await hangUpAsAsked(callId, survivor.runner);
        expect(fakes().engine.call(engineCallId)?.hungUp).toBe(true);

        // One call, its turns in order across both copies.
        const call = (await api('a', 'GET', `/v1/calls/${callId}`)).body;
        expect(call).toMatchObject({ id: callId, status: 'ended', outcome: 'completed' });
        expect(turnsOf(call)).toEqual([
          ['agent', 'Thanks for calling Clinique Alpha. How can I help?'],
          ['caller', 'Are you open on Saturday?'],
          ['agent', 'Yes, from 9 to 5.'],
          ['caller', 'Thanks. Goodbye.'],
        ]);
      } finally {
        await shutDown(killed);
        await shutDown(survivor);
      }
    },
    CALL_TEST,
  );

  it(
    'keeps a call on the copy a deploy drains, to its end, while the new copy takes the next call',
    async () => {
      void runner.drain();
      const old = await runnerCopy();
      const next = await runnerCopy();
      try {
        await old.runner.start();
        const { engineCallId: firstEngineCallId, plan: firstPlan } = await ring(CALLER, numberA);
        if (firstPlan === null) throw new Error('the engine got no plan');
        await followed(firstPlan.callId, firstEngineCallId, old.runner);
        say(firstEngineCallId, 'agent', 'Thanks for calling Clinique Alpha. How can I help?');
        say(firstEngineCallId, 'caller', 'Do you have parking?');
        await runnerStep(old.runner);

        // The deploy (9.3): the old copy gets SIGTERM and drains (main.ts). It keeps the call it holds
        // and takes no new one: a call that rings now talks at the engine until the new deployment's
        // copy takes it, as it starts.
        let drained = false;
        const draining = old.runner.drain().then(() => {
          drained = true;
        });
        const { engineCallId: secondEngineCallId, plan: secondPlan } = await ring(THIRD_CALLER, numberA);
        if (secondPlan === null) throw new Error('the engine got no plan');
        expect(await old.runner.sweep()).toBe(0);
        expect(old.runner.held).toEqual([firstPlan.callId]);
        await next.runner.start();
        await followed(secondPlan.callId, secondEngineCallId, next.runner);

        // The old copy follows its call to the end, as the agent asks; only then is its drain done.
        say(firstEngineCallId, 'agent', 'Yes, behind the building.');
        say(firstEngineCallId, 'caller', 'Great. Goodbye.');
        await runnerStep(old.runner);
        expect(drained).toBe(false);
        expect(await tool(firstPlan, 'endCall', { reason: 'caller said goodbye' })).toBeDefined();
        await hangUpAsAsked(firstPlan.callId, old.runner);
        await eventually(
          'the drain to finish',
          () => drained,
          (done) => done,
        );
        await draining;
        expect(old.runner.held).toEqual([]);
        // Then main.ts stops the copy and closes the old process.
        await shutDown(old);
        const first = (await api('a', 'GET', `/v1/calls/${firstPlan.callId}`)).body;
        expect(first).toMatchObject({ status: 'ended', outcome: 'completed' });
        expect(turnsOf(first)).toEqual([
          ['agent', 'Thanks for calling Clinique Alpha. How can I help?'],
          ['caller', 'Do you have parking?'],
          ['agent', 'Yes, behind the building.'],
          ['caller', 'Great. Goodbye.'],
        ]);

        // The new copy carries its own call on to its end.
        say(secondEngineCallId, 'agent', 'Thanks for calling Clinique Alpha. How can I help?');
        say(secondEngineCallId, 'caller', 'Sorry, wrong number. Goodbye.');
        await runnerStep(next.runner);
        expect(await tool(secondPlan, 'endCall', { reason: 'wrong number' })).toBeDefined();
        await hangUpAsAsked(secondPlan.callId, next.runner);
        expect((await api('a', 'GET', `/v1/calls/${secondPlan.callId}`)).body).toMatchObject({
          status: 'ended',
          outcome: 'completed',
        });
      } finally {
        await shutDown(old);
        await shutDown(next);
      }
    },
    CALL_TEST,
  );
});
