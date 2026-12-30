// The assembled edge with Claude's connectors, as main.ts serves them, for connector.test.ts: the real
// services over the test database, the real token checks, and the contracts' fakes for every vendor.
// The kit is a stand-in that signs tokens and exchanges them as the kit does (contracts
// `spec/kit-token.json` rules 9 and 10; the kit's own tests cover its side).

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPostgresSearchIndex } from '@devresponse/voice-adapter-search-postgres';
import { env as apiKitEnv } from '@devresponse/voice-api-kit';
import { setChatRuntime } from '@devresponse/voice-chat';
import { type ConnectorOptions, createConnector } from '@devresponse/voice-connector';
import {
  KIT_TOKEN_AUDIENCE,
  OPERATOR_PERMISSIONS,
  VOICE_PERMISSIONS,
  type VoicePermission,
} from '@devresponse/voice-contracts';
import {
  FakeBillingProvider,
  FakeBlobStore,
  FakeCarrier,
  FakeChatChannel,
  FakeChatModel,
  FakeEmbedder,
  FakeMailer,
  FakeTextModel,
  FakeVoiceEngine,
} from '@devresponse/voice-contracts/fakes';
import { createLogger, findRepoRoot, type Logger } from '@devresponse/voice-core';
import { inModule, withOrg } from '@devresponse/voice-db';
import type { AdapterFactories } from '@devresponse/voice-jobs';
import { createLocalDocumentExtractor, createParserApp } from '@devresponse/voice-parser';
import type { CodedAdaptersOptions } from '../src/adapters.ts';
import { buildEdgeApp } from '../src/app.ts';
import { composeServices } from '../src/compose.ts';
import { withConnector } from '../src/connector.ts';
import { discoverRouters, servicePackages } from '../src/discovery.ts';
import { env as serverEnv } from '../src/env.ts';

export const KIT = 'https://kit.connector.test';
export const VOICE = 'https://voice.connector.test';
export const VOICE_UI = 'https://ui.connector.test';
export const OPERATOR_ORG = 'org_connector_operator';
const CLIENT = { id: 'drc_connector', secret: 'made-up-platform-client-secret' };

export interface Membership {
  id: string;
  name: string;
  permissions: readonly VoicePermission[];
}

/** One person who approved an app, and where they work. */
export interface Person {
  id: string;
  organizations: Membership[];
  /** The app's approval; false once they disconnect it. */
  approved: boolean;
}

type PrivateKey = Parameters<typeof crypto.subtle.sign>[1];
type KeyPair = { publicKey: PrivateKey; privateKey: PrivateKey };

/** The kit's side of the sign-in. */
export class StandInKit {
  readonly people = new Map<string, Person>();
  /** Names of the kit's organizations, by ID. */
  readonly organizations = new Map<string, string>();
  /** How many exchanges were asked for. */
  exchanges = 0;
  /** Answers every exchange with this status instead. */
  failWith: number | null = null;
  readonly #app: KeyPair;
  readonly #voice: KeyPair;

  private constructor(app: KeyPair, voice: KeyPair) {
    this.#app = app;
    this.#voice = voice;
  }

  static async start(): Promise<StandInKit> {
    const pair = () =>
      crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']) as unknown as Promise<KeyPair>;
    return new StandInKit(await pair(), await pair());
  }

  person(organizations: Membership[]): Person {
    const person: Person = { id: `user_${randomUUID()}`, organizations, approved: true };
    this.people.set(person.id, person);
    return person;
  }

