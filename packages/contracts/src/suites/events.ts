// The EventSink contract (20.6; 10.9, 20.1 row 6). W1-EVT's `emit` passes it against its test
// database, and so does FakeEventSink. Every test runs its emits inside transactions the driver
// opens, and reads back what committed, as the stream's reader would.

import { describe, expect, it } from '@devresponse/voice-testing';
import { type EventId, EventIdSchema, type OrgId, type OrgTransaction } from '../common.ts';
import {
  compareEventIds,
  type EmittableEventType,
  EVENT_TYPES,
  type EventData,
  type EventEnvelope,
  type EventInput,
  type EventSink,
  type EventType,
  isOrgEventType,
  type OperatorEventType,
  type OrgEventType,
  parseEventEnvelope,
} from '../events.ts';
import type { CreateInstance, TransactionDriver } from './instance.ts';

/** What the suite needs beyond the interface, bound to one sink. */
export interface EventSinkDriver<OpTx> extends TransactionDriver {
  /**
   * Runs `work` in a transaction opened as the organization, as domain services do (20.6). It commits
   * when `work` resolves and rolls back when it throws, rethrowing the error.
   */
  inTransaction<T>(orgId: OrgId, work: (tx: OrgTransaction) => Promise<T>): Promise<T>;
  /** The same, for the transaction operator events are emitted in, outside any organization (20.6). */
  inOperatorTransaction<T>(work: (tx: OpTx) => Promise<T>): Promise<T>;
  /** Every committed event, oldest first, as the stream and webhooks carry it: one envelope per `events` row (10.9). */
  readEvents(): Promise<EventEnvelope[]>;
}

/** The sink under test: it emits an organization's events, and the operator's in its operator transactions. */
export type EventSinkUnderTest<OpTx> = EventSink<OrgTransaction> & EventSink<OpTx>;

export interface EventSinkContractOptions<OpTx> {
  /** A fresh sink with no events, and its driver, for each test. */
  create: CreateInstance<EventSinkUnderTest<OpTx>, EventSinkDriver<OpTx>>;
}

/**
 * A valid payload for every event in the catalog, written from the design's examples: IDs, statuses,
 * counts and codes only (7.7 "Thin payloads"). Tests of any package may use them.
 */
