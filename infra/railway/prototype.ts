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
// names are given their image; every other one is declared without a source, which the apply leaves as
// Railway holds it. A service without an image deploys nothing, so the deploy command's first apply
// creates every service without one, and each later apply gives the next services theirs, which makes
// Railway deploy them, in the order the deploy needs (src/prototype-deploy.ts, "The order of the
// deploy"). Without it, every service has its image.
//
// With PROTOTYPE_EMAIL, the kit's email settings as JSON (src/prototype.ts, `KitEmail`), the kit gets its
// email variables: the provider and the sender as written, and the provider's key kept, as every secret
// is. Without it the kit has none, and keeps each email in its outbox. The deploy command passes it on
// every apply, because an apply removes the variables the file doesn't declare.
//
// With PROTOTYPE_TEMPLATE=1 each secret is written as the Railway template function that makes it
// at deploy time, for the layout-only project a template is generated from (`prototype template`).
// A template has no email: whoever deploys one adds it on the kit afterwards.
//
// Every image is one CI checked and published (src/prototype.ts), so Railway builds nothing.

import { discoverEnv } from '@devresponse/voice-core';
import { defineRailway, image, preserve, project, service, volume } from 'railway/iac';
import {
  HEALTHCHECK_SECONDS,
  imageRef,
  PROTOTYPE_SECRETS,
  type PrototypeService,
  parseKitEmail,
  prototypeServices,
} from '../src/prototype.ts';

/** The prototype's own project name, unless the linked project names itself. */
export const DEFAULT_PROJECT_NAME = 'devresponse-prototype';

export default defineRailway(async (ctx) => {
  const template = process.env.PROTOTYPE_TEMPLATE === '1';
  const email = template ? null : parseKitEmail(process.env.PROTOTYPE_EMAIL);
  const services = prototypeServices(await discoverEnv(), { email });
  const given = givenValues(process.env.PROTOTYPE_VALUES);
  const sourced = sourcedServices(
    process.env.PROTOTYPE_SOURCES,
    services.map((s) => s.name),
  );
  const generated = new Map(PROTOTYPE_SECRETS.map((s) => [`${s.service}.${s.name}`, s.templateValue]));

  const value = (owner: PrototypeService, name: string, spec: PrototypeService['variables'][string]) => {
    if (spec !== 'kept') return spec.literal;
    const key = `${owner.name}.${name}`;
    const made = template ? generated.get(key) : given.get(key);
    return made ?? preserve();
  };

  const resources = services.flatMap((s) => {
    const data = s.volumeMountPath ? volume(`${s.name}-data`) : null;
    const hasImage = sourced === null || sourced.has(s.name);
    const node = service(s.name, {
      // CI moves these tags only to images it checked together (prototype.yml), and Railway follows them.
      ...(hasImage ? { source: image(imageRef(s.image), { autoUpdates: { type: 'patch' } }) } : {}),
      deploy: {
        numReplicas: 1,
        restartPolicyType: s.restart,
        ...(s.restart === 'ON_FAILURE' ? { restartPolicyMaxRetries: 10 } : {}),
        ...(s.healthcheckPath ? { healthcheckPath: s.healthcheckPath, healthcheckTimeout: HEALTHCHECK_SECONDS } : {}),
        ...(s.preDeploy ? { preDeployCommand: s.preDeploy } : {}),
        ...(s.startCommand ? { startCommand: s.startCommand } : {}),
        // Railway reads a service with a schedule and no source as a function: the schedule comes with the image.
        ...(s.cronSchedule && hasImage ? { cronSchedule: s.cronSchedule } : {}),
      },
      ...(data && s.volumeMountPath ? { volumeMounts: { [s.volumeMountPath]: data } } : {}),
      env: Object.fromEntries(Object.entries(s.variables).map(([name, spec]) => [name, value(s, name, spec)])),
    });
    return data ? [data, node] : [node];
  });

  // The public domains are Railway's generated ones, which the deploy command asks for
  // (`railway domain`): Railway manages them itself, outside the definition.
  return project(ctx.projectName ?? DEFAULT_PROJECT_NAME, { resources });
});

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
