// The prototype: DevResponse Kit and DevResponse Voice in ONE Railway project, on ONE Postgres 18
// server, for demos and tests (docs/deployment/railway-prototype.md). Staging and production are
// unchanged (src/topology.ts, railway/project.ts): the prototype is a third, separate layout.
//
// Plain data, like src/topology.ts: infra/railway/prototype.ts turns it into Railway's project
// definition, src/prototype-compose.ts into the Docker Compose file CI boots on every pull request
// (src/prototype-check.ts), and src/prototype-deploy.ts deploys it. infra/test/prototype.test.ts
// holds it to the rules below.
//
// The rules it keeps:
//   - Two databases on one server: `voice` (owned by the `voice` login) and `kit` (owned by `kit`),
//     made by the Postgres image (infra/postgres/initdb/20-kit.sh). Voice never gets the kit's
//     database URL, and the kit never gets Voice's (AGENTS.md, "Two databases"; design 6.4, NF-15).
//   - Every image is one CI checked and published to GitHub's registry (ci.yml, prototype.yml), so
//     Railway builds nothing and the project can become a Railway template as it is.
//   - No secret in this file: a secret is `'kept'` (set by the deploy command, kept by Railway) or a
//     reference to the one service that holds it.

import type { DiscoveredEnv } from '@devresponse/voice-core';
import { IMAGE, PORT, type Role, serviceVariables, type VariableSpec } from './topology.ts';

export type { VariableSpec };

/**
 * The kit's repository and the commit CI builds the prototype's kit images from, with the kit's own
 * Dockerfile (railway/prototype-kit.json; docs/deployment/railway-prototype.md, "Moving the kit").
 * The daily run also builds the kit's newest commit, so a kit change that breaks the prototype shows
 * before anyone moves the pin.
 */
export const KIT_PIN_FILE = 'infra/railway/prototype-kit.json';
export const KIT_REPOSITORY = 'https://github.com/devresponse/devresponsekit.git';

/** The tags CI moves to main's newest checked prototype images (prototype.yml). */
export const PROTOTYPE_TAGS = {
  voice: 'main-bun',
  postgres: 'main-postgres',
  kit: 'main-kit',
  kitMigrate: 'main-kit-migrate',
} as const;
export type ImageKey = keyof typeof PROTOTYPE_TAGS;

export const imageRef = (key: ImageKey): string => `${IMAGE}:${PROTOTYPE_TAGS[key]}`;

/**
 * How long Railway retries a service's health check before it fails the deployment (Railway's own
 * default). A deployment holds one of the workspace's deploy slots (3 on Hobby) until then, so a
 * deployment that cannot start, such as the first one of a service that needs the public domains,
 * keeps the next wave waiting for this long at most.
 */
export const HEALTHCHECK_SECONDS = 300;

/** The kit's port: its image's standalone Next.js server (kit Dockerfile). */
export const KIT_PORT = 3000;

/** The kit database's schema (kit `DB_SCHEMA`, its default). */
export const KIT_SCHEMA = 'auth';

/** Where the edge and the runner are told the operator keys are not real yet (prototype-deploy.ts). */
export const PLACEHOLDER_NOTE = 'placeholder: calls need real keys (docs/deployment/railway-prototype.md)';

/**
 * A reference Railway resolves, written once here so the Compose file can resolve the same text:
 * `${{service.NAME}}`, or `${{NAME}}` for the service's own variable.
 */
export const ref = (service: string | null, name: string): string =>
  service === null ? `\${{${name}}}` : `\${{${service}.${name}}}`;

/** A service's public https origin, from the domain Railway generates for it. */
export const publicOrigin = (service: string | null): string => `https://${ref(service, 'RAILWAY_PUBLIC_DOMAIN')}`;

/** A service's address on the project's private network. */
export const privateUrl = (service: string): string =>
  `http://${ref(service, 'RAILWAY_PRIVATE_DOMAIN')}:${ref(service, 'PORT')}`;

const lit = (value: string): VariableSpec => ({ literal: value });

export interface PrototypeService {
  name: string;
  image: ImageKey;
  /** The port it listens on, and its public port when `public`. */
  port: number | null;
  /** Reachable from the internet, on a domain Railway generates. */
  public: boolean;
  /** Railway's health check path; the deploy waits for it. */
  healthcheckPath: string | null;
  /** Run before each deploy, in the service's image (Railway's pre-deploy command). */
  preDeploy: string[] | null;
  /** Replaces the image's command. */
  startCommand: string | null;
  /** Restarted only on failure (a run-once job stops after success), or always. */
  restart: 'ON_FAILURE' | 'ALWAYS';
  /** A cron service: Railway starts it on this schedule (UTC) and it exits. */
  cronSchedule: string | null;
  /** A volume mounted here. */
  volumeMountPath: string | null;
  variables: Record<string, VariableSpec>;
}

