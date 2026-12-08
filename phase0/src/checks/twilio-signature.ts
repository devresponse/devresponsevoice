// twilio-signature: design section 19, row 16, "Twilio: a webhook signature method that doesn't need
// the stored auth token". Twilio documents one: its Webhooks configuration API signs webhooks with a
// shared key that is separate from the auth token. The documentation notes these scripts were written
// from name that API's resources but not its request bodies, so the check goes in three steps:
//   1. (always) reads SharedKeys, Settings and Rules, to show the API answers for this account;
//   2. (--create) tries to create a shared key, a setting and a rule for the recorder's URLs, and
//      prints Twilio's own error when a body is wrong, so that it can be corrected from the error;
//   3. (--verify-key-id=ID --key-env=NAME) places a short call and checks its status callback's
//      signature with the shared key held in the environment variable NAME.
// --create prints the IDs of what it made and the --remove=... option that deletes them again;
// twilio-teardown does not remove them.

import type { Check, CheckContext } from '../context.ts';
import { flag } from '../context.ts';
import { type FixtureInput, type FixtureRecord, FixtureWriter } from '../fixture.ts';
import { type Fetch, str, type VendorResponse } from '../http.ts';
import { twilioSignatureSettings, verifyTwilioSignature } from '../signatures.ts';
import { TWILIO_WEBHOOKS, TwilioApi } from '../twilio.ts';
import {
  endCallQuietly,
  isRecord,
  placeCall,
  pollCallEnd,
  problem,
  reporting,
  STATUS_EVENTS,
  sayAndHangUp,
  TEST_NAME,
} from './twilio-common.ts';

export interface TwilioSignatureOptions {
  /** Used for the shared-key requests, which go through a client of their own (see below). */
  fetch?: Fetch;
  /** Where the key named by --key-env is read from. */
  processEnv?: Record<string, string | undefined>;
  pollTries?: number;
  pollMs?: number;
  graceMs?: number;
}

const ROW = "Twilio: a webhook signature method that doesn't need the stored auth token";
/** What --create makes and --remove deletes, by the word used on the command line. */
const REMOVABLE = { rule: 'Rules', setting: 'Settings', key: 'SharedKeys' } as const;
type RemovableKind = keyof typeof REMOVABLE;
const REMOVAL_ORDER: readonly RemovableKind[] = ['rule', 'setting', 'key'];
function isRemovable(kind: string | undefined): kind is RemovableKind {
  return kind !== undefined && Object.hasOwn(REMOVABLE, kind);
}
const STATUS_PATH = '/hooks/twilio/signature-status';

function names(json: unknown): string {
  if (Array.isArray(json)) return `a list of ${json.length}`;
  return isRecord(json) ? Object.keys(json).sort().join(', ') || 'no properties' : 'not a JSON object';
}

/**
 * A writer for the SharedKeys requests. An answer there may hold the key itself, under a property
 * name the redactor cannot know, so only the answer's property names reach the recording.
 */
class NamesOnlyWriter extends FixtureWriter {
  readonly #inner: FixtureWriter;
  constructor(ctx: CheckContext) {
    super(ctx.writer.dir, ctx.redactor);
    this.#inner = ctx.writer;
  }
  override elapsed(): number {
    return this.#inner.elapsed();
  }
  override write(input: FixtureInput): FixtureRecord {
    if (input.kind !== 'rest' || input.response === null || input.response.body === null)
      return this.#inner.write(input);
    let summary = 'not JSON';
    try {
      summary = names(JSON.parse(input.response.body));
    } catch {
      summary = 'not JSON';
    }
    return this.#inner.write({
      ...input,
      response: { ...input.response, body: `<withheld: a shared key answer; properties: ${summary}>` },
    });
  }
}

