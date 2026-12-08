// What the Twilio checks share: reading vendor answers defensively, saving and restoring the test
// trunk, waiting for a call to end, and TwiML. Every wait takes its duration from the caller, so the
// tests run in milliseconds.

import { writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CheckContext } from '../context.ts';
import { type Env, type EnvName, readRawEnv, requireEnv } from '../env.ts';
import { field, num, str, type VendorResponse } from '../http.ts';
import type { Hook, HookAnswer, Recorder } from '../recorder.ts';
import { escapeXml, type Params, TWILIO_TRUNKING, type TwilioApi } from '../twilio.ts';

/** Where the operator keeps the variables (.env.example says so). */
export const ENV_FILE = fileURLToPath(new URL('../../.env.local', import.meta.url));

export const STATUS_EVENTS: readonly string[] = ['initiated', 'ringing', 'answered', 'completed'];
/** The call statuses after which nothing more happens (Twilio's call resource page). */
export const FINAL_STATUSES: ReadonlySet<string> = new Set(['completed', 'failed', 'busy', 'no-answer', 'canceled']);
/** An address that resolves nowhere (RFC 6761 reserves .invalid), so Twilio gets no SIP answer from it. */
export const UNREACHABLE_SIP = 'sip:phase0-unreachable.invalid;transport=tls';
export const TEST_NAME = 'phase0-test';

export type Json = Record<string, unknown>;

export function isRecord(value: unknown): value is Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The items of a list answer. Twilio names the array after the resource (`origination_urls`); when
 * that name is absent, the first array in the answer is taken, because the list shapes were not in
 * the documentation notes these scripts were written from.
 */
export function listOf(json: unknown, key: string): Json[] {
  const named = field(json, key);
  const found = Array.isArray(named) ? named : isRecord(json) ? Object.values(json).find(Array.isArray) : undefined;
  return Array.isArray(found) ? found.filter(isRecord) : [];
}

/** The status and the vendor's own error text, with numbers and identifiers replaced. */
export function problem(ctx: CheckContext, res: VendorResponse): string {
  const message = str(res.json, 'message') ?? str(res.json, 'error', 'message') ?? res.text.slice(0, 300);
  return `HTTP ${res.status}${message === '' ? '' : `: ${ctx.redactor.text(message)}`}`;
}

export class VendorError extends Error {}

/** The answer when it is a success; otherwise throws what the vendor said. */
export function expectOk(ctx: CheckContext, what: string, res: VendorResponse): VendorResponse {
  if (!res.ok) throw new VendorError(`${what}: ${problem(ctx, res)}`);
  return res;
}

/** Wraps a check's body so that it always ends with a finding, even when a request throws. */
export function reporting(
  item: string,
  body: (ctx: CheckContext) => Promise<void>,
): (ctx: CheckContext) => Promise<void> {
  return async (ctx) => {
    try {
      await body(ctx);
    } catch (error) {
      ctx.report.fail(item, ctx.redactor.text(error instanceof Error ? error.message : String(error)));
    }
  };
}

/**
 * A variable a check can do without. The context holds only the variables in `needs`, and those are
 * required, so an optional one is read from the shell and the file here.
 */
export function optionalEnv<K extends EnvName>(ctx: CheckContext, name: K): Env[K] | undefined {
  const held = (ctx.env as Partial<Env>)[name];
  if (held !== undefined) return held;
  const raw = readRawEnv(ENV_FILE);
  if (raw[name] === undefined) return undefined;
  return requireEnv(raw, [name])[name];
}

// ---- Webhooks ----------------------------------------------------------------------------------

/**
 * A webhook that already arrived since `sinceMs`, or the next one; null after `timeoutMs`. Looking
 * back first means a webhook that came in while the script was busy is not missed.
 */
export async function awaitHook(
  recorder: Recorder,
  match: (hook: Hook) => boolean,
  timeoutMs: number,
  what: string,
  sinceMs = 0,
): Promise<Hook | null> {
  const already = recorder.hooks().find((hook) => hook.ms >= sinceMs && match(hook));
  if (already !== undefined) return already;
  try {
    return await recorder.next(match, timeoutMs, what);
  } catch {
    return null;
  }
}

