// The monthly rotation of trunk termination passwords (design 12 "rotated monthly", 7.3; contracts
// Q244, Q249, Q250; docs/briefs/QUESTIONS.md Q7; QUESTIONS.md Q16, Q19, Q20).
//
// - `credentials.rotate_termination_all`: daily, sends one `credentials.rotate_termination` per trunk
//   whose active password is TOLL_FRAUD_CONTROLS.TERMINATION_CREDENTIAL_ROTATION_DAYS old, oldest first.
// - `credentials.rotate_termination`: one trunk, at most one waiting or running per trunk. It issues a
//   new version, patches only the trunk's termination at its carrier (`ensureTrunk` by the trunk's
//   name, so origination and the safety net stay), then activates it.
//
// Nothing here throws to be retried: a trunk that can't be rotated now is left for the next daily run,
// which is safe because rotation is due at 30 days, long before anything expires.

import {
  type AdapterLookup,
  CARRIER_VENDORS,
  type Carrier,
  type Credential,
  type CredentialId,
  type CredentialStatus,
  type DefaultCredentialId,
  TerminationRotationBusyError,
  type TerminationSecrets,
  TOLL_FRAUD_CONTROLS,
  type TrunkId,
  VendorError,
  VendorSchema,
} from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import { platformDb, type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import type { Kysely } from 'kysely';
import { REASON_MAX } from './alerts.ts';

/** What one rotation needs (`jobServices(job)` gives each). */
export interface RotationDeps {
  db: Kysely<VoiceDatabase>;
  adapters: AdapterLookup;
  secrets: TerminationSecrets;
  /**
   * The account that holds the trunk and its status (`OrgCredentials.account`): the operator's
   * defaults are always `valid`. Null when it is gone.
   */
  account: (
    id: CredentialId | DefaultCredentialId,
  ) => Promise<{ credential: Credential; status: CredentialStatus } | null>;
  logger: Logger;
}

export type RotationOutcome =
  | 'rotated'
  | 'no_trunk'
  | 'no_termination'
  | 'busy'
  | 'account_unavailable'
  | 'no_carrier'
  | 'carrier_failed';

/** Rotates one trunk's termination password. Never throws: the outcome says what happened. */
export async function rotateTermination(deps: RotationDeps, trunkId: TrunkId): Promise<RotationOutcome> {
  const logger = deps.logger.child({ component: 'termination-rotation', trunk_id: trunkId });
  const trunk = await withPlatform(deps.db, (tx) =>
    platformDb(tx)
      .selectFrom('trunks')
      .select(['carrier', 'credential_id', 'name', 'termination_credential_ref', 'org_id'])
      .where('id', '=', trunkId)
      .executeTakeFirst(),
  );
  if (trunk === undefined) {
    // The trunk was deleted but its passwords weren't: forget them (TerminationSecrets.remove).
    logger.warn('termination password of a trunk that no longer exists; forgetting it');
    await deps.secrets.remove(trunkId);
    return 'no_trunk';
  }
  if (trunk.termination_credential_ref === null) {
    logger.warn('trunk has an active termination password but no termination at its carrier; not rotated', {
      alert: 'termination',
    });
    return 'no_termination';
  }
  const vendor = VendorSchema.safeParse(trunk.carrier);
  if (!vendor.success || !CARRIER_VENDORS.includes(vendor.data)) {
    logger.error('trunk names no known carrier; not rotated', { alert: 'termination', carrier: trunk.carrier });
    return 'no_carrier';
  }

  // The account that holds the trunk: an organization's own, or the operator's default (`env:<vendor>`).
  let account: { credential: Credential; status: CredentialStatus } | null;
  try {
    account = await deps.account(trunk.credential_id as CredentialId | DefaultCredentialId);
  } catch (error) {
    logger.warn("the trunk's carrier account can't be read now; rotation waits", { error: message(error) });
    return 'account_unavailable';
  }
  if (account === null || account.credential.vendor !== vendor.data) {
    logger.error("the trunk's carrier account is gone; not rotated", {
      alert: 'termination',
      credential_id: trunk.credential_id,
    });
    return 'account_unavailable';
  }
  const { credential, status } = account;
  if (status !== 'valid') {
    // Its own account is refused or unchecked: the organization's work waits for it, and so does this (Q202).
    logger.warn("the organization's own carrier account is not usable; rotation waits", {
      credential_id: credential.id,
      status,
    });
    return 'account_unavailable';
  }
  const carrier = deps.adapters.adapter('carrier', vendor.data, { credential }) as Carrier | null;
  if (carrier === null) {
    logger.error('no adapter is coded for the trunk carrier; not rotated', {
      alert: 'termination',
      carrier: vendor.data,
    });
    return 'no_carrier';
  }

  let issued: Awaited<ReturnType<TerminationSecrets['issue']>>;
  try {
    issued = await deps.secrets.issue(trunkId);
  } catch (error) {
    if (error instanceof TerminationRotationBusyError) {
      logger.info('another rotation of the trunk is in progress; left for the next run', {
        retry_after_ms: error.retryAfterMs,
      });
      return 'busy';
    }
    throw error;
  }
  try {
    await carrier.ensureTrunk({
      name: trunk.name,
      termination: {
        credentialRef: trunk.termination_credential_ref,
        username: issued.username,
        password: issued.password,
        geo: [...TOLL_FRAUD_CONTROLS.TERMINATION_GEO],
      },
    });
  } catch (error) {
    if (!(error instanceof VendorError)) throw error;
    // The new version stays waiting; the next run replaces it once its lease has run out (Q16). The
    // carrier may or may not hold it: until then the active version is what the dialer presents.
    logger.error('the carrier refused the new termination password; the old one stays active', {
      alert: 'termination',
      kind: error.kind,
      reason: message(error).slice(0, REASON_MAX),
      version: issued.version,
    });
    return 'carrier_failed';
  }
  await deps.secrets.activate(trunkId, issued.version);
  logger.info('termination password rotated', { version: issued.version });
  return 'rotated';
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
