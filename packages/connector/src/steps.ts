// Running a tool's steps against the API (design 10.11): each step is one operation, sent through
// /v1 itself with the person's Voice token, so permissions, limits, the audit log, idempotency and
// validation are the API's own and nothing here repeats them.

import { createHash } from 'node:crypto';
import { ROUTE_CATALOG } from '@devresponse/voice-api-kit';
import { type ScopeRule, scopeSatisfies, type VoicePermission } from '@devresponse/voice-contracts';
import type { z } from 'zod';
import type { JsonSchema, Operation } from './operations.ts';
import { fit, type Shortened, skipInto } from './results.ts';
import type { VoiceSession } from './sign-in.ts';
import { ADD_TEXT_DOCUMENT, CONFIRMED_OPERATIONS, HIDDEN_FIELDS } from './tools.ts';

/** The most steps of one call: enough to read or change a few things together. */
export const MAX_STEPS = 10;
/** Items a list answers when the step names no `limit`. The API's own default is larger. */
export const DEFAULT_LIST_LIMIT = 20;
/** The most text `addTextDocument` takes. */
export const MAX_DOCUMENT_CHARACTERS = 200_000;
/** How long a confirmation code works: 10 to 20 minutes. */
const CONFIRMATION_WINDOW_MS = 600_000;

export interface Step {
  action: string;
  [field: string]: unknown;
}

export interface StepError {
  status: number;
  code: string;
  message: string;
  /** Which fields are wrong, by name. */
  fields?: { field: string; problem: string }[];
  retry_after_seconds?: number;
}

export interface StepResult {
  action: string;
  ok: boolean;
  data?: unknown;
  /** Send it back as `if_match` to change the record only if nobody else has. */
  etag?: string;
  error?: StepError;
  shortened?: Shortened[];
}

export interface ApiCaller {
  /** `api.app.fetch`: the whole API in this process. */
  api: (request: Request) => Response | Promise<Response>;
  operations: ReadonlyMap<string, Operation>;
  /** Puts a document's text at the signed address storage gave. */
  put?: (url: string, init: RequestInit) => Promise<Response>;
}

/** `addTextDocument` as if it were an operation, for its schema and its permission. */
export function addTextOperation(operations: ReadonlyMap<string, Operation>): Operation | undefined {
  const create = operations.get('createKnowledgeDocument');
  if (create === undefined) return undefined;
  const text: JsonSchema = {
    type: 'string',
    minLength: 1,
    maxLength: MAX_DOCUMENT_CHARACTERS,
    description: "The document's text, plain or Markdown.",
  };
  return {
    ...create,
    id: ADD_TEXT_DOCUMENT,
    summary: 'Save text as a knowledge document',
    description: null,
    body: {
      properties: new Map<string, JsonSchema>([
        ['title', { type: 'string', minLength: 1, maxLength: 200 }],
        ['text', text],
      ]),
      required: new Set(['title', 'text']),
    },
  };
}

/** The fields a step of this operation takes, besides `action`. */
export function fieldsOf(
  operation: Operation,
  kind: 'read' | 'write' | 'delete',
): Map<string, { schema: JsonSchema; required: boolean }> {
  const hidden = new Set(HIDDEN_FIELDS[operation.id] ?? []);
  const fields = new Map<string, { schema: JsonSchema; required: boolean }>();
  for (const [name, parameter] of operation.parameters) {
    fields.set(name, { schema: parameter.schema, required: parameter.required });
  }
  for (const [name, schema] of operation.body?.properties ?? []) {
    if (!hidden.has(name)) fields.set(name, { schema, required: operation.body?.required.has(name) === true });
  }
  if (operation.ifMatch) {
    fields.set('if_match', {
      schema: { type: 'string' },
      required: false,
    });
  }
  if (kind === 'read' && !operation.parameters.has('limit')) {
    fields.set('skip', {
      schema: { type: 'integer', minimum: 1, description: 'Continue a shortened answer from here.' },
      required: false,
    });
  }
  return fields;
}

export function isAllowed(rule: ScopeRule, permissions: readonly VoicePermission[]): boolean {
  return scopeSatisfies(permissions, rule);
}

