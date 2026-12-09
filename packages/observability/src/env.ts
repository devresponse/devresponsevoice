// W1-OPS's settings (AGENTS.md rule 4; docs/briefs/W1-OPS.md, "Settings"). Every one is optional: a
// part whose settings are missing is off, says so once at start, and the daily digest lists it, so no
// value is needed in apps/server/check-env.json.
//
// The OTLP export reads the standard OpenTelemetry variables itself (the SDK's own names, 7.1
// "Monitoring": changing the monitoring provider stays configuration). They are declared here so the
// server checks their form at start, on the edge and the runner. The parser holds no secret (7.7), and
// OTEL_EXPORTER_OTLP_HEADERS usually carries the provider's token, so the parser declares none of them
// and gets no OTLP export unless that is decided otherwise (QUESTIONS.md Q2). OTEL_EXPORTER_OTLP_HEADERS can hold the provider's token: it is never printed.

import { defineEnv, urlVar } from '@devresponse/voice-core';
import { z } from 'zod';

/** The hosts on this computer, where plain http is allowed (the rule api-kit's env.ts keeps for KIT_URL). */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * An OTLP endpoint: https, or http on this computer only (a local collector). OTEL_EXPORTER_OTLP_HEADERS
 * usually carries the provider's token, which must not travel in the clear.
 */
const otlpUrl = urlVar(['https:', 'http:'])
  .max(2_048)
  .refine((value) => {
    const url = new URL(value);
    return url.protocol === 'https:' || LOOPBACK_HOSTS.has(url.hostname);
  }, 'an https URL, or http on this computer only (localhost): the token in the headers must not travel in the clear')
  .optional();

export const env = defineEnv({
  roles: ['edge', 'runner'],
  vars: {
    /** The monitoring provider's OTLP/HTTP base URL; `/v1/metrics` and `/v1/traces` are added to it. */
    OTEL_EXPORTER_OTLP_ENDPOINT: otlpUrl,
    /** The metrics endpoint in full, when it differs from the base URL's. */
    OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: otlpUrl,
    /** The traces endpoint in full, when it differs from the base URL's. */
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: otlpUrl,
    /** `key=value` pairs, comma separated, sent with every export: usually the provider's API key. */
    OTEL_EXPORTER_OTLP_HEADERS: z.string().min(1).max(4_096).optional(),
  },
});
export type ObservabilityEnvValues = ReturnType<typeof env.read>;
