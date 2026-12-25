// Railway's project definition for Voice (design 4.4, 7.7, 9.3), read by Railway's CLI:
//
//   railway link                                   (pick the Voice project and the environment)
//   railway config plan --file infra/railway/project.ts
//   railway config apply --file infra/railway/project.ts
//
// in production with PROMOTE_IMAGE=<the digest staging runs> and POSTGRES_COMMIT=<the commit production's
// database runs> (infra/runbook.md). Railway never reads
// this file on its own, and no workflow applies it: a person does, from their own computer. Every
// value here is public; each secret is `preserve()`d, so its value stays in Railway's secret store.
// The CLI evaluates this file with Node (`node --experimental-strip-types`), from a checkout with
// `bun install` done, so core's discoverEnv can import every package's env.ts.
// The services, numbers and rules come from src/topology.ts, which the tests hold to the design.

import { discoverEnv } from '@devresponse/voice-core';
import { defineRailway, github, image, preserve, project, service, volume } from 'railway/iac';
import {
  APP_SERVICES,
  appImageFor,
  ENVIRONMENTS,
  type Environment,
  PORT,
  POSTGRES,
  postgresSourceFor,
  REPOSITORY,
  serviceVariables,
  type VariableSpec,
} from '../src/topology.ts';

/**
 * The public host names (infra/dns/zones/voice.devresponse.com.yaml). Production's API is at
 * api.voice.devresponse.com, as the zone's apex is the Voice UI's (Yuri, 11 December 2026; QUESTIONS.md Q5).
 */
export const EDGE_DOMAINS: Record<Environment, string> = {
  staging: 'staging.voice.devresponse.com',
  production: 'api.voice.devresponse.com',
};

/** The text chat's host names (21.2): websites load the chat from here. Railway sends a host to one service. */
export const CHAT_DOMAINS: Record<Environment, string> = {
  staging: 'chat.staging.voice.devresponse.com',
  production: 'chat.voice.devresponse.com',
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
  const appImage = appImageFor(environment, process.env.PROMOTE_IMAGE);
  // A non-semver tag is followed when it moves to a new digest; production's digest never moves.
  const appSource = image(appImage.image, { autoUpdates: { type: appImage.followsTag ? 'patch' : 'disabled' } });
  const postgresSource = github(REPOSITORY, postgresSourceFor(environment, process.env.POSTGRES_COMMIT));

  const data = volume('postgres-data');
  const postgres = service(POSTGRES.name, {
    source: postgresSource,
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
      // CI's image of the root Dockerfile, F1's one image for every role (AGENTS.md, "Toolchain").
      source: appSource,
      deploy: {
        numReplicas: app.replicas,
        overlapSeconds: app.overlapSeconds,
        drainingSeconds: app.drainingSeconds,
        healthcheckPath: '/healthz',
        restartPolicyType: 'ON_FAILURE',
        ...(app.migrates ? { preDeployCommand: ['sh infra/railway/migrate.sh'] } : {}),
      },
      ...(app.public
        ? { domains: [{ domain: (app.role === 'chat' ? CHAT_DOMAINS : EDGE_DOMAINS)[environment], port: PORT }] }
        : {}),
      env: variables(serviceVariables(app, declared)),
    }),
  );

  return project('devresponse-voice', {
    environments: [...ENVIRONMENTS],
    resources: [data, postgres, ...apps],
  });
});
