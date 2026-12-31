// The few Twilio APIs the safety net calls itself (root QUESTIONS.md Q6), with plain `fetch` through one
// injectable function, as the Twilio adapter does (packages/adapters/carrier-twilio/src/http.ts):
// Serverless (the Function's service, environment, version, build and deployment), Sync (the map and
// the list) and, for the import, recordings. HTTP Basic with the account's API key; form-encoded
// requests; JSON answers; every failure a VendorError. Paths as Twilio's API reference gives them
// (December 2026).

import { failureKindForStatus, type TwilioCredential, VendorError } from '@devresponse/voice-contracts';

/** The `fetch` the safety net sends its requests with; tests pass their fake's. */
export type Fetch = (request: Request) => Promise<Response>;

export const SERVERLESS = 'https://serverless.twilio.com/v1';
export const SERVERLESS_UPLOAD = 'https://serverless-upload.twilio.com/v1';
export const SYNC = 'https://sync.twilio.com/v1';
export const TWILIO_API = 'https://api.twilio.com/2010-04-01';

const PAGE_SIZE = 100;
const DEFAULT_TIMEOUT_MS = 15_000;

type Json = Record<string, unknown>;

function record(value: unknown): Json {
  return typeof value === 'object' && value !== null ? (value as Json) : {};
}

function text(value: unknown, name: string): string {
  const found = record(value)[name];
  if (typeof found !== 'string' || found === '') {
    throw new VendorError({ kind: 'invalid_request', adapter: 'twilio', message: `twilio: no ${name} in its answer` });
  }
  return found;
}

function form(params: Record<string, string | number | boolean | readonly string[] | undefined>): string {
  const out = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const item of value as readonly string[]) out.append(name, item);
    else out.append(name, String(value));
  }
  return out.toString();
}

/** A request body that names its own type, for what a form can't carry. */
interface TypedBody {
  type: string;
  content: string;
}

/**
 * A `multipart/form-data` body written by hand. Bun's FormData sends an `application/javascript` part as
 * `text/javascript;charset=utf-8`, and the upload of a Function wants the type Twilio documents.
 */