  /** The access token Claude holds once the person approved it. */
  appToken(
    person: Person,
    options: { path?: string; scope?: string; lifetime?: number; key?: 'app' | 'voice'; claims?: object } = {},
  ) {
    const now = Math.floor(Date.now() / 1000);
    return this.#sign(
      options.key ?? 'app',
      { typ: 'at+jwt' },
      {
        iss: `${KIT}/api/auth`,
        aud: `${VOICE}${options.path ?? '/mcp/voice'}`,
        sub: person.id,
        client_id: 'https://claude.ai/oauth/client.json',
        scope: options.scope ?? 'voice.read voice.write offline_access',
        iat: now,
        exp: now + (options.lifetime ?? 900),
        ...options.claims,
      },
    );
  }

  /** The Voice token the kit's own sign-in gives the Voice UI. */
  voiceToken(person: Person, orgId: string): Promise<string> {
    const membership = person.organizations.find((one) => one.id === orgId);
    if (membership === undefined) throw new Error(`${person.id} isn't in ${orgId}`);
    return this.#voiceToken(person, membership, 'session:sess_1', membership.permissions.join(' '));
  }

  #voiceToken(person: Person, org: Membership, cid: string, scope: string): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    return this.#sign(
      'voice',
      { typ: 'JWT' },
      {
        iss: KIT,
        aud: KIT_TOKEN_AUDIENCE,
        sub: person.id,
        org: org.id,
        cid,
        scope,
        jti: randomUUID(),
        iat: now,
        exp: now + 900,
      },
    );
  }

  jwks = async (which: 'app' | 'voice'): Promise<{ keys: object[] }> => {
    const pair = which === 'app' ? this.#app : this.#voice;
    const { x } = await crypto.subtle.exportKey('jwk', pair.publicKey);
    const common = { kty: 'OKP', crv: 'Ed25519', x, kid: `${which}-1`, alg: 'EdDSA' };
    // Better Auth's key set leaves `use` out; the kit's own names it.
    return { keys: [which === 'app' ? common : { ...common, use: 'sig' }] };
  };

  fetch = async (input: string, init: RequestInit): Promise<Response> => {
    if (input === `${KIT}/api/auth/jwks`) return Response.json(await this.jwks('app'));
    const org = input.split('/api/v1/organizations/')[1];
    if (org !== undefined) {
      const id = decodeURIComponent(org);
      const member = [...this.people.values()].flatMap((one) => one.organizations).find((one) => one.id === id);
      const name = this.organizations.get(id) ?? member?.name;
      if (name === undefined) return new Response(null, { status: 404 });
      const billing_managers = [...this.people.values()]
        .filter((one) =>
          one.organizations.some((held) => held.id === id && held.permissions.includes('voice.billing.manage')),
        )
        .map((one) => ({ user_id: one.id }));
      return Response.json({
        organization: { id: org, name, status: 'active', owners: [], billing_managers, call_readers: [] },
      });
    }
    const user = input.split('/api/v1/users/')[1];
    if (user !== undefined) {
      const id = decodeURIComponent(user);
      return Response.json({ user: { id, primary_email: `${id}@example.com`, display_name: null } });
    }
    if (input !== `${KIT}/api/v1/auth/token`) return new Response(null, { status: 404 });
    if (new URLSearchParams(String(init.body)).get('grant_type') === 'client_credentials') {
      return Response.json({ access_token: 'made-up-platform-token', token_type: 'Bearer', expires_in: 900 });
    }
    this.exchanges += 1;
    if (this.failWith !== null) {
      return Response.json({ code: 'rate_limited' }, { status: this.failWith, headers: { 'retry-after': '7' } });
    }
    const form = new URLSearchParams(String(init.body));
    const refused = (status: number, body: object) => Response.json(body, { status });
    if (form.get('client_id') !== CLIENT.id || form.get('client_secret') !== CLIENT.secret) {
      return refused(401, { code: 'invalid_client' });
    }
    if (form.get('resource') !== `${VOICE}/v1`) return refused(400, { code: 'invalid_target' });
    const claims = JSON.parse(
      Buffer.from((form.get('subject_token') ?? '').split('.')[1] ?? '', 'base64url').toString(),
    ) as { sub: string; aud: string };
    const person = this.people.get(claims.sub);
    if (person === undefined || !person.approved) return refused(400, { code: 'invalid_grant' });
    const operator = claims.aud.endsWith('/mcp/operator');
    const isOps = (key: string) => (OPERATOR_PERMISSIONS as readonly string[]).includes(key);
    const usable = person.organizations.filter(
      (one) => one.permissions.some((key) => isOps(key) === operator) && (!operator || one.id === OPERATOR_ORG),
    );
    const organizations = usable.map(({ id, name }) => ({ id, name }));
    const asked = form.get('organization_id');
    const chosen =
      asked === null || operator
        ? usable.length === 1
          ? usable[0]
          : undefined
        : usable.find((one) => one.id === asked);
    if (chosen === undefined) {
      return asked === null
        ? refused(400, { code: 'organization_required', organizations })
        : refused(400, { code: 'invalid_grant' });
    }
    const scope = chosen.permissions.filter((key) => operator || !isOps(key)).join(' ');
    const access_token = await this.#voiceToken(person, chosen, `connected_app:approval_${person.id}`, scope);
    return Response.json({
      access_token,
      token_type: 'Bearer',
      expires_in: 900,
      scope,
      organization: { id: chosen.id, name: chosen.name },
      organizations,
    });
  };

  async #sign(which: 'app' | 'voice', header: object, claims: object): Promise<string> {
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const signed = `${part({ alg: 'EdDSA', kid: `${which}-1`, ...header })}.${part(claims)}`;
    const key = (which === 'app' ? this.#app : this.#voice).privateKey;
    const signature = await crypto.subtle.sign({ name: 'Ed25519' }, key, new TextEncoder().encode(signed));
    return `${signed}.${Buffer.from(signature).toString('base64url')}`;
  }
}

