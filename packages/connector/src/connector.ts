// The connectors' HTTP side (design 10.11): two MCP servers on Voice's public origin, `/mcp/voice` for
// an organization and `/mcp/operator` for the platform, each an OAuth protected resource (RFC 9728)
// whose authorization server is the kit. An app such as Claude finds the kit from the metadata, the
// person approves it there, and every request then carries the token the kit gave the app.
//
// Nothing is kept between requests but the kit's answers (sign-in.ts), so any edge copy answers any.

import type { ApiApp } from '@devresponse/voice-api-kit';
import { calledTools, serveMcp } from '@devresponse/voice-api-kit';
import {
  CONNECTOR_PATHS,
  CONNECTOR_SCOPES,
  type ConnectorKind,
  KIT_APP_AUTH_PATHS,
} from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import { createConnectorServer, createToolbox, type Toolbox } from './server.ts';
import { type AppToken, connectorUrl, createSignIn, type Fetch, type SignIn, type VoiceSession } from './sign-in.ts';
import type { ApiCaller } from './steps.ts';

/** The largest request a connector reads: a document's text is the longest thing sent. */
export const CONNECTOR_BODY_LIMIT_BYTES = 1_000_000;

export interface ConnectorOptions {
  api: ApiApp;
  kitUrl: string;
  publicOrigin: string;
  /** The Voice UI, for links to the pages where secrets are entered. */
  uiOrigin?: string | undefined;
  clientId: string;
  clientSecret: string;
  logger: Logger;
  now?: () => Date;
  /** Requests to the kit (tests). */
  fetch?: Fetch;
  /** The PUT of a document's text to storage (tests). */
  put?: ApiCaller['put'];
}

export interface Connector {
  /** The answer, or null when the request is for something else than a connector. */
  handle(request: Request): Promise<Response> | null;
  toolboxes: Readonly<Record<ConnectorKind, Toolbox>>;
}

/** What a request may do, settled before a tool runs. */
export type Access =
  | { state: 'ready'; session: VoiceSession }
  | { state: 'choose'; organizations: readonly { id: string; name: string }[]; asked: string | null }
  | { state: 'refused' }
  | { state: 'unavailable'; retryAfterSeconds: number };

/** The organization a call names, by its ID or its name. */
export async function accessFor(signIn: SignIn, app: AppToken, asked: string | null): Promise<Access> {
  const first = await signIn.session(app);
  if (!first.ok && first.reason === 'unavailable')
    return { state: 'unavailable', retryAfterSeconds: first.retryAfterSeconds };
  if (!first.ok && first.reason === 'refused') return { state: 'refused' };
  const organizations = first.ok ? first.session.organizations : first.organizations;
  if (asked === null)
    return first.ok ? { state: 'ready', session: first.session } : { state: 'choose', organizations, asked };
  const named = organizations.filter(
    (one) => one.id === asked || one.name.toLowerCase() === asked.trim().toLowerCase(),
  );
  const wanted = named.length === 1 ? named[0] : undefined;
  if (wanted === undefined) return { state: 'choose', organizations, asked };
  if (first.ok && first.session.organization.id === wanted.id) return { state: 'ready', session: first.session };
  const chosen = await signIn.session(app, wanted.id);
  if (chosen.ok) return { state: 'ready', session: chosen.session };
  if (chosen.reason === 'unavailable') return { state: 'unavailable', retryAfterSeconds: chosen.retryAfterSeconds };
  return { state: 'choose', organizations: organizations.filter((one) => one.id !== wanted.id), asked };
}

function problem(status: number, title: string, headers: Record<string, string> = {}): Response {
  return Response.json(
    { type: 'about:blank', title, status },
    { status, headers: { ...headers, 'cache-control': 'no-store' } },
  );
}

async function readBody(request: Request): Promise<string | null> {
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > CONNECTOR_BODY_LIMIT_BYTES) return null;
  if (request.body === null) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > CONNECTOR_BODY_LIMIT_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The organization a `tools/call` names, wherever it is in the body. */
function askedOrganization(body: unknown): string | null {
  const params = (body as { params?: { arguments?: { organization?: unknown } } } | null)?.params;
  const asked = params?.arguments?.organization;
  return typeof asked === 'string' && asked.trim() !== '' ? asked : null;
}

