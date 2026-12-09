import { describe, expect, it } from '@devresponse/voice-testing';
import { DELETION_AND_BACKUPS, SLO_TARGETS } from '../src/constants.ts';
import {
  DATABASE_VOLUME,
  DEAD_MANS_SWITCH_NAMES,
  DEAD_MANS_SWITCHES,
  type DeadMansSwitchSpec,
  INBOUND_ANSWERED_BY,
  INBOUND_CALLER_LEFT_WITHIN_MS,
  LATENCY_BOUNDARIES_MS,
  LATENCY_SLO_SHARE,
  METRIC_CODE_PATTERN,
  METRICS,
  type MetricSpec,
  SLOS,
  type SloSpec,
} from '../src/telemetry.ts';

const metrics: MetricSpec[] = Object.values(METRICS);
const slos: readonly SloSpec[] = SLOS;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

describe('telemetry: metrics', () => {
  it('names each metric once, under voice.', () => {
    const names = metrics.map((metric) => metric.name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).toMatch(/^voice\.[a-z_]+(\.[a-z_]+)+$/);
  });

  it('gives each histogram ascending, positive boundaries in milliseconds', () => {
    for (const metric of metrics) {
      if (metric.kind !== 'histogram') continue;
      expect(metric.unit).toBe('ms');
      expect(metric.boundaries.length).toBeGreaterThan(0);
      expect(metric.boundaries[0]).toBeGreaterThan(0);
      for (let i = 1; i < metric.boundaries.length; i++) {
        expect(metric.boundaries[i]).toBeGreaterThan(metric.boundaries[i - 1] as number);
      }
    }
  });

  it('lists each closed attribute without repeats, and only codes the pattern accepts', () => {
    for (const metric of metrics) {
      for (const allowed of Object.values(metric.attributes)) {
        if (allowed === 'code') continue;
        expect(allowed.length).toBeGreaterThan(0);
        expect(new Set(allowed).size).toBe(allowed.length);
        expect(allowed).not.toContain('other');
      }
    }
    expect(METRIC_CODE_PATTERN.test('gpt-live')).toBe(true);
    expect(METRIC_CODE_PATTERN.test('ultravox')).toBe(true);
    for (const bad of ['', 'GPT', 'org 1', '+15555550123', 'x'.repeat(65), '1abc']) {
      expect(METRIC_CODE_PATTERN.test(bad)).toBe(false);
    }
  });

  it('counts a caller who left early and a call passed on for limits in neither availability SLO', () => {
    expect(INBOUND_CALLER_LEFT_WITHIN_MS).toBe(SLO_TARGETS.FIRST_AGENT_AUDIO_P95_MS);
    const availability = slos.filter((slo) => slo.metric === METRICS.INBOUND_CALLS.name);
    expect(availability.map((slo) => slo.name)).toEqual(['inbound_answered', 'inbound_answered_by_agent']);
    for (const slo of availability) {
      expect(slo.counted?.answered_by).toEqual(['agent', 'nobody', 'safety_net']);
    }
    expect(availability[0]?.good?.answered_by).toEqual(['agent', 'safety_net']);
    expect(availability[1]?.good?.answered_by).toEqual(['agent']);
    expect([...INBOUND_ANSWERED_BY].sort()).toEqual([
      'agent',
      'caller_left',
      'nobody',
      'safety_net',
      'safety_net_limits',
    ]);
  });
});

