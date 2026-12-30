// The event catalog against the design's lists (10.5, 10.9, 14.6; 7.7), its payloads and envelope,
// and FakeEventSink against its own contract suite (20.6) and through its test controls.

import { describe, expect, it } from '@devresponse/voice-testing';
import type { OrgId, OrgTransaction } from '../src/common.ts';
import { AppointmentStatusSchema } from '../src/domains/appointments.ts';
import { CallTaskReasonSchema, CallTaskStatusSchema } from '../src/domains/tasks.ts';
import {
  compareEventIds,
  EVENT_CATALOG,
  EVENT_TYPES,
  type EventData,
  EventEnvelopeSchema,
  type EventSink,
  type EventType,
  EventTypeSchema,
  OPERATOR_STREAM_EVENT_TYPES,
  ORG_STREAM_EVENT_TYPES,
  parseAnyEventEnvelope,
  parseEventData,
  parseEventEnvelope,
  STANDARD_WEBHOOK_HEADERS,
  WEBHOOK_EVENT_TYPES,
} from '../src/events.ts';
import { FakeEventSink, type FakeOperatorTransaction, fakeOperatorTransaction } from '../src/fakes/events.ts';
import { fakeOrgTransaction } from '../src/fakes/org-transaction.ts';
import { EVENT_PAYLOAD_SAMPLES, type EventSinkDriver, eventSinkContract } from '../src/suites/events.ts';
import { TaskOutcomeSchema } from '../src/tools.ts';

// The design's lists, as written --------------------------------------------------------------------

/** 10.5's table, row by row. Its last row is marked "(operator)". */
const WEBHOOKS_10_5 = [
  'call.started',
  'call.ended',
  'call.transfer_failed',
  'message.created',
  'appointment.created',
  'appointment.changed',
  'appointment.cancelled',
  'appointment.change_requested',
  'call_task.skipped',
  'call_task.completed',
  'campaign.completed',
  'knowledge_document.ready',
  'knowledge_document.failed',
  'knowledge_document.deleted',
  'consent.changed',
  'credential.invalid',
  'vendor.failover',
  'vendor.switched_back',
  'job.dead',
];
const OPERATOR_10_5 = ['vendor.failover', 'vendor.switched_back', 'job.dead'];

/**
 * 10.9 "Events" for an organization's stream. `appointment.*` is 10.5's four appointment events;
 * `knowledge_document.*` is 7.7's six.
 */
const STREAM_10_9 = [
  'call.started',
  'call.updated',
  'call.turn',
  'call.ended',
  'call_task.updated',
  'message.created',
  'appointment.created',
  'appointment.changed',
  'appointment.cancelled',
  'appointment.change_requested',
  'campaign.progress',
  'credential.invalid',
  'knowledge_document.created',
  'knowledge_document.progress',
  'knowledge_document.ready',
  'knowledge_document.failed',
  'knowledge_document.updated',
  'knowledge_document.deleted',
];

/** 14.6: "Events on the stream and outgoing webhooks". */
const BILLING_14_6 = [
  'billing.plan_changed',
  'billing.allowance_80',
  'billing.allowance_exhausted',
  'billing.cap_reached',
  'billing.trial_ending',
  'billing.past_due',
  'billing.invoice_paid',
];

/** 10.9: "The operator stream adds `vendor.*`, `job.dead` and index rebuild progress". The catalog names the last. */
const INDEX_REBUILD_PROGRESS = 'search_index.progress';

/**
 * 10.4: the operator stream carries "all organizations' call events plus `vendor.*`, `job.dead` and
 * `credential.invalid`", and 10.9 adds index rebuild progress. `call.turn` stays off it: an operator
 * reads a transcript by an audited act-as (12 "Operator access").
 */
const OPERATOR_STREAM = [
  'call.started',
  'call.updated',
  'call.ended',
  'credential.invalid',
  'vendor.failover',
  'vendor.switched_back',
  'job.dead',
  INDEX_REBUILD_PROGRESS,
];

/** 7.7's lifecycle table: the six document events, and the three sent as webhooks. */
const DOCUMENT_EVENTS_7_7 = STREAM_10_9.filter((name) => name.startsWith('knowledge_document.'));
const DOCUMENT_WEBHOOKS_7_7 = ['knowledge_document.ready', 'knowledge_document.failed', 'knowledge_document.deleted'];

const sorted = (names: readonly string[]): string[] => [...new Set(names)].sort();

