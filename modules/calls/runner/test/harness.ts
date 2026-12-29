// The runner's test harness: Services over the test database, with the contracts' fakes for every
// vendor and every other domain (AGENTS.md rule 3), a clock the test moves, and helpers that place a
// call at the GPT-Live fake and hand it over as call setup does (briefs QUESTIONS.md Q21).

import type { Services } from '@devresponse/voice-api-kit';
import {
  type Credential,
  type CredentialResolver,
  type IncomingCall,
  inboundNotice,
  type OrgId,
  PLAN_CALL_LIMIT_SECONDS,
  type SessionPlan,
} from '@devresponse/voice-contracts';
import {
  FakeAdapterLookup,
  FakeAppointmentBook,
  FakeBillingLimits,
  FakeBlobStore,
  FakeCallerVerification,
  FakeDialerProgress,
  FakeEventSink,
  FakeFailover,
  FakeKnowledgeService,
  FakeTextModel,
  FakeVoiceEngine,
  fakeBinding,
  telephonyFakeDefaultResolver,
} from '@devresponse/voice-contracts/fakes';
import { createLogger, newId } from '@devresponse/voice-core';
import { currentModule, FakeNotifications, isOpenTransaction, withOrg } from '@devresponse/voice-db';
import { inModuleSend, type TestDatabaseHandle } from '@devresponse/voice-db/testing';
import { PostgresCallHandoff } from '../src/handoff.ts';
import { CallRunner, type CallRunnerOptions } from '../src/runner.ts';
import type { RunnerTimings } from '../src/timing.ts';
import { CALLER, ensureOrg, insertCall, ORG_NUMBER, updateAgent } from './helpers.ts';

/**
 * FakeEventSink that also checks what the real sink needs (modules/webhooks/service/src/sink.ts): an
 * event is emitted inside the calls module's inModule, so it lands in calls.outbox.
 */
export class CallsEventSink extends FakeEventSink {
  override emit: FakeEventSink['emit'] = (tx, event) => {
    if (isOpenTransaction(tx) && currentModule(tx as never) !== 'calls') {
      return Promise.reject(new TypeError(`${event.type} emitted outside inModule(tx, 'calls')`));
    }
    return super.emit(tx, event);
  };
}