/** OpenAI's incoming-call webhook, under its current name or the deprecated one. */
export function isIncomingWebhook(hook: Hook): boolean {
  const type = str(hook.json, 'type');
  return hook.path === '/hooks/openai' && (type === 'live.transport.incoming' || type === 'live.call.incoming');
}

/** How far OpenAI's clock and this machine's may differ before a webhook counts as older than the run. */
export const CREATED_TOLERANCE_MS = 5_000;

/** When the run began (the recording's first moment), in milliseconds since the epoch. */
export function runStart(ctx: CheckContext): number {
  return Date.now() - ctx.writer.elapsed();
}

/**
 * Whether the webhook's event was created during this run. OpenAI retries a delivery for up to 72
 * hours, so a webhook left over from an earlier run can arrive in the middle of this one; its
 * `created_at` (seconds since the epoch, or milliseconds) gives it away. A webhook without `created_at` is not trusted.
 */
export function createdDuringRun(ctx: CheckContext, hook: Hook): boolean {
  const created = num(hook.json, 'created_at');
  if (created === undefined) return false;
  // Seconds are documented. A value above 1e11 cannot be seconds (that is the year 5138), so it is
  // read as milliseconds: an old event must not pass as new because its clock counts in another unit.
  const createdMs = created > 1e11 ? created : created * 1000;
  return createdMs >= runStart(ctx) - CREATED_TOLERANCE_MS;
}

export interface IncomingWait {
  /** The finding's item for webhooks that are turned away. */
  item: string;
  timeoutMs: number;
  /** Only webhooks that arrived at or after this (milliseconds since the run began). */
  sinceMs: number;
  /** What, beyond being created during this run, makes a webhook the one waited for. */
  accept?: (hook: Hook) => boolean;
  /** Webhooks to pass over in silence, such as a repeat delivery for a session already dealt with. */
  ignore?: (hook: Hook) => boolean;
}

/**
 * Waits for this run's incoming-call webhook. Every other incoming-call webhook that arrives
 * meanwhile (created before the run, or not accepted by `accept`) is reported as a NOTE and its
 * session is rejected with 486 (busy here), so that a call the check did not ask for is never
 * answered. Returns the webhook and how many were turned away; the webhook is null after `timeoutMs`.
 */
export async function awaitIncoming(
  ctx: CheckContext,
  recorder: Recorder,
  wait: IncomingWait,
): Promise<{ hook: Hook | null; turnedAway: Hook[] }> {
  const deadline = ctx.writer.elapsed() + wait.timeoutMs;
  const examined = new Set<Hook>();
  const turnedAway: Hook[] = [];
  for (;;) {
    const left = deadline - ctx.writer.elapsed();
    const hook = await awaitHook(
      recorder,
      (candidate) => isIncomingWebhook(candidate) && !examined.has(candidate) && wait.ignore?.(candidate) !== true,
      Math.max(left, 0),
      "OpenAI's incoming-call webhook",
      wait.sinceMs,
    );
    if (hook === null) return { hook: null, turnedAway };
    examined.add(hook);
    const fresh = createdDuringRun(ctx, hook);
    if (fresh && wait.accept?.(hook) !== false) return { hook, turnedAway };
    turnedAway.push(hook);
    const sessionId = str(hook.json, 'data', 'session_id');
    let outcome = 'it had no data.session_id, so nothing was rejected';
    if (sessionId !== undefined) {
      try {
        const res = await ctx.live.reject(sessionId, 486);
        outcome = res.ok
          ? 'its session was rejected with 486'
          : `rejecting its session with 486 answered ${problem(ctx, res)}`;
      } catch (error) {
        outcome = `rejecting its session failed (${ctx.redactor.text(error instanceof Error ? error.message : String(error))})`;
      }
    }
    ctx.report.note(
      wait.item,
      `an incoming-call webhook that is not this run's arrived and was not used: ${
        fresh
          ? 'it does not match what this check sent'
          : 'its created_at is absent or from before the run began, so it is a late delivery for an earlier call'
      }; ${outcome}`,
    );
  }
}