// FakeEventSink passes its own suite -------------------------------------------------------------------

/** Opens fake transactions for a sink: one that throws is rolled back from the sink. */
function fakeDriver(sink: FakeEventSink): EventSinkDriver<FakeOperatorTransaction> {
  return {
    async inTransaction<T>(orgId: OrgId, work: (tx: OrgTransaction) => Promise<T>): Promise<T> {
      const tx = fakeOrgTransaction(orgId);
      try {
        return await work(tx);
      } catch (error) {
        sink.rollback(tx);
        throw error;
      }
    },
    async inOperatorTransaction<T>(work: (tx: FakeOperatorTransaction) => Promise<T>): Promise<T> {
      const tx = fakeOperatorTransaction();
      try {
        return await work(tx);
      } catch (error) {
        sink.rollback(tx);
        throw error;
      }
    },
    async readEvents() {
      return sink.emitted;
    },
  };
}

/** A clock a test moves by hand. */
class ManualClock {
  #ms = Date.parse('2026-12-04T09:00:00Z');
  readonly now = (): Date => new Date(this.#ms);

  advance(seconds: number): void {
    this.#ms += seconds * 1000;
  }
}

eventSinkContract('FakeEventSink', {
  create: () => {
    const sink = new FakeEventSink({ now: new ManualClock().now });
    return { subject: sink, driver: fakeDriver(sink) };
  },
});

// The catalog against the design ---------------------------------------------------------------------

describe('Event catalog (20.1 row 6)', () => {
  it('names every event in 10.5, 10.9 and 14.6, and the index rebuild progress 10.9 adds', () => {
    for (const name of [...WEBHOOKS_10_5, ...STREAM_10_9, ...BILLING_14_6, INDEX_REBUILD_PROGRESS]) {
      expect(EVENT_TYPES).toContain(name);
    }
  });

  it('names no event the design does not (20.1 row 6)', () => {
    expect(sorted(EVENT_TYPES)).toEqual(
      sorted([...WEBHOOKS_10_5, ...STREAM_10_9, ...BILLING_14_6, INDEX_REBUILD_PROGRESS]),
    );
    expect(new Set(EVENT_TYPES).size).toBe(EVENT_TYPES.length);
  });

  it('sends exactly the events of 10.5 and 14.6 as webhooks', () => {
    expect(sorted(WEBHOOK_EVENT_TYPES)).toEqual(sorted([...WEBHOOKS_10_5, ...BILLING_14_6]));
  });

  it("puts exactly the events of 10.9 and 14.6 on an organization's stream", () => {
    expect(sorted(ORG_STREAM_EVENT_TYPES)).toEqual(sorted([...STREAM_10_9, ...BILLING_14_6]));
  });

  it("puts call events, credential.invalid and the operator's events on the operator stream (10.4, 10.9)", () => {
    expect(sorted(OPERATOR_STREAM_EVENT_TYPES)).toEqual(sorted(OPERATOR_STREAM));
  });

  it('streams all six document events and sends only ready, failed and deleted as webhooks (7.7)', () => {
    expect(DOCUMENT_EVENTS_7_7).toHaveLength(6);
    for (const name of DOCUMENT_EVENTS_7_7) {
      const definition = EVENT_CATALOG[EventTypeSchema.parse(name)];
      expect([name, definition.orgStream]).toEqual([name, true]);
      expect([name, definition.webhook]).toEqual([name, DOCUMENT_WEBHOOKS_7_7.includes(name)]);
    }
    expect(EVENT_CATALOG['knowledge_document.progress']).toMatchObject({ orgStream: true, webhook: false });
  });

  it('keeps progress on the stream and the outcome in webhooks: the campaign split 7.7 cites', () => {
    expect(EVENT_CATALOG['campaign.progress']).toMatchObject({ orgStream: true, webhook: false });
    expect(EVENT_CATALOG['campaign.completed']).toMatchObject({ webhook: true });
  });

  it('streams billing events and sends them as webhooks (14.6)', () => {
    for (const name of BILLING_14_6) {
      expect([name, EVENT_CATALOG[EventTypeSchema.parse(name)]]).toMatchObject([
        name,
        { orgStream: true, webhook: true },
      ]);
    }
  });

  it('makes vendor.* and job.dead operator events, never on an organization\'s stream (10.5 "(operator)", 10.9)', () => {
    const operator = EVENT_TYPES.filter((name) => EVENT_CATALOG[name].audience === 'operator');
    expect(sorted(operator)).toEqual(sorted(OPERATOR_10_5));
    for (const name of operator) expect([name, EVENT_CATALOG[name].orgStream]).toEqual([name, false]);
  });

  it('gives every other event an organization, the index rebuild progress included, though only the operator stream shows it (10.9 "Scope", 7.6)', () => {
    for (const name of EVENT_TYPES.filter((type) => !OPERATOR_10_5.includes(type))) {
      expect([name, EVENT_CATALOG[name].audience]).toEqual([name, 'org']);
    }
    expect(EVENT_CATALOG[INDEX_REBUILD_PROGRESS]).toMatchObject({
      orgStream: false,
      operatorStream: true,
      webhook: false,
    });
  });

  it('sends every event somewhere: a stream, a webhook or both', () => {
    for (const name of EVENT_TYPES) {
      const { orgStream, operatorStream, webhook } = EVENT_CATALOG[name];
      expect([name, orgStream || operatorStream || webhook]).toEqual([name, true]);
    }
  });

  it('names each event object.action in lower snake_case, the same on streams and webhooks (10.9)', () => {
    for (const name of EVENT_TYPES) expect(name).toMatch(/^[a-z][a-z_]*\.[a-z][a-z0-9_]*$/);
  });

  it('cites the design for each event and describes it', () => {
    for (const name of EVENT_TYPES) {
      const { section, description } = EVENT_CATALOG[name];
      expect([name, /\d+\.\d+/.test(section)]).toEqual([name, true]);
      expect(description.length).toBeGreaterThan(10);
    }
  });
});

// Payloads ---------------------------------------------------------------------------------------

/** Keys a thin payload never has (7.7 "Thin payloads"): content, names, numbers, files and URLs. */
const NOT_THIN = [
  'title',
  'name',
  'file_name',
  'filename',
  'body',
  'text',
  'transcript',
  'summary',
  'content',
  'extracted_text',
  'phone',
  'e164',
  'from',
  'to',
  'email',
  'url',
  'signed_url',
];

/** Every key in a JSON value, at any depth. */
function keysOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(keysOf);
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, inner]) => [key, ...keysOf(inner)]);
}