describe('telemetry: SLOs', () => {
  it("has 13.4's six SLOs, in its order, with its targets", () => {
    expect(slos.map((slo) => [slo.name, slo.target, slo.thresholdMs ?? null])).toEqual([
      ['inbound_answered', SLO_TARGETS.INBOUND_ANSWERED_RATIO, null],
      ['inbound_answered_by_agent', SLO_TARGETS.INBOUND_ANSWERED_BY_AGENT_RATIO, null],
      ['call_setup_accepted', LATENCY_SLO_SHARE, SLO_TARGETS.CALL_SETUP_P95_MS],
      ['tool_answer', LATENCY_SLO_SHARE, SLO_TARGETS.TOOL_ANSWER_P95_MS],
      ['first_agent_audio', LATENCY_SLO_SHARE, SLO_TARGETS.FIRST_AGENT_AUDIO_P95_MS],
      ['events_stream_lag', LATENCY_SLO_SHARE, SLO_TARGETS.EVENTS_STREAM_LAG_P95_MS],
    ]);
    expect(LATENCY_SLO_SHARE).toBe(0.95);
  });

  it('measures each SLO on a metric of the catalog, with attribute values it has', () => {
    for (const slo of slos) {
      const metric = metrics.find((candidate) => candidate.name === slo.metric);
      expect(metric).toBeDefined();
      if (metric === undefined) continue;
      for (const filter of [slo.counted, slo.good]) {
        for (const [key, values] of Object.entries(filter ?? {})) {
          const allowed = metric.attributes[key];
          expect(allowed).toBeDefined();
          if (allowed === undefined || allowed === 'code') continue;
          for (const value of values) expect(allowed).toContain(value);
        }
      }
      // Good is a subset of counted.
      for (const [key, values] of Object.entries(slo.good ?? {})) {
        const counted = slo.counted?.[key];
        if (counted !== undefined) for (const value of values) expect(counted).toContain(value);
      }
      // An availability SLO says which events are good; a latency SLO, its threshold. Never both.
      expect((slo.good === undefined) !== (slo.thresholdMs === undefined)).toBe(true);
    }
  });

  it("puts each latency SLO's threshold on a bucket boundary of its histogram", () => {
    for (const slo of slos) {
      if (slo.thresholdMs === undefined) continue;
      const metric = metrics.find((candidate) => candidate.name === slo.metric);
      expect(metric?.kind).toBe('histogram');
      if (metric?.kind !== 'histogram') continue;
      expect(metric.boundaries).toContain(slo.thresholdMs);
    }
    for (const threshold of [
      SLO_TARGETS.CALL_SETUP_P95_MS,
      SLO_TARGETS.TOOL_ANSWER_P95_MS,
      SLO_TARGETS.FIRST_AGENT_AUDIO_P95_MS,
      SLO_TARGETS.EVENTS_STREAM_LAG_P95_MS,
    ]) {
      expect(LATENCY_BOUNDARIES_MS as readonly number[]).toContain(threshold);
    }
  });
});

describe("telemetry: dead man's switches", () => {
  it("has 13.4's eight switches, in its order", () => {
    expect(DEAD_MANS_SWITCH_NAMES).toEqual([
      'job_queue',
      'lease_sweeper',
      'wal_archive',
      'safety_net_map',
      'search_outbox',
      'queued_document',
      'storage_reconciler',
      'backups',
    ]);
  });

  it('names each switch as the table accepts, with an owner, and thresholds that leave room for a late report', () => {
    for (const name of DEAD_MANS_SWITCH_NAMES) {
      const spec: DeadMansSwitchSpec = DEAD_MANS_SWITCHES[name];
      // packages/db migration 20261210050000: CHECK (name ~ '^[a-z][a-z0-9_]{0,62}$').
      expect(name).toMatch(/^[a-z][a-z0-9_]{0,62}$/);
      expect(spec.owner).toMatch(/^W1-[A-Z]+$/);
      expect(spec.reports.length).toBeGreaterThan(0);
      expect(spec.everyMs).toBeGreaterThanOrEqual(MINUTE_MS);
      // A report may come late without the switch firing.
      expect(spec.staleAfterMs).toBeGreaterThan(spec.everyMs);
      if (spec.maxAgeMs !== null) expect(spec.maxAgeMs).toBeGreaterThan(0);
    }
  });

  it('fires on a backup older than the 30 days kept, the day its base backup may add and a day for the daily delete', () => {
    expect(DEAD_MANS_SWITCHES.backups.maxAgeMs).toBe((DELETION_AND_BACKUPS.BACKUP_RETENTION_DAYS + 2) * DAY_MS);
    expect(DEAD_MANS_SWITCHES.backups.staleAfterMs).toBe(26 * 60 * MINUTE_MS);
  });
});

describe('telemetry: the database volume (docs/briefs/QUESTIONS.md Q44)', () => {
  it('pages at 80% of the volume, from a report every 10 minutes that goes stale after an hour', () => {
    // packages/db migration 20261210130000: CHECK (volume ~ '^[a-z][a-z0-9_]{0,62}$').
    expect(DATABASE_VOLUME.volume).toMatch(/^[a-z][a-z0-9_]{0,62}$/);
    expect(DATABASE_VOLUME.pageAtShare).toBe(0.8);
    expect(DATABASE_VOLUME.everyMs).toBe(10 * MINUTE_MS);
    expect(DATABASE_VOLUME.staleAfterMs).toBe(60 * MINUTE_MS);
    // A late round, or one stretched by a base backup, doesn't make the report stale.
    expect(DATABASE_VOLUME.staleAfterMs).toBeGreaterThan(2 * DATABASE_VOLUME.everyMs);
  });
});
