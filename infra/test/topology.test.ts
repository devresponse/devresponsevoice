// Card W1-INFRA's done check, as far as it holds without Railway: "a merge deploys to staging and
// never to production" (9.3), the parser's isolation (7.7), the drain (9.3) and no secret in the file.
import { DELETION_AND_BACKUPS, PLAN_CALL_LIMIT_SECONDS } from '@devresponse/voice-contracts';
import { type DiscoveredEnv, defineEnv, discoverEnv, ROLES } from '@devresponse/voice-core';
import { afterAll, describe, expect, it } from '@devresponse/voice-testing';
import { createRailwayContext, type ProjectDefinition, type ServiceNode } from 'railway/iac';
import { z } from 'zod';
import program, { EDGE_DOMAINS } from '../railway/project.ts';
import { APP_SERVICES, PLATFORM_VARIABLES, serviceVariables, sourceFor } from '../src/topology.ts';

const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const saved = process.env.PROMOTE_COMMIT;
afterAll(() => {
  if (saved === undefined) delete process.env.PROMOTE_COMMIT;
  else process.env.PROMOTE_COMMIT = saved;
});

async function definition(environment: string, promote?: string): Promise<ProjectDefinition> {
  if (promote === undefined) delete process.env.PROMOTE_COMMIT;
  else process.env.PROMOTE_COMMIT = promote;
  return program(createRailwayContext({ environmentName: environment }), (name, d) => ({ name, ...d }));
}

function services(def: ProjectDefinition): Map<string, ServiceNode> {
  const nodes = (def.resources ?? []).flat() as { type: string }[];
  return new Map(
    nodes.filter((n): n is ServiceNode => n.type === 'service').map((n) => [n.name, n] as [string, ServiceNode]),
  );
}

describe('deploys (9.3)', () => {
  it('staging follows main, once its checks pass', async () => {
    for (const node of services(await definition('staging')).values()) {
      expect(node.source).toMatchObject({
        type: 'github',
        repo: 'devresponse/devresponsevoice',
        branch: 'main',
        checkSuites: true,
      });
    }
  });

  it('production tracks no branch, so a merge never reaches it, and runs only the promoted commit', async () => {
    const prod = services(await definition('production', COMMIT));
    expect([...prod.keys()].sort()).toEqual(['edge', 'parser', 'postgres', 'runner']);
    for (const node of prod.values()) {
      expect(node.source?.branch ?? null).toBeNull();
      expect(node.source?.commitSha).toBe(COMMIT);
    }
  });

  it('refuses production without a full commit to promote', async () => {
    await expect(definition('production')).rejects.toThrow(/PROMOTE_COMMIT/);
    await expect(definition('production', 'main')).rejects.toThrow(/PROMOTE_COMMIT/);
    await expect(definition('production', COMMIT.slice(0, 7))).rejects.toThrow(/PROMOTE_COMMIT/);
    expect(() => sourceFor('production', COMMIT.toUpperCase())).toThrow();
  });

  it('refuses an environment Voice does not have', async () => {
    await expect(definition('pr-12')).rejects.toThrow(/two environments/);
  });
});

describe('services (4.4, 7.7)', () => {
  it('runs at least two copies of the edge and the runner, and migrates before they start', async () => {
    const all = services(await definition('staging'));
    for (const name of ['edge', 'runner']) {
      expect(all.get(name)?.deploy?.numReplicas).toBeGreaterThanOrEqual(2);
      expect(all.get(name)?.deploy?.preDeployCommand).toEqual(['sh infra/railway/migrate.sh']);
      expect(all.get(name)?.deploy?.healthcheckPath).toBe('/healthz');
    }
  });

  it('lets a deploying runner drain for the longest call (Q196)', async () => {
    const runner = services(await definition('staging')).get('runner');
    expect(runner?.deploy?.drainingSeconds).toBeGreaterThan(PLAN_CALL_LIMIT_SECONDS);
  });

  it('gives only the edge a public name', async () => {
    for (const environment of ['staging', 'production'] as const) {
      const all = services(await definition(environment, COMMIT));
      for (const [name, node] of all) {
        const domains = Object.keys(node.networking?.customDomains ?? {});
        expect(domains).toEqual(name === 'edge' ? [EDGE_DOMAINS[environment]] : []);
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

  it("names every variable the role's packages declare, so an apply never deletes one set in Railway (Q11)", async () => {
    const declared = await discoverEnv();
    const all = services(await definition('staging'));
    for (const role of ROLES) {
      const names = declared
        .filter((d) => d.declaration.roles.includes(role))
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
      for (const node of services(await definition(environment, COMMIT)).values()) {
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
    expect(APP_SERVICES.map((s) => s.role).sort()).toEqual(['edge', 'parser', 'runner']);
  });
});