function accepts(type: EventType, data: unknown): boolean {
  return EVENT_CATALOG[type].payload.safeParse(data).success;
}

describe('Event payloads (20.1 row 6)', () => {
  it('has a sample for every event', () => {
    expect(sorted(Object.keys(EVENT_PAYLOAD_SAMPLES))).toEqual(sorted(EVENT_TYPES));
  });

  for (const type of EVENT_TYPES) {
    it(`${type}: parses its sample, and refuses an extra key or a missing one`, () => {
      const sample: Record<string, unknown> = { ...EVENT_PAYLOAD_SAMPLES[type] };
      expect(parseEventData(type, sample)).toEqual(sample);
      expect(accepts(type, { ...sample, extra: true })).toBe(false);
      for (const key of Object.keys(sample)) {
        const { [key]: _, ...missing } = sample;
        expect([key, accepts(type, missing)]).toEqual([key, false]);
      }
    });
  }

  it('keeps nested objects strict: a document error, document counts, an amount, a campaign tally', () => {
    const failed = EVENT_PAYLOAD_SAMPLES['knowledge_document.failed'];
    expect(accepts('knowledge_document.failed', { ...failed, error: { ...failed.error, file_name: 'a.pdf' } })).toBe(
      false,
    );
    expect(accepts('knowledge_document.failed', { ...failed, counts: { ...failed.counts, words: 3 } })).toBe(false);
    const paid = EVENT_PAYLOAD_SAMPLES['billing.invoice_paid'];
    expect(accepts('billing.invoice_paid', { ...paid, amount: { ...paid.amount, url: 'https://example.com' } })).toBe(
      false,
    );
    const tally = EVENT_PAYLOAD_SAMPLES['campaign.progress'];
    expect(accepts('campaign.progress', { ...tally, outcomes: { ...tally.outcomes, maybe: 1 } })).toBe(false);
    const { busy: _, ...outcomes } = tally.outcomes;
    expect(accepts('campaign.progress', { ...tally, outcomes })).toBe(false);
  });

  it('tallies a campaign by every final outcome of OUT-4, and only those', () => {
    const tally = EVENT_PAYLOAD_SAMPLES['campaign.completed'];
    expect(Object.keys(tally.outcomes).sort()).toEqual([...TaskOutcomeSchema.options].sort());
  });

  it('carries IDs, statuses, counts and codes only: text in call.turn alone (7.7 "Thin payloads", 10.9)', () => {
    for (const type of EVENT_TYPES) {
      const allowed = type === 'call.turn' ? ['text'] : [];
      const found = keysOf(EVENT_PAYLOAD_SAMPLES[type]).filter(
        (key) => NOT_THIN.includes(key) && !allowed.includes(key),
      );
      expect([type, found]).toEqual([type, []]);
    }
  });

  it('allows each knowledge_document event only its statuses (7.7 "Lifecycle")', () => {
    const state = EVENT_PAYLOAD_SAMPLES['knowledge_document.ready'];
    expect(accepts('knowledge_document.created', { ...state, status: 'ready' })).toBe(false);
    expect(accepts('knowledge_document.ready', { ...state, status: 'queued' })).toBe(false);
    expect(accepts('knowledge_document.failed', EVENT_PAYLOAD_SAMPLES['knowledge_document.ready'])).toBe(false);
    for (const status of ['queued', 'ready', 'deleting'] as const) {
      expect([status, accepts('knowledge_document.updated', { ...state, status })]).toEqual([status, true]);
    }
    const processing = EVENT_PAYLOAD_SAMPLES['knowledge_document.progress'];
    expect(accepts('knowledge_document.updated', processing)).toBe(true);
    expect(accepts('knowledge_document.updated', EVENT_PAYLOAD_SAMPLES['knowledge_document.failed'])).toBe(true);
  });

  it('sets a stage exactly while processing, and progress only then (7.7)', () => {
    const processing = EVENT_PAYLOAD_SAMPLES['knowledge_document.progress'];
    expect(accepts('knowledge_document.progress', { ...processing, stage: null })).toBe(false);
    expect(accepts('knowledge_document.progress', { ...processing, progress: null })).toBe(true);
    const ready = EVENT_PAYLOAD_SAMPLES['knowledge_document.ready'];
    expect(accepts('knowledge_document.ready', { ...ready, stage: 'indexing' })).toBe(false);
    expect(accepts('knowledge_document.ready', { ...ready, progress: 100 })).toBe(false);
  });

  it('keeps progress a whole percentage from 0 to 100 (7.7 "Progress")', () => {
    const processing = EVENT_PAYLOAD_SAMPLES['knowledge_document.progress'];
    for (const progress of [0, 100])
      expect(accepts('knowledge_document.progress', { ...processing, progress })).toBe(true);
    for (const progress of [-1, 101, 40.5]) {
      expect([progress, accepts('knowledge_document.progress', { ...processing, progress })]).toEqual([
        progress,
        false,
      ]);
    }
  });

  it('requires the error on a failed document, with retryable matching its code (7.7 "Errors")', () => {
    const failed = EVENT_PAYLOAD_SAMPLES['knowledge_document.failed'];
    expect(accepts('knowledge_document.failed', { ...failed, error: null })).toBe(false);
    expect(accepts('knowledge_document.failed', { ...failed, error: { ...failed.error, retryable: true } })).toBe(
      false,
    );
    expect(
      accepts('knowledge_document.failed', {
        ...failed,
        error: {
          code: 'embedding_unavailable',
          message: 'Embeddings are unavailable.',
          retryable: true,
          stage: 'embedding',
        },
      }),
    ).toBe(true);
  });

  it('records "stop calling me" as voice, any, withdrawn (11.3)', () => {
    const consent = EVENT_PAYLOAD_SAMPLES['consent.changed'];
    expect(accepts('consent.changed', { ...consent, purpose: 'any' })).toBe(true);
    expect(accepts('consent.changed', { ...consent, purpose: 'reminder' })).toBe(true);
    expect(accepts('consent.changed', { ...consent, purpose: 'everything' })).toBe(false);
  });

  it('carries amounts as integer minor units, in one currency per event (14.6)', () => {
    const cap = EVENT_PAYLOAD_SAMPLES['billing.cap_reached'];
    expect(accepts('billing.cap_reached', { ...cap, overage: { amount_minor: 50.04, currency: 'CAD' } })).toBe(false);
    expect(accepts('billing.cap_reached', { ...cap, overage: { amount_minor: 5004, currency: 'USD' } })).toBe(false);
    const paid = EVENT_PAYLOAD_SAMPLES['billing.invoice_paid'];
    expect(accepts('billing.invoice_paid', { ...paid, tax: { amount_minor: 1131, currency: 'USD' } })).toBe(false);
  });

  it('takes a transcript turn from the caller or the agent (10.9)', () => {
    const turn = EVENT_PAYLOAD_SAMPLES['call.turn'];
    expect(accepts('call.turn', { ...turn, speaker: 'agent' })).toBe(true);
    expect(accepts('call.turn', { ...turn, speaker: 'staff' })).toBe(false);
    expect(accepts('call.turn', { ...turn, text: '' })).toBe(false);
  });

  it('moves a failover to another adapter, of a dependency in 7.2 (7.3)', () => {
    const failover = EVENT_PAYLOAD_SAMPLES['vendor.failover'];
    expect(accepts('vendor.failover', { ...failover, to_adapter: failover.from_adapter })).toBe(false);
    expect(accepts('vendor.failover', { ...failover, dependency: 'telephony' })).toBe(false);
  });

  it('checks codes from other domains for form only: lower snake_case (an open list, as 7.7)', () => {
    const updated = EVENT_PAYLOAD_SAMPLES['call.updated'];
    expect(accepts('call.updated', { ...updated, status: 'transferring' })).toBe(true);
    expect(accepts('call.updated', { ...updated, status: 'In Progress' })).toBe(false);
  });

  it("uses a domain contract's own vocabulary where it lists one: call tasks and appointments", () => {
    const updated = EVENT_PAYLOAD_SAMPLES['call_task.updated'];
    for (const status of CallTaskStatusSchema.options) {
      expect(accepts('call_task.updated', { ...updated, status })).toBe(true);
    }
    expect(accepts('call_task.updated', { ...updated, status: 'paused' })).toBe(false);

    // A skipped attempt carries every reason a task records: mayCall's, the reservation's, a failed route.
    const skipped = EVENT_PAYLOAD_SAMPLES['call_task.skipped'];
    for (const reason of CallTaskReasonSchema.options) {
      expect(accepts('call_task.skipped', { ...skipped, reason })).toBe(true);
    }
    for (const reason of ['do_not_call', 'no_minutes_left', 'spending_cap_reached', 'route_failed']) {
      expect(CallTaskReasonSchema.options).toContain(reason);
    }
    expect(accepts('call_task.skipped', { ...skipped, reason: 'too_late' })).toBe(false);

    for (const type of ['appointment.created', 'appointment.changed', 'appointment.cancelled'] as const) {
      const sampleData = EVENT_PAYLOAD_SAMPLES[type];
      for (const status of AppointmentStatusSchema.options) {
        expect(accepts(type, { ...sampleData, status })).toBe(true);
      }
      expect(accepts(type, { ...sampleData, status: 'rescheduled' })).toBe(false);
    }

    // A change that waits for the staff names what was asked and the call it was asked on (review item 21).
    const requested = EVENT_PAYLOAD_SAMPLES['appointment.change_requested'];
    for (const action of ['cancel', 'reschedule', 'confirm']) {
      expect(accepts('appointment.change_requested', { ...requested, action })).toBe(true);
    }
    expect(accepts('appointment.change_requested', { ...requested, action: 'move' })).toBe(false);
    expect(accepts('appointment.change_requested', { appointment_id: 'apt_9', action: 'cancel' })).toBe(false);
  });
});

