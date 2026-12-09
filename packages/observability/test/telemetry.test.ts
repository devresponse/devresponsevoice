// The SDK registered by startTelemetry: the catalog's metrics reach the metric store with the
// catalog's bucket boundaries, insert-only across copies; a clean stop exports the last data; spans
// nest and log lines inside them carry the trace ID; and the OTLP export sends metrics and traces when
// configured.

import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { LATENCY_BOUNDARIES_MS, METRICS } from '@devresponse/voice-contracts';
import { countMetric, createLogger, recordDuration, withSpan } from '@devresponse/voice-core';
import { platformDb, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { afterEach, describe, expect, it } from '@devresponse/voice-testing';
import { readSeries, startTelemetry, type Telemetry } from '../src/index.ts';
import type { ObservabilityTables } from '../src/tables.ts';

const database = useTestDatabase();
const silent = createLogger({ write: () => {} });
const HOUR_MS = 3_600_000;

let running: Telemetry[] = [];
afterEach(async () => {
  for (const telemetry of running) await telemetry.stop();
  running = [];
  await withPlatform(database.db, (tx) =>
    platformDb<ObservabilityTables>(tx).deleteFrom('observability_metric_points').execute(),
  );
});

function start(options: Partial<Parameters<typeof startTelemetry>[0]> = {}): Telemetry {
  const telemetry = startTelemetry({
    role: 'runner',
    version: 'test',
    logger: silent,
    db: database.db,
    exportIntervalMs: HOUR_MS,
    source: {},
    ...options,
  });
  running.push(telemetry);
  return telemetry;
}

async function stored() {
  return withPlatform(database.db, (tx) =>
    platformDb<ObservabilityTables>(tx)
      .selectFrom('observability_metric_points')
      .selectAll()
      .orderBy('metric')
      .orderBy('value')
      .execute(),
  );
}

describe('the metric store reader', () => {
  it('writes counters and histograms on the catalog boundaries, one row per attribute set', async () => {
    await database.ready();
    const telemetry = start();
    expect(telemetry.store).toBe(true);
    expect(telemetry.otlp).toBe(false);
    countMetric(METRICS.INBOUND_CALLS, { answered_by: 'agent' });
    countMetric(METRICS.INBOUND_CALLS, { answered_by: 'agent' });
    countMetric(METRICS.INBOUND_CALLS, { answered_by: 'nobody' });
    recordDuration(METRICS.CALL_SETUP_DURATION, 120, { outcome: 'accepted' });
    recordDuration(METRICS.CALL_SETUP_DURATION, 300, { outcome: 'accepted' });
    recordDuration(METRICS.CALL_SETUP_DURATION, 301, { outcome: 'accepted' });
    await telemetry.flush();

    const rows = await stored();
    expect(rows.map((row) => [row.metric, row.attributes, row.value])).toEqual([
      ['voice.call_setup.duration', { outcome: 'accepted' }, 3],
      ['voice.inbound.calls', { answered_by: 'nobody' }, 1],
      ['voice.inbound.calls', { answered_by: 'agent' }, 2],
    ]);
    const histogram = rows[0];
    expect(histogram?.span_seconds).toBe(60);
    expect(histogram?.sum).toBe(721);
    // One count per bucket: one more than the catalog's boundaries, which the SDK kept from core's advice.
    const buckets = (histogram?.buckets ?? []).map(Number);
    expect(buckets).toHaveLength(LATENCY_BOUNDARIES_MS.length + 1);
    const at300 = LATENCY_BOUNDARIES_MS.indexOf(300);
    expect(buckets[at300 - 1]).toBe(1); // 120 ms: (100, 200]
    expect(buckets[at300]).toBe(1); // 300 ms: (200, 300], upper bound included
    expect(buckets[at300 + 1]).toBe(1); // 301 ms: (300, 400]
    expect((histogram?.period_start.getTime() ?? 1) % 60_000).toBe(0);
  });

  it('exports deltas: a second export holds only what was recorded since', async () => {
    await database.ready();
    const telemetry = start();
    countMetric(METRICS.INBOUND_CALLS, { answered_by: 'agent' });
    await telemetry.flush();
    await telemetry.flush();
    countMetric(METRICS.INBOUND_CALLS, { answered_by: 'agent' });
    await telemetry.flush();
    const rows = await stored();
    expect(rows.map((row) => row.value)).toEqual([1, 1]);
  });

  it('keeps every copy: two copies writing the same minute add up', async () => {
    await database.ready();
    // Two copies, as two edge or runner processes would be: the store reader of each writes its own rows.
    const first = start();
    countMetric(METRICS.INBOUND_CALLS, { answered_by: 'agent' });
    await first.flush();
    await first.stop();
    const second = start();
    countMetric(METRICS.INBOUND_CALLS, { answered_by: 'agent' });
    countMetric(METRICS.INBOUND_CALLS, { answered_by: 'agent' });
    await second.flush();
    const now = Date.now();
    const series = await readSeries(database.db, {
      from: new Date(now - HOUR_MS),
      to: new Date(now + HOUR_MS),
      metrics: [METRICS.INBOUND_CALLS.name],
    });
    expect(series).toEqual([
      { metric: 'voice.inbound.calls', attributes: { answered_by: 'agent' }, value: 3, buckets: null },
    ]);
  });

  it('exports the last data on a clean stop, then records nothing', async () => {
    await database.ready();
    const telemetry = start();
    recordDuration(METRICS.TOOL_DURATION, 50, { tool: 'searchKnowledge', outcome: 'ok' });
    await telemetry.stop();
    expect((await stored()).map((row) => row.metric)).toEqual(['voice.tool.duration']);
    recordDuration(METRICS.TOOL_DURATION, 50, { tool: 'searchKnowledge', outcome: 'ok' });
    await telemetry.stop();
    expect(await stored()).toHaveLength(1);
  });

  it('keeps no store in the parser, which has no database', () => {
    const telemetry = start({ role: 'parser', db: undefined });
    expect(telemetry.store).toBe(false);
  });
});

describe('spans', () => {
  it('nest, and log lines inside a span carry its trace ID', async () => {
    start({ db: undefined });
    const lines: Array<Record<string, unknown>> = [];
    const logger = createLogger({ write: (line) => lines.push(JSON.parse(line) as Record<string, unknown>) });
    let outer = '';
    let innerParent = '';
    await withSpan('outer', async (span) => {
      outer = span.spanContext().traceId;
      await new Promise((resolve) => setTimeout(resolve, 1));
      await withSpan('inner', async (inner) => {
        innerParent = inner.spanContext().traceId;
        logger.info('inside');
      });
    });
    logger.info('outside');
    expect(outer).toMatch(/^[0-9a-f]{32}$/);
    expect(innerParent).toBe(outer);
    expect(lines[0]?.trace_id).toBe(outer);
    expect(lines[1]?.trace_id).toBeUndefined();
  });
});

describe('the OTLP export', () => {
  let server: Server | null = null;
  afterEach(async () => {
    const open = server;
    server = null;
    if (open !== null) await new Promise((resolve) => open.close(resolve));
  });

  it('sends metrics and traces to the configured endpoint, beside the store', async () => {
    await database.ready();
    const paths: string[] = [];
    server = createServer((request: IncomingMessage, response) => {
      request.resume();
      request.on('end', () => {
        paths.push(request.url ?? '');
        response.writeHead(200, { 'content-type': 'application/x-protobuf' }).end();
      });
    });
    const open = server;
    await new Promise<void>((resolve) => open.listen(0, '127.0.0.1', resolve));
    const { port } = open.address() as AddressInfo;
    const endpoint = ['http://127.0.0.1', String(port)].join(':');
    const previous = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = endpoint;
    try {
      const telemetry = start({ source: { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint } });
      expect(telemetry.otlp).toBe(true);
      countMetric(METRICS.INBOUND_CALLS, { answered_by: 'agent' });
      await withSpan('probe', async () => {});
      await telemetry.flush();
    } finally {
      if (previous === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
      else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = previous;
    }
    expect([...new Set(paths)].sort()).toEqual(['/v1/metrics', '/v1/traces']);
    expect((await stored()).map((row) => row.metric)).toEqual(['voice.inbound.calls']);
  });
});
