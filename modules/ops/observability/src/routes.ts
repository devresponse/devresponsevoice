// W1-OPS's routes (AGENTS.md rule 4), on the catalog's own route objects: GET /v1/ops/slos (13.4
// "SLOs") and GET /v1/ops/probes (13.4 "Detection"; docs/briefs/W1-OPS.md). The server discovers
// `routes`.

import { createRouter, opsPlatform, services } from '@devresponse/voice-api-kit';
import { readProbes } from './probes.ts';
import { currentSlos } from './slos.ts';

/** How far back GET /v1/ops/probes looks. */
export const PROBES_LISTED_MS = 24 * 3_600_000;

export const routes = createRouter();

routes.openapi(opsPlatform.getOpsSlos, async (c) => {
  const { db, now } = services(c);
  const slos = await currentSlos(db, now());
  return c.json(
    {
      slos: slos.map((slo) => ({
        name: slo.name,
        target: slo.target,
        actual: slo.actual,
        error_budget_remaining: slo.errorBudgetRemaining,
      })),
    },
    200,
  );
});

routes.openapi(opsPlatform.getOpsProbes, async (c) => {
  const { db, now } = services(c);
  const probes = await readProbes(db, new Date(now().getTime() - PROBES_LISTED_MS));
  return c.json(
    {
      results: probes.map((probe) => ({
        engine: probe.engine,
        carrier: probe.carrier,
        ok: probe.ok,
        failure: probe.failure,
        latency_ms: probe.latencyMs,
        at: probe.placedAt.toISOString(),
      })),
    },
    200,
  );
});