export function makeTwilioSignature(options: TwilioSignatureOptions = {}): Check {
  const pollTries = options.pollTries ?? 30;
  const pollMs = options.pollMs ?? 2_500;
  const graceMs = options.graceMs ?? 3_000;

  async function readOnly(ctx: CheckContext, keys: TwilioApi): Promise<void> {
    for (const resource of ['SharedKeys', 'Settings', 'Rules']) {
      const item = `Webhooks configuration API: GET ${resource}`;
      const res = await (resource === 'SharedKeys' ? keys : ctx.twilio).get(`${TWILIO_WEBHOOKS}/${resource}`);
      if (res.ok) ctx.report.pass(item, `HTTP ${res.status}; the answer has: ${names(res.json)}`);
      else ctx.report.fail(item, problem(ctx, res));
    }
  }

  /** Reports a refused request with Twilio's exact words, which say what the body should have been. */
  function refused(ctx: CheckContext, item: string, res: VendorResponse): void {
    ctx.report.fail(item, `HTTP ${res.status}. Twilio answered: ${ctx.redactor.text(res.text.slice(0, 1_000))}`);
    ctx.say(
      '  The request body was a guess from the documented words; correct it from the error above. Nothing further was tried.',
    );
  }

  async function create(ctx: CheckContext, keys: TwilioApi): Promise<void> {
    const made: Array<{ kind: RemovableKind; id: string }> = [];
    try {
      await createEach(ctx, keys, made);
    } finally {
      // Whatever was created stays on the account and changes how Twilio signs callbacks to the
      // recorder, so the operator is always told what exists and how to remove it. IDs are not secrets.
      if (made.length > 0) {
        ctx.say(`  Created on the account: ${made.map((one) => `${one.kind} ${one.id}`).join(', ')}.`);
        ctx.say(
          `  To remove them again: twilio-signature --remove=${[...made]
            .reverse()
            .map((one) => `${one.kind}:${one.id}`)
            .join(',')}`,
        );
        ctx.report.note(
          'Webhooks configuration API: what --create left on the account',
          `${made.map((one) => one.kind).join(', ')}: their IDs and the --remove option that deletes them were printed above. twilio-teardown does not remove them`,
        );
      }
    }
  }

  async function createEach(
    ctx: CheckContext,
    keys: TwilioApi,
    made: Array<{ kind: RemovableKind; id: string }>,
  ): Promise<void> {
    const { report } = ctx;
    const prefix = `${ctx.env.P0_PUBLIC_URL}/hooks/twilio/`;
    ctx.say('  --create: these request bodies are NOT documented in our notes; they are a first guess.');

    const keyItem = 'Webhooks configuration API: create a shared key';
    const key = await keys.postJson(`${TWILIO_WEBHOOKS}/SharedKeys`, { friendly_name: TEST_NAME });
    if (!key.ok) {
      // An error body describes the request, not a key, so it is safe to show.
      refused(ctx, keyItem, key);
      return;
    }
    const keyId = str(key.json, 'id') ?? str(key.json, 'sid');
    report.pass(keyItem, `HTTP ${key.status}; the answer has: ${names(key.json)}`);
    report.note(
      keyItem,
      "if the answer held the key's value, it was deliberately neither shown nor saved; read or reset the key in the Twilio Console, and keep it in an environment variable for --key-env",
    );
    if (keyId === undefined) {
      report.fail(
        'Webhooks configuration API: create a setting',
        'not tried: the shared key answer had no "id" or "sid". A shared key was created all the same: remove it in the Twilio Console',
      );
      return;
    }
    made.push({ kind: 'key', id: keyId });

    const settingItem = 'Webhooks configuration API: create a setting';
    const setting = await ctx.twilio.postJson(`${TWILIO_WEBHOOKS}/Settings`, {
      friendly_name: TEST_NAME,
      type: 'SHARED_KEY',
      algorithm: 'HMAC_SHA256',
      key: keyId,
    });
    if (!setting.ok) {
      refused(ctx, settingItem, setting);
      return;
    }
    const settingId = str(setting.json, 'id') ?? str(setting.json, 'sid');
    report.pass(settingItem, `HTTP ${setting.status}; the answer has: ${names(setting.json)}`);
    if (settingId === undefined) {
      report.fail(
        'Webhooks configuration API: create a rule',
        'not tried: the setting answer had no "id" or "sid". A setting was created all the same: remove it in the Twilio Console',
      );
      return;
    }
    made.push({ kind: 'setting', id: settingId });

    const ruleItem = 'Webhooks configuration API: create a rule';
    const rule = await ctx.twilio.postJson(`${TWILIO_WEBHOOKS}/Rules`, {
      friendly_name: TEST_NAME,
      url: prefix,
      setting: settingId,
    });
    if (!rule.ok) {
      refused(ctx, ruleItem, rule);
      return;
    }
    report.pass(ruleItem, `HTTP ${rule.status}; the answer has: ${names(rule.json)}`);
    const ruleId = str(rule.json, 'id') ?? str(rule.json, 'sid');
    if (ruleId === undefined)
      report.note(
        ruleItem,
        'the rule answer had no "id" or "sid", so --remove cannot name it: remove the rule in the Twilio Console',
      );
    else made.push({ kind: 'rule', id: ruleId });
    ctx.say(
      "  Next: run again with --verify-key-id=ID --key-env=NAME, with the key's ID and an environment variable that holds its value.",
    );
  }

  /** `--remove=rule:ID,setting:ID,key:ID`: deletes what --create made, the rule first. */
  async function remove(ctx: CheckContext, keys: TwilioApi, spec: string): Promise<void> {
    const item = 'Webhooks configuration API: remove what --create made';
    const wanted: Array<{ kind: RemovableKind; id: string }> = [];
    for (const part of spec.split(',')) {
      const [kind, id, ...rest] = part.trim().split(':');
      if (!isRemovable(kind) || id === undefined || !/^[A-Za-z0-9_-]+$/.test(id) || rest.length > 0) {
        ctx.report.fail(
          item,
          'use --remove=rule:ID,setting:ID,key:ID with the IDs --create printed; nothing was removed',
        );
        return;
      }
      wanted.push({ kind, id });
    }
    ctx.say(
      '  --remove: the paths of single rules, settings and shared keys are NOT in our notes; they are a first guess.',
    );
    // A rule names a setting and a setting names a key, so they go in that order whatever was typed.
    for (const kind of REMOVAL_ORDER) {
      for (const one of wanted.filter((entry) => entry.kind === kind)) {
        const what = `${item}: the ${kind === 'key' ? 'shared key' : kind}`;
        const res = await (kind === 'key' ? keys : ctx.twilio).delete(
          `${TWILIO_WEBHOOKS}/${REMOVABLE[kind]}/${encodeURIComponent(one.id)}`,
        );
        if (res.ok) ctx.report.pass(what, `HTTP ${res.status}: removed`);
        else if (res.status === 404)
          ctx.report.pass(what, 'HTTP 404: it was not there (already removed, or another ID)');
        else ctx.report.fail(what, `${problem(ctx, res)}. Remove it in the Twilio Console`);
      }
    }
  }

  async function verify(ctx: CheckContext, keyId: string, keyValue: string): Promise<void> {
    const { report, env } = ctx;
    const item = `${ROW}: a status callback signed with the shared key`;
    const recorder = await ctx.recorder();
    let callSid: string | undefined;
    // Placed once and never retried: a second request would be a second call. The hangup is registered
    // for Ctrl+C (which skips the `finally` below) before the request is sent. TimeLimit bounds the
    // call's length on Twilio's side (QUESTIONS.md Q14); the hangup in `finally` does not depend on it.
    const placed = placeCall(ctx, {
      To: env.P0_CALLEE_NUMBER,
      From: env.P0_TWILIO_NUMBER,
      Twiml: sayAndHangUp('This is a phase zero test call. Goodbye.'),
      Timeout: 30,
      TimeLimit: 30,
      StatusCallback: `${env.P0_PUBLIC_URL}${STATUS_PATH}`,
      StatusCallbackEvent: STATUS_EVENTS,
      StatusCallbackMethod: 'POST',
    });
    const forget = placed.forget;
    try {
      const created = await placed.created;
      callSid = str(created.json, 'sid');
      if (!created.ok || callSid === undefined) {
        report.fail(item, `Twilio did not place the call: ${problem(ctx, created)}`);
        return;
      }
      ctx.say('  Calling the callee; answer or let it ring out.');
      await pollCallEnd(ctx, callSid, pollTries, pollMs);
      await ctx.sleep(graceMs);
      const sid = callSid;
      const callbacks = recorder.hooks().filter((hook) => hook.path === STATUS_PATH && hook.params.CallSid === sid);
      if (callbacks.length === 0) {
        report.fail(item, 'no status callback arrived for the call');
        return;
      }
      const withSettings = callbacks.filter(
        (hook) => hook.headers['x-twilio-webhooks-signature-settings'] !== undefined,
      );
      if (withSettings.length === 0) {
        report.fail(
          item,
          `none of the ${callbacks.length} status callback(s) carried X-Twilio-Webhooks-Signature-Settings, so Twilio still signed with the auth token; no rule covers this URL yet`,
        );
        return;
      }
      report.pass(
        `${ROW}: the callback names its key`,
        `${withSettings.length} of ${callbacks.length} status callback(s) carried X-Twilio-Webhooks-Signature-Settings`,
      );
      let good = 0;
      const seen = new Set<string>();
      for (const hook of withSettings) {
        const settings = twilioSignatureSettings(hook.headers['x-twilio-webhooks-signature-settings']);
        if (settings === null) continue;
        seen.add(`key ${settings.key === keyId ? 'as given' : 'NOT the one given'}, ${settings.algorithm}`);
        // A status callback is a form POST with no query, so its parameters are the signed ones.
        if (
          verifyTwilioSignature(keyValue, hook.url, hook.params, hook.headers['x-twilio-signature'], settings.algorithm)
        )
          good += 1;
      }
      const detail = `${good} of ${withSettings.length} verified with the shared key (${[...seen].join('; ') || 'settings header not understood'})`;
      if (good === withSettings.length) report.pass(item, detail);
      else
        report.fail(
          item,
          `${detail}. The check signs the URL and the sorted form parameters and compares base64 with X-Twilio-Signature, as for the auth token; the notes do not say whether a shared key signs the same text`,
        );
    } finally {
      await endCallQuietly(ctx, callSid);
      forget();
    }
  }

  async function run(ctx: CheckContext): Promise<void> {
    const { report, env } = ctx;
    report.note(
      ROW,
      "documented answer: yes. Through the Webhooks configuration API, Twilio can sign with a shared key that is separate from the account's auth token (HMAC-SHA256 preferred; the header X-Twilio-Webhooks-Signature-Settings names the key and algorithm), or authenticate with OAuth 2.0, Basic or Digest",
    );
    const keys = new TwilioApi(
      new NamesOnlyWriter(ctx),
      env.TWILIO_ACCOUNT_SID,
      env.TWILIO_API_KEY_SID,
      env.TWILIO_API_KEY_SECRET,
      options.fetch ?? fetch,
    );
    const removal = flag(ctx.args, 'remove');
    if (removal !== undefined) {
      await remove(ctx, keys, removal);
      return;
    }
    await readOnly(ctx, keys);
    if (flag(ctx.args, 'create') !== undefined) await create(ctx, keys);

    const keyId = flag(ctx.args, 'verify-key-id');
    const keyEnv = flag(ctx.args, 'key-env');
    if (keyId === undefined && keyEnv === undefined) return;
    // The key is read here and handed to the HMAC only: it is added to nothing and never printed.
    const keyValue = keyEnv === undefined ? undefined : (options.processEnv ?? process.env)[keyEnv];
    if (keyId === undefined || keyId === '' || keyValue === undefined || keyValue === '') {
      report.fail(
        `${ROW}: a status callback signed with the shared key`,
        'give both --verify-key-id=ID and --key-env=NAME, where NAME is an environment variable that holds the shared key',
      );
      return;
    }
    await verify(ctx, keyId, keyValue);
  }

  return {
    name: 'twilio-signature',
    row: "Twilio: a webhook signature method that doesn't need the stored auth token",
    proves:
      'Twilio can sign webhooks with a shared key instead of the auth token; with --verify-key-id and --key-env, that a real callback verifies with that key. --create makes a key, setting and rule; --remove=<ids> deletes them.',
    operator: 'With --verify-key-id: answer the callee phone or let it ring out.',
    needs: [
      'P0_PUBLIC_URL',
      'TWILIO_ACCOUNT_SID',
      'TWILIO_API_KEY_SID',
      'TWILIO_API_KEY_SECRET',
      'P0_TWILIO_NUMBER',
      'P0_CALLEE_NUMBER',
    ],
    places_call: true,
    run: reporting(ROW, run),
  };
}

export const twilioSignature: Check = makeTwilioSignature();
