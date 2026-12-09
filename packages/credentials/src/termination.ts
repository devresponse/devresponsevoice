// Trunk termination passwords (design 7.3 "termination credentials", 12 "rotated monthly"; contracts
// TerminationSecrets, Q244; docs/briefs/QUESTIONS.md Q7). `drv ops prepare` (W1-FAIL) and the rotation
// job store a new password in two steps around `Carrier.ensureTrunk`; the dialer (W2-DIAL) reads the
// active one. Encrypted as organization credentials are (7.5), with the platform role only, since a
// trunk may be the platform's.
//
// Two rotations of one trunk never overlap (QUESTIONS.md Q16): `issue` and `activate` take a
// transaction-scoped advisory lock on the trunk, and `issue` refuses while a waiting version younger
// than the lease exists. An older waiting version is a rotation that crashed between `issue` and
// `activate`: it is replaced, and its late `activate` throws.

import {
  type KeyWrapper,
  Secret,
  type TerminationCredential,
  type TerminationSecrets,
  TOLL_FRAUD_CONTROLS,
  type TrunkId,
} from '@devresponse/voice-contracts';
import { type PlatformTransaction, platformDb, type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import { type Kysely, type Selectable, sql } from 'kysely';
import { type AesKey, importDataKey, newDataKey, open, seal } from './envelope.ts';
import type { CredentialTables, TerminationCredentialsTable } from './tables.ts';

/** How long a waiting version holds off another `issue` of the same trunk (QUESTIONS.md Q16). */
export const TERMINATION_ROTATION_LEASE_MS = 10 * 60_000;

const DAY_MS = 86_400_000;
const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const LOWER = 'abcdefghijklmnopqrstuvwxyz';
const DIGITS = '0123456789';
const ALPHABET = UPPER + LOWER + DIGITS;
const USERNAME_CHARS = 20;
const DATA_KEY_CACHE_MAX = 1_000;

type Row = Selectable<TerminationCredentialsTable>;

/** Another rotation of the trunk is in progress: try again once it has finished or its lease ran out. */
export class TerminationRotationBusyError extends Error {
  readonly trunkId: TrunkId;
  constructor(trunkId: TrunkId) {
    super(`another rotation of trunk ${trunkId}'s termination password is in progress; try again later`);
    this.name = 'TerminationRotationBusyError';
    this.trunkId = trunkId;
  }
}

/** `activate` named a version that was never issued, or was replaced or superseded. */
export class TerminationVersionError extends Error {
  constructor(trunkId: TrunkId, version: number) {
    super(`trunk ${trunkId}'s termination credentials version ${version} can't be activated: not waiting`);
    this.name = 'TerminationVersionError';
  }
}

export interface TerminationStoreOptions {
  /** The Voice database (`Services.db`). */
  db: Kysely<VoiceDatabase> | Kysely<unknown>;
  /** The `keys` service (createKeyWrapper). */
  keys: KeyWrapper;
  /** The clock (`Services.now`). Default: the system's. */
  now?: () => Date;
  /** Default TERMINATION_ROTATION_LEASE_MS. */
  leaseMs?: number;
}

/** The store W1-CRED implements TerminationSecrets with. Build one per process: it caches data keys. */
export class TerminationStore implements TerminationSecrets {
  readonly #db: Kysely<unknown>;
  readonly #keys: KeyWrapper;
  readonly #now: () => Date;
  readonly #leaseMs: number;
  readonly #dataKeys = new Map<string, Promise<AesKey>>();

  constructor(options: TerminationStoreOptions) {
    this.#db = options.db as Kysely<unknown>;
    this.#keys = options.keys;
    this.#now = options.now ?? (() => new Date());
    this.#leaseMs = options.leaseMs ?? TERMINATION_ROTATION_LEASE_MS;
  }

  async issue(trunkId: TrunkId): Promise<TerminationCredential> {
    const issued = await withPlatform(this.#db, async (tx) => {
      await lockTrunk(tx, trunkId);
      const db = platformDb<CredentialTables>(tx);
      const rows = await db
        .selectFrom('termination_credentials')
        .select(['version', 'username', 'issued_at', 'activated_at', 'retired_at'])
        .where('trunk_id', '=', trunkId)
        .orderBy('version', 'desc')
        .execute();
      const now = this.#now();
      const waiting = rows.find((row) => row.activated_at === null && row.retired_at === null);
      if (waiting !== undefined) {
        if (now.getTime() - waiting.issued_at.getTime() < this.#leaseMs)
          throw new TerminationRotationBusyError(trunkId);
        // A rotation that crashed between issue and activate: replaced, so its late activate throws.
        await retire(tx, trunkId, waiting.version, now);
      }
      const version = (rows[0]?.version ?? 0) + 1;
      const username = rows[0]?.username ?? newUsername();
      const password = newPassword();
      const dataKey = newDataKey();
      const wrapped = await this.#keys.wrap(dataKey, wrapContext(trunkId, version));
      const key = await importDataKey(dataKey);
      dataKey.fill(0);
      const ciphertext = await seal(key, passwordLabel(trunkId, version), password);
      await db
        .insertInto('termination_credentials')
        .values({
          trunk_id: trunkId,
          version,
          username,
          password_ciphertext: ciphertext,
          wrapped_data_key: wrapped.ciphertext,
          key_ref: wrapped.keyId,
          issued_at: now,
        })
        .execute();
      return { credential: { trunkId, version, username, password, issuedAt: now }, key };
    });
    // Remembered only once committed.
    this.#remember(trunkId, issued.credential.version, issued.key);
    const { credential } = issued;
    return {
      trunkId,
      version: credential.version,
      username: credential.username,
      password: new Secret(credential.password),
      issuedAt: credential.issuedAt,
      activatedAt: null,
    };
  }

  async activate(trunkId: TrunkId, version: number): Promise<void> {
    await withPlatform(this.#db, async (tx) => {
      await lockTrunk(tx, trunkId);
      const db = platformDb<CredentialTables>(tx);
      const row = Number.isInteger(version)
        ? await db
            .selectFrom('termination_credentials')
            .select(['activated_at', 'retired_at'])
            .where('trunk_id', '=', trunkId)
            .where('version', '=', version)
            .executeTakeFirst()
        : undefined;
      if (row === undefined || row.retired_at !== null) throw new TerminationVersionError(trunkId, version);
      if (row.activated_at !== null) return; // already the active one
      const now = this.#now();
      const active = await db
        .selectFrom('termination_credentials')
        .select('version')
        .where('trunk_id', '=', trunkId)
        .where('activated_at', 'is not', null)
        .where('retired_at', 'is', null)
        .executeTakeFirst();
      if (active !== undefined) await retire(tx, trunkId, active.version, now);
      await db
        .updateTable('termination_credentials')
        .set({ activated_at: now })
        .where('trunk_id', '=', trunkId)
        .where('version', '=', version)
        .execute();
    });
    for (const key of this.#dataKeys.keys()) {
      if (key.startsWith(`${trunkId}#`) && key !== keyOf(trunkId, version)) this.#dataKeys.delete(key);
    }
  }

  async active(trunkId: TrunkId): Promise<TerminationCredential | null> {
    const row = await withPlatform(this.#db, (tx) =>
      platformDb<CredentialTables>(tx)
        .selectFrom('termination_credentials')
        .selectAll()
        .where('trunk_id', '=', trunkId)
        .where('activated_at', 'is not', null)
        .where('retired_at', 'is', null)
        .executeTakeFirst(),
    );
    return row === undefined ? null : this.#decode(row);
  }

  async dueForRotation(now: Date): Promise<TrunkId[]> {
    const before = new Date(now.getTime() - TOLL_FRAUD_CONTROLS.TERMINATION_CREDENTIAL_ROTATION_DAYS * DAY_MS);
    const rows = await withPlatform(this.#db, (tx) =>
      platformDb<CredentialTables>(tx)
        .selectFrom('termination_credentials')
        .select('trunk_id')
        .where('activated_at', '<=', before)
        .where('retired_at', 'is', null)
        .orderBy('activated_at')
        .orderBy('trunk_id')
        .execute(),
    );
    return rows.map((row) => row.trunk_id);
  }

  async remove(trunkId: TrunkId): Promise<void> {
    await withPlatform(this.#db, async (tx) => {
      await lockTrunk(tx, trunkId);
      await platformDb<CredentialTables>(tx)
        .deleteFrom('termination_credentials')
        .where('trunk_id', '=', trunkId)
        .execute();
    });
    for (const key of this.#dataKeys.keys()) if (key.startsWith(`${trunkId}#`)) this.#dataKeys.delete(key);
  }

  async #decode(row: Row): Promise<TerminationCredential> {
    if (row.password_ciphertext === null || row.wrapped_data_key === null || row.key_ref === null) {
      throw new Error(`trunk ${row.trunk_id}'s termination credentials version ${row.version} hold no password`);
    }
    const ciphertext = new Uint8Array(row.password_ciphertext);
    const label = passwordLabel(row.trunk_id, row.version);
    let password: string;
    try {
      password = await open(await this.#dataKey(row), label, ciphertext);
    } catch (error) {
      // A cached key that no longer opens the row is dropped, and the row's own key unwrapped again.
      if (!this.#dataKeys.delete(keyOf(row.trunk_id, row.version))) throw error;
      password = await open(await this.#dataKey(row), label, ciphertext);
    }
    return {
      trunkId: row.trunk_id,
      version: row.version,
      username: row.username,
      password: new Secret(password),
      issuedAt: row.issued_at,
      activatedAt: row.activated_at,
    };
  }

  /** The row's data key: unwrapped once per process, so KMS stays off the call path (7.5). */
  #dataKey(row: Row): Promise<AesKey> {
    const key = keyOf(row.trunk_id, row.version);
    let found = this.#dataKeys.get(key);
    if (found === undefined) {
      found = this.#keys
        .unwrap(
          { keyId: row.key_ref ?? '', ciphertext: new Uint8Array(row.wrapped_data_key ?? new Uint8Array()) },
          wrapContext(row.trunk_id, row.version),
        )
        .then(async (dataKey) => {
          const imported = await importDataKey(dataKey);
          dataKey.fill(0);
          return imported;
        });
      this.#dataKeys.set(key, found);
      this.#trim();
      found.catch(() => this.#dataKeys.delete(key));
    }
    return found;
  }

  #remember(trunkId: TrunkId, version: number, key: AesKey): void {
    this.#dataKeys.set(keyOf(trunkId, version), Promise.resolve(key));
    this.#trim();
  }

  #trim(): void {
    while (this.#dataKeys.size > DATA_KEY_CACHE_MAX) {
      const oldest = this.#dataKeys.keys().next().value;
      if (oldest === undefined) break;
      this.#dataKeys.delete(oldest);
    }
  }
}

