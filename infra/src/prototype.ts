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
//     Railway builds nothing and the project can become a Railway template as it is. The one exception
//     is the Voice UI, which runs only on hosts of the operator's own domain (`AUTH_HOST` and
//     `UI_HOST`, never in a template): Railway builds it from the UI's repository with the UI's own
//     Dockerfile, because a private image needs Railway's Pro plan.
//   - No secret in this file: a secret is `'kept'` (set by the deploy command, kept by Railway) or a
//     reference to the one service that holds it.

import { CONNECTOR_PATHS, CONNECTOR_SCOPES } from '@devresponse/voice-contracts';
import type { DiscoveredEnv } from '@devresponse/voice-core';
import {
  APP_SERVICES,
  type AppService,
  IMAGE,
  PORT,
  type Role,
  serviceVariables,
  type VariableSpec,
} from './topology.ts';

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

/** A service Railway builds from a GitHub repository, with a Dockerfile in it. */
export interface PrototypeBuild {
  /** owner/name on GitHub. Railway's GitHub app needs access to it. */
  repository: string;
  branch: string;
  /** From the repository's root, which is also the build's context. */
  dockerfilePath: string;
  /** Only a push that changes one of these builds it again. */
  watchPatterns: string[];
}

/** A Voice role's copies, as staging and production run them (topology.ts). */
function copiesOf(role: Role): Pick<AppService, 'replicas' | 'overlapSeconds' | 'drainingSeconds'> {
  const app = APP_SERVICES.find((service) => service.role === role);
  if (!app) throw new Error(`no service runs the role ${role}`);
  return { replicas: app.replicas, overlapSeconds: app.overlapSeconds, drainingSeconds: app.drainingSeconds };
}

export interface PrototypeService {
  name: string;
  /** The image CI publishes for it, or null for a service Railway builds itself (`build`). */
  image: ImageKey | null;
  build: PrototypeBuild | null;
  /** The port it listens on, and its public port when `public`. */
  port: number | null;
  /** Reachable from the internet, on a domain Railway generates. */
  public: boolean;
  /** Reachable on this host of the operator's own domain, a custom domain in Railway, or null. */
  customHost: string | null;
  /** Railway's health check path; the deploy waits for it. */
  healthcheckPath: string | null;
  /** Run before each deploy, in the service's image (Railway's pre-deploy command). */
  preDeploy: string[] | null;
  /** Replaces the image's command. */
  startCommand: string | null;
  /** Restarted only on failure (a run-once job stops after success), or always. */
  restart: 'ON_FAILURE' | 'ALWAYS';
  /** Copies running at once, and how a deploy replaces them: Railway's own values where not given. */
  copies?: Pick<AppService, 'replicas' | 'overlapSeconds' | 'drainingSeconds'>;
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
  // modules/ops/credentials: the local key wrapper's key, 32 bytes in base64 (43 characters and `=`).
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
  'KIT_PLANS_CLIENT_ID',
  'KIT_PLANS_CLIENT_SECRET',
] as const;

/** The parts of Voice the operator may turn on in a prototype, each by its own settings. */
export const VOICE_PARTS = {
  storage: "Voice's file storage and deletion log (Cloudflare R2)",
  email: "Voice's email (Resend)",
  'email-ses': "Voice's fallback email (Amazon SES)",
  'email-fallback': "Voice's fallback email (Postmark)",
  'llm-fallback': "the LLM jobs' fallback (Anthropic)",
  alerts: "Voice's pages and daily digest",
  payments: 'payments (Stripe)',
  'payments-second': 'a second payment provider (Authorize.net)',
  products: 'accounts opened by other DevResponse products',
  margins: 'margins per organization',
} as const;
export type VoicePart = keyof typeof VOICE_PARTS;

/** One of Voice's own settings that the deploy command's files may give a prototype. */
export interface VoiceSetting {
  name: string;
  part: VoicePart;
  /** Kept in the secrets file; every other one is in the settings file. */
  secret: boolean;
  /** Needed whenever any setting of its part is given: a part is set as a whole, or not at all. */
  needed: boolean;
}

