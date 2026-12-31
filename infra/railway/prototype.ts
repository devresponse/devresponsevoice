// Railway's project definition for the prototype: DevResponse Kit and DevResponse Voice in one
// project, on one Postgres 18 server (docs/deployment/railway-prototype.md). Not staging, not
// production: those are infra/railway/project.ts, and this file never touches them.
//
// The deploy command applies it (bun infra/src/cli.ts prototype up <name>), or by hand from a
// checkout with `bun install` done:
//
//   railway link --project <the prototype's project> --environment production
//   railway config plan --file infra/railway/prototype.ts
//   railway config apply --file infra/railway/prototype.ts
//
// With PROTOTYPE_VALUES, a JSON object of `<service>.<NAME>` to value that the deploy command passes
// in the environment (never on a command line), each kept variable it names is written with that value,
// so the services Railway creates on the first apply, and the deployments it starts for them, already
// have their passwords. Without it, every kept variable is preserved as Railway holds it.
//
// With PROTOTYPE_SOURCES, a comma-separated list of service names (empty for none), only the services it
// names are given their source, an image or, for the Voice UI, a repository to build; every other one is
// declared without a source, which the apply leaves as Railway holds it. A service without a source
// deploys nothing, so the deploy command's first apply creates every service without one, and each
// later apply gives the next services theirs, which makes Railway deploy them, in the order the deploy
// needs (src/prototype-deploy.ts, "The order of the deploy"). Without it, every service has its source.
//
// With PROTOTYPE_EMAIL, the kit's email settings as JSON (src/prototype.ts, `KitEmail`), the kit gets its
// email variables: the provider and the sender as written, and the provider's key kept, as every secret
// is. Without it the kit has none, and keeps each email in its outbox. The deploy command passes it on
// every apply, because an apply removes the variables the file doesn't declare.
//
// With PROTOTYPE_AUTH_HOST and PROTOTYPE_UI_HOST, two hosts directly under one domain of the operator's
// own (such as dev-auth.devresponse.com and dev-voice.devresponse.com), the kit moves to
// https://<auth host> and the Voice UI joins as a service of its own at https://<UI host>, which Railway
// builds from the UI's repository (src/prototype.ts, `UI_BUILD`). The deploy command passes the hosts
// the project was last given on every apply, and adds them to Railway itself (`railway domain`), as it
// does the generated domains. Without them there is no UI.
//
// With PROTOTYPE_STORAGE_ORIGINS, the origin of Voice's storage (R2's endpoint for the operator's
// account), the Voice UI's pages may upload to it and play from it (`VOICE_STORAGE_ORIGINS`). The deploy
// command passes it on every apply, from R2_ACCOUNT_ID in its settings file. Without it the UI's
// browser refuses both.
//
// With PROTOTYPE_VOLUMES, a JSON object of volume name to `{ "sizeMB": <n>, "region": "<region>" }`, each
// volume it names is declared with that size and region: the ones Railway gave it when an apply made it.
// Railway's CLI plans a volume declared without them as one whose region is to change, a destructive
// change, which it refuses to apply with --yes alone; so the deploy command reads them from Railway's
// plan before every apply and passes them. A volume it doesn't name is declared without them, which is
// how a new one is made: Railway gives it its default size, in the region it picks.
//
// With PROTOTYPE_TEMPLATE=1 each secret is written as the Railway template function that makes it
// at deploy time, for the layout-only project a template is generated from (`prototype template`).
// A template has no email, no hosts and no storage of its own: whoever deploys one adds them afterwards.
//
// Every image but the UI's is one CI checked and published (src/prototype.ts), which Railway follows.

import { discoverEnv } from '@devresponse/voice-core';
import { defineRailway, github, image, preserve, project, service, volume } from 'railway/iac';
import {
  HANDOFF_SECRET,
  HEALTHCHECK_SECONDS,
  imageRef,
  PROTOTYPE_SECRETS,
  type PrototypeService,
  parseKitEmail,
  parseSite,
  parseStorageOrigins,
  prototypeServices,
  type VolumeConfig,
} from '../src/prototype.ts';

/** The prototype's own project name, unless the linked project names itself. */
export const DEFAULT_PROJECT_NAME = 'devresponse-prototype';

