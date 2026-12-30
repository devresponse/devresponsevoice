// emit against Postgres 18: the contracts' EventSink suite (20.6), the wake-up notification once per
// transaction (10.9), and the webhook deliveries it queues with their own payload copies (10.5).

import { EVENT_DELIVERY, type EventEnvelope } from '@devresponse/voice-contracts';
import { FakeKeyWrapper } from '@devresponse/voice-contracts/fakes';
import { EVENT_PAYLOAD_SAMPLES, eventSinkContract } from '@devresponse/voice-contracts/suites';
import { inModule, type PlatformTransaction, withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import { addOperatorWebhook } from '../src/operator.ts';
import { createWebhookService } from '../src/webhooks.ts';
import { asOrgWebhooks, asPlatformWebhooks, emittingSink, ORG_A, ORG_B, publicLookup } from './helpers.ts';

const database = useTestDatabase();

beforeAll(async () => {
  await database.ready();
  await database.seedOrg(ORG_A);
  await database.seedOrg(ORG_B);
});

async function clear(): Promise<void> {
  await asPlatformWebhooks(database.db, async (trx) => {
    await trx.deleteFrom('webhooks.endpoints').execute();
    await trx.deleteFrom('webhooks.events').execute();
  });
}

async function readEvents(): Promise<EventEnvelope[]> {
  return asPlatformWebhooks(database.db, async (trx) => {
    const rows = await trx
      .selectFrom('webhooks.events')
      .select([sql<string>`id::text`.as('id_text'), 'type', 'org_id', 'payload', 'at'])
      .orderBy(sql`webhooks.events.id`)
      .execute();
    return rows.map(
      (row) =>
        ({
          id: row.id_text,
          type: row.type,
          timestamp: row.at.toISOString(),
          org_id: row.org_id,
          data: row.payload,
        }) as EventEnvelope,
    );
  });
}

eventSinkContract<PlatformTransaction>('postgres', {
  create: async () => {
    await database.ready();
    await clear();
    return {
      subject: emittingSink(),
      driver: {
        inTransaction: (orgId, work) => withOrg(database.db, orgId, work),
        inOperatorTransaction: (work) => withPlatform(database.db, work),
        readEvents,
      },
    };
  },
});

describe('emit', () => {
  beforeEach(async () => {
    await clear();
  });

  it('sends one wake-up notification per transaction, not per event (10.9 "Wake-up")', async () => {
    let notifications = 0;
    const sink = emittingSink({
      notify: async (trx) => {
        notifications += 1;
        await sql`select pg_notify('events', '')`.execute(trx);
      },
    });
    await withOrg(database.db, ORG_A, async (tx) => {
      await sink.emit(tx, { type: 'call.started', data: EVENT_PAYLOAD_SAMPLES['call.started'] });
      await sink.emit(tx, { type: 'call.turn', data: EVENT_PAYLOAD_SAMPLES['call.turn'] });
      await sink.emit(tx, { type: 'call.ended', data: EVENT_PAYLOAD_SAMPLES['call.ended'] });
    });
    expect(notifications).toBe(1);
    await withOrg(database.db, ORG_B, (tx) =>
      sink.emit(tx, { type: 'message.created', data: EVENT_PAYLOAD_SAMPLES['message.created'] }),
    );
    expect(notifications).toBe(2);
  });

  it('refuses a handle that is not an open transaction', async () => {
    const sink = emittingSink();
    let kept: unknown;
    await withOrg(database.db, ORG_A, async (tx) => {
      kept = tx;
    });
    await expect(
      sink.emit(kept as never, { type: 'call.started', data: EVENT_PAYLOAD_SAMPLES['call.started'] }),
    ).rejects.toThrow(TypeError);
    await expect(
      sink.emit({ orgId: ORG_A } as never, { type: 'call.started', data: EVENT_PAYLOAD_SAMPLES['call.started'] }),
    ).rejects.toThrow(TypeError);
  });

  it('queues one delivery per endpoint that wants the event, each with its own copy of the envelope (10.5)', async () => {
    const keyWrapper = new FakeKeyWrapper();
    const service = createWebhookService({ keyWrapper, lookup: publicLookup });
    const all = await withOrg(database.db, ORG_A, (tx) => service.create(tx, { url: 'https://a.example.com/all' }));
    const messages = await withOrg(database.db, ORG_A, (tx) =>
      service.create(tx, { url: 'https://a.example.com/messages', events: ['message.created'] }),
    );
    const disabled = await withOrg(database.db, ORG_A, (tx) =>
      service.create(tx, { url: 'https://a.example.com/off', enabled: false }),
    );
    const other = await withOrg(database.db, ORG_B, (tx) => service.create(tx, { url: 'https://b.example.com/all' }));
    const operator = await addOperatorWebhook(
      { db: database.db, keyWrapper, lookup: publicLookup },
      { url: 'https://ops.example.com/hook' },
    );

    const sink = emittingSink();
    const id = await withOrg(database.db, ORG_A, async (tx) => {
      await sink.emit(tx, { type: 'call.turn', data: EVENT_PAYLOAD_SAMPLES['call.turn'] }); // stream only
      return sink.emit(tx, { type: 'message.created', data: EVENT_PAYLOAD_SAMPLES['message.created'] });
    });
    const jobDead = await withPlatform(database.db, (tx) =>
      sink.emit(tx, { type: 'job.dead', data: EVENT_PAYLOAD_SAMPLES['job.dead'] }),
    );

    const rows = await asPlatformWebhooks(database.db, (trx) =>
      trx
        .selectFrom('webhooks.deliveries')
        .select([
          'endpoint_id',
          'org_id',
          sql<string>`event_id::text`.as('event_id'),
          'payload',
          'status',
          'retry_until',
          'created_at',
        ])
        .orderBy('endpoint_id')
        .execute(),
    );
    const byEndpoint = new Map(rows.map((row) => [row.endpoint_id, row]));
    expect(rows).toHaveLength(3);
    expect(byEndpoint.has(disabled.endpoint.id)).toBe(false);
    expect(byEndpoint.has(other.endpoint.id)).toBe(false);
    for (const endpoint of [all, messages]) {
      const row = byEndpoint.get(endpoint.endpoint.id);
      expect(row).toMatchObject({ org_id: ORG_A, event_id: id, status: 'pending' });
      expect(row?.payload).toMatchObject({
        id,
        type: 'message.created',
        org_id: ORG_A,
        data: EVENT_PAYLOAD_SAMPLES['message.created'],
      });
      const window = (row?.retry_until.getTime() ?? 0) - (row?.created_at.getTime() ?? 0);
      expect(Math.abs(window - EVENT_DELIVERY.WEBHOOK_RETRY_WINDOW_MS)).toBeLessThan(5_000);
    }
    expect(byEndpoint.get(operator.endpoint.id)).toMatchObject({ org_id: null, event_id: jobDead, status: 'pending' });
  });

  it('queues none for an organization whose tier has no webhooks, and still writes the event', async () => {
    const keyWrapper = new FakeKeyWrapper();
    const service = createWebhookService({ keyWrapper, lookup: publicLookup });
    await withOrg(database.db, ORG_A, (tx) => service.create(tx, { url: 'https://a.example.com/all' }));
    const operator = await addOperatorWebhook(
      { db: database.db, keyWrapper, lookup: publicLookup },
      { url: 'https://ops.example.com/hook' },
    );
    let asked = 0;
    let allowed = false;
    const sink = emittingSink({
      webhooksAllowed: async () => {
        asked += 1;
        return allowed;
      },
    });
    const message = { type: 'message.created', data: EVENT_PAYLOAD_SAMPLES['message.created'] } as const;
    const endpoints = () =>
      asPlatformWebhooks(database.db, async (trx) =>
        (await trx.selectFrom('webhooks.deliveries').select('org_id').execute()).map((row) => row.org_id),
      );
    // Nobody listens in this organization, so nobody asks.
    await withOrg(database.db, ORG_B, (tx) => sink.emit(tx, message));
    expect(asked).toBe(0);
    await withOrg(database.db, ORG_A, (tx) => sink.emit(tx, message));
    expect(await endpoints()).toEqual([]);
    expect((await readEvents()).map((event) => event.org_id)).toEqual([ORG_B, ORG_A]);
    // The operator's own endpoints are about no organization's tier.
    await withPlatform(database.db, (tx) =>
      sink.emit(tx, { type: 'job.dead', data: EVENT_PAYLOAD_SAMPLES['job.dead'] }),
    );
    expect(await endpoints()).toEqual([null]);
    expect(operator.endpoint.id).toBeTruthy();
    allowed = true;
    await withOrg(database.db, ORG_A, (tx) => sink.emit(tx, message));
    expect(new Set(await endpoints())).toEqual(new Set([null, ORG_A]));
  });

  it('keeps the delivery and the event together: both roll back with the change (10.9 "Source")', async () => {
    const service = createWebhookService({ keyWrapper: new FakeKeyWrapper(), lookup: publicLookup });
    await withOrg(database.db, ORG_A, (tx) => service.create(tx, { url: 'https://a.example.com/all' }));
    const sink = emittingSink();
    await expect(
      withOrg(database.db, ORG_A, async (tx) => {
        await sink.emit(tx, { type: 'message.created', data: EVENT_PAYLOAD_SAMPLES['message.created'] });
        throw new Error('the change failed');
      }),
    ).rejects.toThrow('the change failed');
    const counts = await asOrgWebhooks(database.db, ORG_A, async (trx) => {
      const events = await trx
        .selectFrom('webhooks.events')
        .select(sql<string>`count(*)::text`.as('n'))
        .executeTakeFirst();
      const deliveries = await trx
        .selectFrom('webhooks.deliveries')
        .select(sql<string>`count(*)::text`.as('n'))
        .executeTakeFirst();
      return [events?.n, deliveries?.n];
    });
    expect(counts).toEqual(['0', '0']);
  });

  it('gives the internal events of one aggregate rising versions, in the order they are written', async () => {
    const sink = emittingSink();
    const callId = EVENT_PAYLOAD_SAMPLES['call.started'].call_id;
    await withOrg(database.db, ORG_A, async (tx) => {
      await sink.emit(tx, { type: 'call.started', data: EVENT_PAYLOAD_SAMPLES['call.started'] });
      await sink.emit(tx, { type: 'call.turn', data: EVENT_PAYLOAD_SAMPLES['call.turn'] });
    });
    await withOrg(database.db, ORG_A, (tx) =>
      sink.emit(tx, { type: 'call.ended', data: EVENT_PAYLOAD_SAMPLES['call.ended'] }),
    );
    const versions = await withPlatform(database.db, (tx) =>
      inModule(tx, 'calls', async (trx) => {
        const { rows } = await sql<{ type: string; v: string }>`
          select type, aggregate_version::text as v from calls.outbox
           where aggregate_type = 'call' and aggregate_id = ${callId} and org_id = ${ORG_A}
           order by xid, id`.execute(trx);
        return rows;
      }),
    );
    const mine = versions.slice(-3);
    expect(mine.map((r) => r.type)).toEqual(['calls.call.started.v1', 'calls.call.turn.v1', 'calls.call.ended.v1']);
    const numbers = mine.map((r) => Number(r.v));
    expect(numbers[1]).toBe((numbers[0] ?? 0) + 1);
    expect(numbers[2]).toBe((numbers[0] ?? 0) + 2);
  });
});
