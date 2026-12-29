// One call a runner copy holds (6.2 "Call runner"; 9.1; 10.2; 14.5): it follows the call at its
// engine, with the call's own engine and credential (7.5 "Per call"), and feeds each event, from
// `follow` and from the webhook events call setup delivered (contracts Q260), to one handler, once
// per event ID. Work for the call runs one piece at a time, in order: events, timer checks, polls.
//
// Every write starts with `fence` (leases.ts), so a copy whose lease was taken writes nothing more.

import { domain, type Services } from '@devresponse/voice-api-kit';
import {
  CALL_TIMING,
  CALLER_VERIFICATION,
  type CallCommandPayload,
  CallCommandPayloadSchema,
  type CallContext,
  type CallId,
  type CredentialBinding,
  type E164,
  INBOUND_CALLER_LEFT_WITHIN_MS,
  type InboundAnsweredBy,
  isVendorError,
  type LiveSession,
  METRICS,
  type OrgId,
  type OrgTransaction,
  type VoiceEngine,
  type VoiceEvent,
  VoiceEventSchema,
} from '@devresponse/voice-contracts';
import { countMetric, type Logger, recordDuration } from '@devresponse/voice-core';
import { withOrg } from '@devresponse/voice-db';
import { sql } from 'kysely';
import { answerQuestion, NO_ANSWER } from './delegation.ts';
import { finishCall } from './finish.ts';
import { fence, LeaseLostError, releaseLease } from './leases.ts';
import { Limiter } from './limiter.ts';
import { type CallRunState, readState, rememberId } from './state.ts';
import { type Direction, scoped } from './tables.ts';
import {
  greetingNudge,
  LIMIT_WARNING,
  NO_MINUTES_WRAP_UP,
  pinOutcome,
  type RunnerOutcome,
  transferFailed,
  transferFailureReason,
} from './texts.ts';
import { backoffMs, FINISH_ATTEMPTS, HANGUP_ATTEMPTS, type RunnerTimings } from './timing.ts';
import { errorName, paidBy, withTimeout } from './util.ts';

/** What a held call needs from its runner copy. */
export interface HeldCallOptions {
  services: Services;
  holder: string;
  orgId: OrgId;
  callId: CallId;
  epoch: number;
  state: Record<string, unknown>;
  timings: RunnerTimings;
  /** Client delegation is allowed (env RUNNER_CLIENT_DELEGATION). */
  delegation: boolean;
  /** Called once the copy no longer holds the call: finished, lost or given back. */
  onDone: (call: HeldCall) => void;
  /**
   * The copy's cap on transactions at once, shared by every call it holds (review item 15). Default:
   * one of the call's own.
   */
  limiter?: Limiter;
}

/** The call's row and what following it needs, read once when the lease is taken. */
interface CallInfo {
  agentId: string;
  direction: 'inbound' | 'outbound';
  fromNumber: string | null;
  toNumber: string;
  engine: string;
  engineCallId: string | null;
  credentialId: string | null;
  credentialVersion: number | null;
  taskId: string | null;
  startedAtMs: number;
  answeredAtMs: number | null;
  /**
   * Whether the record says the call was answered (`answered_at`). An inbound call handed over by call
   * setup always is; one the orphan sweep handed over after setup's hand-over failed is not (orphans.ts).
   */
  answeredInRecord: boolean;
  orgName: string;
  greeting: string | null;
  language: string;
  /** One past the call's last turn in calls.turns: the least `turnSeq` may be (review item 38). */
  nextTurnSeq: number;
}

/**
 * The end the copy decided on and hasn't recorded yet (review item 2). While it is set, the call takes
 * no more events or commands; a finish that fails is tried again on a later tick, with backoff, and
 * after FINISH_ATTEMPTS the copy gives the call back for a sweep to finish it.
 */
interface Ending {
  outcome: RunnerOutcome | null;
  endCommandId: string | null;
  answeredBy: InboundAnsweredBy | null;
  attempts: number;
  retryAt: number;
  inFlight: boolean;
}

/** A speaker's words not yet made a turn (QUESTIONS.md Q5). */
interface PartialTurn {
  who: 'caller' | 'agent';
  text: string;
  atMs: number;
  lastMs: number;
  ids: string[];
}

interface PendingCommand {
  id: string;
  status: 'queued' | 'running';
  payload: CallCommandPayload;
}

export class HeldCall {
  readonly orgId: OrgId;
  readonly callId: CallId;
  readonly epoch: number;
  readonly #o: HeldCallOptions;
  readonly #log: Logger;
  #state: CallRunState;
  #info: CallInfo | null = null;
  #engine: VoiceEngine | null = null;
  #session: LiveSession | null = null;
  #queue: Promise<void> = Promise.resolve();
  /** Set once the copy stops holding the call; nothing runs after. */
  #done = false;
  #ending: Ending | null = null;
  readonly #limiter: Limiter;
  /** Work queued and not started yet, so timers that fire while it waits add no more (review item 15). */
  #queuedTick: Promise<void> | null = null;
  #queuedPoll: Promise<void> | null = null;
  #queuedSave: Promise<void> | null = null;
  #seen: Set<string>;
  #partial: PartialTurn | null = null;
  #commands: PendingCommand[] = [];
  #keypad: { digits: string; startedAt: number; lastKeyAt: number | null } | null = null;
  #lastSpeechAt: number;
  #lastAgentSpeechAt = Number.NEGATIVE_INFINITY;
  #lastNudgeAt = Number.NEGATIVE_INFINITY;
  #hangingUp = false;
  #hangUpAttempts = 0;
  #hangUpRetryAt = Number.NEGATIVE_INFINITY;
  #refollowAt: number | null = null;
  /** Recent turns, for client delegation's context. */
  readonly #transcript: Array<{ who: 'caller' | 'agent'; text: string }> = [];

