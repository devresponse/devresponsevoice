// Builds spec/kit-token.json from src/. Everything in the file comes from src/ except its prose
// ($comment, title, description, version, design, issuer and rules), which is edited in the JSON by
// hand and kept as it is. test/tokens.test.ts fails while the file and src/ disagree. After changing
// src/tokens.ts, src/permissions.ts or KIT_TOKEN_LIMITS, refresh the file with
// `bun run spec:kit-token` in this package. When anything but `$comment`, `title`, `description` and
// `design` changes, the hand-written `issuer` and `rules` included, first raise `version` by one in the
// JSON, so the kit's copy names the spec it holds (QUESTIONS.md Q175), and add the new version's
// fingerprint to test/tokens-kit-spec.test.ts, which fails until both are done.

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { KIT_TOKEN_LIMITS } from '../src/constants.ts';
import { OPERATOR_PERMISSIONS, VOICE_PERMISSION_DESCRIPTIONS, VOICE_PERMISSIONS } from '../src/permissions.ts';
import {
  CONNECTOR_PATHS,
  CONNECTOR_SCOPES,
  KIT_API_PATHS,
  KIT_APP_AUTH_PATHS,
  KIT_PLATFORM_LOOKUP_SCOPE,
  KIT_SCOPE_PATTERN,
  KIT_TOKEN_ALGORITHM,
  KIT_TOKEN_AUDIENCE,
  KIT_TOKEN_CURVE,
  KIT_TOKEN_SOURCE_PATTERN,
  KIT_TOKEN_SOURCES,
  KIT_TOKEN_SPEC_SCHEMAS,
  KitOrganizationStatusSchema,
  VOICE_RESOURCE_PATH,
} from '../src/tokens.ts';

export const KIT_TOKEN_JSON_PATH = fileURLToPath(new URL('../spec/kit-token.json', import.meta.url));

/** The hand-written parts of spec/kit-token.json. */
export interface KitTokenSpecProse {
  $comment: string;
  title: string;
  description: string;
  version: number;
  design: string[];
  issuer: string;
  rules: string[];
}

/** The whole file: the prose as given, everything else from src/, in the file's key order. */
export function kitTokenSpec(prose: KitTokenSpecProse): Record<string, unknown> {
  const schemas: Record<string, unknown> = {};
  for (const [name, schema] of Object.entries(KIT_TOKEN_SPEC_SCHEMAS)) schemas[name] = z.toJSONSchema(schema);
  return {
    $comment: prose.$comment,
    title: prose.title,
    description: prose.description,
    version: prose.version,
    design: prose.design,
    audience: KIT_TOKEN_AUDIENCE,
    algorithm: KIT_TOKEN_ALGORITHM,
    curve: KIT_TOKEN_CURVE,
    max_lifetime_seconds: KIT_TOKEN_LIMITS.MAX_LIFETIME_SECONDS,
    issuer: prose.issuer,
    endpoints: {
      token: {
        method: 'POST',
        path: KIT_API_PATHS.TOKEN,
        content_types: ['application/x-www-form-urlencoded', 'application/json'],
        request_schemas: [
          'session_grant_request',
          'api_key_grant_request',
          'client_credentials_grant_request',
          'connected_app_grant_request',
        ],
        response_schema: 'token_response',
        connected_app_response_schema: 'connected_app_token_response',
      },
      jwks: { method: 'GET', path: KIT_API_PATHS.JWKS, response_schema: 'jwks' },
      organization: {
        method: 'GET',
        path: KIT_API_PATHS.ORGANIZATION,
        kit_scope: KIT_PLATFORM_LOOKUP_SCOPE,
        response_schema: 'organization_response',
      },
      user: {
        method: 'GET',
        path: KIT_API_PATHS.USER,
        kit_scope: KIT_PLATFORM_LOOKUP_SCOPE,
        response_schema: 'user_response',
      },
    },
    resource_path: VOICE_RESOURCE_PATH,
    connectors: {
      paths: CONNECTOR_PATHS,
      scopes: Object.values(CONNECTOR_SCOPES),
      token_issuer_path: KIT_APP_AUTH_PATHS.ISSUER,
      token_jwks_path: KIT_APP_AUTH_PATHS.JWKS,
    },
    scope: { claim: 'scope', format: 'space-separated', separator: ' ', pattern: KIT_SCOPE_PATTERN.source },
    token_source: {
      claim: 'cid',
      format: '<source>:<id>',
      sources: [...KIT_TOKEN_SOURCES],
      pattern: KIT_TOKEN_SOURCE_PATTERN.source,
    },
    organization_statuses: [...KitOrganizationStatusSchema.options],
    permissions: VOICE_PERMISSIONS.map((key) => ({ key, description: VOICE_PERMISSION_DESCRIPTIONS[key] })),
    operator_permissions: [...OPERATOR_PERMISSIONS],
    rules: prose.rules,
    schemas,
  };
}

/** The keys a change may touch without raising `version` (README, "What's where"). */
export const KIT_TOKEN_SPEC_UNVERSIONED_KEYS: readonly string[] = ['$comment', 'title', 'description', 'design'];

/**
 * A fingerprint of everything in the spec that a change must raise `version` for: the SHA-256, in
 * hex, of the file's content without `version` and the unversioned keys. The hand-written `issuer`
 * and `rules` are in it, so a rule can't be reworded or dropped without the fingerprint changing.
 * test/tokens-kit-spec.test.ts keeps the fingerprint of every version.
 */
export function kitTokenSpecFingerprint(spec: Record<string, unknown>): string {
  const versioned = Object.entries(spec).filter(
    ([key]) => key !== 'version' && !KIT_TOKEN_SPEC_UNVERSIONED_KEYS.includes(key),
  );
  return createHash('sha256').update(JSON.stringify(versioned)).digest('hex');
}

/** Reads the committed file. */
export function readKitTokenJson(): KitTokenSpecProse & Record<string, unknown> {
  return JSON.parse(readFileSync(KIT_TOKEN_JSON_PATH, 'utf8')) as KitTokenSpecProse & Record<string, unknown>;
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  writeFileSync(KIT_TOKEN_JSON_PATH, `${JSON.stringify(kitTokenSpec(readKitTokenJson()), null, 2)}\n`);
  console.log(`Wrote ${KIT_TOKEN_JSON_PATH}`);
}
