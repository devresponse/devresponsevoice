import { describe, expect, it } from '@devresponse/voice-testing';
import { z } from 'zod';
import spec from '../spec/kit-token.json' with { type: 'json' };
import { CALL_TOKEN_LIMITS, KIT_TOKEN_LIMITS } from '../src/constants.ts';
import { OPERATOR_PERMISSIONS, VOICE_PERMISSION_DESCRIPTIONS, VOICE_PERMISSIONS } from '../src/permissions.ts';
import {
  CALL_TOKEN_ALGORITHM,
  CallTokenClaimsSchema,
  CallTokenHeaderSchema,
  callTokenExpiresAt,
  formatKitScope,
  KIT_API_PATHS,
  KIT_PLATFORM_LOOKUP_SCOPE,
  KIT_SCOPE_PATTERN,
  KIT_TOKEN_ALGORITHM,
  KIT_TOKEN_AUDIENCE,
  KIT_TOKEN_CURVE,
  KIT_TOKEN_SOURCE_PATTERN,
  KIT_TOKEN_SOURCES,
  KIT_TOKEN_SPEC_SCHEMAS,
  KitApiKeyGrantRequestSchema,
  KitClientCredentialsGrantRequestSchema,
  KitConnectedAppGrantRequestSchema,
  KitConnectedAppTokenResponseSchema,
  KitJwksSchema,
  KitOrganizationRequiredSchema,
  KitOrganizationResponseSchema,
  KitOrganizationStatusSchema,
  KitScopeSchema,
  KitSessionGrantRequestSchema,
  KitTokenClaimsSchema,
  KitTokenHeaderSchema,
  KitTokenRefusedError,
  KitTokenRequestSchema,
  KitTokenResponseSchema,
  KitUserResponseSchema,
  kitCallerFromClaims,
  parseKitScope,
  parseKitTokenSource,
  VOICE_RESOURCE_PATH,
} from '../src/tokens.ts';
import { TOOL_NAMES, TOOLS } from '../src/tools.ts';
import { kitTokenSpec } from './kit-token-json.ts';

// Fixtures: made-up IDs on reserved .test domains. No real token, key or secret.

/** 2026-11-30T00:53:20Z, in seconds since the epoch. */
const NOW = 1_796_000_000;

const CLAIMS = {
  iss: 'https://kit.example.test',
  sub: 'usr_test_1',
  aud: 'devresponse-voice',
  iat: NOW,
  exp: NOW + 900,
  jti: 'jti_test_1',
  org: 'org_test_1',
  scope: 'voice.calls.read voice.agents.manage',
  cid: 'session:ses_test_1',
};

/** The operator's own organization in these tests, and a customer's. */
const OPERATOR_ORG = 'org_test_operator';
const CUSTOMER_ORG = 'org_test_1';
const CONFIG = { operatorOrgId: OPERATOR_ORG };

/** A copy of an object without one key. */
function without(object: Record<string, unknown>, key: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(object).filter(([name]) => name !== key));
}

function accepts(schema: z.ZodType, value: unknown): boolean {
  return schema.safeParse(value).success;
}