function multipart(
  fields: Record<string, string>,
  file: { name: string; filename: string; type: string; content: string },
): TypedBody {
  const boundary = `voice-${crypto.randomUUID()}`;
  const parts = Object.entries(fields).map(
    ([name, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
  );
  parts.push(
    `--${boundary}\r\nContent-Disposition: form-data; name="${file.name}"; filename="${file.filename}"\r\n` +
      `Content-Type: ${file.type}\r\n\r\n${file.content}\r\n--${boundary}--\r\n`,
  );
  return { type: `multipart/form-data; boundary=${boundary}`, content: parts.join('') };
}

/** A failed Twilio request, with its status and Twilio's own error code. */
export class TwilioError extends VendorError {
  readonly code: number | null;
  constructor(status: number, code: number | null, message: string) {
    super({ kind: failureKindForStatus(status), adapter: 'twilio', message: `twilio: ${message}`, status });
    this.code = code;
  }
}

export function isNotFound(error: unknown): boolean {
  return error instanceof TwilioError && error.status === 404;
}

/** Twilio answers 409 (Sync 54208, 54301; Serverless 20409) when a unique name is taken. */
export function isConflict(error: unknown): boolean {
  return error instanceof TwilioError && error.status === 409;
}

export interface SyncListItem {
  index: number;
  data: unknown;
}

export type BuildStatus = 'building' | 'completed' | 'failed';

/** One Twilio account, reached with its own API key. */
export class TwilioAccount {
  readonly credential: TwilioCredential;
  readonly #fetch: Fetch;
  readonly #timeoutMs: number;
  readonly #authorization: string;

  constructor(credential: TwilioCredential, fetchImpl: Fetch, timeoutMs = DEFAULT_TIMEOUT_MS) {
    this.credential = credential;
    this.#fetch = fetchImpl;
    this.#timeoutMs = timeoutMs;
    this.#authorization = `Basic ${btoa(`${credential.apiKeySid}:${credential.apiKeySecret.reveal()}`)}`;
  }

  async #send(method: string, url: string, body?: string | TypedBody): Promise<Response> {
    const headers: Record<string, string> = { authorization: this.#authorization, accept: 'application/json' };
    if (body !== undefined) {
      headers['content-type'] = typeof body === 'string' ? 'application/x-www-form-urlencoded' : body.type;
    }
    const content = typeof body === 'object' ? body.content : (body ?? null);
    let response: Response;
    try {
      response = await this.#fetch(
        new Request(url, { method, headers, body: content, signal: AbortSignal.timeout(this.#timeoutMs) }),
      );
    } catch (cause) {
      const timeout = cause instanceof Error && (cause.name === 'TimeoutError' || cause.name === 'AbortError');
      throw new VendorError({
        kind: timeout ? 'timeout' : 'unavailable',
        adapter: 'twilio',
        message: `twilio: ${method} ${new URL(url).pathname} ${timeout ? 'timed out' : 'failed'}`,
        cause,
      });
    }
    if (!response.ok) {
      const answer = record(await response.json().catch(() => null));
      const code = typeof answer.code === 'number' ? answer.code : null;
      const message = typeof answer.message === 'string' ? answer.message : response.statusText;
      throw new TwilioError(response.status, code, `${method} ${new URL(url).pathname}: ${response.status} ${message}`);
    }
    return response;
  }

  async #json(method: string, url: string, body?: string | TypedBody): Promise<Json> {
    const response = await this.#send(method, url, body);
    if (response.status === 204) return {};
    return record(await response.json());
  }

  /** Every item of a paged list, following the next page on the same host only. */
  async #all(url: string, key: string): Promise<Json[]> {
    const items: Json[] = [];
    const host = new URL(url).host;
    let next: string | null = url;
    while (next !== null) {
      const page = await this.#json('GET', next);
      const found = page[key];
      if (Array.isArray(found)) items.push(...found.map(record));
      // The newer APIs page with `meta.next_page_url`; the 2010 API with a relative `next_page_uri`.
      const uri = page.next_page_uri;
      const link = typeof uri === 'string' && uri !== '' ? `https://${host}${uri}` : record(page.meta).next_page_url;
      next = typeof link === 'string' && link !== '' && new URL(link).host === host ? link : null;
    }
    return items;
  }

  async #delete(url: string): Promise<void> {
    try {
      await this.#send('DELETE', url);
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }

  // Serverless ---------------------------------------------------------------------------------------

  async findService(uniqueName: string): Promise<string | null> {
    try {
      return text(await this.#json('GET', `${SERVERLESS}/Services/${encodeURIComponent(uniqueName)}`), 'sid');
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  async createService(uniqueName: string, friendlyName: string): Promise<string> {
    const body = form({
      UniqueName: uniqueName,
      FriendlyName: friendlyName,
      IncludeCredentials: true,
      UiEditable: false,
    });
    return text(await this.#json('POST', `${SERVERLESS}/Services`, body), 'sid');
  }

  async findEnvironment(serviceSid: string, uniqueName: string): Promise<{ sid: string; domainName: string } | null> {
    const all = await this.#all(
      `${SERVERLESS}/Services/${serviceSid}/Environments?PageSize=${PAGE_SIZE}`,
      'environments',
    );
    const found = all.find((environment) => environment.unique_name === uniqueName);
    return found === undefined ? null : { sid: text(found, 'sid'), domainName: text(found, 'domain_name') };
  }

  async createEnvironment(serviceSid: string, uniqueName: string): Promise<{ sid: string; domainName: string }> {
    const created = await this.#json(
      'POST',
      `${SERVERLESS}/Services/${serviceSid}/Environments`,
      form({ UniqueName: uniqueName }),
    );
    return { sid: text(created, 'sid'), domainName: text(created, 'domain_name') };
  }

  async findFunction(serviceSid: string, friendlyName: string): Promise<string | null> {
    const all = await this.#all(`${SERVERLESS}/Services/${serviceSid}/Functions?PageSize=${PAGE_SIZE}`, 'functions');
    const found = all.find((fn) => fn.friendly_name === friendlyName);
    return found === undefined ? null : text(found, 'sid');
  }

  async createFunction(serviceSid: string, friendlyName: string): Promise<string> {
    const body = form({ FriendlyName: friendlyName });
    return text(await this.#json('POST', `${SERVERLESS}/Services/${serviceSid}/Functions`, body), 'sid');
  }

  /** Uploads the Function's code as a new version, at `path`, `protected` (Twilio checks each request's signature). */
  async uploadFunctionVersion(serviceSid: string, functionSid: string, path: string, source: string): Promise<string> {
    const body = multipart(
      { Path: path, Visibility: 'protected' },
      { name: 'Content', filename: 'safety-net.js', type: 'application/javascript', content: source },
    );
    const url = `${SERVERLESS_UPLOAD}/Services/${serviceSid}/Functions/${functionSid}/Versions`;
    return text(await this.#json('POST', url, body), 'sid');
  }

  async createBuild(
    serviceSid: string,
    build: {
      functionVersions: readonly string[];
      dependencies: ReadonlyArray<{ name: string; version: string }>;
      runtime: string;
    },
  ): Promise<string> {
    const body = form({
      FunctionVersions: build.functionVersions,
      Dependencies: JSON.stringify(build.dependencies),
      Runtime: build.runtime,
    });
    return text(await this.#json('POST', `${SERVERLESS}/Services/${serviceSid}/Builds`, body), 'sid');
  }

  async buildStatus(serviceSid: string, buildSid: string): Promise<BuildStatus> {
    const status = text(
      await this.#json('GET', `${SERVERLESS}/Services/${serviceSid}/Builds/${buildSid}/Status`),
      'status',
    );
    return status === 'completed' || status === 'failed' ? status : 'building';
  }

  async listVariables(
    serviceSid: string,
    environmentSid: string,
  ): Promise<Array<{ sid: string; key: string; value: string }>> {
    const url = `${SERVERLESS}/Services/${serviceSid}/Environments/${environmentSid}/Variables?PageSize=${PAGE_SIZE}`;
    return (await this.#all(url, 'variables')).map((v) => ({
      sid: text(v, 'sid'),
      key: text(v, 'key'),
      value: typeof v.value === 'string' ? v.value : '',
    }));
  }

  async setVariable(
    serviceSid: string,
    environmentSid: string,
    key: string,
    value: string,
    sid?: string,
  ): Promise<void> {
    const base = `${SERVERLESS}/Services/${serviceSid}/Environments/${environmentSid}/Variables`;
    if (sid === undefined) await this.#json('POST', base, form({ Key: key, Value: value }));
    else await this.#json('POST', `${base}/${sid}`, form({ Value: value }));
  }

  async createDeployment(serviceSid: string, environmentSid: string, buildSid: string): Promise<string> {
    const url = `${SERVERLESS}/Services/${serviceSid}/Environments/${environmentSid}/Deployments`;
    return text(await this.#json('POST', url, form({ BuildSid: buildSid })), 'sid');
  }

  // Sync ---------------------------------------------------------------------------------------------

  async findSyncService(friendlyName: string): Promise<string | null> {
    const all = await this.#all(`${SYNC}/Services?PageSize=${PAGE_SIZE}`, 'services');
    const found = all.find((service) => service.friendly_name === friendlyName);
    return found === undefined ? null : text(found, 'sid');
  }

  async createSyncService(friendlyName: string): Promise<string> {
    return text(await this.#json('POST', `${SYNC}/Services`, form({ FriendlyName: friendlyName })), 'sid');
  }

  /** Creates the map, or finds it already there. */
  async ensureMap(syncSid: string, uniqueName: string): Promise<void> {
    try {
      await this.#json('POST', `${SYNC}/Services/${syncSid}/Maps`, form({ UniqueName: uniqueName }));
    } catch (error) {
      if (!isConflict(error)) throw error;
    }
  }

  /** Creates the list, or finds it already there. */
  async ensureList(syncSid: string, uniqueName: string): Promise<void> {
    try {
      await this.#json('POST', `${SYNC}/Services/${syncSid}/Lists`, form({ UniqueName: uniqueName }));
    } catch (error) {
      if (!isConflict(error)) throw error;
    }
  }

  /** Writes a map item: updates it, or creates it when it isn't there. */
  async putMapItem(syncSid: string, map: string, key: string, data: unknown): Promise<void> {
    const items = `${SYNC}/Services/${syncSid}/Maps/${encodeURIComponent(map)}/Items`;
    const body = form({ Data: JSON.stringify(data) });
    try {
      await this.#json('POST', `${items}/${encodeURIComponent(key)}`, body);
    } catch (error) {
      if (!isNotFound(error)) throw error;
      await this.#json('POST', items, form({ Key: key, Data: JSON.stringify(data) }));
    }
  }

  async deleteMapItem(syncSid: string, map: string, key: string): Promise<void> {
    await this.#delete(`${SYNC}/Services/${syncSid}/Maps/${encodeURIComponent(map)}/Items/${encodeURIComponent(key)}`);
  }

  async listMapKeys(syncSid: string, map: string): Promise<string[]> {
    const url = `${SYNC}/Services/${syncSid}/Maps/${encodeURIComponent(map)}/Items?PageSize=${PAGE_SIZE}`;
    return (await this.#all(url, 'items')).map((item) => text(item, 'key'));
  }

  /** The list's items, oldest first. */
  async listItems(syncSid: string, list: string): Promise<SyncListItem[]> {
    const url = `${SYNC}/Services/${syncSid}/Lists/${encodeURIComponent(list)}/Items?PageSize=${PAGE_SIZE}&Order=asc`;
    return (await this.#all(url, 'items')).map((item) => {
      const index = item.index;
      if (typeof index !== 'number') {
        throw new VendorError({
          kind: 'invalid_request',
          adapter: 'twilio',
          message: 'twilio: a list item has no index',
        });
      }
      return { index, data: item.data };
    });
  }

  async deleteListItem(syncSid: string, list: string, index: number): Promise<void> {
    await this.#delete(`${SYNC}/Services/${syncSid}/Lists/${encodeURIComponent(list)}/Items/${index}`);
  }

  // Recordings ---------------------------------------------------------------------------------------

  get #account(): string {
    return `${TWILIO_API}/Accounts/${encodeURIComponent(this.credential.accountSid)}`;
  }

  /** The recording's audio, as MP3, from this account only. Null when it is gone. */
  async downloadRecording(
    recordingSid: string,
  ): Promise<{ body: ReadableStream<Uint8Array>; contentType: string } | null> {
    try {
      const response = await this.#send('GET', `${this.#account}/Recordings/${encodeURIComponent(recordingSid)}.mp3`);
      if (response.body === null) return null;
      return { body: response.body, contentType: response.headers.get('content-type') ?? 'audio/mpeg' };
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  async deleteRecording(recordingSid: string): Promise<void> {
    await this.#delete(`${this.#account}/Recordings/${encodeURIComponent(recordingSid)}.json`);
  }

  /** The recordings of one call, for a call whose recording's list item never came (QUESTIONS.md Q11). */
  async recordingsOfCall(
    callSid: string,
  ): Promise<Array<{ sid: string; durationSeconds: number | null; startedAt: Date | null }>> {
    const url = `${this.#account}/Recordings.json?CallSid=${encodeURIComponent(callSid)}&PageSize=${PAGE_SIZE}`;
    return (await this.#all(url, 'recordings')).map((recording) => {
      const seconds = Number.parseInt(String(recording.duration ?? ''), 10);
      const started = Date.parse(String(recording.start_time ?? ''));
      return {
        sid: text(recording, 'sid'),
        durationSeconds: Number.isFinite(seconds) && seconds >= 0 ? seconds : null,
        startedAt: Number.isFinite(started) ? new Date(started) : null,
      };
    });
  }
}