export interface ConnectorStack {
  kit: StandInKit;
  fetch: (request: Request) => Response | Promise<Response>;
  storage: FakeBlobStore;
  /** The key of a made-up Telegram bot. */
  telegramKey: string;
  carrier: FakeCarrier;
  /** Every log line written. */
  logs: string[];
  services: ReturnType<typeof composeServices>['services'];
  runner: ReturnType<typeof composeServices>['services'];
  stop(): Promise<void>;
}

/** Starts it. The caller has made the database ready. `origin` is where a real server answers. */
export async function startConnectorStack(
  databaseUrl: string,
  options: { put?: ConnectorOptions['put'] } = {},
): Promise<ConnectorStack> {
  const restore: Array<() => void> = [];
  const setEnv = (name: string, value: string): void => {
    const before = process.env[name];
    process.env[name] = value;
    restore.push(() => {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    });
  };
  const placeholders = JSON.parse(readFileSync(join(findRepoRoot(), 'apps/server/check-env.json'), 'utf8')) as object;
  for (const [name, value] of Object.entries(placeholders)) {
    if (name !== 'DATABASE_URL' && process.env[name] === undefined) setEnv(name, value as string);
  }
  setEnv('KIT_URL', KIT);
  setEnv('KIT_PLATFORM_CLIENT_ID', CLIENT.id);
  setEnv('KIT_PLATFORM_CLIENT_SECRET', CLIENT.secret);
  setEnv('VOICE_PUBLIC_ORIGIN', VOICE);
  setEnv('VOICE_UI_ORIGIN', VOICE_UI);
  setEnv('VOICE_OPERATOR_ORG_ID', OPERATOR_ORG);
  setEnv('CREDENTIALS_KEY_WRAPPER', 'local');
  setEnv(
    'CREDENTIALS_LOCAL_KEY',
    Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 31 + 7) & 0xff)).toString('base64'),
  );

  const kit = await StandInKit.start();
  const logs: string[] = [];
  const logger: Logger = createLogger({ write: (line) => logs.push(String(line)) });
  const now = () => new Date();
  const parser = createParserApp({ logger });
  const storage = new FakeBlobStore({ id: 'r2', now });
  const payments = new FakeBillingProvider({ now });
  let carrier: FakeCarrier | undefined;
  const adapters = (context: CodedAdaptersOptions): AdapterFactories => {
    const { credentials } = context;
    const engine = new FakeVoiceEngine({ engine: 'gpt-live', credentials, now });
    carrier ??= new FakeCarrier({ carrier: 'twilio', credentials, now });
    const numbers = carrier;
    const extractor = createLocalDocumentExtractor({
      url: 'http://parser.connector.test',
      fetch: async (input, init) => parser.app.fetch(new Request(input, init)),
    });
    return {
      'voice.inbound': { 'gpt-live': (bind) => engine.bound(bind) },
      'voice.outbound': { 'gpt-live': (bind) => engine.bound(bind) },
      carrier: { twilio: (bind) => numbers.bound(bind) },
      'carrier.numbers': { twilio: (bind) => numbers.bound(bind) },
      email: { resend: () => new FakeMailer({ id: 'resend' }), second: () => new FakeMailer({ id: 'second' }) },
      'llm.jobs': { openai: (bind) => new FakeTextModel({ id: 'openai', vendor: 'openai', credentials }).bound(bind) },
      'llm.chat': { openai: (bind) => new FakeChatModel({ id: 'openai', vendor: 'openai' }).bound(bind) },
      embeddings: { openai: (bind) => new FakeEmbedder({ id: 'openai', vendor: 'openai', credentials }).bound(bind) },
      'search.index': { postgres: () => createPostgresSearchIndex({ db: context.db }) },
      storage: { r2: () => storage },
      payments: { stripe: () => payments },
      'document.extraction': { local: () => extractor },
    };
  };
  // The services' own reads of the kit (org-api's kit client) take the global fetch.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith(`${KIT}/`)) return kit.fetch(url, init ?? {});
    if (new URL(url).hostname === '127.0.0.1') return realFetch(input, init);
    // Nothing here may reach a real vendor.
    throw new TypeError(`no network in this test: ${new URL(url).hostname}`);
  }) as typeof fetch;
  restore.push(() => {
    globalThis.fetch = realFetch;
  });
  const compose = (role: 'edge' | 'runner') =>
    composeServices({
      role,
      logger,
      version: 'connector-test',
      connectionString: databaseUrl,
      adapters,
      deletionLogStore: new FakeBlobStore({ id: 'r2', now }),
      observability: false,
    });
  const edge = compose('edge');
  const runner = compose('runner');
  await edge.start();
  await runner.start();
  const telegram = new FakeChatChannel({ kind: 'telegram' });
  const telegramKey = 'made-up-bot-key';
  telegram.addAccount(telegramKey, 'maple_dental');
  for (const { services } of [edge, runner]) {
    setChatRuntime(services, { channels: { telegram }, publicOrigin: VOICE });
  }
  const api = buildEdgeApp({
    config: { ...serverEnv.read(), ...apiKitEnv.read() },
    routers: (await discoverRouters(servicePackages())).map((found) => found.router),
    logger,
    services: edge.services,
    audit: edge.audit,
    callTokens: edge.callTokens,
    fetchJwks: () => kit.jwks('voice'),
  });
  const connector = createConnector({
    api,
    logger,
    kitUrl: KIT,
    publicOrigin: VOICE,
    uiOrigin: VOICE_UI,
    clientId: CLIENT.id,
    clientSecret: CLIENT.secret,
    fetch: kit.fetch,
    put:
      options.put ??
      (async (url, init) => {
        const type = new Headers(init.headers).get('content-type') ?? '';
        const { status } = await storage.uploadThroughSignedUrl(url, init.body as Uint8Array, type);
        return new Response(null, { status });
      }),
  });
  return {
    kit,
    fetch: withConnector((request) => api.app.fetch(request), connector),
    storage,
    telegramKey,
    get carrier() {
      if (carrier === undefined) throw new Error('the carrier is made when the edge is composed');
      return carrier;
    },
    logs,
    services: edge.services,
    runner: runner.services,
    async stop() {
      await runner.stop();
      await edge.stop();
      await parser.drain();
      for (const undo of restore.reverse()) undo();
    },
  };
}