  constructor(options: HeldCallOptions) {
    this.#o = options;
    this.orgId = options.orgId;
    this.callId = options.callId;
    this.epoch = options.epoch;
    this.#log = options.services.logger.child({ org_id: options.orgId, call_id: options.callId, epoch: options.epoch });
    this.#limiter = options.limiter ?? new Limiter(1);
    this.#state = readState(options.state);
    this.#seen = new Set(this.#state.recentIds);
    this.#lastSpeechAt = this.#now();
  }

  /** This copy's name in `calls.state.holder`. */
  get holder(): string {
    return this.#o.holder;
  }

  /** Whether the copy still holds the call. */
  get active(): boolean {
    return !this.#done;
  }

  /** Reads the call, then follows it. Resolves once following has started or the call is done. */
  start(): Promise<void> {
    return this.#serial(() => this.#start());
  }

  /**
   * Checks the call's timers: nudge, silence, limits, the ring deadline, the keypad, commands, partial
   * turns, re-follow, and a finish to try again. A check already waiting in the queue serves this one.
   */
  tick(): Promise<void> {
    this.#queuedTick ??= this.#serial(() => {
      this.#queuedTick = null;
      return this.#tick();
    });
    return this.#queuedTick;
  }

  /**
   * Reads the call's commands, its keypad check and the webhook events delivered since the last read.
   * A read already waiting in the queue serves this one.
   */
  poll(): Promise<void> {
    this.#queuedPoll ??= this.#serial(() => {
      this.#queuedPoll = null;
      return this.#poll();
    });
    return this.#queuedPoll;
  }

  /**
   * Saves the state with a fenced write (which renews the lease too); a lost lease stops the call
   * here. The runner renews the lease itself beside the queue (runner.ts, `renew`), so a call whose
   * work is slow keeps it. A save already waiting in the queue serves this one.
   */
  save(): Promise<void> {
    this.#queuedSave ??= this.#serial(() => {
      this.#queuedSave = null;
      return this.#write(async () => {});
    });
    return this.#queuedSave;
  }

  /**
   * The runner found, renewing leases, that this copy no longer holds the call: another copy took it,
   * or its row went. Ignored while a finish is being recorded, which deletes the row itself.
   */
  leaseLost(): void {
    if (this.#done || this.#ending?.inFlight === true) return;
    this.#failed(new LeaseLostError(this.callId));
  }

  /**
   * Stops following without writing anything, as a crashed copy would: the lease lapses and another
   * copy takes the call (9.3). For shutdown after a drain timed out, and for tests.
   */
  async abandon(): Promise<void> {
    if (this.#done) return;
    this.#stop();
    await this.#session?.detach().catch(() => undefined);
  }

  // Serial work ------------------------------------------------------------------------------------

  #serial(work: () => Promise<void>): Promise<void> {
    const next = this.#queue.then(async () => {
      if (this.#done) return;
      try {
        await work();
      } catch (error) {
        this.#failed(error);
      }
    });
    this.#queue = next;
    return next;
  }

  #failed(error: unknown): void {
    if (error instanceof LeaseLostError) {
      this.#log.warn('lease lost: another runner copy holds the call');
      this.#stop();
      void this.#session?.detach().catch(() => undefined);
      return;
    }
    this.#log.error('call runner step failed', { error: errorName(error) });
  }

  #stop(): void {
    if (this.#done) return;
    this.#done = true;
    this.#o.onDone(this);
  }

  #now(): number {
    return this.#o.services.now().getTime();
  }

  /** One transaction as the organization, within the copy's cap on transactions at once. */
  #withOrg<T>(work: (tx: OrgTransaction) => Promise<T>): Promise<T> {
    return this.#limiter.run(() => withOrg(this.#o.services.db, this.orgId, work));
  }

  /** One fenced transaction as the organization: checks the lease, saves the state, then `work`. */
  async #write<T>(work: (tx: OrgTransaction) => Promise<T>): Promise<T> {
    return this.#withOrg(async (tx) => {
      await fence(tx, this, this.#o.timings.leaseMs, this.#state as unknown as Record<string, unknown>);
      return work(tx);
    });
  }

  /** An engine request, given up after `vendorTimeoutMs` (review item 15). */
  #vendor<T>(what: string, work: Promise<T>, late?: (value: T) => void): Promise<T> {
    return withTimeout(work, this.#o.timings.vendorTimeoutMs, this.#info?.engine ?? 'engine', what, late);
  }

  // Start ------------------------------------------------------------------------------------------

  async #start(): Promise<void> {
    try {
      await this.#begin();
    } catch (error) {
      if (error instanceof LeaseLostError) throw error;
      // Review item 3: a copy that couldn't start the call (a database or vendor error) gives it back,
      // so a sweep takes it again a little later, rather than holding a call it doesn't follow.
      this.#log.error('the call could not be started; it is given back for a later sweep', {
        error: errorName(error),
      });
      this.#info = null;
      await this.#withOrg((tx) => releaseLease(tx, this, this.#o.timings.startRetryMs)).catch((release: unknown) =>
        this.#log.warn('giving the call back failed; its lease lapses instead', { error: errorName(release) }),
      );
      this.#stop();
    }
  }

  async #begin(): Promise<void> {
    const { services } = this.#o;
    const info = await this.#withOrg((tx) => loadCall(tx, this.callId));
    if (info === null) {
      // Finished, or deleted, since the hand-over: nothing to follow. The row goes with the call.
      await this.#withOrg((tx) =>
        scoped(tx, (db) =>
          db
            .deleteFrom('calls.state')
            .where('call_id', '=', this.callId)
            .where(sql<boolean>`epoch = ${this.epoch}`)
            .execute(),
        ),
      );
      this.#stop();
      return;
    }
    // Review item 38: never a turn number the call already has, whatever state the last holder left.
    if (this.#state.turnSeq < info.nextTurnSeq) this.#state.turnSeq = info.nextTurnSeq;
    this.#info = info;
    if (!this.#state.initialized) {
      const effect = await this.#withOrg((tx) => domain(services, 'limits').effect(tx));
      this.#state.limitSeconds = effect.callLimitSeconds;
      this.#state.initialized = true;
      await this.#write(async () => {});
      // 7.6 "Cold spaces": best effort, once per call; it never throws.
      const knowledge = services.domains.knowledge;
      if (knowledge !== undefined) {
        await this.#withOrg((tx) => knowledge.warm(tx)).catch((error: unknown) =>
          this.#log.warn('knowledge warm-up failed', { error: errorName(error) }),
        );
      }
    }
    const engine = await this.#engineFor(info);
    if (engine === 'credential_gone') {
      // Review item 12: the credential was removed by its organization (QUESTIONS.md Q12). The call
      // may still run at the engine, under that account, but no copy can reach it: giving the call
      // back would only have the next sweep take it again, every second. Its record ends here.
      await this.#finish('engine_failed');
      return;
    }
    if (engine === null) {
      // An engine this build doesn't code: another copy's build may, once its lease is free again.
      await this.#withOrg((tx) => releaseLease(tx, this, this.#o.timings.startRetryMs));
      this.#stop();
      return;
    }
    this.#engine = engine;
    await this.#follow();
  }

  /** The call's own engine, bound to the call's own credential (7.5 "Per call"). */
  async #engineFor(info: CallInfo): Promise<VoiceEngine | 'credential_gone' | null> {
    const { services } = this.#o;
    let binding: CredentialBinding | undefined;
    if (info.credentialId !== null) {
      const credential = await domain(services, 'credentials').byId(
        info.credentialId,
        info.credentialVersion ?? undefined,
      );
      if (credential === null) {
        this.#log.error("the call's engine credential is gone; the call can't be followed, and is ended");
        return 'credential_gone';
      }
      binding = { credential };
    }
    const dependency = info.direction === 'inbound' ? 'voice.inbound' : 'voice.outbound';
    const engine = services.adapters.adapter(dependency, info.engine, binding);
    if (engine === null) this.#log.error('the call is on an engine this build does not code', { engine: info.engine });
    return engine;
  }

  async #follow(): Promise<void> {
    const info = this.#info;
    const engine = this.#engine;
    if (info === null || engine === null || this.#done) return;
    if (info.engineCallId === null) {
      if (info.direction === 'inbound') {
        // An inbound call the engine never took (an orphan, review item 16): nothing to follow.
        await this.#neverSeen(info);
        return;
      }
      // An outbound call whose leg the dialer hasn't recorded yet: try again shortly.
      this.#refollowAt = this.#now() + this.#o.timings.refollowMs;
      return;
    }
    try {
      const session = await this.#vendor(
        'follow',
        engine.follow(info.engineCallId, (event) => {
          void this.#serial(() => this.#handle(event, 'follow'));
        }),
        // A session that opens after the wait was given up is closed again; the re-follow opens another.
        (late) => void late.detach().catch(() => undefined),
      );
      this.#session = session;
      this.#refollowAt = null;
      void session.closed.then((close) => this.#serial(() => this.#closed(session, close.reason)));
      if (info.direction === 'inbound' && !info.answeredInRecord) await this.#recordAnswer(info);
    } catch (error) {
      if (isVendorError(error) && error.kind === 'not_found') {
        // The engine has no live call by that ID any more: it ended while nobody followed it.
        this.#log.info('the call is over at its engine');
        if (info.direction === 'inbound' && !info.answeredInRecord) await this.#neverSeen(info);
        else await this.#finish(null);
        return;
      }
      this.#log.warn('following the call failed; trying again', { error: errorName(error) });
      this.#refollowAt = this.#now() + this.#o.timings.refollowMs;
    }
  }

  /**
   * An inbound orphan (orphans.ts) is live at its engine: call setup's answer, whose write was lost
   * with the failed hand-over, is recorded now, from the call's start, with the `call.started` call
   * setup would have raised.
   */
  async #recordAnswer(info: CallInfo): Promise<void> {
    const at = new Date(info.startedAtMs);
    await this.#write((tx) =>
      scoped(tx, async (db) => {
        await db
          .updateTable('calls.calls')
          .set({ status: 'in_progress', answered_at: at })
          .where('id', '=', this.callId)
          .where('answered_at', 'is', null)
          .execute();
        await domain(this.#o.services, 'events').emit(tx, {
          type: 'call.started',
          data: { call_id: this.callId, agent_id: info.agentId, direction: 'inbound', task_id: null },
        });
      }),
    );
    info.answeredInRecord = true;
  }

  /**
   * An inbound orphan the engine has no live call for: nothing says it was ever answered or for how
   * long, so its record ends `failed`, unbilled (never the minutes since it started).
   */
  async #neverSeen(info: CallInfo): Promise<void> {
    info.answeredAtMs = null;
    await this.#finish('failed');
  }

  async #closed(session: LiveSession, reason: 'ended' | 'detached' | 'lost'): Promise<void> {
    if (this.#session !== session) return;
    this.#session = null;
    if (reason === 'ended') await this.#finish(null);
    else if (reason === 'lost') this.#refollowAt = this.#now() + this.#o.timings.refollowMs;
  }

  // Events -----------------------------------------------------------------------------------------

  async #handle(event: VoiceEvent, _source: 'follow' | 'webhook'): Promise<void> {
    if (this.#ending !== null) return;
    // Audio levels carry fresh IDs, even replayed ones (engine-gptlive Q19): never stored, never kept.
    if (event.type !== 'audio-level') {
      if (this.#seen.has(event.id)) return;
      this.#seen.add(event.id);
      // A transcript delta's ID is kept in calls.state only with the turn that holds its text
      // (#writeTurn): a copy that takes the call over then reads buffered text it never wrote again
      // from the engine's replay (QUESTIONS.md Q5).
      if (event.type !== 'said') rememberId(this.#state, event.id);
    }
    const now = this.#now();
    switch (event.type) {
      case 'started':
        return;
      case 'ringing':
        if (this.#state.runningTransfer === null) await this.#reportLeg(event);
        return;
      case 'answered':
        if (this.#state.runningTransfer !== null) await this.#transferAnswered();
        else await this.#answered(event);
        return;
      case 'failed':
        if (this.#state.runningTransfer !== null) await this.#transferFailed(transferFailureReason(event.sipCode));
        else await this.#legFailed(event);
        return;
      case 'said':
        this.#heard(event.who, now);
        if (event.who === 'agent') await this.#firstAgentAudio(now);
        await this.#said(event);
        return;
      case 'audio-level':
        if (event.rms >= this.#o.timings.speechRms) {
          this.#heard(event.who, now);
          if (event.who === 'agent') await this.#firstAgentAudio(now);
        }
        return;
      case 'key':
        await this.#key(event.key);
        return;
      case 'question':
        await this.#question(event.delegationId, event.text);
        return;
      case 'usage':
        await this.#usage(event.billedSeconds);
        return;
      case 'ended':
        await this.#finish(null);
        return;
    }
  }

  #heard(who: 'caller' | 'agent', now: number): void {
    this.#lastSpeechAt = now;
    if (who === 'agent') {
      this.#lastAgentSpeechAt = now;
      this.#state.agentSpoke = true;
    }
  }

  /**
   * The first of the agent's audio on the call (13.4 `voice.call.first_agent_audio`; QUESTIONS.md
   * Q16): saved in calls.state by a fenced write before it is recorded, so it is recorded once per
   * call, by the copy that saved it. Inbound calls only, from the moment Voice accepted the call.
   */
  async #firstAgentAudio(now: number): Promise<void> {
    if (this.#state.firstAgentAudioAt !== null) return;
    this.#state.firstAgentAudioAt = now;
    const info = this.#info;
    if (info === null || info.direction !== 'inbound' || info.answeredAtMs === null) return;
    await this.#write(async () => undefined);
    recordDuration(METRICS.FIRST_AGENT_AUDIO, now - info.answeredAtMs, { engine: info.engine });
  }

  // Turns (8 `calls.turns`; 10.9 `call.turn`) ------------------------------------------------------

  async #said(event: Extract<VoiceEvent, { type: 'said' }>): Promise<void> {
    const atMs = this.#atMs(event.at);
    if (this.#partial !== null && this.#partial.who !== event.who) await this.#flushTurn();
    if (event.final) {
      // A final event is the whole turn: what was buffered for the speaker is replaced by it.
      const ids = [...(this.#partial?.ids ?? []), event.id];
      const startedAt = this.#partial?.atMs ?? atMs;
      this.#partial = null;
      await this.#writeTurn(event.who, event.text, startedAt, ids);
      return;
    }
    if (this.#partial === null) this.#partial = { who: event.who, text: '', atMs, lastMs: this.#now(), ids: [] };
    this.#partial.text += event.text;
    this.#partial.lastMs = this.#now();
    this.#partial.ids.push(event.id);
  }

  async #flushTurn(): Promise<void> {
    const partial = this.#partial;
    this.#partial = null;
    if (partial !== null) await this.#writeTurn(partial.who, partial.text, partial.atMs, partial.ids);
  }

  async #writeTurn(who: 'caller' | 'agent', raw: string, atMs: number, ids: string[]): Promise<void> {
    for (const id of ids) rememberId(this.#state, id);
    const text = raw.trim();
    if (text === '') return;
    const seq = this.#state.turnSeq;
    this.#state.turnSeq = seq + 1;
    await this.#write((tx) =>
      scoped(tx, async (db) => {
        await db
          .insertInto('calls.turns')
          .values({ org_id: this.orgId, call_id: this.callId, seq, speaker: who, text, at_ms: atMs })
          .execute();
        await domain(this.#o.services, 'events').emit(tx, {
          type: 'call.turn',
          data: { call_id: this.callId, seq, speaker: who, text, at_ms: atMs },
        });
      }),
    );
    this.#transcript.push({ who, text });
    if (this.#transcript.length > 40) this.#transcript.shift();
  }

  /** Milliseconds into the call: from its answer, or its start before that. */
  #atMs(at: number): number {
    const from = this.#info?.answeredAtMs ?? this.#info?.startedAtMs ?? at;
    return Math.max(0, Math.round(at - from));
  }

  // Outbound legs (9.2; contracts dialer.ts) --------------------------------------------------------

  async #reportLeg(event: VoiceEvent): Promise<void> {
    const info = this.#info;
    const dialer = this.#o.services.domains.dialer;
    if (info === null || info.direction !== 'outbound' || info.engineCallId === null || dialer === undefined) return;
    if (info.answeredAtMs !== null && event.type !== 'failed') return;
    const progress =
      event.type === 'ringing'
        ? ({ kind: 'ringing' } as const)
        : event.type === 'answered'
          ? ({ kind: 'answered' } as const)
          : event.type === 'failed'
            ? // briefs QUESTIONS.md Q23: the SIP code as received, `failure` null in Wave 1.
              ({ kind: 'failed', phase: event.phase, sipCode: event.sipCode, failure: null } as const)
            : null;
    if (progress === null) return;
    const engineCallId = info.engineCallId;
    await this.#write((tx) =>
      dialer.report(tx, {
        callId: this.callId,
        leg: { engineCallId },
        progress,
        at: new Date(event.at),
        eventId: event.id,
      }),
    );
  }

  async #answered(event: Extract<VoiceEvent, { type: 'answered' }>): Promise<void> {
    const info = this.#info;
    if (info === null || info.direction !== 'outbound' || info.answeredAtMs !== null) return;
    await this.#reportLeg(event);
    const at = new Date(this.#now());
    await this.#write((tx) =>
      scoped(tx, async (db) => {
        await db
          .updateTable('calls.calls')
          .set({ answered_at: at, status: 'in_progress' })
          .where('id', '=', this.callId)
          .execute();
        await domain(this.#o.services, 'events').emit(tx, {
          type: 'call.updated',
          data: { call_id: this.callId, status: 'in_progress', route: null, failover: false },
        });
      }),
    );
    info.answeredAtMs = at.getTime();
    this.#lastSpeechAt = at.getTime();
  }

  async #legFailed(event: Extract<VoiceEvent, { type: 'failed' }>): Promise<void> {
    const info = this.#info;
    if (info === null) return;
    if (info.direction === 'outbound' && info.answeredAtMs === null) {
      await this.#reportLeg(event);
      const reason = transferFailureReason(event.sipCode);
      const outcome: RunnerOutcome = reason === 'busy' ? 'busy' : reason === 'no_answer' ? 'no_answer' : 'failed';
      await this.#finish(outcome);
    }
    // After the answer, the engine's `ended` follows and finishes the call.
  }

  // Commands (9.1 "Transfer"; 8 `calls.commands`; contracts Q148, Q149) ------------------------------

  async #runCommands(now: number): Promise<void> {
    if (this.#hangingUp) return;
    const running = this.#state.runningTransfer;
    if (running !== null) {
      if (now - running.since >= this.#o.timings.transferTimeoutMs) await this.#transferFailed(null);
      return;
    }
    // A transfer left running with nothing in calls.state (written by an older copy): adopt it, so it
    // still times out and its outcome is counted.
    const orphan = this.#commands.find((command) => command.status === 'running');
    if (orphan !== undefined && orphan.payload.kind === 'transfer') {
      this.#state.runningTransfer = { commandId: orphan.id, target: orphan.payload.target, since: now };
      await this.#write(async () => undefined);
      return;
    }
    if (now - this.#lastAgentSpeechAt < this.#o.timings.agentQuietMs) return;
    const next = this.#commands.find((command) => command.status === 'queued');
    if (next === undefined) return;
    const info = this.#info;
    const engine = this.#engine;
    if (info === null || engine === null) return;
    if (next.payload.kind === 'end') {
      await this.#hangUp('completed', next.id);
      return;
    }
    if (info.engineCallId === null) return;
    // The running transfer goes into calls.state in the same fenced write that marks the command
    // running, so a copy that takes the call over finds both: it times the transfer out, counts it,
    // and reads its answered or failed as the transfer's (9.3).
    this.#state.runningTransfer = { commandId: next.id, target: next.payload.target, since: now };
    try {
      await this.#settle(next.id, 'running');
    } catch (error) {
      this.#state.runningTransfer = null;
      throw error;
    }
    next.status = 'running';
    try {
      await this.#vendor('transfer', engine.transfer(info.engineCallId, `tel:${next.payload.number}`));
    } catch (error) {
      this.#log.warn('the engine refused the transfer', { error: errorName(error), command: next.id });
      await this.#transferFailed(null);
    }
  }

  async #settle(commandId: string, status: 'running' | 'done' | 'failed', tx?: OrgTransaction): Promise<void> {
    const work = (t: OrgTransaction) =>
      scoped(t, (db) =>
        db
          .updateTable('calls.commands')
          .set({ status, handled_at: status === 'running' ? null : new Date(this.#now()) })
          .where('id', '=', commandId)
          .execute(),
      );
    if (tx !== undefined) await work(tx);
    else await this.#write(work);
  }

  async #transferAnswered(): Promise<void> {
    const running = this.#state.runningTransfer;
    if (running === null) return;
    this.#state.runningTransfer = null;
    this.#state.transfersConnected += 1;
    this.#state.outcome ??= 'transferred';
    // 14.4: each connected transfer counts once: countCall counts it, and the finish writes the call's
    // `transfers` usage from transfersConnected, saved with this write.
    await this.#write((tx) => this.#settle(running.commandId, 'done', tx));
    this.#commands = this.#commands.filter((command) => command.id !== running.commandId);
  }

  async #transferFailed(reason: string | null): Promise<void> {
    const running = this.#state.runningTransfer;
    if (running === null) return;
    this.#state.runningTransfer = null;
    await this.#write(async (tx) => {
      await this.#settle(running.commandId, 'failed', tx);
      await scoped(tx, () =>
        domain(this.#o.services, 'events').emit(tx, {
          type: 'call.transfer_failed',
          data: { call_id: this.callId, reason },
        }),
      );
    });
    this.#commands = this.#commands.filter((command) => command.id !== running.commandId);
    // IN-4: the agent offers to take a message.
    await this.#instruct(transferFailed(running.target));
  }

  // Keypad PIN (IN-5; 10.2 `transport.dtmf.received`) ----------------------------------------------

  async #key(key: string): Promise<void> {
    if (this.#keypad === null && !(await this.#keypadPending())) return;
    const keypad = this.#keypad;
    if (keypad === null) return;
    if (key === '#') {
      await this.#submitKeypad();
      return;
    }
    if (!/^[0-9]$/.test(key)) return;
    keypad.digits += key;
    keypad.lastKeyAt = this.#now();
    if (keypad.digits.length >= CALLER_VERIFICATION.PIN_MAX_DIGITS) await this.#submitKeypad();
  }

  /** Whether a keypad check is pending on the call; starts collecting when one is. */
  async #keypadPending(): Promise<boolean> {
    const verification = this.#o.services.domains.verification;
    if (verification === undefined || this.#engine?.can.keypadEvents !== true) return false;
    const state = await this.#withOrg((tx) => verification.state(tx, this.callId));
    const pending = state.pending?.method === 'pin';
    if (pending && this.#keypad === null) this.#keypad = { digits: '', startedAt: this.#now(), lastKeyAt: null };
    if (!pending) this.#keypad = null;
    return pending;
  }

  async #submitKeypad(): Promise<void> {
    const keypad = this.#keypad;
    const verification = this.#o.services.domains.verification;
    this.#keypad = null;
    if (keypad === null || verification === undefined) return;
    const ctx = this.#context();
    if (ctx === null) return;
    try {
      const result = await this.#write((tx) => verification.submitKeypad(tx, ctx, keypad.digits));
      await this.#instruct(pinOutcome(result));
    } catch (error) {
      if (error instanceof LeaseLostError) throw error;
      // `conflict`: the check ended meanwhile. Never log the digits (12).
      this.#log.warn('the keypad entry was not checked', { error: errorName(error) });
    }
  }

  #context(): CallContext | null {
    const info = this.#info;
    if (info === null) return null;
    if (info.direction === 'outbound') {
      if (info.taskId === null) return null;
      return {
        orgId: this.orgId,
        agentId: info.agentId,
        callId: this.callId,
        direction: 'outbound',
        taskId: info.taskId,
        phone: info.toNumber as E164,
      };
    }
    return {
      orgId: this.orgId,
      agentId: info.agentId,
      callId: this.callId,
      direction: 'inbound',
      taskId: null,
      phone: (info.fromNumber?.startsWith('+') ? info.fromNumber : null) as E164 | null,
      keypad: this.#engine?.can.keypadEvents ?? false,
    };
  }

  // Client delegation (10.2; behind RUNNER_CLIENT_DELEGATION) -------------------------------------

  /**
   * Answers beside the call's work queue (review item 15): a model that takes seconds, or several
   * rounds of tools, doesn't hold up the call's events, timers or lease. At most
   * `delegationTimeoutMs`, after which the engine is told the runner can't answer.
   */
  async #question(delegationId: string, text: string): Promise<void> {
    const session = this.#session;
    if (!this.#o.delegation || session?.answerQuestion === undefined) return;
    const ctx = this.#context();
    if (ctx === null) return;
    const transcript = [...this.#transcript];
    const t = this.#o.timings;
    void (async () => {
      const answer = await withTimeout(
        answerQuestion(this.#o.services, ctx, transcript, text),
        t.delegationTimeoutMs,
        'llm.jobs',
        'a delegated answer',
      ).catch(() => NO_ANSWER);
      if (this.#done || this.#session !== session || session.answerQuestion === undefined) return;
      await this.#vendor('answerQuestion', session.answerQuestion(delegationId, answer)).catch((error: unknown) =>
        this.#log.warn('answering a delegated question failed', { error: errorName(error) }),
      );
    })();
  }

  // The running clock (14.5 "During a call") ----------------------------------------------------------

  async #usage(billedSeconds: number): Promise<void> {
    const info = this.#info;
    if (info === null || billedSeconds <= this.#state.connectedSeconds) return;
    this.#state.connectedSeconds = billedSeconds;
    // The finish writes the call's seconds to billing.usage once, from this reading (finish.ts).
    const reading = await this.#write(async (tx) => {
      return domain(this.#o.services, 'limits').clock(tx, {
        callId: this.callId,
        direction: info.direction,
        paidBy: paidBy(info.credentialId),
        connectedSeconds: billedSeconds,
      });
    });
    if (reading.secondsLeft !== null && reading.secondsLeft <= 0 && this.#state.wrapUpAt === null) {
      // Warn once and hang up within NO_MINUTES_WRAP_UP_MS, keeping the first deadline.
      this.#state.wrapUpAt = this.#now() + CALL_TIMING.NO_MINUTES_WRAP_UP_MS;
      await this.#write(async () => {});
      await this.#instruct(NO_MINUTES_WRAP_UP);
    }
  }

  // Timers ------------------------------------------------------------------------------------------

  async #tick(): Promise<void> {
    const info = this.#info;
    if (info === null) return;
    const now = this.#now();
    const t = this.#o.timings;
    if (this.#ending !== null) {
      if (!this.#ending.inFlight && now >= this.#ending.retryAt) await this.#recordEnd();
      return;
    }
    // Review item 36: an outbound call that nobody answered by the ring deadline ends as `no_answer`,
    // the leg cancelled at the engine. One whose leg the dialer never recorded ends `failed`.
    if (info.direction === 'outbound' && info.answeredAtMs === null && now - info.startedAtMs >= t.ringTimeoutMs) {
      await this.#ringTimedOut(info);
      return;
    }
    if (this.#refollowAt !== null && now >= this.#refollowAt && this.#session === null) {
      this.#refollowAt = null;
      if (info.engineCallId === null) {
        const fresh = await this.#withOrg((tx) => loadCall(tx, this.callId));
        if (fresh === null) {
          await this.#finish(null);
          return;
        }
        info.engineCallId = fresh.engineCallId;
      }
      await this.#follow();
    }
    if (this.#partial !== null && now - this.#partial.lastMs >= t.turnGapMs) await this.#flushTurn();
    if (this.#keypad !== null) {
      const waited = this.#keypad.lastKeyAt === null ? now - this.#keypad.startedAt : now - this.#keypad.lastKeyAt;
      if (waited >= (this.#keypad.lastKeyAt === null ? t.keypadFirstKeyMs : t.keypadNextKeyMs)) {
        await this.#submitKeypad();
      }
    }
    const answeredAt = info.answeredAtMs;
    if (answeredAt === null) {
      // An end asked for before the answer (the operator's hang-up, review item 11) cancels the leg.
      const end = this.#commands.find((command) => command.status === 'queued' && command.payload.kind === 'end');
      if (end !== undefined) await this.#hangUp('failed', end.id);
      return;
    }
    // The greeting nudge (9.1 "Greeting"; W1-OA Q2): inbound, while the agent hasn't spoken.
    if (
      info.direction === 'inbound' &&
      !this.#state.agentSpoke &&
      this.#state.nudges < CALL_TIMING.GREETING_MAX_NUDGES &&
      now - Math.max(this.#lastSpeechAt, this.#lastNudgeAt) >= CALL_TIMING.GREETING_NUDGE_AFTER_SILENCE_MS
    ) {
      this.#state.nudges += 1;
      this.#lastNudgeAt = now;
      await this.#write(async () => {});
      await this.#instruct(greetingNudge(info.orgName, info.greeting, info.language));
    }
    // IN-6: the plan's call limit, warned a minute before (W1-OA Q12: GPT-Live can't be given it).
    const limitMs = this.#state.limitSeconds * 1000;
    if (!this.#state.limitWarned && now - answeredAt >= limitMs - t.limitWarningMs) {
      this.#state.limitWarned = true;
      await this.#write(async () => {});
      await this.#instruct(LIMIT_WARNING);
    }
    if (now - answeredAt >= limitMs) {
      await this.#hangUp('call_limit', null);
      return;
    }
    if (this.#state.wrapUpAt !== null && now >= this.#state.wrapUpAt) {
      await this.#hangUp('no_minutes', null);
      return;
    }
    // IN-6: after SILENCE_HANGUP_MS with no speech from either side.
    if (now - this.#lastSpeechAt >= CALL_TIMING.SILENCE_HANGUP_MS) {
      await this.#hangUp('silence', null);
      return;
    }
    await this.#runCommands(now);
  }

  // Polls -------------------------------------------------------------------------------------------

  async #poll(): Promise<void> {
    if (this.#info === null || this.#ending !== null) return;
    const read = await this.#withOrg((tx) =>
      scoped(tx, async (db) => {
        const commands = await db
          .selectFrom('calls.commands')
          .select(['id', 'status', 'payload'])
          .where('call_id', '=', this.callId)
          .where('status', 'in', ['queued', 'running'])
          .orderBy('created_at')
          .orderBy('id')
          .execute();
        const events = await db
          .selectFrom('calls.engine_events')
          .select(['seq', 'event'])
          .where('call_id', '=', this.callId)
          .where(sql<boolean>`seq > ${this.#state.webhookSeq}::bigint`)
          .orderBy('seq')
          .execute();
        return { commands, events };
      }),
    );
    this.#commands = [];
    for (const row of read.commands) {
      const payload = CallCommandPayloadSchema.safeParse(row.payload);
      if (!payload.success) {
        this.#log.error('a command with a payload that does not parse is failed', { command: row.id });
        await this.#settle(row.id, 'failed');
        continue;
      }
      this.#commands.push({ id: row.id, status: row.status as PendingCommand['status'], payload: payload.data });
    }
    for (const row of read.events) {
      this.#state.webhookSeq = row.seq;
      const event = VoiceEventSchema.safeParse(row.event);
      if (event.success) await this.#handle(event.data, 'webhook');
      if (this.#done || this.#ending !== null) return;
    }
    if (this.#keypad === null) await this.#keypadPending();
  }

  // Ending ------------------------------------------------------------------------------------------

  async #instruct(text: string): Promise<void> {
    const session = this.#session;
    if (session === null) return;
    await this.#vendor('instruct', session.instruct(text)).catch((error: unknown) =>
      this.#log.warn('an instruction did not reach the engine', { error: errorName(error) }),
    );
  }

  /**
   * Hangs the call up at its engine, then finishes it with the outcome (IN-6). A hang-up the engine
   * refuses is tried again on a later tick, with backoff (review item 2); an engine that no longer
   * has the call, a leg the dialer never recorded, or HANGUP_ATTEMPTS refusals finish the record
   * anyway, since the engine's own limit ends a call it still has.
   */
  async #hangUp(outcome: RunnerOutcome, endCommandId: string | null): Promise<void> {
    const info = this.#info;
    const engine = this.#engine;
    if (info === null || this.#hangingUp || this.#ending !== null) return;
    const now = this.#now();
    if (now < this.#hangUpRetryAt) return;
    this.#state.outcome ??= outcome;
    if (engine === null || info.engineCallId === null) {
      await this.#finish(null, endCommandId);
      return;
    }
    this.#hangingUp = true;
    try {
      await this.#vendor('hangUp', engine.hangUp(info.engineCallId));
    } catch (error) {
      this.#hangingUp = false;
      if (isVendorError(error) && error.kind === 'not_found') {
        this.#log.info('the call is over at its engine');
      } else {
        this.#hangUpAttempts += 1;
        if (this.#hangUpAttempts < HANGUP_ATTEMPTS) {
          this.#hangUpRetryAt = now + backoffMs(this.#o.timings, this.#hangUpAttempts);
          this.#log.warn('hanging up failed; trying again', {
            error: errorName(error),
            attempt: this.#hangUpAttempts,
          });
          return;
        }
        this.#log.error("the engine refused every hang-up; the call's record is finished anyway", {
          error: errorName(error),
          attempts: this.#hangUpAttempts,
        });
      }
    }
    this.#hangingUp = false;
    await this.#finish(null, endCommandId);
  }

  /** Review item 36: the outbound call went unanswered past the ring deadline. */
  async #ringTimedOut(info: CallInfo): Promise<void> {
    this.#log.info('the outbound call was not answered in time; it is ended', {
      ring_timeout_ms: this.#o.timings.ringTimeoutMs,
    });
    if (info.engineCallId === null) {
      await this.#finish('failed');
      return;
    }
    if (this.#hangUpAttempts === 0 && !this.#hangingUp) {
      // The dialer hears of it as a leg that rang out (SIP 408), as a carrier's own timeout would say.
      const rangOut: Extract<VoiceEvent, { type: 'failed' }> = {
        id: `ring-timeout-${this.callId}`,
        type: 'failed',
        phase: 'ringing',
        sipCode: 408,
        at: this.#now(),
      };
      await this.#reportLeg(rangOut).catch((error: unknown) => {
        if (error instanceof LeaseLostError) throw error;
        this.#log.warn('the dialer was not told of the ring timeout', { error: errorName(error) });
      });
    }
    await this.#hangUp('no_answer', null);
  }

  /**
   * Who answered an inbound call, for `voice.inbound.calls` (13.4; QUESTIONS.md Q16); null for an
   * outbound call, which isn't counted. `caller_left` needs the engine to have ended the call (no
   * outcome of the runner's own) within INBOUND_CALLER_LEFT_WITHIN_MS of Voice accepting it.
   */
  #answeredBy(outcome: RunnerOutcome | null): InboundAnsweredBy | null {
    const info = this.#info;
    if (info === null || info.direction !== 'inbound') return null;
    if (this.#state.firstAgentAudioAt !== null || this.#state.agentSpoke) return 'agent';
    const endedByEngine = outcome === null && this.#state.outcome === null;
    const accepted = info.answeredAtMs;
    if (endedByEngine && accepted !== null && this.#now() - accepted <= INBOUND_CALLER_LEFT_WITHIN_MS) {
      return 'caller_left';
    }
    return 'nobody';
  }

  /**
   * Ends the call: decides the end once (the first outcome stays), then records it (`#recordEnd`).
   * From here on the call takes no more events or commands.
   */
  async #finish(outcome: RunnerOutcome | null, endCommandId: string | null = null): Promise<void> {
    if (this.#info === null || this.#ending !== null) return;
    this.#ending = {
      outcome,
      endCommandId,
      answeredBy: this.#answeredBy(outcome),
      attempts: 0,
      retryAt: this.#now(),
      inFlight: false,
    };
    if (outcome !== null) this.#state.outcome ??= outcome;
    await this.#recordEnd();
  }

  /**
   * Records the end (finish.ts) and lets the lease go with its row. A finish that fails for any reason
   * but a lost lease (a deadlock, a refusal from billing) is tried again on a later tick, with
   * backoff; after FINISH_ATTEMPTS the call is given back, with its state saved, so a sweep takes it
   * again and the next holder finishes it (review item 2).
   */
  async #recordEnd(): Promise<void> {
    const info = this.#info;
    const ending = this.#ending;
    if (info === null || ending === null || ending.inFlight || this.#done) return;
    ending.inFlight = true;
    try {
      const partial = this.#partial;
      if (partial !== null) {
        this.#partial = null;
        try {
          await this.#writeTurn(partial.who, partial.text, partial.atMs, partial.ids);
        } catch (error) {
          this.#partial = partial;
          throw error;
        }
      }
      await this.#limiter.run(() =>
        finishCall({
          services: this.#o.services,
          lease: this,
          leaseMs: this.#o.timings.leaseMs,
          state: this.#state,
          call: {
            id: this.callId,
            agentId: info.agentId,
            direction: info.direction,
            taskId: info.taskId,
            engine: info.engine,
            credentialId: info.credentialId,
            answeredAtMs: info.answeredAtMs,
          },
          endCommandId: ending.endCommandId,
        }),
      );
    } catch (error) {
      ending.inFlight = false;
      if (error instanceof LeaseLostError) throw error;
      ending.attempts += 1;
      if (ending.attempts < FINISH_ATTEMPTS) {
        ending.retryAt = this.#now() + backoffMs(this.#o.timings, ending.attempts);
        this.#log.error('finishing the call failed; trying again', {
          error: errorName(error),
          attempt: ending.attempts,
        });
        return;
      }
      this.#log.error('finishing the call kept failing; it is given back for another sweep', {
        error: errorName(error),
        attempts: ending.attempts,
      });
      // The state (with the outcome decided) is saved as the lease goes, for the next holder.
      await this.#write((tx) => releaseLease(tx, this, this.#o.timings.startRetryMs)).catch(() => undefined);
      this.#stop();
      await this.#session?.detach().catch(() => undefined);
      return;
    }
    // After the fenced finish committed: a copy that finishes the call is the only one that can.
    if (ending.answeredBy !== null) countMetric(METRICS.INBOUND_CALLS, { answered_by: ending.answeredBy });
    this.#log.info('call finished', { outcome: this.#state.outcome ?? 'completed' });
    this.#stop();
    await this.#session?.detach().catch(() => undefined);
  }
}