describe('kit token claims (6.4, 10.4, 12 "Kit tokens")', () => {
  it('accepts a token from each source', () => {
    for (const cid of ['session:ses_test_1', 'api_key:key_test_1', 'oauth_client:cli_test_1']) {
      expect(accepts(KitTokenClaimsSchema, { ...CLAIMS, cid })).toBe(true);
    }
  });

  it('lives at most 15 minutes, and expires after it was issued', () => {
    expect(KIT_TOKEN_LIMITS.MAX_LIFETIME_SECONDS).toBe(15 * 60);
    expect(accepts(KitTokenClaimsSchema, { ...CLAIMS, exp: NOW + 900 })).toBe(true);
    expect(accepts(KitTokenClaimsSchema, { ...CLAIMS, exp: NOW + 1 })).toBe(true);
    expect(accepts(KitTokenClaimsSchema, { ...CLAIMS, exp: NOW + 901 })).toBe(false);
    expect(accepts(KitTokenClaimsSchema, { ...CLAIMS, exp: NOW + 3600 })).toBe(false);
    expect(accepts(KitTokenClaimsSchema, { ...CLAIMS, exp: NOW })).toBe(false);
    expect(accepts(KitTokenClaimsSchema, { ...CLAIMS, exp: NOW - 60 })).toBe(false);
    const result = KitTokenClaimsSchema.safeParse({ ...CLAIMS, exp: NOW + 901 });
    expect(result.error?.issues[0]?.path).toEqual(['exp']);
  });

  it('refuses any audience but devresponse-voice, as a single string', () => {
    for (const aud of ['devresponse-kit', 'devresponse-voice ', 'DevResponse-Voice', ['devresponse-voice'], '', null]) {
      expect(accepts(KitTokenClaimsSchema, { ...CLAIMS, aud })).toBe(false);
    }
    expect(accepts(KitTokenClaimsSchema, without(CLAIMS, 'aud'))).toBe(false);
  });

  it('needs every claim Voice reads', () => {
    for (const claim of ['iss', 'sub', 'aud', 'iat', 'exp', 'jti', 'org', 'scope', 'cid']) {
      expect(accepts(KitTokenClaimsSchema, without(CLAIMS, claim))).toBe(false);
    }
  });

  it('refuses malformed claims', () => {
    const bad: Array<Record<string, unknown>> = [
      { iss: 'kit.example.test' },
      { sub: '' },
      { org: '' },
      { org: 'o'.repeat(129) },
      { jti: '' },
      { iat: -1 },
      { iat: NOW + 0.5 },
      { exp: String(NOW + 900) },
      { scope: 'voice.calls.read  voice.agents.manage' },
      { scope: ['voice.calls.read'] },
      { cid: 'password:usr_test_1' },
      { cid: 'session:' },
      { cid: 'session' },
      { cid: 'session:ses test' },
      { cid: `api_key:${'k'.repeat(129)}` },
    ];
    for (const change of bad) expect(accepts(KitTokenClaimsSchema, { ...CLAIMS, ...change })).toBe(false);
  });

  it('ignores claims it does not know, so the kit can add one', () => {
    const parsed = KitTokenClaimsSchema.parse({ ...CLAIMS, sid: 'ses_test_1', nbf: NOW, roles: ['admin'] });
    expect(parsed.sid).toBe('ses_test_1');
  });

  it('checks the header: EdDSA, a kid and typ JWT', () => {
    const header = { alg: 'EdDSA', kid: 'kit-key-1', typ: 'JWT' };
    expect(accepts(KitTokenHeaderSchema, header)).toBe(true);
    for (const alg of ['RS256', 'ES256', 'HS256', 'none', 'eddsa']) {
      expect(accepts(KitTokenHeaderSchema, { ...header, alg })).toBe(false);
    }
    expect(accepts(KitTokenHeaderSchema, { ...header, kid: '' })).toBe(false);
    expect(accepts(KitTokenHeaderSchema, without(header, 'kid'))).toBe(false);
    expect(accepts(KitTokenHeaderSchema, without(header, 'typ'))).toBe(false);
  });
});

describe('the scope claim (10.4 "Scopes")', () => {
  it('is permission keys separated by single spaces (RFC 6749 3.3)', () => {
    for (const scope of ['', 'voice.calls.read', 'voice.calls.read voice.ops.manage', 'admin.orgs.read voice.*']) {
      expect(accepts(KitScopeSchema, scope)).toBe(true);
    }
    const bad = [
      ' voice.calls.read',
      'voice.calls.read ',
      'voice.calls.read  voice.ops.read',
      'voice.calls.read\tvoice.ops.read',
      'voice.calls.read\nvoice.ops.read',
      'voice."calls"',
      'voice\\calls',
      'voice.appels.lireé',
    ];
    for (const scope of bad) expect(accepts(KitScopeSchema, scope)).toBe(false);
  });

  it('parses to the known voice.* keys, once each, in catalog order', () => {
    expect(parseKitScope('voice.ops.manage voice.calls.read')).toEqual(['voice.calls.read', 'voice.ops.manage']);
    expect(parseKitScope('')).toEqual([]);
    expect(parseKitScope('voice.billing.read voice.billing.read')).toEqual(['voice.billing.read']);
  });

  it('grants nothing for wildcards, unknown keys and other kit scopes', () => {
    expect(
      parseKitScope('voice.* voice.calls.write admin.orgs.read openid __proto__ toString voice.calls.read'),
    ).toEqual(['voice.calls.read']);
    expect(parseKitScope('voice.*')).toEqual([]);
    expect(parseKitScope('VOICE.CALLS.READ')).toEqual([]);
  });

  it('formats permissions back into a valid scope', () => {
    const all = formatKitScope([...VOICE_PERMISSIONS].reverse());
    expect(accepts(KitScopeSchema, all)).toBe(true);
    expect(parseKitScope(all)).toEqual([...VOICE_PERMISSIONS]);
    expect(formatKitScope(['voice.ops.manage', 'voice.calls.read', 'voice.ops.manage'])).toBe(
      'voice.calls.read voice.ops.manage',
    );
    expect(formatKitScope([])).toBe('');
  });
});