// What the tests and the runnable check (connector-try.ts) both start with -------------------------

export const ORG_PERMISSIONS: VoicePermission[] = VOICE_PERMISSIONS.filter(
  (permission) => !(OPERATOR_PERMISSIONS as readonly string[]).includes(permission),
);

/** A request to the API as the Voice UI makes it: with the person's own Voice token from the kit. */
export async function asUi(
  stack: ConnectorStack,
  person: Person,
  orgId: string,
  method: string,
  path: string,
  body?: unknown,
  // biome-ignore lint/suspicious/noExplicitAny: tests read the JSON answers field by field
): Promise<any> {
  const token = await stack.kit.voiceToken(person, orgId);
  const res = await stack.fetch(
    new Request(`${VOICE}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return text === '' ? null : JSON.parse(text);
}

/** A finished call with a transcript and a recording, and the message its caller left. */
export async function seedCall(
  db: Parameters<typeof withOrg>[0],
  orgId: string,
  agentId: string,
  id: string,
  options: { live?: boolean; turns?: readonly [speaker: 'agent' | 'caller', text: string][] } = {},
): Promise<void> {
  const started = new Date(Date.now() - 3_600_000);
  const turns = options.turns ?? [
    ['agent', 'Thanks for calling. How can I help?'],
    ['caller', 'Can somebody call me back about my bill?'],
  ];
  await withOrg(db, orgId, (tx) =>
    inModule(tx, 'calls', async (trx) => {
      await trx
        .insertInto('calls.calls')
        .values({
          id,
          org_id: orgId,
          agent_id: agentId,
          direction: 'inbound',
          from_number: '+15145550122',
          to_number: '+15145550111',
          engine: 'gpt-live',
          carrier: 'twilio',
          status: options.live === true ? 'in_progress' : 'ended',
          started_at: started,
          answered_at: started,
          ...(options.live === true
            ? {}
            : {
                outcome: 'answered',
                ended_at: new Date(started.getTime() + 90_000),
                billed_seconds: 90,
                recording_key: `recordings/${orgId}/${id}.mp3`,
                summary: 'Asked for a call back about a bill.',
              }),
        })
        .execute();
      await trx
        .insertInto('calls.turns')
        .values(
          turns.map(([speaker, text], at) => ({ org_id: orgId, call_id: id, seq: at + 1, speaker, text, at_ms: at })),
        )
        .execute();
      if (options.live === true) return;
      // The message the caller left on the call (modules/calls/messages, calls.callback_requests).
      await trx
        .insertInto('calls.callback_requests')
        .values({
          id: `msg_${id}`,
          org_id: orgId,
          call_id: id,
          from_number: '+15145550122',
          callback_number: '+15145550122',
          body: 'Please call me back about my bill.',
          callback: 'not_requested',
        })
        .execute();
    }),
  );
}

/** A visitor's chat on a widget, as the website's window has it. Answers its ID. */
export async function visitorChat(stack: ConnectorStack, widgetKey: string, text: string): Promise<string> {
  const post = (path: string, body: object, token?: string) =>
    stack.fetch(
      new Request(`${VOICE}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        },
        body: JSON.stringify(body),
      }),
    );
  const session = (await (await post('/chat/v1/sessions', { widget_key: widgetKey })).json()) as {
    conversation_id: string;
    session_token: string;
  };
  const answer = await post(
    '/chat/v1/messages',
    {
      threadId: session.conversation_id,
      runId: 'run_1',
      state: {},
      messages: [{ id: 'm_1', role: 'user', content: text }],
      tools: [],
      context: [],
      forwardedProps: {},
    },
    session.session_token,
  );
  const events = await answer.text();
  if (!answer.ok) throw new Error(`the visitor's message: ${answer.status} ${events}`);
  return session.conversation_id;
}