export const EVENT_PAYLOAD_SAMPLES: { readonly [T in EventType]: EventData<T> } = {
  'call.started': { call_id: 'call_7f3', agent_id: 'agt_1', direction: 'outbound', task_id: 'task_2k9' },
  'call.updated': { call_id: 'call_7f3', status: 'in_progress', route: 'B-tw-oa', failover: true },
  'call.turn': { call_id: 'call_7f3', seq: 4, speaker: 'caller', text: 'Are you open on Saturday?', at_ms: 18250 },
  'call.ended': {
    call_id: 'call_7f3',
    agent_id: 'agt_1',
    direction: 'outbound',
    task_id: 'task_2k9',
    outcome: 'completed',
    billed_seconds: 94,
  },
  'call.transfer_failed': { call_id: 'call_7f3', reason: 'no_answer' },
  'call_task.updated': {
    task_id: 'task_2k9',
    campaign_id: null,
    status: 'scheduled',
    attempts: 1,
    next_attempt_at: '2026-12-03T18:00:00Z',
  },
  'call_task.skipped': { task_id: 'task_5m1', campaign_id: 'cmp_4', reason: 'do_not_call', next_attempt_at: null },
  'call_task.completed': {
    task_id: 'task_2k9',
    campaign_id: null,
    outcome: 'voicemail',
    attempts: 3,
    call_id: 'call_7f3',
  },
  'message.created': { message_id: 'msg_31x', call_id: 'call_7f3', urgent: false, callback_task_id: 'task_2k9' },
  'appointment.created': { appointment_id: 'apt_9', status: 'booked' },
  'appointment.changed': { appointment_id: 'apt_9', status: 'confirmed' },
  'appointment.cancelled': { appointment_id: 'apt_9', status: 'cancelled' },
  'appointment.change_requested': { appointment_id: 'apt_9', action: 'reschedule', call_id: 'call_7f3' },
  'campaign.progress': {
    campaign_id: 'cmp_4',
    status: 'running',
    tasks_total: 120,
    tasks_done: 45,
    outcomes: { completed: 20, voicemail: 12, no_answer: 8, busy: 2, failed: 1, opted_out: 2 },
  },
  'campaign.completed': {
    campaign_id: 'cmp_4',
    status: 'completed',
    tasks_total: 120,
    tasks_done: 120,
    outcomes: { completed: 61, voicemail: 30, no_answer: 18, busy: 4, failed: 2, opted_out: 5 },
  },
  'consent.changed': {
    consent_id: 'cns_5',
    contact_id: 'con_8h2',
    channel: 'voice',
    purpose: 'any',
    status: 'withdrawn',
  },
  'credential.invalid': { credential_id: 'cred_3', vendor: 'openai' },
  'knowledge_document.created': {
    document_id: 'doc_6',
    status: 'queued',
    stage: null,
    progress: null,
    attempts: 0,
    counts: { pages: null, ocr_pages: null, chunks: null },
    error: null,
  },
  'knowledge_document.progress': {
    document_id: 'doc_6',
    status: 'processing',
    stage: 'embedding',
    progress: 40,
    attempts: 1,
    counts: { pages: 24, ocr_pages: 3, chunks: 210 },
    error: null,
  },
  'knowledge_document.ready': {
    document_id: 'doc_6',
    status: 'ready',
    stage: null,
    progress: null,
    attempts: 1,
    counts: { pages: 24, ocr_pages: 3, chunks: 210 },
    error: null,
  },
  'knowledge_document.failed': {
    document_id: 'doc_7',
    status: 'failed',
    stage: null,
    progress: null,
    attempts: 1,
    counts: { pages: 2, ocr_pages: 0, chunks: null },
    error: {
      code: 'encrypted_file',
      message: 'The PDF is password-protected. Upload an unlocked copy.',
      retryable: false,
      stage: 'extracting',
    },
  },
  'knowledge_document.updated': {
    document_id: 'doc_6',
    status: 'deleting',
    stage: null,
    progress: null,
    attempts: 1,
    counts: { pages: 24, ocr_pages: 3, chunks: 210 },
    error: null,
  },
  'knowledge_document.deleted': { document_id: 'doc_6', deletion_id: 'del_2' },
  'billing.plan_changed': { plan: 'pro', previous_plan: 'starter', interval: 'month', state: 'active' },
  'billing.allowance_80': { cycle: '2026-11-18', allowance: 'credits', used: 4800, included: 6000 },
  'billing.allowance_exhausted': { cycle: '2026-11-18', allowance: 'credits', used: 6000, included: 6000 },
  'billing.cap_reached': {
    cycle: '2026-11-18',
    cap: { amount_minor: 5000, currency: 'CAD' },
    overage: { amount_minor: 5004, currency: 'CAD' },
  },
  'billing.trial_ending': { ends_at: '2026-12-02T00:00:00Z' },
  'billing.past_due': { grace_ends_at: '2026-12-11T00:00:00Z' },
  'billing.invoice_paid': {
    invoice_id: 'inv_77',
    amount: { amount_minor: 8700, currency: 'CAD' },
    tax: { amount_minor: 1131, currency: 'CAD' },
  },
  'vendor.failover': {
    dependency: 'voice.inbound',
    from_adapter: 'gpt-live',
    to_adapter: 'ultravox',
    switched_by: 'auto',
  },
  'vendor.switched_back': {
    dependency: 'voice.inbound',
    from_adapter: 'ultravox',
    to_adapter: 'gpt-live',
    switched_by: 'usr_ops1',
  },
  'job.dead': {
    job_id: '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed',
    job_name: 'billing.rate',
    org_id: 'org_a',
    attempts: 5,
  },
  'search_index.progress': {
    adapter: 'turbopuffer',
    generation: 2,
    fingerprint: 'embeddings-1024-v2',
    status: 'building',
    chunks_indexed: 1200,
    chunks_total: 3400,
    verified_at: null,
  },
};

const ORG_A = 'org_a';
const ORG_B = 'org_b';

/** An event built from its sample. */
function sampleEvent<T extends EventType>(type: T): EventInput<T> {
  return { type, data: structuredClone(EVENT_PAYLOAD_SAMPLES[type]) } as EventInput<T>;
}

/** `emit` as a caller without types sees it: JavaScript, a cast, JSON from a queue. */
interface UntypedSink {
  emit(tx: unknown, event: unknown): Promise<EventId>;
}