export default defineRailway(async (ctx) => {
  const template = process.env.PROTOTYPE_TEMPLATE === '1';
  const email = template ? null : parseKitEmail(process.env.PROTOTYPE_EMAIL);
  const site = template ? null : parseSite(process.env.PROTOTYPE_AUTH_HOST, process.env.PROTOTYPE_UI_HOST);
  const storageOrigins = template ? null : parseStorageOrigins(process.env.PROTOTYPE_STORAGE_ORIGINS);
  const services = prototypeServices(await discoverEnv(), { email, site, storageOrigins });
  const given = givenValues(process.env.PROTOTYPE_VALUES);
  const volumes = volumeConfigs(process.env.PROTOTYPE_VOLUMES);
  const sourced = sourcedServices(
    process.env.PROTOTYPE_SOURCES,
    services.map((s) => s.name),
  );
  const generated = new Map(
    [...PROTOTYPE_SECRETS, HANDOFF_SECRET].map((s) => [`${s.service}.${s.name}`, s.templateValue]),
  );

  const value = (owner: PrototypeService, name: string, spec: PrototypeService['variables'][string]) => {
    if (spec !== 'kept') return spec.literal;
    const key = `${owner.name}.${name}`;
    const made = template ? generated.get(key) : given.get(key);
    return made ?? preserve();
  };

  const resources = services.flatMap((s) => {
    const data = s.volumeMountPath ? volume(`${s.name}-data`, volumes.get(`${s.name}-data`) ?? {}) : null;
    const hasSource = sourced === null || sourced.has(s.name);
    const node = service(s.name, {
      ...(hasSource ? sourceOf(s) : {}),
      deploy: {
        numReplicas: s.copies?.replicas ?? 1,
        ...(s.copies ? { overlapSeconds: s.copies.overlapSeconds, drainingSeconds: s.copies.drainingSeconds } : {}),
        restartPolicyType: s.restart,
        ...(s.restart === 'ON_FAILURE' ? { restartPolicyMaxRetries: 10 } : {}),
        ...(s.healthcheckPath ? { healthcheckPath: s.healthcheckPath, healthcheckTimeout: HEALTHCHECK_SECONDS } : {}),
        ...(s.preDeploy ? { preDeployCommand: s.preDeploy } : {}),
        ...(s.startCommand ? { startCommand: s.startCommand } : {}),
        // Railway reads a service with a schedule and no source as a function: the schedule comes with the image.
        ...(s.cronSchedule && hasSource ? { cronSchedule: s.cronSchedule } : {}),
      },
      ...(data && s.volumeMountPath ? { volumeMounts: { [s.volumeMountPath]: data } } : {}),
      env: Object.fromEntries(Object.entries(s.variables).map(([name, spec]) => [name, value(s, name, spec)])),
    });
    return data ? [data, node] : [node];
  });

  // The public domains are Railway's generated ones and, with a site, the operator's hosts, which the
  // deploy command asks for (`railway domain`): Railway manages them itself, outside the definition.
  return project(ctx.projectName ?? DEFAULT_PROJECT_NAME, { resources });
});

/**
 * A service's source: the image CI published for it, whose tag Railway follows (CI moves these tags
 * only to images it checked together, prototype.yml), or the repository Railway builds it from, with
 * the Dockerfile there.
 */
function sourceOf(s: PrototypeService) {
  if (s.image !== null) return { source: image(imageRef(s.image), { autoUpdates: { type: 'patch' } }) };
  if (s.build === null) throw new Error(`${s.name} has neither an image nor a build`);
  return {
    source: github(s.build.repository, { branch: s.build.branch }),
    build: {
      builder: 'DOCKERFILE' as const,
      dockerfilePath: s.build.dockerfilePath,
      watchPatterns: s.build.watchPatterns,
    },
  };
}

/** Reads PROTOTYPE_SOURCES: null when unset (every service has its image), else the services named. */
export function sourcedServices(list: string | undefined, known: readonly string[]): Set<string> | null {
  if (list === undefined) return null;
  const names = list
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  const unknown = names.filter((name) => !known.includes(name));
  if (unknown.length) throw new Error(`PROTOTYPE_SOURCES names no service called ${unknown.join(', ')}`);
  return new Set(names);
}

/** Reads PROTOTYPE_VALUES; an empty value is left out, so Railway keeps what it holds. */
export function givenValues(json: string | undefined): Map<string, string> {
  if (!json) return new Map();
  const parsed: unknown = JSON.parse(json);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('PROTOTYPE_VALUES must be a JSON object of "<service>.<NAME>" to value');
  }
  return new Map(
    Object.entries(parsed).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== '',
    ),
  );
}

/** Reads PROTOTYPE_VOLUMES: each volume's size and region, by its name. */
export function volumeConfigs(json: string | undefined): Map<string, VolumeConfig> {
  if (!json) return new Map();
  const parsed: unknown = JSON.parse(json);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(
      'PROTOTYPE_VOLUMES must be a JSON object of volume name to { "sizeMB": <n>, "region": "<region>" }',
    );
  }
  return new Map(
    Object.entries(parsed).map(([name, config]) => {
      const { sizeMB, region } = (config ?? {}) as { sizeMB?: unknown; region?: unknown };
      if (
        (sizeMB !== undefined && typeof sizeMB !== 'number') ||
        (region !== undefined && typeof region !== 'string')
      ) {
        throw new Error(`PROTOTYPE_VOLUMES gives ${name} a size that isn't a number or a region that isn't a string`);
      }
      return [name, { ...(sizeMB === undefined ? {} : { sizeMB }), ...(region === undefined ? {} : { region }) }];
    }),
  );
}