/** Reads what following a call needs; null when the call is gone or already ended. */
async function loadCall(tx: OrgTransaction, callId: CallId): Promise<CallInfo | null> {
  const row = await scoped(tx, (db) =>
    db
      .selectFrom('calls.calls as calls')
      .innerJoin('core.agents as agents', 'agents.id', 'calls.agent_id')
      .innerJoin('core.orgs as orgs', 'orgs.id', 'calls.org_id')
      .select([
        'calls.agent_id',
        'calls.direction',
        'calls.from_number',
        'calls.to_number',
        'calls.engine',
        'calls.engine_call_id',
        'calls.credential_id',
        'calls.credential_version',
        'calls.task_id',
        'calls.started_at',
        'calls.answered_at',
        'calls.ended_at',
        'orgs.name as org_name',
        'orgs.locale',
        'agents.greeting',
        'agents.languages',
        (eb) =>
          eb
            .selectFrom('calls.turns')
            .select(sql<string>`coalesce(max(seq) + 1, 0)::text`.as('next'))
            .whereRef('calls.turns.call_id', '=', 'calls.id')
            .as('next_turn_seq'),
      ])
      .where('calls.id', '=', callId)
      .executeTakeFirst(),
  );
  if (row === undefined || row.ended_at !== null) return null;
  const direction = row.direction as Direction;
  return {
    agentId: row.agent_id,
    direction,
    fromNumber: row.from_number,
    toNumber: row.to_number,
    engine: row.engine,
    engineCallId: row.engine_call_id,
    credentialId: row.credential_id,
    credentialVersion: row.credential_version,
    taskId: row.task_id,
    startedAtMs: row.started_at.getTime(),
    // An inbound call is answered when it is handed over (briefs QUESTIONS.md Q21).
    answeredAtMs: row.answered_at?.getTime() ?? (direction === 'inbound' ? row.started_at.getTime() : null),
    answeredInRecord: row.answered_at !== null,
    orgName: row.org_name,
    greeting: row.greeting,
    // QUESTIONS.md Q10: the agent's first language, as call setup starts it, else the organization's.
    language: row.languages[0] ?? row.locale,
    nextTurnSeq: Number(row.next_turn_seq ?? 0),
  };
}
