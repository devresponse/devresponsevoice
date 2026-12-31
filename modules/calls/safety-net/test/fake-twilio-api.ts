// A fake of the Twilio REST APIs the safety net calls (src/twilio.ts): Serverless, Sync and recordings,
// one set per account, told apart by the API key a request carries. A deployed Function can be invoked
// through FakeFunctionsRuntime from the very source that was uploaded, against the account's Sync, so
// a test can deploy, push the map and then call the safety net with Voice out of the picture.

import type { TwilioCredential } from '@devresponse/voice-contracts';
import { FakeFunctionsRuntime, FakeSync, loadFunctionSource } from './fake-twilio.ts';

interface FakeEnvironment {
  sid: string;
  uniqueName: string;
  domainName: string;
  variables: Map<string, { key: string; value: string }>;
  deployedBuild: string | null;
  deployments: number;
}

interface FakeFunctionVersion {
  sid: string;
  path: string;
  visibility: string;
  content: string;
}

interface FakeBuild {
  sid: string;
  versions: string[];
  dependencies: unknown;
  runtime: string;
  polls: number;
}

interface FakeService {
  sid: string;
  uniqueName: string;
  friendlyName: string;
  includeCredentials: boolean;
  environments: Map<string, FakeEnvironment>;
  functions: Map<string, { sid: string; friendlyName: string; versions: Map<string, FakeFunctionVersion> }>;
  builds: Map<string, FakeBuild>;
}

export interface FakeRecording {
  sid: string;
  contentType: string;
  body: Uint8Array;
  callSid: string;
  /** ISO time it started. */
  at: string;
}

/** One Twilio account: its Sync services, Functions services and recordings. */
export class FakeTwilioAccountState {
  readonly accountSid: string;
  readonly syncServices = new Map<string, { friendlyName: string; sync: FakeSync }>();
  readonly services = new Map<string, FakeService>();
  readonly recordings = new Map<string, FakeRecording>();
  readonly deletedRecordings: string[] = [];

  constructor(accountSid: string) {
    this.accountSid = accountSid;
  }

  /** The account's only Sync service, as the deployment makes it. */
  get sync(): FakeSync {
    const [first] = this.syncServices.values();
    if (first === undefined) throw new Error('no Sync service in this account');
    return first.sync;
  }