/**
 * Voice's own settings that a prototype takes from the deploy command's two files, each optional, as
 * infra/runbook.md ("The app services' variables") describes them. Unset, that part of Voice is off,
 * or fails as `auth`: without storage, uploads, documents, greetings and recordings fail, and so does
 * every deletion, which Voice logs first in the deletion log's bucket (apps/server deletion-log.ts).
 * The edge holds each one, as it holds the vendor keys, and the runner reads it from the edge by
 * reference. Every other variable Voice declares stays unset, at the default its package gives it.
 */
export const VOICE_SETTINGS: readonly VoiceSetting[] = [
  { name: 'R2_ACCOUNT_ID', part: 'storage', secret: false, needed: true },
  { name: 'R2_BUCKET', part: 'storage', secret: false, needed: true },
  { name: 'R2_ACCESS_KEY_ID', part: 'storage', secret: true, needed: true },
  { name: 'R2_SECRET_ACCESS_KEY', part: 'storage', secret: true, needed: true },
  { name: 'R2_DELETION_LOG_BUCKET', part: 'storage', secret: false, needed: true },
  { name: 'R2_DELETION_LOG_ACCESS_KEY_ID', part: 'storage', secret: true, needed: true },
  { name: 'R2_DELETION_LOG_SECRET_ACCESS_KEY', part: 'storage', secret: true, needed: true },
  // The kit's email provider may be Resend too: one key in the secrets file then serves both, and
  // RESEND_FROM is what turns on Voice's part.
  { name: 'RESEND_FROM', part: 'email', secret: false, needed: true },
  { name: 'RESEND_API_KEY', part: 'email', secret: true, needed: true },
  { name: 'SES_FROM', part: 'email-ses', secret: false, needed: true },
  { name: 'SES_REGION', part: 'email-ses', secret: false, needed: false },
  { name: 'SES_CONFIGURATION_SET', part: 'email-ses', secret: false, needed: false },
  { name: 'SES_ACCESS_KEY_ID', part: 'email-ses', secret: true, needed: true },
  { name: 'SES_SECRET_ACCESS_KEY', part: 'email-ses', secret: true, needed: true },
  { name: 'POSTMARK_FROM', part: 'email-fallback', secret: false, needed: true },
  { name: 'POSTMARK_MESSAGE_STREAM', part: 'email-fallback', secret: false, needed: false },
  { name: 'POSTMARK_SERVER_TOKEN', part: 'email-fallback', secret: true, needed: true },
  { name: 'ANTHROPIC_TEXT_MODEL', part: 'llm-fallback', secret: false, needed: false },
  { name: 'ANTHROPIC_API_KEY', part: 'llm-fallback', secret: true, needed: true },
  { name: 'OBSERVABILITY_PAGE_EMAILS', part: 'alerts', secret: false, needed: false },
  { name: 'OBSERVABILITY_DIGEST_EMAILS', part: 'alerts', secret: false, needed: false },
  { name: 'STRIPE_TAX', part: 'payments', secret: false, needed: false },
  { name: 'STRIPE_SECRET_KEY', part: 'payments', secret: true, needed: true },
  { name: 'STRIPE_WEBHOOK_SECRET', part: 'payments', secret: true, needed: true },
  { name: 'AUTHORIZENET_MODE', part: 'payments-second', secret: false, needed: false },
  { name: 'AUTHORIZENET_CURRENCY', part: 'payments-second', secret: false, needed: false },
  { name: 'BILLING_TAX_RATES', part: 'payments-second', secret: false, needed: false },
  { name: 'AUTHORIZENET_API_LOGIN_ID', part: 'payments-second', secret: true, needed: true },
  { name: 'AUTHORIZENET_TRANSACTION_KEY', part: 'payments-second', secret: true, needed: true },
  { name: 'AUTHORIZENET_SIGNATURE_KEY', part: 'payments-second', secret: true, needed: true },
  { name: 'VOICE_PRODUCT_ORG_IDS', part: 'products', secret: false, needed: false },
  { name: 'BILLING_UNIT_COSTS', part: 'margins', secret: false, needed: false },
];

/**
 * The name of the operator's own trunk at the carrier (apps/server env.ts), which buying a number
 * needs. The deploy command sets it once the operator's vendor keys are real, `voice-<project>`, so the
 * runner makes the trunk within a minute; with placeholder keys it is unset, and the runner makes none.
 */
export const TRUNK_NAME_VARIABLE = 'VOICE_PLATFORM_TRUNK_NAME';