describe('the token source and the caller', () => {
  it('reads cid as <source>:<id>', () => {
    expect(parseKitTokenSource('session:ses_test_1')).toEqual({ kind: 'session', id: 'ses_test_1' });
    expect(parseKitTokenSource('api_key:key_test_1')).toEqual({ kind: 'api_key', id: 'key_test_1' });
    expect(parseKitTokenSource('oauth_client:cli:test:1')).toEqual({ kind: 'oauth_client', id: 'cli:test:1' });
    expect(parseKitTokenSource('connected_app:apr_test_1')).toEqual({ kind: 'connected_app', id: 'apr_test_1' });
    for (const cid of ['', 'session', 'session:', 'password:x', 'Session:x', 'session:a b', ':x']) {
      expect(parseKitTokenSource(cid)).toBeNull();
    }
    expect(KIT_TOKEN_SOURCES).toEqual(['session', 'api_key', 'oauth_client', 'connected_app']);
  });

  it('turns accepted claims into the caller F4 hands to routes', () => {
    const claims = KitTokenClaimsSchema.parse({ ...CLAIMS, cid: 'api_key:key_test_1' });
    expect(kitCallerFromClaims(claims, CONFIG)).toEqual({
      userId: 'usr_test_1',
      orgId: 'org_test_1',
      permissions: ['voice.calls.read', 'voice.agents.manage'],
      source: { kind: 'api_key', id: 'key_test_1' },
      tokenId: 'jti_test_1',
      issuedAt: new Date('2026-11-30T00:53:20Z'),
      expiresAt: new Date('2026-11-30T01:08:20Z'),
    });
  });

  it('refuses claims that skipped the schema', () => {
    const claims = KitTokenClaimsSchema.parse(CLAIMS);
    expect(() => kitCallerFromClaims({ ...claims, cid: 'nobody' }, CONFIG)).toThrow(TypeError);
  });
});

