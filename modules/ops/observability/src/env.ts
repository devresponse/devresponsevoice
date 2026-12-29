// W1-OPS's settings (AGENTS.md rule 4; docs/briefs/W1-OPS.md, "Settings"). Every one is optional: a
// part whose settings are missing is off, says so once at start, and the daily digest lists it, so no
// value is needed in apps/server/check-env.json.
//
// The OTLP export reads the standard OpenTelemetry variables itself (the SDK's own names, 7.1
// "Monitoring": changing the monitoring provider stays configuration). They are declared here so the
// server checks their form at start, on the edge and the runner. The parser holds no secret (7.7), and
// OTEL_EXPORTER_OTLP_HEADERS usually carries the provider's token, so the parser declares none of them
// and gets no OTLP export unless that is decided otherwise (QUESTIONS.md Q2). The headers' token is never printed.

import { DEAD_MANS_SWITCH_NAMES, type DeadMansSwitchName, E164Schema } from '@devresponse/voice-contracts';
import { defineEnv, urlVar } from '@devresponse/voice-core';
import { z } from 'zod';

/** A comma-separated list, each item checked by `item`; unset or empty is an empty list. */
function listVar<T>(item: z.ZodType<T>, max: number) {
  return z
    .string()
    .max(4_096)
    .optional()
    .transform((raw, ctx) => {
      const items = (raw ?? '')
        .split(',')
        .map((one) => one.trim())
        .filter((one) => one.length > 0);
      if (items.length > max) ctx.addIssue({ code: 'custom', message: `at most ${max} items` });
      const out: T[] = [];
      items.forEach((one, index) => {
        const parsed = item.safeParse(one);
        if (parsed.success) out.push(parsed.data);
        else ctx.addIssue({ code: 'custom', message: `item ${index + 1} is not valid` });
      });
      return [...new Set(out)];
    });
}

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

    // Pages and the digest (docs/briefs QUESTIONS.md Q31): email through the `email` dependency.
    /** Where pages go, comma separated: the paging tool's email address once there is one, the on-call person's until then. Unset: pages are off. */
    OBSERVABILITY_PAGE_EMAILS: listVar(z.email(), 10),
    /** Where the daily digest goes, comma separated. Unset: the digest is off. */
    OBSERVABILITY_DIGEST_EMAILS: listVar(z.email(), 10),
    /**
     * Requested after each evaluator run in which every page went out, so the paging tool's own
     * heartbeat check pages a person when Voice can't evaluate or send. It can carry a token: never
     * logged. Unset: no heartbeat.
     */
    OBSERVABILITY_HEARTBEAT_URL: z
      .url({ protocol: /^https$/ })
      .max(2_048)
      .optional(),
    /**
     * Dead man's switches this environment doesn't run, comma separated, which the evaluator leaves out:
     * `wal_archive` and `backups` where nothing archives (local runs, CI, a staging without backups;
     * docs/briefs QUESTIONS.md Q36).
     */
    OBSERVABILITY_SWITCHES_OFF: listVar(
      z.custom<DeadMansSwitchName>((value) => DEAD_MANS_SWITCH_NAMES.includes(value as DeadMansSwitchName)),
      DEAD_MANS_SWITCH_NAMES.length,
    ),

    // Synthetic probe calls (docs/briefs QUESTIONS.md Q32): a real call every 5 minutes from a test
    // number to the test organization. With any of these four unset, probe calls are off, the digest
    // says so, and the API checks still run.
    /** The test organization's kit ID, which the operator made and set up through Voice's API (runbook). */
    OBSERVABILITY_PROBE_ORG_ID: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,128}$/, 'an organization ID')
      .optional(),
    /** The number probes call from: one of the operator's own account on the live carrier that no organization holds. */
    OBSERVABILITY_PROBE_FROM: E164Schema.optional(),
    /** The test organization's number, which probes ring. */
    OBSERVABILITY_PROBE_TO: E164Schema.optional(),
    /**
     * The word or phrase the test organization's knowledge document holds, which only the knowledge
     * search tool can give: letters, digits and spaces. Not a secret, but never logged.
     */
    OBSERVABILITY_PROBE_PASSPHRASE: z
      .string()
      .regex(/^[\p{L}\p{N} ]{4,64}$/u, '4 to 64 letters, digits and spaces')
      .optional(),
  },
});
export type ObservabilityEnvValues = ReturnType<typeof env.read>;