// The envelope -----------------------------------------------------------------------------------

function envelopeOf<T extends EventType>(type: T, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const orgId = EVENT_CATALOG[type].audience === 'org' ? 'org_a' : null;
  return {
    id: '42',
    type,
    timestamp: '2026-12-04T09:00:00Z',
    org_id: orgId,
    data: EVENT_PAYLOAD_SAMPLES[type],
    ...overrides,
  };
}

describe('Event envelope (10.5, 10.9)', () => {
  it('parses the envelope the stream and webhooks both carry, for every event', () => {
    for (const type of EVENT_TYPES) {
      const envelope = envelopeOf(type);
      expect(parseEventEnvelope(type, envelope)).toEqual(envelope);
      expect(EventEnvelopeSchema.parse(envelope)).toEqual(envelope);
    }
  });

  it('carries an organization\'s ID on its events, and null on the operator\'s (10.9 "Scope")', () => {
    expect(() => parseEventEnvelope('message.created', envelopeOf('message.created', { org_id: null }))).toThrow();
    expect(() => parseEventEnvelope('job.dead', envelopeOf('job.dead', { org_id: 'org_a' }))).toThrow();
    expect(parseEventEnvelope('job.dead', envelopeOf('job.dead')).org_id).toBeNull();
  });

  it('refuses an extra key, an ID that is not a positive integer, or a timestamp with no offset', () => {
    expect(() => parseEventEnvelope('call.turn', envelopeOf('call.turn', { attempt: 1 }))).toThrow();
    for (const id of ['0', '-3', '4.2', 'evt_1', '', '12345678901234567890']) {
      expect([id, EventEnvelopeSchema.safeParse(envelopeOf('call.turn', { id })).success]).toEqual([id, false]);
    }
    expect(() => parseEventEnvelope('call.turn', envelopeOf('call.turn', { timestamp: '2026-12-04 09:00' }))).toThrow();
    expect(
      parseEventEnvelope('call.turn', envelopeOf('call.turn', { timestamp: '2026-12-04T04:00:00-05:00' })).id,
    ).toBe('42');
  });

  it("refuses an envelope whose data doesn't match its type", () => {
    expect(() => parseEventEnvelope('call.ended', envelopeOf('call.started'))).toThrow();
    const swapped = { ...envelopeOf('call.started'), data: EVENT_PAYLOAD_SAMPLES['call.ended'] };
    expect(EventEnvelopeSchema.safeParse(swapped).success).toBe(false);
  });

  it('reads an unknown type as null, so readers treat event types as an open list (7.7)', () => {
    expect(parseAnyEventEnvelope(envelopeOf('call.turn', { type: 'call.recorded' }))).toBeNull();
    expect(parseAnyEventEnvelope(envelopeOf('call.turn'))?.type).toBe('call.turn');
    expect(() => parseAnyEventEnvelope(envelopeOf('call.turn', { data: {} }))).toThrow();
    expect(() => parseAnyEventEnvelope({ id: '1' })).toThrow();
  });

  it('orders event IDs as integers, past 2^53 too (10.5: ignore an event older than the last applied)', () => {
    expect(compareEventIds('9', '10')).toBe(-1);
    expect(compareEventIds('10', '9')).toBe(1);
    expect(compareEventIds('77', '77')).toBe(0);
    expect(compareEventIds('9007199254740993', '9007199254740992')).toBe(1);
    expect(() => compareEventIds('evt_1', '2')).toThrow();
  });

  it('names the Standard Webhooks headers; webhook-id is the event ID (10.5)', () => {
    expect(STANDARD_WEBHOOK_HEADERS).toEqual({
      id: 'webhook-id',
      timestamp: 'webhook-timestamp',
      signature: 'webhook-signature',
    });
  });
});

