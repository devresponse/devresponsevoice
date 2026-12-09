// What every webhook handler shares (10.1): the raw request a signature is checked over, the public
// origin vendors call, the answer, the health samples and the vendors' adapters by route.

import { env as apiKitEnv, domain, type Services } from '@devresponse/voice-api-kit';
import {
  type Credential,
  type CredentialBinding,
  type Dependency,
  type HealthSample,
  healthAccountOf,
  type RawRequest,
  type VendorFailureKind,
  type WebhookResponse,
} from '@devresponse/voice-contracts';
import type { Context } from 'hono';
import { errorFields } from './errors.ts';

const origins = new WeakMap<Services, string | undefined>();

/**
 * Sets the edge's public origin for one `Services` (tests, or a server that has read it already).
 * Without it, the API kit's VOICE_PUBLIC_ORIGIN is read; unset there too, the request's own origin.
 */
export function usePublicOrigin(services: Services, origin: string | undefined): void {
  origins.set(services, origin);
}

/**
 * The edge's public origin (api-kit VOICE_PUBLIC_ORIGIN): what vendors call and sign, and where
 * engines reach the tools (ToolAccess.edgeUrl). Unset, the origin the request arrived on, which is
 * right only without a proxy in front, as on a developer's computer (QUESTIONS.md Q3).
 */
export function publicOrigin(services: Services, requestUrl: string): string {
  const configured = origins.has(services) ? origins.get(services) : apiKitEnv.read().VOICE_PUBLIC_ORIGIN;
  return configured ?? new URL(requestUrl).origin;
}

/**
 * The webhook as received, for the signature check: the exact body bytes, the headers in lower case,
 * and the public URL the vendor called, with its query string (RawRequest.url: "Behind a proxy the
 * edge rebuilds it from the configured public origin").
 */
export async function rawRequest(c: Context, services: Services): Promise<RawRequest> {
  const received = new URL(c.req.url);
  const headers: Record<string, string> = {};
  c.req.raw.headers.forEach((value, name) => {
    headers[name.toLowerCase()] = value;
  });
  return {
    method: c.req.method,
    url: `${publicOrigin(services, c.req.url)}${received.pathname}${received.search}`,
    headers,
    body: new Uint8Array(await c.req.arrayBuffer()),
  };
}

/** An empty 200: a webhook handled, with nothing to say back. */
export const EMPTY_OK: WebhookResponse = Object.freeze({ status: 200, headers: {}, body: null });

/** The vendor's answer as an HTTP response. */
export function toResponse(answer: WebhookResponse): Response {
  return new Response(answer.body, { status: answer.status, headers: { ...answer.headers } });
}

/**
 * The adapter IDs each webhook route names (10.1). The route's path names the vendor, so this one table
 * maps a path to an adapter: everything after it asks the lookup for that ID (briefs QUESTIONS.md Q18).
 */
export const ENGINE_ROUTES = { openai: 'gpt-live', ultravox: 'ultravox', elevenlabs: 'elevenlabs' } as const;
export const CARRIER_ROUTES = { twilio: 'twilio', telnyx: 'telnyx' } as const;

/** One health sample of a call's vendor request (7.3; HealthRecorder): never a breaker of ours. */
export async function recordHealth(
  services: Services,
  sample: {
    dependency: Dependency;
    adapter: string;
    credential: Credential;
    startedAt: number;
    failure: VendorFailureKind | null;
  },
): Promise<void> {
  const health = services.domains.health;
  if (health === undefined) {
    services.logger.error('call_setup.health_not_wired', { adapter: sample.adapter });
    return;
  }
  const base = {
    dependency: sample.dependency,
    adapter: sample.adapter,
    account: healthAccountOf(sample.credential),
    latencyMs: Math.max(0, Math.round(performance.now() - sample.startedAt)),
    probe: false,
    at: services.now(),
  };
  const full: HealthSample =
    sample.failure === null ? { ...base, ok: true } : { ...base, ok: false, failure: sample.failure };
  try {
    await health.record(full);
  } catch (error) {
    // A sample that can't be written must not cost the caller the call.
    services.logger.error('call_setup.health_record_failed', { adapter: sample.adapter, error: String(error) });
  }
  await reportRefusedCredential(services, sample.adapter, sample.credential, sample.failure);
}

/**
 * Tells the credentials that a vendor refused an organization's own key (`auth`) or that its quota ran
 * out (`quota`), so it turns `invalid` and its owners and the operator hear of it at once (7.5 "On
 * failure"), as failover does for the work it runs. The operator's own credential is never reported.
 * A report that fails is logged and never costs the caller the call (QUESTIONS.md Q15).
 */
export async function reportRefusedCredential(
  services: Services,
  adapter: string,
  credential: Credential,
  failure: VendorFailureKind | null,
): Promise<void> {
  if (credential.source !== 'org' || (failure !== 'auth' && failure !== 'quota')) return;
  try {
    await domain(services, 'credentials').reportFailure(
      credential.id,
      failure,
      `the ${adapter} adapter reported ${failure}`,
      credential.version,
    );
    services.logger.warn('call_setup.credential_refused', { credential_id: credential.id, adapter, code: failure });
  } catch (error) {
    services.logger.error('call_setup.credential_report_failed', {
      credential_id: credential.id,
      adapter,
      ...errorFields(error),
    });
  }
}

/** The binding of everything done on a call after it starts: the webhook's own credential (7.5 "Per call"). */
export function boundTo(credential: Credential): CredentialBinding {
  return { credential };
}