/** The SIP headers of an incoming-call webhook, names in lower case. */
export function sipHeaders(hook: Hook): Array<{ name: string; value: string }> {
  const list = field(hook.json, 'data', 'sip_headers');
  if (!Array.isArray(list)) return [];
  return list.flatMap((item) => {
    const name = str(item, 'name');
    return name === undefined ? [] : [{ name: name.toLowerCase(), value: str(item, 'value') ?? '' }];
  });
}

/** The wall-clock time a webhook arrived, in milliseconds since the epoch. */
export function hookTime(ctx: CheckContext, hook: Hook): number {
  return Date.now() - (ctx.writer.elapsed() - hook.ms);
}

/** One finding for how many Twilio webhooks since `sinceMs` carried a signature that verified. */
export function reportTwilioSignatures(ctx: CheckContext, hooks: readonly Hook[], sinceMs = 0): void {
  const twilio = hooks.filter((hook) => hook.vendor === 'twilio' && hook.ms >= sinceMs);
  const verified = twilio.filter((hook) => hook.verified === true).length;
  const failed = twilio.filter((hook) => hook.verified === false);
  const unchecked = twilio.length - verified - failed.length;
  const item = 'Twilio webhook signatures';
  const counts = `${verified} verified, ${failed.length} failed, ${unchecked} not checked, of ${twilio.length}`;
  if (twilio.length === 0) ctx.report.note(item, 'no Twilio webhook arrived');
  else if (failed.length > 0)
    ctx.report.fail(item, `${counts}; failed on ${[...new Set(failed.map((hook) => hook.path))].join(', ')}`);
  else if (unchecked > 0) ctx.report.note(item, `${counts} (the recorder held no key for the ones not checked)`);
  else ctx.report.pass(item, counts);
}

// ---- Calls -------------------------------------------------------------------------------------

/** When a call record says the call started, in milliseconds since the epoch. Twilio gives whole seconds. */
export function callStart(json: unknown): number | undefined {
  const text = str(json, 'start_time') ?? str(json, 'date_created');
  const ms = text === undefined ? Number.NaN : Date.parse(text);
  return Number.isFinite(ms) ? ms : undefined;
}

export interface CallEnd {
  ended: boolean;
  /** The last status read; undefined when the answer had none. */
  status: string | undefined;
  json: unknown;
}

/** Reads the call until it has ended, at most `tries` times, `intervalMs` apart. */
export async function pollCallEnd(ctx: CheckContext, sid: string, tries: number, intervalMs: number): Promise<CallEnd> {
  let last: CallEnd = { ended: false, status: undefined, json: null };
  for (let i = 0; i < tries; i += 1) {
    const res = await ctx.twilio.call(sid);
    const status = str(res.json, 'status');
    last = { ended: status !== undefined && FINAL_STATUSES.has(status), status, json: res.json };
    if (last.ended) return last;
    await ctx.sleep(intervalMs);
  }
  return last;
}

/** Hangs a call up and never throws: it runs in `finally` blocks. */
export async function endCallQuietly(ctx: CheckContext, sid: string | undefined): Promise<void> {
  if (sid === undefined) return;
  try {
    const res = await ctx.twilio.endCall(sid);
    // The real SID: this line goes to the terminal only, and the operator may have to end the call by hand.
    if (!res.ok) ctx.say(`  Hanging up ${sid} answered ${problem(ctx, res)}`);
  } catch (error) {
    ctx.say(`  Hanging up failed: ${ctx.redactor.text(error instanceof Error ? error.message : String(error))}`);
  }
}

/** A call being placed through Twilio's Calls API, with its hangup already registered for an interrupt. */
export interface PlacedCall {
  /** The answer of the one request that places the call. */
  created: Promise<VendorResponse>;
  /** Removes the interrupt registration, once the check has hung the call up itself. */
  forget(): void;
}

/**
 * Places a call with exactly one request. The hangup is registered for an interrupt BEFORE the
 * request is sent and waits for its answer, so a run stopped while the request is in flight still
 * hangs up the call that request places. Without that the cleanup would find no SID, the process
 * would exit, and only TimeLimit would end the call.
 */