describe('operator permissions count only in the operator organization (10.4; review item 52)', () => {
  /** The refusal `kitCallerFromClaims` throws for these claims, or null when it returns a caller. */
  function refusal(change: Record<string, unknown>, operatorOrgId: string | null): string | null {
    const claims = KitTokenClaimsSchema.parse({ ...CLAIMS, ...change });
    try {
      kitCallerFromClaims(claims, { operatorOrgId });
      return null;
    } catch (error) {
      if (error instanceof KitTokenRefusedError) return error.reason;
      throw error;
    }
  }

  it('refuses a token for a customer organization that carries an operator key, whatever else it holds', () => {
    for (const key of OPERATOR_PERMISSIONS) {
      expect(refusal({ org: CUSTOMER_ORG, scope: key }, OPERATOR_ORG)).toBe('operator_permission_outside_operator_org');
      expect(refusal({ org: CUSTOMER_ORG, scope: `voice.calls.read ${key}` }, OPERATOR_ORG)).toBe(
        'operator_permission_outside_operator_org',
      );
    }
    expect(refusal({ org: CUSTOMER_ORG, scope: formatKitScope([...VOICE_PERMISSIONS]) }, OPERATOR_ORG)).toBe(
      'operator_permission_outside_operator_org',
    );
  });

  it('accepts operator keys on a token for the operator organization, for each source', () => {
    for (const cid of ['session:ses_test_1', 'api_key:key_test_1', 'oauth_client:cli_test_1']) {
      const claims = KitTokenClaimsSchema.parse({ ...CLAIMS, org: OPERATOR_ORG, scope: 'voice.ops.manage', cid });
      const caller = kitCallerFromClaims(claims, CONFIG);
      expect(caller.orgId).toBe(OPERATOR_ORG);
      expect(caller.permissions).toEqual(['voice.ops.manage']);
    }
  });

  it('fails closed when no operator organization is configured, or an empty one', () => {
    for (const operatorOrgId of [null, '']) {
      expect(refusal({ org: OPERATOR_ORG, scope: 'voice.ops.read' }, operatorOrgId)).toBe(
        'operator_permission_outside_operator_org',
      );
      expect(refusal({ org: CUSTOMER_ORG, scope: 'voice.calls.read' }, operatorOrgId)).toBeNull();
    }
  });

  it('compares organization IDs exactly', () => {
    for (const org of [`${OPERATOR_ORG} `, OPERATOR_ORG.toUpperCase(), `${OPERATOR_ORG}2`, OPERATOR_ORG.slice(0, -1)]) {
      expect(refusal({ org, scope: 'voice.ops.read' }, OPERATOR_ORG)).toBe('operator_permission_outside_operator_org');
    }
  });

  it('leaves tokens without an operator key alone, in any organization', () => {
    expect(refusal({ org: CUSTOMER_ORG }, OPERATOR_ORG)).toBeNull();
    expect(refusal({ org: OPERATOR_ORG }, OPERATOR_ORG)).toBeNull();
    expect(refusal({ org: CUSTOMER_ORG, scope: '' }, OPERATOR_ORG)).toBeNull();
    expect(refusal({ org: CUSTOMER_ORG, scope: 'voice.* voice.ops voice.ops.readx' }, OPERATOR_ORG)).toBeNull();
  });

  it('tells the kit which keys are operator keys', () => {
    expect([...OPERATOR_PERMISSIONS]).toEqual(['voice.ops.read', 'voice.ops.manage']);
    expect(spec.operator_permissions).toEqual([...OPERATOR_PERMISSIONS]);
  });
});

