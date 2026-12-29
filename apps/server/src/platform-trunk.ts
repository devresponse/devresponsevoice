// The operator's own trunk at each carrier (design 7.3, 9.1; QUESTIONS.md Q12): the trunk that numbers
// bought on the operator's accounts go on (org-api `chooseTrunk`), in the operator's default account at
// the carrier, pointed at the voice engines in the order of the voice.inbound binding. The runner's job
// `server.platform_trunk` (jobs.ts) runs `keepPlatformTrunks` every minute, and just after a
// voice.inbound switch commits (compose.ts, W1-FAIL's switch effect): a new environment gets its trunk
// within a minute of the runner's start, and a switch reorders the engines within seconds (7.3).
// It acts only where the operator named the trunk for the environment (env.ts
// `VOICE_PLATFORM_TRUNK_NAME`), so the checks and a developer's computer never touch a carrier account,
// and two environments sharing one never take over each other's trunk.
//
// What it leaves to others: the disaster recovery URL is the safety net's, which points every trunk of
// the account at its Function within a minute (W1-SAFE; docs/briefs/QUESTIONS.md Q24); termination,
// for engines that dial out through the trunk, comes with the dialer (W2-DIAL). It never sends either,
// so it never undoes them. Organizations' own trunks are W1-API's (`chooseTrunk`), and what their
// origination does while a key is refused is open (QUESTIONS.md Q11).

import { domain, type Services } from '@devresponse/voice-api-kit';
import type { AdapterLevel, Carrier, CredentialResolver, DefaultCredentialId } from '@devresponse/voice-contracts';
import { type EnvSource, newId } from '@devresponse/voice-core';
import { inModule, withPlatform } from '@devresponse/voice-db';
import { env as serverEnv } from './env.ts';

/**
 * The name the operator gave its trunk in this environment (`VOICE_PLATFORM_TRUNK_NAME`), or undefined:
 * then the runner makes and changes no trunk.
 */
export function platformTrunkName(source: EnvSource = process.env): string | undefined {
  return serverEnv.read(source).VOICE_PLATFORM_TRUNK_NAME;
}

/** One origination address of a trunk, as `TrunkSpec.origination` and `trunks.origination` hold it. */
export interface OriginationAddress {
  uri: string;
  priority: number;
}

/** What one pass did, per carrier adapter ID. */
export interface PlatformTrunkPass {
  /** The origination wanted on every operator trunk, highest priority first. */
  origination: OriginationAddress[];
  /** Carriers whose operator trunk was made, with its row. */
  made: string[];
  /** Carriers whose operator trunk's origination changed (a switch, a new project ID). */
  changed: string[];
  /** Carriers whose operator trunk already pointed where it should: no request was made. */
  unchanged: string[];
  /** What couldn't be done, each also logged as an error. */
  problems: string[];
}

/** A level that takes traffic: the active adapter (`live`) or a Ready fallback (7.4). */
function takesTraffic(level: AdapterLevel): boolean {
  return level === 'live' || level === 'ready';
}

function defaultCredentialId(vendor: string): DefaultCredentialId {
  return `env:${vendor}` as DefaultCredentialId;
}

/**
 * The engines a call to an operator number may reach, in the order the carrier tries them (7.1, 7.3):
 * the voice.inbound binding's active adapter first, then its Ready fallbacks in the binding's order,
 * each at the SIP address of the operator's own project or account at its vendor. A Coded adapter isn't
 * listed: a call the carrier sent there would find nothing prepared (7.3, `drv ops prepare`).
 */
async function wantedOrigination(
  s: Services,
  credentials: CredentialResolver,
  problems: string[],
): Promise<OriginationAddress[]> {
  const engines = s.adapters
    .adapters('voice.inbound')
    .filter((engine) => takesTraffic(engine.level))
    .sort((a, b) => (a.level === 'live' ? 0 : 1) - (b.level === 'live' ? 0 : 1));
  const origination: OriginationAddress[] = [];
  for (const engine of engines) {
    const credential = await credentials.byId(defaultCredentialId(engine.adapter.vendor));
    if (credential === null) {
      problem(
        s,
        problems,
        `the operator's ${engine.adapter.vendor} credential is not configured, so ${engine.id} is left off`,
      );
      continue;
    }
    origination.push({ uri: await engine.adapter.sipUri(credential), priority: origination.length });
  }
  return origination;
}

/** The carrier adapters that hold or sell numbers and take traffic, by ID, each once. */
function carrierIds(s: Services): string[] {
  const ids = [...s.adapters.adapters('carrier'), ...s.adapters.adapters('carrier.numbers')]
    .filter((carrier) => takesTraffic(carrier.level))
    .map((carrier) => carrier.id);
  return [...new Set(ids)];
}