// FakeEventSink's test controls ------------------------------------------------------------------

function sample<T extends EventType>(type: T): { type: T; data: EventData<T> } {
  return { type, data: structuredClone(EVENT_PAYLOAD_SAMPLES[type]) };
}

describe('FakeEventSink controls', () => {
  it('serves as the sink of domain services and of operator code (20.6)', async () => {
    const sink = new FakeEventSink<{ readonly pool: 'operator' }>();
    const forServices: EventSink<OrgTransaction> = sink;
    const forOperators: EventSink<{ readonly pool: 'operator' }> = sink;
    await forServices.emit(fakeOrgTransaction('org_a'), sample('message.created'));
    await forOperators.emit({ pool: 'operator' }, sample('vendor.failover'));
    expect(sink.emitted.map((event) => [event.type, event.org_id])).toEqual([
      ['message.created', 'org_a'],
      ['vendor.failover', null],
    ]);
  });

  it('records envelopes in emit order, with IDs "1", "2"… and the time from its clock', async () => {
    const clock = new ManualClock();
    const sink = new FakeEventSink({ now: clock.now });
    expect(await sink.emit(fakeOrgTransaction('org_a'), sample('call.started'))).toBe('1');
    clock.advance(90);
    expect(await sink.emit(fakeOrgTransaction('org_a'), sample('call.ended'))).toBe('2');
    expect(sink.emitted).toEqual([
      envelopeOf('call.started', { id: '1', timestamp: '2026-12-04T09:00:00.000Z' }),
      envelopeOf('call.ended', { id: '2', timestamp: '2026-12-04T09:01:30.000Z' }),
    ]);
    expect(sink.last?.id).toBe('2');
  });

  it('runs by default on a clock stopped at 2026-01-01T00:00:00Z, so event timestamps are the same on every run (README "Fakes")', async () => {
    const sink = new FakeEventSink();
    await sink.emit(fakeOrgTransaction('org_a'), sample('call.started'));
    await sink.emit(fakeOperatorTransaction(), sample('job.dead'));
    expect(sink.emitted.map((event) => event.timestamp)).toEqual([
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
    ]);
  });

  it("copies what it records: changing the caller's data or a read envelope changes nothing", async () => {
    const sink = new FakeEventSink();
    const event = sample('call.updated');
    await sink.emit(fakeOrgTransaction('org_a'), event);
    event.data.status = 'ended';
    const [read] = sink.emitted;
    if (read?.type === 'call.updated') read.data.route = 'A-oa-tw';
    expect(sink.emitted[0]?.data).toEqual(EVENT_PAYLOAD_SAMPLES['call.updated']);
  });

  it('filters by type and by organization', async () => {
    const sink = new FakeEventSink();
    await sink.emit(fakeOrgTransaction('org_a'), sample('call.turn'));
    await sink.emit(fakeOrgTransaction('org_b'), sample('call.turn'));
    await sink.emit(fakeOrgTransaction('org_a'), sample('call.ended'));
    await sink.emit(fakeOperatorTransaction(), sample('job.dead'));
    expect(sink.ofType('call.turn').map((event) => event.org_id)).toEqual(['org_a', 'org_b']);
    expect(sink.ofType('call.turn')[0]?.data.speaker).toBe('caller');
    expect(sink.forOrg('org_a').map((event) => event.type)).toEqual(['call.turn', 'call.ended']);
    expect(sink.ofType('vendor.failover')).toEqual([]);
  });

  it("rolls back one transaction's events and never reuses their IDs (10.9)", async () => {
    const sink = new FakeEventSink();
    const kept = fakeOrgTransaction('org_a');
    const lost = fakeOrgTransaction('org_a');
    await sink.emit(kept, sample('knowledge_document.created'));
    await sink.emit(lost, sample('knowledge_document.progress'));
    await sink.emit(lost, sample('knowledge_document.ready'));
    expect(sink.rollback(lost)).toBe(2);
    expect(await sink.emit(kept, sample('knowledge_document.updated'))).toBe('4');
    expect(sink.emitted.map((event) => event.id)).toEqual(['1', '4']);
    expect(sink.rollback(lost)).toBe(0);
  });

  it('fails the next emit once when told to, recording nothing', async () => {
    const sink = new FakeEventSink();
    const failure = new Error('connection lost');
    sink.failNext(failure);
    await expect(sink.emit(fakeOrgTransaction('org_a'), sample('call.started'))).rejects.toThrow('connection lost');
    expect(sink.emitted).toEqual([]);
    expect(await sink.emit(fakeOrgTransaction('org_a'), sample('call.started'))).toBe('1');
  });

  it('refuses wrong data with the ZodError the catalog gives, and a misplaced event with a TypeError', async () => {
    const sink = new FakeEventSink();
    const untyped = sink as unknown as { emit(tx: unknown, event: unknown): Promise<string> };
    const wrong = { type: 'call.turn', data: { ...EVENT_PAYLOAD_SAMPLES['call.turn'], seq: -1 } };
    await expect(untyped.emit(fakeOrgTransaction('org_a'), wrong)).rejects.toThrow();
    await expect(untyped.emit(fakeOperatorTransaction(), sample('call.turn'))).rejects.toThrow(TypeError);
    await expect(untyped.emit(fakeOrgTransaction('org_a'), sample('job.dead'))).rejects.toThrow(TypeError);
    await expect(untyped.emit(fakeOrgTransaction('org_a'), { type: 'call.turn' })).rejects.toThrow(TypeError);
    expect(sink.emitted).toEqual([]);
  });

  it('forgets every event on clear, and IDs keep increasing', async () => {
    const sink = new FakeEventSink();
    await sink.emit(fakeOrgTransaction('org_a'), sample('credential.invalid'));
    sink.clear();
    expect(sink.emitted).toEqual([]);
    expect(sink.last).toBeUndefined();
    expect(await sink.emit(fakeOrgTransaction('org_a'), sample('credential.invalid'))).toBe('2');
  });
});