export function eventSinkContract<OpTx>(subject: string, options: EventSinkContractOptions<OpTx>): void {
  /** Runs one test on a fresh instance, then disposes of it. */
  const test = (name: string, fn: (sink: EventSinkUnderTest<OpTx>, driver: EventSinkDriver<OpTx>) => Promise<void>) => {
    it(name, async () => {
      const instance = await options.create();
      try {
        await fn(instance.subject, instance.driver);
      } finally {
        await instance.dispose?.();
      }
    });
  };

  /**
   * An operator event, emitted through the sink's operator side. `OpTx` is generic here, so the
   * event's type can't be checked against it at compile time; the sink checks it at run time.
   */
  const emitOperator = (sink: EventSinkUnderTest<OpTx>, tx: OpTx, event: EventInput<OperatorEventType>) =>
    (sink as EventSink<OpTx>).emit(tx, event as unknown as EventInput<EmittableEventType<OpTx>>);

  /** Emits every sample, each in its own transaction, and returns the IDs in emit order. */
  const emitEverySample = async (sink: EventSinkUnderTest<OpTx>, driver: EventSinkDriver<OpTx>): Promise<EventId[]> => {
    const ids: EventId[] = [];
    for (const type of EVENT_TYPES) {
      if (isOrgEventType(type)) {
        ids.push(await driver.inTransaction(ORG_A, (tx) => sink.emit(tx, sampleEvent<OrgEventType>(type))));
      } else {
        const operatorType: OperatorEventType = type;
        ids.push(await driver.inOperatorTransaction((tx) => emitOperator(sink, tx, sampleEvent(operatorType))));
      }
    }
    return ids;
  };

  describe(`EventSink contract: ${subject}`, () => {
    test('emits an organization\'s event with the organization from its transaction (20.6; 10.9 "Scope")', async (sink, driver) => {
      await driver.inTransaction(ORG_A, (tx) => sink.emit(tx, sampleEvent('message.created')));
      const events = await driver.readEvents();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'message.created',
        org_id: ORG_A,
        data: EVENT_PAYLOAD_SAMPLES['message.created'],
      });
    });

    test('resolves to the ID the stream and webhooks carry: a positive integer, as a string (10.5, 10.9)', async (sink, driver) => {
      const id = await driver.inTransaction(ORG_A, (tx) => sink.emit(tx, sampleEvent('call.started')));
      expect(EventIdSchema.safeParse(id).success).toBe(true);
      const [event] = await driver.readEvents();
      expect(event?.id).toBe(id);
    });

    test('stamps each event with the time it was written, as an ISO 8601 timestamp (8 `events.at`)', async (sink, driver) => {
      await driver.inTransaction(ORG_A, (tx) => sink.emit(tx, sampleEvent('call.ended')));
      const [event] = await driver.readEvents();
      expect(Number.isNaN(Date.parse(event?.timestamp ?? ''))).toBe(false);
      expect(parseEventEnvelope('call.ended', event).timestamp).toBe(event?.timestamp);
    });

    test('carries every event in the catalog, its data read back exactly as emitted (20.1 row 6)', async (sink, driver) => {
      const ids = await emitEverySample(sink, driver);
      const events = await driver.readEvents();
      expect(events.map((event) => event.type)).toEqual([...EVENT_TYPES]);
      expect(events.map((event) => event.id)).toEqual(ids);
      for (const event of events) {
        expect(parseEventEnvelope(event.type, event)).toEqual(event);
        expect(event.data).toEqual(EVENT_PAYLOAD_SAMPLES[event.type]);
      }
    });

    test('gives IDs that increase in emit order, within a transaction and across transactions (10.9: a bigserial)', async (sink, driver) => {
      const ids: EventId[] = [];
      await driver.inTransaction(ORG_A, async (tx) => {
        ids.push(await sink.emit(tx, sampleEvent('call.started')));
        ids.push(await sink.emit(tx, sampleEvent('call.turn')));
        ids.push(await sink.emit(tx, sampleEvent('call.ended')));
      });
      ids.push(await driver.inTransaction(ORG_B, (tx) => sink.emit(tx, sampleEvent('message.created'))));
      ids.push(await driver.inOperatorTransaction((tx) => emitOperator(sink, tx, sampleEvent('job.dead'))));
      ids.push(await driver.inTransaction(ORG_A, (tx) => sink.emit(tx, sampleEvent('call_task.updated'))));
      for (let i = 1; i < ids.length; i += 1) {
        expect(compareEventIds(ids[i - 1] ?? '', ids[i] ?? '')).toBe(-1);
      }
      expect((await driver.readEvents()).map((event) => event.id)).toEqual(ids);
    });

    test('refuses data with a key its event does not have, and records nothing (7.7 "Thin payloads")', async (sink, driver) => {
      const untyped = sink as unknown as UntypedSink;
      const data = { ...EVENT_PAYLOAD_SAMPLES['knowledge_document.ready'], title: 'Price list.pdf' };
      const rejected = await emitRejects(
        (work) => driver.inTransaction(ORG_A, work),
        (tx) => untyped.emit(tx, { type: 'knowledge_document.ready', data }),
      );
      expect(rejected).toBe(true);
      expect(await driver.readEvents()).toEqual([]);
    });

    test('refuses data missing a key its event requires, and records nothing (20.1 row 6)', async (sink, driver) => {
      const untyped = sink as unknown as UntypedSink;
      const { billed_seconds: _, ...data } = EVENT_PAYLOAD_SAMPLES['call.ended'];
      const rejected = await emitRejects(
        (work) => driver.inTransaction(ORG_A, work),
        (tx) => untyped.emit(tx, { type: 'call.ended', data }),
      );
      expect(rejected).toBe(true);
      expect(await driver.readEvents()).toEqual([]);
    });

    test('refuses data that breaks its event\'s rules: a failed document without its error (7.7 "Errors")', async (sink, driver) => {
      const untyped = sink as unknown as UntypedSink;
      const data = { ...EVENT_PAYLOAD_SAMPLES['knowledge_document.failed'], error: null };
      const rejected = await emitRejects(
        (work) => driver.inTransaction(ORG_A, work),
        (tx) => untyped.emit(tx, { type: 'knowledge_document.failed', data }),
      );
      expect(rejected).toBe(true);
      expect(await driver.readEvents()).toEqual([]);
    });

    test('refuses a type that is not in the catalog (20.1 row 6)', async (sink, driver) => {
      const untyped = sink as unknown as UntypedSink;
      const rejected = await emitRejects(
        (work) => driver.inTransaction(ORG_A, work),
        (tx) => untyped.emit(tx, { type: 'call.recorded', data: { call_id: 'call_7f3' } }),
      );
      expect(rejected).toBe(true);
      expect(await driver.readEvents()).toEqual([]);
    });

    test("refuses an organization's event outside an organization's transaction (20.6)", async (sink, driver) => {
      const untyped = sink as unknown as UntypedSink;
      const rejected = await emitRejects(
        (work) => driver.inOperatorTransaction(work),
        (tx) => untyped.emit(tx, sampleEvent('credential.invalid')),
      );
      expect(rejected).toBe(true);
      expect(await driver.readEvents()).toEqual([]);
    });

    test('emits an operator event with no organization: org_id is null (10.9 "Scope")', async (sink, driver) => {
      await driver.inOperatorTransaction((tx) => emitOperator(sink, tx, sampleEvent('vendor.failover')));
      const events = await driver.readEvents();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'vendor.failover',
        org_id: null,
        data: EVENT_PAYLOAD_SAMPLES['vendor.failover'],
      });
    });

    test("refuses an operator event inside an organization's transaction (20.6)", async (sink, driver) => {
      const untyped = sink as unknown as UntypedSink;
      const rejected = await emitRejects(
        (work) => driver.inTransaction(ORG_A, work),
        (tx) => untyped.emit(tx, sampleEvent('vendor.switched_back')),
      );
      expect(rejected).toBe(true);
      expect(await driver.readEvents()).toEqual([]);
    });

    test('keeps organizations apart: each event carries its own transaction\'s organization (12; 16 "Events stream")', async (sink, driver) => {
      await driver.inTransaction(ORG_A, (tx) => sink.emit(tx, sampleEvent('appointment.created')));
      await driver.inTransaction(ORG_B, (tx) => sink.emit(tx, sampleEvent('appointment.cancelled')));
      const events = await driver.readEvents();
      expect(events.map((event) => [event.type, event.org_id])).toEqual([
        ['appointment.created', ORG_A],
        ['appointment.cancelled', ORG_B],
      ]);
    });

    test('drops an event whose transaction rolls back: it is written in the same transaction as the change (10.9 "Source")', async (sink, driver) => {
      const rolledBack = new Error('the change failed');
      let thrown: unknown;
      try {
        await driver.inTransaction(ORG_A, async (tx) => {
          await sink.emit(tx, sampleEvent('knowledge_document.created'));
          throw rolledBack;
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBe(rolledBack);
      expect(await driver.readEvents()).toEqual([]);
    });

    test('never reuses the ID of an event that rolled back (10.9: a sequence does not roll back)', async (sink, driver) => {
      let lost: EventId | undefined;
      try {
        await driver.inTransaction(ORG_A, async (tx) => {
          lost = await sink.emit(tx, sampleEvent('knowledge_document.progress'));
          throw new Error('the change failed');
        });
      } catch {
        // The rollback this test asked for.
      }
      const kept = await driver.inTransaction(ORG_A, (tx) => sink.emit(tx, sampleEvent('knowledge_document.ready')));
      expect(lost).toBeDefined();
      expect(compareEventIds(lost ?? '', kept)).toBe(-1);
      expect((await driver.readEvents()).map((event) => event.id)).toEqual([kept]);
    });
  });
}

/**
 * Emits in a transaction and reports whether `emit` itself rejected. The transaction then commits,
 * or aborts as a database may after a refused write; either way nothing may be recorded.
 */
async function emitRejects<Tx>(
  open: (work: (tx: Tx) => Promise<void>) => Promise<void>,
  emit: (tx: Tx) => Promise<unknown>,
): Promise<boolean> {
  let rejected = false;
  try {
    await open(async (tx) => {
      try {
        await emit(tx);
      } catch {
        rejected = true;
      }
    });
  } catch {
    // The transaction aborted after the refused write: allowed.
  }
  return rejected;
}
