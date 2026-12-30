// The prototype as a Docker Compose file, made from the same services Railway runs (src/prototype.ts),
// so CI boots exactly that layout on every pull request (src/prototype-check.ts). Railway's
// references are resolved the way Railway resolves them, onto one machine:
//
//   https://${{svc.RAILWAY_PUBLIC_DOMAIN}}  ->  http://127.0.0.1:<svc's port>   (loopback http, which
//                                               both the kit and Voice accept where https is required)
//   ${{svc.RAILWAY_PRIVATE_DOMAIN}}         ->  127.0.0.1
//   ${{svc.PORT}}                           ->  <svc's port>
//   ${{svc.NAME}}                           ->  the value svc has for NAME
//
// Every service uses the host's network, so each listens on a port of its own (COMPOSE_PORTS), and a
// pre-deploy command becomes a one-off service the app waits for, as Railway waits for it.

import {
  type ImageKey,
  PROTOTYPE_SECRETS,
  type PrototypeService,
  SEED_ADMIN_EMAIL_VARIABLE,
  VENDOR_KEYS,
} from './prototype.ts';
import { type KitConnection, makeSecret, placeholders } from './prototype-deploy.ts';

/** Where each service listens on the machine that runs the check. Postgres keeps 5432. */
export const COMPOSE_PORTS: Record<string, number> = {
  postgres: 5432,
  kit: 3000,
  edge: 8080,
  runner: 8081,
  parser: 8082,
};

export interface ComposeInput {
  services: readonly PrototypeService[];
  /** The local image for each image key, such as `voice:bun`. */
  images: Record<ImageKey, string>;
  /** A value for every `'kept'` variable, by `service.NAME`: the secrets and the deploy command's settings. */
  kept: Record<string, string>;
}

type Json = Record<string, unknown>;

const REFERENCE = /\$\{\{(?:([\w-]+)\.)?([A-Z][A-Z0-9_]*)\}\}/g;

/** A service's port on this machine, or a clear error for one that listens nowhere. */
function portOf(service: string): number {
  const port = COMPOSE_PORTS[service];
  if (port === undefined) throw new Error(`${service} has no port in the Compose layout`);
  return port;
}

/** Resolves every variable of every service, references included. Throws on a reference to nothing. */
export function resolveVariables(input: ComposeInput): Map<string, Record<string, string>> {
  const byName = new Map(input.services.map((s) => [s.name, s]));
  const resolved = new Map<string, Record<string, string>>();

  function raw(service: string, name: string): string {
    const s = byName.get(service);
    if (!s) throw new Error(`a reference names ${service}, which the prototype doesn't have`);
    if (name === 'PORT' && COMPOSE_PORTS[service] !== undefined) return String(portOf(service));
    const spec = s.variables[name];
    if (spec === undefined) throw new Error(`a reference names ${service}.${name}, which ${service} doesn't set`);
    if (spec !== 'kept') return spec.literal;
    const kept = input.kept[`${service}.${name}`];
    if (kept === undefined) throw new Error(`no value for ${service}.${name}, which Railway keeps`);
    return kept;
  }

  function resolve(service: string, text: string, depth: number): string {
    if (depth > 4) throw new Error(`${service}: references nest deeper than Railway resolves`);
    return text
      .replace(/https:\/\/\$\{\{(?:([\w-]+)\.)?RAILWAY_PUBLIC_DOMAIN\}\}/g, (_, other: string | undefined) => {
        return `http://127.0.0.1:${portOf(other ?? service)}`;
      })
      .replace(REFERENCE, (_, other: string | undefined, name: string) => {
        const target = other ?? service;
        if (name === 'RAILWAY_PRIVATE_DOMAIN') return '127.0.0.1';
        if (name === 'RAILWAY_PUBLIC_DOMAIN') return `127.0.0.1:${portOf(target)}`;
        return resolve(target, raw(target, name), depth + 1);
      });
  }

  for (const s of input.services) {
    const values: Record<string, string> = {};
    for (const name of Object.keys(s.variables)) {
      const value = resolve(s.name, raw(s.name, name), 0);
      // An empty value is unset to the kit and to Voice alike, so it stays out of the file.
      if (value !== '') values[name] = value;
    }
    const port = COMPOSE_PORTS[s.name];
    if (port !== undefined && 'PORT' in s.variables) values.PORT = String(port);
    resolved.set(s.name, values);
  }
  return resolved;
}