function sameOrigination(stored: unknown, wanted: readonly OriginationAddress[]): boolean {
  if (!Array.isArray(stored) || stored.length !== wanted.length) return false;
  return stored.every((address: unknown, index) => {
    const want = wanted[index];
    if (want === undefined || typeof address !== 'object' || address === null) return false;
    const { uri, priority } = address as Partial<OriginationAddress>;
    return uri === want.uri && priority === want.priority;
  });
}

function problem(s: Services, problems: string[], message: string): void {
  problems.push(message);
  s.logger.error(`platform trunk: ${message}`);
}

/**
 * Makes or updates the operator's trunk named `name` at every carrier that takes traffic, with its row
 * (org_id null), so that its origination is the wanted one. A trunk whose row already holds that
 * origination gets no request. The carrier finds a trunk by its name, and the row is written by its
 * unique (carrier, credential_id, name), so a pass that stopped halfway is finished by the next; the
 * job runs one pass at a time. One carrier's failure is logged and leaves the others to run.
 */
export async function keepPlatformTrunks(s: Services, name: string): Promise<PlatformTrunkPass> {
  const credentials = domain(s, 'credentials');
  const pass: PlatformTrunkPass = { origination: [], made: [], changed: [], unchanged: [], problems: [] };
  pass.origination = await wantedOrigination(s, credentials, pass.problems);
  if (pass.origination.length === 0) {
    problem(
      s,
      pass.problems,
      'no voice engine takes inbound calls with an operator credential, so no trunk is changed',
    );
    return pass;
  }
  for (const id of carrierIds(s)) {
    try {
      await keepTrunkAt(s, credentials, id, name, pass);
    } catch (error) {
      problem(s, pass.problems, `${id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return pass;
}

async function keepTrunkAt(
  s: Services,
  credentials: CredentialResolver,
  carrierId: string,
  name: string,
  pass: PlatformTrunkPass,
): Promise<void> {
  const probe = s.adapters.adapter('carrier', carrierId) ?? s.adapters.adapter('carrier.numbers', carrierId);
  if (probe === null) return;
  const credential = await credentials.byId(defaultCredentialId(probe.vendor));
  if (credential === null) {
    problem(
      s,
      pass.problems,
      `the operator's ${probe.vendor} credential is not configured, so ${carrierId} has no trunk`,
    );
    return;
  }
  // The operator's default account at the carrier, bound to exactly its credential (7.5 "Trunks").
  const carrier: Carrier =
    s.adapters.adapter('carrier', carrierId, { credential }) ??
    s.adapters.adapter('carrier.numbers', carrierId, { credential }) ??
    probe;
  const rows = await withPlatform(s.db, (tx) =>
    inModule(tx, 'core', (trx) =>
      trx
        .selectFrom('core.trunks')
        .select(['id', 'name', 'origination'])
        .where('org_id', 'is', null)
        .where('carrier', '=', carrierId)
        .where('credential_id', '=', credential.id)
        .orderBy('id')
        .execute(),
    ),
  );
  // Buying a number takes the account's first operator trunk (org-api `chooseTrunk`), so a second one
  // under a new name would get no numbers while the first stopped following the binding.
  const other = rows.find((candidate) => candidate.name !== name);
  if (other !== undefined) {
    problem(
      s,
      pass.problems,
      `${carrierId}: the operator's trunk in this account is named ${other.name}, not ${name}, so nothing is changed: set VOICE_PLATFORM_TRUNK_NAME back to ${other.name}, or rename the trunk (apps/server runbook)`,
    );
    return;
  }
  const row = rows[0];
  if (row !== undefined && sameOrigination(row.origination, pass.origination)) {
    pass.unchanged.push(carrierId);
    return;
  }
  const ref = await carrier.ensureTrunk({ name, origination: pass.origination });
  const origination = JSON.stringify(pass.origination);
  await withPlatform(s.db, (tx) =>
    inModule(tx, 'core', (trx) =>
      trx
        .insertInto('core.trunks')
        .values({
          id: newId('trunk', s.now().getTime()),
          org_id: null,
          name,
          carrier: ref.carrier,
          carrier_trunk_id: ref.carrierTrunkId,
          credential_id: ref.credentialId,
          origination,
          termination_uri: ref.terminationUri,
        })
        .onConflict((conflict) =>
          conflict
            .columns(['carrier', 'credential_id', 'name'])
            .doUpdateSet({ carrier_trunk_id: ref.carrierTrunkId, origination, termination_uri: ref.terminationUri })
            .where('core.trunks.org_id', 'is', null),
        )
        .execute(),
    ),
  );
  const engines = pass.origination.length;
  if (row === undefined) {
    pass.made.push(carrierId);
    s.logger.info('platform trunk made', { carrier: carrierId, name, carrier_trunk_id: ref.carrierTrunkId, engines });
  } else {
    pass.changed.push(carrierId);
    s.logger.info('platform trunk origination changed', {
      carrier: carrierId,
      name,
      carrier_trunk_id: ref.carrierTrunkId,
      engines,
    });
  }
}
