// Whether an app such as Claude, given only a connector's address, finds the kit to sign in at (design
// 10.11): the edge refuses it and names the connector's metadata (RFC 9728), which names the kit's
// authorization server, whose metadata (RFC 8414) offers that connector's scopes.

import { CONNECTOR_PATHS, CONNECTOR_SCOPES, KIT_APP_AUTH_PATHS } from '@devresponse/voice-contracts';
import { z } from 'zod';

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const ResourceSchema = z.looseObject({
  resource: z.string(),
  authorization_servers: z.array(z.string()),
});
const ServerSchema = z.looseObject({
  issuer: z.string(),
  authorization_endpoint: z.url(),
  token_endpoint: z.url(),
  scopes_supported: z.array(z.string()),
});

/** What stops an app from connecting, for both connectors; empty when nothing does. */
export async function connectorProblems(fetch: Fetch, kit: string, edge: string): Promise<string[]> {
  const problems: string[] = [];
  for (const path of Object.values(CONNECTOR_PATHS)) {
    const refused = await fetch(`${edge}${path}`, { method: 'POST' });
    const metadata = /resource_metadata="([^"]+)"/.exec(refused.headers.get('www-authenticate') ?? '')?.[1];
    if (refused.status !== 401 || metadata === undefined) {
      problems.push(`edge: ${path} answered ${refused.status} without a token, not a 401 that names its metadata`);
      continue;
    }
    const resource = ResourceSchema.safeParse(await answer(await fetch(metadata)));
    if (resource.data?.resource !== `${edge}${path}`) {
      problems.push(`edge: ${metadata} doesn't describe ${edge}${path}`);
      continue;
    }
    if (resource.data.authorization_servers[0] !== `${kit}${KIT_APP_AUTH_PATHS.ISSUER}`) {
      problems.push(
        `edge: ${metadata} sends apps to ${resource.data.authorization_servers.join(', ')}, not to the kit`,
      );
    }
  }
  const where = `${kit}/.well-known/oauth-authorization-server${KIT_APP_AUTH_PATHS.ISSUER}`;
  const server = ServerSchema.safeParse(await answer(await fetch(where)));
  if (server.data?.issuer !== `${kit}${KIT_APP_AUTH_PATHS.ISSUER}`) {
    problems.push(`kit: ${where} describes no authorization server for apps (OAUTH_PROVIDER_ENABLED)`);
  } else {
    const offered = server.data.scopes_supported;
    const missing = Object.values(CONNECTOR_SCOPES).filter((scope) => !offered.includes(scope));
    if (missing.length) problems.push(`kit: apps can't ask for ${missing.join(', ')} (OAUTH_PROVIDER_RESOURCES)`);
  }
  return problems;
}

async function answer(response: Response): Promise<unknown> {
  if (!response.ok) return null;
  return response.json().catch(() => null);
}
