// An in-memory TerminationSecrets (7.3 termination credentials; 12 "rotated monthly"; Q244), for
// tests of `drv ops prepare` (W1-FAIL), the rotation job and the dialer (W2-DIAL) without W1-CRED's
// encrypted table.

import type { TrunkId } from '../common.ts';
import { TOLL_FRAUD_CONTROLS } from '../constants.ts';
import {
  type TerminationCredential,
  TerminationRotationBusyError,
  type TerminationSecrets,
} from '../domains/termination-secrets.ts';
import { Secret } from '../vendors/credentials.ts';

export interface FakeTerminationSecretsOptions {
  /** The clock `issue`, `activate` and nothing else read. Default: stopped at 2026-01-01T00:00:00Z. */
  now?: () => Date;
}

const DAY_MS = 86_400_000;
const STOPPED = new Date('2026-01-01T00:00:00Z');
const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const LOWER = 'abcdefghijklmnopqrstuvwxyz';
const DIGITS = '0123456789';
const ALPHABET = UPPER + LOWER + DIGITS;

interface TrunkState {
  username: string;
  versions: TerminationCredential[];
  /** The version `activate` made active last, or null. */
  active: number | null;
  /** The version issued and not yet active, or null. */
  waiting: number | null;
}

/**
 * Passwords come from a counter, not a random source: the fake is deterministic and secures nothing.
 * Each still has TERMINATION_PASSWORD_CHARS characters with upper and lower case letters and digits,
 * and no two are the same. Credentials are copied out, so a caller can't change what is stored.
 *
 * Test controls: `issueCount`, `failNextIssue`.
 */
export class FakeTerminationSecrets implements TerminationSecrets {
  readonly #now: () => Date;
  readonly #trunks = new Map<TrunkId, TrunkState>();
  #counter = 0;
  #issues = 0;
  #failIssue: Error | null = null;

  constructor(options: FakeTerminationSecretsOptions = {}) {
    this.#now = options.now ?? (() => new Date(STOPPED));
  }

  async issue(trunkId: TrunkId): Promise<TerminationCredential> {
    this.#issues += 1;
    const failure = this.#failIssue;
    if (failure !== null) {
      this.#failIssue = null;
      throw failure;
    }
    let state = this.#trunks.get(trunkId);
    if (state === undefined) {
      state = { username: usernameFor(trunkId), versions: [], active: null, waiting: null };
      this.#trunks.set(trunkId, state);
    }
    const now = this.#now();
    const waiting = state.versions.find((item) => item.version === state.waiting);
    if (waiting !== undefined) {
      // Another rotation is in progress, unless its lease ran out: then it crashed, and is replaced (Q249).
      const age = now.getTime() - waiting.issuedAt.getTime();
      const lease = TOLL_FRAUD_CONTROLS.TERMINATION_ROTATION_LEASE_MS;
      if (age < lease) throw new TerminationRotationBusyError(trunkId, lease - age);
    }
    const version = (state.versions.at(-1)?.version ?? 0) + 1;
    this.#counter += 1;
    const credential: TerminationCredential = {
      trunkId,
      version,
      username: state.username,
      password: new Secret(password(this.#counter)),
      issuedAt: now,
      activatedAt: null,
    };
    state.versions.push(credential);
    state.waiting = version;
    return copy(credential);
  }

  async activate(trunkId: TrunkId, version: number): Promise<void> {
    const state = this.#trunks.get(trunkId);
    if (state === undefined || state.waiting !== version) {
      if (state !== undefined && state.active === version) return;
      throw new Error(`termination credentials ${trunkId} v${version} are not waiting to be activated`);
    }
    const credential = state.versions.find((item) => item.version === version);
    if (credential === undefined) throw new Error(`termination credentials ${trunkId} v${version} not found`);
    credential.activatedAt = this.#now();
    state.active = version;
    state.waiting = null;
    state.versions = state.versions.filter((item) => item.version >= version);
  }

  async active(trunkId: TrunkId): Promise<TerminationCredential | null> {
    const state = this.#trunks.get(trunkId);
    if (state?.active == null) return null;
    const credential = state.versions.find((item) => item.version === state.active);
    return credential === undefined ? null : copy(credential);
  }

  async dueForRotation(now: Date): Promise<TrunkId[]> {
    const limit = now.getTime() - TOLL_FRAUD_CONTROLS.TERMINATION_CREDENTIAL_ROTATION_DAYS * DAY_MS;
    const due: { trunkId: TrunkId; at: number }[] = [];
    for (const [trunkId, state] of this.#trunks) {
      const at = state.versions.find((item) => item.version === state.active)?.activatedAt?.getTime();
      if (at !== undefined && at <= limit) due.push({ trunkId, at });
    }
    return due.sort((a, b) => a.at - b.at || a.trunkId.localeCompare(b.trunkId)).map((item) => item.trunkId);
  }

  async remove(trunkId: TrunkId): Promise<void> {
    this.#trunks.delete(trunkId);
  }

  /** Test control: how many times `issue` was called, failed calls included. */
  get issueCount(): number {
    return this.#issues;
  }

  /** Test control: the next `issue` throws `error` and stores nothing. */
  failNextIssue(error: Error = new Error('termination secrets unavailable')): void {
    this.#failIssue = error;
  }
}

/** A SIP digest username: letters, digits and `_`, the same for every version of the trunk. */
function usernameFor(trunkId: TrunkId): string {
  const cleaned = trunkId.replace(/[^A-Za-z0-9_]/g, '_');
  return `voice_${cleaned}`;
}

/** The counter's password: one upper case letter, one lower case letter and one digit first, then the rest. */
function password(counter: number): string {
  let state = (counter * 2_654_435_761) >>> 0;
  const next = (alphabet: string): string => {
    state = (Math.imul(state ^ (state >>> 15), 2_246_822_519) + 0x9e3779b9) >>> 0;
    return alphabet.charAt(state % alphabet.length);
  };
  let value = next(UPPER) + next(LOWER) + next(DIGITS);
  const suffix = counter.toString(36);
  while (value.length < TOLL_FRAUD_CONTROLS.TERMINATION_PASSWORD_CHARS - suffix.length) value += next(ALPHABET);
  return value + suffix;
}

function copy(credential: TerminationCredential): TerminationCredential {
  return {
    ...credential,
    issuedAt: new Date(credential.issuedAt),
    activatedAt: credential.activatedAt === null ? null : new Date(credential.activatedAt),
  };
}