describe('the token endpoint (10.9 "Kit changes")', () => {
  const RESOURCE = 'https://voice.example.test/v1';
  const SESSION_GRANT = {
    grant_type: 'session',
    session_token: 'fake-session-token.signature',
    organization_id: 'org_test_1',
    resource: RESOURCE,
  };

  it('accepts a session grant for an organization, with Voice as the resource', () => {
    expect(accepts(KitSessionGrantRequestSchema, SESSION_GRANT)).toBe(true);
    expect(accepts(KitSessionGrantRequestSchema, { ...SESSION_GRANT, scope: 'voice.calls.read' })).toBe(true);
    expect(accepts(KitSessionGrantRequestSchema, without(SESSION_GRANT, 'organization_id'))).toBe(false);
    expect(accepts(KitSessionGrantRequestSchema, without(SESSION_GRANT, 'resource'))).toBe(false);
    expect(accepts(KitSessionGrantRequestSchema, { ...SESSION_GRANT, session_token: '' })).toBe(false);
    expect(accepts(KitSessionGrantRequestSchema, { ...SESSION_GRANT, session_token: 's'.repeat(4097) })).toBe(false);
    expect(accepts(KitSessionGrantRequestSchema, { ...SESSION_GRANT, scope: 'voice.calls.read ' })).toBe(false);
  });

  it("names Voice's origin followed by /v1 as the resource (RFC 8707)", () => {
    expect(VOICE_RESOURCE_PATH).toBe('/v1');
    for (const resource of [RESOURCE, 'https://example.test/voice/v1', 'http://localhost:8080/v1']) {
      expect(accepts(KitSessionGrantRequestSchema, { ...SESSION_GRANT, resource })).toBe(true);
    }
    const bad = [
      'https://voice.example.test',
      'https://voice.example.test/',
      'https://voice.example.test/v1/',
      'https://voice.example.test/v1?org=org_test_1',
      'https://voice.example.test/v1#x',
      'https://voice.example.test/api/v1/me',
      'https://voice.example.test/v2',
      'voice.example.test/v1',
      'ftp://voice.example.test/v1',
      'devresponse-voice',
    ];
    for (const resource of bad)
      expect(accepts(KitSessionGrantRequestSchema, { ...SESSION_GRANT, resource })).toBe(false);
  });

  it('accepts API key and client credentials grants, each with a resource', () => {
    const apiKey = { grant_type: 'api_key', api_key: 'fake_key_test_1', resource: RESOURCE };
    expect(accepts(KitApiKeyGrantRequestSchema, apiKey)).toBe(true);
    expect(accepts(KitApiKeyGrantRequestSchema, without(apiKey, 'resource'))).toBe(false);
    expect(accepts(KitApiKeyGrantRequestSchema, { ...apiKey, api_key: '' })).toBe(false);
    const client = {
      grant_type: 'client_credentials',
      client_id: 'cli_test_1',
      client_secret: 'fake-secret',
      resource: RESOURCE,
      scope: 'voice.calls.read',
    };
    expect(accepts(KitClientCredentialsGrantRequestSchema, client)).toBe(true);
    expect(accepts(KitClientCredentialsGrantRequestSchema, without(client, 'client_secret'))).toBe(false);
    expect(accepts(KitClientCredentialsGrantRequestSchema, without(client, 'resource'))).toBe(false);
  });

  it("takes an approved app's token from the platform client, with or without an organization", () => {
    const exchange = {
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      client_id: 'cli_test_1',
      client_secret: 'fake-secret',
      subject_token: 'a.b.c',
      subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      resource: RESOURCE,
    };
    expect(accepts(KitConnectedAppGrantRequestSchema, exchange)).toBe(true);
    expect(accepts(KitConnectedAppGrantRequestSchema, { ...exchange, organization_id: 'org_test_1' })).toBe(true);
    for (const key of ['client_secret', 'subject_token', 'subject_token_type', 'resource'] as const) {
      expect(accepts(KitConnectedAppGrantRequestSchema, without(exchange, key))).toBe(false);
    }
    expect(accepts(KitOrganizationRequiredSchema, { code: 'organization_required', organizations: [] })).toBe(true);
    const answer = {
      access_token: 'a.b.c',
      token_type: 'Bearer',
      expires_in: 900,
      scope: '',
      organization: { id: 'org_test_1', name: 'Test' },
      organizations: [{ id: 'org_test_1', name: 'Test' }],
    };
    expect(accepts(KitConnectedAppTokenResponseSchema, answer)).toBe(true);
    expect(accepts(KitConnectedAppTokenResponseSchema, without(answer, 'organization'))).toBe(false);
  });

  it('tells the grants apart by grant_type and refuses any other', () => {
    expect(KitTokenRequestSchema.parse(SESSION_GRANT).grant_type).toBe('session');
    expect(accepts(KitTokenRequestSchema, { ...SESSION_GRANT, grant_type: 'api_key' })).toBe(false);
    for (const grant_type of [
      'password',
      'refresh_token',
      'authorization_code',
      'urn:ietf:params:oauth:grant-type:jwt-bearer',
    ]) {
      expect(accepts(KitTokenRequestSchema, { ...SESSION_GRANT, grant_type })).toBe(false);
    }
  });

  it('answers with a Bearer JWT that lives at most 15 minutes', () => {
    const response = {
      access_token: 'eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJ1c3JfdGVzdF8xIn0.ZmFrZS1zaWduYXR1cmU',
      token_type: 'Bearer',
      expires_in: 900,
      scope: 'voice.calls.read',
    };
    expect(accepts(KitTokenResponseSchema, response)).toBe(true);
    expect(accepts(KitTokenResponseSchema, { ...response, expires_in: 901 })).toBe(false);
    expect(accepts(KitTokenResponseSchema, { ...response, expires_in: 0 })).toBe(false);
    expect(accepts(KitTokenResponseSchema, { ...response, expires_in: 60.5 })).toBe(false);
    expect(accepts(KitTokenResponseSchema, { ...response, token_type: 'bearer' })).toBe(false);
    for (const access_token of ['not-a-jwt', 'a.b', 'a.b.c.d', 'a.b.c=', '']) {
      expect(accepts(KitTokenResponseSchema, { ...response, access_token })).toBe(false);
    }
    expect(accepts(KitTokenResponseSchema, without(response, 'scope'))).toBe(false);
  });
});

