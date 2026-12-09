// The OpenAPI breaking-change check (10.4 "Versioning": additive changes only within /v1; 10.8: "A
// breaking change inside /v1 fails the build"). It compares the document on main with the one the
// branch generates and lists every change an existing client could trip on:
// - an operation, a success response or a response media type removed;
// - a request that accepted something no longer accepting it: a new required parameter, property or
//   body, a narrower type, a removed enum value, a tighter limit or pattern;
// - a response that may now send what clients didn't expect: a required property removed or made
//   optional, a wider type (null included).
// Additions stay allowed: new operations, optional parameters and properties, new response
// properties, and new enum values in responses (clients treat such lists as open). A change of a
// union (oneOf, anyOf) is reported whenever its JSON differs, the conservative reading
// (QUESTIONS.md Q3).

type Json = unknown;
type Schema = Record<string, Json>;

export interface OpenApiLike {
  paths?: Record<string, Record<string, Json>>;
  components?: { schemas?: Record<string, Schema> };
}

const METHODS = ['get', 'head', 'post', 'put', 'patch', 'delete', 'options', 'trace'] as const;

function isObject(value: Json): value is Record<string, Json> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolve(doc: OpenApiLike, schema: Json, seen: Set<string> = new Set()): Schema {
  if (!isObject(schema)) return {};
  const ref = schema.$ref;
  if (typeof ref === 'string' && ref.startsWith('#/components/schemas/')) {
    const name = ref.slice('#/components/schemas/'.length);
    if (seen.has(name)) return {};
    seen.add(name);
    return resolve(doc, doc.components?.schemas?.[name], seen);
  }
  return schema;
}

function types(schema: Schema): Set<string> | null {
  const type = schema.type;
  if (typeof type === 'string') return new Set([type]);
  if (Array.isArray(type)) return new Set(type.filter((t): t is string => typeof t === 'string'));
  if (schema.const !== undefined) return null;
  return null;
}

function typeCovers(wider: Set<string>, narrower: Set<string>): boolean {
  for (const type of narrower) {
    if (wider.has(type)) continue;
    if (type === 'integer' && wider.has('number')) continue;
    return false;
  }
  return true;
}

type Direction = 'request' | 'response';

interface Context {
  base: OpenApiLike;
  head: OpenApiLike;
  out: string[];
  seen: Set<string>;
}

const LOWER_BOUNDS = ['minLength', 'minimum', 'exclusiveMinimum', 'minItems', 'minProperties'] as const;
const UPPER_BOUNDS = ['maxLength', 'maximum', 'exclusiveMaximum', 'maxItems', 'maxProperties'] as const;

function compareSchemas(ctx: Context, where: string, baseRaw: Json, headRaw: Json, direction: Direction): void {
  const key = `${direction}|${JSON.stringify(baseRaw)}|${JSON.stringify(headRaw)}`;
  if (ctx.seen.has(key)) return;
  ctx.seen.add(key);
  const base = resolve(ctx.base, baseRaw);
  const head = resolve(ctx.head, headRaw);

  for (const union of ['oneOf', 'anyOf', 'allOf'] as const) {
    if (base[union] !== undefined || head[union] !== undefined) {
      const a = JSON.stringify(base[union] ?? null);
      const b = JSON.stringify(head[union] ?? null);
      if (a !== b) ctx.out.push(`${where}: ${union} changed`);
    }
  }

  const baseTypes = types(base);
  const headTypes = types(head);
  if (baseTypes !== null && headTypes !== null) {
    if (direction === 'request' && !typeCovers(headTypes, baseTypes)) {
      ctx.out.push(`${where}: accepts ${[...headTypes].join('|')}, no longer ${[...baseTypes].join('|')}`);
    }
    if (direction === 'response' && !typeCovers(baseTypes, headTypes)) {
      ctx.out.push(`${where}: may now be ${[...headTypes].join('|')}, was ${[...baseTypes].join('|')}`);
    }
  } else if (direction === 'request' && baseTypes === null && headTypes !== null) {
    ctx.out.push(`${where}: now limited to ${[...headTypes].join('|')}`);
  }

  if (direction === 'request') {
    const baseEnum = Array.isArray(base.enum) ? base.enum : null;
    const headEnum = Array.isArray(head.enum) ? head.enum : null;
    if (headEnum !== null) {
      if (baseEnum === null) ctx.out.push(`${where}: now limited to ${JSON.stringify(headEnum)}`);
      else
        for (const value of baseEnum)
          if (!headEnum.includes(value)) ctx.out.push(`${where}: no longer accepts ${JSON.stringify(value)}`);
    }
    if (head.const !== undefined && JSON.stringify(head.const) !== JSON.stringify(base.const)) {
      ctx.out.push(`${where}: now only ${JSON.stringify(head.const)}`);
    }
    for (const bound of LOWER_BOUNDS) {
      const b = base[bound];
      const h = head[bound];
      if (typeof h === 'number' && (typeof b !== 'number' || h > b)) ctx.out.push(`${where}: ${bound} raised to ${h}`);
    }
    for (const bound of UPPER_BOUNDS) {
      const b = base[bound];
      const h = head[bound];
      if (typeof h === 'number' && (typeof b !== 'number' || h < b)) ctx.out.push(`${where}: ${bound} lowered to ${h}`);
    }
    if (typeof head.pattern === 'string' && head.pattern !== base.pattern) ctx.out.push(`${where}: pattern changed`);
    if (typeof head.format === 'string' && head.format !== base.format)
      ctx.out.push(`${where}: format changed to ${head.format}`);
  } else {
    const baseEnum = Array.isArray(base.enum) ? base.enum : null;
    const headEnum = Array.isArray(head.enum) ? head.enum : null;
    if (baseEnum !== null && headEnum === null && head.const === undefined)
      ctx.out.push(`${where}: no longer limited to its enum`);
  }

  const baseProps = isObject(base.properties) ? base.properties : {};
  const headProps = isObject(head.properties) ? head.properties : {};
  const baseRequired = new Set(Array.isArray(base.required) ? (base.required as string[]) : []);
  const headRequired = new Set(Array.isArray(head.required) ? (head.required as string[]) : []);
  if (direction === 'request') {
    for (const name of headRequired) {
      if (!baseRequired.has(name)) ctx.out.push(`${where}.${name}: now required`);
    }
    if (head.additionalProperties === false) {
      for (const name of Object.keys(baseProps)) {
        if (!(name in headProps)) ctx.out.push(`${where}.${name}: no longer accepted`);
      }
    }
  } else {
    for (const name of baseRequired) {
      if (!headRequired.has(name)) ctx.out.push(`${where}.${name}: no longer always sent`);
    }
  }
  for (const [name, schema] of Object.entries(baseProps)) {
    if (name in headProps) compareSchemas(ctx, `${where}.${name}`, schema, headProps[name], direction);
  }
  if (base.items !== undefined && head.items !== undefined)
    compareSchemas(ctx, `${where}[]`, base.items, head.items, direction);
  if (isObject(base.additionalProperties) && isObject(head.additionalProperties)) {
    compareSchemas(ctx, `${where}{}`, base.additionalProperties, head.additionalProperties, direction);
  }
}

