// Boots the whole prototype from its images, as Railway would run it, and checks it works together
// (CI: .github/workflows/prototype.yml, on every pull request, every merge and daily against the kit's
// newest commit). The layout is the Railway one (src/prototype.ts) turned into a Compose file
// (src/prototype-compose.ts), so a change that would break the Railway deployment breaks this first.
//
//   PROTOTYPE_IMAGES='{"voice":"voice:bun","postgres":"voice-postgres:local","kit":"kit:local","kitMigrate":"kit-migrate:local"}' \
//     bun infra/src/prototype-check.ts
//
// What it checks: Postgres makes both databases and keeps Voice's logins out of the kit's; the kit's
// migrator and seed finish and the kit is ready; Voice's migrations run before the edge and the
// runner, and every role answers /healthz; the kit's cron job runs; the deploy command's kit
// connection (sign-in, organization, platform client) works against the real kit, and the kit, the edge
// and the runner start again with it; a Voice token the kit mints for its session is accepted by the
// edge, through the kit's public keys; and an app given a connector's address (design 10.11) finds the
// kit to sign in at.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverEnv } from '@devresponse/voice-core';
import { type ImageKey, PROTOTYPE_TAGS, prototypeServices } from './prototype.ts';
import { CHECK_ADMIN_EMAIL, COMPOSE_PORTS, checkValues, composeFile, connectedValues } from './prototype-compose.ts';
import { connectorProblems } from './prototype-connector.ts';
import { kitConnect, voiceToken } from './prototype-deploy.ts';

const ROOT = new URL('../..', import.meta.url).pathname;
const PROJECT = 'voice-prototype-check';
const KIT = `http://127.0.0.1:${COMPOSE_PORTS.kit}`;
const EDGE = `http://127.0.0.1:${COMPOSE_PORTS.edge}`;

function compose(file: string, args: readonly string[], input?: string) {
  const result = spawnSync('docker', ['compose', '-p', PROJECT, '-f', file, ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...(input === undefined ? {} : { input }),
  });
  if (result.error) throw result.error;
  return { status: result.status, out: `${result.stdout}${result.stderr}`.trim() };
}

async function waitFor(url: string, timeoutMs: number): Promise<Response> {
  const deadline = Date.now() + timeoutMs;
  let last = 'no answer';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return response;
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = (error as Error).message;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`${url} did not answer 200 within ${timeoutMs / 1000} s (${last})`);
}