describe("the kit's organizations endpoint and JWKS (6.4, 12)", () => {
  const ORGANIZATION = {
    id: 'org_test_1',
    name: 'Test Dental Clinic',
    status: 'active',
    owners: [{ user_id: 'usr_test_1' }],
    billing_managers: [{ user_id: 'usr_test_2' }],
    call_readers: [{ user_id: 'usr_test_1' }, { user_id: 'usr_test_3' }],
  };

  it('reads an organization with its name, status, owners, billing managers and call readers', () => {
    expect(accepts(KitOrganizationResponseSchema, { organization: ORGANIZATION })).toBe(true);
    const extra = { ...ORGANIZATION, slug: 'test-dental', owners: [{ user_id: 'usr_test_1', role: 'owner' }] };
    expect(accepts(KitOrganizationResponseSchema, { organization: extra, request_id: 'req_1' })).toBe(true);
    for (const status of KitOrganizationStatusSchema.options) {
      expect(accepts(KitOrganizationResponseSchema, { organization: { ...ORGANIZATION, status } })).toBe(true);
    }
  });

  it("refuses the kit's own statuses, which the kit maps first, and missing fields", () => {
    for (const status of ['pending', 'archived', 'Active', '']) {
      expect(accepts(KitOrganizationResponseSchema, { organization: { ...ORGANIZATION, status } })).toBe(false);
    }
    for (const field of ['id', 'name', 'status', 'owners', 'billing_managers', 'call_readers']) {
      expect(accepts(KitOrganizationResponseSchema, { organization: without(ORGANIZATION, field) })).toBe(false);
    }
    expect(accepts(KitOrganizationResponseSchema, ORGANIZATION)).toBe(false);
    expect(accepts(KitOrganizationResponseSchema, { organization: { ...ORGANIZATION, owners: [{}] } })).toBe(false);
    expect(accepts(KitOrganizationResponseSchema, { organization: { ...ORGANIZATION, billing_managers: [{}] } })).toBe(
      false,
    );
    expect(accepts(KitOrganizationResponseSchema, { organization: { ...ORGANIZATION, call_readers: [{}] } })).toBe(
      false,
    );
  });

  it('accepts empty lists of owners, billing managers and call readers, which Voice answers by alerting the operator', () => {
    const nobody = { ...ORGANIZATION, owners: [], billing_managers: [], call_readers: [] };
    expect(accepts(KitOrganizationResponseSchema, { organization: nobody })).toBe(true);
  });

  it("reads a person's ID, email and name from the people lookup, as the kit answers today (6.4)", () => {
    const user = { id: 'usr_test_1', primary_email: 'pat@clinic.example.test', display_name: 'Pat Example' };
    expect(accepts(KitUserResponseSchema, { user })).toBe(true);
    expect(accepts(KitUserResponseSchema, { user: { ...user, display_name: null, status: 'active' } })).toBe(true);
    for (const field of ['id', 'primary_email', 'display_name']) {
      expect(accepts(KitUserResponseSchema, { user: without(user, field) })).toBe(false);
    }
    expect(accepts(KitUserResponseSchema, { user: { ...user, primary_email: 'not an email' } })).toBe(false);
    expect(accepts(KitUserResponseSchema, user)).toBe(false);
  });

  it("reads both lookups with a scope of the platform client's own, never a general kit permission", () => {
    expect(KIT_PLATFORM_LOOKUP_SCOPE).not.toMatch(/^admin\./);
    expect(KIT_PLATFORM_LOOKUP_SCOPE).not.toMatch(/^voice\./);
    expect(KIT_PLATFORM_LOOKUP_SCOPE).not.toMatch(/\*/);
    expect(accepts(KitScopeSchema, KIT_PLATFORM_LOOKUP_SCOPE)).toBe(true);
    expect(parseKitScope(KIT_PLATFORM_LOOKUP_SCOPE)).toEqual([]);
    expect(spec.endpoints.organization.kit_scope).toBe(KIT_PLATFORM_LOOKUP_SCOPE);
    expect(spec.endpoints.user.kit_scope).toBe(KIT_PLATFORM_LOOKUP_SCOPE);
    expect(spec.endpoints.user.path).toBe(KIT_API_PATHS.USER);
    expect(KIT_API_PATHS.USER).toBe('/api/v1/users/{id}');
  });

  it('takes only Ed25519 signing keys from the JWKS', () => {
    // The public key of RFC 8037 appendix A.2, a published test vector.
    const key = {
      kty: 'OKP',
      crv: 'Ed25519',
      x: '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo',
      kid: 'kit-key-1',
      alg: 'EdDSA',
      use: 'sig',
    };
    expect(accepts(KitJwksSchema, { keys: [key] })).toBe(true);
    expect(accepts(KitJwksSchema, { keys: [] })).toBe(true);
    const bad: Array<Record<string, unknown>> = [
      { kty: 'RSA', crv: undefined, n: 'AQAB', e: 'AQAB', alg: 'RS256' },
      { crv: 'X25519' },
      { alg: 'ES256' },
      { use: 'enc' },
      { x: `${key.x}=` },
      { x: key.x.slice(1) },
      { kid: '' },
    ];
    for (const change of bad) expect(accepts(KitJwksSchema, { keys: [{ ...key, ...change }] })).toBe(false);
    expect(accepts(KitJwksSchema, {})).toBe(false);
  });
});