function paramKey(param: Record<string, Json>): string {
  return `${String(param.in)}:${String(param.name).toLowerCase()}`;
}

function params(doc: OpenApiLike, operation: Record<string, Json>): Map<string, Record<string, Json>> {
  const out = new Map<string, Record<string, Json>>();
  for (const raw of Array.isArray(operation.parameters) ? operation.parameters : []) {
    const param = resolve(doc, raw);
    if (typeof param.name === 'string') out.set(paramKey(param), param);
  }
  return out;
}

function content(value: Json): Record<string, Json> {
  return isObject(value) && isObject(value.content) ? value.content : {};
}

/** Every breaking change from `base` to `head`, as one line each; empty when there is none. */
export interface BreakingChangeOptions {
  /**
   * Whether an operation of the base document is compared; default: every one. The server's check
   * compares only the operations a router implements: one that has only ever answered 501 has no
   * client a change could break (QUESTIONS.md Q9).
   */
  compares?: (method: string, path: string) => boolean;
}

export function breakingChanges(base: OpenApiLike, head: OpenApiLike, options: BreakingChangeOptions = {}): string[] {
  const ctx: Context = { base, head, out: [], seen: new Set() };
  for (const [path, baseItem] of Object.entries(base.paths ?? {})) {
    for (const method of METHODS) {
      const baseOp = baseItem[method];
      if (!isObject(baseOp)) continue;
      if (options.compares !== undefined && !options.compares(method, path)) continue;
      const where = `${method.toUpperCase()} ${path}`;
      const headOp = head.paths?.[path]?.[method];
      if (!isObject(headOp)) {
        ctx.out.push(`${where}: removed`);
        continue;
      }

      const baseParams = params(base, baseOp);
      for (const [key, param] of params(head, headOp)) {
        const before = baseParams.get(key);
        if (param.required === true && before?.required !== true)
          ctx.out.push(`${where}: parameter ${key} now required`);
        if (before !== undefined)
          compareSchemas(ctx, `${where} parameter ${key}`, before.schema, param.schema, 'request');
      }

      const baseBody = isObject(baseOp.requestBody) ? baseOp.requestBody : null;
      const headBody = isObject(headOp.requestBody) ? headOp.requestBody : null;
      if (headBody?.required === true && baseBody?.required !== true)
        ctx.out.push(`${where}: request body now required`);
      if (baseBody !== null && headBody !== null) {
        const headContent = content(headBody);
        for (const [type, media] of Object.entries(content(baseBody))) {
          const after = headContent[type];
          if (!isObject(after)) ctx.out.push(`${where}: request body no longer accepts ${type}`);
          else if (isObject(media)) compareSchemas(ctx, `${where} body`, media.schema, after.schema, 'request');
        }
      }

      const baseResponses = isObject(baseOp.responses) ? baseOp.responses : {};
      const headResponses = isObject(headOp.responses) ? headOp.responses : {};
      for (const [status, response] of Object.entries(baseResponses)) {
        if (!/^[23]\d\d$/.test(status)) continue;
        const after = headResponses[status];
        if (!isObject(after)) {
          ctx.out.push(`${where}: response ${status} removed`);
          continue;
        }
        const afterContent = content(after);
        for (const [type, media] of Object.entries(content(response))) {
          const next = afterContent[type];
          if (!isObject(next)) ctx.out.push(`${where}: response ${status} no longer sends ${type}`);
          else if (isObject(media)) compareSchemas(ctx, `${where} ${status}`, media.schema, next.schema, 'response');
        }
      }
    }
  }
  return ctx.out;
}