/**
 * What the edge holds and the runner reads from it by reference: the edge's secrets, the operator's
 * vendor keys, the kit connection, Voice's own settings from the files and the trunk's name. The
 * deploy command sets each on the edge alone.
 */
export const EDGE_HELD: readonly string[] = [
  ...PROTOTYPE_SECRETS.filter((s) => s.service === 'edge').map((s) => s.name),
  ...VENDOR_KEYS,
  ...KIT_CONNECTION,
  ...VOICE_SETTINGS.map((s) => s.name),
  TRUNK_NAME_VARIABLE,
];

/**
 * The origin of Voice's storage that the browser talks to, for the signed upload and download links
 * Voice gives: R2's S3 endpoint for the account, where the links name the bucket in their path
 * (packages/adapters/storage-r2).
 */
export const r2Origin = (accountId: string): string => `https://${accountId}.r2.cloudflarestorage.com`;

/**
 * The Voice UI's storage origins as the deploy command hands them to the definition file
 * (`PROTOTYPE_STORAGE_ORIGINS`), or null for none: exact https origins, comma separated, as the UI
 * takes them (app-voice `VOICE_STORAGE_ORIGINS`: no path, no wildcard).
 */
export function parseStorageOrigins(text: string | undefined): string | null {
  const origins = (text ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (!origins.length) return null;
  const bad = origins.filter((origin) => !/^https:\/\/[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(origin));
  if (bad.length) {
    throw new Error(
      `PROTOTYPE_STORAGE_ORIGINS takes exact https origins only, with no path or wildcard: ${bad.join(', ')}`,
    );
  }
  return origins.join(',');
}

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

/** Every variable kitEmailVariables gives the kit, with either provider: what turning the email off may delete. */
export function kitEmailVariableNames(): string[] {
  const all = (Object.keys(EMAIL_KEYS) as KitEmail['provider'][]).flatMap((provider) =>
    Object.keys(kitEmailVariables({ provider, from: 'x', mailgunDomain: 'x', mailgunBaseUrl: 'x' })),
  );
  return [...new Set(all)];
}

/** The Voice UI's variable for the origin of Voice's storage, which its pages may upload to and play from. */
export const STORAGE_ORIGINS_VARIABLE = 'VOICE_STORAGE_ORIGINS';

/** A volume's size and region, as Railway holds them (the definition file's `PROTOTYPE_VOLUMES`). */
export interface VolumeConfig {
  sizeMB?: number;
  region?: string;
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

/**
 * The Voice UI: devresponse/devresponseapps `app-voice`, the kit's Option C side app, which shares the
 * kit's session cookie and database (kit docs/integration-satellite-apps.md §5.2; kit
 * docs/configuration.md, "Connecting Voice, step by step"). It runs only on a domain of the
 * operator's own: an Option C app shares the kit's cookie through a parent domain both sit under, and
 * Railway's own domain is on the Public Suffix List, where no cookie may span two hosts.
 */
export const UI_SERVICE = 'voice-ui';
/** The UI's image's standalone Next.js server (app-voice/Dockerfile). */
export const UI_PORT = 3000;
export const UI_BUILD: PrototypeBuild = {
  repository: 'devresponse/devresponseapps',
  branch: 'main',
  dockerfilePath: 'app-voice/Dockerfile',
  // What the image is built from: app-voice/Dockerfile copies the workspace's root files, `vendor/`
  // (the vendored Voice API client and its pin) and `app-voice/`; `.dockerignore` decides the rest.
  watchPatterns: [
    'app-voice/**',
    'vendor/**',
    'package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    '.npmrc',
    '.dockerignore',
  ],
};
/** The UI's id in the kit's app catalog; its handoff's audience is `<prefix>:<id>` (step 4). */
export const UI_APP_ID = 'voice';
/** The kit's and every side app's SSO_HANDOFF_AUDIENCE_PREFIX. */
export const SSO_AUDIENCE_PREFIX = 'devresponse-app';

/**
 * The operator's own hosts for the kit and the UI (`AUTH_HOST`, `UI_HOST`): the kit, its sign-in and
 * its admin console at https://<authHost>, the UI at https://<uiHost>, both directly under `domain`,
 * which the kit's session cookie covers. A dev deployment runs at dev-auth.devresponse.com and
 * dev-voice.devresponse.com, production at auth.devresponse.com and voice.devresponse.com (Yuri,
 * 11 December 2026).
 */
export interface Site {
  readonly authHost: string;
  readonly uiHost: string;
  /** The domain both hosts are directly under: the kit's and the UI's cookie domain. */
  readonly domain: string;
}

/** The custom hosts a site has, each on its service and port. */
export function customHosts(site: Site): { host: string; service: string; port: number }[] {
  return [
    { host: site.authHost, service: 'kit', port: KIT_PORT },
    { host: site.uiHost, service: UI_SERVICE, port: UI_PORT },
  ];
}

/**
 * The key the kit signs its app switcher's handoffs with (kit `SSO_HANDOFF_PRIVATE_KEY`; an empty one
 * is unset). Set only with a site, where there is an app to launch. The kit refuses it equal to its
 * API_JWT_PRIVATE_KEY, which is made apart from it.
 */
export const HANDOFF_SECRET: PrototypeSecret = {
  service: 'kit',
  name: 'SSO_HANDOFF_PRIVATE_KEY',
  kind: 'ed25519-jwk',
  templateValue: null,
};

// Hosting providers' shared domains: each is on the Public Suffix List, so no cookie may cover one of
// their hosts, and none is the operator's to point DNS at.
const SHARED_DOMAINS = [
  'railway.app',
  'vercel.app',
  'netlify.app',
  'herokuapp.com',
  'onrender.com',
  'fly.dev',
  'pages.dev',
  'workers.dev',
  'github.io',
];

/** The domain a host is directly under: the host without its first label. */
const parentOf = (host: string): string => host.slice(host.indexOf('.') + 1);

/**
 * Why the deploy command refuses this host for the kit or the UI, or null. The domain it is directly
 * under carries the kit's sign-in cookie, so it must be a domain the operator owns and can add DNS
 * records to: not one reserved for tests or documentation, and not a hosting provider's shared one.
 */
export function hostProblem(value: string): string | null {
  if (!MAIL_DOMAIN_RE.test(value) || value.split('.').length < 3) {
    return 'must be a host name in lower case under a domain of yours, such as dev-auth.devresponse.com, with no scheme, port, path or trailing dot';
  }
  const domain = parentOf(value);
  const tld = domain.slice(domain.lastIndexOf('.') + 1);
  if (
    RESERVED_MAIL_TLDS.has(tld) ||
    RESERVED_MAIL_DOMAINS.some((reserved) => domain === reserved || domain.endsWith(`.${reserved}`))
  ) {
    return `is under ${domain}, which is reserved for local, test or documentation use: give a host of a domain you own and can add DNS records to`;
  }
  const shared = SHARED_DOMAINS.find((suffix) => domain === suffix || domain.endsWith(`.${suffix}`));
  if (shared) {
    return `is under ${shared}, which the host shares with all its customers (no cookie may cover it): give a host of a domain you own`;
  }
  return null;
}

/**
 * The site the settings name, null for none, or why it can't be used: the kit's host and the UI's,
 * given together, each a host of the operator's own domain, and both directly under that one domain,
 * which the kit's cookie then covers. The names are the settings' own (`AUTH_HOST`, `UI_HOST` in the
 * settings file, `PROTOTYPE_AUTH_HOST`, `PROTOTYPE_UI_HOST` in the definition's environment).
 */
export function siteFrom(
  auth: string | undefined,
  ui: string | undefined,
  names: { auth: string; ui: string } = { auth: 'AUTH_HOST', ui: 'UI_HOST' },
): { site: Site | null; problems: string[] } {
  const authHost = (auth ?? '').trim();
  const uiHost = (ui ?? '').trim();
  if (authHost === '' && uiHost === '') return { site: null, problems: [] };
  if (authHost === '' || uiHost === '') {
    const [given, missing] = authHost === '' ? [names.ui, names.auth] : [names.auth, names.ui];
    return { site: null, problems: [`${missing} is empty, but ${given} is set: give both hosts, or neither`] };
  }
  const problems = (
    [
      [names.auth, authHost],
      [names.ui, uiHost],
    ] as const
  ).flatMap(([name, host]) => {
    const problem = hostProblem(host);
    return problem ? [`${name} ${host} ${problem}`] : [];
  });
  if (problems.length) return { site: null, problems };
  if (authHost === uiHost)
    return { site: null, problems: [`${names.auth} and ${names.ui} must be two hosts, not one`] };
  if (parentOf(authHost) !== parentOf(uiHost)) {
    return {
      site: null,
      problems: [
        `${names.auth} ${authHost} and ${names.ui} ${uiHost} must be directly under the same domain, which the kit's sign-in cookie covers, such as dev-auth.devresponse.com and dev-voice.devresponse.com`,
      ],
    };
  }
  return { site: { authHost, uiHost, domain: parentOf(authHost) }, problems: [] };
}

/** The site as the deploy command hands it to the definition file, or null for none; throws on a bad one. */
export function parseSite(auth: string | undefined, ui: string | undefined): Site | null {
  const { site, problems } = siteFrom(auth, ui, { auth: 'PROTOTYPE_AUTH_HOST', ui: 'PROTOTYPE_UI_HOST' });
  if (problems.length) throw new Error(problems.join('; '));
  return site;
}

const voiceDatabaseUrl = `postgresql://voice:${ref('postgres', 'VOICE_DB_PASSWORD')}@${ref('postgres', 'RAILWAY_PRIVATE_DOMAIN')}:5432/voice`;
const kitDatabaseUrl = `postgresql://kit:${ref('postgres', 'KIT_DB_PASSWORD')}@${ref('postgres', 'RAILWAY_PRIVATE_DOMAIN')}:5432/kit`;

/**
 * The kit's settings that its migrator needs too (its auth migrator loads the kit's configuration).
 * Each value is written out for each service rather than read from the kit's own variable, which may
 * itself hold a reference: a reference here never points at another reference. The kit's origin is
 * https://<authHost> with a site, else the domain Railway generates for it.
 */
function kitSettings(self: boolean, site: Site | null): Record<string, VariableSpec> {
  const origin = site ? `https://${site.authHost}` : publicOrigin(self ? null : 'kit');
  return {
    DATABASE_URL: lit(kitDatabaseUrl),
    DB_SCHEMA: lit(KIT_SCHEMA),
    BETTER_AUTH_SECRET: self ? 'kept' : lit(ref('kit', 'BETTER_AUTH_SECRET')),
    BETTER_AUTH_URL: lit(origin),
    SSO_HANDOFF_ISSUER: lit(origin),
    SSO_HANDOFF_AUDIENCE_PREFIX: lit(SSO_AUDIENCE_PREFIX),
    SSO_HANDOFF_APPLICATION_ID: lit('main'),
  };
}

/**
 * The two services of Voice that an app such as Claude may be approved for in the kit (design 10.11;
 * kit docs/configuration.md, "Connecting Voice, step by step", step 6). The addresses and scopes are
 * the contracts' own (packages/contracts tokens.ts); the words are what the approval page shows.
 */
export function connectorResources(voiceOrigin: string): string {
  return JSON.stringify([
    {
      resource: `${voiceOrigin}${CONNECTOR_PATHS.organization}`,
      name: 'DevResponse Voice',
      scopes: {
        [CONNECTOR_SCOPES.read]: 'See your calls, messages, contacts and settings',
        [CONNECTOR_SCOPES.write]: 'Change your settings, contacts and bookings, and place calls',
      },
    },
    {
      resource: `${voiceOrigin}${CONNECTOR_PATHS.operator}`,
      name: 'DevResponse Voice operator',
      scopes: {
        [CONNECTOR_SCOPES.read]: "See every customer and the platform's health",
        [CONNECTOR_SCOPES.write]: 'Change customers and platform settings',
      },
    },
  ]);
}

/**
 * Voice's settings in the prototype, over every variable its packages declare (`'kept'`, as on
 * staging), for the edge, which holds the secrets, and the runner, which reads them from the edge.
 * With a site, the kit is at https://<authHost>, which is the `iss` of its tokens, and the UI at
 * https://<uiHost>, the one origin CORS allows (packages/api-kit env.ts).
 */
function voiceVariables(
  role: 'edge' | 'runner',
  declared: readonly DiscoveredEnv[],
  site: Site | null,
): Record<string, VariableSpec> {
  const own: Record<string, VariableSpec> = {
    ROLE: lit(role),
    PORT: lit(String(PORT)),
    // modules/ops/credentials refuses its local key wrapper only where NODE_ENV is `production`, and
    // nothing else in Voice reads NODE_ENV. The prototype holds test data only, so it uses the local
    // wrapper and needs no AWS account (infra/QUESTIONS.md Q15).
    NODE_ENV: lit('prototype'),
    CREDENTIALS_KEY_WRAPPER: lit('local'),
    KMS_KEY_ID: lit('unused-the-prototype-uses-the-local-key-wrapper'),
    DATABASE_URL: lit(voiceDatabaseUrl),
    PARSER_URL: lit(privateUrl('parser')),
    KIT_URL: lit(site ? `https://${site.authHost}` : publicOrigin('kit')),
    VOICE_PUBLIC_ORIGIN: lit(publicOrigin(role === 'edge' ? null : 'edge')),
    ...(site ? { VOICE_UI_ORIGIN: lit(`https://${site.uiHost}`) } : {}),
    // Nothing archives in the prototype (VOICE_BACKUPS=off on postgres), so its switches stay quiet.
    OBSERVABILITY_SWITCHES_OFF: lit('wal_archive,backups'),
  };
  for (const name of EDGE_HELD) own[name] = role === 'edge' ? 'kept' : lit(ref('edge', name));
  return serviceVariables({ role, variables: own }, declared);
}

/**
 * Every service of the prototype, in the order they start. `email` is the kit's email; without it the
 * kit keeps each email in its outbox and sends none. `site` is the operator's own hosts: with it the
 * kit moves to https://<authHost> and the Voice UI runs at https://<uiHost>; without it there is no UI,
 * and the kit and the API run on the domains Railway generates. `storageOrigins` is where the UI's
 * pages upload to and play from, Voice's storage (`r2Origin`); without it the UI's browser refuses both.
 */
export function prototypeServices(
  declared: readonly DiscoveredEnv[],
  options: { email?: KitEmail | null; site?: Site | null; storageOrigins?: string | null } = {},
): PrototypeService[] {
  const site = options.site ?? null;
  const kitOrigin = site ? `https://${site.authHost}` : null;
  const base = {
    build: null,
    port: null,
    public: false,
    customHost: null,
    healthcheckPath: null,
    preDeploy: null,
    startCommand: null,
    restart: 'ON_FAILURE' as const,
    cronSchedule: null,
    volumeMountPath: null,
  };
  const voice = (role: Exclude<Role, 'chat'>, extra: Partial<PrototypeService>): PrototypeService => ({
    ...base,
    name: role,
    image: 'voice',
    port: PORT,
    healthcheckPath: '/healthz',
    ...extra,
    variables:
      role === 'parser'
        ? { ROLE: lit('parser'), PORT: lit(String(PORT)), NODE_ENV: lit('prototype') }
        : voiceVariables(role, declared, site),
  });
  const services: PrototypeService[] = [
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
        ...kitSettings(false, site),
        [SEED_ADMIN_EMAIL_VARIABLE]: 'kept',
        SEED_ADMIN_PASSWORD: 'kept',
      },
    },
    {
      ...base,
      name: 'kit',
      image: 'kit',
      port: KIT_PORT,
      // On Railway's domain too, with a site: the deploy command reaches it there, which needs no DNS.
      public: true,
      customHost: site ? site.authHost : null,
      // 503 until both of the kit's schemas are migrated (kit docs/docker.md §7), so a deploy waits for
      // kit-migrate. From then on it answers without the database, because Railway keeps asking: with
      // /api/health/ready one moment without Postgres would take every copy out at once.
      healthcheckPath: '/api/health/started',
      variables: {
        PORT: lit(String(KIT_PORT)),
        ...kitSettings(true, site),
        NEXT_PUBLIC_APP_URL: lit(kitOrigin ?? publicOrigin(null)),
        // Railway's edge sets X-Real-IP to the client's address (kit docs/configuration.md, "Choosing
        // the client-IP source").
        CLIENT_IP_SOURCE: lit('x-real-ip'),
        CRON_SECRET: 'kept',
        // Voice's tokens (kit docs/configuration.md, "DevResponse Voice").
        API_JWT_ENABLED: lit('1'),
        API_JWT_PRIVATE_KEY: 'kept',
        VOICE_PUBLIC_ORIGIN: lit(publicOrigin('edge')),
        VOICE_OPERATOR_ORG_ID: 'kept',
        // Voice's connectors for Claude: a person approves the app here, in the kit.
        OAUTH_PROVIDER_ENABLED: lit('1'),
        OAUTH_PROVIDER_RESOURCES: lit(connectorResources(publicOrigin('edge'))),
        ...kitEmailVariables(options.email ?? null),
        // The Voice UI's side of the kit (kit docs/configuration.md, "Connecting Voice, step by step",
        // steps 3 and 4): the session cookie on the domain both hosts are under, the UI's host allowed
        // in the app catalog, and the key the app switcher signs its handoffs with. The allow-list
        // names the UI's own host, which the kit matches exactly (or a host under it), so no other host
        // of the domain can be registered as an app that receives the kit's handoffs.
        ...(site
          ? {
              COOKIE_DOMAIN: lit(`.${site.domain}`),
              SSO_ALLOWED_ORIGIN_SUFFIXES: lit(site.uiHost),
              [HANDOFF_SECRET.name]: 'kept' as const,
            }
          : {}),
      },
    },
    {
      ...base,
      name: 'kit-cron',
      image: 'kit',
      // The kit's two daily jobs, one after the other at 08:00 UTC: the email outbox with the retention
      // prune, then the agent registrations' reaper.
      cronSchedule: '0 8 * * *',
      startCommand: `node -e "${KIT_CRON_SCRIPT}"`,
      variables: { KIT_URL: lit(publicOrigin('kit')), CRON_SECRET: lit(ref('kit', 'CRON_SECRET')) },
    },
    // Two copies of each, as in staging and production (4.4): one that stops leaves the other answering,
    // and a new version starts beside the old one, which finishes its requests or calls before it goes.
    voice('edge', { public: true, preDeploy: ['sh infra/railway/migrate.sh'], copies: copiesOf('edge') }),
    voice('runner', { preDeploy: ['sh infra/railway/migrate.sh'], copies: copiesOf('runner') }),
    voice('parser', {}),
  ];
  if (site && kitOrigin) {
    const uiOrigin = `https://${site.uiHost}`;
    services.push({
      ...base,
      name: UI_SERVICE,
      image: null,
      build: UI_BUILD,
      port: UI_PORT,
      customHost: site.uiHost,
      // 503 until the kit's database has answered once, then without it, like the kit's.
      healthcheckPath: '/api/health/started',
      // The kit's Option C settings for a side app (kit docs/integration-satellite-apps.md §5.2): the
      // kit's database, schema and secret, its own origin, the shared cookie's domain, and the kit as
      // the issuer of the handoffs the app switcher launches it with.
      variables: {
        PORT: lit(String(UI_PORT)),
        // Railway's documented setting for a Dockerfile away from the root; the build settings say so too.
        RAILWAY_DOCKERFILE_PATH: lit(UI_BUILD.dockerfilePath),
        DATABASE_URL: lit(kitDatabaseUrl),
        DB_SCHEMA: lit(KIT_SCHEMA),
        BETTER_AUTH_SECRET: lit(ref('kit', 'BETTER_AUTH_SECRET')),
        BETTER_AUTH_URL: lit(uiOrigin),
        NEXT_PUBLIC_APP_URL: lit(uiOrigin),
        NEXT_PUBLIC_PRODUCTION_HOST: lit(site.uiHost),
        NEXT_PUBLIC_APP_NAME: lit('DevResponse Voice'),
        COOKIE_DOMAIN: lit(`.${site.domain}`),
        // The side app and the kit, as §5.2 lists them: the origins its sign-in and admin checks trust.
        ADMIN_TRUSTED_ORIGINS: lit(`${uiOrigin},${kitOrigin}`),
        SSO_HANDOFF_ISSUER: lit(kitOrigin),
        SSO_HANDOFF_AUDIENCE_PREFIX: lit(SSO_AUDIENCE_PREFIX),
        SSO_HANDOFF_APPLICATION_ID: lit(UI_APP_ID),
        CLIENT_IP_SOURCE: lit('x-real-ip'),
        // The Voice API, which the UI's server asks the kit for tokens for and its pages call.
        VOICE_PUBLIC_ORIGIN: lit(publicOrigin('edge')),
        // Voice's storage, which the UI's pages upload to and play from with the links the API signs:
        // its Content-Security-Policy lets the browser reach exactly these (app-voice src/proxy.ts).
        ...(options.storageOrigins ? { [STORAGE_ORIGINS_VARIABLE]: lit(options.storageOrigins) } : {}),
      },
    });
  }
  return services;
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