describe('the call token (6.3)', () => {
  const INBOUND = {
    iat: NOW,
    exp: NOW + 900,
    org: 'org_test_1',
    agent: 'agt_test_1',
    call: 'call_test_1',
    direction: 'inbound',
    tools: ['getOrgHours', 'searchKnowledge', 'takeMessage', 'bookAppointment', 'endCall'],
  };
  const OUTBOUND = {
    ...INBOUND,
    direction: 'outbound',
    task: 'task_test_1',
    tools: ['getOrgHours', 'verifyCaller', 'setTaskOutcome', 'endCall'],
  };

  it('names the organization, agent, call, direction, tools and, outbound, the task', () => {
    expect(accepts(CallTokenClaimsSchema, INBOUND)).toBe(true);
    expect(accepts(CallTokenClaimsSchema, OUTBOUND)).toBe(true);
    expect(accepts(CallTokenClaimsSchema, { ...INBOUND, tools: [] })).toBe(true);
    for (const claim of ['iat', 'exp', 'org', 'agent', 'call', 'direction', 'tools']) {
      expect(accepts(CallTokenClaimsSchema, without(INBOUND, claim))).toBe(false);
    }
  });

  it('needs a task on an outbound call and refuses one on an inbound call', () => {
    expect(accepts(CallTokenClaimsSchema, without(OUTBOUND, 'task'))).toBe(false);
    expect(accepts(CallTokenClaimsSchema, { ...OUTBOUND, task: '' })).toBe(false);
    expect(accepts(CallTokenClaimsSchema, { ...INBOUND, task: 'task_test_1' })).toBe(false);
    expect(accepts(CallTokenClaimsSchema, { ...INBOUND, direction: 'both' })).toBe(false);
  });

  it("allows only the tools 10.3 offers in the call's direction, once each", () => {
    expect(accepts(CallTokenClaimsSchema, { ...INBOUND, tools: ['setTaskOutcome'] })).toBe(false);
    expect(accepts(CallTokenClaimsSchema, { ...OUTBOUND, tools: ['bookAppointment'] })).toBe(false);
    expect(accepts(CallTokenClaimsSchema, { ...INBOUND, tools: ['deleteEverything'] })).toBe(false);
    expect(accepts(CallTokenClaimsSchema, { ...INBOUND, tools: ['endCall', 'endCall'] })).toBe(false);
    for (const tool of TOOL_NAMES) {
      expect(accepts(CallTokenClaimsSchema, { ...INBOUND, tools: [tool] })).toBe(TOOLS[tool].inbound !== 'no');
      expect(accepts(CallTokenClaimsSchema, { ...OUTBOUND, tools: [tool] })).toBe(TOOLS[tool].outbound !== 'no');
    }
  });

  it('expires after it was issued, and carries nothing else', () => {
    expect(accepts(CallTokenClaimsSchema, { ...INBOUND, exp: NOW })).toBe(false);
    expect(accepts(CallTokenClaimsSchema, { ...INBOUND, aud: 'devresponse-voice' })).toBe(false);
    expect(accepts(CallTokenClaimsSchema, { ...OUTBOUND, scope: 'voice.calls.read' })).toBe(false);
  });

  it('is HS256 with a kid naming one of the two live keys', () => {
    expect(CALL_TOKEN_ALGORITHM).toBe('HS256');
    expect(CALL_TOKEN_LIMITS.LIVE_KEYS).toBe(2);
    const header = { alg: 'HS256', typ: 'JWT', kid: 'call-key-2' };
    expect(accepts(CallTokenHeaderSchema, header)).toBe(true);
    for (const alg of ['none', 'EdDSA', 'HS512', 'hs256']) {
      expect(accepts(CallTokenHeaderSchema, { ...header, alg })).toBe(false);
    }
    expect(accepts(CallTokenHeaderSchema, without(header, 'kid'))).toBe(false);
    expect(accepts(CallTokenHeaderSchema, { ...header, jku: 'https://attacker.example.test/keys' })).toBe(false);
  });

  it("expires at the call's limit plus 5 minutes", () => {
    const start = new Date('2026-12-03T14:00:00Z');
    expect(callTokenExpiresAt(start, 600).toISOString()).toBe('2026-12-03T14:15:00.000Z');
    expect(callTokenExpiresAt(start, 0).toISOString()).toBe('2026-12-03T14:05:00.000Z');
    for (const limit of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => callTokenExpiresAt(start, limit)).toThrow(RangeError);
    }
  });
});

