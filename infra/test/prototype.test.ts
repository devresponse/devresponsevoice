import { spawnSync } from 'node:child_process';
// The prototype (docs/deployment/railway-prototype.md): DevResponse Kit and Voice in one Railway
// project on one Postgres server. These tests hold its layout to the rules that keep it deployable
// and keep the design's two databases apart; CI's prototype job boots the same layout from its images
// (src/prototype-check.ts). Every key, password and secret in them is made up.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverEnv, ROLES } from '@devresponse/voice-core';
import { afterAll, describe, expect, it } from '@devresponse/voice-testing';
import { createRailwayContext, type ProjectDefinition, type ServiceNode } from 'railway/iac';
import program, { givenValues, sourcedServices, volumeConfigs } from '../railway/prototype.ts';
import {
  EMAIL_KEYS,
  HANDOFF_SECRET,
  HEALTHCHECK_SECONDS,
  hostProblem,
  imageRef,
  KIT_CONNECTION,
  KIT_PIN_FILE,
  KIT_REPOSITORY,
  PROTOTYPE_SECRETS,
  PROTOTYPE_TAGS,
  parseKitEmail,
  parseSite,
  prototypeServices,
  senderProblem,
  siteFrom,
  UI_BUILD,
  VENDOR_KEYS,
  WAIT_FOR_DATABASE_SCRIPT,
} from '../src/prototype.ts';
import {
  COMPOSE_PORTS,
  checkValues,
  composeFile,
  connectedValues,
  keptNames,
  resolveVariables,
} from '../src/prototype-compose.ts';
import {
  AFTER_CONNECT,
  BEFORE_CONNECT,
  cliVersion,
  Deployment,
  deploymentsFrom,
  dnsLines,
  domainFrom,
  FIRST_DEPLOYMENT_GRACE_MS,
  hostStatusFrom,
  hostsFrom,
  idFrom,
  isAtLeast,
  kitConnect,
  kitEmailSettings,
  MIN_RAILWAY_CLI,
  makeSecret,
  parseEnvFile,
  prototypeCommand,
  type RunResult,
  registerUiApp,
  SERVICES,
  secretsFile,
  sessionToken,
  settingsFile,
  stateFile,
  type Tools,
  uiStateFrom,
  voiceSettingsFrom,
} from '../src/prototype-deploy.ts';
import { childEnv, commandFor, installHint } from '../src/run-program.ts';
import { APP_SERVICES, PLATFORM_VARIABLES } from '../src/topology.ts';

const ROOT = new URL('../..', import.meta.url).pathname;
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');

