// Railway's project definition for Voice (design 4.4, 7.7, 9.3), read by Railway's CLI:
//
//   railway link                                   (pick the Voice project and the environment)
//   railway config plan --file infra/railway/project.ts
//   railway config apply --file infra/railway/project.ts
//
// in production with PROMOTE_COMMIT=<the commit staging runs> (infra/runbook.md). Railway never reads
// this file on its own, and no workflow applies it: a person does, from their own computer. Every
// value here is public; each secret is `preserve()`d, so its value stays in Railway's secret store.
// The CLI evaluates this file with Node (`node --experimental-strip-types`), from a checkout with
// `bun install` done, so core's discoverEnv can import every package's env.ts.
// The services, numbers and rules come from src/topology.ts, which the tests hold to the design.

import { discoverEnv } from '@devresponse/voice-core';
import { defineRailway, github, preserve, project, service, volume } from 'railway/iac';
import {
  APP_SERVICES,
  ENVIRONMENTS,
  type Environment,
  PORT,
  POSTGRES,
  REPOSITORY,
  serviceVariables,
  sourceFor,
  type VariableSpec,
} from '../src/topology.ts';

/** The public host names (infra/dns/zones/voice.devresponse.com.yaml). */
export const EDGE_DOMAINS: Record<Environment, string> = {
  staging: 'staging.voice.devresponse.com',
  production: 'voice.devresponse.com',
};

function variables(specs: Record<string, VariableSpec>) {
  return Object.fromEntries(
    Object.entries(specs).map(([name, spec]) => [name, spec === 'kept' ? preserve() : spec.literal]),
  );
}

function environmentOf(ctx: { isEnvironment(name: string): boolean }): Environment {
  const found = ENVIRONMENTS.find((name) => ctx.isEnvironment(name));
  if (!found) throw new Error(`Voice has two environments, ${ENVIRONMENTS.join(' and ')}: link one of them`);
  return found;
}

export default defineRailway(async (ctx) => {
  const environment = environmentOf(ctx);
  // Every package's env.ts, read now, so each variable a role declares is kept (src/topology.ts).
  const declared = await discoverEnv();
  const code = sourceFor(environment, process.env.PROMOTE_COMMIT);
  const source = github(REPOSITORY, code);

  const data = volume('postgres-data');
  const postgres = service(POSTGRES.name, {
    source,
    build: { builder: 'DOCKERFILE', dockerfilePath: POSTGRES.dockerfile, watchPatterns: POSTGRES.watchPatterns },
    deploy: {
      numReplicas: 1,
      overlapSeconds: 0,
      drainingSeconds: POSTGRES.drainingSeconds,
      restartPolicyType: 'ALWAYS',
    },
    volumeMounts: { [POSTGRES.mountPath]: data },
    env: variables(POSTGRES.variables(environment)),
  });

  const apps = APP_SERVICES.map((app) =>
    service(app.name, {
      source,
      // The root Dockerfile is F1's one image for every role (AGENTS.md, "Toolchain").
      build: { builder: 'DOCKERFILE', dockerfilePath: 'Dockerfile' },
      deploy: {
        numReplicas: app.replicas,
        overlapSeconds: app.overlapSeconds,
        drainingSeconds: app.drainingSeconds,
        healthcheckPath: '/healthz',
        restartPolicyType: 'ON_FAILURE',
        ...(app.migrates ? { preDeployCommand: ['sh infra/railway/migrate.sh'] } : {}),
      },
      ...(app.public ? { domains: [{ domain: EDGE_DOMAINS[environment], port: PORT }] } : {}),
      env: variables(serviceVariables(app, declared)),
    }),
  );

  return project('devresponse-voice', {
    environments: [...ENVIRONMENTS],
    resources: [data, postgres, ...apps],
  });
});
