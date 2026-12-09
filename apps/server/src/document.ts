// The OpenAPI document of /v1 and /v1/ops, built the way the edge builds its app: the catalog and
// every discovered router (10.4 "Schema": generated from the Hono routes' Zod schemas). The
// generator (generate.ts) and the breaking-change check (openapi-check.ts) both use it, with no
// configuration and no network: the verifier is never called.

import { createApiApp, type OpenApiDocument } from '@devresponse/voice-api-kit';
import { createLogger, findRepoRoot } from '@devresponse/voice-core';
import { discoverRouters, servicePackages } from './discovery.ts';

/** Where the generated document goes; never committed by a pull request (AGENTS.md rule 6). */
export const OPENAPI_FILE = 'apps/server/openapi.json';

/** The API as the edge builds it: its document, and the operations a router implements (the rest answer 501). */
export interface BuiltApi {
  document: OpenApiDocument;
  /** `METHOD /path/{template}` (api-kit `routeKey`). */
  implemented: ReadonlySet<string>;
}

export async function buildApi(root: string = findRepoRoot()): Promise<BuiltApi> {
  const routers = (await discoverRouters(servicePackages(root))).map((found) => found.router);
  const api = createApiApp({
    verifier: {
      verify: () => Promise.reject(new Error('the document is built without verifying tokens')),
    },
    routers,
    logger: createLogger({ write: () => {} }),
  });
  return { document: api.document(), implemented: api.implemented };
}

export async function buildDocument(root: string = findRepoRoot()): Promise<OpenApiDocument> {
  return (await buildApi(root)).document;
}

/** The document as the generator writes it: two-space JSON and a final newline, so diffs stay small. */
export function documentText(document: OpenApiDocument): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}
