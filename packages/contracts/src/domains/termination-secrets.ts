// A trunk's termination password (design 7.3 "termination credentials", 12 "rotated monthly";
// QUESTIONS.md Q9, Q244; briefs Q7). W1-CRED keeps it, envelope-encrypted with the KeyWrapper (7.5)
// in a table of its own keyed by trunk, and rotates it at least every
// TOLL_FRAUD_CONTROLS.TERMINATION_CREDENTIAL_ROTATION_DAYS days. `drv ops prepare` (W1-FAIL) and the
// rotation job store a new one through `issue` and `activate`, around `Carrier.ensureTrunk`; the dialer
// (W2-DIAL) reads the active one with `active` to fill `TerminationRef.auth`.
//
// Not a domain service of one organization: a trunk may be the platform's (8 `trunks.org_id` null),
// so the methods take the trunk's ID and no transaction.

import type { TrunkId } from '../common.ts';
import type { Secret } from '../vendors/credentials.ts';

/** One version of a trunk's termination credentials: the SIP digest username and password. */
export interface TerminationCredential {
  trunkId: TrunkId;
  /** From 1, one more on each `issue`. */
  version: number;
  /** The SIP digest username: letters, digits and `_`, the same for every version of a trunk. */
  username: string;
  /** TOLL_FRAUD_CONTROLS.TERMINATION_PASSWORD_CHARS characters, with upper and lower case letters and digits. */
  password: Secret;
  /** When `issue` made it. */
  issuedAt: Date;
  /** When `activate` made it the one the carrier holds; null while it waits for `ensureTrunk`. */
  activatedAt: Date | null;
}

/**
 * `issue` while the trunk has a waiting version younger than
 * TOLL_FRAUD_CONTROLS.TERMINATION_ROTATION_LEASE_MS: another rotation of the trunk is in progress, and
 * two at once could leave the carrier holding one version while another is active (QUESTIONS.md Q244,
 * Q249). Nothing was stored. Try again after `retryAfterMs`, when that rotation has finished or its
 * lease has run out.
 */
export class TerminationRotationBusyError extends Error {
  override readonly name = 'TerminationRotationBusyError';
  readonly trunkId: TrunkId;
  /** How long until the waiting version's lease runs out. */
  readonly retryAfterMs: number;

  constructor(trunkId: TrunkId, retryAfterMs: number) {
    super(`Another rotation of trunk ${trunkId}'s termination credentials is in progress; try again later.`);
    this.trunkId = trunkId;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * Two steps, so a carrier that refuses the new password never leaves the trunk without a working one:
 *
 *     const next = await secrets.issue(trunk.id);                        // stored, not yet active
 *     await carrier.ensureTrunk({ name, termination: { credentialRef, username: next.username, password: next.password, geo } });
 *     await secrets.activate(trunk.id, next.version);                    // now the dialer uses it
 *
 * Implemented by W1-CRED.
 */
export interface TerminationSecrets {
  /**
   * Makes and stores a new version, with a fresh random password, without activating it. The version
   * before stays active. One rotation of a trunk at a time (Q249): while a waiting version younger
   * than TOLL_FRAUD_CONTROLS.TERMINATION_ROTATION_LEASE_MS exists, this throws
   * TerminationRotationBusyError and stores nothing; an older waiting version is a rotation that
   * crashed between `issue` and `activate`, and is replaced by the new one, so its late `activate`
   * throws. Two `issue`s of one trunk at the same moment: one succeeds, the other is busy.
   */
  issue(trunkId: TrunkId): Promise<TerminationCredential>;
  /**
   * Makes this version the active one, once the carrier holds it. Versions issued before it are no
   * longer returned. Activating the active version again does nothing. Throws for a version that was
   * never issued, or was replaced or superseded.
   */
  activate(trunkId: TrunkId, version: number): Promise<void>;
  /** The active version: what the dialer presents (TerminationRef.auth). Null while none is active. */
  active(trunkId: TrunkId): Promise<TerminationCredential | null>;
  /**
   * The trunks whose active version was activated at least
   * TOLL_FRAUD_CONTROLS.TERMINATION_CREDENTIAL_ROTATION_DAYS days before `now`, oldest first: the
   * rotation job's work list (12 "rotated monthly").
   */
  dueForRotation(now: Date): Promise<TrunkId[]>;
  /** Forgets every version of the trunk's credentials, when the trunk is deleted. */
  remove(trunkId: TrunkId): Promise<void>;
}