export function placeCall(ctx: CheckContext, params: Params): PlacedCall {
  let created: Promise<VendorResponse> | undefined;
  const forget = ctx.onInterrupt(async () => {
    // When the run is already stopped, this runs at once, before the request below is made: one
    // turn later it is.
    await Promise.resolve();
    let sid: string | undefined;
    try {
      sid = str((await created)?.json, 'sid');
    } catch {
      // The request got no answer, so there is no SID to hang up.
    }
    await endCallQuietly(ctx, sid);
  });
  created = ctx.twilio.createCall(params);
  // The check awaits it too; this only keeps a failure from being reported as unhandled meanwhile.
  created.catch(() => {});
  return { created, forget };
}

// ---- TwiML -------------------------------------------------------------------------------------

export function twiml(inner: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${inner}</Response>`;
}
export function xmlAnswer(body: string): HookAnswer {
  return { status: 200, headers: { 'content-type': 'text/xml' }, body };
}
/** Attributes with their values escaped: ` name="value"` for each. */
export function attrs(values: Readonly<Record<string, string | number>>): string {
  return Object.entries(values)
    .map(([name, value]) => ` ${name}="${escapeXml(String(value))}"`)
    .join('');
}
/** A sentence, then the call ends: the whole of a call that only needs to ring and be answered. */
export function sayAndHangUp(text: string): string {
  return `<Response><Say>${escapeXml(text)}</Say><Hangup/></Response>`;
}

// ---- The trunk ---------------------------------------------------------------------------------

export interface OriginationUrl {
  sipUrl: string;
  priority: number;
  weight: number;
  enabled: boolean;
  friendlyName: string;
}
export interface TrunkState {
  trunkSid: string;
  origination: OriginationUrl[];
  disasterRecoveryUrl: string;
  disasterRecoveryMethod: string;
}

export function trunkUrl(trunkSid: string): string {
  return `${TWILIO_TRUNKING}/Trunks/${trunkSid}`;
}

function numberOr(value: unknown, fallback: number): number {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : fallback;
}

async function originationRecords(ctx: CheckContext, trunkSid: string): Promise<Json[]> {
  const res = expectOk(
    ctx,
    'Reading the origination URLs',
    await ctx.twilio.get(`${trunkUrl(trunkSid)}/OriginationUrls`),
  );
  return listOf(res.json, 'origination_urls');
}

async function readOrigination(ctx: CheckContext, trunkSid: string): Promise<OriginationUrl[]> {
  return (await originationRecords(ctx, trunkSid)).flatMap((item): OriginationUrl[] => {
    const sipUrl = str(item, 'sip_url');
    if (sipUrl === undefined) return [];
    return [
      {
        sipUrl,
        priority: numberOr(item.priority, 10),
        weight: numberOr(item.weight, 10),
        enabled: item.enabled !== false,
        friendlyName: str(item, 'friendly_name') ?? sipUrl,
      },
    ];
  });
}

/** The trunk's origination URLs and disaster recovery settings as they are now. */
export async function readTrunkState(ctx: CheckContext, trunkSid: string): Promise<TrunkState> {
  const trunk = expectOk(ctx, 'Reading the trunk', await ctx.twilio.get(trunkUrl(trunkSid)));
  return {
    trunkSid,
    origination: await readOrigination(ctx, trunkSid),
    disasterRecoveryUrl: str(trunk.json, 'disaster_recovery_url') ?? '',
    disasterRecoveryMethod: str(trunk.json, 'disaster_recovery_method') ?? 'POST',
  };
}

export const TRUNK_BEFORE_FILE = 'trunk-before.json';

/**
 * Where the trunk's saved state goes: next to the run folder, not in it. The file holds real values
 * (the project ID, the tunnel's address), and the run folder is what gets copied to phase0/fixtures
 * once it has been read; a file beside it stays under phase0/runs, which git ignores.
 */
export function trunkBeforeFile(ctx: CheckContext): string {
  return join(dirname(ctx.writer.dir), `${basename(ctx.writer.dir)}.${TRUNK_BEFORE_FILE}`);
}

/** What `guardTrunk` keeps for a run: whether the restore has begun, and the check's changes in flight. */
interface TrunkGuard {
  restoring: Promise<void> | undefined;
  writes: Set<Promise<void>>;
}
const guards = new WeakMap<CheckContext, TrunkGuard>();

/**
 * One request that changes the trunk. Once the restore has begun, a change that comes from the check
 * (not from the restore) is refused: the check may still be running after an interrupt, and what it
 * writes then would land on top of the restored trunk.
 */
async function trunkWrite(ctx: CheckContext, restoring: boolean, send: () => Promise<VendorResponse>) {
  const guard = guards.get(ctx);
  if (guard === undefined || restoring) return send();
  if (guard.restoring !== undefined)
    throw new VendorError('the trunk is being put back, so the check changes it no further');
  // Entered in the list before the request is sent, so a restore that begins at any moment sees it.
  let done = (): void => {};
  const pending = new Promise<void>((resolve) => {
    done = resolve;
  });
  guard.writes.add(pending);
  try {
    return await send();
  } finally {
    guard.writes.delete(pending);
    done();
  }
}

/**
 * Call this after `readTrunkState` and before the first change to the trunk. It writes the saved
 * state next to the run folder and registers the restore for an interrupt, so that a run stopped with
 * Ctrl+C still puts the trunk back. Returns the restore, which the check calls in its `finally`: it is
 * one restore however often and from wherever it is called (the check and an interrupt at the same
 * moment share it), and it removes the registration when it is done.
 */
export function guardTrunk(ctx: CheckContext, state: TrunkState): () => Promise<void> {
  // Real values on purpose, not stand-ins: if the script dies before it restores the trunk, the
  // operator needs the exact addresses to put it back by hand.
  const file = trunkBeforeFile(ctx);
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
  ctx.say(`  The trunk's settings as they are now were saved to ${file}`);
  const guard: TrunkGuard = { restoring: undefined, writes: new Set() };
  guards.set(ctx, guard);
  let forget = (): void => {};
  const restore = (): Promise<void> => {
    guard.restoring ??= (async () => {
      // A change the check has in flight is let land first; it starts no other (`trunkWrite`).
      await Promise.all([...guard.writes]);
      await restoreTrunk(ctx, state);
      forget();
    })();
    return guard.restoring;
  };
  forget = ctx.onInterrupt(restore);
  return restore;
}

