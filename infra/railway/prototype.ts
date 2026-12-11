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
// With PROTOTYPE_TEMPLATE=1 each secret is written as the Railway template function that makes it
// at deploy time, for the layout-only project a template is generated from (`prototype template`).
// Every image is one CI checked and published (src/prototype.ts), so Railway builds nothing.

import { discoverEnv } from '@devresponse/voice-core';
import { defineRailway, image, preserve, project, service, volume } from 'railway/iac';
import {
  HEALTHCHECK_SECONDS,
  imageRef,
  PROTOTYPE_SECRETS,
  type PrototypeService,
  prototypeServices,
} from '../src/prototype.ts';

/** The prototype's own project name, unless the linked project names itself. */
export const DEFAULT_PROJECT_NAME = 'devresponse-prototype';

export default defineRailway(async (ctx) => {
  const template = process.env.PROTOTYPE_TEMPLATE === '1';
  const services = prototypeServices(await discoverEnv());
  const given = givenValues(process.env.PROTOTYPE_VALUES);
  const generated = new Map(PROTOTYPE_SECRETS.map((s) => [`${s.service}.${s.name}`, s.templateValue]));

  const value = (owner: PrototypeService, name: string, spec: PrototypeService['variables'][string]) => {
    if (spec !== 'kept') return spec.literal;
    const key = `${owner.name}.${name}`;
    const made = template ? generated.get(key) : given.get(key);
    return made ?? preserve();
  };

  const resources = services.flatMap((s) => {
    const data = s.volumeMountPath ? volume(`${s.name}-data`) : null;
    const node = service(s.name, {
      // CI moves these tags only to images it checked together (prototype.yml), and Railway follows them.
      source: image(imageRef(s.image), { autoUpdates: { type: 'patch' } }),
      deploy: {
        numReplicas: 1,
        restartPolicyType: s.restart,
        ...(s.restart === 'ON_FAILURE' ? { restartPolicyMaxRetries: 10 } : {}),
        ...(s.healthcheckPath ? { healthcheckPath: s.healthcheckPath, healthcheckTimeout: HEALTHCHECK_SECONDS } : {}),
        ...(s.preDeploy ? { preDeployCommand: s.preDeploy } : {}),
        ...(s.startCommand ? { startCommand: s.startCommand } : {}),
        ...(s.cronSchedule ? { cronSchedule: s.cronSchedule } : {}),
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