/** A check that the service answers on its health path, run inside its own container. */
function healthcheck(s: PrototypeService): Json | undefined {
  if (s.name === 'postgres') {
    return { test: ['CMD-SHELL', 'pg_isready -U postgres -h 127.0.0.1'], interval: '2s', timeout: '5s', retries: 60 };
  }
  // The kit's image has a HEALTHCHECK of its own on the same path (kit Dockerfile).
  if (s.image !== 'voice' || !s.healthcheckPath) return undefined;
  const url = `http://127.0.0.1:${portOf(s.name)}${s.healthcheckPath}`;
  const script = `fetch('${url}').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))`;
  return { test: ['CMD', 'bun', '-e', script], interval: '2s', timeout: '5s', retries: 60, start_period: '5s' };
}

/**
 * The Compose file, as JSON (which Compose reads as YAML). The project name is the caller's. A service
 * Railway builds itself (the Voice UI, which runs only on the operator's domain) has no image here and
 * is left out: its own repository's CI builds and starts its image.
 */
export function composeFile(input: ComposeInput): Json {
  const variables = resolveVariables(input);
  const services: Json = {};
  for (const s of input.services) {
    if (s.image === null) continue;
    const image = input.images[s.image];
    const environment = variables.get(s.name) ?? {};
    const dependsOn: Json = {};
    // Postgres first; the kit after its migrator; each Voice app after its pre-deploy run.
    if (s.name !== 'postgres') dependsOn.postgres = { condition: 'service_healthy' };
    if (s.name === 'kit') dependsOn['kit-migrate'] = { condition: 'service_completed_successfully' };
    if (s.name === 'kit-cron') dependsOn.kit = { condition: 'service_healthy' };
    if (s.preDeploy) {
      const once = `${s.name}-predeploy`;
      services[once] = {
        image,
        network_mode: 'host',
        environment,
        working_dir: '/app',
        entrypoint: ['sh', '-c'],
        command: [s.preDeploy.join(' && ')],
        depends_on: { postgres: { condition: 'service_healthy' } },
        restart: 'no',
      };
      dependsOn[once] = { condition: 'service_completed_successfully' };
    }
    const check = healthcheck(s);
    services[s.name] = {
      image,
      network_mode: 'host',
      environment,
      ...(s.startCommand ? { entrypoint: [], command: s.startCommand } : {}),
      ...(Object.keys(dependsOn).length ? { depends_on: dependsOn } : {}),
      ...(check ? { healthcheck: check } : {}),
      // A run-once job stops when it is done; a cron service runs only when the check starts it.
      restart: s.cronSchedule || s.name === 'kit-migrate' ? 'no' : 'unless-stopped',
      ...(s.cronSchedule ? { profiles: ['cron'] } : {}),
    };
  }
  return { services };
}

/** `service.NAME` keys of every `'kept'` variable, which the deploy command or the check must give. */
export function keptNames(services: readonly PrototypeService[]): string[] {
  return services.flatMap((s) =>
    Object.entries(s.variables)
      .filter(([, spec]) => spec === 'kept')
      .map(([name]) => `${s.name}.${name}`),
  );
}

/** The kit's first admin in the check (the kit's own CI uses the same address). */
export const CHECK_ADMIN_EMAIL = 'admin@devresponse.local';

/** The values a real deploy would set in Railway, made for one check run: new secrets, the placeholders. */
export function checkValues(services: readonly PrototypeService[], root: string): Record<string, string> {
  const kept: Record<string, string> = Object.fromEntries(keptNames(services).map((key) => [key, '']));
  for (const secret of PROTOTYPE_SECRETS) kept[`${secret.service}.${secret.name}`] = makeSecret(secret.kind);
  const fake = placeholders(root);
  for (const name of VENDOR_KEYS) kept[`edge.${name}`] = fake[name] ?? '';
  kept[`kit-migrate.${SEED_ADMIN_EMAIL_VARIABLE}`] = CHECK_ADMIN_EMAIL;
  return kept;
}

/** The same values once Voice is connected to the kit, set as the deploy command's `connect` sets them. */
export function connectedValues(
  kept: Record<string, string>,
  organizationId: string,
  client: NonNullable<KitConnection['client']>,
  plansClient: KitConnection['plansClient'],
): Record<string, string> {
  return {
    ...kept,
    'kit.VOICE_OPERATOR_ORG_ID': organizationId,
    'edge.VOICE_OPERATOR_ORG_ID': organizationId,
    'edge.KIT_PLATFORM_CLIENT_ID': client.clientId,
    'edge.KIT_PLATFORM_CLIENT_SECRET': client.clientSecret,
    ...(plansClient === null
      ? {}
      : {
          'edge.KIT_PLANS_CLIENT_ID': plansClient.clientId,
          'edge.KIT_PLANS_CLIENT_SECRET': plansClient.clientSecret,
        }),
  };
}
