// W1-OPS's routes (AGENTS.md rule 4), on the catalog's own route objects: GET /v1/ops/slos (13.4
// "SLOs"; docs/briefs/W1-OPS.md). The server discovers `routes`.

import { createRouter, opsPlatform, services } from '@devresponse/voice-api-kit';
import { currentSlos } from './slos.ts';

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