export function needsConfirmation(operation: Operation): boolean {
  return operation.method === 'DELETE' || CONFIRMED_OPERATIONS.has(operation.id);
}

/** A step's fields by the part of the request that carries them. */
function partsOf(operation: Operation, step: Step) {
  const parts = { params: {}, query: {}, body: {} } as Record<'params' | 'query' | 'body', Record<string, unknown>>;
  for (const [name, value] of Object.entries(step)) {
    if (value === undefined || name === 'action' || name === 'skip' || name === 'if_match') continue;
    const parameter = operation.parameters.get(name);
    if (parameter === undefined) parts.body[name] = value;
    else parts[parameter.in === 'path' ? 'params' : 'query'][name] = String(value);
  }
  return parts;
}

type Schema = { safeParse(value: unknown): z.ZodSafeParseResult<unknown> };
const ROUTES = new Map(ROUTE_CATALOG.map((route) => [`${route.method.toUpperCase()} ${route.path}`, route]));

/**
 * What is wrong with a step's fields, by the API's own schemas: a change is checked whole before any of
 * it runs, so a person never agrees to something the API then refuses, and no step runs alone because
 * the next one was mistyped.
 */
export function fieldProblems(operation: Operation, step: Step): { field: string; problem: string }[] {
  const request = ROUTES.get(`${operation.method} ${operation.path}`)?.request;
  // Text for a document isn't the API's body: its fields are checked by the steps' own schema.
  if (request === undefined || operation.id === ADD_TEXT_DOCUMENT) return [];
  const { params, query, body } = partsOf(operation, step);
  const content = request.body?.content as Record<string, { schema?: unknown }> | undefined;
  const checks: [unknown, unknown][] = [
    [request.params, params],
    [request.query, query],
    [operation.body === null ? undefined : content?.['application/json']?.schema, body],
  ];
  return checks.flatMap(([schema, value]) => {
    const checked = (schema as Schema | undefined)?.safeParse(value);
    if (checked === undefined || checked.success) return [];
    return checked.error.issues.map((issue) => ({ field: issue.path.join('/'), problem: issue.message }));
  });
}

function requestFor(operation: Operation, step: Step, token: string, idempotencyKey: string | null): Request {
  let path = operation.path;
  const { params, query: asked, body } = partsOf(operation, step);
  for (const [name, value] of Object.entries(params))
    path = path.replace(`{${name}}`, encodeURIComponent(String(value)));
  const query = new URLSearchParams(asked as Record<string, string>);
  if (operation.parameters.has('limit') && step.limit === undefined) query.set('limit', String(DEFAULT_LIST_LIMIT));
  const headers = new Headers({ authorization: `Bearer ${token}`, accept: 'application/json' });
  if (operation.body !== null) headers.set('content-type', 'application/json');
  if (operation.method === 'POST') headers.set('idempotency-key', idempotencyKey ?? crypto.randomUUID());
  if (typeof step.if_match === 'string') headers.set('if-match', step.if_match);
  const search = query.size === 0 ? '' : `?${query}`;
  return new Request(`http://voice.internal${path}${search}`, {
    method: operation.method,
    headers,
    ...(operation.body === null ? {} : { body: JSON.stringify(body) }),
  });
}

/** What Claude can do about an error that the API's own words don't say. */
const ADVICE: Readonly<Record<number, string>> = {
  403: "The person's role in the kit doesn't allow this, or the organization's rules don't. Don't retry; tell them.",
  412: 'Somebody changed this since it was read. Read it again, then decide.',
  501: 'This part of DevResponse Voice is not built yet.',
};

/** The same for a refusal that isn't about the person's role: the organization's plan lacks it. */
const PLAN_ADVICE =
  "Don't retry, and don't work around it. An owner or billing manager can change the plan in DevResponse Voice.";

/** The same for the outbound rules' reasons that are about the organization, not the person called. */
const REASONS: Readonly<Record<string, string>> = {
  outbound_disabled: "Outbound calls aren't turned on for this organization. Don't retry; DevResponse turns them on.",
  terms_not_accepted: "The organization hasn't accepted the outbound calling terms.",
  do_not_call: 'The person asked not to be called. Never work around it.',
  no_consent: "There is no consent for this kind of call. Don't record one the person didn't give.",
};