async function writeOriginationUrls(
  ctx: CheckContext,
  trunkSid: string,
  urls: readonly OriginationUrl[],
  restoring: boolean,
): Promise<void> {
  for (const item of await originationRecords(ctx, trunkSid)) {
    const sid = str(item, 'sid');
    if (sid === undefined) continue;
    expectOk(
      ctx,
      'Removing an origination URL',
      await trunkWrite(ctx, restoring, () => ctx.twilio.delete(`${trunkUrl(trunkSid)}/OriginationUrls/${sid}`)),
    );
  }
  for (const url of urls) {
    expectOk(
      ctx,
      'Adding an origination URL',
      await trunkWrite(ctx, restoring, () =>
        ctx.twilio.post(`${trunkUrl(trunkSid)}/OriginationUrls`, {
          FriendlyName: url.friendlyName,
          SipUrl: url.sipUrl,
          Priority: url.priority,
          Weight: url.weight,
          Enabled: url.enabled,
        }),
      ),
    );
  }
}

async function writeDisasterRecovery(
  ctx: CheckContext,
  trunkSid: string,
  url: string,
  method: string,
  restoring: boolean,
): Promise<VendorResponse> {
  return expectOk(
    ctx,
    'Setting the disaster recovery URL',
    await trunkWrite(ctx, restoring, () =>
      ctx.twilio.post(trunkUrl(trunkSid), { DisasterRecoveryUrl: url, DisasterRecoveryMethod: method }),
    ),
  );
}

/** Removes every origination URL of the trunk, then adds the given ones. */
export function setOriginationUrls(
  ctx: CheckContext,
  trunkSid: string,
  urls: readonly OriginationUrl[],
): Promise<void> {
  return writeOriginationUrls(ctx, trunkSid, urls, false);
}

export function setDisasterRecovery(
  ctx: CheckContext,
  trunkSid: string,
  url: string,
  method: string,
): Promise<VendorResponse> {
  return writeDisasterRecovery(ctx, trunkSid, url, method, false);
}

function originationKey(url: OriginationUrl): string {
  return JSON.stringify([url.sipUrl, url.priority, url.weight, url.enabled]);
}