/** The termination secrets service: build one per process. */
export function createTerminationSecrets(options: TerminationStoreOptions): TerminationStore {
  return new TerminationStore(options);
}

/** What binds a version's wrapped data key to it: the KMS encryption context (7.5). */
export function terminationWrapContext(trunkId: TrunkId, version: number): Record<string, string> {
  return wrapContext(trunkId, version);
}

function wrapContext(trunkId: TrunkId, version: number): Record<string, string> {
  return { trunk_id: trunkId, version: String(version), purpose: 'voice.termination' };
}

function passwordLabel(trunkId: TrunkId, version: number): string {
  return `${trunkId}#${version}#termination`;
}

function keyOf(trunkId: TrunkId, version: number): string {
  return `${trunkId}#${version}`;
}

/** Serializes every change to one trunk's versions, until the transaction ends (QUESTIONS.md Q16). */
async function lockTrunk(tx: PlatformTransaction, trunkId: TrunkId): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`termination:${trunkId}`}, 0))`.execute(platformDb(tx));
}

/** Retires a version: it keeps no password and can't be activated. */
async function retire(tx: PlatformTransaction, trunkId: TrunkId, version: number, now: Date): Promise<void> {
  await platformDb<CredentialTables>(tx)
    .updateTable('termination_credentials')
    .set({ retired_at: now, password_ciphertext: null, wrapped_data_key: null, key_ref: null })
    .where('trunk_id', '=', trunkId)
    .where('version', '=', version)
    .execute();
}

/** Uniform random characters from `alphabet`, by rejection sampling. */
function randomChars(alphabet: string, count: number): string {
  const limit = 256 - (256 % alphabet.length);
  let out = '';
  while (out.length < count) {
    for (const byte of crypto.getRandomValues(new Uint8Array(count * 2))) {
      if (byte < limit && out.length < count) out += alphabet.charAt(byte % alphabet.length);
    }
  }
  return out;
}

/** TERMINATION_PASSWORD_CHARS random characters, with upper and lower case letters and digits. */
function newPassword(): string {
  for (;;) {
    const password = randomChars(ALPHABET, TOLL_FRAUD_CONTROLS.TERMINATION_PASSWORD_CHARS);
    if (/[A-Z]/.test(password) && /[a-z]/.test(password) && /[0-9]/.test(password)) return password;
  }
}

/** A random SIP digest username, kept for every version of the trunk; it names nothing. */
function newUsername(): string {
  return `vt_${randomChars(LOWER + DIGITS, USERNAME_CHARS)}`;
}
