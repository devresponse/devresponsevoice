// The probe target from the settings: null while any of its four settings is unset (probe calls off).

import type { ObservabilityEnvValues } from './env.ts';
import type { ProbeTarget } from './probes.ts';

export function probeTarget(settings: ObservabilityEnvValues): ProbeTarget | null {
  const orgId = settings.OBSERVABILITY_PROBE_ORG_ID;
  const from = settings.OBSERVABILITY_PROBE_FROM;
  const to = settings.OBSERVABILITY_PROBE_TO;
  const passphrase = settings.OBSERVABILITY_PROBE_PASSPHRASE;
  if (orgId === undefined || from === undefined || to === undefined || passphrase === undefined) return null;
  return { orgId, from, to, passphrase };
}