/**
 * A secret the deploy command makes and sets on the one service that holds it, kept by Railway
 * afterwards. Every other service reads it by reference.
 */
export interface PrototypeSecret {
  service: string;
  name: string;
  /** What makes it: random bytes in base64 or hex, a Voice key ring entry, or an Ed25519 private JWK. */
  kind: 'password' | 'base64-32' | 'key-ring' | 'ed25519-jwk';
  /** Railway's template function that makes the same shape at deploy time, where one exists. */
  templateValue: string | null;
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

export const PROTOTYPE_SECRETS: readonly PrototypeSecret[] = [
  { service: 'postgres', name: 'POSTGRES_PASSWORD', kind: 'password', templateValue: `\${{secret(40, "${ALNUM}")}}` },
  { service: 'postgres', name: 'VOICE_DB_PASSWORD', kind: 'password', templateValue: `\${{secret(40, "${ALNUM}")}}` },
  { service: 'postgres', name: 'KIT_DB_PASSWORD', kind: 'password', templateValue: `\${{secret(40, "${ALNUM}")}}` },
  { service: 'kit', name: 'BETTER_AUTH_SECRET', kind: 'password', templateValue: `\${{secret(48, "${ALNUM}")}}` },
  { service: 'kit', name: 'CRON_SECRET', kind: 'password', templateValue: `\${{secret(48, "${ALNUM}")}}` },
  // The kit signs its tokens, Voice's included, with this key (kit docs/configuration.md, "Machine API
  // credentials"). Railway has no function that makes an Ed25519 key, so a template asks for it.
  { service: 'kit', name: 'API_JWT_PRIVATE_KEY', kind: 'ed25519-jwk', templateValue: null },
  {
    service: 'kit-migrate',
    name: 'SEED_ADMIN_PASSWORD',
    kind: 'password',
    templateValue: `\${{secret(24, "${ALNUM}")}}`,
  },
  // api-kit env.ts and outbound/consent env.ts: `kid:secret`, a secret of at least 43 base64 characters.
  { service: 'edge', name: 'CALL_TOKEN_KEYS', kind: 'key-ring', templateValue: `proto:\${{secret(44, "${B64}")}}` },
  {
    service: 'edge',
    name: 'DO_NOT_CALL_HMAC_KEYS',
    kind: 'key-ring',
    templateValue: `proto:\${{secret(44, "${B64}")}}`,
  },
  // packages/credentials: the local key wrapper's key, 32 bytes in base64 (43 characters and `=`).
  { service: 'edge', name: 'CREDENTIALS_LOCAL_KEY', kind: 'base64-32', templateValue: `\${{secret(42, "${B64}")}}A=` },
];

/**
 * The operator's vendor keys the edge and the runner need to start (apps/server/check-env.json names
 * them for CI). The deploy command takes real ones from its secrets file; without them it sets the
 * checks' placeholders, so everything starts and the API works, but no call connects.
 */
export const VENDOR_KEYS = [
  'OPENAI_API_KEY',
  'OPENAI_PROJECT_ID',
  'OPENAI_WEBHOOK_SECRET',
  'TWILIO_ACCOUNT_SID',
  'TWILIO_API_KEY_SID',
  'TWILIO_API_KEY_SECRET',
  'TWILIO_AUTH_TOKEN',
] as const;

/** Set on the edge after the kit is up (`prototype connect`), read by the runner by reference. */
export const KIT_CONNECTION = [
  'VOICE_OPERATOR_ORG_ID',
  'KIT_PLATFORM_CLIENT_ID',
  'KIT_PLATFORM_CLIENT_SECRET',
] as const;

/** The seeded super admin's address, set by the deploy command (`ADMIN_EMAIL`). */
export const SEED_ADMIN_EMAIL_VARIABLE = 'SEED_ADMIN_EMAIL';

/** Each provider the kit sends email with, and the kit's variable for its API key, a secret. */
export const EMAIL_KEYS = { resend: 'RESEND_API_KEY', mailgun: 'MAILGUN_API_KEY' } as const;

/**
 * The kit's email, from the deploy command's settings file (kit docs/configuration.md, `EMAIL_*`).
 * Without it the kit runs in its outbox-only mode: it keeps each email in its outbox and sends none, so
 * no verification, password-reset or invitation link ever arrives.
 */
export interface KitEmail {
  provider: keyof typeof EMAIL_KEYS;
  /** The sender, on a domain verified with the provider: `no-reply@your-domain` or `Name <no-reply@your-domain>`. */
  from: string;
  /** Mailgun only: its sending domain. */
  mailgunDomain?: string;
  /** Mailgun only, for an account in its EU region: https://api.eu.mailgun.net. */
  mailgunBaseUrl?: string;
}

/**
 * The kit's email variables. Without a provider there are none, because the kit refuses an
 * EMAIL_PROVIDER that is set but empty. Railway's apply removes a variable the file no longer
 * declares, so turning the email off takes them off the kit. The key is kept, like every secret.
 */
export function kitEmailVariables(email: KitEmail | null): Record<string, VariableSpec> {
  if (email === null) return {};
  const variables: Record<string, VariableSpec> = {
    EMAIL_PROVIDER: lit(email.provider),
    EMAIL_FROM: lit(email.from),
    [EMAIL_KEYS[email.provider]]: 'kept',
  };
  if (email.provider === 'mailgun') {
    variables.MAILGUN_DOMAIN = lit(email.mailgunDomain ?? '');
    if (email.mailgunBaseUrl) variables.MAILGUN_BASE_URL = lit(email.mailgunBaseUrl);
  }
  return variables;
}

/** The kit's email as the deploy command hands it to the definition file (`PROTOTYPE_EMAIL`): JSON, or empty for none. */
export function parseKitEmail(text: string | undefined): KitEmail | null {
  if (text === undefined || text.trim() === '') return null;
  const parsed: unknown = JSON.parse(text);
  if (parsed === null) return null;
  const { provider, from, mailgunDomain, mailgunBaseUrl } = parsed as Record<string, unknown>;
  if (typeof provider !== 'string' || !Object.hasOwn(EMAIL_KEYS, provider)) {
    throw new Error(`PROTOTYPE_EMAIL names an email provider the kit doesn't have: ${String(provider)}`);
  }
  if (typeof from !== 'string' || from.trim() === '') throw new Error('PROTOTYPE_EMAIL names no sender');
  return {
    provider: provider as KitEmail['provider'],
    from,
    ...(typeof mailgunDomain === 'string' && mailgunDomain !== '' ? { mailgunDomain } : {}),
    ...(typeof mailgunBaseUrl === 'string' && mailgunBaseUrl !== '' ? { mailgunBaseUrl } : {}),
  };
}

// The kit's own rule for a sender (kit src/lib/env-validators.ts, `emailFromProblem`).
const RESERVED_MAIL_TLDS = new Set(['localhost', 'local', 'test', 'invalid', 'example', 'internal']);
const RESERVED_MAIL_DOMAINS = ['example.com', 'example.net', 'example.org'];
const MAIL_DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

/**
 * Why the kit would refuse this EMAIL_FROM, or null. The kit checks it when it starts with a provider
 * in production (its image sets NODE_ENV=production), and a refused sender keeps it from starting, so
 * the deploy command checks it first, with the kit's own rule.
 */
export function senderProblem(value: string): string | null {
  const trimmed = value.trim();
  const open = trimmed.lastIndexOf('<');
  const address = open !== -1 && trimmed.endsWith('>') ? trimmed.slice(open + 1, -1).trim() : trimmed;
  const at = address.indexOf('@');
  if (at <= 0 || at !== address.lastIndexOf('@') || at === address.length - 1 || /[\s<>"]/.test(address)) {
    return 'must be a sender address, written as no-reply@your-domain or "Name <no-reply@your-domain>"';
  }
  const domain = address.slice(at + 1).toLowerCase();
  const tld = domain.slice(domain.lastIndexOf('.') + 1);
  if (
    RESERVED_MAIL_TLDS.has(tld) ||
    RESERVED_MAIL_DOMAINS.some((reserved) => domain === reserved || domain.endsWith(`.${reserved}`))
  ) {
    return `must be on a domain verified with the email provider: ${domain} is reserved for local, test or documentation use, so no provider sends mail from it`;
  }
  if (!MAIL_DOMAIN_RE.test(domain)) {
    return `must be on a public domain name verified with the email provider, not ${domain} (an IP address, a single label or a malformed name)`;
  }
  return null;
}

const voiceDatabaseUrl = `postgresql://voice:${ref('postgres', 'VOICE_DB_PASSWORD')}@${ref('postgres', 'RAILWAY_PRIVATE_DOMAIN')}:5432/voice`;
const kitDatabaseUrl = `postgresql://kit:${ref('postgres', 'KIT_DB_PASSWORD')}@${ref('postgres', 'RAILWAY_PRIVATE_DOMAIN')}:5432/kit`;

/**
 * The kit's settings that its migrator needs too (its auth migrator loads the kit's configuration).
 * Each value is written out for each service rather than read from the kit's own variable, which may
 * itself hold a reference: a reference here never points at another reference.
 */
function kitSettings(self: boolean): Record<string, VariableSpec> {
  const origin = publicOrigin(self ? null : 'kit');
  return {
    DATABASE_URL: lit(kitDatabaseUrl),
    DB_SCHEMA: lit(KIT_SCHEMA),
    BETTER_AUTH_SECRET: self ? 'kept' : lit(ref('kit', 'BETTER_AUTH_SECRET')),
    BETTER_AUTH_URL: lit(origin),
    SSO_HANDOFF_ISSUER: lit(origin),
    SSO_HANDOFF_AUDIENCE_PREFIX: lit('devresponse-app'),
    SSO_HANDOFF_APPLICATION_ID: lit('main'),
  };
}

/**
 * Voice's settings in the prototype, over every variable its packages declare (`'kept'`, as on
 * staging), for the edge, which holds the secrets, and the runner, which reads them from the edge.
 */
function voiceVariables(role: 'edge' | 'runner', declared: readonly DiscoveredEnv[]): Record<string, VariableSpec> {
  const own: Record<string, VariableSpec> = {
    ROLE: lit(role),
    PORT: lit(String(PORT)),
    // packages/credentials refuses its local key wrapper only where NODE_ENV is `production`, and
    // nothing else in Voice reads NODE_ENV. The prototype holds test data only, so it uses the local
    // wrapper and needs no AWS account (infra/QUESTIONS.md Q15).
    NODE_ENV: lit('prototype'),
    CREDENTIALS_KEY_WRAPPER: lit('local'),
    KMS_KEY_ID: lit('unused-the-prototype-uses-the-local-key-wrapper'),
    DATABASE_URL: lit(voiceDatabaseUrl),
    PARSER_URL: lit(privateUrl('parser')),
    KIT_URL: lit(publicOrigin('kit')),
    VOICE_PUBLIC_ORIGIN: lit(publicOrigin(role === 'edge' ? null : 'edge')),
    // Nothing archives in the prototype (VOICE_BACKUPS=off on postgres), so its switches stay quiet.
    OBSERVABILITY_SWITCHES_OFF: lit('wal_archive,backups'),
  };
  const shared = [
    ...PROTOTYPE_SECRETS.filter((s) => s.service === 'edge').map((s) => s.name),
    ...VENDOR_KEYS,
    ...KIT_CONNECTION,
  ];
  for (const name of shared) own[name] = role === 'edge' ? 'kept' : lit(ref('edge', name));
  return serviceVariables({ role, variables: own }, declared);
}

/**
 * Every service of the prototype, in the order they start. `email` is the kit's email; without it the
 * kit keeps each email in its outbox and sends none.
 */
export function prototypeServices(
  declared: readonly DiscoveredEnv[],
  options: { email?: KitEmail | null } = {},
): PrototypeService[] {
  const base = {
    port: null,
    public: false,
    healthcheckPath: null,
    preDeploy: null,
    startCommand: null,
    restart: 'ON_FAILURE' as const,
    cronSchedule: null,
    volumeMountPath: null,
  };
  const voice = (role: Role, extra: Partial<PrototypeService>): PrototypeService => ({
    ...base,
    name: role,
    image: 'voice',
    port: PORT,
    healthcheckPath: '/healthz',
    ...extra,
    variables:
      role === 'parser'
        ? { ROLE: lit('parser'), PORT: lit(String(PORT)), NODE_ENV: lit('prototype') }
        : voiceVariables(role, declared),
  });
  return [
    {
      ...base,
      name: 'postgres',
      image: 'postgres',
      port: 5432,
      restart: 'ALWAYS',
      volumeMountPath: '/var/lib/postgresql',
      variables: {
        POSTGRES_PASSWORD: 'kept',
        VOICE_DB_PASSWORD: 'kept',
        // With it, the image's 20-kit.sh makes the kit's login and database beside Voice's.
        KIT_DB_PASSWORD: 'kept',
        // No R2 bucket in the prototype: nothing archives, and Postgres says so in its log at start.
        VOICE_BACKUPS: lit('off'),
      },
    },
    {
      ...base,
      name: 'kit-migrate',
      image: 'kitMigrate',
      // The kit's Dockerfile `builder` stage holds the migrators and the seed (kit docs/docker.md §4).
      // The seed makes the super admin and the baseline roles once, and leaves them as they are after.
      // Railway starts it once Postgres's container runs, which can be before Postgres accepts
      // connections (a new volume is initialised first): the pre-deploy command waits for that.
      preDeploy: [`node -e "${WAIT_FOR_DATABASE_SCRIPT}"`],
      startCommand: 'sh -c "pnpm db:auth:migrate && pnpm db:app:migrate && pnpm db:seed"',
      variables: {
        ...kitSettings(false),
        [SEED_ADMIN_EMAIL_VARIABLE]: 'kept',
        SEED_ADMIN_PASSWORD: 'kept',
      },
    },
    {
      ...base,
      name: 'kit',
      image: 'kit',
      port: KIT_PORT,
      public: true,
      // 503 until both of the kit's schemas are migrated (kit docs/docker.md §7), so a deploy waits for
      // kit-migrate.
      healthcheckPath: '/api/health/ready',
      variables: {
        PORT: lit(String(KIT_PORT)),
        ...kitSettings(true),
        NEXT_PUBLIC_APP_URL: lit(publicOrigin(null)),
        // Railway's edge sets X-Real-IP to the client's address (kit docs/configuration.md, "Choosing
        // the client-IP source").
        CLIENT_IP_SOURCE: lit('x-real-ip'),
        CRON_SECRET: 'kept',
        // Voice's tokens (kit docs/configuration.md, "DevResponse Voice").
        API_JWT_ENABLED: lit('1'),
        API_JWT_PRIVATE_KEY: 'kept',
        VOICE_PUBLIC_ORIGIN: lit(publicOrigin('edge')),
        VOICE_OPERATOR_ORG_ID: 'kept',
        ...kitEmailVariables(options.email ?? null),
      },
    },
    {
      ...base,
      name: 'kit-cron',
      image: 'kit',
      // The kit's two daily jobs, which Vercel's cron runs in production (kit vercel.json): the email
      // outbox with the retention prune, then the agent registrations' reaper.
      cronSchedule: '0 8 * * *',
      startCommand: `node -e "${KIT_CRON_SCRIPT}"`,
      variables: { KIT_URL: lit(publicOrigin('kit')), CRON_SECRET: lit(ref('kit', 'CRON_SECRET')) },
    },
    voice('edge', { public: true, preDeploy: ['sh infra/railway/migrate.sh'] }),
    voice('runner', { preDeploy: ['sh infra/railway/migrate.sh'] }),
    voice('parser', {}),
  ];
}

/**
 * Waits until the database in DATABASE_URL answers `select 1`, for up to DATABASE_WAIT_SECONDS (180),
 * with the `pg` package of the kit's image. Only a database that can't be reached yet, or is still
 * starting, is waited for; any other error (a refused password, say) fails at once. Written without
 * `$`, backquotes, backslashes or double quotes, so it passes unchanged through Railway's command line
 * and Compose's (it runs as `node -e "<script>"`).
 */
export const WAIT_FOR_DATABASE_SCRIPT = [
  "const pg=require('pg');",
  'const limit=Number(process.env.DATABASE_WAIT_SECONDS||180)*1000;const start=Date.now();',
  'const again=/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|57P03|timeout|terminated/i;',
  'const once=async()=>{const c=new pg.Client({connectionString:process.env.DATABASE_URL,connectionTimeoutMillis:5000});',
  "c.on('error',()=>{});try{await c.connect();await c.query('select 1')}finally{await c.end().catch(()=>{})}};",
  "const wait=async()=>{for(;;){try{await once();console.log('the database answers');return}catch(e){",
  "const why=String(e.code||'')+' '+e.message;",
  "if(!again.test(why)||Date.now()-start>limit){console.error('the database: '+e.message);process.exit(1)}",
  "console.log('waiting for the database: '+e.message);await new Promise(r=>setTimeout(r,3000))}}};",
  'wait();',
].join('');

/** Calls the kit's cron routes with CRON_SECRET; exits 1 if either answers anything but 2xx. */
export const KIT_CRON_SCRIPT = [
  "const h={authorization:'Bearer '+process.env.CRON_SECRET};",
  'const go=async p=>{const r=await fetch(process.env.KIT_URL+p,{headers:h});console.log(p,r.status);if(!r.ok)process.exitCode=1};',
  "go('/api/internal/outbox-drain').then(()=>go('/api/internal/mcp-registration-reap'));",
].join('');

/** The services that read a secret, by name, besides the one that holds it. */
export function readersOf(services: readonly PrototypeService[], service: string, name: string): string[] {
  const reference = ref(service, name);
  return services
    .filter((s) => Object.values(s.variables).some((v) => v !== 'kept' && v.literal.includes(reference)))
    .map((s) => s.name);
}