export function createConnector(options: ConnectorOptions): Connector {
  const { api, logger, publicOrigin } = options;
  const now = options.now ?? (() => new Date());
  const signIn = createSignIn({
    kitUrl: options.kitUrl,
    publicOrigin,
    clientId: options.clientId,
    clientSecret: options.clientSecret,
    logger,
    now,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  const toolbox = (kind: ConnectorKind) => createToolbox(kind, api);
  const toolboxes = { organization: toolbox('organization'), operator: toolbox('operator') };
  const authorizationServer = `${new URL(options.kitUrl).origin}${KIT_APP_AUTH_PATHS.ISSUER}`;

  const metadataPath = (kind: ConnectorKind) => `/.well-known/oauth-protected-resource${CONNECTOR_PATHS[kind]}`;
  const unauthorized = (kind: ConnectorKind, invalid: boolean) =>
    problem(401, 'Unauthorized', {
      'www-authenticate': [
        `Bearer resource_metadata="${new URL(publicOrigin).origin}${metadataPath(kind)}"`,
        `scope="${CONNECTOR_SCOPES.read} ${CONNECTOR_SCOPES.write}"`,
        ...(invalid ? ['error="invalid_token"'] : []),
      ].join(', '),
    });

  async function serve(kind: ConnectorKind, request: Request): Promise<Response> {
    const token = /^Bearer +([^\s]+) *$/i.exec(request.headers.get('authorization') ?? '')?.[1];
    if (token === undefined) return unauthorized(kind, false);
    const app = await signIn.verify(token, kind);
    if (app === null) return unauthorized(kind, true);
    if (request.method !== 'POST') return problem(405, 'Method Not Allowed', { allow: 'POST' });

    const text = await readBody(request);
    if (text === null) return problem(413, 'Content Too Large');
    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(text) as unknown;
    } catch {
      parsedBody = undefined;
    }
    // A batch would name several organizations at once; no app sends one (the 2025-06-18 protocol dropped them).
    if (Array.isArray(parsedBody)) return problem(400, 'Bad Request');
    const method = (parsedBody as { method?: unknown } | undefined)?.method;
    const isCall = calledTools(parsedBody).length > 0;
    let access: Access | null = null;
    if (isCall || method === 'tools/list') {
      access = await accessFor(signIn, app, isCall ? askedOrganization(parsedBody) : null);
      // The approval is gone: only connecting again helps, and a 401 is how an app learns that.
      if (access.state === 'refused') return unauthorized(kind, true);
    }
    return serveMcp({
      request: new Request(request.url, { method: 'POST', headers: request.headers, body: text }),
      parsedBody,
      maxRequestBodySize: CONNECTOR_BODY_LIMIT_BYTES,
      server: () =>
        createConnectorServer({
          kind,
          toolbox: toolboxes[kind],
          access,
          canWrite: app.canWrite,
          uiOrigin: options.uiOrigin,
          caller: {
            api: (inner) => api.app.fetch(inner),
            operations: toolboxes[kind].operations,
            ...(options.put === undefined ? {} : { put: options.put }),
          },
          logger: logger.child({ component: 'connector', connector: kind }),
          now,
        }),
    });
  }

  return {
    toolboxes,
    handle(request) {
      const { pathname } = new URL(request.url);
      for (const kind of Object.keys(CONNECTOR_PATHS) as ConnectorKind[]) {
        if (pathname === metadataPath(kind) && (request.method === 'GET' || request.method === 'HEAD')) {
          return Promise.resolve(
            Response.json(
              {
                resource: connectorUrl(publicOrigin, kind),
                authorization_servers: [authorizationServer],
                scopes_supported: Object.values(CONNECTOR_SCOPES),
                bearer_methods_supported: ['header'],
                resource_name: kind === 'operator' ? 'DevResponse Voice operator' : 'DevResponse Voice',
              },
              { headers: { 'cache-control': 'public, max-age=300', 'access-control-allow-origin': '*' } },
            ),
          );
        }
        if (pathname !== CONNECTOR_PATHS[kind]) continue;
        return serve(kind, request).catch((error: unknown) => {
          logger.error('connector: a request failed', {
            connector: kind,
            error: (error as Error).stack ?? String(error),
          });
          return problem(500, 'Internal Server Error');
        });
      }
      return null;
    },
  };
}
