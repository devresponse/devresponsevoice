// The safety net in each Twilio account (docs/briefs/QUESTIONS.md Q24): one protected Functions service
// with its own Sync service, deployed by `deployAccount`, and every trunk of the account pointed at its
// URL by `pointTrunks`. The accounts are the ones that hold Voice's trunks or numbers: the operator's
// (`env:twilio`) and each organization's own.

import type { TwilioCredential } from '@devresponse/voice-contracts';
import { type AllTables, inModule, type PlatformTransaction, withPlatform } from '@devresponse/voice-db';
import type { Selectable, Transaction, Updateable } from 'kysely';
import type { SafetyNetDeps } from './deps.ts';
import { FUNCTION_PATH, functionHash, functionSource, SYNC_NAMES } from './function.ts';
import type { SafetyNetAccountsTable } from './tables.ts';
import { TwilioAccount } from './twilio.ts';

/** The carrier adapter whose accounts hold the safety net (Telnyx's comes with W3-TX; contracts Q8). */
export const CARRIER = 'twilio';
/** Names in each account; the deployment finds its own service, environment and Function by them. */
export const SAFETY_NET_NAMES = {
  service: 'devresponse-voice-safety-net',
  serviceFriendly: 'DevResponse Voice safety net',
  environment: 'production',
  function: 'safety-net',
  sync: 'devresponse-voice-safety-net',
} as const;
/** What Twilio builds the Function with. The Function itself requires nothing (QUESTIONS.md Q7). */
export const FUNCTION_BUILD = {
  runtime: 'node22',
  dependencies: [
    { name: 'twilio', version: '6.3.1' },
    { name: '@twilio/runtime-handler', version: '2.1.2' },
  ],
} as const;
/** How long the deployment waits for Twilio's build, polling every few seconds. */
export const BUILD_WAIT = { pollMs: 3_000, maxPolls: 100 } as const;

export type AccountRow = Selectable<SafetyNetAccountsTable>;

/**
 * Runs `work` in a platform transaction of its own as the calls module (voice_calls_platform), which
 * owns `calls.safety_net_accounts` and reads core's trunks and numbers.
 */
export function asCalls<T>(
  deps: Pick<SafetyNetDeps, 'db'>,
  work: (trx: Transaction<AllTables>, tx: PlatformTransaction) => Promise<T>,
): Promise<T> {
  return withPlatform(deps.db, (tx) => inModule(tx, 'calls', (trx) => work(trx, tx)));
}

/** Every Twilio account that holds a Voice trunk or number, by credential ID, sorted. */
export async function accountsInUse(deps: Pick<SafetyNetDeps, 'db'>): Promise<string[]> {
  return asCalls(deps, async (trx) => {
    const trunks = await trx.selectFrom('core.trunks').select('credential_id').where('carrier', '=', CARRIER).execute();
    const numbers = await trx
      .selectFrom('core.phone_numbers')
      .select('credential_id')
      .where('carrier', '=', CARRIER)
      .execute();
    return [...new Set([...trunks, ...numbers].map((row) => row.credential_id))].sort();
  });
}

export async function accountRow(deps: Pick<SafetyNetDeps, 'db'>, credentialId: string): Promise<AccountRow | null> {
  const row = await asCalls(deps, (trx) =>
    trx
      .selectFrom('calls.safety_net_accounts')
      .selectAll()
      .where('credential_id', '=', credentialId)
      .executeTakeFirst(),
  );
  return row ?? null;
}

async function saveRow(
  deps: Pick<SafetyNetDeps, 'db'>,
  credentialId: string,
  changes: Omit<Updateable<SafetyNetAccountsTable>, 'credential_id' | 'created_at' | 'updated_at'>,
): Promise<AccountRow> {
  return asCalls(deps, (trx) =>
    trx
      .insertInto('calls.safety_net_accounts')
      .values({ credential_id: credentialId, ...changes })
      .onConflict((oc) => oc.column('credential_id').doUpdateSet({ credential_id: credentialId, ...changes }))
      .returningAll()
      .executeTakeFirstOrThrow(),
  );
}

export { saveRow as saveAccountRow };

/** The account's Twilio credential, or an error naming why there is none. */
export async function twilioCredential(deps: SafetyNetDeps, credentialId: string): Promise<TwilioCredential> {
  const credential = await deps.credentials.byId(credentialId as `env:twilio`);
  if (credential === null || credential.vendor !== 'twilio') {
    throw new Error(`no Twilio credential ${credentialId}`);
  }
  return credential;
}

export function accountClient(deps: SafetyNetDeps, credential: TwilioCredential): TwilioAccount {
  return new TwilioAccount(credential, deps.fetch);
}

/**
 * Creates or updates the safety net in one account, each step recorded as it is done so a run that
 * stopped half way picks up from there: the Sync service with its map and list, the Functions service
 * and environment, then, when the code's hash differs from the one deployed, a new version of the
 * Function, its environment variables, a build and a deployment. Returns the account's row.
 */