describe('spec/kit-token.json agrees with the Zod contract (20.1 row 9)', () => {
  const NAMES = Object.keys(KIT_TOKEN_SPEC_SCHEMAS) as Array<keyof typeof KIT_TOKEN_SPEC_SCHEMAS>;

  it('is what src/ builds, apart from its prose (after a change, run `bun run spec:kit-token`)', () => {
    expect(spec).toEqual(kitTokenSpec(spec));
  });

  it('publishes the same JSON Schema for every schema', () => {
    expect(Object.keys(spec.schemas).sort()).toEqual([...NAMES].sort());
    for (const name of NAMES) expect(spec.schemas[name]).toEqual(z.toJSONSchema(KIT_TOKEN_SPEC_SCHEMAS[name]));
  });

  it('states the same audience, algorithm, lifetime, paths and formats', () => {
    expect(spec.audience).toBe(KIT_TOKEN_AUDIENCE);
    expect(spec.algorithm).toBe(KIT_TOKEN_ALGORITHM);
    expect(spec.curve).toBe(KIT_TOKEN_CURVE);
    expect(spec.max_lifetime_seconds).toBe(KIT_TOKEN_LIMITS.MAX_LIFETIME_SECONDS);
    expect(spec.endpoints.token.path).toBe(KIT_API_PATHS.TOKEN);
    expect(spec.endpoints.jwks.path).toBe(KIT_API_PATHS.JWKS);
    expect(spec.endpoints.organization.path).toBe(KIT_API_PATHS.ORGANIZATION);
    expect(spec.endpoints.organization.kit_scope).toBe(KIT_PLATFORM_LOOKUP_SCOPE);
    expect(spec.endpoints.user.path).toBe(KIT_API_PATHS.USER);
    expect(spec.resource_path).toBe(VOICE_RESOURCE_PATH);
    expect(spec.scope.pattern).toBe(KIT_SCOPE_PATTERN.source);
    expect(spec.scope.separator).toBe(' ');
    expect(spec.token_source.pattern).toBe(KIT_TOKEN_SOURCE_PATTERN.source);
    expect(spec.token_source.sources).toEqual([...KIT_TOKEN_SOURCES]);
    expect(spec.organization_statuses).toEqual([...KitOrganizationStatusSchema.options]);
  });

  it('names only schemas it publishes for each endpoint', () => {
    const names: string[] = [
      ...spec.endpoints.token.request_schemas,
      spec.endpoints.token.response_schema,
      spec.endpoints.token.connected_app_response_schema,
      spec.endpoints.jwks.response_schema,
      spec.endpoints.organization.response_schema,
      spec.endpoints.user.response_schema,
    ];
    for (const name of names) expect(Object.keys(spec.schemas)).toContain(name);
    expect(spec.endpoints.token.request_schemas).toHaveLength(KitTokenRequestSchema.options.length);
  });

  it('lists the nine permissions with their descriptions', () => {
    expect(spec.permissions).toEqual(
      VOICE_PERMISSIONS.map((key) => ({ key, description: VOICE_PERMISSION_DESCRIPTIONS[key] })),
    );
  });

  it('reads scope with the same pattern in JSON Schema as in Zod', () => {
    const pattern = new RegExp(spec.scope.pattern);
    const samples = ['', 'voice.calls.read', 'a b', ' a', 'a ', 'a  b', 'a\tb', 'a"b', 'a\\b', 'é'];
    for (const sample of samples) expect(pattern.test(sample)).toBe(accepts(KitScopeSchema, sample));
  });
});
