// Organization credentials and the operator's defaults (7.5), and how code asks for one.
// Implemented by W1-CRED (`credentialFor`); adapters receive a CredentialResolver.

import { z } from 'zod';
import type { CredentialId, OrgId, PaidBy } from '../common.ts';

/** Vendors that can hold an organization credential: OpenAI and Twilio now; the rest once coded (7.5). */
export const CREDENTIAL_VENDORS = ['openai', 'twilio', 'ultravox', 'elevenlabs', 'telnyx'] as const;
export const VendorSchema = z.enum(CREDENTIAL_VENDORS);
export type Vendor = z.infer<typeof VendorSchema>;

/** A credential row's status (8, `credentials.status`). Only `valid` ones are used (7.5). */
export const CredentialStatusSchema = z.enum(['unverified', 'valid', 'invalid']);
export type CredentialStatus = z.infer<typeof CredentialStatusSchema>;

/** The operator's default credential for a vendor, read from environment variables at boot (7.5). */
export type DefaultCredentialId = `env:${Vendor}`;

/**
 * A secret held in memory only. It never prints, logs or serializes: `String(secret)` and
 * `JSON.stringify(secret)` give `[secret]`. Call `reveal()` only where the value is sent to its vendor.
 */
export class Secret {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  reveal(): string {
    return this.#value;
  }

  /** The last 4 characters, the only part the API ever shows (7.5). */
  get last4(): string {
    return this.#value.slice(-4);
  }

  toString(): string {
    return '[secret]';
  }

  toJSON(): string {
    return '[secret]';
  }
}

interface CredentialBase {
  id: CredentialId | DefaultCredentialId;
  /** `org`: the organization's own; `default`: the operator's (7.5). */
  source: 'org' | 'default';
  /** null for the operator's default. */
  orgId: OrgId | null;
  /** Names the credential in webhook paths (10.1): `/hooks/openai/{routeToken}`. */
  routeToken: string;
  /** Increases on every save. A call keeps the version it started with (7.5, "Per call"). */
  version: number;
}

/** Env defaults: OPENAI_API_KEY, OPENAI_PROJECT_ID, OPENAI_WEBHOOK_SECRET (7.5). */
export interface OpenAiCredential extends CredentialBase {
  vendor: 'openai';
  /** Stored in the clear (7.5). It is part of the trunk's SIP address. */
  projectId: string;
  apiKey: Secret;
  /**
   * The project's `whsec_` webhook secret. Null on an organization's credential until the owner pastes
   * it, which can only happen once the route token exists (7.5 "Webhooks"); until then the credential
   * stays `unverified`, so credentialFor never returns it and no trunk or bridge points at its project
   * (QUESTIONS.md Q5). The operator's default always has one (OPENAI_WEBHOOK_SECRET).
   */
  webhookSecret: Secret | null;
}

/** Env defaults: TWILIO_ACCOUNT_SID, TWILIO_API_KEY_SID, TWILIO_API_KEY_SECRET, TWILIO_AUTH_TOKEN (7.5). */
export interface TwilioCredential extends CredentialBase {
  vendor: 'twilio';
  /** Stored in the clear (7.5). */
  accountSid: string;
  apiKeySid: string;
  apiKeySecret: Secret;
  /** Kept to verify Twilio's webhook signatures (7.5). */
  authToken: Secret;
}

/** The vendors whose credential is an API key and an optional webhook secret. */
export type ApiKeyVendor = 'ultravox' | 'elevenlabs' | 'telnyx';

/** Ultravox, ElevenLabs and Telnyx follow the same pattern once coded (7.5). */
export interface ApiKeyCredential<V extends ApiKeyVendor = ApiKeyVendor> extends CredentialBase {
  vendor: V;
  apiKey: Secret;
  webhookSecret: Secret | null;
}

/** One member per vendor, so `CredentialOf<V>` is never `never`. */
export type Credential =
  | OpenAiCredential
  | TwilioCredential
  | ApiKeyCredential<'ultravox'>
  | ApiKeyCredential<'elevenlabs'>
  | ApiKeyCredential<'telnyx'>;
export type CredentialOf<V extends Vendor> = Extract<Credential, { vendor: V }>;

/**
 * One version of a credential: what a call keeps from its start (`calls.credential_id`, 7.5 "Per
 * call") and what a dialled leg keeps for its carrier. `byId(ref.id, ref.version)` reads it back.
 */
export interface CredentialRef {
  id: CredentialId | DefaultCredentialId;
  version: number;
}

export function credentialRef(credential: Pick<Credential, 'id' | 'version'>): CredentialRef {
  return { id: credential.id, version: credential.version };
}

/** Usage on the organization's own key is paid by the organization (7.5, 14.4). */
export function paidBy(credential: Pick<Credential, 'source'>): PaidBy {
  return credential.source === 'org' ? 'org' : 'deployment';
}

/** `credentialFor` and the lookups around it (10.6, 7.5). Implemented by W1-CRED. */
export interface CredentialResolver {
  /**
   * The organization's credential when its status is `valid` and the breaker on its own account is
   * closed (BreakerState, 7.3), otherwise the operator's default (7.5 "Resolution"). Work on a call
   * that has started uses `byId` with the call's own credential instead (7.5 "Per call").
   *
   * The rule is the same for every vendor, Twilio included (7.5, NF-5). For a carrier the default is
   * of limited use: the operator's account holds none of the numbers in the organization's own
   * account, and a carrier texts and shows caller ID only from numbers its account holds
   * (Carrier.sendText, Carrier.dialAndBridge). A caller that sends from an organization's number checks
   * `source`: on a default credential, that number can't send. Whether the carrier credential should
   * fall back at all awaits the owner's answer (review item 64; QUESTIONS.md Q202).
   */
  credentialFor<V extends Vendor>(orgId: OrgId, vendor: V): Promise<CredentialOf<V>>;
  /** The credential a webhook path names (10.1), or null when no credential has that token. */
  byRouteToken(vendor: Vendor, routeToken: string): Promise<Credential | null>;
  /**
   * The credential a call started with, at that version (7.5, "Per call"); without `version`, the
   * newest. Null only when the organization removed it (`DELETE /v1/credentials/{vendor}`). A
   * superseded version stays readable until every call and leg that started on it is final and its
   * recording is stored, so a call keeps its key when the owner saves a new one (16 "Credentials";
   * QUESTIONS.md Q5).
   */
  byId(id: CredentialId | DefaultCredentialId, version?: number): Promise<Credential | null>;
  /**
   * Reports that a vendor refused an organization credential (7.5 "On failure"):
   * - `auth`: it becomes `invalid`, owners and the operator are alerted, and later work uses the
   *   default until a re-check passes.
   * - `quota`: owners and the operator are alerted, but it stays `valid`, because a re-check such as
   *   `GET /v1/models` still passes while the credit is exhausted. The account's breaker, which the
   *   same failure opened at once (VendorFailureKind `quota`), moves work to the default meanwhile.
   * The owners are the kit's `owners` of the organization (KitOrganizationSchema.owners in tokens.ts;
   * QUESTIONS.md Q209). The list may be empty, and the operator is alerted in every case.
   */
  reportFailure(id: CredentialId, kind: 'auth' | 'quota', reason: string): Promise<void>;
}
