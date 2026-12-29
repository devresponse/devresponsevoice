// A fake of the parts of Twilio the safety net uses (root QUESTIONS.md Q6): the Functions runtime the
// Function runs in (the `Twilio` global's VoiceResponse and `context.getTwilioClient()`), and Sync, its
// map and its list. In memory and deterministic, with failures a test can inject.

import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

/** An error shaped like twilio-node's RestException. */
export class FakeRestError extends Error {
  readonly status: number;
  readonly code: number;
  constructor(status: number, code: number, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface FakeListItem {
  index: number;
  data: Record<string, unknown>;
  ttl: number | null;
}

/** One Twilio account's Sync service: maps of items and lists of items. */
export class FakeSync {
  readonly serviceSid: string;
  readonly maps = new Map<string, Map<string, Record<string, unknown>>>();
  readonly lists = new Map<string, FakeListItem[]>();
  #nextIndex = 0;
  /** Set to make every map read fail as Sync being down. */
  failMapReads = false;
  /** Set to let this many map reads succeed, then fail every later one. */
  failMapReadsAfter: number | null = null;
  /** Set to make every list write fail. */
  failListWrites = false;
  /** Makes this many of the next list writes fail. */
  failNextListWrites = 0;
  /** Map reads made, by key, for tests that check what the Function looked up. */
  readonly reads: string[] = [];

  constructor(serviceSid: string) {
    this.serviceSid = serviceSid;
  }

  map(name: string): Map<string, Record<string, unknown>> {
    let map = this.maps.get(name);
    if (!map) {
      map = new Map();
      this.maps.set(name, map);
    }
    return map;
  }

  list(name: string): FakeListItem[] {
    let list = this.lists.get(name);
    if (!list) {
      list = [];
      this.lists.set(name, list);
    }
    return list;
  }

  addListItem(name: string, data: Record<string, unknown>, ttl: number | null = null): FakeListItem {
    const item = { index: this.#nextIndex++, data: structuredClone(data), ttl };
    this.list(name).push(item);
    return item;
  }

  /** The client the Functions runtime gives the Function (`context.getTwilioClient()`), Sync only. */
  client(): unknown {
    const service = (sid: string) => {
      if (sid !== this.serviceSid) throw new FakeRestError(404, 20404, `no Sync service ${sid}`);
      return {
        syncMaps: (mapName: string) => ({
          syncMapItems: (key: string) => ({
            fetch: async () => {
              this.reads.push(key);
              if (this.failMapReadsAfter !== null && this.reads.length > this.failMapReadsAfter) {
                throw new FakeRestError(503, 20503, 'Sync is unavailable');
              }
              if (this.failMapReads) throw new FakeRestError(503, 20503, 'Sync is unavailable');
              const data = this.maps.get(mapName)?.get(key);
              if (data === undefined) throw new FakeRestError(404, 20404, 'item not found');
              return { key, data: structuredClone(data) };
            },
          }),
        }),
        syncLists: (listName: string) => ({
          syncListItems: {
            create: async (params: { data: Record<string, unknown>; ttl?: number }) => {
              if (this.failNextListWrites > 0) {
                this.failNextListWrites--;
                throw new FakeRestError(503, 20503, 'Sync is unavailable');
              }
              if (this.failListWrites) throw new FakeRestError(503, 20503, 'Sync is unavailable');
              const item = this.addListItem(listName, params.data, params.ttl ?? null);
              return { index: item.index, data: structuredClone(item.data) };
            },
          },
        }),
      };
    };
    return { sync: { v1: { services: service } } };
  }
}

export type TwimlAttributes = Record<string, string | number | boolean>;

export interface TwimlVerb {
  verb: string;
  attributes: TwimlAttributes;
  text: string | null;
}

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** The verbs of twilio-node's VoiceResponse that the Function uses, in the same call shapes. */
export class FakeVoiceResponse {
  readonly verbs: TwimlVerb[] = [];

  #add(verb: string, attributes: TwimlAttributes | undefined, text: string | null): void {
    this.verbs.push({ verb, attributes: { ...(attributes ?? {}) }, text });
  }

  say(attributes: TwimlAttributes, text: string): void {
    this.#add('Say', attributes, text);
  }

  dial(attributes: TwimlAttributes, number: string): void {
    this.#add('Dial', attributes, number);
  }

  record(attributes: TwimlAttributes): void {
    this.#add('Record', attributes, null);
  }

  hangup(): void {
    this.#add('Hangup', undefined, null);
  }

  toString(): string {
    const body = this.verbs
      .map(({ verb, attributes, text }) => {
        const attrs = Object.entries(attributes)
          .map(([name, value]) => ` ${name}="${escapeXml(String(value))}"`)
          .join('');
        return text === null ? `<${verb}${attrs}/>` : `<${verb}${attrs}>${escapeXml(text)}</${verb}>`;
      })
      .join('');
    return `<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`;
  }
}

export type Handler = (
  context: Record<string, unknown>,
  event: Record<string, string>,
  callback: (error: unknown, response?: unknown) => void,
) => unknown;

/**
 * Loads a Function file the way Twilio's runtime does, with only `exports` and the `Twilio` global:
 * no `require`, `process` or `console`, so a Function that reached for anything else fails here.
 */
export function loadFunction(path: URL): Handler {
  return loadFunctionSource(readFileSync(path, 'utf8'), path.pathname);
}

/** Loads a Function from its source, as uploaded. */
export function loadFunctionSource(source: string, filename = 'function.js'): Handler {
  const sandbox = { exports: {} as { handler?: Handler }, Twilio: { twiml: { VoiceResponse: FakeVoiceResponse } } };
  runInNewContext(source, sandbox, { filename });
  const handler = sandbox.exports.handler;
  if (typeof handler !== 'function') throw new Error('the Function exports no handler');
  return handler;
}

export const FAKE_DOMAIN = 'safety-net-1234-dev.twil.io';

/** The Functions runtime for one deployed service: its context and a way to invoke the Function. */
export class FakeFunctionsRuntime {
  readonly sync: FakeSync;
  readonly handler: Handler;
  readonly environment: Record<string, string>;
  readonly domain: string;
  readonly path: string;

  constructor(options: { handler: Handler; sync: FakeSync; environment: Record<string, string>; domain?: string }) {
    this.handler = options.handler;
    this.sync = options.sync;
    this.environment = options.environment;
    this.domain = options.domain ?? FAKE_DOMAIN;
    this.path = '/safety-net';
  }

  /** One request from Twilio, as a protected Function receives it once Twilio's signature passed. */
  invoke(event: Record<string, string>): Promise<FakeVoiceResponse> {
    const context = {
      ...this.environment,
      DOMAIN_NAME: this.domain,
      PATH: this.path,
      getTwilioClient: () => this.sync.client(),
    };
    return new Promise((resolve, reject) => {
      const done = (error: unknown, response?: unknown) => {
        if (error) reject(error);
        else if (response instanceof FakeVoiceResponse) resolve(response);
        else reject(new Error(`the Function answered ${String(response)}`));
      };
      Promise.resolve(this.handler(context, event, done)).catch(reject);
    });
  }

  /** Follows a URL the Function gave Twilio (an action or a status callback) with Twilio's parameters. */
  follow(url: unknown, params: Record<string, string>): Promise<FakeVoiceResponse> {
    if (typeof url !== 'string') throw new Error(`not a URL: ${String(url)}`);
    const parsed = new URL(url, `https://${this.domain}${this.path}`);
    if (parsed.host !== this.domain || parsed.pathname !== this.path) throw new Error(`not this Function: ${url}`);
    return this.invoke({ ...Object.fromEntries(parsed.searchParams), ...params });
  }
}