async function main(): Promise<number> {
  const images = JSON.parse(process.env.PROTOTYPE_IMAGES ?? '{}') as Record<ImageKey, string>;
  for (const key of Object.keys(PROTOTYPE_TAGS) as ImageKey[]) {
    if (!images[key]) {
      console.error(`::error::PROTOTYPE_IMAGES names no image for "${key}" (see the header of this file)`);
      return 2;
    }
  }
  const services = prototypeServices(await discoverEnv());
  const kept = checkValues(services, ROOT);
  const file = join(mkdtempSync(join(tmpdir(), 'voice-prototype-')), 'compose.json');
  const layout = (values: Record<string, string>) =>
    writeFileSync(file, JSON.stringify(composeFile({ services, images, kept: values }), null, 2), { mode: 0o600 });
  layout(kept);

  const failures: string[] = [];
  const ok = (line: string) => console.log(`ok   ${line}`);
  try {
    const up = compose(file, ['up', '-d']);
    if (up.status !== 0) throw new Error(`docker compose up failed:\n${up.out}`);

    await waitFor(`${KIT}/api/health/ready`, 10 * 60_000);
    ok('kit: migrated, seeded and ready (/api/health/ready)');
    // The path Railway asks (prototype.ts): a kit without it would never finish a deploy.
    await waitFor(`${KIT}/api/health/started`, 60_000);
    ok('kit: says it started (/api/health/started)');
    for (const role of ['edge', 'runner', 'parser'] as const) {
      const body = (await (await waitFor(`http://127.0.0.1:${COMPOSE_PORTS[role]}/healthz`, 5 * 60_000)).json()) as {
        role?: string;
      };
      if (body.role !== role) failures.push(`${role}: /healthz said ${JSON.stringify(body)}`);
      else ok(`${role}: /healthz`);
    }

    const ps = compose(file, ['ps', '--all', '--format', '{{.Service}} {{.State}} {{.ExitCode}}']);
    for (const once of ['kit-migrate-predeploy', 'kit-migrate', 'edge-predeploy', 'runner-predeploy']) {
      const line = ps.out.split('\n').find((l) => l.startsWith(`${once} `));
      if (!line?.endsWith(' 0')) failures.push(`${once} did not finish with exit 0: ${line ?? 'not found'}`);
      else ok(`${once}: finished`);
    }

    // Two databases on one server: Voice's login can't open the kit's database.
    const voicePassword = kept['postgres.VOICE_DB_PASSWORD'] ?? '';
    const cross = compose(file, [
      'exec',
      '-T',
      '-e',
      `PGPASSWORD=${voicePassword}`,
      'postgres',
      'psql',
      '-h',
      '127.0.0.1',
      '-U',
      'voice',
      '-d',
      'kit',
      '-c',
      'select 1',
    ]);
    if (cross.status === 0 || !/permission denied for database/.test(cross.out)) {
      failures.push(`the voice login could open the kit's database (exit ${cross.status}): ${cross.out}`);
    } else ok("postgres: Voice's login is refused by the kit's database");

    const cron = compose(file, ['run', '--rm', 'kit-cron']);
    if (cron.status !== 0) failures.push(`kit-cron failed (exit ${cron.status}):\n${cron.out}`);
    else ok('kit-cron: both daily routes answered');

    const connection = await kitConnect(fetch, KIT, CHECK_ADMIN_EMAIL, kept['kit-migrate.SEED_ADMIN_PASSWORD'] ?? '');
    if (!connection.client) throw new Error('the kit made no platform client for Voice');
    ok(`kit: admin signed in, organization ${connection.organizationId}, platform client registered`);
    // Without it Voice's billing can't tell the kit which plan an organization has (KIT_PLANS_CLIENT_ID).
    if (!connection.plansClient) failures.push("the kit made no client for the plans of Voice's billing");
    else ok('kit: client for plans registered');

    // As `connect` does on Railway: the three that read the connection start again with it.
    layout(connectedValues(kept, connection.organizationId, connection.client, connection.plansClient));
    const again = compose(file, ['up', '-d', '--no-deps', 'kit', 'edge', 'runner']);
    if (again.status !== 0) throw new Error(`docker compose up failed after the kit connection:\n${again.out}`);
    await waitFor(`${KIT}/api/health/ready`, 5 * 60_000);
    for (const role of ['edge', 'runner']) await waitFor(`http://127.0.0.1:${COMPOSE_PORTS[role]}/healthz`, 5 * 60_000);
    ok('kit, edge and runner: started again with the connection');

    const unauthenticated = await fetch(`${EDGE}/v1/numbers`);
    if (unauthenticated.status !== 401)
      failures.push(`edge: /v1/numbers without a token answered ${unauthenticated.status}, not 401`);
    const token = await voiceToken(fetch, KIT, EDGE, connection);
    const authenticated = await fetch(`${EDGE}/v1/numbers`, { headers: { authorization: `Bearer ${token}` } });
    if (authenticated.status === 401) {
      failures.push(`edge refused the kit's Voice token: ${(await authenticated.text()).slice(0, 400)}`);
    } else ok(`edge: accepted the kit's Voice token (/v1/numbers answered ${authenticated.status})`);

    const connector = await connectorProblems(fetch, KIT, EDGE);
    failures.push(...connector);
    if (!connector.length) ok('edge and kit: both connectors for Claude send an app to the kit to sign in');
  } catch (error) {
    failures.push((error as Error).message);
  } finally {
    if (failures.length) {
      console.log(compose(file, ['ps', '--all']).out);
      console.log(compose(file, ['logs', '--no-color', '--tail', '150']).out);
    }
    compose(file, ['down', '--volumes', '--remove-orphans']);
  }
  for (const failure of failures) console.error(`::error::${failure}`);
  return failures.length ? 1 : 0;
}

process.exitCode = await main();
