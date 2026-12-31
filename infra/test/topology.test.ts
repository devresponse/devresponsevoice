// Card W1-INFRA's done check, as far as it holds without Railway: "a merge deploys to staging and
// never to production" (9.3), the parser's isolation (7.7), the drain (9.3) and no secret in the file.
import { readFileSync } from 'node:fs';
import { DELETION_AND_BACKUPS, PLAN_CALL_LIMIT_SECONDS } from '@devresponse/voice-contracts';
import { type DiscoveredEnv, defineEnv, discoverEnv, ROLES, readsEnv } from '@devresponse/voice-core';
import { afterAll, describe, expect, it } from '@devresponse/voice-testing';
import { createRailwayContext, type ProjectDefinition, type ServiceNode } from 'railway/iac';
import { z } from 'zod';
import program, { CHAT_DOMAINS, EDGE_DOMAINS } from '../railway/project.ts';
import {
  APP_SERVICES,
  appImageFor,
  connectionBudget,
  MAX_CONNECTIONS,
  PLATFORM_VARIABLES,
  postgresSourceFor,
  SPARE_CONNECTIONS,
  serviceVariables,
} from '../src/topology.ts';

const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const DIGEST = `ghcr.io/devresponse/devresponsevoice@sha256:${'ab'.repeat(32)}`;
const PROMOTE = { image: DIGEST, postgres: COMMIT };
const saved = { image: process.env.PROMOTE_IMAGE, postgres: process.env.POSTGRES_COMMIT };
function setEnv(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
afterAll(() => {
  setEnv('PROMOTE_IMAGE', saved.image);
  setEnv('POSTGRES_COMMIT', saved.postgres);
});

async function definition(
  environment: string,
  promote: { image?: string; postgres?: string } = {},
): Promise<ProjectDefinition> {
  setEnv('PROMOTE_IMAGE', promote.image);
  setEnv('POSTGRES_COMMIT', promote.postgres);
  return program(createRailwayContext({ environmentName: environment }), (name, d) => ({ name, ...d }));
}

function services(def: ProjectDefinition): Map<string, ServiceNode> {
  const nodes = (def.resources ?? []).flat() as { type: string }[];
  return new Map(
    nodes.filter((n): n is ServiceNode => n.type === 'service').map((n) => [n.name, n] as [string, ServiceNode]),
  );
}

describe('deploys (9.3, Q3)', () => {
  it("staging's app services follow main's checked image; its database follows main's checks", async () => {
    const all = services(await definition('staging'));
    for (const name of ['edge', 'runner', 'parser', 'chat']) {
      expect(all.get(name)?.source).toMatchObject({
        type: 'image',
        image: 'ghcr.io/devresponse/devresponsevoice:main-bun',
        autoUpdates: { type: 'patch' },
      });
      expect(all.get(name)?.build?.builder ?? null).toBeNull();
    }
    expect(all.get('postgres')?.source).toMatchObject({
      type: 'github',
      repo: 'devresponse/devresponsevoice',
      branch: 'main',
      checkSuites: true,
    });
  });

  it('production runs only the promoted image, by digest, and never follows a tag or a branch', async () => {
    const prod = services(await definition('production', PROMOTE));
    expect([...prod.keys()].sort()).toEqual(['chat', 'edge', 'parser', 'postgres', 'runner']);
    for (const name of ['edge', 'runner', 'parser', 'chat']) {
      expect(prod.get(name)?.source).toMatchObject({ type: 'image', image: DIGEST, autoUpdates: { type: 'disabled' } });
    }
    expect(prod.get('postgres')?.source?.branch ?? null).toBeNull();
    expect(prod.get('postgres')?.source?.commitSha).toBe(COMMIT);
  });

  it("pins production's database apart from the app, so a promotion never restarts it (Q12)", async () => {
    const other = '89abcdef0123456789abcdef0123456789abcdef';
    const prod = services(await definition('production', { image: DIGEST, postgres: other }));
    expect(prod.get('postgres')?.source?.commitSha).toBe(other);
  });

  it('refuses production without a promoted digest from our registry, or without a database commit', async () => {
    await expect(definition('production', { postgres: COMMIT })).rejects.toThrow(/PROMOTE_IMAGE/);
    for (const image of [
      'ghcr.io/devresponse/devresponsevoice:main-bun',
      `ghcr.io/devresponse/devresponsevoice:sha-${COMMIT}-bun`,
      `ghcr.io/someone/else@sha256:${'ab'.repeat(32)}`,
      `docker.io/devresponse/devresponsevoice@sha256:${'ab'.repeat(32)}`,
      `ghcr.io/devresponse/devresponsevoice@sha256:${'AB'.repeat(32)}`,
      `${DIGEST}0`,
    ]) {
      await expect(definition('production', { image, postgres: COMMIT })).rejects.toThrow(/PROMOTE_IMAGE/);
    }
    await expect(definition('production', { image: DIGEST })).rejects.toThrow(/POSTGRES_COMMIT/);
    await expect(definition('production', { image: DIGEST, postgres: 'main' })).rejects.toThrow(/POSTGRES_COMMIT/);
    expect(() => postgresSourceFor('production', COMMIT.toUpperCase())).toThrow();
    expect(appImageFor('staging', DIGEST).image).toBe('ghcr.io/devresponse/devresponsevoice:main-bun');
  });

  it('refuses an environment Voice does not have', async () => {
    await expect(definition('pr-12')).rejects.toThrow(/two environments/);
  });
});

describe('connections', () => {
  it('fits every copy in what Postgres accepts, beside those a deploy replaces', async () => {
    const declared = await discoverEnv();
    const byDefault = (name: string): number =>
      Number(declared.find((d) => name in d.declaration.vars)?.declaration.vars[name]?.parse(undefined));
    const database = byDefault('DATABASE_POOL_MAX');
    const jobs = byDefault('JOBS_POOL_MAX');
    const budget = connectionBudget(APP_SERVICES, { database, jobs });
    expect(budget).toBe(2 * (2 * 15 + 2 * 8) + 3 * (2 * 16));
    expect(budget).toBeLessThanOrEqual(MAX_CONNECTIONS - SPARE_CONNECTIONS);
    const entrypoint = readFileSync(new URL('../postgres/voice-entrypoint.sh', import.meta.url), 'utf8');
    expect(entrypoint).toContain(`max_connections=\${VOICE_MAX_CONNECTIONS:-${MAX_CONNECTIONS}}`);
  });
});

describe('services (4.4, 7.7)', () => {
  it('runs at least two copies of the edge, the runner and the chat, and migrates before they start', async () => {
    const all = services(await definition('staging'));
    for (const name of ['edge', 'runner', 'chat']) {
      expect(all.get(name)?.deploy?.numReplicas).toBeGreaterThanOrEqual(2);
      expect(all.get(name)?.deploy?.preDeployCommand).toEqual(['sh infra/railway/migrate.sh']);
      expect(all.get(name)?.deploy?.healthcheckPath).toBe('/healthz');
    }
  });

  it('lets a deploying runner drain for the longest call (Q196)', async () => {
    const runner = services(await definition('staging')).get('runner');
    expect(runner?.deploy?.drainingSeconds).toBeGreaterThan(PLAN_CALL_LIMIT_SECONDS);
  });

  it('gives only the edge and the text chat a public name', async () => {
    for (const environment of ['staging', 'production'] as const) {
      const all = services(await definition(environment, PROMOTE));
      for (const [name, node] of all) {
        const domains = Object.keys(node.networking?.customDomains ?? {});
        expect(domains).toEqual(
          name === 'edge' ? [EDGE_DOMAINS[environment]] : name === 'chat' ? [CHAT_DOMAINS[environment]] : [],
        );
        expect(Object.keys(node.networking?.serviceDomains ?? {})).toEqual([]);
        expect(Object.keys(node.networking?.tcpProxies ?? {})).toEqual([]);
      }
    }
  });

  it('gives the parser no database URL, no storage or model keys (7.7)', async () => {
    const parser = services(await definition('staging')).get('parser');
    const names = Object.keys(parser?.variables ?? {});
    expect(['NODE_ENV', 'PORT', 'ROLE'].filter((name) => !names.includes(name))).toEqual([]);
    expect(names.filter((name) => /DATABASE|PG|POSTGRES|R2_|S3_|AWS_|API_KEY|SECRET|TOKEN/.test(name))).toEqual([]);
  });

  it('points the edge and the runner at the parser over the private network, never the parser at itself (7.7)', async () => {
    for (const environment of ['staging', 'production'] as const) {
      const all = services(await definition(environment, PROMOTE));
      for (const name of ['edge', 'runner']) {
        expect({ name, value: all.get(name)?.variables?.PARSER_URL }).toEqual({
          name,
          // biome-ignore lint/suspicious/noTemplateCurlyInString: Railway's reference syntax, resolved by Railway
          value: { type: 'literal', value: 'http://${{parser.RAILWAY_PRIVATE_DOMAIN}}:8080' },
        });
      }
      expect(all.get('parser')?.variables?.PARSER_URL).toBeUndefined();
    }
  });

  it("names every variable the role's packages declare, so an apply never deletes one set in Railway (Q11)", async () => {
    const declared = await discoverEnv();
    const all = services(await definition('staging'));
    for (const role of ROLES) {
      const names = declared
        .filter((d) => readsEnv(d.declaration, role))
        .flatMap((d) => Object.keys(d.declaration.vars));
      expect({ role, names: Object.keys(all.get(role)?.variables ?? {}).sort() }).toEqual({
        role,
        names: [...new Set([...names, ...PLATFORM_VARIABLES])].sort(),
      });
    }
  });

  it('keeps a variable a package declares without a change here, and sets its own values over it (Q11)', () => {
    const declared: DiscoveredEnv[] = [
      {
        package: '@devresponse/voice-made-up',
        declaration: defineEnv({ roles: ['runner'], vars: { NEW_ONE: z.string() } }),
      },
      {
        package: '@devresponse/voice-other',
        declaration: defineEnv({ roles: ['edge'], vars: { EDGE_ONLY: z.string() } }),
      },
      {
        package: '@devresponse/voice-db',
        declaration: defineEnv({ roles: ['runner'], vars: { DATABASE_URL: z.string() } }),
      },
    ];
    const runner = APP_SERVICES.find((s) => s.role === 'runner');
    if (!runner) throw new Error('no runner');
    const vars = serviceVariables(runner, declared);
    expect(vars.NEW_ONE).toBe('kept');
    expect(vars.EDGE_ONLY).toBeUndefined();
    expect(vars.DATABASE_URL).toEqual(runner.variables.DATABASE_URL);
  });

  it('holds no secret: each secret is preserved in Railway, and literals are references or public', async () => {
    for (const environment of ['staging', 'production'] as const) {
      for (const node of services(await definition(environment, PROMOTE)).values()) {
        for (const [name, value] of Object.entries(node.variables ?? {})) {
          if (/PASSWORD|SECRET|KEY|TOKEN|ENDPOINT/.test(name))
            expect({ name, value }).toEqual({ name, value: { type: 'preserve' } });
          if (value.type === 'literal' && value.value?.includes('://')) {
            expect(value.value).not.toMatch(/:\/\/[^$/]*:[^$@]+@/);
          }
        }
      }
    }
  });

  it('archives at least once a minute and keeps backups 30 days (NF-17)', async () => {
    const pg = services(await definition('staging')).get('postgres');
    expect(pg?.variables?.VOICE_ARCHIVE_TIMEOUT_SECONDS).toEqual({
      type: 'literal',
      value: String(DELETION_AND_BACKUPS.MAX_DATA_LOSS_MS / 1000),
    });
    expect(pg?.variables?.VOICE_BACKUP_RETENTION_DAYS).toEqual({
      type: 'literal',
      value: String(DELETION_AND_BACKUPS.BACKUP_RETENTION_DAYS),
    });
    expect(pg?.variables?.WALG_S3_PREFIX).toEqual({ type: 'literal', value: 's3://voice-backups-staging/walg' });
    expect(pg?.build?.watchPatterns).toEqual(['infra/postgres/**']);
    expect(pg?.deploy?.numReplicas).toBe(1);
  });

  it('lists every app role once', () => {
    expect(APP_SERVICES.map((s) => s.role).sort()).toEqual(['chat', 'edge', 'parser', 'runner']);
  });
});