const savedEnv = Object.fromEntries(
  [
    'PROTOTYPE_TEMPLATE',
    'PROTOTYPE_SOURCES',
    'PROTOTYPE_EMAIL',
    'PROTOTYPE_AUTH_HOST',
    'PROTOTYPE_UI_HOST',
    'PROTOTYPE_STORAGE_ORIGINS',
    'PROTOTYPE_VOLUMES',
  ].map((name) => [name, process.env[name]]),
);
afterAll(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

async function definition(
  template = false,
  sources?: string,
  email?: string,
  site?: { authHost: string; uiHost: string },
  storage?: string,
): Promise<Map<string, ServiceNode>> {
  if (template) process.env.PROTOTYPE_TEMPLATE = '1';
  else delete process.env.PROTOTYPE_TEMPLATE;
  if (sources === undefined) delete process.env.PROTOTYPE_SOURCES;
  else process.env.PROTOTYPE_SOURCES = sources;
  if (email === undefined) delete process.env.PROTOTYPE_EMAIL;
  else process.env.PROTOTYPE_EMAIL = email;
  if (site === undefined) {
    delete process.env.PROTOTYPE_AUTH_HOST;
    delete process.env.PROTOTYPE_UI_HOST;
  } else {
    process.env.PROTOTYPE_AUTH_HOST = site.authHost;
    process.env.PROTOTYPE_UI_HOST = site.uiHost;
  }
  if (storage === undefined) delete process.env.PROTOTYPE_STORAGE_ORIGINS;
  else process.env.PROTOTYPE_STORAGE_ORIGINS = storage;
  const def: ProjectDefinition = await program(
    createRailwayContext({ environmentName: 'production', projectName: 'voice-demo' }),
    (name, d) => ({ name, ...d }),
  );
  expect(def.name).toBe('voice-demo');
  const nodes = (def.resources ?? []).flat() as { type: string }[];
  return new Map(
    nodes.filter((n): n is ServiceNode => n.type === 'service').map((n) => [n.name, n] as [string, ServiceNode]),
  );
}

/** A variable's text, or `preserve` for a value kept in Railway. */
function text(node: ServiceNode | undefined, name: string): string {
  const value = node?.variables?.[name];
  if (!value) return '';
  if (value.type === 'preserve') return 'preserve';
  return value.type === 'literal' ? (value.value ?? '') : `(${value.type})`;
}

const allText = (node: ServiceNode | undefined): string =>
  Object.keys(node?.variables ?? {})
    .map((name) => `${name}=${text(node, name)}`)
    .join('\n');

const VOICE = ['edge', 'runner', 'parser'];
const KIT = ['kit', 'kit-migrate', 'kit-cron'];
/** The services as the definition file declares them, in order. */
const SERVICES_IN_ORDER = ['postgres', 'kit-migrate', 'kit', 'kit-cron', 'edge', 'runner', 'parser'];

describe('the Railway project', () => {
  it('runs one Postgres, the kit with its migrator and cron job, and the three Voice roles', async () => {
    const all = await definition();
    expect([...all.keys()]).toEqual(SERVICES_IN_ORDER);
    // Two copies of the edge and the runner, which overlap and drain as in production (4.4, 9.3).
    for (const [name, node] of all) {
      const app = ['edge', 'runner'].includes(name) ? APP_SERVICES.find((service) => service.name === name) : undefined;
      expect(node.deploy?.numReplicas).toBe(app ? 2 : 1);
      expect(node.deploy?.overlapSeconds).toBe(app?.overlapSeconds);
      expect(node.deploy?.drainingSeconds).toBe(app?.drainingSeconds);
    }
  });

  it('builds nothing: every service runs an image CI checked and published, and follows its tag', async () => {
    const all = await definition();
    for (const [name, node] of all) {
      expect({ name, type: node.source?.type, autoUpdates: node.source?.autoUpdates }).toEqual({
        name,
        type: 'image',
        autoUpdates: { type: 'patch' },
      });
      expect(Object.values(PROTOTYPE_TAGS).map((tag) => `ghcr.io/devresponse/devresponsevoice:${tag}`)).toContain(
        node.source?.image,
      );
      expect(node.build?.builder ?? null).toBeNull();
    }
    expect(all.get('edge')?.source?.image).toBe(imageRef('voice'));
    expect(all.get('postgres')?.source?.image).toBe(imageRef('postgres'));
    expect(all.get('kit')?.source?.image).toBe(imageRef('kit'));
    expect(all.get('kit-migrate')?.source?.image).toBe(imageRef('kitMigrate'));
  });

  it('gives only the services PROTOTYPE_SOURCES names their image, so the others deploy nothing yet', async () => {
    try {
      const none = await definition(false, '');
      for (const [name, node] of none) {
        expect({ name, source: node.source ?? null }).toEqual({ name, source: null });
        // Still everything else: the variables, the health checks, the volume.
        expect(Object.keys(node.variables ?? {}).length).toBeGreaterThan(0);
      }
      // A schedule without an image reads as a function on Railway: it comes with the image.
      expect(none.get('kit-cron')?.deploy?.cronSchedule).toBeUndefined();
      expect(none.get('kit')?.deploy?.healthcheckPath).toBe('/api/health/started');

      const some = await definition(false, 'postgres, kit-cron');
      expect([...some].filter(([, node]) => node.source).map(([name]) => name)).toEqual(['postgres', 'kit-cron']);
      expect(some.get('kit-cron')?.deploy?.cronSchedule).toBe('0 8 * * *');
      await expect(definition(false, 'postgres,nope')).rejects.toThrow(/no service called nope/);
    } finally {
      delete process.env.PROTOTYPE_SOURCES;
    }
    expect(sourcedServices(undefined, ['a'])).toBeNull();
    expect([...(sourcedServices('', ['a']) ?? [])]).toEqual([]);
  });

  it('keeps the database on a volume, without archiving (no bucket in the prototype)', async () => {
    const pg = (await definition()).get('postgres');
    const attached = Object.values(
      (pg as { volumeAttachments?: Record<string, { mountPath?: string }> }).volumeAttachments ?? {},
    );
    expect(attached.map((a) => a.mountPath)).toEqual(['/var/lib/postgresql']);
    expect(text(pg, 'VOICE_BACKUPS')).toBe('off');
    for (const name of ['POSTGRES_PASSWORD', 'VOICE_DB_PASSWORD', 'KIT_DB_PASSWORD'])
      expect(text(pg, name)).toBe('preserve');
    expect(pg?.deploy?.restartPolicyType).toBe('ALWAYS');
  });

  it("declares the database's volume with the size and region Railway gave it, once the deploy passes them", async () => {
    // Railway's CLI plans a volume declared without them as one whose region is to change: a destructive
    // change, which it won't apply with --yes alone. The deploy reads them from Railway (PROTOTYPE_VOLUMES).
    const volumeConfig = async () => {
      const pg = (await definition()).get('postgres') as {
        volumeAttachments?: Record<string, { volume?: string; volumeConfig?: unknown }>;
      };
      return Object.values(pg.volumeAttachments ?? {}).map((a) => [a.volume, a.volumeConfig]);
    };
    delete process.env.PROTOTYPE_VOLUMES;
    // A new project: Railway makes the volume with its own size, in the region it picks.
    expect(await volumeConfig()).toEqual([['volume.postgres-data', {}]]);
    try {
      process.env.PROTOTYPE_VOLUMES = JSON.stringify({ 'postgres-data': { sizeMB: 5000, region: 'us-west2' } });
      expect(await volumeConfig()).toEqual([['volume.postgres-data', { sizeMB: 5000, region: 'us-west2' }]]);
      // A volume Railway doesn't have yet is declared without them.
      process.env.PROTOTYPE_VOLUMES = JSON.stringify({ 'other-data': { sizeMB: 100 } });
      expect(await volumeConfig()).toEqual([['volume.postgres-data', {}]]);
    } finally {
      delete process.env.PROTOTYPE_VOLUMES;
    }
    expect(volumeConfigs('')).toEqual(new Map());
    expect(volumeConfigs('{"postgres-data":{"region":"us-east4-eqdc4a"}}')).toEqual(
      new Map([['postgres-data', { region: 'us-east4-eqdc4a' }]]),
    );
    expect(() => volumeConfigs('[1]')).toThrow(/JSON object/);
    expect(() => volumeConfigs('{"postgres-data":{"sizeMB":"big"}}')).toThrow(/postgres-data/);
  });

  it('migrates before Voice starts, and waits for the kit to be migrated and ready', async () => {
    const all = await definition();
    for (const name of ['edge', 'runner']) {
      expect(all.get(name)?.deploy?.preDeployCommand).toEqual(['sh infra/railway/migrate.sh']);
    }
    for (const name of VOICE) expect(all.get(name)?.deploy?.healthcheckPath).toBe('/healthz');
    expect(all.get('kit')?.deploy?.healthcheckPath).toBe('/api/health/started');
    expect(all.get('kit-migrate')?.deploy?.startCommand).toBe(
      'sh -c "pnpm db:auth:migrate && pnpm db:app:migrate && pnpm db:seed"',
    );
    expect(all.get('kit-migrate')?.deploy?.restartPolicyType).toBe('ON_FAILURE');
    expect(all.get('kit-migrate')?.deploy?.preDeployCommand).toEqual([`node -e "${WAIT_FOR_DATABASE_SCRIPT}"`]);
    for (const node of all.values()) {
      if (node.deploy?.healthcheckPath) expect(node.deploy.healthcheckTimeout).toBe(HEALTHCHECK_SECONDS);
    }
    expect(all.get('kit-cron')?.deploy?.cronSchedule).toBe('0 8 * * *');
  });

  it('declares no domain: the deploy command asks Railway for the kit and the edge only', async () => {
    for (const node of (await definition()).values()) {
      expect(Object.keys(node.networking?.customDomains ?? {})).toEqual([]);
      expect(Object.keys(node.networking?.tcpProxies ?? {})).toEqual([]);
    }
    const services = prototypeServices(await discoverEnv());
    expect(services.filter((s) => s.public).map((s) => s.name)).toEqual(['kit', 'edge']);
  });

  it("names every variable a Voice role's packages declare, so an apply never deletes one set in Railway", async () => {
    const declared = await discoverEnv();
    const all = await definition();
    for (const role of ROLES.filter((r) => r === 'edge' || r === 'runner')) {
      const names = declared
        .filter((d) => d.declaration.roles.includes(role))
        .flatMap((d) => Object.keys(d.declaration.vars));
      const missing = [...new Set([...names, ...PLATFORM_VARIABLES])].filter(
        (n) => !(n in (all.get(role)?.variables ?? {})),
      );
      expect({ role, missing }).toEqual({ role, missing: [] });
    }
  });
});

describe("the kit's email", () => {
  // The kit's mail settings. The email module's own settings (EMAIL_INBOUND_SECRET, EMAIL_SENDING_DOMAINS)
  // share the prefix but are Voice's, declared by modules/email/service and never read by the kit.
  const VOICE_EMAIL = new Set(['EMAIL_INBOUND_SECRET', 'EMAIL_SENDING_DOMAINS']);
  const isEmail = (name: string) => /^(EMAIL_|RESEND_|MAILGUN_)/.test(name) && !VOICE_EMAIL.has(name);
  // Voice's Resend adapter reads its own RESEND_* on the edge and the runner, which name them, unset.
  const onService = (name: string, node: { variables?: Record<string, unknown> | null }) =>
    Object.keys(node.variables ?? {}).filter(
      (variable) => isEmail(variable) && !(name !== 'kit' && VOICE_FILE_SETTINGS.includes(variable)),
    );

  it('is off without a provider: no service has an email variable, which the kit would refuse empty', async () => {
    for (const [name, node] of await definition()) {
      expect({ name, email: onService(name, node) }).toEqual({ name, email: [] });
    }
  });

  it('gives the kit its provider and sender as written and keeps the key in Railway, on the kit only', async () => {
    const from = 'DevResponse <no-reply@devresponse.com>';
    const resend = await definition(false, undefined, JSON.stringify({ provider: 'resend', from }));
    const kit = resend.get('kit');
    expect([text(kit, 'EMAIL_PROVIDER'), text(kit, 'EMAIL_FROM'), text(kit, 'RESEND_API_KEY')]).toEqual([
      'resend',
      from,
      'preserve',
    ]);
    expect(
      Object.keys(kit?.variables ?? {})
        .filter(isEmail)
        .sort(),
    ).toEqual(['EMAIL_FROM', 'EMAIL_PROVIDER', 'RESEND_API_KEY']);
    for (const [name, node] of resend) {
      if (name !== 'kit') expect({ name, email: onService(name, node) }).toEqual({ name, email: [] });
    }
    const mailgun = await definition(
      false,
      undefined,
      JSON.stringify({
        provider: 'mailgun',
        from: 'no-reply@mg.devresponse.com',
        mailgunDomain: 'mg.devresponse.com',
        mailgunBaseUrl: 'https://api.eu.mailgun.net',
      }),
    );
    const kitMailgun = mailgun.get('kit');
    expect(
      Object.fromEntries(
        Object.keys(kitMailgun?.variables ?? {})
          .filter(isEmail)
          .sort()
          .map((n) => [n, text(kitMailgun, n)]),
      ),
    ).toEqual({
      EMAIL_FROM: 'no-reply@mg.devresponse.com',
      EMAIL_PROVIDER: 'mailgun',
      MAILGUN_API_KEY: 'preserve',
      MAILGUN_BASE_URL: 'https://api.eu.mailgun.net',
      MAILGUN_DOMAIN: 'mg.devresponse.com',
    });
  });

  it("is left out of a template, whose deployer adds it, and refuses a provider the kit doesn't have", async () => {
    const template = await definition(
      true,
      undefined,
      JSON.stringify({ provider: 'resend', from: 'a@devresponse.com' }),
    );
    expect(Object.keys(template.get('kit')?.variables ?? {}).filter(isEmail)).toEqual([]);
    expect(() => parseKitEmail('{"provider":"smtp","from":"a@devresponse.com"}')).toThrow(/smtp/);
    expect(() => parseKitEmail('{"provider":"resend","from":""}')).toThrow(/sender/);
    expect(parseKitEmail('')).toBeNull();
    expect(parseKitEmail(undefined)).toBeNull();
  });

  it("refuses the senders the kit refuses, with the kit's own rule", () => {
    for (const good of [
      'no-reply@devresponse.com',
      'DevResponse <no-reply@devresponse.com>',
      '"DevResponse, Inc." <no-reply@mg.devresponse.com>',
      'onboarding@resend.dev',
    ]) {
      expect({ good, problem: senderProblem(good) }).toEqual({ good, problem: null });
    }
    for (const [bad, why] of [
      ['no-reply@localhost', /reserved/],
      ['no-reply@example.com', /reserved/],
      ['a@mail.example.org', /reserved/],
      ['a@prototype.test', /reserved/],
      ['a@mailhost', /public domain/],
      ['a@10.0.0.1', /public domain/],
      ['devresponse.com', /sender address/],
      ['a@b@devresponse.com', /sender address/],
    ] as const) {
      expect(`${bad}: ${senderProblem(bad)}`).toMatch(why);
    }
  });

  it('reads the settings: no provider is no email, and says what the kit would refuse', () => {
    // Each problem by the words it starts with.
    const heads = (settings: Record<string, string>, secrets: Record<string, string> = {}) =>
      kitEmailSettings(settings, secrets).problems.map((problem) => problem.split(' ').slice(0, 3).join(' '));
    expect(kitEmailSettings({}, {})).toEqual({ email: null, problems: [] });
    expect(kitEmailSettings({ EMAIL_PROVIDER: '', EMAIL_FROM: 'x' }, {})).toEqual({ email: null, problems: [] });
    expect(kitEmailSettings({ ...RESEND, EMAIL_PROVIDER: 'Resend' }, { RESEND_API_KEY: RESEND_KEY })).toEqual({
      email: { provider: 'resend', from: RESEND.EMAIL_FROM },
      problems: [],
    });
    expect(kitEmailSettings({ EMAIL_PROVIDER: 'smtp' }, {}).problems).toEqual([
      'EMAIL_PROVIDER=smtp: resend or mailgun, or empty for no email',
    ]);
    expect(heads({ EMAIL_PROVIDER: 'resend', EMAIL_FROM: 'a@example.com' })).toEqual([
      'EMAIL_FROM must be',
      'RESEND_API_KEY is empty',
    ]);
    expect(kitEmailSettings({ EMAIL_PROVIDER: 'resend', EMAIL_FROM: 'a@example.com' }, {}).problems[0]).toMatch(
      /example\.com is reserved/,
    );
    expect(heads({ EMAIL_PROVIDER: 'resend' }, { RESEND_API_KEY: RESEND_KEY })).toEqual(['EMAIL_FROM is empty:']);
    const mailgun = { EMAIL_PROVIDER: 'mailgun', EMAIL_FROM: 'no-reply@mg.devresponse.com' };
    expect(heads(mailgun, { MAILGUN_API_KEY: 'k' })).toEqual(['MAILGUN_DOMAIN is empty:']);
    expect(
      heads(
        { ...mailgun, MAILGUN_DOMAIN: 'mg.devresponse.com', MAILGUN_BASE_URL: 'http://api.eu.mailgun.net' },
        { MAILGUN_API_KEY: 'k' },
      ),
    ).toEqual(['MAILGUN_BASE_URL must be']);
    expect(
      kitEmailSettings(
        { ...mailgun, MAILGUN_DOMAIN: 'mg.devresponse.com', MAILGUN_BASE_URL: 'https://api.eu.mailgun.net/' },
        { MAILGUN_API_KEY: 'k' },
      ),
    ).toEqual({
      email: {
        provider: 'mailgun',
        from: mailgun.EMAIL_FROM,
        mailgunDomain: 'mg.devresponse.com',
        mailgunBaseUrl: 'https://api.eu.mailgun.net',
      },
      problems: [],
    });
  });

  it('reads a quoted value as dotenv files do, so a sender with a name may be written in quotes', () => {
    expect(
      parseEnvFile('EMAIL_FROM="DevResponse <no-reply@devresponse.com>"\nA=\'b\'\nC="d\nJ={"kty":"OKP"}\nE=""\n'),
    ).toEqual({ EMAIL_FROM: 'DevResponse <no-reply@devresponse.com>', A: 'b', C: '"d', J: '{"kty":"OKP"}', E: '' });
  });
});

// A dev deployment's hosts (Yuri, 11 December 2026); production's are auth.devresponse.com and
// voice.devresponse.com.
const AUTH_HOST = 'dev-auth.devresponse.com';
const UI_HOST = 'dev-voice.devresponse.com';
const DOMAIN = 'devresponse.com';
const SITE = { authHost: AUTH_HOST, uiHost: UI_HOST, domain: DOMAIN };
/** The hosts as the settings file names them. */
const HOSTS = { AUTH_HOST, UI_HOST };

describe('the Voice UI on hosts of your own (PROTOTYPE_AUTH_HOST, PROTOTYPE_UI_HOST)', () => {
  it('has no UI without hosts, and leaves the kit on the domain Railway generates', async () => {
    const all = await definition();
    expect(all.has('voice-ui')).toBe(false);
    for (const name of ['COOKIE_DOMAIN', 'SSO_ALLOWED_ORIGIN_SUFFIXES', HANDOFF_SECRET.name]) {
      expect(text(all.get('kit'), name)).toBe('');
    }
    // biome-ignore lint/suspicious/noTemplateCurlyInString: Railway's reference syntax, resolved by Railway
    expect(text(all.get('kit'), 'BETTER_AUTH_URL')).toBe('https://${{RAILWAY_PUBLIC_DOMAIN}}');
    expect(text(all.get('edge'), 'VOICE_UI_ORIGIN')).toBe('preserve');
  });

  it("adds the UI as the kit's Option C side app, which Railway builds from the apps repository", async () => {
    const all = await definition(false, undefined, undefined, SITE);
    expect([...all.keys()]).toEqual([...SERVICES_IN_ORDER, 'voice-ui']);
    const ui = all.get('voice-ui');
    expect(ui?.source).toEqual({ type: 'github', repo: 'devresponse/devresponseapps', branch: 'main' });
    expect(ui?.build).toEqual({
      builder: 'DOCKERFILE',
      dockerfilePath: 'app-voice/Dockerfile',
      watchPatterns: UI_BUILD.watchPatterns,
    });
    expect(ui?.deploy?.healthcheckPath).toBe('/api/health/started');
    expect(ui?.deploy?.numReplicas).toBe(1);
    // kit docs/integration-satellite-apps.md §5.2: the kit's database, schema and secret, its own
    // origin, the cookie on the domain both hosts are under, its origin and the kit's as trusted, and
    // the kit as the issuer of its handoffs.
    expect(Object.fromEntries(Object.keys(ui?.variables ?? {}).map((name) => [name, text(ui, name)]))).toEqual({
      PORT: '3000',
      RAILWAY_DOCKERFILE_PATH: 'app-voice/Dockerfile',
      DATABASE_URL: text(all.get('kit'), 'DATABASE_URL'),
      DB_SCHEMA: 'auth',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: Railway's reference syntax, resolved by Railway
      BETTER_AUTH_SECRET: '${{kit.BETTER_AUTH_SECRET}}',
      BETTER_AUTH_URL: `https://${UI_HOST}`,
      NEXT_PUBLIC_APP_URL: `https://${UI_HOST}`,
      NEXT_PUBLIC_PRODUCTION_HOST: UI_HOST,
      NEXT_PUBLIC_APP_NAME: 'DevResponse Voice',
      COOKIE_DOMAIN: `.${DOMAIN}`,
      ADMIN_TRUSTED_ORIGINS: `https://${UI_HOST},https://${AUTH_HOST}`,
      SSO_HANDOFF_ISSUER: `https://${AUTH_HOST}`,
      SSO_HANDOFF_AUDIENCE_PREFIX: 'devresponse-app',
      SSO_HANDOFF_APPLICATION_ID: 'voice',
      CLIENT_IP_SOURCE: 'x-real-ip',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: Railway's reference syntax, resolved by Railway
      VOICE_PUBLIC_ORIGIN: 'https://${{edge.RAILWAY_PUBLIC_DOMAIN}}',
    });
    // The UI is on the kit's side of the two databases.
    expect(allText(ui)).not.toMatch(/VOICE_DB_PASSWORD|:5432\/voice\b|voice:\$\{\{/);
  });

  it('moves the kit to its host, with the cookie, the app catalog and the handoff key the UI needs', async () => {
    const all = await definition(false, undefined, undefined, SITE);
    const kit = all.get('kit');
    for (const name of ['BETTER_AUTH_URL', 'SSO_HANDOFF_ISSUER', 'NEXT_PUBLIC_APP_URL']) {
      expect({ name, value: text(kit, name) }).toEqual({ name, value: `https://${AUTH_HOST}` });
    }
    expect(text(kit, 'COOKIE_DOMAIN')).toBe(`.${DOMAIN}`);
    // The app catalog takes the UI's host alone (or a host under it), no other host of the domain.
    expect(text(kit, 'SSO_ALLOWED_ORIGIN_SUFFIXES')).toBe(UI_HOST);
    expect(text(kit, HANDOFF_SECRET.name)).toBe('preserve');
    expect(text(all.get('kit-migrate'), 'BETTER_AUTH_URL')).toBe(`https://${AUTH_HOST}`);
    // Voice checks the kit's tokens against KIT_URL, their `iss`, and lets the UI's origin through CORS.
    for (const role of ['edge', 'runner']) {
      expect(text(all.get(role), 'KIT_URL')).toBe(`https://${AUTH_HOST}`);
      expect(text(all.get(role), 'VOICE_UI_ORIGIN')).toBe(`https://${UI_HOST}`);
    }
    // The kit's cron reaches it on Railway's domain, which needs no DNS.
    // biome-ignore lint/suspicious/noTemplateCurlyInString: Railway's reference syntax, resolved by Railway
    expect(text(all.get('kit-cron'), 'KIT_URL')).toBe('https://${{kit.RAILWAY_PUBLIC_DOMAIN}}');
  });

  it('gives the UI its source only when PROTOTYPE_SOURCES names it, and its build settings with it', async () => {
    const without = await definition(false, SERVICES.join(','), undefined, SITE);
    expect(without.get('voice-ui')?.source).toBeUndefined();
    expect(without.get('voice-ui')?.build).toBeUndefined();
    expect(without.get('voice-ui')?.deploy?.healthcheckPath).toBe('/api/health/started');
    const withIt = await definition(false, `${SERVICES.join(',')},voice-ui`, undefined, SITE);
    expect(withIt.get('voice-ui')?.source?.type).toBe('github');
    // Without hosts there is no UI to name.
    await expect(definition(false, 'postgres,voice-ui')).rejects.toThrow(/no service called voice-ui/);
  });

  it('keeps the rules on secrets and references with hosts too', async () => {
    const all = await definition(false, undefined, undefined, SITE);
    for (const [service, node] of all) {
      for (const [name, value] of Object.entries(node.variables ?? {})) {
        if (!/PASSWORD|SECRET|_KEYS?$|TOKEN|PRIVATE/.test(name)) continue;
        const ok = value.type === 'preserve' || /^\$\{\{[\w-]+\.[A-Z0-9_]+\}\}$/.test(text(node, name));
        expect({ service, name, ok }).toEqual({ service, name, ok: true });
      }
    }
    const services = prototypeServices(await discoverEnv(), { site: SITE });
    const byName = new Map(services.map((s) => [s.name, s]));
    for (const s of services) {
      for (const spec of Object.values(s.variables)) {
        if (spec === 'kept') continue;
        for (const [, other, name] of spec.literal.matchAll(/\$\{\{([\w-]+)\.([A-Z0-9_]+)\}\}/g)) {
          const target = byName.get(other ?? '')?.variables[name ?? ''];
          if (target === undefined || target === 'kept') continue;
          expect({ from: s.name, to: `${other}.${name}`, nested: target.literal.includes('${{') }).toEqual({
            from: s.name,
            to: `${other}.${name}`,
            nested: false,
          });
        }
      }
    }
    // Compose boots what CI built: the UI is its own repository's to build, so it is left out.
    const kept = Object.fromEntries(keptNames(services).map((key) => [key, `v-${key}`]));
    const compose = composeFile({
      services,
      images: { voice: 'voice:bun', postgres: 'pg', kit: 'kit', kitMigrate: 'kit-migrate' },
      kept,
    }) as { services: Record<string, unknown> };
    expect(Object.keys(compose.services)).not.toContain('voice-ui');
  });

  it("is never in a template, whose deployer has no hosts of the prototype's", async () => {
    const template = await definition(true, undefined, undefined, SITE);
    expect(template.has('voice-ui')).toBe(false);
    expect(text(template.get('kit'), 'COOKIE_DOMAIN')).toBe('');
  });

  it('refuses a host that is not under a domain the operator owns and can point at Railway', () => {
    for (const good of [
      AUTH_HOST,
      UI_HOST,
      'auth.devresponse.com',
      'kit.proto.devresponse.ca',
      'a.xn--80ak6aa92e.com',
    ]) {
      expect({ good, problem: hostProblem(good) }).toEqual({ good, problem: null });
    }
    for (const [bad, why] of [
      ['https://dev-auth.devresponse.com', /host name in lower case under a domain of yours/],
      ['Dev-Auth.devresponse.com', /lower case/],
      ['dev-auth.devresponse.com.', /lower case/],
      // A host directly under a top-level domain: no cookie may cover `.com`.
      ['devresponse.com', /host name in lower case under a domain of yours/],
      ['localhost', /lower case/],
      ['auth.example.com', /is under example\.com, which is reserved/],
      ['auth.voice.test', /reserved/],
      ['my-app.up.railway.app', /is under railway\.app, which the host shares/],
      ['demo.vercel.app', /vercel\.app/],
    ] as const) {
      expect(`${bad}: ${hostProblem(bad)}`).toMatch(why);
    }
  });

  it('takes both hosts or neither, directly under one domain, which the cookie covers', () => {
    expect(siteFrom(undefined, undefined)).toEqual({ site: null, problems: [] });
    expect(siteFrom(' ', '')).toEqual({ site: null, problems: [] });
    expect(siteFrom(` ${AUTH_HOST} `, UI_HOST)).toEqual({ site: SITE, problems: [] });
    // Production's hosts are under the same domain as dev's.
    expect(siteFrom('auth.devresponse.com', 'voice.devresponse.com').site).toEqual({
      authHost: 'auth.devresponse.com',
      uiHost: 'voice.devresponse.com',
      domain: DOMAIN,
    });
    expect(siteFrom(AUTH_HOST, '').problems).toEqual([
      'UI_HOST is empty, but AUTH_HOST is set: give both hosts, or neither',
    ]);
    expect(siteFrom(undefined, UI_HOST).problems).toEqual([
      'AUTH_HOST is empty, but UI_HOST is set: give both hosts, or neither',
    ]);
    expect(siteFrom(AUTH_HOST, AUTH_HOST).problems).toEqual(['AUTH_HOST and UI_HOST must be two hosts, not one']);
    for (const [kit, ui] of [
      [AUTH_HOST, 'dev-voice.devresponse.ca'],
      ['auth.devresponse.com', 'voice.auth.devresponse.com'],
    ] as const) {
      expect(siteFrom(kit, ui).problems.join('')).toContain('must be directly under the same domain');
    }
    expect(siteFrom('auth.example.com', 'x.up.railway.app').problems).toEqual([
      'AUTH_HOST auth.example.com is under example.com, which is reserved for local, test or documentation use: give a host of a domain you own and can add DNS records to',
      'UI_HOST x.up.railway.app is under railway.app, which the host shares with all its customers (no cookie may cover it): give a host of a domain you own',
    ]);
    // The definition file names its own settings.
    expect(parseSite('', '')).toBeNull();
    expect(parseSite(undefined, undefined)).toBeNull();
    expect(parseSite(AUTH_HOST, UI_HOST)).toEqual(SITE);
    expect(() => parseSite('x.up.railway.app', UI_HOST)).toThrow(/^PROTOTYPE_AUTH_HOST x\.up\.railway\.app is under/);
    expect(() => parseSite(AUTH_HOST, undefined)).toThrow(/PROTOTYPE_UI_HOST is empty/);
  });
});

/** Voice's own settings the deploy command's files may give (the guide, "Voice's storage, email and alerts"). */
const VOICE_FILE_SETTINGS = [
  'R2_ACCOUNT_ID',
  'R2_BUCKET',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'R2_DELETION_LOG_BUCKET',
  'R2_DELETION_LOG_ACCESS_KEY_ID',
  'R2_DELETION_LOG_SECRET_ACCESS_KEY',
  'RESEND_FROM',
  'RESEND_API_KEY',
  'SES_FROM',
  'SES_REGION',
  'SES_CONFIGURATION_SET',
  'SES_ACCESS_KEY_ID',
  'SES_SECRET_ACCESS_KEY',
  'POSTMARK_FROM',
  'POSTMARK_MESSAGE_STREAM',
  'POSTMARK_SERVER_TOKEN',
  'ANTHROPIC_TEXT_MODEL',
  'ANTHROPIC_API_KEY',
  'OBSERVABILITY_PAGE_EMAILS',
  'OBSERVABILITY_DIGEST_EMAILS',
  'STRIPE_TAX',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'AUTHORIZENET_MODE',
  'AUTHORIZENET_CURRENCY',
  'BILLING_TAX_RATES',
  'AUTHORIZENET_API_LOGIN_ID',
  'AUTHORIZENET_TRANSACTION_KEY',
  'AUTHORIZENET_SIGNATURE_KEY',
  'VOICE_PRODUCT_ORG_IDS',
  'BILLING_UNIT_COSTS',
];
/** An R2 account ID in the form Cloudflare gives one (32 hexadecimal characters): made up. */
const R2_ACCOUNT = '0123456789abcdef0123456789abcdef';
const R2_ORIGIN = `https://${R2_ACCOUNT}.r2.cloudflarestorage.com`;

describe("Voice's own settings in the Railway project: storage, email, alerts and the trunk", () => {
  it('keeps each one on the edge, as the vendor keys are, and has the runner read it from there', async () => {
    const all = await definition();
    for (const name of [...VOICE_FILE_SETTINGS, 'VOICE_PLATFORM_TRUNK_NAME']) {
      expect({ name, edge: text(all.get('edge'), name), runner: text(all.get('runner'), name) }).toEqual({
        name,
        edge: 'preserve',
        runner: `\${{edge.${name}}}`,
      });
    }
    // The parser holds no storage, email or model key (7.7).
    for (const name of VOICE_FILE_SETTINGS) expect(text(all.get('parser'), name)).toBe('');
  });

  it("gives the Voice UI the storage's origin, which its pages upload to and play from, only with storage", async () => {
    const withStorage = await definition(false, undefined, undefined, SITE, R2_ORIGIN);
    expect(text(withStorage.get('voice-ui'), 'VOICE_STORAGE_ORIGINS')).toBe(R2_ORIGIN);
    const without = await definition(false, undefined, undefined, SITE);
    expect(text(without.get('voice-ui'), 'VOICE_STORAGE_ORIGINS')).toBe('');
    // A template has no UI, and so no storage origin.
    expect((await definition(true, undefined, undefined, SITE, R2_ORIGIN)).has('voice-ui')).toBe(false);
    // The UI takes exact https origins only (app-voice env.ts): no path, wildcard or plain http.
    for (const bad of [
      `${R2_ORIGIN}/voice-files`,
      'https://*.r2.cloudflarestorage.com',
      `http://${R2_ACCOUNT}.r2.dev`,
    ]) {
      await expect(definition(false, undefined, undefined, SITE, bad)).rejects.toThrow(/PROTOTYPE_STORAGE_ORIGINS/);
    }
  });
});

describe('two databases on one server (AGENTS.md "Two databases"; design 6.4, NF-15)', () => {
  it("never gives Voice the kit's database, nor the kit Voice's", async () => {
    const all = await definition();
    for (const name of VOICE) {
      expect(allText(all.get(name))).not.toMatch(/KIT_DB_PASSWORD|\/kit\b|kit:\$\{\{/);
    }
    for (const name of KIT) {
      expect(allText(all.get(name))).not.toMatch(/VOICE_DB_PASSWORD|(?<!\/mcp)\/voice\b|voice:\$\{\{/);
    }
    expect(text(all.get('edge'), 'DATABASE_URL')).toMatch(/^postgresql:\/\/voice:.*:5432\/voice$/);
    expect(text(all.get('kit'), 'DATABASE_URL')).toMatch(/^postgresql:\/\/kit:.*:5432\/kit$/);
  });

  it('gives the parser no database URL, no storage or model keys (7.7)', async () => {
    const names = Object.keys((await definition()).get('parser')?.variables ?? {});
    expect(names.sort()).toEqual(['NODE_ENV', 'PORT', 'ROLE']);
  });

  it("makes the kit's database only when asked, with a login of its own that nobody else may use", () => {
    const script = read('infra/postgres/initdb/20-kit.sh');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion
    expect(script).toContain('if [ -n "${KIT_DB_PASSWORD:-}" ]; then');
    expect(script).toContain('CREATE DATABASE kit OWNER kit;');
    expect(script).toContain('REVOKE ALL ON DATABASE kit FROM PUBLIC;');
    expect(script).toContain('GRANT CONNECT, TEMPORARY ON DATABASE kit TO kit;');
    for (const extension of ['vector', 'pg_trgm', 'pgcrypto']) {
      expect(script).toContain(`CREATE EXTENSION IF NOT EXISTS ${extension} WITH SCHEMA public;`);
    }
    // Never `exit`: a script the entrypoint sources would end the entrypoint with it.
    expect(script).not.toMatch(/^\s*exit\b/m);
    expect((statSync(join(ROOT, 'infra/postgres/initdb/20-kit.sh')).mode & 0o111) !== 0).toBe(true);
    expect(read('infra/postgres/Dockerfile')).toContain('COPY infra/postgres/initdb/ /docker-entrypoint-initdb.d/');
  });
});

describe('secrets', () => {
  it('holds none: each is kept in Railway on the one service that holds it, and read elsewhere by reference', async () => {
    const all = await definition();
    for (const [service, node] of all) {
      for (const [name, value] of Object.entries(node.variables ?? {})) {
        if (!/PASSWORD|SECRET|_KEYS?$|TOKEN|PRIVATE/.test(name)) continue;
        const ok = value.type === 'preserve' || /^\$\{\{[\w-]+\.[A-Z0-9_]+\}\}$/.test(text(node, name));
        expect({ service, name, ok }).toEqual({ service, name, ok: true });
      }
    }
    for (const secret of PROTOTYPE_SECRETS) expect(text(all.get(secret.service), secret.name)).toBe('preserve');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: Railway's reference syntax, resolved by Railway
    expect(text(all.get('runner'), 'CALL_TOKEN_KEYS')).toBe('${{edge.CALL_TOKEN_KEYS}}');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: Railway's reference syntax, resolved by Railway
    expect(text(all.get('kit-migrate'), 'BETTER_AUTH_SECRET')).toBe('${{kit.BETTER_AUTH_SECRET}}');
  });

  it('never points a reference at another reference, which Railway may not resolve', async () => {
    const services = prototypeServices(await discoverEnv());
    const byName = new Map(services.map((s) => [s.name, s]));
    for (const s of services) {
      for (const spec of Object.values(s.variables)) {
        if (spec === 'kept') continue;
        for (const [, other, name] of spec.literal.matchAll(/\$\{\{([\w-]+)\.([A-Z0-9_]+)\}\}/g)) {
          const target = byName.get(other ?? '')?.variables[name ?? ''];
          if (target === undefined || target === 'kept') continue;
          expect({ from: s.name, to: `${other}.${name}`, nested: target.literal.includes('${{') }).toEqual({
            from: s.name,
            to: `${other}.${name}`,
            nested: false,
          });
        }
      }
    }
  });

  it('writes each secret as a template function in a template project, where Railway has one', async () => {
    const all = await definition(true);
    for (const secret of PROTOTYPE_SECRETS) {
      const value = text(all.get(secret.service), secret.name);
      expect({ name: secret.name, value }).toEqual({ name: secret.name, value: secret.templateValue ?? 'preserve' });
    }
    // The shapes the services check: a key ring entry, 32 bytes in base64.
    const sample = (template: string) =>
      template.replace(/\$\{\{secret\((\d+), "[^"]+"\)\}\}/g, (_, n) => 'A'.repeat(Number(n)));
    const byName = new Map(PROTOTYPE_SECRETS.map((s) => [s.name, s.templateValue ?? '']));
    expect(sample(byName.get('CALL_TOKEN_KEYS') ?? '')).toMatch(/^[\w-]{1,64}:[A-Za-z0-9+/_-]{43,512}={0,2}$/);
    expect(sample(byName.get('CREDENTIALS_LOCAL_KEY') ?? '')).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    expect(byName.get('API_JWT_PRIVATE_KEY')).toBe('');
  });

  it('makes values in the forms the kit and Voice check', () => {
    expect(makeSecret('key-ring')).toMatch(/^proto:[A-Za-z0-9+/]{43}=$/);
    expect(makeSecret('base64-32')).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    expect(makeSecret('password')).toMatch(/^[\w-]{40}$/);
    expect(makeSecret('password')).not.toBe(makeSecret('password'));
    const jwk = JSON.parse(makeSecret('ed25519-jwk')) as Record<string, string>;
    expect(jwk.kty).toBe('OKP');
    expect(jwk.crv).toBe('Ed25519');
    expect(typeof jwk.d).toBe('string');
  });
});

describe('everything the edge and the runner need to start', () => {
  it('gets a value in the prototype, so a new required variable fails here before it fails a deploy', async () => {
    // apps/server/check-env.json names every variable the roles need to start (toolchain/ci/src/env.ts).
    const required = Object.keys(JSON.parse(read('apps/server/check-env.json')) as Record<string, string>);
    const services = prototypeServices(await discoverEnv());
    const resolved = resolveVariables({
      services,
      images: { voice: 'v', postgres: 'p', kit: 'k', kitMigrate: 'm' },
      kept: checkValues(services, ROOT),
    });
    for (const role of ['edge', 'runner']) {
      const values = resolved.get(role) ?? {};
      const missing = required.filter((name) => !values[name]);
      expect({ role, missing }).toEqual({ role, missing: [] });
    }
  });

  it('sets every vendor key the deploy command owns on the edge, read by the runner by reference', async () => {
    const all = await definition();
    for (const name of VENDOR_KEYS) {
      expect(text(all.get('edge'), name)).toBe('preserve');
      expect(text(all.get('runner'), name)).toBe(`\${{edge.${name}}}`);
    }
  });
});

describe('the kit connection in the check', () => {
  it('gives the kit, the edge and the runner every variable of the connection', async () => {
    const services = prototypeServices(await discoverEnv());
    const variables = (kept: Record<string, string>) =>
      resolveVariables({ services, images: { voice: 'v', postgres: 'p', kit: 'k', kitMigrate: 'm' }, kept });
    const kept = checkValues(services, ROOT);
    // Unset until then, as on Railway: the edge starts with its connectors off.
    for (const name of KIT_CONNECTION) expect(variables(kept).get('edge')?.[name]).toBeUndefined();

    const client = { clientId: 'client-1', clientSecret: 'secret-1' };
    const plans = { clientId: 'client-2', clientSecret: 'secret-2' };
    const connected = variables(connectedValues(kept, 'org-1', client, plans));
    expect(connected.get('kit')?.VOICE_OPERATOR_ORG_ID).toBe('org-1');
    for (const role of ['edge', 'runner']) {
      expect(connected.get(role)).toMatchObject({
        VOICE_OPERATOR_ORG_ID: 'org-1',
        KIT_PLATFORM_CLIENT_ID: 'client-1',
        KIT_PLATFORM_CLIENT_SECRET: 'secret-1',
        KIT_PLANS_CLIENT_ID: 'client-2',
        KIT_PLANS_CLIENT_SECRET: 'secret-2',
      });
    }
    // An older kit knows no client for plans.
    const older = variables(connectedValues(kept, 'org-1', client, null));
    expect(older.get('edge')?.KIT_PLANS_CLIENT_ID).toBeUndefined();
  });
});

describe('the Compose file CI boots', () => {
  async function file() {
    const services = prototypeServices(await discoverEnv());
    const kept = Object.fromEntries(keptNames(services).map((key) => [key, `v-${key}`]));
    return composeFile({
      services,
      images: { voice: 'voice:bun', postgres: 'pg', kit: 'kit', kitMigrate: 'kit-migrate' },
      kept,
    }) as {
      services: Record<
        string,
        {
          environment: Record<string, string>;
          command?: unknown;
          depends_on?: Record<string, unknown>;
          profiles?: string[];
          image: string;
        }
      >;
    };
  }

  it("resolves every reference, Railway's public domains to this machine over loopback http", async () => {
    const { services } = await file();
    for (const [name, s] of Object.entries(services)) {
      const unresolved = Object.entries(s.environment).filter(([, value]) => value.includes('${{'));
      expect({ name, unresolved }).toEqual({ name, unresolved: [] });
    }
    expect(services.edge?.environment.KIT_URL).toBe(`http://127.0.0.1:${COMPOSE_PORTS.kit}`);
    expect(services.kit?.environment.VOICE_PUBLIC_ORIGIN).toBe(`http://127.0.0.1:${COMPOSE_PORTS.edge}`);
    expect(services.runner?.environment.PARSER_URL).toBe(`http://127.0.0.1:${COMPOSE_PORTS.parser}`);
    expect(services.runner?.environment.PORT).toBe(String(COMPOSE_PORTS.runner));
    expect(services.runner?.environment.CALL_TOKEN_KEYS).toBe('v-edge.CALL_TOKEN_KEYS');
    expect(services.kit?.environment.DATABASE_URL).toBe(
      'postgresql://kit:v-postgres.KIT_DB_PASSWORD@127.0.0.1:5432/kit',
    );
  });

  it("starts in Railway's order: Postgres, the migrators, then the apps; the cron job only when asked", async () => {
    const { services } = await file();
    expect(services.kit?.depends_on).toMatchObject({ 'kit-migrate': { condition: 'service_completed_successfully' } });
    expect(services.edge?.depends_on).toMatchObject({
      'edge-predeploy': { condition: 'service_completed_successfully' },
    });
    expect(services['edge-predeploy']?.image).toBe('voice:bun');
    // kit-migrate waits for the database first, in its own image, as Railway runs its pre-deploy command.
    expect(services['kit-migrate']?.depends_on).toMatchObject({
      'kit-migrate-predeploy': { condition: 'service_completed_successfully' },
    });
    expect(services['kit-migrate-predeploy']?.command).toEqual([`node -e "${WAIT_FOR_DATABASE_SCRIPT}"`]);
    expect(services['kit-cron']?.profiles).toEqual(['cron']);
    expect(services.parser?.depends_on).toMatchObject({ postgres: { condition: 'service_healthy' } });
  });

  it("kit-migrate's wait for the database passes through any command line, and fails at once on a refusal", () => {
    // Railway and Compose both read the command; neither may change the script inside its double quotes.
    expect(WAIT_FOR_DATABASE_SCRIPT).not.toMatch(/[$`\\"]/);
    // `pg` as the kit's image has it; packages/db depends on it too.
    const run = (url: string) =>
      spawnSync(process.execPath, ['-e', WAIT_FOR_DATABASE_SCRIPT], {
        cwd: join(ROOT, 'packages/db'),
        env: { ...process.env, DATABASE_URL: url, DATABASE_WAIT_SECONDS: '1' },
        encoding: 'utf8',
        timeout: 30_000,
      });
    const closed = run('postgres://user:pw@127.0.0.1:1/none');
    expect(closed.status).toBe(1);
    expect(closed.stdout).toContain('waiting for the database: ');
    expect(closed.stderr).toContain('the database: ');
  });

  it('refuses a reference to a variable nobody sets', async () => {
    const services = prototypeServices(await discoverEnv());
    expect(() =>
      resolveVariables({ services, images: { voice: 'v', postgres: 'p', kit: 'k', kitMigrate: 'm' }, kept: {} }),
    ).toThrow(/no value for postgres.POSTGRES_PASSWORD/);
  });
});

describe('the kit the prototype runs', () => {
  it("is pinned to one commit of the kit, built by CI with the kit's own Dockerfile", () => {
    const pin = JSON.parse(read(KIT_PIN_FILE)) as { repository: string; commit: string };
    expect(pin.repository).toBe(KIT_REPOSITORY);
    expect(pin.commit).toMatch(/^[0-9a-f]{40}$/);
  });
});

// ── The deploy command, with a fake Railway CLI and a fake kit ─────────────────────────────────────

interface Call {
  args: string[];
  input?: string;
  env?: Record<string, string>;
}

/** The applies among the calls (each comes after Railway's plan for it). */
const appliesIn = (calls: readonly Call[]) => calls.filter((c) => c.args[0] === 'config' && c.args[1] === 'apply');

/**
 * The database's volume as Railway's environment holds it once it made one: Railway gives a new volume
 * a size and a region, and adds its own usage alerts.
 */
const LIVE_VOLUME = {
  sizeMB: 5000,
  region: 'us-west2',
  alerts: { usage: { '80': {}, '95': {}, '100': {} } },
  allowOnlineResize: true,
};

/** A change in Railway's plan, as `railway config plan --json` lists it. */
interface PlannedChange {
  kind: string;
  summary: string;
  severity: string;
}

function fakeTools(
  options: {
    fail?: (args: string[]) => boolean;
    responses?: Record<string, Response | (() => Response)>;
    node?: string | null;
    cli?: string;
    /** The status of each service's first deployment; SUCCESS when not named. */
    firstStatus?: Record<string, string>;
    /** The status of each service's later deployments; SUCCESS when not named. */
    deployStatus?: Record<string, string>;
    /** A CLI that has no `redeploy --from-source`. */
    noFromSource?: boolean;
    /** Railway starts no deployment when a service gets its image. */
    noDeployOnSource?: boolean;
    /** Services that have their image already (a project that exists). */
    sourced?: readonly string[];
    /** The kit's email the project has now, as the last apply gave it (PROTOTYPE_EMAIL). */
    email?: string;
    /** Railway starts no deployment when an apply changes a service's variables. */
    noDeployOnSettings?: boolean;
    /** The hosts the project has now, as the last apply gave them (PROTOTYPE_AUTH_HOST, PROTOTYPE_UI_HOST). */
    site?: { authHost: string; uiHost: string };
    /** The custom hosts Railway has, each with its service. */
    hosts?: Record<string, string>;
    /** Railway sees every custom host's DNS records. */
    dnsInPlace?: boolean;
    /** `railway domain status` fails. */
    dnsStatusFails?: boolean;
    /** Railway can't reach the UI's repository: its GitHub app has no access to it. */
    noGitHubAccess?: boolean;
    /** The Voice UI's storage origins the project has now, as the last apply gave them (PROTOTYPE_STORAGE_ORIGINS). */
    storage?: string;
    /** The variables set in Railway with `railway variable set`, by `service.NAME`. */
    variables?: Record<string, string>;
    /**
     * The database's volume Railway has: none for a new project, until its first apply makes one
     * (LIVE_VOLUME); LIVE_VOLUME for a project whose services have their image (`sourced`).
     */
    volume?: typeof LIVE_VOLUME | null;
    /** Variables someone added in Railway by hand, as `service.NAME`: the file declares none of them. */
    handSet?: readonly string[];
    /** Other destructive changes Railway's plan has, such as a service someone added by hand. */
    otherChanges?: readonly { kind: string; summary: string }[];
  } = {},
) {
  const calls: Call[] = [];
  const requests: { method: string; url: string; headers: Record<string, string>; body: string }[] = [];
  const siteKey = (kit = '', ui = '') => (kit || ui ? `${kit} ${ui}` : '');
  let projectSite = siteKey(options.site?.authHost, options.site?.uiHost);
  const hosts: Record<string, string> = { ...options.hosts };
  // Railway, as the fake keeps it: the services that have their image, and each one's deployments.
  const sourced = new Set<string>(options.sourced ?? []);
  const deployments = new Map<string, { id: string; status: string }[]>();
  const deploy = (service: string) => {
    const list = deployments.get(service) ?? [];
    const n = list.length;
    const status =
      n === 0 ? (options.firstStatus?.[service] ?? 'SUCCESS') : (options.deployStatus?.[service] ?? 'SUCCESS');
    list.unshift({ id: `${service}-${n}`, status });
    deployments.set(service, list);
  };
  for (const service of sourced) deploy(service);
  let kitEmail = options.email ?? '';
  let storage = options.storage ?? '';
  const variables = new Map<string, string>(Object.entries(options.variables ?? {}));
  let volume = options.volume !== undefined ? options.volume : sourced.size ? { ...LIVE_VOLUME } : null;
  const handSet = new Set(options.handSet ?? []);
  // Volume changes an apply was confirmed for: Railway would move the volume or shrink it.
  const volumeChanges: string[] = [];
  const provider = (json: string) => (JSON.parse(json || 'null') as { provider?: string } | null)?.provider;
  // What Railway's plan for an apply with this environment has, as its CLI rates each change.
  const planned = (env: Record<string, string>): PlannedChange[] => {
    const changes: PlannedChange[] = [];
    const destructive = (kind: string, summary: string) => changes.push({ kind, summary, severity: 'destructive' });
    const email = env.PROTOTYPE_EMAIL ?? '';
    const site = siteKey(env.PROTOTYPE_AUTH_HOST, env.PROTOTYPE_UI_HOST);
    const origins = env.PROTOTYPE_STORAGE_ORIGINS ?? '';
    const was = provider(kitEmail);
    if (kitEmail !== '' && provider(email) !== was) {
      if (email === '') {
        destructive('variable.delete', 'Delete variable kit.EMAIL_PROVIDER');
        destructive('variable.delete', 'Delete variable kit.EMAIL_FROM');
      }
      destructive('variable.delete', `Delete variable kit.${was === 'mailgun' ? 'MAILGUN_API_KEY' : 'RESEND_API_KEY'}`);
    }
    if (projectSite !== '' && !site) destructive('resource.delete', 'Delete service voice-ui');
    if (storage !== '' && origins === '' && site !== '') {
      destructive('variable.delete', 'Delete variable voice-ui.VOICE_STORAGE_ORIGINS');
    }
    for (const key of handSet) destructive('variable.delete', `Delete variable ${key}`);
    for (const change of options.otherChanges ?? []) destructive(change.kind, change.summary);
    if (volume) {
      // Railway's CLI drops the alerts it adds when the file leaves them out, but not the size or the
      // region: a declared region that isn't the volume's is a move.
      const declared =
        (JSON.parse(env.PROTOTYPE_VOLUMES || '{}') as Record<string, { sizeMB?: number; region?: string }>)[
          'postgres-data'
        ] ?? {};
      if (declared.sizeMB !== volume.sizeMB || declared.region !== volume.region) {
        destructive('resource.update', 'Update postgres-data config.region, config.sizeMB');
      }
    }
    changes.push({ kind: 'resource.update', summary: 'Update postgres source', severity: 'safe' });
    return changes;
  };
  const lines: string[] = [];
  const fetches: string[] = [];
  let clock = Date.parse('2026-12-10T08:00:00Z');
  const tools: Tools = {
    run(command, args, opts = {}): RunResult {
      if (command === 'node') {
        const version = options.node === undefined ? 'v24.23.0' : options.node;
        return version === null
          ? { status: null, stdout: '', stderr: 'spawnSync node ENOENT' }
          : { status: 0, stdout: `${version}\n`, stderr: '' };
      }
      if (command !== 'railway') throw new Error(`unexpected ${command}`);
      calls.push({
        args: [...args],
        ...(opts.input === undefined ? {} : { input: opts.input }),
        ...(opts.env ? { env: opts.env } : {}),
      });
      if (options.fail?.(args as string[])) return { status: 1, stdout: '', stderr: 'refused' };
      const flag = (name: string) => (args.includes(name) ? String(args[args.indexOf(name) + 1]) : '');
      // The Voice UI's service exists once an apply gave the project its hosts.
      const missing = (service: string) =>
        service === 'voice-ui' && !projectSite
          ? { status: 1, stdout: '', stderr: `Service "${service}" not found in this project` }
          : null;
      if (args[0] === 'config' && args[1] === 'plan') {
        const env = opts.env ?? {};
        const changes = planned(env);
        // As `railway config plan --json` answers: the changes, what Railway has now, and what the file
        // declares, with the values an apply would write.
        const answer = {
          ok: true,
          command: 'plan',
          changeSet: { changes: changes.map((c) => ({ ...c, details: [] })) },
          currentGraph: {
            resources: volume
              ? [{ address: 'volume.postgres-data', type: 'volume', name: 'postgres-data', config: volume }]
              : [],
          },
          desiredGraph: {
            resources: Object.entries(JSON.parse(env.PROTOTYPE_VALUES || '{}') as Record<string, string>).map(
              ([key, value]) => ({
                type: 'service',
                name: key.split('.')[0],
                variables: { [key.split('.')[1] ?? '']: { type: 'literal', value } },
              }),
            ),
          },
        };
        return { status: 0, stdout: `${JSON.stringify(answer, null, 2)}\n`, stderr: '' };
      }
      if (args[0] === 'config' && args[1] === 'apply') {
        const email = opts.env?.PROTOTYPE_EMAIL ?? '';
        const site = siteKey(opts.env?.PROTOTYPE_AUTH_HOST, opts.env?.PROTOTYPE_UI_HOST);
        const origins = opts.env?.PROTOTYPE_STORAGE_ORIGINS ?? '';
        // Railway's CLI refuses, with --yes alone, an apply whose plan has a destructive change: one that
        // removes variables or services, or moves or shrinks a volume.
        const destructive = planned(opts.env ?? {}).filter((c) => c.severity === 'destructive');
        if (destructive.length && !args.includes('--confirm-destructive')) {
          return {
            status: 1,
            stdout: '',
            stderr:
              'Destructive Railway configuration changes require explicit confirmation. Review `railway config plan`, then re-run with `railway config apply --confirm-destructive` if the removals are expected.',
          };
        }
        for (const change of destructive)
          if (change.summary.includes('postgres-data')) volumeChanges.push(change.summary);
        // The first apply makes the volume; a confirmed one deletes the variables set by hand.
        volume ??= { ...LIVE_VOLUME };
        handSet.clear();
        // A service with no image deploys nothing; one that gets its image deploys.
        const list = opts.env?.PROTOTYPE_SOURCES;
        const named =
          list === undefined ? [...SERVICES, ...(site ? ['voice-ui'] : [])] : list.split(',').filter(Boolean);
        if (named.includes('voice-ui') && !site) {
          return { status: 1, stdout: '', stderr: 'PROTOTYPE_SOURCES names no service called voice-ui' };
        }
        if (named.includes('voice-ui') && options.noGitHubAccess) {
          return { status: 1, stdout: '', stderr: 'error: Not Authorized' };
        }
        const hadImage = new Set(sourced);
        for (const service of named) {
          if (sourced.has(service)) continue;
          sourced.add(service);
          if (!options.noDeployOnSource) deploy(service);
        }
        // A changed email changes the kit's variables, and changed hosts those of every service that
        // reads them; Railway deploys a service whose variables an apply changed (unless it gets its image
        // in the same apply, which deploys it anyway).
        const changed = new Set<string>();
        if (email !== kitEmail) {
          kitEmail = email;
          changed.add('kit');
        }
        if (site !== projectSite) {
          projectSite = site;
          for (const service of ['kit', 'kit-migrate', 'edge', 'runner', 'voice-ui']) changed.add(service);
        }
        // The storage origins are the Voice UI's alone.
        if (origins !== storage) {
          storage = origins;
          if (site) changed.add('voice-ui');
        }
        for (const service of changed) {
          if (hadImage.has(service) && !options.noDeployOnSettings) deploy(service);
        }
      }
      if (args[0] === 'domain') {
        const service = flag('--service');
        const refused = missing(service);
        if (refused) return refused;
        const host = String(args[2]);
        if (args[1] === 'list') {
          const mine = Object.entries(hosts).filter(([, s]) => s === service);
          const domains = [
            { domain: `${service}-x1.up.railway.app`, type: 'service' },
            ...mine.map(([h]) => ({ domain: h, type: 'custom' })),
          ];
          return { status: 0, stdout: JSON.stringify({ domains }), stderr: '' };
        }
        if (args[1] === 'status' || args[1] === 'delete') {
          if (hosts[host] !== service) {
            return { status: 1, stdout: '', stderr: `Domain '${host}' not found on the selected service` };
          }
          if (args[1] === 'delete') {
            delete hosts[host];
            return { status: 0, stdout: JSON.stringify({ deleted: true }), stderr: '' };
          }
          if (options.dnsStatusFails) return { status: 1, stdout: '', stderr: 'error: Failed to fetch' };
          const zone = host.split('.').slice(-2).join('.');
          const inPlace = options.dnsInPlace ?? false;
          const status = {
            domain: {
              id: `cd-${host}`,
              domain: host,
              type: 'custom',
              targetPort: 3000,
              syncStatus: 'ACTIVE',
              dnsRecords: [
                {
                  recordType: 'DNS_RECORD_TYPE_CNAME',
                  name: host.slice(0, -(zone.length + 1)),
                  fqdn: host,
                  requiredValue: `${service}-target.up.railway.app`,
                  currentValue: '',
                  status: inPlace ? 'DNS_RECORD_STATUS_PROPAGATED' : 'DNS_RECORD_STATUS_REQUIRES_UPDATE',
                  zone,
                  purpose: 'DNS_RECORD_PURPOSE_TRAFFIC_ROUTE',
                },
              ],
              verification: { verified: inPlace, dnsHost: `_railway-verify.${host}`, token: `token-${service}` },
              certificate: {
                status: inPlace ? 'CERTIFICATE_STATUS_TYPE_VALID' : 'CERTIFICATE_STATUS_TYPE_VALIDATING_OWNERSHIP',
              },
            },
          };
          return { status: 0, stdout: JSON.stringify(status), stderr: '' };
        }
        if (args[1] !== undefined && !args[1].startsWith('--')) {
          // A custom host: Railway refuses one it has already.
          const created = String(args[1]);
          if (hosts[created]) return { status: 1, stdout: '', stderr: `Domain ${created} is already in use` };
          hosts[created] = service;
          return { status: 0, stdout: JSON.stringify({ customDomainCreate: { id: `cd-${created}` } }), stderr: '' };
        }
        return { status: 0, stdout: JSON.stringify({ domain: `${service}-x1.up.railway.app` }), stderr: '' };
      }
      if (args[0] === 'variable') {
        const key = `${flag('--service')}.${args[2]}`;
        if (args[1] === 'set') variables.set(key, opts.input ?? '');
        if (args[1] === 'delete') {
          if (!variables.has(key)) return { status: 1, stdout: '', stderr: `Variable '${args[2]}' not found` };
          variables.delete(key);
          return { status: 0, stdout: JSON.stringify({ key: args[2], deleted: true }), stderr: '' };
        }
      }
      if (args[0] === 'redeploy') {
        const service = String(args[2]);
        const latest = deployments.get(service)?.[0];
        if (args.includes('--from-source')) {
          if (options.noFromSource)
            return { status: 2, stdout: '', stderr: "error: unexpected argument '--from-source' found" };
          if (!sourced.has(service)) return { status: 1, stdout: '', stderr: `${service} has no source` };
        } else if (!latest || !['SUCCESS', 'FAILED', 'CRASHED'].includes(latest.status)) {
          // Railway's CLI refuses a plain redeploy without a finished latest deployment.
          return {
            status: 1,
            stdout: '',
            stderr: `The latest deployment for service ${service} cannot be redeployed.`,
          };
        }
        deploy(service);
      }
      if (args[0] === 'deployment') {
        const refused = missing(String(args[3]));
        if (refused) return refused;
        const latest = deployments.get(String(args[3]))?.[0];
        return { status: 0, stdout: JSON.stringify(latest ? [latest] : []), stderr: '' };
      }
      if (args[0] === '--version') return { status: 0, stdout: `${options.cli ?? 'railway 5.80.3'}\n`, stderr: '' };
      if (args[0] === 'init') return { status: 0, stdout: JSON.stringify({ id: 'proj-1', name: args[2] }), stderr: '' };
      return { status: 0, stdout: '{}', stderr: '' };
    },
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      fetches.push(url);
      requests.push({
        method: init?.method ?? 'GET',
        url,
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        body: typeof init?.body === 'string' ? init.body : '',
      });
      for (const [part, response] of Object.entries(options.responses ?? {})) {
        if (url.includes(part)) return typeof response === 'function' ? response() : response.clone();
      }
      return new Response('{}', { status: 200 });
    }) as typeof fetch,
    log: (line) => lines.push(line),
    sleep: async () => {
      clock += 10_000;
    },
    now: () => new Date(clock),
  };
  return {
    tools,
    calls,
    lines,
    fetches,
    requests,
    deployments,
    sourced,
    hosts,
    email: () => kitEmail,
    site: () => projectSite,
    storage: () => storage,
    variables,
    volume: () => volume,
    volumeChanges,
  };
}

/** Sets KEY=value lines in a settings or secrets file, replacing each one there or adding it. */
function setLines(path: string, values: Record<string, string>): void {
  let text = readFileSync(path, 'utf8');
  for (const [name, value] of Object.entries(values)) {
    const line = new RegExp(`^${name}=.*$`, 'm');
    text = line.test(text) ? text.replace(line, `${name}=${value}`) : `${text.replace(/\n?$/, '\n')}${name}=${value}\n`;
  }
  writeFileSync(path, text);
}

const RESEND = { EMAIL_PROVIDER: 'resend', EMAIL_FROM: 'DevResponse <no-reply@devresponse.com>' };
const RESEND_KEY = 'not-a-real-resend-key-for-the-tests';

function kitResponses(registerStatus = 201): Record<string, () => Response> {
  return {
    '/api/auth/sign-in/email': () =>
      new Response('{}', {
        status: 200,
        headers: [['set-cookie', 'better-auth.session_token=abc.def%3D; Path=/; HttpOnly']],
      }),
    '/api/v1/me': () => Response.json({ organizationId: 'org-1', appUserId: 'user-1' }),
    '/api/v1/admin/oauth-clients': () =>
      registerStatus === 201
        ? Response.json({ clientId: 'client-1', clientSecret: 'client-secret-1' }, { status: 201 })
        : new Response('{}', { status: registerStatus }),
  };
}

/** The kit with its app catalog: the Voice UI is registered (201), or is there already (409). */
function uiKitResponses(app: 201 | 409 = 201): Record<string, () => Response> {
  return {
    ...kitResponses(),
    '/api/administrator/enterprise-apps/voice': () => Response.json({ ok: true }),
    '/api/administrator/enterprise-apps': () =>
      app === 201
        ? Response.json({ ok: true, id: 'voice' }, { status: 201 })
        : Response.json({ error: 'id_taken', message: 'errors.id_taken', requestId: 'r-1' }, { status: 409 }),
  };
}

/** A folder standing in for the repository root: placeholders() reads apps/server/check-env.json there. */
function newDeployment(): { root: string; name: string } {
  const root = mkdtempSync(join(tmpdir(), 'voice-prototype-test-'));
  mkdirSync(join(root, 'apps/server'), { recursive: true });
  writeFileSync(join(root, 'apps/server/check-env.json'), read('apps/server/check-env.json'));
  return { root, name: 'voice-demo' };
}

async function initialised(): Promise<{ files: { root: string; name: string } }> {
  const files = newDeployment();
  const { tools } = fakeTools();
  new Deployment(files, tools).init();
  const settings = readFileSync(settingsFile(files), 'utf8').replace('ADMIN_EMAIL=', 'ADMIN_EMAIL=admin@example.com');
  writeFileSync(settingsFile(files), settings);
  return { files };
}

describe('the deploy command (prototype init, up, connect, template, down)', () => {
  it('init writes a settings file and a private secrets file, and never overwrites them', async () => {
    const { files } = await initialised();
    expect(parseEnvFile(readFileSync(settingsFile(files), 'utf8'))).toMatchObject({ PROJECT_NAME: 'voice-demo' });
    expect(statSync(secretsFile(files)).mode & 0o777).toBe(0o600);
    const { tools } = fakeTools();
    expect(() => new Deployment(files, tools).init()).toThrow(/exists already/);
    expect(() => new Deployment({ root: files.root, name: 'Bad Name' }, tools).init()).toThrow(/lower case/);
  });

  it('doctor checks Node, which the Railway CLI runs the definition file with, and the install', async () => {
    const { files } = await initialised();
    for (const [node, verdict] of [
      ['v24.23.0', 'ok   Node v24.23.0'],
      ['v20.18.0', 'FIX  Node 24 or later'],
      [null, 'FIX  Node 24 or later'],
    ] as const) {
      const { tools, lines } = fakeTools({ node });
      const ok = await new Deployment(files, tools).doctor();
      expect(lines.some((l) => l.startsWith(verdict))).toBe(true);
      // The temporary root has no node_modules, so the install line asks for `bun install` either way.
      expect(lines.some((l) => l.startsWith('FIX  bun install done at the repository root'))).toBe(true);
      expect(ok).toBe(false);
    }
  });

  it('up --dry-run calls nothing and writes nothing', async () => {
    const { files } = await initialised();
    const { tools, calls, lines } = fakeTools();
    await new Deployment(files, tools, { dryRun: true }).up();
    expect(calls).toEqual([]);
    expect(existsSync(stateFile(files))).toBe(false);
    expect(lines.filter((l) => l.startsWith('~ ')).length).toBe(9);
  });

  it('up makes the project, applies the file, sets secrets on standard input, deploys, waits and connects', async () => {
    const { files } = await initialised();
    const { tools, calls, deployments } = fakeTools({ responses: kitResponses() });
    await new Deployment(files, tools).up();
    const verbs = calls.map((c) => c.args.slice(0, 2).join(' '));
    // The apply links first, so it acts on this project on any CLI from 5.70 (no `config apply --project`).
    // Railway's plan for each apply comes first: it says what Railway has, and what the apply would change.
    expect(verbs.slice(0, 6)).toEqual([
      'init --name',
      'link --project',
      '--version',
      'link --project',
      'config plan',
      'config apply',
    ]);
    expect(calls[3]?.args).toEqual(['link', '--project', 'proj-1', '--environment', 'production', '--json']);
    expect(calls[4]?.args).toEqual([
      'config',
      'plan',
      '--file',
      'infra/railway/prototype.ts',
      '--environment',
      'production',
      '--json',
    ]);
    expect(calls[4]?.env).toEqual(calls[5]?.env);
    expect(calls[5]?.args).toEqual([
      'config',
      'apply',
      '--file',
      'infra/railway/prototype.ts',
      '--environment',
      'production',
      '--yes',
    ]);
    // Every secret goes to Railway on standard input, never on the command line.
    const sets = calls.filter((c) => c.args[0] === 'variable');
    for (const set of sets) {
      expect(set.args).toContain('--stdin');
      expect(set.args.join(' ')).not.toContain(set.input ?? 'no input');
      expect(set.input).toBeTruthy();
    }
    const setOn = sets.map((c) => `${c.args[c.args.indexOf('--service') + 1]}.${c.args[2]}`);
    for (const secret of PROTOTYPE_SECRETS) expect(setOn).toContain(`${secret.service}.${secret.name}`);
    expect(setOn).toContain('edge.KIT_PLATFORM_CLIENT_SECRET');
    expect(setOn).toContain('edge.KIT_PLANS_CLIENT_SECRET');
    expect(setOn).toContain('kit.VOICE_OPERATOR_ORG_ID');
    expect(calls.filter((c) => c.args[0] === 'domain').map((c) => c.args.slice(1, 5))).toEqual([
      ['--service', 'kit', '--port', '3000'],
      ['--service', 'edge', '--port', '8080'],
    ]);
    // The first apply gives no service its image, so nothing deploys before its domains and secrets are
    // set; each later apply gives the next wave theirs, without the secrets.
    const applies = appliesIn(calls);
    expect(applies.map((c) => c.env?.PROTOTYPE_SOURCES)).toEqual([
      '',
      'postgres,parser',
      'postgres,parser,kit-migrate',
      'postgres,parser,kit-migrate,kit',
      'postgres,parser,kit-migrate,kit,edge,runner',
      'postgres,parser,kit-migrate,kit,edge,runner,kit-cron',
    ]);
    expect(applies[0]?.env?.PROTOTYPE_VALUES).toBeTruthy();
    for (const apply of applies.slice(1)) expect(apply.env?.PROTOTYPE_VALUES).toBeUndefined();
    const index = (match: (c: Call) => boolean) => calls.findIndex(match);
    const lastDomain = calls.map((c) => c.args[0]).lastIndexOf('domain');
    expect(lastDomain).toBeLessThan(index((c) => c.env?.PROTOTYPE_SOURCES === 'postgres,parser'));
    // The edge and the runner start with the kit's platform client already set; the kit deploys again
    // after it has the operator organization. Every other service deploys once.
    const setVariable = (service: string, name: string) =>
      index((c) => c.args[0] === 'variable' && c.args[2] === name && c.args.includes(service));
    const edgeApply = index((c) => (c.env?.PROTOTYPE_SOURCES ?? '').includes('edge'));
    expect(setVariable('edge', 'KIT_PLATFORM_CLIENT_SECRET')).toBeLessThan(edgeApply);
    expect(setVariable('edge', 'VOICE_OPERATOR_ORG_ID')).toBeLessThan(edgeApply);
    const redeploys = calls.filter((c) => c.args[0] === 'redeploy');
    expect(redeploys.map((c) => c.args[2])).toEqual(['kit']);
    expect(redeploys[0]?.args).toContain('--from-source');
    expect(calls.indexOf(redeploys[0] as Call)).toBeGreaterThan(setVariable('kit', 'VOICE_OPERATOR_ORG_ID'));
    expect(Object.fromEntries([...deployments].map(([service, list]) => [service, list.length]))).toEqual({
      postgres: 1,
      parser: 1,
      'kit-migrate': 1,
      kit: 2,
      edge: 1,
      runner: 1,
      'kit-cron': 1,
    });
    for (const wave of [...BEFORE_CONNECT, ...AFTER_CONNECT]) {
      expect(wave.start.length + (wave.again?.length ?? 0)).toBeLessThanOrEqual(3);
    }
    expect([...BEFORE_CONNECT, ...AFTER_CONNECT].flatMap((wave) => wave.start).sort()).toEqual([...SERVICES].sort());
    // The secrets it made are kept, so the next run sets the same values.
    const kept = parseEnvFile(readFileSync(secretsFile(files), 'utf8'));
    for (const secret of PROTOTYPE_SECRETS) expect(kept[secret.name]).toBeTruthy();
    expect(kept.KIT_PLATFORM_CLIENT_SECRET).toBe('client-secret-1');
    expect(statSync(secretsFile(files)).mode & 0o777).toBe(0o600);
    const state = JSON.parse(readFileSync(stateFile(files), 'utf8')) as {
      projectId: string;
      domains: Record<string, string>;
      sourced: string[];
    };
    expect(state.projectId).toBe('proj-1');
    expect(state.sourced).toEqual([...SERVICES]);
    expect(state.domains).toEqual({ kit: 'kit-x1.up.railway.app', edge: 'edge-x1.up.railway.app' });

    // A second run skips every finished step.
    const again = fakeTools({ responses: kitResponses() });
    await new Deployment(files, again.tools).up();
    expect(again.calls).toEqual([]);
  });

  it('gives placeholders for missing vendor keys and the real ones once they are in the secrets file', async () => {
    const { files } = await initialised();
    const deployment = new Deployment(files, fakeTools().tools);
    deployment.load();
    const fake = JSON.parse(read('apps/server/check-env.json')) as Record<string, string>;
    expect(deployment.secretValues().find((v) => v.name === 'OPENAI_API_KEY')?.value).toBe(fake.OPENAI_API_KEY);
    expect(deployment.placeholderKeys()).toEqual([...VENDOR_KEYS]);
    deployment.secrets.OPENAI_API_KEY = 'sk-real-one-for-the-test-0000';
    expect(deployment.secretValues().find((v) => v.name === 'OPENAI_API_KEY')?.value).toBe(
      'sk-real-one-for-the-test-0000',
    );
  });

  it('stops at a failed step, says so, and goes on from there on the next run', async () => {
    const { files } = await initialised();
    const first = fakeTools({ fail: (args) => args[0] === 'config' && args[1] === 'apply' });
    expect(await prototypeCommand(['up', files.name], files.root, first.tools)).toBe(1);
    expect(first.lines.join('\n')).toMatch(/Stopped: railway config apply failed/);
    const second = fakeTools({ responses: kitResponses() });
    expect(await prototypeCommand(['up', files.name], files.root, second.tools)).toBe(0);
    expect(second.calls.map((c) => c.args[0]).slice(0, 3)).toEqual(['--version', 'link', 'config']);
  });

  it("declares the database's volume as Railway made it on every apply after the first, so none plans a destructive change", async () => {
    const { files } = await initialised();
    const fake = fakeTools({ responses: kitResponses() });
    await new Deployment(files, fake.tools).up();
    const applies = appliesIn(fake.calls);
    // The first apply makes the volume, with the size and region Railway gives it.
    expect(applies[0]?.env?.PROTOTYPE_VOLUMES).toBe('{}');
    expect(applies.length).toBe(6);
    for (const apply of applies.slice(1)) {
      expect(JSON.parse(apply.env?.PROTOTYPE_VOLUMES ?? '{}')).toEqual({
        'postgres-data': { sizeMB: 5000, region: 'us-west2' },
      });
    }
    for (const apply of applies) {
      expect(apply.args).not.toContain('--confirm-destructive');
      // Each apply is the one Railway planned just before, with the same settings.
      const plan = fake.calls[fake.calls.indexOf(apply) - 1];
      expect(plan?.args.slice(0, 2)).toEqual(['config', 'plan']);
      expect(plan?.env).toEqual(apply.env);
    }
    expect(fake.volumeChanges).toEqual([]);
    expect(fake.volume()).toEqual(LIVE_VOLUME);
  });

  it("goes on after a stop in the deploy step, on a project whose first apply made the database's volume", async () => {
    const { files } = await initialised();
    let applies = 0;
    const first = fakeTools({ fail: (args) => args[1] === 'apply' && ++applies === 2 });
    expect(await prototypeCommand(['up', files.name], files.root, first.tools)).toBe(1);
    expect(first.lines.join('\n')).toMatch(/Stopped: railway config apply failed/);
    // Railway as that run left it: every service, none with its image, and the volume.
    const second = fakeTools({ responses: kitResponses(), volume: { ...LIVE_VOLUME } });
    expect(await prototypeCommand(['up', files.name], files.root, second.tools)).toBe(0);
    const [wave] = appliesIn(second.calls);
    expect(wave?.env?.PROTOTYPE_SOURCES).toBe('postgres,parser');
    expect(JSON.parse(wave?.env?.PROTOTYPE_VOLUMES ?? '{}')).toEqual({
      'postgres-data': { sizeMB: 5000, region: 'us-west2' },
    });
    expect(wave?.args).not.toContain('--confirm-destructive');
    expect(second.volumeChanges).toEqual([]);
  });

  it('stops before an apply whose plan deletes or changes what up never does, and names each change', async () => {
    const { files } = await initialised();
    await new Deployment(files, fakeTools({ responses: kitResponses() }).tools).up();
    // Turning the kit's email on, on a project with a variable someone added by hand: the apply would
    // delete it, which up never confirms, though an email change may confirm the email's own deletions.
    setLines(settingsFile(files), RESEND);
    setLines(secretsFile(files), { RESEND_API_KEY: RESEND_KEY });
    const hand = fakeTools({ sourced: [...SERVICES], handSet: ['kit.DEBUG'] });
    expect(await prototypeCommand(['up', files.name], files.root, hand.tools)).toBe(1);
    const said = hand.lines.join('\n');
    expect(said).toContain("Railway's plan for this apply has changes up never makes, so nothing was applied:");
    expect(said).toContain('  Delete variable kit.DEBUG');
    expect(said).toMatch(/Delete kit\.DEBUG in Railway/);
    expect(appliesIn(hand.calls)).toEqual([]);

    // Anything else, such as a service added by hand, stops it the same way.
    const other = fakeTools({
      sourced: [...SERVICES],
      otherChanges: [{ kind: 'resource.delete', summary: 'Delete service worker' }],
    });
    expect(await prototypeCommand(['up', files.name], files.root, other.tools)).toBe(1);
    expect(other.lines.join('\n')).toContain('  Delete service worker');
    expect(appliesIn(other.calls)).toEqual([]);

    // Without them it goes through, and the email's deletions are the only ones up confirms.
    const clean = fakeTools({ sourced: [...SERVICES] });
    expect(await prototypeCommand(['up', files.name], files.root, clean.tools)).toBe(0);
    expect(appliesIn(clean.calls).map((c) => c.args.includes('--confirm-destructive'))).toEqual([false]);
  });

  it("never shows Railway's plan, which holds the values an apply writes", async () => {
    const { files } = await initialised();
    const secret = 'plan-holds-this-secret-0000';
    const answers = [
      { status: 1, stdout: `{"desiredGraph":{"value":"${secret}"}}`, stderr: '' },
      { status: 0, stdout: `not a plan ${secret}`, stderr: '' },
    ];
    for (const answer of answers) {
      const fake = fakeTools();
      const run = fake.tools.run;
      fake.tools.run = (command, args, opts) =>
        args[0] === 'config' && args[1] === 'plan' ? answer : run(command, args, opts);
      expect(await prototypeCommand(['up', files.name], files.root, fake.tools)).toBe(1);
      const said = fake.lines.join('\n');
      expect(said).toMatch(/railway config plan/);
      expect(said).not.toContain(secret);
      expect(appliesIn(fake.calls)).toEqual([]);
    }
  });

  it("shows the CLI's own error line, and refuses a CLI older than 5.70 with the command that updates it", async () => {
    const { files } = await initialised();
    const failing = fakeTools();
    const run = failing.tools.run;
    failing.tools.run = (command, args, opts) =>
      args[0] === 'config'
        ? {
            status: 2,
            stdout: '',
            stderr:
              "Error: unexpected argument '--project' found\n\nUsage: railway config apply --file <FILE>\n\nFor more information, try '--help'.\n",
          }
        : run(command, args, opts);
    expect(await prototypeCommand(['up', files.name], files.root, failing.tools)).toBe(1);
    expect(failing.lines.join('\n')).toContain("Error: unexpected argument '--project' found");

    const old = fakeTools({ cli: 'railway 5.60.0' });
    expect(await prototypeCommand(['up', files.name], files.root, old.tools)).toBe(1);
    expect(old.lines.join('\n')).toMatch(/needs 5\.70\.0 or later.*@railway\/cli@latest/);
    expect(old.calls.some((c) => c.args[0] === 'config')).toBe(false);
  });

  it('the first apply carries every secret, so the services Railway creates start with their passwords', async () => {
    const { files } = await initialised();
    const { tools, calls } = fakeTools({ responses: kitResponses() });
    await new Deployment(files, tools).up();
    const apply = appliesIn(calls)[0];
    const values = JSON.parse(apply?.env?.PROTOTYPE_VALUES ?? '{}') as Record<string, string>;
    const secrets = parseEnvFile(readFileSync(secretsFile(files), 'utf8'));
    expect(values['postgres.VOICE_DB_PASSWORD']).toBe(secrets.VOICE_DB_PASSWORD);
    expect(values['kit-migrate.SEED_ADMIN_EMAIL']).toBe('admin@example.com');
    // Each value lands on a variable the definition keeps on that service, written as given.
    const saved = process.env.PROTOTYPE_VALUES;
    process.env.PROTOTYPE_VALUES = apply?.env?.PROTOTYPE_VALUES;
    try {
      const all = await definition();
      for (const [key, value] of Object.entries(values)) {
        const [service, name] = key.split('.') as [string, string];
        if (value === '') expect(text(all.get(service), name)).toBe('preserve');
        else expect({ key, value: text(all.get(service), name) }).toEqual({ key, value });
      }
    } finally {
      if (saved === undefined) delete process.env.PROTOTYPE_VALUES;
      else process.env.PROTOTYPE_VALUES = saved;
    }
    expect(text((await definition()).get('postgres'), 'VOICE_DB_PASSWORD')).toBe('preserve');
    expect(() => givenValues('[1]')).toThrow(/JSON object/);
  });

  it('starts a deployment itself when Railway starts none for a service that got its image', async () => {
    const { files } = await initialised();
    const { tools, calls, lines } = fakeTools({ noDeployOnSource: true });
    const deployment = new Deployment(files, tools);
    deployment.load();
    deployment.state.projectId = 'proj-1';
    await deployment.deployWaves(BEFORE_CONNECT);
    const redeploys = calls.filter((c) => c.args[0] === 'redeploy');
    expect(redeploys.map((c) => c.args[2])).toEqual(['postgres', 'parser', 'kit-migrate', 'kit']);
    for (const call of redeploys) expect(call.args).toContain('--from-source');
    expect(lines).toContain('  kit: no deployment yet, so one was started');
    expect(FIRST_DEPLOYMENT_GRACE_MS).toBeGreaterThanOrEqual(60_000);
  });

  it('goes on after a stop: waits for what is under way, and deploys again only what failed', async () => {
    const { files } = await initialised();
    const goOn = async (options: Parameters<typeof fakeTools>[0]) => {
      const fake = fakeTools({ sourced: ['postgres', 'parser', 'kit-migrate', 'kit'], ...options });
      const deployment = new Deployment(files, fake.tools);
      deployment.load();
      deployment.state.projectId = 'proj-1';
      deployment.state.sourced = ['postgres', 'parser', 'kit-migrate', 'kit'];
      await deployment.deployWaves(BEFORE_CONNECT);
      return fake;
    };
    const failed = await goOn({ firstStatus: { 'kit-migrate': 'FAILED' } });
    // Every service has its image already: no apply, and never a second Postgres beside a running one.
    expect(failed.calls.some((c) => c.args[0] === 'config')).toBe(false);
    expect(failed.lines).toContain('  postgres: waiting for its deployment postgres-0 (success)');
    expect(failed.calls.filter((c) => c.args[0] === 'redeploy').map((c) => c.args[2])).toEqual(['kit-migrate']);
    expect(failed.deployments.get('kit-migrate')?.[0]).toEqual({ id: 'kit-migrate-1', status: 'SUCCESS' });

    const crashed = await goOn({ firstStatus: { postgres: 'CRASHED' } });
    expect(crashed.calls.filter((c) => c.args[0] === 'redeploy').map((c) => c.args[2])).toEqual(['postgres']);
  });

  it('deploys again from the image, or with a plain redeploy on a CLI without --from-source', async () => {
    const { files } = await initialised();
    const again = async (options: Parameters<typeof fakeTools>[0]) => {
      const fake = fakeTools({ sourced: [...SERVICES], ...options });
      const deployment = new Deployment(files, fake.tools);
      deployment.load();
      deployment.state.projectId = 'proj-1';
      await deployment.runWave({ start: [], again: ['kit'], wait: ['kit'] });
      return fake.calls.filter((c) => c.args[0] === 'redeploy').map((c) => c.args.includes('--from-source'));
    };
    expect(await again({})).toEqual([true]);
    expect(await again({ noFromSource: true })).toEqual([true, false]);
    // A plain redeploy is refused while the latest deployment is under way: both answers are shown.
    await expect(again({ noFromSource: true, firstStatus: { kit: 'DEPLOYING' } })).rejects.toThrow(
      /--from-source[\s\S]*cannot be redeployed/,
    );
  });

  it('reads an earlier state file: a project applied before had every image', async () => {
    const { files } = await initialised();
    const loaded = (done: Record<string, string>) => {
      writeFileSync(stateFile(files), JSON.stringify({ projectId: 'proj-1', domains: {}, done }));
      const deployment = new Deployment(files, fakeTools().tools);
      deployment.load();
      return deployment.state.sourced;
    };
    expect(loaded({ apply: '2026-12-11T06:31:00Z' })).toEqual([...SERVICES]);
    expect(loaded({})).toEqual([]);
  });

  it('stops the deploy at a wave that fails, before starting the next', async () => {
    const { files } = await initialised();
    const { tools, calls, lines } = fakeTools({ firstStatus: { 'kit-migrate': 'CRASHED' } });
    expect(await prototypeCommand(['up', files.name], files.root, tools)).toBe(1);
    expect(lines.join('\n')).toMatch(/kit-migrate's deployment kit-migrate-0 ended CRASHED/);
    // The kit never got its image.
    expect(calls.some((c) => (c.env?.PROTOTYPE_SOURCES ?? '').split(',').includes('kit'))).toBe(false);
    expect(calls.some((c) => c.args[0] === 'redeploy')).toBe(false);
  });

  it("reads Railway's deployment list whatever object holds it", () => {
    expect(deploymentsFrom('[{"id":"d1","status":"Success"}]')).toEqual([{ id: 'd1', status: 'SUCCESS' }]);
    expect(deploymentsFrom('{"deployments":[{"id":"d2","status":"QUEUED","meta":{}}]}')).toEqual([
      { id: 'd2', status: 'QUEUED' },
    ]);
    expect(deploymentsFrom('not json')).toEqual([]);
  });

  it('compares CLI versions', () => {
    expect(cliVersion('railway 5.80.3')).toEqual([5, 80, 3]);
    expect(isAtLeast([5, 70, 0], MIN_RAILWAY_CLI)).toBe(true);
    expect(isAtLeast([5, 69, 9], MIN_RAILWAY_CLI)).toBe(false);
    expect(isAtLeast([6, 0, 0], MIN_RAILWAY_CLI)).toBe(true);
  });

  it('fails the wait with the URL when a service never answers', async () => {
    const { files } = await initialised();
    const { tools } = fakeTools({ responses: { '/api/health/ready': () => new Response('', { status: 503 }) } });
    const deployment = new Deployment(files, tools);
    deployment.load();
    deployment.state.domains = { kit: 'kit-x1.up.railway.app', edge: 'edge-x1.up.railway.app' };
    await expect(deployment.waitReady(['kit', 'edge'], 60_000)).rejects.toThrow(
      /kit did not answer https:\/\/kit-x1.up.railway.app\/api\/health\/ready in time \(HTTP 503\)/,
    );
  });

  it('makes the template from a layout-only project of its own, with template functions for the secrets', async () => {
    const { files } = await initialised();
    // The template never carries the deployment's email: its deployer sets one up.
    setLines(settingsFile(files), RESEND);
    setLines(secretsFile(files), { RESEND_API_KEY: RESEND_KEY });
    const { tools, calls } = fakeTools();
    expect(await prototypeCommand(['template', files.name], files.root, tools)).toBe(0);
    expect(calls[0]?.args.slice(0, 3)).toEqual(['init', '--name', 'voice-demo-template']);
    const apply = appliesIn(calls)[0];
    expect(apply?.env?.PROTOTYPE_TEMPLATE).toBe('1');
    expect(apply?.env?.PROTOTYPE_EMAIL).toBe('');
    expect(calls.some((c) => c.args[0] === 'variable')).toBe(false);
    expect(calls.at(-1)?.args.slice(0, 2)).toEqual(['templates', 'create']);
    expect(existsSync(stateFile(files, true))).toBe(true);
    expect(existsSync(stateFile(files))).toBe(false);
  });

  it('down deletes the project only with --yes', async () => {
    const { files } = await initialised();
    writeFileSync(stateFile(files), JSON.stringify({ projectId: 'proj-1', domains: {}, done: {} }));
    const first = fakeTools();
    expect(await prototypeCommand(['down', files.name], files.root, first.tools)).toBe(1);
    expect(first.calls).toEqual([]);
    const second = fakeTools();
    expect(await prototypeCommand(['down', files.name, '--yes'], files.root, second.tools)).toBe(0);
    expect(second.calls[0]?.args).toEqual(['delete', '--project', 'proj-1', '--yes', '--json']);
  });

  it('reset wipes the project and deploys a new one under the same name, keeping the passwords', async () => {
    const { files } = await initialised();
    const first = fakeTools({ responses: kitResponses() });
    await new Deployment(files, first.tools).up();
    const before = parseEnvFile(readFileSync(secretsFile(files), 'utf8'));
    writeFileSync(secretsFile(files), `${readFileSync(secretsFile(files), 'utf8')}KIT_PLATFORM_CLIENT_SECRET=old\n`);

    const refused = fakeTools();
    expect(await prototypeCommand(['reset', files.name], files.root, refused.tools)).toBe(1);
    expect(refused.calls).toEqual([]);
    expect(refused.lines.join('\n')).toMatch(/deletes Railway project proj-1.*Run reset again with --yes/s);

    const reset = fakeTools({ responses: kitResponses() });
    expect(await prototypeCommand(['reset', files.name, '--yes'], files.root, reset.tools)).toBe(0);
    expect(reset.calls[0]?.args).toEqual(['delete', '--project', 'proj-1', '--yes', '--json']);
    expect(reset.calls[1]?.args.slice(0, 3)).toEqual(['init', '--name', 'voice-demo']);
    const after = parseEnvFile(readFileSync(secretsFile(files), 'utf8'));
    expect(after.VOICE_DB_PASSWORD).toBe(before.VOICE_DB_PASSWORD);
    expect(after.SEED_ADMIN_PASSWORD).toBe(before.SEED_ADMIN_PASSWORD);
    // The old kit's platform client went with its database; connect registered a new one.
    expect(after.KIT_PLATFORM_CLIENT_SECRET).toBe('client-secret-1');
    expect(readFileSync(secretsFile(files), 'utf8')).not.toContain('KIT_PLATFORM_CLIENT_SECRET=old');
    expect(JSON.parse(readFileSync(stateFile(files), 'utf8')).done.connect).toBeDefined();
  });

  it("init's files hold the kit's email settings and their keys, all empty: no email until set", async () => {
    const { files } = await initialised();
    const settings = parseEnvFile(readFileSync(settingsFile(files), 'utf8'));
    expect([settings.EMAIL_PROVIDER, settings.EMAIL_FROM, settings.MAILGUN_DOMAIN, settings.MAILGUN_BASE_URL]).toEqual([
      '',
      '',
      '',
      '',
    ]);
    const secrets = parseEnvFile(readFileSync(secretsFile(files), 'utf8'));
    for (const name of Object.values(EMAIL_KEYS)) expect(secrets[name]).toBe('');
    const { tools, lines } = fakeTools();
    await new Deployment(files, tools).doctor();
    expect(lines).toContain(
      "note the kit's email: off, so the kit keeps each email in its outbox and sends none (EMAIL_PROVIDER)",
    );
  });

  it("up gives the kit its email on every apply, and sets the provider's key on standard input", async () => {
    const { files } = await initialised();
    setLines(settingsFile(files), RESEND);
    setLines(secretsFile(files), { RESEND_API_KEY: RESEND_KEY });
    const { tools, calls, lines, deployments } = fakeTools({ responses: kitResponses() });
    await new Deployment(files, tools).up();
    const applies = appliesIn(calls);
    expect(applies.length).toBe(6);
    for (const apply of applies) {
      expect(JSON.parse(apply.env?.PROTOTYPE_EMAIL ?? 'null')).toEqual({ provider: 'resend', from: RESEND.EMAIL_FROM });
    }
    // The key goes to Railway with the other secrets, never in the email settings or on a command line.
    expect(JSON.parse(applies[0]?.env?.PROTOTYPE_VALUES ?? '{}')['kit.RESEND_API_KEY']).toBe(RESEND_KEY);
    const set = calls.find((c) => c.args[0] === 'variable' && c.args[2] === 'RESEND_API_KEY');
    expect(set?.args).toContain('--stdin');
    expect(set?.args[set.args.indexOf('--service') + 1]).toBe('kit');
    expect(set?.input).toBe(RESEND_KEY);
    for (const call of calls) {
      expect(call.args.join(' ')).not.toContain(RESEND_KEY);
      expect(call.env?.PROTOTYPE_EMAIL ?? '').not.toContain(RESEND_KEY);
    }
    expect(deployments.get('kit')?.length).toBe(2);
    expect(lines).toContain(`  Email:       the kit sends with resend, from ${RESEND.EMAIL_FROM}`);
    const again = fakeTools({ responses: kitResponses() });
    await new Deployment(files, again.tools).up();
    expect(again.calls).toEqual([]);
  });

  it('refuses an email setting the kit would refuse before it makes or deletes anything', async () => {
    const { files } = await initialised();
    setLines(settingsFile(files), { EMAIL_PROVIDER: 'resend', EMAIL_FROM: 'no-reply@localhost' });
    const doctor = fakeTools();
    expect(await new Deployment(files, doctor.tools).doctor()).toBe(false);
    expect(doctor.lines).toContain(
      "FIX  the kit's email: RESEND_API_KEY is empty in the secrets file: resend's API key",
    );
    expect(doctor.lines.some((l) => /^FIX {2}the kit's email: EMAIL_FROM must be on a domain verified/.test(l))).toBe(
      true,
    );
    const up = fakeTools();
    expect(await prototypeCommand(['up', files.name], files.root, up.tools)).toBe(1);
    expect(up.calls).toEqual([]);
    expect(up.lines.join('\n')).toMatch(/would keep the kit from starting[\s\S]*RESEND_API_KEY is empty/);
    writeFileSync(stateFile(files), JSON.stringify({ projectId: 'proj-1', domains: {}, done: {} }));
    const reset = fakeTools();
    expect(await prototypeCommand(['reset', files.name, '--yes'], files.root, reset.tools)).toBe(1);
    expect(reset.calls).toEqual([]);
  });

  it('up again after an edit sets what changed and deploys only the services that read it', async () => {
    const { files } = await initialised();
    await new Deployment(files, fakeTools({ responses: kitResponses() }).tools).up();
    const runAgain = async (options: Parameters<typeof fakeTools>[0] = {}) => {
      const fake = fakeTools({ sourced: [...SERVICES], ...options });
      await new Deployment(files, fake.tools).up();
      const redeployed = fake.calls.filter((c) => c.args[0] === 'redeploy').map((c) => c.args[2]);
      const set = fake.calls
        .filter((c) => c.args[0] === 'variable')
        .map((c) => `${c.args[c.args.indexOf('--service') + 1]}.${c.args[2]}`);
      const applies = appliesIn(fake.calls);
      return { ...fake, redeployed, set, applies };
    };

    // The vendor keys: set on the edge, which holds them, and the edge and the runner deploy again.
    setLines(secretsFile(files), { OPENAI_API_KEY: 'sk-not-a-real-key-for-the-tests' });
    const keys = await runAgain();
    expect(keys.set).toEqual(VENDOR_KEYS.map((name) => `edge.${name}`));
    expect(keys.applies).toEqual([]);
    expect(keys.redeployed).toEqual(['edge', 'runner']);
    expect(keys.lines).toContain('+ Changed in the files: the vendor keys. Set them, and deploy edge, runner again');
    expect((await runAgain()).calls).toEqual([]);

    // The kit's email: the key is set, an apply writes the settings, and Railway deploys the kit.
    setLines(settingsFile(files), RESEND);
    setLines(secretsFile(files), { RESEND_API_KEY: RESEND_KEY });
    const on = await runAgain();
    expect(on.set).toEqual(['kit.RESEND_API_KEY']);
    expect(
      on.applies.map((c) => [c.env?.PROTOTYPE_SOURCES, JSON.parse(c.env?.PROTOTYPE_EMAIL || 'null')?.provider]),
    ).toEqual([[SERVICES.join(','), 'resend']]);
    expect(on.calls.findIndex((c) => c.args[0] === 'variable')).toBeLessThan(
      on.calls.findIndex((c) => c.args[0] === 'config'),
    );
    expect(on.redeployed).toEqual([]);
    expect(on.deployments.get('kit')?.length).toBe(2);
    expect((await runAgain({ email: on.email() })).calls).toEqual([]);

    // Railway may start no deployment for a change of variables: up starts one after the grace period.
    setLines(settingsFile(files), { EMAIL_FROM: 'DevResponse <hello@devresponse.com>' });
    const quiet = await runAgain({ email: on.email(), noDeployOnSettings: true });
    expect(quiet.redeployed).toEqual(['kit']);
    expect(quiet.lines).toContain('  kit: no deployment yet, so one was started');

    // Turned off: the apply declares no email, which takes it off the kit. Railway's CLI refuses an
    // apply that removes variables unless it is confirmed (the fake does too).
    setLines(settingsFile(files), { EMAIL_PROVIDER: '' });
    const off = await runAgain({ email: quiet.email() });
    expect(off.set).toEqual([]);
    expect(off.applies.map((c) => c.env?.PROTOTYPE_EMAIL)).toEqual(['']);
    expect(off.applies[0]?.args).toContain('--confirm-destructive');
    expect(off.lines).toContain(
      '  Railway deletes kit.EMAIL_PROVIDER, kit.EMAIL_FROM, kit.RESEND_API_KEY, which the files no longer give',
    );
    expect(off.deployments.get('kit')?.length).toBe(2);
  });

  it('up again on a deployment made before it kept track sets both groups once, then nothing', async () => {
    const { files } = await initialised();
    await new Deployment(files, fakeTools({ responses: kitResponses() }).tools).up();
    const state = JSON.parse(readFileSync(stateFile(files), 'utf8')) as Record<string, unknown>;
    expect(Object.keys(state.operator as object).sort()).toEqual(['email', 'keys', 'ui-storage', 'voice']);
    delete state.operator;
    writeFileSync(stateFile(files), JSON.stringify(state));
    const dry = fakeTools({ sourced: [...SERVICES] });
    await new Deployment(files, dry.tools, { dryRun: true }).up();
    expect(dry.calls).toEqual([]);
    expect(dry.lines).toContain(
      "~ Changed in the files: the vendor keys and the kit's email. Set them, and deploy kit, edge, runner again",
    );
    const first = fakeTools({ sourced: [...SERVICES] });
    await new Deployment(files, first.tools).up();
    expect(appliesIn(first.calls).length).toBe(1);
    expect(
      first.calls
        .filter((c) => c.args[0] === 'redeploy')
        .map((c) => c.args[2])
        .sort(),
    ).toEqual(['edge', 'kit', 'runner']);
    const second = fakeTools({ sourced: [...SERVICES] });
    await new Deployment(files, second.tools).up();
    expect(second.calls).toEqual([]);
  });

  it('update deploys the migrations, applies the definition, connects, then deploys the newest images', async () => {
    const { files } = await initialised();
    const early = fakeTools();
    await expect(new Deployment(files, early.tools).update()).rejects.toThrow('run up first');
    expect(early.calls).toEqual([]);
    const first = fakeTools({ responses: kitResponses() });
    await new Deployment(files, first.tools).up();

    const dry = fakeTools({ sourced: [...SERVICES] });
    await new Deployment(files, dry.tools, { dryRun: true }).update({ postgres: true });
    expect(dry.calls).toEqual([]);

    const order = (calls: Call[]) =>
      calls.flatMap((c) =>
        c.args[0] === 'redeploy' ? [c.args[2]] : c.args[0] === 'config' && c.args[1] === 'apply' ? ['apply'] : [],
      );
    const plain = fakeTools({ sourced: [...SERVICES], responses: kitResponses() });
    await new Deployment(files, plain.tools).update();
    // Railway starts nothing for an apply that changes nothing, so update starts those three itself.
    const three = ['kit', 'edge', 'runner'];
    expect(order(plain.calls)).toEqual(['parser', 'kit-migrate', 'apply', ...three, ...three, 'kit-cron']);
    expect(appliesIn(plain.calls).map((c) => c.env?.PROTOTYPE_SOURCES)).toEqual([SERVICES.join(',')]);

    const whole = fakeTools({ sourced: [...SERVICES], responses: kitResponses() });
    expect(await prototypeCommand(['update', files.name, '--postgres'], files.root, whole.tools)).toBe(0);
    expect(order(whole.calls).slice(0, 2)).toEqual(['postgres', 'parser']);

    // Never a second Postgres beside one that is starting.
    const starting = fakeTools({ sourced: [...SERVICES], firstStatus: { postgres: 'DEPLOYING' } });
    await expect(new Deployment(files, starting.tools).update({ postgres: true })).rejects.toThrow('not running');
    expect(order(starting.calls)).toEqual([]);
    expect(await prototypeCommand(['up', files.name, '--postgres'], files.root, starting.tools)).toBe(2);
  });

  it('refuses an unknown option and a missing name', async () => {
    const { tools } = fakeTools();
    expect(await prototypeCommand(['up', 'x', '--force'], ROOT, tools)).toBe(2);
    expect(await prototypeCommand(['up'], ROOT, tools)).toBe(2);
    expect(await prototypeCommand(['keygen'], ROOT, tools)).toBe(0);
  });
});

/** An apply's hosts and the services it gives their source, as the deploy command passed them. */
const hostsAndSources = (c: Call) => [c.env?.PROTOTYPE_AUTH_HOST, c.env?.PROTOTYPE_UI_HOST, c.env?.PROTOTYPE_SOURCES];

describe('the deploy command with hosts of your own: the Voice UI', () => {
  const NEXT = { AUTH_HOST: 'dev2-auth.devresponse.com', UI_HOST: 'dev2-voice.devresponse.com' };
  const customCreates = (calls: Call[]) =>
    calls.filter((c) => c.args[0] === 'domain' && /\./.test(c.args[1] ?? '')).map((c) => c.args.slice(1, 6));

  it('up with AUTH_HOST and UI_HOST starts the kit on its host, then builds the UI, adds the hosts and registers the UI', async () => {
    const { files } = await initialised();
    setLines(settingsFile(files), HOSTS);
    const { tools, calls, lines, requests, hosts, deployments } = fakeTools({ responses: uiKitResponses() });
    await new Deployment(files, tools).up();
    const applies = appliesIn(calls);
    // Every apply carries the hosts, and none removes anything.
    expect(applies.length).toBe(7);
    for (const apply of applies) {
      expect([apply.env?.PROTOTYPE_AUTH_HOST, apply.env?.PROTOTYPE_UI_HOST]).toEqual([AUTH_HOST, UI_HOST]);
      expect(apply.args).not.toContain('--confirm-destructive');
    }
    // The first apply gives the kit its handoff key with the other secrets; it is kept like them.
    const secrets = parseEnvFile(readFileSync(secretsFile(files), 'utf8'));
    const key = secrets[HANDOFF_SECRET.name] ?? '';
    expect(JSON.parse(applies[0]?.env?.PROTOTYPE_VALUES ?? '{}')[`kit.${HANDOFF_SECRET.name}`]).toBe(key);
    expect((JSON.parse(key) as { crv?: string }).crv).toBe('Ed25519');
    expect(key).not.toBe(secrets.API_JWT_PRIVATE_KEY);
    const set = calls.find((c) => c.args[0] === 'variable' && c.args[2] === HANDOFF_SECRET.name);
    expect(set?.input).toBe(key);
    // The UI gets its source last, once everything else is up.
    expect(applies.at(-1)?.env?.PROTOTYPE_SOURCES).toBe(`${SERVICES.join(',')},voice-ui`);
    expect(deployments.get('voice-ui')?.length).toBe(1);
    expect(deployments.get('kit')?.length).toBe(2);
    expect(customCreates(calls)).toEqual([
      [AUTH_HOST, '--service', 'kit', '--port', '3000'],
      [UI_HOST, '--service', 'voice-ui', '--port', '3000'],
    ]);
    expect(hosts).toEqual({ [AUTH_HOST]: 'kit', [UI_HOST]: 'voice-ui' });
    // The kit is reached on Railway's domain, which needs no DNS, and every call but a health check
    // names the kit's own origin, which is all its origin checks trust.
    const toKit = requests.filter((r) => r.url.includes('/api/'));
    expect(toKit.length).toBeGreaterThan(0);
    for (const r of toKit) expect(r.url.startsWith('https://kit-x1.up.railway.app/')).toBe(true);
    const calledKit = toKit.filter((r) => !r.url.includes('/api/health/'));
    expect(calledKit.map((r) => new URL(r.url).pathname)).toEqual([
      '/api/auth/sign-in/email',
      '/api/v1/me',
      '/api/v1/admin/oauth-clients',
      '/api/v1/admin/oauth-clients',
      '/api/auth/sign-in/email',
      '/api/administrator/enterprise-apps',
    ]);
    for (const r of calledKit) expect(r.headers.origin).toBe(`https://${AUTH_HOST}`);
    const app = requests.find((r) => r.method === 'POST' && r.url.endsWith('/api/administrator/enterprise-apps'));
    expect(JSON.parse(app?.body ?? '{}')).toEqual({
      id: 'voice',
      label: 'DevResponse Voice',
      origin: `https://${UI_HOST}`,
      subdomain: 'dev-voice',
      sso_audience: 'devresponse-app:voice',
      status: 'available',
    });
    expect(app?.headers.cookie).toContain('session_token');
    // The DNS records, as Railway names them, and where the prototype is.
    expect(lines).toContain(`    ${AUTH_HOST}, in the DNS zone devresponse.com:`);
    expect(lines.some((l) => /^ {6}CNAME +dev-auth +kit-target\.up\.railway\.app$/.test(l))).toBe(true);
    expect(lines.some((l) => /^ {6}TXT +_railway-verify\.dev-voice +railway-verify=token-voice-ui$/.test(l))).toBe(
      true,
    );
    expect(lines).toContain(
      `  Kit (admin): https://${AUTH_HOST}  sign in as admin@example.com, password SEED_ADMIN_PASSWORD in ${secretsFile(files)}`,
    );
    expect(lines).toContain(`  Voice UI:    https://${UI_HOST}  (the kit's app switcher lists it too)`);
    expect(lines).toContain("  the kit's app switcher lists the Voice UI (app voice, registered)");
    const state = JSON.parse(readFileSync(stateFile(files), 'utf8')) as {
      ui: unknown;
      done: Record<string, string>;
    };
    expect(state.ui).toEqual({
      authHost: AUTH_HOST,
      uiHost: UI_HOST,
      hosts: { [AUTH_HOST]: 'kit', [UI_HOST]: 'voice-ui' },
    });
    expect(state.done.ui).toBeDefined();

    // Run again: nothing to do, and the summary only reads the hosts' DNS, now in place.
    const again = fakeTools({
      responses: uiKitResponses(),
      sourced: [...SERVICES, 'voice-ui'],
      site: SITE,
      hosts,
      dnsInPlace: true,
    });
    await new Deployment(files, again.tools).up();
    expect(again.calls.map((c) => c.args.slice(0, 2).join(' '))).toEqual(['domain status', 'domain status']);
    expect(again.lines.some((l) => l.startsWith('  DNS:'))).toBe(false);
  });

  it('up with AUTH_HOST and UI_HOST on a deployment made without them moves the kit, the edge and the runner, then builds the UI', async () => {
    const { files } = await initialised();
    await new Deployment(files, fakeTools({ responses: kitResponses() }).tools).up();
    setLines(settingsFile(files), HOSTS);
    const dry = fakeTools({ sourced: [...SERVICES] });
    await new Deployment(files, dry.tools, { dryRun: true }).up();
    expect(dry.calls).toEqual([]);
    const fake = fakeTools({ responses: uiKitResponses(), sourced: [...SERVICES] });
    await new Deployment(files, fake.tools).up();
    const title = `+ The kit at https://${AUTH_HOST}, then the Voice UI at https://${UI_HOST}, which Railway builds from devresponse/devresponseapps`;
    expect(dry.lines).toContain(title.replace(/^\+/, '~'));
    expect(fake.lines).toContain(title);
    const applies = appliesIn(fake.calls);
    expect(applies.map(hostsAndSources)).toEqual([
      [AUTH_HOST, UI_HOST, SERVICES.join(',')],
      [AUTH_HOST, UI_HOST, `${SERVICES.join(',')},voice-ui`],
    ]);
    // The apply that gives the kit its host brings its handoff key, and no other secret.
    const values = JSON.parse(applies[0]?.env?.PROTOTYPE_VALUES ?? '{}') as Record<string, string>;
    expect(Object.keys(values)).toEqual([`kit.${HANDOFF_SECRET.name}`]);
    expect(parseEnvFile(readFileSync(secretsFile(files), 'utf8'))[HANDOFF_SECRET.name]).toBe(
      values[`kit.${HANDOFF_SECRET.name}`],
    );
    // Railway deploys the services that read the hosts once more each, and builds the UI once.
    const count = (service: string) => fake.deployments.get(service)?.length;
    expect(['postgres', 'kit', 'edge', 'runner', 'voice-ui', 'kit-cron'].map(count)).toEqual([1, 2, 2, 2, 1, 1]);
    // The hosts and their records come right after that apply, while the services deploy.
    const created = fake.calls.findIndex((c) => c.args[0] === 'domain' && c.args[1] === AUTH_HOST);
    expect(created).toBeGreaterThan(fake.calls.indexOf(applies[0] as Call));
    expect(created).toBeLessThan(fake.calls.indexOf(applies[1] as Call));
    expect(fake.hosts).toEqual({ [AUTH_HOST]: 'kit', [UI_HOST]: 'voice-ui' });
    expect(fake.lines).toContain(
      `  DNS:         waiting for these records at ${DOMAIN}'s DNS provider. Until they resolve, the kit and the UI don't answer at ${AUTH_HOST} and ${UI_HOST}, no browser can sign in to the kit on Railway's domain either (its cookie is for ${DOMAIN}), and Voice can't check the kit's tokens (it reads the kit's keys from https://${AUTH_HOST}). Run status to check.`,
    );
  });

  it('keeps the hosts on every later apply, such as an email change', async () => {
    const { files } = await initialised();
    setLines(settingsFile(files), HOSTS);
    const first = fakeTools({ responses: uiKitResponses() });
    await new Deployment(files, first.tools).up();
    setLines(settingsFile(files), RESEND);
    setLines(secretsFile(files), { RESEND_API_KEY: RESEND_KEY });
    const fake = fakeTools({ sourced: [...SERVICES, 'voice-ui'], site: SITE, hosts: first.hosts });
    await new Deployment(files, fake.tools).up();
    const applies = appliesIn(fake.calls);
    expect(applies.map(hostsAndSources)).toEqual([[AUTH_HOST, UI_HOST, `${SERVICES.join(',')},voice-ui`]]);
    // Turning the email on removes nothing, so nothing needs confirming.
    expect(applies[0]?.args).not.toContain('--confirm-destructive');
    expect(fake.site()).toBe(`${AUTH_HOST} ${UI_HOST}`);
  });

  it("moves the kit and the UI when their hosts change, deletes the old hosts and points the kit's app at the new origin", async () => {
    const { files } = await initialised();
    setLines(settingsFile(files), HOSTS);
    const first = fakeTools({ responses: uiKitResponses() });
    await new Deployment(files, first.tools).up();
    setLines(settingsFile(files), NEXT);
    const fake = fakeTools({
      responses: uiKitResponses(409),
      sourced: [...SERVICES, 'voice-ui'],
      site: SITE,
      hosts: first.hosts,
    });
    await new Deployment(files, fake.tools).up();
    // One apply: the UI has its source already, and deploys again with its new settings.
    const applies = appliesIn(fake.calls);
    expect(applies.map(hostsAndSources)).toEqual([[NEXT.AUTH_HOST, NEXT.UI_HOST, `${SERVICES.join(',')},voice-ui`]]);
    expect(['kit', 'edge', 'runner', 'voice-ui'].map((s) => fake.deployments.get(s)?.length)).toEqual([2, 2, 2, 2]);
    expect(fake.calls.filter((c) => c.args[1] === 'delete').map((c) => c.args.slice(2, 5))).toEqual([
      [AUTH_HOST, '--service', 'kit'],
      [UI_HOST, '--service', 'voice-ui'],
    ]);
    expect(fake.lines).toContain(`  ${AUTH_HOST}: deleted, as AUTH_HOST or UI_HOST changed`);
    expect(fake.hosts).toEqual({ [NEXT.AUTH_HOST]: 'kit', [NEXT.UI_HOST]: 'voice-ui' });
    const patch = fake.requests.find((r) => r.method === 'PATCH');
    expect(patch?.url).toBe('https://kit-x1.up.railway.app/api/administrator/enterprise-apps/voice');
    expect(patch?.headers.origin).toBe(`https://${NEXT.AUTH_HOST}`);
    expect(JSON.parse(patch?.body ?? '{}')).toEqual({
      label: 'DevResponse Voice',
      origin: `https://${NEXT.UI_HOST}`,
      subdomain: 'dev2-voice',
      sso_audience: 'devresponse-app:voice',
      status: 'available',
    });
    expect(fake.lines).toContain("  the kit's app switcher lists the Voice UI (app voice, updated)");
  });

  it('refuses emptied hosts on a deployment with the UI, and says how to go on', async () => {
    const { files } = await initialised();
    setLines(settingsFile(files), HOSTS);
    const first = fakeTools({ responses: uiKitResponses() });
    await new Deployment(files, first.tools).up();
    setLines(settingsFile(files), { AUTH_HOST: '', UI_HOST: '' });
    const fake = fakeTools({ sourced: [...SERVICES, 'voice-ui'], site: SITE, hosts: first.hosts });
    expect(await prototypeCommand(['up', files.name], files.root, fake.tools)).toBe(1);
    expect(fake.calls).toEqual([]);
    expect(fake.lines.join('\n')).toContain(
      `but the kit and the Voice UI of "voice-demo" are at ${AUTH_HOST} and ${UI_HOST}. Set AUTH_HOST=${AUTH_HOST} and UI_HOST=${UI_HOST} again, or run reset`,
    );
    const doctor = fakeTools();
    expect(await new Deployment(files, doctor.tools).doctor()).toBe(false);
    expect(doctor.lines).toContain(
      `FIX  AUTH_HOST and UI_HOST are empty, but the kit and the UI are at ${AUTH_HOST} and ${UI_HOST}: set them again, or run reset to deploy without the UI`,
    );
  });

  it("stops at a UI build that fails, names the build logs and GitHub's access, and goes on from there", async () => {
    const { files } = await initialised();
    setLines(settingsFile(files), HOSTS);
    const failed = fakeTools({ responses: uiKitResponses(), firstStatus: { 'voice-ui': 'FAILED' } });
    expect(await prototypeCommand(['up', files.name], files.root, failed.tools)).toBe(1);
    expect(failed.lines.join('\n')).toContain(
      "voice-ui's deployment voice-ui-0 ended FAILED. Look at its build and deploy logs in Railway (a build that can't fetch devresponse/devresponseapps needs Railway's GitHub app to have access to it), then run up again.",
    );
    expect(failed.requests.some((r) => r.url.includes('enterprise-apps'))).toBe(false);
    const again = fakeTools({
      responses: uiKitResponses(),
      sourced: [...SERVICES, 'voice-ui'],
      site: SITE,
      hosts: failed.hosts,
      firstStatus: { 'voice-ui': 'FAILED' },
    });
    expect(await prototypeCommand(['up', files.name], files.root, again.tools)).toBe(0);
    expect(again.calls.filter((c) => c.args[0] === 'config')).toEqual([]);
    expect(customCreates(again.calls)).toEqual([]);
    expect(again.calls.filter((c) => c.args[0] === 'redeploy').map((c) => c.args[2])).toEqual(['voice-ui']);
    expect(again.requests.some((r) => r.method === 'POST' && r.url.includes('enterprise-apps'))).toBe(true);
  });

  it("says that Railway's GitHub app needs the UI's repository when the apply giving the UI its source is refused", async () => {
    const { files } = await initialised();
    setLines(settingsFile(files), HOSTS);
    const fake = fakeTools({ responses: uiKitResponses(), noGitHubAccess: true });
    const error = await new Deployment(files, fake.tools).up().catch((e: Error) => e);
    expect(String(error)).toContain('railway config apply failed');
    expect(String(error)).toContain(
      "The Voice UI's source is devresponse/devresponseapps on GitHub: Railway's GitHub app needs access to it",
    );
    // The hosts are made, and the next run goes on from the UI's source.
    expect(fake.hosts).toEqual({ [AUTH_HOST]: 'kit', [UI_HOST]: 'voice-ui' });
    const again = fakeTools({
      responses: uiKitResponses(),
      sourced: SERVICES,
      site: SITE,
      hosts: fake.hosts,
    });
    await new Deployment(files, again.tools).up();
    expect(again.lines).toContain("  the kit's app switcher lists the Voice UI (app voice, registered)");
  });

  it("tries the UI's registration again while the kit still refuses its new origin (403)", async () => {
    const { files } = await initialised();
    setLines(settingsFile(files), HOSTS);
    let signIns = 0;
    const ok = kitResponses()['/api/auth/sign-in/email'] as () => Response;
    const responses = {
      ...uiKitResponses(),
      // The first sign-in is the connect step's; the next two meet the kit's previous deployment.
      '/api/auth/sign-in/email': () => {
        signIns += 1;
        return signIns === 2 || signIns === 3 ? new Response('{}', { status: 403 }) : ok();
      },
    };
    const fake = fakeTools({ responses });
    await new Deployment(files, fake.tools).up();
    expect(signIns).toBe(4);
    expect(fake.lines).toContain("  the kit's app switcher lists the Voice UI (app voice, registered)");
  });

  it("finishes when Railway won't say a host's DNS records, and says where to see them", async () => {
    const { files } = await initialised();
    setLines(settingsFile(files), HOSTS);
    const fake = fakeTools({ responses: uiKitResponses(), dnsStatusFails: true });
    await new Deployment(files, fake.tools).up();
    expect(fake.lines).toContain("  the kit's app switcher lists the Voice UI (app voice, registered)");
    expect(fake.lines).toContain(
      `    ${UI_HOST}: Railway gave no DNS records for it here. See them with \`railway domain status ${UI_HOST} --service voice-ui\`, or in Railway under voice-ui, Settings, Networking`,
    );
    expect(fake.lines).toContain(`  Voice UI:    https://${UI_HOST}  (the kit's app switcher lists it too)`);
    const state = JSON.parse(readFileSync(stateFile(files), 'utf8')) as { done: Record<string, string> };
    expect(state.done.ui).toBeDefined();
  });

  it('status lists the UI step, and checks each host and its DNS', async () => {
    const { files } = await initialised();
    setLines(settingsFile(files), HOSTS);
    const first = fakeTools({ responses: uiKitResponses() });
    await new Deployment(files, first.tools).up();
    const fake = fakeTools({
      sourced: [...SERVICES, 'voice-ui'],
      site: SITE,
      hosts: first.hosts,
      dnsInPlace: true,
    });
    await new Deployment(files, fake.tools).status();
    expect(fake.lines.some((l) => /^ {2}done {2}ui /.test(l))).toBe(true);
    expect(fake.lines).toContain(`  voice-ui: https://${UI_HOST}/api/health/ready -> HTTP 200`);
    expect(fake.lines).toContain(`    ${UI_HOST}: DNS in place, certificate valid`);
  });

  it('doctor checks AUTH_HOST and UI_HOST and says what the UI needs', async () => {
    const { files } = await initialised();
    setLines(settingsFile(files), HOSTS);
    const good = fakeTools();
    await new Deployment(files, good.tools).doctor();
    expect(good.lines).toContain(
      `ok   the Voice UI: https://${UI_HOST}, and the kit at https://${AUTH_HOST} (up prints the DNS records they need)`,
    );
    expect(
      good.lines.some((l) => l.startsWith('note Railway builds the Voice UI from GitHub, devresponse/devresponseapps')),
    ).toBe(true);
    expect(good.lines).toContain(
      `note the kit's sign-in cookie is for .${DOMAIN}, so every site under ${DOMAIN} gets it, and a browser is signed in to one kit under ${DOMAIN} at a time: use a browser profile of its own for each (the guide, "The Voice UI")`,
    );
    expect(good.lines.some((l) => l.startsWith('FIX  the Voice UI'))).toBe(false);
    setLines(settingsFile(files), { AUTH_HOST: 'dev-auth.up.railway.app' });
    const bad = fakeTools();
    expect(await new Deployment(files, bad.tools).doctor()).toBe(false);
    expect(
      bad.lines.some(
        (l) =>
          l.startsWith('FIX  the Voice UI: In ') &&
          l.includes('AUTH_HOST dev-auth.up.railway.app is under railway.app'),
      ),
    ).toBe(true);
    const up = fakeTools();
    expect(await prototypeCommand(['up', files.name], files.root, up.tools)).toBe(1);
    expect(up.calls).toEqual([]);
  });

  it('refuses DOMAIN, which named the hosts before, and says what to set instead', async () => {
    const { files } = await initialised();
    setLines(settingsFile(files), { DOMAIN });
    const doctor = fakeTools();
    expect(await new Deployment(files, doctor.tools).doctor()).toBe(false);
    const refusal = `is no longer read: the kit's and the Voice UI's hosts are AUTH_HOST and UI_HOST now, such as AUTH_HOST=${AUTH_HOST} and UI_HOST=${UI_HOST}`;
    expect(doctor.lines.some((l) => l.startsWith('FIX  the Voice UI: DOMAIN in') && l.includes(refusal))).toBe(true);
    const up = fakeTools();
    expect(await prototypeCommand(['up', files.name], files.root, up.tools)).toBe(1);
    expect(up.calls).toEqual([]);
    expect(up.lines.join('\n')).toContain(refusal);
    // An empty DOMAIN, as a settings file made before AUTH_HOST and UI_HOST has it, is read as no line.
    setLines(settingsFile(files), { DOMAIN: '', ...HOSTS });
    const fixed = fakeTools();
    await new Deployment(files, fixed.tools).doctor();
    expect(fixed.lines.some((l) => l.startsWith('FIX  the Voice UI'))).toBe(false);
    expect(fixed.lines.some((l) => l.startsWith(`ok   the Voice UI: https://${UI_HOST}`))).toBe(true);
  });

  it('refuses KIT_HOST, which AUTH_HOST was called at first, and says how to rename it', async () => {
    const { files } = await initialised();
    setLines(settingsFile(files), { KIT_HOST: AUTH_HOST, UI_HOST });
    const refusal = `is AUTH_HOST now: change that line to AUTH_HOST=${AUTH_HOST}`;
    const doctor = fakeTools();
    expect(await new Deployment(files, doctor.tools).doctor()).toBe(false);
    expect(doctor.lines.some((l) => l.startsWith('FIX  the Voice UI: KIT_HOST in') && l.includes(refusal))).toBe(true);
    const up = fakeTools();
    expect(await prototypeCommand(['up', files.name], files.root, up.tools)).toBe(1);
    expect(up.calls).toEqual([]);
    expect(up.lines.join('\n')).toContain(refusal);
    // Renamed, and with the old line left empty, it is read as it should be.
    setLines(settingsFile(files), { KIT_HOST: '', AUTH_HOST });
    const fixed = fakeTools();
    await new Deployment(files, fixed.tools).doctor();
    expect(fixed.lines.some((l) => l.startsWith('FIX  the Voice UI'))).toBe(false);
    expect(
      fixed.lines.some((l) =>
        l.startsWith(`ok   the Voice UI: https://${UI_HOST}, and the kit at https://${AUTH_HOST}`),
      ),
    ).toBe(true);
  });

  it('moves a deployment made with DOMAIN to AUTH_HOST and UI_HOST, and deletes its old hosts', async () => {
    const { files } = await initialised();
    const OLD = 'proto.devresponse.com';
    setLines(settingsFile(files), HOSTS);
    await new Deployment(files, fakeTools({ responses: uiKitResponses() }).tools).up();
    // The state file as the deploy command kept it while DOMAIN named the hosts.
    const path = stateFile(files);
    const state = JSON.parse(readFileSync(path, 'utf8')) as { ui: unknown };
    const oldHosts = { [`kit.${OLD}`]: 'kit', [`voice.${OLD}`]: 'voice-ui' };
    state.ui = { domain: OLD, hosts: oldHosts };
    writeFileSync(path, JSON.stringify(state));
    const fake = fakeTools({
      responses: uiKitResponses(409),
      sourced: [...SERVICES, 'voice-ui'],
      site: { authHost: `kit.${OLD}`, uiHost: `voice.${OLD}` },
      hosts: oldHosts,
    });
    await new Deployment(files, fake.tools).up();
    expect(fake.lines).toContain(
      `+ The kit at https://${AUTH_HOST}, then the Voice UI at https://${UI_HOST}, which Railway builds from devresponse/devresponseapps`,
    );
    expect(fake.calls.filter((c) => c.args[1] === 'delete').map((c) => c.args[2])).toEqual([
      `kit.${OLD}`,
      `voice.${OLD}`,
    ]);
    expect(fake.hosts).toEqual({ [AUTH_HOST]: 'kit', [UI_HOST]: 'voice-ui' });
    expect(appliesIn(fake.calls).map(hostsAndSources)).toEqual([
      [AUTH_HOST, UI_HOST, `${SERVICES.join(',')},voice-ui`],
    ]);
  });

  it("reads a state file's UI hosts, and those of one written while KIT_HOST or DOMAIN named them", () => {
    const hosts = { [AUTH_HOST]: 'kit' };
    expect(uiStateFrom({ authHost: AUTH_HOST, uiHost: UI_HOST, hosts })).toEqual({
      authHost: AUTH_HOST,
      uiHost: UI_HOST,
      hosts,
    });
    // Written while the kit's host was named KIT_HOST.
    expect(uiStateFrom({ kitHost: AUTH_HOST, uiHost: UI_HOST, hosts })).toEqual({
      authHost: AUTH_HOST,
      uiHost: UI_HOST,
      hosts,
    });
    expect(uiStateFrom({ domain: 'proto.devresponse.com', hosts })).toEqual({
      authHost: 'kit.proto.devresponse.com',
      uiHost: 'voice.proto.devresponse.com',
      hosts,
    });
    expect(uiStateFrom({ domain: '' })).toBeUndefined();
    expect(uiStateFrom(undefined)).toBeUndefined();
    expect(uiStateFrom('x')).toBeUndefined();
  });

  it('reset deploys the UI again on the same hosts, and says they need new DNS records', async () => {
    const { files } = await initialised();
    setLines(settingsFile(files), HOSTS);
    await new Deployment(files, fakeTools({ responses: uiKitResponses() }).tools).up();
    const reset = fakeTools({ responses: uiKitResponses() });
    expect(await prototypeCommand(['reset', files.name, '--yes'], files.root, reset.tools)).toBe(0);
    expect(
      reset.lines.some((l) =>
        l.startsWith(`The new project's hosts, ${AUTH_HOST} and ${UI_HOST}, need new DNS records`),
      ),
    ).toBe(true);
    expect(reset.hosts).toEqual({ [AUTH_HOST]: 'kit', [UI_HOST]: 'voice-ui' });
    expect(reset.requests.some((r) => r.method === 'POST' && r.url.includes('enterprise-apps'))).toBe(true);
  });
});

describe("the deploy command with Voice's own settings: storage, email, alerts and the trunk", () => {
  const STORAGE = {
    R2_ACCOUNT_ID: R2_ACCOUNT,
    R2_BUCKET: 'voice-files-demo',
    R2_DELETION_LOG_BUCKET: 'voice-deletion-log-demo',
  };
  // Made up, in no real key's form.
  const STORAGE_KEYS = {
    R2_ACCESS_KEY_ID: 'made-up-files-key-id',
    R2_SECRET_ACCESS_KEY: 'made-up-files-secret',
    R2_DELETION_LOG_ACCESS_KEY_ID: 'made-up-log-key-id',
    R2_DELETION_LOG_SECRET_ACCESS_KEY: 'made-up-log-secret',
  };
  const SENDER = 'DevResponse <alerts@devresponse.com>';
  const SES = { SES_FROM: SENDER };
  const SES_KEYS = { SES_ACCESS_KEY_ID: 'made-up-ses-key-id', SES_SECRET_ACCESS_KEY: 'made-up-ses-secret' };
  const SECRET_SETTINGS = [
    'R2_ACCESS_KEY_ID',
    'R2_SECRET_ACCESS_KEY',
    'R2_DELETION_LOG_ACCESS_KEY_ID',
    'R2_DELETION_LOG_SECRET_ACCESS_KEY',
    'RESEND_API_KEY',
    'SES_ACCESS_KEY_ID',
    'SES_SECRET_ACCESS_KEY',
    'POSTMARK_SERVER_TOKEN',
    'ANTHROPIC_API_KEY',
    'STRIPE_SECRET_KEY',
    'STRIPE_WEBHOOK_SECRET',
    'AUTHORIZENET_API_LOGIN_ID',
    'AUTHORIZENET_TRANSACTION_KEY',
    'AUTHORIZENET_SIGNATURE_KEY',
  ];
  const STORAGE_NAMES = [
    'R2_ACCOUNT_ID',
    'R2_BUCKET',
    'R2_ACCESS_KEY_ID',
    'R2_SECRET_ACCESS_KEY',
    'R2_DELETION_LOG_BUCKET',
    'R2_DELETION_LOG_ACCESS_KEY_ID',
    'R2_DELETION_LOG_SECRET_ACCESS_KEY',
  ];
  const setOn = (calls: Call[], verb: 'set' | 'delete') =>
    calls
      .filter((c) => c.args[0] === 'variable' && c.args[1] === verb)
      .map((c) => `${c.args[c.args.indexOf('--service') + 1]}.${c.args[2]}`);

  it("init's files list each of Voice's settings, empty, and the secret ones only in the secrets file", async () => {
    const { files } = await initialised();
    const settings = parseEnvFile(readFileSync(settingsFile(files), 'utf8'));
    const secrets = parseEnvFile(readFileSync(secretsFile(files), 'utf8'));
    for (const name of VOICE_FILE_SETTINGS) {
      const secret = SECRET_SETTINGS.includes(name);
      expect({ name, settings: settings[name], secrets: secrets[name] }).toEqual({
        name,
        settings: secret ? undefined : '',
        secrets: secret ? '' : undefined,
      });
    }
  });

  it('gives a new deployment its storage and email from the first apply, each on the edge on standard input', async () => {
    const { files } = await initialised();
    setLines(settingsFile(files), { ...HOSTS, ...STORAGE, ...SES });
    setLines(secretsFile(files), { ...STORAGE_KEYS, ...SES_KEYS });
    const { tools, calls, lines, deployments } = fakeTools({ responses: uiKitResponses() });
    await new Deployment(files, tools).up();
    const given: Record<string, string> = { ...STORAGE, ...STORAGE_KEYS, ...SES, ...SES_KEYS };
    const applies = appliesIn(calls);
    const values = JSON.parse(applies[0]?.env?.PROTOTYPE_VALUES ?? '{}') as Record<string, string>;
    for (const [name, value] of Object.entries(given)) {
      expect({ name, value: values[`edge.${name}`] }).toEqual({ name, value });
      const set = calls.find((c) => c.args[0] === 'variable' && c.args[2] === name);
      expect({ name, service: set?.args[set.args.indexOf('--service') + 1], input: set?.input }).toEqual({
        name,
        service: 'edge',
        input: value,
      });
    }
    // Nothing that isn't in the files: the parts left empty stay unset.
    expect(Object.keys(values).filter((key) => /^edge\.(POSTMARK|ANTHROPIC|OBSERVABILITY)_/.test(key))).toEqual([]);
    // No secret is ever on a command line.
    for (const call of calls) {
      for (const name of SECRET_SETTINGS.filter((n) => given[n])) {
        expect(call.args.join(' ')).not.toContain(given[name] ?? '');
      }
    }
    // Every apply gives the UI the storage's origin, and it starts with it.
    for (const apply of applies) expect(apply.env?.PROTOTYPE_STORAGE_ORIGINS).toBe(R2_ORIGIN);
    expect(deployments.get('voice-ui')?.length).toBe(1);
    // The files bucket's CORS rules, which let the UI's pages upload from its origin.
    const cors = JSON.parse(readFileSync(`${settingsFile(files)}.cors.json`, 'utf8'));
    expect(cors).toEqual({
      rules: [
        {
          allowed: { origins: [`https://${UI_HOST}`], methods: ['GET', 'PUT'], headers: ['content-type'] },
          maxAgeSeconds: 3600,
        },
      ],
    });
    expect(lines).toContain(
      `    npx wrangler r2 bucket cors set voice-files-demo --file ${settingsFile(files)}.cors.json`,
    );
  });

  it('refuses settings Voice would refuse, or a part given only in part, before it makes anything', async () => {
    const cases: [Record<string, string>, Record<string, string>, RegExp][] = [
      [
        { R2_BUCKET: 'voice-files-demo' },
        {},
        /R2_BUCKET is set, but R2_ACCOUNT_ID, .*R2_DELETION_LOG_SECRET_ACCESS_KEY (are|is) empty/,
      ],
      [
        { ...STORAGE, R2_ACCOUNT_ID: 'not-an-account-id' },
        STORAGE_KEYS,
        /R2_ACCOUNT_ID: a Cloudflare account ID: 32 hexadecimal characters/,
      ],
      [
        { ...STORAGE, R2_DELETION_LOG_BUCKET: 'voice-files-demo' },
        STORAGE_KEYS,
        /R2_BUCKET and R2_DELETION_LOG_BUCKET must be two buckets/,
      ],
      [
        { ...STORAGE, R2_SECRET_ACCESS_KEY: 'made-up' },
        STORAGE_KEYS,
        /R2_SECRET_ACCESS_KEY is a secret: move it to the secrets file/,
      ],
      [{ RESEND_FROM: SENDER }, {}, /RESEND_FROM is set, but RESEND_API_KEY is empty/],
      [
        { RESEND_FROM: 'alerts@example.com' },
        { RESEND_API_KEY: RESEND_KEY },
        /RESEND_FROM must be on a domain verified/,
      ],
      [{ SES_FROM: 'alerts@example.com' }, SES_KEYS, /SES_FROM must be on a domain verified/],
      [{ ...SES, SES_REGION: 'Canada' }, SES_KEYS, /SES_REGION: an AWS region/],
      [{ OBSERVABILITY_PAGE_EMAILS: 'not an address' }, {}, /OBSERVABILITY_PAGE_EMAILS: item 1 is not valid/],
      [{ ANTHROPIC_TEXT_MODEL: 'claude-haiku-5-5' }, {}, /ANTHROPIC_TEXT_MODEL is set, but ANTHROPIC_API_KEY is empty/],
    ];
    for (const [settings, secrets, why] of cases) {
      const { files } = await initialised();
      setLines(settingsFile(files), settings);
      setLines(secretsFile(files), secrets);
      const fake = fakeTools();
      await expect(new Deployment(files, fake.tools).up()).rejects.toThrow(why);
      expect({ why: String(why), calls: fake.calls }).toEqual({ why: String(why), calls: [] });
    }
  });

  it("shares one Resend key between the kit's email and Voice's, and leaves Voice's off without its sender", async () => {
    const { files } = await initialised();
    // The key is on one line of the secrets file, whoever uses it.
    expect(readFileSync(secretsFile(files), 'utf8').match(/^RESEND_API_KEY=/gm)).toHaveLength(1);
    expect(voiceSettingsFrom(RESEND, { RESEND_API_KEY: RESEND_KEY })).toEqual({ values: {}, on: [], problems: [] });
    setLines(settingsFile(files), { ...HOSTS, ...RESEND, RESEND_FROM: SENDER });
    setLines(secretsFile(files), { RESEND_API_KEY: RESEND_KEY });
    const { tools, calls, lines } = fakeTools({ responses: uiKitResponses() });
    await new Deployment(files, tools).up();
    const values = JSON.parse(appliesIn(calls)[0]?.env?.PROTOTYPE_VALUES ?? '{}') as Record<string, string>;
    expect(values).toMatchObject({
      'kit.RESEND_API_KEY': RESEND_KEY,
      'edge.RESEND_API_KEY': RESEND_KEY,
      'edge.RESEND_FROM': SENDER,
    });
    for (const call of calls) expect(call.args.join(' ')).not.toContain(RESEND_KEY);
    expect(lines).toContain(`  Voice email: Resend, from ${SENDER}`);
  });

  it("doctor names what to fix in them, and says which of Voice's parts are off", async () => {
    const { files } = await initialised();
    setLines(settingsFile(files), { ...HOSTS, R2_BUCKET: 'voice-files-demo', ...SES });
    setLines(secretsFile(files), SES_KEYS);
    const fake = fakeTools({ responses: { 'ghcr.io': new Response('{}', { status: 200 }) } });
    expect(await new Deployment(files, fake.tools).doctor()).toBe(false);
    expect(
      fake.lines.some((l) =>
        /^FIX +Voice's file storage and deletion log \(Cloudflare R2\): R2_BUCKET is set, but /.test(l),
      ),
    ).toBe(true);
    expect(fake.lines).toContain("ok   Voice's fallback email (Amazon SES): from DevResponse <alerts@devresponse.com>");
    expect(fake.lines.some((l) => /^note +Voice's email \(Resend\): off/.test(l))).toBe(true);
    expect(fake.lines.some((l) => /^note +Voice's fallback email \(Postmark\): off/.test(l))).toBe(true);
    expect(fake.lines.some((l) => /^note +Voice's pages and daily digest: off/.test(l))).toBe(true);
  });

  it('up again after an edit sets them on the edge, deletes what was emptied, and deploys only what reads them', async () => {
    const { files } = await initialised();
    setLines(settingsFile(files), HOSTS);
    const first = fakeTools({ responses: uiKitResponses() });
    await new Deployment(files, first.tools).up();
    const runAgain = async (options: Parameters<typeof fakeTools>[0] = {}) => {
      const fake = fakeTools({
        responses: uiKitResponses(),
        sourced: [...SERVICES, 'voice-ui'],
        site: SITE,
        hosts: first.hosts,
        dnsInPlace: true,
        ...options,
      });
      await new Deployment(files, fake.tools).up();
      const redeployed = fake.calls.filter((c) => c.args[0] === 'redeploy').map((c) => c.args[2]);
      const applies = appliesIn(fake.calls);
      return { ...fake, redeployed, applies };
    };

    // Storage: set on the edge, and the UI gets the storage's origin from an apply, which deploys it.
    setLines(settingsFile(files), STORAGE);
    setLines(secretsFile(files), STORAGE_KEYS);
    const on = await runAgain();
    expect(setOn(on.calls, 'set')).toEqual(STORAGE_NAMES.map((name) => `edge.${name}`));
    expect(on.applies.map((c) => c.env?.PROTOTYPE_STORAGE_ORIGINS)).toEqual([R2_ORIGIN]);
    expect(on.redeployed).toEqual(['edge', 'runner']);
    // Its deployment from before, and the one the apply made.
    expect(on.deployments.get('voice-ui')?.length).toBe(2);
    expect(on.lines).toContain(
      "+ Changed in the files: Voice's settings and the Voice UI's storage origin. Set them, and deploy edge, runner, voice-ui again",
    );
    expect((await runAgain({ storage: R2_ORIGIN })).calls.filter((c) => c.args[0] !== 'domain')).toEqual([]);

    // Voice's email alone: the edge and the runner only, no apply.
    setLines(settingsFile(files), SES);
    setLines(secretsFile(files), SES_KEYS);
    const email = await runAgain({ storage: R2_ORIGIN });
    expect(setOn(email.calls, 'set')).toEqual([
      ...STORAGE_NAMES.map((name) => `edge.${name}`),
      'edge.SES_FROM',
      'edge.SES_ACCESS_KEY_ID',
      'edge.SES_SECRET_ACCESS_KEY',
    ]);
    expect(email.applies).toEqual([]);
    expect(email.redeployed).toEqual(['edge', 'runner']);

    // Emptied: what up set is deleted from the edge, and the UI's origin goes with an apply that removes it.
    setLines(settingsFile(files), { R2_ACCOUNT_ID: '', R2_BUCKET: '', R2_DELETION_LOG_BUCKET: '' });
    setLines(secretsFile(files), Object.fromEntries(Object.keys(STORAGE_KEYS).map((name) => [name, ''])));
    const off = await runAgain({ storage: R2_ORIGIN });
    expect(setOn(off.calls, 'delete')).toEqual(STORAGE_NAMES.map((name) => `edge.${name}`));
    expect(off.applies.map((c) => c.env?.PROTOTYPE_STORAGE_ORIGINS)).toEqual(['']);
    expect(off.applies[0]?.args).toContain('--confirm-destructive');
    expect(off.redeployed).toEqual(['edge', 'runner']);
    // Deleted once: the next run has nothing to delete.
    expect((await runAgain()).calls.filter((c) => c.args[0] !== 'domain')).toEqual([]);
  });

  it('names the trunk once the vendor keys are real, so the runner makes it, and takes it away with them', async () => {
    const { files } = await initialised();
    await new Deployment(files, fakeTools({ responses: kitResponses() }).tools).up();
    const runAgain = async () => {
      const fake = fakeTools({ sourced: [...SERVICES] });
      await new Deployment(files, fake.tools).up();
      return fake;
    };
    // Made up, in the forms the checks take.
    const real = {
      OPENAI_API_KEY: 'sk-not-a-real-key-for-the-tests',
      OPENAI_PROJECT_ID: 'proj_notreal',
      OPENAI_WEBHOOK_SECRET: 'whsec_notarealsecretforthetests',
      TWILIO_ACCOUNT_SID: 'AC11111111111111111111111111111111',
      TWILIO_API_KEY_SID: 'SK11111111111111111111111111111111',
      TWILIO_API_KEY_SECRET: 'not-a-real-secret-for-the-tests',
      TWILIO_AUTH_TOKEN: 'not-a-real-token-for-the-tests',
    };
    setLines(secretsFile(files), { ...real, TWILIO_AUTH_TOKEN: '' });
    const some = await runAgain();
    expect(setOn(some.calls, 'set')).not.toContain('edge.VOICE_PLATFORM_TRUNK_NAME');
    setLines(secretsFile(files), real);
    const all = await runAgain();
    const trunk = all.calls.find((c) => c.args[2] === 'VOICE_PLATFORM_TRUNK_NAME');
    expect([trunk?.args[1], trunk?.input]).toEqual(['set', 'voice-voice-demo']);
    expect(all.lines.some((l) => l.includes('trunk voice-voice-demo'))).toBe(true);
    setLines(secretsFile(files), { TWILIO_AUTH_TOKEN: '' });
    const back = await runAgain();
    expect(setOn(back.calls, 'delete')).toEqual(['edge.VOICE_PLATFORM_TRUNK_NAME']);
    expect(back.calls.filter((c) => c.args[0] === 'redeploy').map((c) => c.args[2])).toEqual(['edge', 'runner']);
  });

  it('changes nothing on a deployment made before these settings, while the files give none', async () => {
    const { files } = await initialised();
    await new Deployment(files, fakeTools({ responses: kitResponses() }).tools).up();
    const state = JSON.parse(readFileSync(stateFile(files), 'utf8')) as { operator: Record<string, string> };
    writeFileSync(
      stateFile(files),
      JSON.stringify({ ...state, operator: { keys: state.operator.keys, email: state.operator.email } }),
    );
    const again = fakeTools({ sourced: [...SERVICES] });
    await new Deployment(files, again.tools).up();
    expect(again.calls).toEqual([]);
  });
});

describe("Railway's answers about custom hosts, and the kit's app catalog", () => {
  it('reads the records a host needs, the TXT proof until Railway has it, and lists the hosts', () => {
    const status = hostStatusFrom(
      JSON.stringify({
        domain: {
          domain: 'proto.devresponse.com',
          dnsRecords: [
            {
              recordType: 'DNS_RECORD_TYPE_CNAME',
              name: 'proto',
              requiredValue: 'x1.up.railway.app',
              status: 'DNS_RECORD_STATUS_PROPAGATED',
              zone: 'devresponse.com',
            },
          ],
          verification: {
            verified: false,
            dnsHost: '_railway-verify.proto.devresponse.com',
            token: 'railway-verify=t1',
          },
          certificate: { status: 'CERTIFICATE_STATUS_TYPE_VALIDATING_OWNERSHIP' },
        },
      }),
    );
    expect(status).toEqual({
      zone: 'devresponse.com',
      records: [
        { type: 'CNAME', name: 'proto', value: 'x1.up.railway.app', done: true },
        { type: 'TXT', name: '_railway-verify.proto', value: 'railway-verify=t1', done: false },
      ],
      verified: false,
      certificate: 'validating ownership',
    });
    expect(dnsLines('proto.devresponse.com', status, 'kit')).toEqual([
      'proto.devresponse.com, in the DNS zone devresponse.com:',
      '  CNAME  proto                   x1.up.railway.app  (in place)',
      '  TXT    _railway-verify.proto   railway-verify=t1',
    ]);
    expect(hostStatusFrom('not json')).toBeUndefined();
    expect(hostStatusFrom('{"domain":null}')).toBeUndefined();
    expect(dnsLines('a.devresponse.com', undefined, 'kit')).toEqual([
      'a.devresponse.com: Railway gave no DNS records for it here. See them with `railway domain status a.devresponse.com --service kit`, or in Railway under kit, Settings, Networking',
    ]);
    expect(hostsFrom('{"domains":[{"domain":"Kit.Proto.DevResponse.com"},{"id":"x"}]}')).toEqual([
      'kit.proto.devresponse.com',
    ]);
    expect(hostsFrom('nope')).toEqual([]);
  });

  it("says why the kit refused the UI's registration", async () => {
    const kit = {
      base: 'https://kit-x1.up.railway.app',
      origin: `https://${AUTH_HOST}`,
      email: 'a@b.co',
      password: 'p',
    };
    for (const [status, code] of [
      [400, 'origin_not_allowed'],
      [409, 'audience_taken'],
    ] as const) {
      const { tools } = fakeTools({
        responses: {
          ...kitResponses(),
          '/api/administrator/enterprise-apps': () => Response.json({ error: code }, { status }),
        },
      });
      const refused = await registerUiApp(tools.fetch, kit, `https://${UI_HOST}`).catch((e: Error) => e);
      expect(refused).toBeInstanceOf(Error);
      const message = (refused as Error).message;
      expect(message).toContain(`The kit refused to register the Voice UI at https://${UI_HOST}: HTTP ${status} `);
      expect(message).toContain(code);
    }
  });
});

describe("the kit's side of the connection", () => {
  it('signs in, reads the organization and registers the platform client with the session and the origin', async () => {
    const { tools, fetches } = fakeTools({ responses: kitResponses() });
    const result = await kitConnect(tools.fetch, 'https://kit.example', 'a@example.com', 'pw');
    expect(result).toMatchObject({
      organizationId: 'org-1',
      appUserId: 'user-1',
      client: { clientId: 'client-1' },
      plansClient: { clientId: 'client-1' },
    });
    expect(fetches).toEqual([
      'https://kit.example/api/auth/sign-in/email',
      'https://kit.example/api/v1/me',
      'https://kit.example/api/v1/admin/oauth-clients',
      'https://kit.example/api/v1/admin/oauth-clients',
    ]);
    expect(sessionToken(result.cookie)).toBe('abc.def=');
  });

  it('takes a kit that already holds the clients (409) without failing', async () => {
    const { tools } = fakeTools({ responses: kitResponses(409) });
    expect(await kitConnect(tools.fetch, 'https://kit.example', 'a@example.com', 'pw')).toMatchObject({
      client: null,
      plansClient: null,
    });
  });

  it('goes on without the client for plans on a kit that refuses it, and stops without the platform client', async () => {
    let asked = 0;
    const answers = (refused: number) => ({
      ...kitResponses(),
      '/api/v1/admin/oauth-clients': () => {
        asked += 1;
        return asked === refused
          ? Response.json({ error: 'invalid_request' }, { status: 400 })
          : Response.json({ clientId: 'client-1', clientSecret: 'client-secret-1' }, { status: 201 });
      },
    });
    const older = fakeTools({ responses: answers(2) });
    expect(await kitConnect(older.tools.fetch, 'https://kit.example', 'a@example.com', 'pw')).toMatchObject({
      client: { clientId: 'client-1' },
      plansClient: null,
    });
    asked = 0;
    const broken = fakeTools({ responses: answers(1) });
    const error = await kitConnect(broken.tools.fetch, 'https://kit.example', 'a@example.com', 'pw').catch(
      (e: Error) => e,
    );
    expect((error as Error).message).toContain('refused the platform client: HTTP 400');
  });

  it("reads Railway's answers", () => {
    expect(idFrom('{"id":"p1"}')).toBe('p1');
    expect(idFrom('{"project":{"id":"p2"}}')).toBe('p2');
    expect(idFrom('not json')).toBeUndefined();
    expect(domainFrom('{"domain":"https://Kit-Production-1a2b.up.railway.app"}')).toBe(
      'kit-production-1a2b.up.railway.app',
    );
  });
});

describe('running programs on Windows (src/run-program.ts)', () => {
  const env = { PATH: 'C:\\tools;C:\\npm', PATHEXT: '.COM;.EXE;.BAT;.CMD' };
  const npmExe = 'C:\\npm\\node_modules\\@railway\\cli\\bin\\railway.exe';

  it('leaves the command as it is outside Windows', () => {
    expect(commandFor('railway', ['up'], 'linux', env, () => true)).toEqual({ file: 'railway', args: ['up'] });
  });

  it('starts an .exe found on PATH directly', () => {
    const run = commandFor('railway', ['whoami'], 'win32', env, (f) => f === 'C:\\tools\\railway.exe');
    expect(run).toEqual({ file: 'C:\\tools\\railway.exe', args: ['whoami'] });
  });

  it("starts the .exe behind npm's .cmd shim, never a shell", () => {
    const found = new Set(['C:\\npm\\railway.cmd', npmExe]);
    const run = commandFor('railway', ['init', '--name', 'my demo'], 'win32', env, (f) => found.has(f));
    expect(run).toEqual({ file: npmExe, args: ['init', '--name', 'my demo'] });
    expect(() => commandFor('railway', [], 'win32', env, (f) => f === 'C:\\npm\\railway.cmd')).toThrow(
      /no railway\.exe beside it/,
    );
  });

  it("names the resolved .exe in _, where Railway's IaC SDK looks for the CLI to check its version", () => {
    const run = { file: npmExe, args: ['config', 'apply'] };
    expect(childEnv(run, { PATH: 'x' }, 'win32')).toEqual({ PATH: 'x', _: npmExe });
    expect(childEnv({ file: 'railway', args: [] }, { PATH: 'x' }, 'win32')).toEqual({ PATH: 'x' });
    expect(childEnv(run, { PATH: 'x', _: '/usr/bin/bun' }, 'linux')).toEqual({ PATH: 'x', _: '/usr/bin/bun' });
  });

  it("leaves a program it can't find to spawnSync, which reports ENOENT", () => {
    expect(commandFor('railway', [], 'win32', env, () => false).file).toBe('railway');
  });
});

describe('the hint for a missing install (infra/src/cli.ts)', () => {
  it('names the missing package and asks for bun install', () => {
    const bun = installHint(
      new Error("Cannot find module '@devresponse/voice-db' from 'C:\\repo\\infra\\src\\cli.ts'"),
    );
    expect(bun).toContain('@devresponse/voice-db is missing');
    expect(bun).toContain('bun install');
    const node = Object.assign(new Error("Cannot find package '@devresponse/voice-contracts' imported from /x"), {
      code: 'ERR_MODULE_NOT_FOUND',
    });
    expect(installHint(node)).toContain('@devresponse/voice-contracts');
    expect(installHint(new Error('the deletion log copy x is not a folder'))).toBeNull();
  });
});

describe('the migrations wait for a database that is still starting (railway/migrate.sh)', () => {
  // A fake `bun` that fails as told for its first runs, then migrates.
  function runScript(failures: string[]): { status: number | null; output: string; runs: number } {
    const dir = mkdtempSync(join(tmpdir(), 'voice-migrate-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(dir, 'failures'), failures.join('\n') + (failures.length ? '\n' : ''));
    writeFileSync(
      join(bin, 'bun'),
      [
        '#!/bin/sh',
        `n=$(cat "${dir}/runs" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "${dir}/runs"`,
        `line=$(sed -n "\${n}p" "${dir}/failures")`,
        'if [ -n "$line" ]; then echo "$line" >&2; exit 1; fi',
        'echo "migrations applied"',
      ].join('\n'),
      { mode: 0o755 },
    );
    const result = spawnSync('sh', [join(process.cwd(), 'infra/railway/migrate.sh')], {
      encoding: 'utf8',
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        MIGRATE_APP_DIR: dir,
        MIGRATE_WAIT_SECONDS: '2',
        MIGRATE_RETRY_SECONDS: '1',
      },
    });
    const runs = Number(readFileSync(join(dir, 'runs'), 'utf8'));
    return { status: result.status, output: `${result.stdout}${result.stderr}`, runs };
  }

  it('tries again while Postgres refuses connections, then migrates', () => {
    const result = runScript([
      'error: connect ECONNREFUSED 10.0.0.5:5432',
      'FATAL: the database system is starting up',
    ]);
    expect(result.status).toBe(0);
    expect(result.runs).toBe(3);
    expect(result.output).toContain('migrations applied');
  });

  it('stops at once on any other failure, and after the wait runs out', () => {
    const other = runScript(['error: relation "x" already exists']);
    expect(other.status).toBe(1);
    expect(other.runs).toBe(1);
    const down = runScript(Array(10).fill('error: connect ECONNREFUSED 10.0.0.5:5432'));
    expect(down.status).toBe(1);
    expect(down.runs).toBe(3);
  });
});