/** A clock the test sets and moves by hand. */
export class ManualClock {
  #ms = Date.parse('2026-12-07T14:00:00Z');
  readonly now = (): Date => new Date(this.#ms);

  advance(ms: number): void {
    this.#ms += ms;
  }
}

/** The jobs a test's Services sent, by name. */
export interface SentJob {
  name: string;
  data: unknown;
}

export interface Harness {
  services: Services;
  /** The clock every fake and the services read; a real clock with `realTime`. */
  now: () => Date;
  clock: ManualClock | null;
  engine: FakeVoiceEngine;
  events: CallsEventSink;
  limits: FakeBillingLimits;
  dialer: FakeDialerProgress;
  book: FakeAppointmentBook;
  verification: FakeCallerVerification;
  store: FakeBlobStore;
  model: FakeTextModel;
  notifications: FakeNotifications;
  sent: SentJob[];
  credentials: CredentialResolver;
  handoff: PostgresCallHandoff;
  runner(options?: Partial<CallRunnerOptions>): CallRunner;
  /** An inbound call answered at the engine, written and handed over in one transaction. */
  inbound(orgId: OrgId, options?: { greeting?: string | null }): Promise<{ callId: string; engineCallId: string }>;
}

/** Timings for tests that move the clock by hand: the design's, with leases the database can lapse quickly. */
export const TEST_TIMINGS: Partial<RunnerTimings> = { leaseMs: 1_000 };

export function harness(database: TestDatabaseHandle, options: { realTime?: boolean } = {}): Harness {
  const clock = options.realTime === true ? null : new ManualClock();
  const now = clock?.now ?? (() => new Date());
  const resolver = telephonyFakeDefaultResolver();
  const credentials = resolver as unknown as CredentialResolver;
  const engine = new FakeVoiceEngine({ engine: 'gpt-live', credentials: resolver, now });
  const store = new FakeBlobStore({ now });
  const model = new FakeTextModel({ id: 'fake-llm' });
  const lookup = new FakeAdapterLookup({
    now,
    bindings: [
      fakeBinding('voice.inbound', ['gpt-live']),
      fakeBinding('voice.outbound', ['gpt-live']),
      fakeBinding('storage', ['r2']),
      fakeBinding('llm.jobs', ['fake-llm']),
    ],
    adapters: {
      'voice.inbound': { 'gpt-live': (bind) => engine.bound(bind) },
      'voice.outbound': { 'gpt-live': (bind) => engine.bound(bind) },
      storage: { r2: () => store },
      'llm.jobs': { 'fake-llm': () => model },
    },
  });
  const events = new CallsEventSink({ now });
  const limits = new FakeBillingLimits({ now });
  const dialer = new FakeDialerProgress();
  const book = new FakeAppointmentBook();
  const verification = new FakeCallerVerification({ book, attemptsPerCall: 3 });
  const notifications = new FakeNotifications();
  const sent: SentJob[] = [];
  const services: Services = {
    db: database.db,
    adapters: lookup,
    jobs: {
      send: inModuleSend(async (definition: { name: string }, data: unknown) => {
        sent.push({ name: definition.name, data });
        return `job_${sent.length}`;
      }),
    } as unknown as Services['jobs'],
    notifications,
    now,
    logger: createLogger({ write: (line) => (process.env.RUNNER_TEST_LOG === '1' ? console.log(line) : undefined) }),
    domains: {
      events,
      limits,
      credentials,
      dialer,
      verification,
      knowledge: new FakeKnowledgeService(),
      failover: new FakeFailover({ lookup, credentials, now }),
    },
  };
  const handoff = new PostgresCallHandoff();
  let defaultCredential: Credential | null = null;
  return {
    services,
    now,
    clock,
    engine,
    events,
    limits,
    dialer,
    book,
    verification,
    store,
    model,
    notifications,
    sent,
    credentials,
    handoff,
    runner: (more = {}) =>
      new CallRunner({ services, timings: TEST_TIMINGS, timers: false, delegation: false, ...more }),
    async inbound(orgId, more = {}) {
      await ensureOrg(database, orgId, 'Maple Dental');
      defaultCredential ??= await resolver.byId('env:openai');
      if (defaultCredential === null) throw new Error('the fake resolver has no default OpenAI credential');
      const callId = newId('call');
      const engineCallId = `gpt-live-${callId}`;
      const incoming: IncomingCall = {
        engine: 'gpt-live',
        engineCallId,
        from: CALLER,
        to: ORG_NUMBER,
        credential: defaultCredential,
        sipHeaders: {},
        taskId: null,
        receivedAt: now(),
      };
      const answer = await engine.answer(incoming, plan(orgId, callId));
      if (!answer.ok) throw new Error('the fake engine did not answer');
      await withOrg(database.db, orgId, async (tx) => {
        await insertCall(tx, callId, { engineCallId, answeredAt: now() });
        await handoff.handOff(tx, callId);
      });
      if (more.greeting !== undefined)
        await updateAgent(database.db, orgId, `agt_${orgId}`, { greeting: more.greeting });
      return { callId, engineCallId };
    },
  };
}

function plan(orgId: OrgId, callId: string): SessionPlan {
  return {
    orgId,
    agentId: `agt_${orgId}`,
    callId,
    direction: 'inbound',
    instructions: 'Answer for Maple Dental.',
    greeting: { notice: inboundNotice('Maple Dental', 'en-CA'), text: 'How can I help you today?', fixtureUrl: null },
    voice: 'marin',
    language: 'en-CA',
    tools: { edgeUrl: 'https://edge.example.test', callToken: 'call-token', allowedTools: [] },
    delegation: 'responses',
    vendorStoresConversation: false,
    maxDurationSeconds: PLAN_CALL_LIMIT_SECONDS,
  };
}