export async function deployAccount(deps: SafetyNetDeps, credentialId: string): Promise<AccountRow> {
  const credential = await twilioCredential(deps, credentialId);
  const twilio = accountClient(deps, credential);
  let row = (await accountRow(deps, credentialId)) ?? (await saveRow(deps, credentialId, {}));

  let syncSid = row.sync_service_sid;
  if (syncSid === null) {
    syncSid =
      (await twilio.findSyncService(SAFETY_NET_NAMES.sync)) ?? (await twilio.createSyncService(SAFETY_NET_NAMES.sync));
    row = await saveRow(deps, credentialId, { sync_service_sid: syncSid });
  }
  await twilio.ensureMap(syncSid, SYNC_NAMES.map);
  await twilio.ensureList(syncSid, SYNC_NAMES.list);

  let serviceSid = row.service_sid;
  if (serviceSid === null) {
    serviceSid =
      (await twilio.findService(SAFETY_NET_NAMES.service)) ??
      (await twilio.createService(SAFETY_NET_NAMES.service, SAFETY_NET_NAMES.serviceFriendly));
    row = await saveRow(deps, credentialId, { service_sid: serviceSid });
  }

  let environmentSid = row.environment_sid;
  if (environmentSid === null || row.domain_name === null) {
    const environment =
      (await twilio.findEnvironment(serviceSid, SAFETY_NET_NAMES.environment)) ??
      (await twilio.createEnvironment(serviceSid, SAFETY_NET_NAMES.environment));
    environmentSid = environment.sid;
    row = await saveRow(deps, credentialId, {
      environment_sid: environment.sid,
      domain_name: environment.domainName,
    });
  }

  let functionSid = row.function_sid;
  if (functionSid === null) {
    functionSid =
      (await twilio.findFunction(serviceSid, SAFETY_NET_NAMES.function)) ??
      (await twilio.createFunction(serviceSid, SAFETY_NET_NAMES.function));
    row = await saveRow(deps, credentialId, { function_sid: functionSid });
  }

  const variables = { SYNC_SERVICE_SID: syncSid, SYNC_MAP_NAME: SYNC_NAMES.map, SYNC_LIST_NAME: SYNC_NAMES.list };
  const existing = await twilio.listVariables(serviceSid, environmentSid);
  for (const [key, value] of Object.entries(variables)) {
    const found = existing.find((variable) => variable.key === key);
    if (found?.value !== value) await twilio.setVariable(serviceSid, environmentSid, key, value, found?.sid);
  }

  if (row.function_hash === functionHash && row.deployed_at !== null && row.url !== null) return row;

  const version = await twilio.uploadFunctionVersion(serviceSid, functionSid, FUNCTION_PATH, functionSource);
  const build = await twilio.createBuild(serviceSid, {
    functionVersions: [version],
    dependencies: FUNCTION_BUILD.dependencies,
    runtime: FUNCTION_BUILD.runtime,
  });
  for (let poll = 0; ; poll++) {
    const status = await twilio.buildStatus(serviceSid, build);
    if (status === 'completed') break;
    if (status === 'failed') throw new Error(`the safety net's build ${build} failed at Twilio (${credentialId})`);
    if (poll + 1 >= BUILD_WAIT.maxPolls) throw new Error(`the safety net's build ${build} is still building`);
    await deps.sleep(BUILD_WAIT.pollMs, deps.signal);
  }
  await twilio.createDeployment(serviceSid, environmentSid, build);
  const domainName = row.domain_name as string;
  row = await saveRow(deps, credentialId, {
    function_hash: functionHash,
    deployed_at: deps.now(),
    url: `https://${domainName}${FUNCTION_PATH}`,
  });
  deps.logger.info('safety net deployed', { credential_id: credentialId, build });
  return row;
}

/**
 * Points every trunk of the account at the account's safety net (briefs Q24): `ensureTrunk` with only
 * `disasterRecoveryUrl`, a patch that keeps the rest of the trunk, then the same URL in
 * `core.trunks.disaster_recovery_url` (setTrunkDisasterRecoveryUrl, a core write). Only trunks whose URL
 * differs are touched. Returns how many.
 */
export async function pointTrunks(deps: SafetyNetDeps, account: AccountRow): Promise<number> {
  const url = account.url;
  if (url === null) return 0;
  const trunks = await asCalls(deps, (trx) =>
    trx
      .selectFrom('core.trunks')
      .select(['id', 'carrier', 'name', 'disaster_recovery_url'])
      .where('carrier', '=', CARRIER)
      .where('credential_id', '=', account.credential_id)
      .where((eb) => eb.or([eb('disaster_recovery_url', 'is', null), eb('disaster_recovery_url', '!=', url)]))
      .orderBy('id')
      .execute(),
  );
  if (trunks.length === 0) return 0;
  const credential = await twilioCredential(deps, account.credential_id);
  let pointed = 0;
  for (const trunk of trunks) {
    const carrier = deps.adapters.adapter('carrier', trunk.carrier, { credential });
    if (carrier === null) throw new Error(`no carrier adapter ${trunk.carrier}`);
    await carrier.ensureTrunk({ name: trunk.name, disasterRecoveryUrl: url });
    await withPlatform(deps.db, (tx) => setTrunkDisasterRecoveryUrl(tx, trunk.id, url));
    pointed++;
  }
  deps.logger.info('trunks pointed at the safety net', { credential_id: account.credential_id, trunks: pointed });
  return pointed;
}

/**
 * Records the trunk's disaster-recovery URL in `core.trunks`, as the core module's platform role in the
 * caller's platform transaction: the safety net's one write into core (a cross-module call of kind (b);
 * core.trunks spans organizations, the operator's shared trunk has none).
 */
export async function setTrunkDisasterRecoveryUrl(
  tx: PlatformTransaction,
  trunkId: string,
  url: string,
): Promise<void> {
  await inModule(tx, 'core', (trx) =>
    trx.updateTable('core.trunks').set({ disaster_recovery_url: url }).where('id', '=', trunkId).execute(),
  );
}
