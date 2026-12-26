// The API's operations as the connectors see them (design 10.11), read from the OpenAPI document the
// edge serves, so a tool's fields, limits and permissions can never differ from the API's own.

import type { OpenApiDocument } from '@devresponse/voice-api-kit';
import type { ScopeRule } from '@devresponse/voice-contracts';

/** A JSON Schema, as the document holds it. */
export type JsonSchema = { [key: string]: unknown };

export interface Operation {
  id: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** The path template, such as `/v1/agents/{id}`. */
  path: string;
  summary: string;
  description: string | null;
  rule: ScopeRule;
  /** Path and query parameters by name. No operation has a name in two places (checked below). */
  parameters: ReadonlyMap<string, { in: 'path' | 'query'; required: boolean; schema: JsonSchema }>;
  /** The JSON body's fields, or null for an operation without a body. */
  body: { properties: ReadonlyMap<string, JsonSchema>; required: ReadonlySet<string> } | null;
  /** The operation takes `If-Match`. */
  ifMatch: boolean;
}

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;

/**
 * Keywords left out, because every conversation carries every tool's schema: the API checks them all
 * the same and answers which field is wrong.
 */
const DROPPED_KEYWORDS: ReadonlySet<string> = new Set([
  'pattern',
  'example',
  'examples',
  'title',
  '$schema',
  'id',
  'minLength',
  'maxLength',
  'additionalProperties',
]);

function isObject(value: unknown): value is JsonSchema {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Copies a schema with every `$ref` written out, and without the keywords and extensions nobody reads. */
export function inlineSchema(schema: unknown, document: JsonSchema, depth = 0): JsonSchema {
  if (!isObject(schema)) return {};
  if (depth > 20) throw new Error('a request schema refers to itself');
  if (typeof schema.$ref === 'string') {
    let target: unknown = document;
    for (const key of schema.$ref.replace(/^#\//, '').split('/')) target = isObject(target) ? target[key] : undefined;
    if (!isObject(target)) throw new Error(`${schema.$ref} is not in the document`);
    const { $ref: _ref, ...beside } = schema;
    return inlineSchema({ ...target, ...beside }, document, depth + 1);
  }
  const out: JsonSchema = {};
  for (const [key, value] of Object.entries(schema)) {
    // A map's values are described by `additionalProperties`; only a plain false is dropped.
    if ((DROPPED_KEYWORDS.has(key) && !isObject(value)) || key.startsWith('x-')) continue;
    if (key === 'properties' && isObject(value)) {
      out.properties = Object.fromEntries(
        Object.entries(value).map(([name, one]) => [name, inlineSchema(one, document, depth + 1)]),
      );
    } else if (Array.isArray(value) && ['anyOf', 'oneOf', 'allOf'].includes(key)) {
      out[key] = value.map((one) => inlineSchema(one, document, depth + 1));
    } else if (isObject(value) && ['items', 'additionalProperties'].includes(key)) {
      out[key] = inlineSchema(value, document, depth + 1);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** Every operation of /v1 and /v1/ops, by its `operationId`. */
export function readOperations(document: OpenApiDocument): Map<string, Operation> {
  const root = document as unknown as JsonSchema;
  const out = new Map<string, Operation>();
  for (const [path, item] of Object.entries(document.paths ?? {})) {
    if (!path.startsWith('/v1/')) continue;
    for (const method of METHODS) {
      const raw = (item as JsonSchema)[method];
      if (!isObject(raw)) continue;
      const id = raw.operationId;
      const scope = raw['x-voice-scope'];
      if (typeof id !== 'string' || !isObject(scope) || !isObject(scope.rule)) {
        throw new Error(`${method.toUpperCase()} ${path} has no operationId or no scope`);
      }
      const parameters = new Map<string, { in: 'path' | 'query'; required: boolean; schema: JsonSchema }>();
      let ifMatch = false;
      for (const one of (raw.parameters ?? []) as JsonSchema[]) {
        const parameter = inlineSchema(one, root);
        const name = String(parameter.name);
        if (parameter.in === 'header' && name === 'if-match') ifMatch = true;
        if (parameter.in !== 'path' && parameter.in !== 'query') continue;
        parameters.set(name, {
          in: parameter.in,
          required: parameter.required === true,
          schema: inlineSchema((one as JsonSchema).schema ?? parameter.schema, root),
        });
      }
      const content = isObject(raw.requestBody) ? raw.requestBody.content : undefined;
      const json = isObject(content) ? content['application/json'] : undefined;
      let body: Operation['body'] = null;
      if (isObject(json)) {
        const schema = inlineSchema(json.schema, root);
        if (schema.type !== 'object' || !isObject(schema.properties)) {
          throw new Error(`${id}: a request body is an object with named fields`);
        }
        const properties = new Map(Object.entries(schema.properties) as [string, JsonSchema][]);
        for (const name of properties.keys()) {
          if (parameters.has(name)) throw new Error(`${id}: ${name} is both a parameter and a body field`);
        }
        body = { properties, required: new Set((schema.required as string[] | undefined) ?? []) };
      }
      if (out.has(id)) throw new Error(`two operations are named ${id}`);
      out.set(id, {
        id,
        method: method.toUpperCase() as Operation['method'],
        path,
        summary: String(raw.summary ?? id),
        description: typeof raw.description === 'string' ? raw.description : null,
        rule: scope.rule as unknown as ScopeRule,
        parameters,
        body,
        ifMatch,
      });
    }
  }
  return out;
}