  get service(): FakeService {
    const [first] = this.services.values();
    if (first === undefined) throw new Error('no Functions service in this account');
    return first;
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function error(status: number, code: number, message: string): Response {
  return json(status, { status, code, message });
}

/** Twilio's REST APIs for several accounts, through one `fetch`. */
export class FakeTwilioCloud {
  readonly #byKey = new Map<string, FakeTwilioAccountState>();
  readonly #failures: Array<{ match: RegExp; status: number }> = [];
  #counter = 0;
  /** Status polls a build answers `building` before `completed`. */
  buildPolls = 1;
  /** Set to make every build fail. */
  failBuilds = false;
  readonly requests: Array<{ method: string; url: string; account: string }> = [];

  /** The account a credential's API key reaches, created on first use. */
  account(credential: TwilioCredential): FakeTwilioAccountState {
    let state = this.#byKey.get(credential.apiKeySid);
    if (!state) {
      state = new FakeTwilioAccountState(credential.accountSid);
      this.#byKey.set(credential.apiKeySid, state);
    }
    return state;
  }

  /** The next request whose method and URL match fails with this status. */
  failNext(match: RegExp, status = 503): void {
    this.#failures.push({ match, status });
  }

  #sid(prefix: string): string {
    return `${prefix}${(++this.#counter).toString(16).padStart(32, '0')}`;
  }

  /** The deployed Function behind a URL the deployment gave a trunk, run from its uploaded source. */
  runtime(url: string): FakeFunctionsRuntime {
    const parsed = new URL(url);
    for (const state of this.#byKey.values()) {
      for (const service of state.services.values()) {
        for (const environment of service.environments.values()) {
          if (environment.domainName !== parsed.host || environment.deployedBuild === null) continue;
          const build = service.builds.get(environment.deployedBuild);
          const version = [...service.functions.values()]
            .flatMap((fn) => [...fn.versions.values()])
            .find((v) => build?.versions.includes(v.sid) && v.path === parsed.pathname);
          if (version === undefined) throw new Error(`nothing deployed at ${url}`);
          if (version.visibility !== 'protected') throw new Error(`${url} is ${version.visibility}, not protected`);
          if (!service.includeCredentials) throw new Error('the service gives the Function no Twilio client');
          const variables = Object.fromEntries([...environment.variables.values()].map((v) => [v.key, v.value]));
          const sync = [...state.syncServices.values()].find((s) => s.sync.serviceSid === variables.SYNC_SERVICE_SID);
          if (sync === undefined) throw new Error('the Function names no Sync service of its account');
          return new FakeFunctionsRuntime({
            handler: loadFunctionSource(version.content),
            sync: sync.sync,
            environment: variables,
            domain: environment.domainName,
          });
        }
      }
    }
    throw new Error(`no deployed Function at ${url}`);
  }

  readonly fetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const auth = request.headers.get('authorization') ?? '';
    const keySid = auth.startsWith('Basic ') ? (atob(auth.slice(6)).split(':')[0] ?? '') : '';
    const state = this.#byKey.get(keySid);
    this.requests.push({ method: request.method, url: request.url, account: state?.accountSid ?? '?' });
    if (state === undefined) return error(401, 20003, 'Authenticate');
    const failure = this.#failures.findIndex((f) => f.match.test(`${request.method} ${request.url}`));
    if (failure >= 0) {
      const [found] = this.#failures.splice(failure, 1);
      return error(found?.status ?? 503, 20500, 'injected failure');
    }
    const sent = request.method === 'POST' ? await request.clone().text() : '';
    const form =
      request.method === 'POST'
        ? (request.headers.get('content-type') ?? '').startsWith('multipart/')
          ? await request.formData()
          : new URLSearchParams(await request.text())
        : null;
    const field = (name: string): string => {
      const value = form?.get(name);
      return typeof value === 'string' ? value : '';
    };
    const route = `${request.method} ${url.host}${url.pathname}`;
    let m: RegExpMatchArray | null;

    // Sync --------------------------------------------------------------------------------------------
    if (route === 'GET sync.twilio.com/v1/Services') {
      return json(200, {
        services: [...state.syncServices.entries()].map(([sid, s]) => ({ sid, friendly_name: s.friendlyName })),
        meta: { next_page_url: null },
      });
    }
    if (route === 'POST sync.twilio.com/v1/Services') {
      const sid = this.#sid('IS');
      state.syncServices.set(sid, { friendlyName: field('FriendlyName'), sync: new FakeSync(sid) });
      return json(201, { sid });
    }
    m = route.match(
      /^(GET|POST|DELETE) sync\.twilio\.com\/v1\/Services\/([^/]+)\/(Maps|Lists)(?:\/([^/]+)(?:\/Items(?:\/([^/]+))?)?)?$/,
    );
    if (m) {
      const [, method, syncSid, kind, name, key] = m;
      const service = state.syncServices.get(syncSid ?? '');
      if (service === undefined) return error(404, 20404, 'no such Sync service');
      const sync = service.sync;
      const collection = kind === 'Maps' ? sync.maps : sync.lists;
      if (name === undefined) {
        if (method !== 'POST') return error(405, 20004, 'method not allowed');
        const unique = field('UniqueName');
        if (collection.has(unique)) return error(409, 54301, 'unique name already exists');
        if (kind === 'Maps') sync.map(unique);
        else sync.list(unique);
        return json(201, { unique_name: unique });
      }
      const decoded = decodeURIComponent(name);
      if (!collection.has(decoded)) return error(404, 20404, 'no such map or list');
      if (kind === 'Maps') {
        const map = sync.map(decoded);
        if (key === undefined) {
          if (method === 'GET') {
            return json(200, {
              items: [...map.entries()].map(([k, data]) => ({ key: k, data })),
              meta: { next_page_url: null },
            });
          }
          const k = field('Key');
          if (map.has(k)) return error(409, 54208, 'item already exists');
          map.set(k, JSON.parse(field('Data')));
          return json(201, { key: k });
        }
        const k = decodeURIComponent(key);
        if (method === 'DELETE') {
          if (!map.delete(k)) return error(404, 20404, 'no such item');
          return new Response(null, { status: 204 });
        }
        if (!map.has(k)) return error(404, 20404, 'no such item');
        if (method === 'POST') map.set(k, JSON.parse(field('Data')));
        return json(200, { key: k, data: map.get(k) });
      }
      const list = sync.list(decoded);
      if (key === undefined && method === 'GET') {
        return json(200, { items: list.map((i) => ({ index: i.index, data: i.data })), meta: { next_page_url: null } });
      }
      if (key !== undefined && method === 'DELETE') {
        const at = list.findIndex((i) => i.index === Number(key));
        if (at < 0) return error(404, 20404, 'no such item');
        list.splice(at, 1);
        return new Response(null, { status: 204 });
      }
      return error(405, 20004, 'method not allowed');
    }

    // Serverless --------------------------------------------------------------------------------------
    if (route === 'POST serverless.twilio.com/v1/Services') {
      const unique = field('UniqueName');
      if ([...state.services.values()].some((s) => s.uniqueName === unique)) return error(409, 20409, 'taken');
      const sid = this.#sid('ZS');
      state.services.set(sid, {
        sid,
        uniqueName: unique,
        friendlyName: field('FriendlyName'),
        includeCredentials: field('IncludeCredentials') === 'true',
        environments: new Map(),
        functions: new Map(),
        builds: new Map(),
      });
      return json(201, { sid });
    }
    m = route.match(/^GET serverless\.twilio\.com\/v1\/Services\/([^/]+)$/);
    if (m) {
      const id = decodeURIComponent(m[1] ?? '');
      const service = state.services.get(id) ?? [...state.services.values()].find((s) => s.uniqueName === id);
      return service === undefined ? error(404, 20404, 'no such service') : json(200, { sid: service.sid });
    }
    m = url.pathname.match(/^\/v1\/Services\/([^/]+)\/(.*)$/);
    if (m && url.host.startsWith('serverless')) {
      const service = state.services.get(m[1] ?? '');
      if (service === undefined) return error(404, 20404, 'no such service');
      const rest = `${request.method} ${url.host === 'serverless-upload.twilio.com' ? 'upload:' : ''}${m[2]}`;
      let r: RegExpMatchArray | null;
      if (rest === 'GET Environments') {
        return json(200, {
          environments: [...service.environments.values()].map((e) => ({
            sid: e.sid,
            unique_name: e.uniqueName,
            domain_name: e.domainName,
          })),
          meta: { next_page_url: null },
        });
      }
      if (rest === 'POST Environments') {
        const sid = this.#sid('ZE');
        const environment: FakeEnvironment = {
          sid,
          uniqueName: field('UniqueName'),
          domainName: `${service.uniqueName}-${this.#counter.toString().padStart(4, '0')}.twil.io`,
          variables: new Map(),
          deployedBuild: null,
          deployments: 0,
        };
        service.environments.set(sid, environment);
        return json(201, { sid, domain_name: environment.domainName });
      }
      if (rest === 'GET Functions') {
        return json(200, {
          functions: [...service.functions.values()].map((f) => ({ sid: f.sid, friendly_name: f.friendlyName })),
          meta: { next_page_url: null },
        });
      }
      if (rest === 'POST Functions') {
        const sid = this.#sid('ZH');
        service.functions.set(sid, { sid, friendlyName: field('FriendlyName'), versions: new Map() });
        return json(201, { sid });
      }
      r = rest.match(/^POST upload:Functions\/([^/]+)\/Versions$/);
      if (r) {
        const fn = service.functions.get(r[1] ?? '');
        if (fn === undefined || !(form instanceof FormData)) return error(404, 20404, 'no such function');
        const content = form.get('Content');
        if (!(content instanceof Blob)) return error(400, 20001, 'Content is required');
        // Read from the bytes sent: a runtime may rewrite a Blob's type on the way out (Bun does).
        const type = /name="Content"[^\r\n]*\r\nContent-Type: ([^\r\n]*)/i.exec(sent)?.[1];
        if (type !== 'application/javascript') return error(400, 20001, 'Invalid function version content.');
        const sid = this.#sid('ZN');
        fn.versions.set(sid, {
          sid,
          path: field('Path'),
          visibility: field('Visibility'),
          content: await content.text(),
        });
        return json(201, { sid });
      }
      if (rest === 'POST Builds') {
        const sid = this.#sid('ZB');
        const versions = (form as URLSearchParams).getAll('FunctionVersions');
        service.builds.set(sid, {
          sid,
          versions,
          dependencies: JSON.parse(field('Dependencies') || '[]'),
          runtime: field('Runtime'),
          polls: 0,
        });
        return json(201, { sid, status: 'building' });
      }
      r = rest.match(/^GET Builds\/([^/]+)\/Status$/);
      if (r) {
        const build = service.builds.get(r[1] ?? '');
        if (build === undefined) return error(404, 20404, 'no such build');
        build.polls++;
        const status = this.failBuilds ? 'failed' : build.polls > this.buildPolls ? 'completed' : 'building';
        return json(200, { sid: build.sid, status });
      }
      r = rest.match(/^(GET|POST) Environments\/([^/]+)\/(Variables|Deployments)(?:\/([^/]+))?$/);
      if (r) {
        const [, method, envSid, kind, itemSid] = r;
        const environment = service.environments.get(envSid ?? '');
        if (environment === undefined) return error(404, 20404, 'no such environment');
        if (kind === 'Variables') {
          if (method === 'GET') {
            return json(200, {
              variables: [...environment.variables.entries()].map(([sid, v]) => ({ sid, key: v.key, value: v.value })),
              meta: { next_page_url: null },
            });
          }
          if (itemSid === undefined) {
            const sid = this.#sid('ZV');
            environment.variables.set(sid, { key: field('Key'), value: field('Value') });
            return json(201, { sid });
          }
          const variable = environment.variables.get(itemSid);
          if (variable === undefined) return error(404, 20404, 'no such variable');
          variable.value = field('Value');
          return json(200, { sid: itemSid });
        }
        const build = service.builds.get(field('BuildSid'));
        if (build === undefined || build.polls <= this.buildPolls) return error(400, 20001, 'build not completed');
        environment.deployedBuild = build.sid;
        environment.deployments++;
        return json(201, { sid: this.#sid('ZD') });
      }
    }

    // Recordings --------------------------------------------------------------------------------------
    m = route.match(/^GET api\.twilio\.com\/2010-04-01\/Accounts\/([^/]+)\/Recordings\.json$/);
    if (m) {
      if (m[1] !== state.accountSid) return error(403, 20003, 'not this account');
      const callSid = url.searchParams.get('CallSid');
      const recordings = [...state.recordings.values()]
        .filter((r) => callSid === null || r.callSid === callSid)
        .map((r) => ({ sid: r.sid, call_sid: r.callSid, duration: '42', start_time: new Date(r.at).toUTCString() }));
      return json(200, { recordings, next_page_uri: null });
    }
    m = route.match(
      /^(GET|DELETE) api\.twilio\.com\/2010-04-01\/Accounts\/([^/]+)\/Recordings\/([^/.]+)(\.[a-z0-9]+)?$/,
    );
    if (m) {
      const [, method, accountSid, recordingSid] = m;
      if (accountSid !== state.accountSid) return error(403, 20003, 'not this account');
      const recording = state.recordings.get(recordingSid ?? '');
      if (recording === undefined) return error(404, 20404, 'no such recording');
      if (method === 'DELETE') {
        state.recordings.delete(recording.sid);
        state.deletedRecordings.push(recording.sid);
        return new Response(null, { status: 204 });
      }
      return new Response(recording.body.slice(), { status: 200, headers: { 'content-type': recording.contentType } });
    }

    return error(404, 20404, `the fake doesn't serve ${route}`);
  };
}
