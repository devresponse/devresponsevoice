import { describe, expect, test } from '@devresponse/voice-testing';
import { connectorResources } from '../src/prototype.ts';
import { connectorProblems } from '../src/prototype-connector.ts';

const KIT = 'http://127.0.0.1:3000';
const EDGE = 'http://127.0.0.1:8080';

/** A kit and an edge that answer as they should, except for `over`: a URL and its other answer. */
function served(over: Record<string, Response> = {}) {
  return async (url: string): Promise<Response> => {
    const changed = over[url];
    if (changed) return changed.clone();
    const { origin, pathname } = new URL(url);
    if (origin === KIT && pathname === '/.well-known/oauth-authorization-server/api/auth') {
      return Response.json({
        issuer: `${KIT}/api/auth`,
        authorization_endpoint: `${KIT}/api/auth/oauth2/authorize`,
        token_endpoint: `${KIT}/api/auth/oauth2/token`,
        scopes_supported: ['offline_access', 'voice.read', 'voice.write'],
      });
    }
    const metadata = '/.well-known/oauth-protected-resource';
    if (origin === EDGE && pathname.startsWith(`${metadata}/mcp/`)) {
      return Response.json({
        resource: `${EDGE}${pathname.slice(metadata.length)}`,
        authorization_servers: [`${KIT}/api/auth`],
      });
    }
    if (origin === EDGE && pathname.startsWith('/mcp/')) {
      const header = `Bearer resource_metadata="${EDGE}${metadata}${pathname}", scope="voice.read voice.write"`;
      return new Response(null, { status: 401, headers: { 'www-authenticate': header } });
    }
    return new Response(null, { status: 404 });
  };
}

describe('connectorProblems', () => {
  test('finds nothing when both connectors lead to the kit', async () => {
    expect(await connectorProblems(served(), KIT, EDGE)).toEqual([]);
  });

  test('names a connector that is off, one that leads elsewhere, and a kit with the provider off', async () => {
    const off = new Response(null, { status: 404 });
    expect((await connectorProblems(served({ [`${EDGE}/mcp/voice`]: off }), KIT, EDGE)).join()).toContain(
      'edge: /mcp/voice answered 404',
    );
    const elsewhere = Response.json({
      resource: `${EDGE}/mcp/operator`,
      authorization_servers: ['https://other.example.com/api/auth'],
    });
    const at = `${EDGE}/.well-known/oauth-protected-resource/mcp/operator`;
    expect((await connectorProblems(served({ [at]: elsewhere }), KIT, EDGE)).join()).toContain('other.example.com');
    const server = `${KIT}/.well-known/oauth-authorization-server/api/auth`;
    expect((await connectorProblems(served({ [server]: off }), KIT, EDGE)).join()).toContain('OAUTH_PROVIDER_ENABLED');
  });
});

describe('connectorResources', () => {
  test("names both connectors at Voice's own origin, each with a text for both scopes", () => {
    const resources = JSON.parse(connectorResources('https://api.voice.example.com')) as {
      resource: string;
      name: string;
      scopes: Record<string, string>;
    }[];
    expect(resources.map((r) => r.resource)).toEqual([
      'https://api.voice.example.com/mcp/voice',
      'https://api.voice.example.com/mcp/operator',
    ]);
    for (const { name, scopes } of resources) {
      expect(name).toBeTruthy();
      expect(Object.keys(scopes)).toEqual(['voice.read', 'voice.write']);
      expect(Object.values(scopes).every((text) => text.length > 0)).toBe(true);
    }
  });
});