/**
 * Puts the trunk back as `readTrunkState` found it, reads it again to see that it is, and reports the
 * outcome. Never throws: it runs in `finally` blocks and after an interrupt. Every part is tried even
 * when an earlier one fails.
 */
export async function restoreTrunk(ctx: CheckContext, state: TrunkState): Promise<void> {
  let failures: string[] = [];
  const attempt = async (step: () => Promise<void>): Promise<boolean> => {
    try {
      await step();
      return true;
    } catch (error) {
      failures.push(ctx.redactor.text(error instanceof Error ? error.message : String(error)));
      return false;
    }
  };
  // Twice at most: when the trunk read back is not the saved one (a request of the check's that was
  // still under way landed in between, say), the whole sequence is run once more.
  for (let round = 0; round < 2; round += 1) {
    failures = [];
    await attempt(() => writeOriginationUrls(ctx, state.trunkSid, state.origination, true));
    await attempt(async () => {
      const res = await writeDisasterRecovery(
        ctx,
        state.trunkSid,
        state.disasterRecoveryUrl,
        state.disasterRecoveryMethod,
        true,
      );
      // Twilio's documentation does not say that an empty DisasterRecoveryUrl clears the setting, so a
      // 200 is not enough: the trunk in the answer must show the saved value.
      const now = str(res.json, 'disaster_recovery_url') ?? '';
      if (now !== state.disasterRecoveryUrl)
        throw new Error(
          state.disasterRecoveryUrl === ''
            ? 'Twilio accepted the request, but the trunk still has a disaster recovery URL; clear it in the Console'
            : 'Twilio accepted the request, but the trunk does not show the saved disaster recovery URL',
        );
    });
    const same = await attempt(async () => {
      const now = (await readOrigination(ctx, state.trunkSid)).map(originationKey).sort();
      const saved = state.origination.map(originationKey).sort();
      if (JSON.stringify(now) !== JSON.stringify(saved))
        throw new Error(
          `read back, the trunk has ${now.length} origination URL(s) that are not the ${saved.length} saved`,
        );
    });
    if (same) break;
  }
  const summary = `${state.origination.length} origination URL(s) and the disaster recovery URL (${
    state.disasterRecoveryUrl === '' ? 'none' : 'as it was'
  })`;
  if (failures.length === 0) {
    ctx.report.pass('Trunk restored', `${summary}, read back from Twilio`);
    return;
  }
  ctx.report.fail('Trunk restored', `could not put back ${summary}: ${failures.join('; ')}. Restore it by hand.`);
  // The operator needs the real addresses to repair the trunk, so these go to the terminal only.
  ctx.say(`  The trunk (${state.trunkSid}) had these origination URLs:`);
  for (const url of state.origination) ctx.say(`    ${url.sipUrl} (priority ${url.priority}, weight ${url.weight})`);
  ctx.say(
    `  Its disaster recovery URL was ${state.disasterRecoveryUrl === '' ? 'not set' : `${state.disasterRecoveryUrl} (${state.disasterRecoveryMethod})`}.`,
  );
  ctx.say(`  The same is in ${trunkBeforeFile(ctx)}, when the check saved it there.`);
}

/**
 * Whether the number is attached to the trunk, so that calls to it go to the origination URLs. The
 * trunk's list is matched by the number's SID, as twilio-setup does when it attaches: the notes these
 * scripts were written from do not say that the list's items carry the number itself.
 */
export async function numberOnTrunk(ctx: CheckContext, trunkSid: string, e164: string): Promise<boolean> {
  const held = expectOk(ctx, 'Looking up the Twilio number', await ctx.twilio.incomingNumber(e164));
  const sid = str(listOf(held.json, 'incoming_phone_numbers')[0], 'sid');
  if (sid === undefined) return false;
  const res = expectOk(
    ctx,
    "Reading the trunk's phone numbers",
    await ctx.twilio.get(`${trunkUrl(trunkSid)}/PhoneNumbers`),
  );
  return listOf(res.json, 'phone_numbers').some((item) => str(item, 'sid') === sid);
}

export const ATTACH_HINT =
  'the Twilio number is not attached to the test trunk; run `twilio-setup --attach-number` first (it changes where calls to that number go)';

export type { TwilioApi };