async function errorOf(res: Response): Promise<StepError> {
  const problem = ((await res.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const errors = Array.isArray(problem.errors) ? (problem.errors as { pointer?: string; detail?: string }[]) : [];
  const retryAfter = Number.parseInt(res.headers.get('retry-after') ?? '', 10);
  const message = [
    problem.detail ?? problem.title,
    problem.reason === undefined || String(problem.detail).includes(String(problem.reason))
      ? null
      : `Reason: ${problem.reason}.`,
    REASONS[String(problem.reason)],
    problem.code === 'plan_required' ? PLAN_ADVICE : ADVICE[res.status],
  ];
  return {
    status: res.status,
    code: typeof problem.code === 'string' ? problem.code : 'error',
    message: message.filter((part) => typeof part === 'string' && part !== '').join(' '),
    ...(errors.length === 0
      ? {}
      : {
          fields: errors.map((one) => ({
            field: String(one.pointer ?? '').replace(/^\/(?:body|query|path|params|param|json|headers)\//, ''),
            problem: String(one.detail ?? ''),
          })),
        }),
    ...(Number.isInteger(retryAfter) ? { retry_after_seconds: retryAfter } : {}),
  };
}

async function send(
  caller: ApiCaller,
  request: Request,
): Promise<{ ok: true; data: unknown; etag?: string } | { ok: false; error: StepError }> {
  const res = await caller.api(request);
  if (!res.ok) return { ok: false, error: await errorOf(res) };
  const text = await res.text();
  const etag = res.headers.get('etag');
  // A document's text is the one answer that isn't JSON.
  const isJson = (res.headers.get('content-type') ?? '').includes('json');
  const data: unknown = text === '' ? null : isJson ? JSON.parse(text) : text;
  return { ok: true, data, ...(etag === null ? {} : { etag }) };
}

/** One operation, sent and shaped. */
export async function runStep(
  caller: ApiCaller,
  operation: Operation,
  step: Step,
  session: VoiceSession,
  idempotencyKey: string | null,
  characters: number,
): Promise<StepResult> {
  const { action } = step;
  if (action === ADD_TEXT_DOCUMENT) return addText(caller, step, session, idempotencyKey);
  const answer = await send(caller, requestFor(operation, step, session.token, idempotencyKey));
  if (!answer.ok) return { action, ok: false, error: answer.error };
  // A list's etag is of no use to anybody; one record's lets a change refuse a newer version.
  const etag = answer.etag !== undefined && !operation.parameters.has('limit') ? { etag: answer.etag } : {};
  const skip = typeof step.skip === 'number' ? step.skip : 0;
  const skipped = skip > 0 ? skipInto(answer.data, skip) : null;
  const { data, shortened } = fit(skipped?.data ?? answer.data, characters);
  const notes = shortened.map((one) => ({
    ...one,
    ...(skipped !== null && one.at === skipped.at ? { from: skip, total: skipped.total } : {}),
  }));
  return { action, ok: true, data, ...etag, ...(notes.length === 0 ? {} : { shortened: notes }) };
}

/** Text to a document: start an upload, put the text in storage, finish the upload, make the document. */
async function addText(
  caller: ApiCaller,
  step: Step,
  session: VoiceSession,
  idempotencyKey: string | null,
): Promise<StepResult> {
  const action = ADD_TEXT_DOCUMENT;
  const bytes = new TextEncoder().encode(String(step.text));
  const operation = (id: string): Operation => {
    const found = caller.operations.get(id);
    if (found === undefined) throw new Error(`${id} is not in the API`);
    return found;
  };
  const go = (id: string, fields: Record<string, unknown>) =>
    send(
      caller,
      requestFor(
        operation(id),
        { action: id, ...fields },
        session.token,
        idempotencyKey === null ? null : stepKey(idempotencyKey, 0, id),
      ),
    );
  const name = String(step.title)
    .replace(/[^\p{L}\p{N} _-]+/gu, ' ')
    .trim()
    .slice(0, 100);
  const started = await go('createUpload', {
    kind: 'knowledge_document',
    file_name: `${name === '' ? 'text' : name}.md`,
    content_type: 'text/markdown',
    size_bytes: bytes.byteLength,
  });
  if (!started.ok) return { action, ok: false, error: started.error };
  const target = started.data as { upload: { id: string }; put_url: string; put_headers: Record<string, string> };
  const put = await (caller.put ?? fetch)(target.put_url, {
    method: 'PUT',
    headers: target.put_headers,
    body: bytes,
    signal: AbortSignal.timeout(30_000),
  }).catch(() => null);
  await put?.body?.cancel();
  if (put === null || !put.ok) {
    return {
      action,
      ok: false,
      error: {
        status: 502,
        code: 'unavailable',
        message: 'The text could not be stored. Try again in a minute, with a new idempotency_key.',
      },
    };
  }
  const completed = await go('completeUpload', { id: target.upload.id });
  if (!completed.ok) return { action, ok: false, error: completed.error };
  const document = await go('createKnowledgeDocument', { upload_id: target.upload.id, title: step.title });
  return document.ok ? { action, ok: true, data: document.data } : { action, ok: false, error: document.error };
}

/** The `Idempotency-Key` of one step: a repeat of the whole call repeats every key. */
export function stepKey(callKey: string, index: number, action: string): string {
  return createHash('sha256').update(`${callKey}\n${index}\n${action}`).digest('base64url');
}

/**
 * The record a step would change, so the person sees what they confirm: the same path's GET, or its
 * parent's for an action such as `/hangup`. Null when there is none to show.
 */
export async function currentRecord(
  caller: ApiCaller,
  operation: Operation,
  step: Step,
  session: VoiceSession,
): Promise<StepResult | null> {
  const read = (id: string, fields: Record<string, unknown>): Promise<StepResult> | null => {
    const found = caller.operations.get(id);
    if (found === undefined || !isAllowed(found.rule, session.permissions)) return null;
    return runStep(caller, found, { action: id, ...fields }, session, null, 4_000);
  };
  // Who would be called, by name and number rather than by an ID.
  if (operation.id === 'createCallTask') return read('getContact', { id: step.contact_id });
  // A dependency has no GET of its own: its row of the list says who serves it now, and who could.
  if (operation.parameters.has('dependency')) {
    const list = await read('listVendors', {});
    const items = (list?.data as { items?: { dependency: string }[] } | undefined)?.items;
    const row = items?.find((one) => one.dependency === step.dependency);
    return row === undefined ? null : { action: step.action, ok: true, data: row };
  }
  if (operation.parameters.size === 0 && operation.method === 'POST') return null;
  const paths = [operation.path, operation.path.replace(/\/[a-z-]+$/, '')];
  for (const path of paths) {
    const same = [...caller.operations.values()].find((one) => one.method === 'GET' && one.path === path);
    if (same === undefined || same.parameters.has('limit')) continue;
    const fields = Object.fromEntries(Object.entries(step).filter(([name]) => same.parameters.has(name)));
    const missing = [...same.parameters].some(([name, one]) => one.required && fields[name] === undefined);
    const found = missing ? null : read(same.id, fields);
    if (found !== null) return found;
  }
  return null;
}

/** A code for exactly these steps in this organization, for the next 10 to 20 minutes. */
export function confirmationCode(
  session: VoiceSession,
  tool: string,
  steps: readonly Step[],
  nowMs: number,
  windowsAgo = 0,
): string {
  const window = Math.floor(nowMs / CONFIRMATION_WINDOW_MS) - windowsAgo;
  return createHash('sha256')
    .update(JSON.stringify([session.organization.id, tool, steps, window]))
    .digest('base64url')
    .slice(0, 12);
}

export function isConfirmed(
  code: unknown,
  session: VoiceSession,
  tool: string,
  steps: readonly Step[],
  nowMs: number,
): boolean {
  return [0, 1].some((ago) => code === confirmationCode(session, tool, steps, nowMs, ago));
}
