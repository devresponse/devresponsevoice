// The prototype's deployment scenario: DevResponse Kit and DevResponse Voice in one Railway project
// (src/prototype.ts), set up by one command. Modelled on the current product's bootstrap command
// (devresponse/lobbystack `devops/bootstrap.mjs`): a settings file and a secrets file per deployment,
// `init`, `doctor`, `up [--dry-run]`, `connect`, `status`, `template` and `down`, each step recorded
// in a state file so a run that stops can be run again and goes on where it stopped. The guide is
// docs/deployment/railway-prototype.md.
//
//   bun infra/src/cli.ts prototype init <name>
//   bun infra/src/cli.ts prototype doctor <name>
//   bun infra/src/cli.ts prototype up <name> [--dry-run]
//
// It drives the Railway CLI (`railway`, signed in, or RAILWAY_API_TOKEN), never Railway's API
// directly, and never prints a secret: secrets go to Railway on the CLI's standard input.

import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  customHosts,
  EMAIL_KEYS,
  HANDOFF_SECRET,
  KIT_PORT,
  type KitEmail,
  kitEmailVariableNames,
  PROTOTYPE_SECRETS,
  PROTOTYPE_TAGS,
  type PrototypeSecret,
  r2Origin,
  SEED_ADMIN_EMAIL_VARIABLE,
  type Site,
  SSO_AUDIENCE_PREFIX,
  STORAGE_ORIGINS_VARIABLE,
  senderProblem,
  siteFrom,
  TRUNK_NAME_VARIABLE,
  UI_APP_ID,
  UI_BUILD,
  UI_SERVICE,
  VENDOR_KEYS,
  VOICE_PARTS,
  VOICE_SETTINGS,
  type VoicePart,
  type VolumeConfig,
} from './prototype.ts';
import { IMAGE, PORT } from './topology.ts';

/** A new Railway project has one environment, named so. */
export const ENVIRONMENT = 'production';
export const DEFINITION_FILE = 'infra/railway/prototype.ts';
/** The prototype's services, as the definition file names them. */
export const SERVICES = ['postgres', 'parser', 'kit-migrate', 'kit', 'edge', 'runner', 'kit-cron'] as const;

/**
 * One wave of the deploy: `start` get their image, which makes Railway deploy them, and `again` are
 * deployed again. The wave ends once each of `wait` has deployed well and each of the others has a
 * deployment under way.
 */
export interface Wave {
  start: readonly string[];
  again?: readonly string[];
  wait: readonly string[];
  /**
   * Apply the file even though every service of `start` has its image: their variables changed, which
   * makes Railway deploy them, or `up` does if Railway doesn't.
   */
  apply?: boolean;
  /**
   * The variables (`service.NAME`) the apply may delete, as turning the kit's email off, switching its
   * provider or emptying the Voice UI's storage does. Railway's CLI refuses with --yes alone an apply
   * whose plan has a destructive change (5.70 and later); `up` confirms one (--confirm-destructive) only
   * when every such change in Railway's plan deletes one of these, and stops before the apply otherwise.
   */
  removes?: readonly string[];
}

/** A change in Railway's plan for an apply, as `railway config plan --json` lists it. */
export interface PlannedChange {
  kind: string;
  summary: string;
  severity: string;
}

/**
 * Reads `railway config plan --json`'s answer: the changes the apply would make, and each volume Railway
 * has now, with its size and region. The answer holds the values the apply would write, secrets among
 * them, so it is never quoted, not even when it isn't a plan.
 */
export function planFrom(stdout: string): { changes: PlannedChange[]; volumes: Record<string, VolumeConfig> } {
  let parsed: unknown;
  try {
    const start = stdout.search(/^\{/m);
    parsed = JSON.parse(start > 0 ? stdout.slice(start) : stdout);
  } catch {
    parsed = null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(
      "railway config plan --json answered with something other than Railway's plan. Run doctor, which checks Railway's CLI, then up again.",
    );
  }
  const plan = parsed as { changeSet?: { changes?: unknown }; currentGraph?: { resources?: unknown } };
  const text = (value: unknown) => (typeof value === 'string' ? value : '');
  const changes = (Array.isArray(plan.changeSet?.changes) ? plan.changeSet.changes : []).flatMap((change) => {
    if (change === null || typeof change !== 'object') return [];
    const { kind, summary, severity } = change as Record<string, unknown>;
    return [{ kind: text(kind), summary: text(summary) || text(kind), severity: text(severity) }];
  });
  const volumes: Record<string, VolumeConfig> = {};
  for (const resource of Array.isArray(plan.currentGraph?.resources) ? plan.currentGraph.resources : []) {
    const { type, name, config } = (resource ?? {}) as { type?: unknown; name?: unknown; config?: unknown };
    if (type !== 'volume' || typeof name !== 'string') continue;
    const { sizeMB, region } = (config ?? {}) as { sizeMB?: unknown; region?: unknown };
    volumes[name] = {
      ...(typeof sizeMB === 'number' ? { sizeMB } : {}),
      ...(typeof region === 'string' && region !== '' ? { region } : {}),
    };
  }
  return { changes, volumes };
}

/** The variable (`service.NAME`) a planned change deletes, or undefined for any other change. */
function deletedVariable(change: PlannedChange): string | undefined {
  return change.kind === 'variable.delete' ? /^Delete variable (\S+)$/.exec(change.summary)?.[1] : undefined;
}

/** Why `up` applies none of these changes from Railway's plan, and what to do about them. */
function refusal(changes: readonly PlannedChange[]): string {
  const variables = changes.flatMap((change) => deletedVariable(change) ?? []);
  const others = changes.length - variables.length;
  return [
    "Railway's plan for this apply has changes up never makes, so nothing was applied:",
    ...changes.map((change) => `  ${change.summary}`),
    ...(variables.length
      ? [
          `An apply deletes each variable a service has that the prototype's definition doesn't give it. Delete ${variables.join(', ')} in Railway, or have ${variables.length > 1 ? 'them' : 'it'} added to the definition (infra/src/prototype.ts).`,
        ]
      : []),
    ...(others
      ? [
          `${variables.length ? 'The rest' : 'An apply'} would change what the prototype leaves as Railway made it: undo what was changed in Railway by hand.`,
        ]
      : []),
    'Then run up again.',
  ].join('\n');
}

/*
 * The order of the deploy. Railway deploys a service as soon as it has an image, and a new service
 * as soon as an apply creates it. So the first apply creates every service without its image, and
 * nothing deploys before its domains, its secrets and what it needs are there; then each wave gives
 * the next services their image. Railway runs at most 3 deployments at once in a Hobby workspace (10
 * on Pro) and queues the rest, so no wave starts more than 3:
 *
 * 1. Postgres and the parser, which need nothing else.
 * 2. kit-migrate, the kit's migrations and seed, which wait for Postgres to accept connections.
 * 3. The kit, whose health check needs its migrations.
 *    Then `connect` signs in to the kit, registers Voice's platform client and reads the operator
 *    organization, and sets them on the kit and the edge without deploying.
 * 4. The edge and the runner, which start with all of that, and the kit again, which reads the
 *    operator organization only when it starts.
 * 5. kit-cron, which calls the kit once a day.
 *
 * Each service so deploys once (the kit twice), and each deployment has what it needs.
 */
export const BEFORE_CONNECT: readonly Wave[] = [
  { start: ['postgres', 'parser'], wait: ['postgres', 'parser'] },
  { start: ['kit-migrate'], wait: ['kit-migrate'] },
  { start: ['kit'], wait: ['kit'] },
];
export const AFTER_CONNECT: readonly Wave[] = [
  { start: ['edge', 'runner'], again: ['kit'], wait: ['edge', 'runner', 'kit'] },
  { start: ['kit-cron'], wait: [] },
];

/** A wave that deploys these again from their newest image, and waits for them. */
const again = (...services: string[]): Wave => ({ start: [], again: services, wait: services });

/** Railway's deployment statuses that end a deployment. A run-once job that exits 0 ends as SUCCESS. */
const DEPLOY_DONE = new Set(['SUCCESS', 'COMPLETED', 'SLEEPING']);
const DEPLOY_FAILED = new Set(['FAILED', 'CRASHED', 'REMOVED', 'SKIPPED']);

/**
 * How long a service that has just got its image may show no deployment before `up` starts one itself
 * (`railway redeploy --from-source`), in case Railway does not deploy on a new image.
 */
export const FIRST_DEPLOYMENT_GRACE_MS = 90_000;

/** How long the Voice UI's wave may take: Railway installs and builds it before it deploys. */
export const UI_WAVE_TIMEOUT_MS = 30 * 60_000;

/** The deployments in `railway deployment list --json`, newest first, whatever object holds them. */
export function deploymentsFrom(out: string): { id: string; status: string }[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(out);
  } catch {
    return [];
  }
  const found: { id: string; status: string }[] = [];
  const visit = (value: unknown) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
    } else if (value !== null && typeof value === 'object') {
      const { id, status } = value as { id?: unknown; status?: unknown };
      if (typeof id === 'string' && typeof status === 'string') found.push({ id, status: status.toUpperCase() });
      else for (const inner of Object.values(value)) visit(inner);
    }
  };
  visit(parsed);
  return found;
}
/** The two public services and their ports. */
export const PUBLIC_SERVICES = { kit: KIT_PORT, edge: PORT } as const;

export interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export interface Tools {
  /** Runs a program with arguments (never through a shell), with optional standard input and extra environment. */
  run(command: string, args: readonly string[], options?: { input?: string; env?: Record<string, string> }): RunResult;
  fetch: typeof fetch;
  log(line: string): void;
  sleep(ms: number): Promise<void>;
  now(): Date;
}

export interface Files {
  /** The repository root: where the files are kept, and where the Railway CLI runs. */
  root: string;
  name: string;
}

export const settingsFile = (f: Files): string => join(f.root, `.env.prototype-${f.name}`);
export const secretsFile = (f: Files): string => `${settingsFile(f)}.secrets`;
export const stateFile = (f: Files, template = false): string =>
  `${settingsFile(f)}${template ? '.template' : ''}.state.json`;

/**
 * The oldest Railway CLI with every flag the deploy passes (checked against each command's --help in
 * 5.70.0, 5.79.0 and 5.80.3). `config apply` takes `--project` only from 5.80.0, so the deploy links
 * the checkout to the project right before each apply and doesn't pass it.
 */
export const MIN_RAILWAY_CLI = '5.70.0';

/** The version `railway --version` prints, as [major, minor, patch], or null. */
export function cliVersion(text: string): [number, number, number] | null {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export function isAtLeast(version: [number, number, number], minimum: string): boolean {
  const min = cliVersion(minimum) ?? [0, 0, 0];
  for (let i = 0; i < 3; i++) if (version[i] !== min[i]) return (version[i] ?? 0) > (min[i] ?? 0);
  return true;
}

/** The oldest Node the Railway CLI can run the definition file on; the repository runs 24. */
export const NODE_MAJOR = 24;

const NAME = /^[a-z0-9][a-z0-9-]{1,40}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Voice's settings in the settings file (`secret: false`) or the secrets file, as `NAME=` lines. */
const voiceLines = (part: VoicePart, secret: boolean): string =>
  VOICE_SETTINGS.filter((s) => s.part === part && s.secret === secret)
    .map((s) => `${s.name}=`)
    .join('\n');

export const SETTINGS_TEMPLATE = (
  name: string,
): string => `# Settings for the prototype deployment "${name}" (docs/deployment/railway-prototype.md).
# Read by: bun infra/src/cli.ts prototype <command> ${name}. This file holds no secret: keys and
# passwords go in the secrets file beside it. After a change, run \`up\` again.

# The Railway project's name. Railway makes a new project with it.
PROJECT_NAME=${name}

# Optional: the Railway workspace (ID or name) to make the project in. Empty: your default one.
RAILWAY_WORKSPACE=

# The kit's first super admin: the seed makes this account, and its password is in the secrets file.
ADMIN_EMAIL=

# Optional: the kit and the Voice UI on two hosts of a domain you own, directly under that one domain
# (the guide, "The Voice UI"): the kit, with its sign-in and admin console, at AUTH_HOST, and the UI at
# UI_HOST, signed in with the kit's session. A dev deployment: dev-auth.devresponse.com and
# dev-voice.devresponse.com. Empty, there is no UI, and the kit and the Voice API run on Railway's own
# domains. \`up\` prints the DNS records to add.
AUTH_HOST=
UI_HOST=

# Optional: the kit's email (the guide, "The kit's email"). Empty, the kit sends no email: it keeps each
# one in its outbox, so no verification, password-reset or invitation link arrives. resend or mailgun;
# the provider's API key goes in the secrets file.
EMAIL_PROVIDER=
# The sender, on a domain verified with the provider, such as: DevResponse <no-reply@your-domain>
EMAIL_FROM=
# Mailgun only: the sending domain, and https://api.eu.mailgun.net for an account in the EU region.
MAILGUN_DOMAIN=
MAILGUN_BASE_URL=

# Optional: Voice's storage, two Cloudflare R2 buckets (the guide, "Voice's storage"): the account's ID,
# the files bucket and the deletion log's bucket. Their tokens go in the secrets file. Empty, uploads,
# documents, greetings and recordings fail, and so does every deletion, which Voice logs first.
${voiceLines('storage', false)}

# Optional: Voice's own email, Resend, and its fallbacks, Amazon SES and Postmark (the guide, "Voice's
# email, alerts and fallbacks"). Their keys go in the secrets file.
${voiceLines('email', false)}
${voiceLines('email-ses', false)}
${voiceLines('email-fallback', false)}

# Optional: where Voice's pages and its daily digest go, comma separated. They are sent by Voice's email.
${voiceLines('alerts', false)}

# Optional: the model of the LLM jobs' fallback, Anthropic (its key goes in the secrets file).
${voiceLines('llm-fallback', false)}

# Optional: payments with Stripe (the guide, "Payments and other products"): on once Stripe Tax is set
# up there. The two keys go in the secrets file. Empty, nothing can be bought.
${voiceLines('payments', false)}

# Optional: Authorize.net as a second payment provider: test (the default) for a sandbox account, and the
# one currency the account takes (CAD by default). Its three keys go in the secrets file. It adds no sales
# tax, so BILLING_TAX_RATES has the rates (CA-ON=13,CA-QC=14.975,... with every province), or none.
${voiceLines('payments-second', false)}

# Optional: the kit IDs of the organizations of other DevResponse products, such as AlloPages, comma
# separated. Their servers may open a Voice account for a business they verified.
${voiceLines('products', false)}

# Optional: what each minute, text, reply, email, phone number and payment costs you, in cents of CAD, so
# operators see each organization's margin (the billing runbook lists the names). Keep it out of the repository.
${voiceLines('margins', false)}
`;

export const SECRETS_TEMPLATE = `# Secrets for the prototype deployment. Never commit this file (.gitignore keeps .env.* out).
# Read by: bun infra/src/cli.ts prototype <command> <name>. After a change, run \`up\` again.

# Optional: the operator's own OpenAI and Twilio keys (the guide, "Calls"). Left empty, the edge and the
# runner get placeholders: everything starts and the API works, but no call connects.
${VENDOR_KEYS.map((name) => `${name}=`).join('\n')}

# Optional: the API key of the kit's email provider (EMAIL_PROVIDER in the settings file). Voice's own
# email is sent with the same Resend key, once RESEND_FROM is in the settings file.
${Object.values(EMAIL_KEYS)
  .map((name) => `${name}=`)
  .join('\n')}

# Optional: Voice's storage, two R2 API tokens, each with Object Read & Write on its own bucket only:
# the files bucket's, then the deletion log's.
${voiceLines('storage', true)}

# Optional: the fallbacks of Voice's email: an IAM user's access key for SES, and a Postmark server token.
${voiceLines('email-ses', true)}
${voiceLines('email-fallback', true)}

# Optional: the LLM jobs' fallback, an Anthropic API key.
${voiceLines('llm-fallback', true)}

# Optional: payments: Stripe's secret key, a test one (sk_test_...), and its webhook endpoint's secret.
${voiceLines('payments', true)}

# Optional: the second payment provider: the API login ID, the transaction key and the signature key of an
# Authorize.net sandbox account.
${voiceLines('payments-second', true)}

# Made by \`up\` on its first run, and kept here so a later run sets the same values. Leave them.
`;

/**
 * Reads KEY=value lines; a value is the rest of the line, so a JSON value needs no quoting. A value in
 * one pair of matching quotes is read without them, as dotenv files are.
 */
export function parseEnvFile(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (match?.[1] === undefined) continue;
    const value = (match[2] ?? '').trim();
    const quoted = /^(["'])(.*)\1$/.exec(value);
    values[match[1]] = quoted ? (quoted[2] ?? '') : value;
  }
  return values;
}

/**
 * The kit's email from the settings file and its key from the secrets file, and what the kit would
 * refuse in them. No provider means no email, and nothing to check.
 */
export function kitEmailSettings(
  settings: Record<string, string>,
  secrets: Record<string, string>,
): { email: KitEmail | null; problems: string[] } {
  const provider = (settings.EMAIL_PROVIDER ?? '').toLowerCase();
  if (provider === '') return { email: null, problems: [] };
  if (!Object.hasOwn(EMAIL_KEYS, provider)) {
    return { email: null, problems: [`EMAIL_PROVIDER=${provider}: resend or mailgun, or empty for no email`] };
  }
  const name = provider as KitEmail['provider'];
  const email: KitEmail = { provider: name, from: settings.EMAIL_FROM ?? '' };
  const problems: string[] = [];
  const sender =
    email.from === '' ? 'is empty: the sender, such as DevResponse <no-reply@your-domain>' : senderProblem(email.from);
  if (sender) problems.push(`EMAIL_FROM ${sender}`);
  if (!secrets[EMAIL_KEYS[name]]) problems.push(`${EMAIL_KEYS[name]} is empty in the secrets file: ${name}'s API key`);
  if (name === 'mailgun') {
    if (settings.MAILGUN_DOMAIN) email.mailgunDomain = settings.MAILGUN_DOMAIN;
    else problems.push('MAILGUN_DOMAIN is empty: your Mailgun sending domain, which EMAIL_FROM must be on');
    const base = settings.MAILGUN_BASE_URL ?? '';
    if (/^https:\/\/[^/\s]+\/?$/.test(base)) email.mailgunBaseUrl = base.replace(/\/$/, '');
    else if (base !== '') problems.push('MAILGUN_BASE_URL must be an https origin, such as https://api.eu.mailgun.net');
  }
  return { email, problems };
}

/** Voice's own settings as the two files give them, which parts of Voice they turn on, and what is wrong in them. */
export interface VoiceSettings {
  /** Each setting given, by name: the secret ones from the secrets file, the others from the settings file. */
  values: Record<string, string>;
  /** The parts every needed setting is given for. */
  on: VoicePart[];
  problems: string[];
}

/**
 * Voice's own settings from the settings file and the secrets file (src/prototype.ts, `VOICE_SETTINGS`),
 * checked as a whole: a part is given with every setting it needs or not at all, a secret is never in the
 * settings file, the deletion log has a bucket of its own, and each sender is one a provider can send
 * from (the kit's rule). Each value's form is Voice's own check (`voiceSchemaProblems`).
 */
export function voiceSettingsFrom(settings: Record<string, string>, secrets: Record<string, string>): VoiceSettings {
  const values: Record<string, string> = {};
  const problems: string[] = [];
  for (const setting of VOICE_SETTINGS) {
    const value = (setting.secret ? secrets[setting.name] : settings[setting.name] || secrets[setting.name]) ?? '';
    if (value.trim() !== '') values[setting.name] = value.trim();
    if (setting.secret && (settings[setting.name] ?? '').trim() !== '') {
      problems.push(`${setting.name} is a secret: move it to the secrets file, and empty it in the settings file`);
    }
  }
  // Without Voice's sender, the Resend key is the kit's email alone.
  if (values.RESEND_FROM === undefined) delete values.RESEND_API_KEY;
  const on: VoicePart[] = [];
  for (const part of Object.keys(VOICE_PARTS) as VoicePart[]) {
    const ofPart = VOICE_SETTINGS.filter((s) => s.part === part);
    const given = ofPart.filter((s) => values[s.name] !== undefined).map((s) => s.name);
    const missing = ofPart.filter((s) => s.needed && values[s.name] === undefined).map((s) => s.name);
    if (!given.length) continue;
    if (missing.length) {
      problems.push(
        `${VOICE_PARTS[part]}: ${given.join(', ')} ${given.length === 1 ? 'is' : 'are'} set, but ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} empty: give all of them, or none`,
      );
    } else {
      on.push(part);
    }
  }
  if (values.R2_BUCKET !== undefined && values.R2_BUCKET === values.R2_DELETION_LOG_BUCKET) {
    problems.push(
      'R2_BUCKET and R2_DELETION_LOG_BUCKET must be two buckets: the deletion log is kept apart from the files it records the deletion of',
    );
  }
  for (const name of ['RESEND_FROM', 'SES_FROM', 'POSTMARK_FROM']) {
    const sender = values[name];
    const problem = sender === undefined ? null : senderProblem(sender);
    if (problem) problems.push(`${name} ${problem}`);
  }
  return { values, on, problems };
}

/**
 * What Voice would refuse in these values when the edge or the runner starts, by the schema of the
 * package that declares each one: the same check the server makes, so a value it would refuse stops
 * the deploy command before anything is made. Zod's messages describe the expected form and never
 * repeat the value.
 */
export async function voiceSchemaProblems(values: Record<string, string>): Promise<string[]> {
  const { discoverEnv } = await import('@devresponse/voice-core');
  const schemas = new Map(
    (await discoverEnv())
      .filter((d) => d.declaration.roles.includes('edge'))
      .flatMap((d) => Object.entries(d.declaration.vars)),
  );
  return Object.entries(values).flatMap(([name, value]) => {
    const result = schemas.get(name)?.safeParse(value);
    return result && !result.success
      ? [`${name}: ${result.error.issues.map((issue) => issue.message).join('; ')}`]
      : [];
  });
}

/**
 * The CORS rules the files bucket needs for the Voice UI, in the form `wrangler r2 bucket cors set`
 * takes: its pages upload with a signed PUT carrying only Content-Type, and read files with a GET
 * (packages/adapters/storage-r2 runbook). Only the UI's own origin is allowed.
 */
export function storageCors(uiHost: string): unknown {
  return {
    rules: [
      {
        allowed: { origins: [`https://${uiHost}`], methods: ['GET', 'PUT'], headers: ['content-type'] },
        maxAgeSeconds: 3600,
      },
    ],
  };
}

/** A short digest of values, so the state file tells a changed value from the one set, without holding either. */
export function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
}

/** A new value for a secret, in the form the service that reads it checks. */
export function makeSecret(kind: PrototypeSecret['kind']): string {
  switch (kind) {
    case 'password':
      return randomBytes(30).toString('base64url');
    case 'base64-32':
      return randomBytes(32).toString('base64');
    case 'key-ring':
      return `proto:${randomBytes(32).toString('base64')}`;
    case 'ed25519-jwk':
      return JSON.stringify(generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' }));
  }
}

/** The checks' placeholder for each vendor key (apps/server/check-env.json): valid in form, not real. */
export function placeholders(root: string): Record<string, string> {
  const all = JSON.parse(readFileSync(join(root, 'apps/server/check-env.json'), 'utf8')) as Record<string, string>;
  return Object.fromEntries(VENDOR_KEYS.map((name) => [name, all[name] ?? '']));
}

/** The Voice UI's side of the deployment (`AUTH_HOST`, `UI_HOST`). */
export interface UiState {
  /** The kit's host the definition file was last applied with. */
  authHost: string;
  /** The UI's host the definition file was last applied with. */
  uiHost: string;
  /** The custom hosts added in Railway, each with its service, so later hosts delete them. */
  hosts: Record<string, string>;
}

/**
 * The UI's side of a state file. One written while the kit's host was named KIT_HOST has it as
 * `kitHost`; one written while the settings named a domain (`DOMAIN`, before both) had the kit at
 * kit.<domain> and the UI at voice.<domain>.
 */
export function uiStateFrom(raw: unknown): UiState | undefined {
  if (raw === null || typeof raw !== 'object') return undefined;
  const ui = raw as {
    authHost?: unknown;
    kitHost?: unknown;
    uiHost?: unknown;
    domain?: unknown;
    hosts?: Record<string, string>;
  };
  const hosts = ui.hosts ?? {};
  const authHost = ui.authHost ?? ui.kitHost;
  if (typeof authHost === 'string' && typeof ui.uiHost === 'string') {
    return { authHost, uiHost: ui.uiHost, hosts };
  }
  if (typeof ui.domain === 'string' && ui.domain !== '') {
    return { authHost: `kit.${ui.domain}`, uiHost: `voice.${ui.domain}`, hosts };
  }
  return undefined;
}

export interface State {
  projectId?: string;
  domains: Record<string, string>;
  done: Record<string, string>;
  /** The services an apply has given their image, so Railway deploys them. */
  sourced: string[];
  /** For each group of the operator's own settings, a fingerprint of the values last set in Railway. */
  operator?: Record<string, string>;
  /**
   * The optional settings `up` has set in Railway, as `service.NAME`, so it deletes each one there once
   * the files leave it empty (`railway variable set` takes no empty value).
   */
  optional?: string[];
  ui?: UiState;
}

const emptyState = (): State => ({ domains: {}, done: {}, sourced: [] });

/** A group of the operator's own settings, which `up` sets again when they change in the files. */
export interface SettingsGroup {
  id: 'keys' | 'email' | 'voice' | 'ui-storage';
  title: string;
  /** The variables `up` sets with `railway variable set`, each on the service that holds it. */
  variables: { service: string; name: string; value: string }[];
  /** The group's variables that may be unset: each one `up` set before and that is unset now is deleted. */
  optional: { service: string; name: string }[];
  /** Everything in the group, secrets included, for its fingerprint. */
  values: unknown;
  /** The services that read the variables when they start, so deploy again after a change. */
  deploy: string[];
  /**
   * The services whose variables the definition file writes from the group: an apply gives them their
   * new settings, and Railway deploys them. Such an apply may remove a variable, as turning a part off
   * does.
   */
  applied: string[];
  /** The variables (`service.NAME`) the definition file writes from the group, which such an apply may delete. */
  removable: string[];
}

/**
 * The groups that came after `up` began to keep fingerprints, with what a deployment made before had of
 * each: nothing. A state file without their fingerprint so compares the files with nothing, and a
 * deployment whose files give none of them changes nothing.
 */
const LATER_GROUPS: Partial<Record<SettingsGroup['id'], unknown>> = { voice: [], 'ui-storage': '' };

function readState(path: string): State {
  if (!existsSync(path)) return emptyState();
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<State>;
  const state: State = {
    domains: parsed.domains ?? {},
    done: parsed.done ?? {},
    // A project applied before services were created without their image has every image.
    sourced: parsed.sourced ?? (parsed.done?.apply ? [...SERVICES] : []),
    ...(parsed.projectId ? { projectId: parsed.projectId } : {}),
    ...(parsed.operator ? { operator: parsed.operator } : {}),
    ...(parsed.optional ? { optional: parsed.optional } : {}),
  };
  const ui = uiStateFrom(parsed.ui);
  return ui ? { ...state, ui } : state;
}

function writePrivate(path: string, text: string): void {
  writeFileSync(path, text, { mode: 0o600 });
  chmodSync(path, 0o600);
}

/** The first `id` in Railway's JSON answer, wherever it puts it. */
export function idFrom(stdout: string): string | undefined {
  try {
    const parsed = JSON.parse(stdout) as { id?: unknown; project?: { id?: unknown }; projectId?: unknown };
    const id = parsed.id ?? parsed.project?.id ?? parsed.projectId;
    return typeof id === 'string' ? id : undefined;
  } catch {
    return undefined;
  }
}

/** The generated domain in `railway domain --json`'s answer, as a bare host name. */
export function domainFrom(stdout: string): string | undefined {
  const found = /([a-z0-9-]+(?:\.[a-z0-9-]+)*\.up\.railway\.app)/i.exec(stdout);
  return found?.[1]?.toLowerCase();
}

/** The host names in `railway domain list --json`'s answer, generated and custom. */
export function hostsFrom(stdout: string): string[] {
  try {
    const parsed = JSON.parse(stdout) as { domains?: { domain?: unknown }[] };
    return (parsed.domains ?? []).flatMap((d) => (typeof d.domain === 'string' ? [d.domain.toLowerCase()] : []));
  } catch {
    return [];
  }
}

/** One DNS record a custom host needs: its type, its name in the zone, its value, and whether Railway sees it. */
export interface DnsRecord {
  type: string;
  name: string;
  value: string;
  done: boolean;
}

/** A custom host as Railway sees it (`railway domain status <host> --json`). */
export interface HostStatus {
  /** The DNS zone the records go in, such as example.com for kit.proto.example.com. */
  zone: string;
  records: DnsRecord[];
  /** Railway has checked the TXT record, so the host is the project's. */
  verified: boolean;
  /** Its certificate's state, such as `valid` or `issuing`. */
  certificate: string;
}

/**
 * Reads `railway domain status <host> --json`: the records Railway asks for, and the TXT record that
 * proves the host is ours until Railway has seen it, as the CLI's own table shows them (railwayapp/cli
 * src/commands/domain.rs, `print_dns`).
 */
export function hostStatusFrom(stdout: string): HostStatus | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  const domain = (parsed as { domain?: unknown } | null)?.domain;
  if (domain === null || typeof domain !== 'object') return undefined;
  const {
    dnsRecords,
    verification,
    certificate: cert,
  } = domain as {
    dnsRecords?: Record<string, unknown>[];
    verification?: { verified?: unknown; dnsHost?: unknown; token?: unknown };
    certificate?: { status?: unknown };
  };
  const rows = Array.isArray(dnsRecords) ? dnsRecords : [];
  const zone = String(rows.find((r) => typeof r.zone === 'string' && r.zone !== '')?.zone ?? '');
  const records: DnsRecord[] = rows.map((r) => ({
    type: String(r.recordType ?? '').replace(/^DNS_RECORD_TYPE_/, ''),
    name: String(r.name ?? ''),
    value: String(r.requiredValue ?? ''),
    done: r.status === 'DNS_RECORD_STATUS_PROPAGATED',
  }));
  const verified = verification?.verified === true;
  if (!verified && typeof verification?.dnsHost === 'string' && typeof verification.token === 'string') {
    const host = verification.dnsHost;
    const name = zone && host.endsWith(`.${zone}`) ? host.slice(0, -(zone.length + 1)) : host;
    records.push({
      type: 'TXT',
      name,
      value: `railway-verify=${verification.token.replace(/^(railway-verify=)+/, '')}`,
      done: false,
    });
  }
  const certificate = String(cert?.status ?? 'unknown')
    .replace(/^CERTIFICATE_STATUS_TYPE_/, '')
    .toLowerCase()
    .replace(/_/g, ' ');
  return { zone, records, verified, certificate };
}

/** A custom host's DNS records as lines to add, or one line once Railway has them all. */
export function dnsLines(host: string, status: HostStatus | undefined, service: string): string[] {
  if (!status) {
    return [
      `${host}: Railway gave no DNS records for it here. See them with \`railway domain status ${host} --service ${service}\`, or in Railway under ${service}, Settings, Networking`,
    ];
  }
  if (status.verified && status.records.every((r) => r.done)) {
    return [`${host}: DNS in place, certificate ${status.certificate}`];
  }
  const width = Math.max(...status.records.map((r) => r.name.length), 4) + 2;
  return [
    `${host}${status.zone ? `, in the DNS zone ${status.zone}` : ''}:`,
    ...status.records.map(
      (r) => `  ${r.type.padEnd(6)} ${r.name.padEnd(width)} ${r.value}${r.done ? '  (in place)' : ''}`,
    ),
  ];
}

export class Deployment {
  readonly files: Files;
  readonly tools: Tools;
  readonly dryRun: boolean;
  readonly template: boolean;
  settings: Record<string, string> = {};
  secrets: Record<string, string> = {};
  state: State = emptyState();
  /**
   * Each volume Railway has, with its size and region, as this run's last plan showed them: every apply
   * declares them so (PROTOTYPE_VOLUMES), or Railway's CLI would plan to move the volume.
   */
  private volumes: Record<string, VolumeConfig> = {};

  constructor(files: Files, tools: Tools, options: { dryRun?: boolean; template?: boolean } = {}) {
    this.files = files;
    this.tools = tools;
    this.dryRun = options.dryRun ?? false;
    this.template = options.template ?? false;
  }

  /** Writes the two files for a new deployment; refuses to overwrite either. */
  init(): void {
    if (!NAME.test(this.files.name)) throw new Error('Give a short name in lower case, such as voice-demo.');
    for (const path of [settingsFile(this.files), secretsFile(this.files)]) {
      if (existsSync(path)) throw new Error(`${path} exists already: edit it, or pick another name.`);
    }
    writeFileSync(settingsFile(this.files), SETTINGS_TEMPLATE(this.files.name));
    writePrivate(secretsFile(this.files), SECRETS_TEMPLATE);
    this.tools.log(`Wrote ${settingsFile(this.files)} and ${secretsFile(this.files)}.`);
    this.tools.log(`Set ADMIN_EMAIL, then run: bun infra/src/cli.ts prototype doctor ${this.files.name}`);
  }

  load(): void {
    const path = settingsFile(this.files);
    if (!existsSync(path)) {
      throw new Error(`${path} is missing: run bun infra/src/cli.ts prototype init ${this.files.name} first.`);
    }
    this.settings = parseEnvFile(readFileSync(path, 'utf8'));
    this.secrets = existsSync(secretsFile(this.files))
      ? parseEnvFile(readFileSync(secretsFile(this.files), 'utf8'))
      : {};
    this.state = readState(stateFile(this.files, this.template));
    const project = this.projectName();
    if (!NAME.test(project)) throw new Error(`PROJECT_NAME "${project}" must be a short name in lower case.`);
    if (!this.template && !EMAIL.test(this.settings.ADMIN_EMAIL ?? '')) {
      throw new Error(`Set ADMIN_EMAIL in ${path}: the kit's first super admin.`);
    }
  }

  projectName(): string {
    const base = this.settings.PROJECT_NAME || this.files.name;
    return this.template ? `${base}-template` : base;
  }

  private saveState(): void {
    if (!this.dryRun) writeFileSync(stateFile(this.files, this.template), `${JSON.stringify(this.state, null, 2)}\n`);
  }

  /** Keeps a secret this run made in the secrets file, so the next run sets the same value. */
  private keepSecret(name: string, value: string): void {
    this.secrets[name] = value;
    const path = secretsFile(this.files);
    const text = existsSync(path) ? readFileSync(path, 'utf8') : SECRETS_TEMPLATE;
    writePrivate(path, `${text.replace(/\n?$/, '\n')}${name}=${value}\n`);
  }

  /**
   * Runs Railway's CLI and returns what it printed. A call that fails throws with the CLI's own error
   * line and its last lines; with `quiet`, for an answer that holds secrets (Railway's plan), only from
   * what it wrote to standard error.
   */
  private railway(
    args: readonly string[],
    options: { input?: string; env?: Record<string, string>; quiet?: boolean } = {},
  ): string {
    const { quiet, ...given } = options;
    const result = this.tools.run('railway', args, {
      ...given,
      env: { ...given.env, RAILWAY_CALLER: 'script:prototype' },
    });
    if (result.status !== 0) {
      const lines = (quiet ? result.stderr : result.stderr || result.stdout)
        .trim()
        .split(/\r?\n/)
        .filter((l) => l.trim() !== '');
      // Keep the CLI's own error line (clap prints it first, then the usage) and the last lines.
      const first = lines.find((l) => /^error/i.test(l.trim()));
      const tail = lines.slice(-3);
      const said = [...(first && !tail.includes(first) ? [first] : []), ...tail].join('\n');
      throw new Error(
        `railway ${args.slice(0, 2).join(' ')} failed (exit ${result.status})${said ? `:\n${said}` : ''}`,
      );
    }
    return result.stdout;
  }

  private where(): string[] {
    if (!this.state.projectId) throw new Error('No project yet: run up first.');
    return ['--project', this.state.projectId, '--environment', ENVIRONMENT];
  }

  private async step(id: string, title: string, work: () => Promise<void> | void): Promise<void> {
    if (this.state.done[id]) {
      this.tools.log(`= ${title} (done ${this.state.done[id]})`);
      return;
    }
    this.tools.log(`${this.dryRun ? '~' : '+'} ${title}`);
    if (this.dryRun) return;
    await work();
    this.state.done[id] = this.tools.now().toISOString();
    this.saveState();
  }

  /** Sets one variable on one service, its value on standard input, without a deploy. */
  private setVariable(service: string, name: string, value: string): void {
    this.railway(['variable', 'set', name, '--stdin', '--service', service, ...this.where(), '--skip-deploys'], {
      input: value,
    });
  }

  /** The kit's email from the files, or null for none. Throws with what the kit would refuse. */
  kitEmail(): KitEmail | null {
    const { email, problems } = kitEmailSettings(this.settings, this.secrets);
    if (problems.length) {
      throw new Error(
        `The kit's email, in ${settingsFile(this.files)} and its secrets file, would keep the kit from starting. Fix it, or empty EMAIL_PROVIDER:\n  ${problems.join('\n  ')}`,
      );
    }
    return email;
  }

  /**
   * The kit's and the Voice UI's hosts from the settings file (`AUTH_HOST`, `UI_HOST`), or null for no
   * UI. Throws on hosts it can't use, and on the names that came before and are no longer read:
   * `DOMAIN`, and `KIT_HOST`, which is `AUTH_HOST` now.
   */
  uiSite(): Site | null {
    const legacy = (this.settings.DOMAIN ?? '').trim();
    if (legacy !== '') {
      throw new Error(
        `DOMAIN in ${settingsFile(this.files)} is no longer read: the kit's and the Voice UI's hosts are AUTH_HOST and UI_HOST now, such as AUTH_HOST=dev-auth.${legacy} and UI_HOST=dev-voice.${legacy} (the guide, "The Voice UI"). Set them, and delete the DOMAIN line.`,
      );
    }
    const renamed = (this.settings.KIT_HOST ?? '').trim();
    if (renamed !== '') {
      throw new Error(
        `KIT_HOST in ${settingsFile(this.files)} is AUTH_HOST now: change that line to AUTH_HOST=${renamed} (the guide, "The Voice UI").`,
      );
    }
    const { site, problems } = siteFrom(this.settings.AUTH_HOST, this.settings.UI_HOST);
    if (problems.length) throw new Error(`In ${settingsFile(this.files)}: ${problems.join('; ')}.`);
    return site;
  }

  /** The hosts the definition file was last applied with, or null: what every apply passes on. */
  appliedSite(): Site | null {
    const ui = this.template ? undefined : this.state.ui;
    return ui ? siteFrom(ui.authHost, ui.uiHost).site : null;
  }

  /** The kit's own origin, which its sign-in and admin routes check requests against. */
  kitOrigin(): string {
    const site = this.appliedSite();
    return site ? `https://${site.authHost}` : this.kitBase();
  }

  /**
   * Where the deploy command reaches the kit: the domain Railway generated for it, which needs no DNS
   * record and serves the kit whatever its own origin (the kit checks the Origin header, not the host).
   */
  kitBase(): string {
    return `https://${this.state.domains.kit}`;
  }

  /** The kit's handoff key (HANDOFF_SECRET), made once and kept in the secrets file like every secret. */
  private handoffKey(): string {
    let value = this.secrets[HANDOFF_SECRET.name];
    if (!value) {
      value = makeSecret(HANDOFF_SECRET.kind);
      if (!this.dryRun) this.keepSecret(HANDOFF_SECRET.name, value);
    }
    return value;
  }

  /**
   * Voice's own settings from the two files (storage, email, alerts, fallbacks). Throws with what is
   * wrong in them as a whole; `checkVoiceSettings` also checks each value as Voice does.
   */
  voiceSettings(): VoiceSettings {
    const found = voiceSettingsFrom(this.settings, this.secrets);
    if (found.problems.length) {
      throw new Error(
        `Voice's settings in ${settingsFile(this.files)} and its secrets file would fail. Fix them, or empty the part:\n  ${found.problems.join('\n  ')}`,
      );
    }
    return found;
  }

  /** voiceSettings(), and each value checked as the edge checks it when it starts: throws on any problem. */
  async checkVoiceSettings(): Promise<VoiceSettings> {
    const found = this.voiceSettings();
    const problems = await voiceSchemaProblems(found.values);
    if (problems.length) {
      throw new Error(
        `Voice would refuse to start with these settings in ${settingsFile(this.files)} and its secrets file:\n  ${problems.join('\n  ')}`,
      );
    }
    return found;
  }

  /** The origin of Voice's storage, which the Voice UI's pages upload to and play from, or null without storage. */
  storageOrigins(): string | null {
    const voice = voiceSettingsFrom(this.settings, this.secrets);
    return voice.on.includes('storage') && voice.values.R2_ACCOUNT_ID ? r2Origin(voice.values.R2_ACCOUNT_ID) : null;
  }

  /**
   * The name of the operator's trunk at the carrier once every vendor key is real, so the runner makes
   * it and numbers can be bought; null on placeholders, where the runner would fail at the carrier each
   * minute.
   */
  trunkName(): string | null {
    return this.placeholderKeys().length ? null : `voice-${this.projectName()}`;
  }

  /**
   * The operator's own settings, from the two files: the vendor keys and the trunk's name, which the
   * edge holds and the runner reads by reference, the kit's email, Voice's own settings, which the edge
   * holds too, and the Voice UI's storage origin, which the definition file writes. `up` sets a group
   * again whenever it changes there.
   */
  settingsGroups(): SettingsGroup[] {
    const fallback = placeholders(this.files.root);
    const keys: SettingsGroup['variables'] = VENDOR_KEYS.map((name) => ({
      service: 'edge',
      name,
      value: this.secrets[name] || fallback[name] || '',
    }));
    const trunk = this.trunkName();
    if (trunk) keys.push({ service: 'edge', name: TRUNK_NAME_VARIABLE, value: trunk });
    const email = this.kitEmail();
    const key = email
      ? [{ service: 'kit', name: EMAIL_KEYS[email.provider], value: this.secrets[EMAIL_KEYS[email.provider]] ?? '' }]
      : [];
    const { values } = this.voiceSettings();
    const voice = VOICE_SETTINGS.filter((setting) => values[setting.name] !== undefined).map((setting) => ({
      service: 'edge',
      name: setting.name,
      value: values[setting.name] ?? '',
    }));
    return [
      {
        id: 'keys',
        title: 'the vendor keys',
        variables: keys,
        optional: [{ service: 'edge', name: TRUNK_NAME_VARIABLE }],
        values: keys,
        deploy: ['edge', 'runner'],
        applied: [],
        removable: [],
      },
      {
        id: 'email',
        title: "the kit's email",
        variables: key,
        optional: [],
        values: { email, key },
        deploy: [],
        applied: ['kit'],
        removable: kitEmailVariableNames().map((name) => `kit.${name}`),
      },
      {
        id: 'voice',
        title: "Voice's settings",
        variables: voice,
        optional: VOICE_SETTINGS.map((setting) => ({ service: 'edge', name: setting.name })),
        values: voice,
        deploy: ['edge', 'runner'],
        applied: [],
        removable: [],
      },
      {
        id: 'ui-storage',
        title: "the Voice UI's storage origin",
        variables: [],
        optional: [],
        values: this.storageOrigins() ?? '',
        deploy: [],
        applied: [UI_SERVICE],
        removable: [`${UI_SERVICE}.${STORAGE_ORIGINS_VARIABLE}`],
      },
    ];
  }

  /** A fingerprint of each group of the operator's settings as the files hold them now. */
  settingsFingerprints(): Record<string, string> {
    return Object.fromEntries(this.settingsGroups().map((group) => [group.id, fingerprint(group.values)]));
  }

  /** The value `up` sets for each `'kept'` variable it owns, making and keeping any secret it lacks. */
  secretValues(): { service: string; name: string; value: string }[] {
    const values = PROTOTYPE_SECRETS.map((secret) => {
      let value = this.secrets[secret.name];
      if (!value) {
        value = makeSecret(secret.kind);
        if (!this.dryRun) this.keepSecret(secret.name, value);
      }
      return { service: secret.service, name: secret.name, value };
    });
    // The kit holds the handoff key only with the UI's hosts, where it has the Voice UI to launch.
    if (this.uiSite() ?? this.appliedSite()) {
      values.push({ service: HANDOFF_SECRET.service, name: HANDOFF_SECRET.name, value: this.handoffKey() });
    }
    for (const group of this.settingsGroups()) values.push(...group.variables);
    values.push({ service: 'kit-migrate', name: SEED_ADMIN_EMAIL_VARIABLE, value: this.settings.ADMIN_EMAIL ?? '' });
    return values;
  }

  /** secretValues() as the definition file reads them from PROTOTYPE_VALUES. */
  valuesForApply(): string {
    return JSON.stringify(Object.fromEntries(this.secretValues().map((v) => [`${v.service}.${v.name}`, v.value])));
  }

  /** The vendor keys still on placeholders. */
  placeholderKeys(): string[] {
    return VENDOR_KEYS.filter((name) => !this.secrets[name]);
  }

  async up(): Promise<void> {
    this.load();
    // A kit with an email setting it refuses doesn't start, nor Voice with a setting it refuses, and
    // hosts the kit can't use break its sign-in: stop before anything is made.
    this.kitEmail();
    await this.checkVoiceSettings();
    const site = this.uiSite();
    this.tools.log(
      `${this.dryRun ? 'Dry run: nothing is called or changed.\n' : ''}Prototype "${this.projectName()}" on Railway`,
    );
    this.tools.log(`Progress: ${stateFile(this.files)}\n`);
    await this.createProject();
    // Every service is created without its image, so Railway deploys nothing until the deploy step
    // ("The order of the deploy"). The apply carries the secrets, which the secrets step then sets
    // again on their own.
    await this.step('apply', `The services, from ${DEFINITION_FILE}, without their images: nothing deploys yet`, () => {
      // A new deployment starts on its hosts, if it has them: the kit's first deployment is at home there.
      if (site) this.state.ui = { authHost: site.authHost, uiHost: site.uiHost, hosts: {} };
      else delete this.state.ui;
      this.applyDefinition({ PROTOTYPE_VALUES: this.valuesForApply(), PROTOTYPE_SOURCES: '' });
      this.state.sourced = [];
    });
    await this.step(
      'secrets',
      'The secrets, the operator keys and the first admin, each on the service that holds it',
      () => {
        for (const { service, name, value } of this.secretValues()) this.setVariable(service, name, value);
        this.state.operator = this.settingsFingerprints();
        this.state.optional = this.optionalSet(this.settingsGroups());
        const missing = this.placeholderKeys();
        if (missing.length)
          this.tools.log(`  placeholders for ${missing.join(', ')}: no call connects until they are real`);
      },
    );
    await this.step('domains', 'Public domains for the kit and the edge', () => {
      for (const [service, port] of Object.entries(PUBLIC_SERVICES)) {
        const out = this.railway(['domain', '--service', service, '--port', String(port), ...this.where(), '--json']);
        const domain = domainFrom(out);
        if (!domain) throw new Error(`Railway made a domain for ${service} but its answer names none:\n${out.trim()}`);
        this.state.domains[service] = domain;
        this.tools.log(`  ${service}: https://${domain}`);
      }
    });
    await this.step('deploy', "Deploy Postgres and the parser, then the kit's migrations, then the kit", () =>
      this.deployWaves(BEFORE_CONNECT),
    );
    await this.step('connect', 'Connect Voice to the kit: operator organization and platform client', async () => {
      await this.waitReady(['kit']);
      await this.connectKit();
    });
    await this.step(
      'voice',
      'Deploy the edge and the runner, the kit again with the operator organization, then kit-cron',
      () => this.deployWaves(AFTER_CONNECT),
    );
    await this.step('ready', 'Wait for the kit and the edge to answer', () => this.waitReady());
    await this.applyChangedSettings();
    await this.syncUi();
    if (!this.dryRun) await this.summary();
  }

  /** The optional settings these groups set now, as `service.NAME`. */
  private optionalSet(groups: readonly SettingsGroup[]): string[] {
    return groups.flatMap((group) =>
      group.variables
        .filter((v) => group.optional.some((o) => o.service === v.service && o.name === v.name))
        .map((v) => `${v.service}.${v.name}`),
    );
  }

  /** Deletes a variable `up` set before, which the files now leave empty. One Railway no longer has is no error. */
  private deleteVariable(service: string, name: string): void {
    try {
      this.railway(['variable', 'delete', name, '--service', service, ...this.where(), '--json']);
    } catch (error) {
      if (!/not found/i.test((error as Error).message)) throw error;
    }
  }

  /**
   * Sets the operator's own settings again where they changed in the files since `up` set them, and
   * deploys the services that read them, so editing a file and running `up` again is all a change
   * takes: the vendor keys and Voice's own settings (the edge and the runner), the kit's email (the
   * kit) and the Voice UI's storage origin (the UI). An optional setting emptied in the files is deleted
   * from Railway. A deployment made before `up` kept track of the keys and the email counts as changed
   * for them, once.
   */
  async applyChangedSettings(): Promise<void> {
    if (!this.state.done.secrets) return;
    const last = (id: SettingsGroup['id']) =>
      this.state.operator?.[id] ?? (id in LATER_GROUPS ? fingerprint(LATER_GROUPS[id]) : undefined);
    const changed = this.settingsGroups().filter((group) => last(group.id) !== fingerprint(group.values));
    if (!changed.length) return;
    // Only a service that has its source deploys with new settings; one without has them when it gets it.
    const applied = [...new Set(changed.flatMap((group) => group.applied))].filter((service) =>
      this.state.sourced.includes(service),
    );
    const again = [...new Set(changed.flatMap((group) => group.deploy))].filter(
      (service) => !applied.includes(service),
    );
    const services = [...SERVICES, UI_SERVICE].filter(
      (service) => applied.includes(service) || again.includes(service),
    );
    this.tools.log(
      `${this.dryRun ? '~' : '+'} Changed in the files: ${changed.map((group) => group.title).join(' and ')}. Set them${services.length ? `, and deploy ${services.join(', ')} again` : ''}`,
    );
    if (this.dryRun) return;
    const before = new Set(this.state.optional ?? []);
    const now = new Set(this.optionalSet(changed));
    for (const group of changed) {
      for (const { service, name, value } of group.variables) this.setVariable(service, name, value);
      for (const { service, name } of group.optional) {
        const key = `${service}.${name}`;
        if (before.has(key) && !now.has(key)) this.deleteVariable(service, name);
      }
    }
    const untouched = (this.state.optional ?? []).filter(
      (key) => !changed.some((group) => group.optional.some((o) => `${o.service}.${o.name}` === key)),
    );
    this.state.optional = [...untouched, ...now];
    this.saveState();
    // The kit's email and the UI's storage origin are written (or removed) by an apply, after which
    // Railway deploys the services whose variables changed; the rest were set without a deploy, so their
    // readers are deployed again.
    if (services.length) {
      await this.runWave({
        apply: applied.length > 0,
        // Turning the email or the storage off, or switching the email's provider, deletes their variables.
        removes: changed.flatMap((group) => group.removable),
        start: applied,
        again,
        wait: services,
      });
    }
    this.state.operator = {
      ...this.state.operator,
      ...Object.fromEntries(changed.map((group) => [group.id, fingerprint(group.values)])),
    };
    this.saveState();
  }

  /**
   * The Voice UI on the operator's own hosts (`AUTH_HOST`, `UI_HOST`; the guide, "The Voice UI"), once
   * the rest is up. Hosts given for the first time, or changed, are applied first: the kit moves to
   * https://<auth host>, the edge and the runner learn it (KIT_URL, VOICE_UI_ORIGIN), and Railway deploys
   * the three; the apply also makes the UI's service. A new deployment has its hosts from its first
   * apply. Then the hosts are added to Railway, with the DNS records each needs (earlier hosts are
   * deleted), the UI gets its source, which makes Railway build and deploy it, and it is registered in
   * the kit's app catalog, so the kit's app switcher lists it.
   */
  async syncUi(): Promise<void> {
    const want = this.uiSite();
    const applied = this.appliedSite();
    if (want === null) {
      if (applied === null) return;
      throw new Error(
        `AUTH_HOST and UI_HOST are empty in ${settingsFile(this.files)}, but the kit and the Voice UI of "${this.projectName()}" are at ${applied.authHost} and ${applied.uiHost}. Set AUTH_HOST=${applied.authHost} and UI_HOST=${applied.uiHost} again, or run reset to deploy the prototype again from scratch without the UI.`,
      );
    }
    const switching = applied?.authHost !== want.authHost || applied.uiHost !== want.uiHost;
    if (!switching && this.state.done.ui) return;
    this.tools.log(
      `${this.dryRun ? '~' : '+'} ${switching ? `The kit at https://${want.authHost}, then ` : ''}the Voice UI at https://${want.uiHost}, which Railway builds from ${UI_BUILD.repository}`,
    );
    if (this.dryRun) return;
    delete this.state.done.ui;
    this.state.ui = { authHost: want.authHost, uiHost: want.uiHost, hosts: this.state.ui?.hosts ?? {} };
    const others = ['kit', 'edge', 'runner'];
    if (switching) {
      // A UI built already (the hosts changed) deploys again with its new settings too.
      const start = [...others, ...(this.state.sourced.includes(UI_SERVICE) ? [UI_SERVICE] : [])];
      await this.runWave({ start, apply: true, wait: start }, UI_WAVE_TIMEOUT_MS, {
        // The kit's handoff key comes with the first apply that gives it the UI's hosts, as every secret does.
        env: { PROTOTYPE_VALUES: JSON.stringify({ [`kit.${HANDOFF_SECRET.name}`]: this.handoffKey() }) },
        afterStart: () => this.makeHosts(want),
      });
    } else {
      this.makeHosts(want);
    }
    // The UI's own wave also deploys again any of the others whose deployment failed: a run that
    // stopped goes on from here.
    try {
      await this.runWave({ start: [UI_SERVICE], wait: [UI_SERVICE, ...others] }, UI_WAVE_TIMEOUT_MS);
    } catch (error) {
      const message = (error as Error).message;
      if (!message.startsWith('railway config apply failed')) throw error;
      throw new Error(
        `${message}\nThe Voice UI's source is ${UI_BUILD.repository} on GitHub: Railway's GitHub app needs access to it (the guide, "The Voice UI"). Then run up again.`,
      );
    }
    await this.registerUi(want);
    this.state.done.ui = this.tools.now().toISOString();
    this.saveState();
  }

  /** The host names a service has in Railway, generated and custom. */
  private hostsOf(service: string): string[] {
    return hostsFrom(this.railway(['domain', 'list', '--service', service, ...this.where(), '--json']));
  }

  /**
   * Railway's DNS records for a custom host, and whether they are in place; undefined when Railway
   * doesn't say, which only changes what is printed: the deploy goes on.
   */
  private hostStatus(host: string, service: string): HostStatus | undefined {
    try {
      return hostStatusFrom(this.railway(['domain', 'status', host, '--service', service, ...this.where(), '--json']));
    } catch {
      return undefined;
    }
  }

  /**
   * Adds the kit's and the UI's hosts to Railway, each on its service, deletes earlier ones, and prints
   * the DNS records each host needs. A host Railway has already is kept.
   */
  private makeHosts(site: Site): void {
    const ui = this.state.ui;
    if (!ui) return;
    const wanted = customHosts(site);
    for (const [host, service] of Object.entries(ui.hosts)) {
      if (wanted.some((w) => w.host === host)) continue;
      if (this.hostsOf(service).includes(host)) {
        this.railway(['domain', 'delete', host, '--service', service, ...this.where(), '--yes', '--json']);
        this.tools.log(`  ${host}: deleted, as AUTH_HOST or UI_HOST changed`);
      }
      delete ui.hosts[host];
      this.saveState();
    }
    for (const { host, service, port } of wanted) {
      if (!this.hostsOf(service).includes(host)) {
        this.railway(['domain', host, '--service', service, '--port', String(port), ...this.where(), '--json']);
      }
      ui.hosts[host] = service;
      this.saveState();
    }
    this.tools.log(
      `  Add these DNS records at ${site.domain}'s DNS provider now (Railway checks them, then issues each host's certificate, within an hour):`,
    );
    for (const { host, service } of wanted) {
      for (const line of dnsLines(host, this.hostStatus(host, service), service)) this.tools.log(`    ${line}`);
    }
  }

  /**
   * Registers the UI in the kit's app catalog (kit docs/configuration.md, "Connecting Voice, step by
   * step", step 4). A kit whose new deployment Railway doesn't route to yet refuses its new origin with
   * a 403, so that is tried again for a minute.
   */
  private async registerUi(site: Site): Promise<void> {
    const password = this.secrets.SEED_ADMIN_PASSWORD;
    if (!password) throw new Error('SEED_ADMIN_PASSWORD is missing from the secrets file: run up first.');
    const kit = { base: this.kitBase(), origin: this.kitOrigin(), email: this.settings.ADMIN_EMAIL ?? '', password };
    for (let attempt = 1; ; attempt++) {
      try {
        const done = await registerUiApp(this.tools.fetch, kit, `https://${site.uiHost}`);
        this.tools.log(`  the kit's app switcher lists the Voice UI (app ${UI_APP_ID}, ${done})`);
        return;
      } catch (error) {
        if (!(error instanceof KitRefused && error.status === 403) || attempt >= 6) throw error;
        await this.tools.sleep(10_000);
      }
    }
  }

  private async createProject(): Promise<void> {
    await this.step('project', `A Railway project named ${this.projectName()}`, () => {
      const workspace = this.settings.RAILWAY_WORKSPACE ? ['--workspace', this.settings.RAILWAY_WORKSPACE] : [];
      const out = this.railway(['init', '--name', this.projectName(), ...workspace, '--json']);
      const id = idFrom(out);
      if (!id) throw new Error(`railway init made a project but its answer names no id:\n${out.trim()}`);
      this.state.projectId = id;
      this.tools.log(`  project ${id}`);
    });
    await this.step('link', 'Link this checkout to it', () => {
      this.railway(['link', '--project', this.state.projectId ?? '', '--environment', ENVIRONMENT, '--json']);
    });
  }

  /** Refuses a Railway CLI older than MIN_RAILWAY_CLI, with the command that updates it. */
  private checkCli(): void {
    const out = this.railway(['--version']);
    const version = cliVersion(out);
    if (version === null || !isAtLeast(version, MIN_RAILWAY_CLI)) {
      throw new Error(
        `The Railway CLI is ${out.trim() || 'of an unknown version'}; the deploy needs ${MIN_RAILWAY_CLI} or later. Update it: npm install --global @railway/cli@latest`,
      );
    }
  }

  /**
   * Applies the definition file to this deployment's project. Linking first makes the apply act on
   * this project even on a CLI without `config apply --project` (before 5.80.0), and after another
   * project (the template's, or another prototype's) was linked in between.
   */
  private applyDefinition(env: Record<string, string> = {}, removes: readonly string[] = []): void {
    this.checkCli();
    // On every apply: an apply removes the kit's email variables when the file doesn't declare them,
    // the Voice UI, with the kit's settings for it, without its hosts, and the UI's storage origin
    // without it; and it would move or shrink a volume declared other than as Railway made it.
    const email = this.template ? null : this.kitEmail();
    const site = this.appliedSite();
    this.railway(['link', '--project', this.state.projectId ?? '', '--environment', ENVIRONMENT, '--json']);
    const settings = () => ({
      PROTOTYPE_EMAIL: email ? JSON.stringify(email) : '',
      PROTOTYPE_AUTH_HOST: site?.authHost ?? '',
      PROTOTYPE_UI_HOST: site?.uiHost ?? '',
      PROTOTYPE_STORAGE_ORIGINS: this.template ? '' : (this.storageOrigins() ?? ''),
      PROTOTYPE_VOLUMES: JSON.stringify(this.volumes),
      ...env,
    });
    let plan = this.plan(settings());
    if (JSON.stringify(plan.volumes) !== JSON.stringify(this.volumes)) {
      // A volume Railway has that this run doesn't declare as it is yet, such as the one the first apply
      // made: declared with its size and region, the plan changes neither.
      this.volumes = plan.volumes;
      plan = this.plan(settings());
    }
    const destructive = plan.changes.filter((change) => change.severity === 'destructive');
    const refused = destructive.filter((change) => !removes.includes(deletedVariable(change) ?? ''));
    if (refused.length) throw new Error(refusal(refused));
    if (destructive.length) {
      this.tools.log(
        `  Railway deletes ${destructive.map((change) => deletedVariable(change)).join(', ')}, which the files no longer give`,
      );
    }
    this.railway(
      [
        'config',
        'apply',
        '--file',
        DEFINITION_FILE,
        '--environment',
        ENVIRONMENT,
        '--yes',
        ...(destructive.length ? ['--confirm-destructive'] : []),
      ],
      { env: settings() },
    );
  }

  /** Railway's plan for an apply with these settings: what it would change, and the volumes it has. */
  private plan(env: Record<string, string>): ReturnType<typeof planFrom> {
    const out = this.railway(['config', 'plan', '--file', DEFINITION_FILE, '--environment', ENVIRONMENT, '--json'], {
      env,
      quiet: true,
    });
    return planFrom(out);
  }

  private latestDeployment(service: string): { id: string; status: string } | undefined {
    const out = this.railway(['deployment', 'list', '--service', service, ...this.where(), '--limit', '1', '--json']);
    return deploymentsFrom(out)[0];
  }

  /**
   * Starts a new deployment of a service from its image tag. A plain `railway redeploy` is refused
   * while the service's latest deployment is still building or deploying, was removed, or does not
   * exist; `--from-source` (CLI 5.70 and later) is not.
   */
  private deployAgain(service: string): void {
    try {
      this.railway(['redeploy', '--service', service, ...this.where(), '--from-source', '--yes']);
    } catch (fromSource) {
      try {
        this.railway(['redeploy', '--service', service, ...this.where(), '--yes']);
      } catch (plain) {
        throw new Error(`${(fromSource as Error).message}\n${(plain as Error).message}`);
      }
    }
  }

  /** Runs each wave in turn. */
  async deployWaves(waves: readonly Wave[], timeoutMs = 15 * 60_000): Promise<void> {
    for (const wave of waves) await this.runWave(wave, timeoutMs);
  }

  /**
   * One wave: an apply gives `start` their image or, with `apply`, their changed settings (Railway then
   * deploys them), `again` are deployed again, and so is any other service of the wave whose deployment
   * failed or that has none (a run that stopped and goes on). Then `afterStart` runs, if given, and it
   * waits, `timeoutMs` at most, for each of `wait` to deploy well. `env` goes to the apply.
   */
  async runWave(
    wave: Wave,
    timeoutMs = 15 * 60_000,
    options: { env?: Record<string, string>; afterStart?: () => void | Promise<void> } = {},
  ): Promise<void> {
    const now = () => this.tools.now().getTime();
    const watched = [...new Set([...wave.start, ...(wave.again ?? []), ...wave.wait])];
    const before = new Map(watched.map((service) => [service, this.latestDeployment(service)] as const));
    const fresh = wave.start.filter((service) => !this.state.sourced.includes(service));
    if (fresh.length || wave.apply) {
      const sourced = [...this.state.sourced, ...fresh];
      this.applyDefinition({ PROTOTYPE_SOURCES: sourced.join(','), ...options.env }, wave.removes ?? []);
      this.state.sourced = sourced;
      this.saveState();
    }
    // The services this apply should make Railway deploy.
    const applied = wave.apply ? wave.start : fresh;
    // What each wait ends on: a deployment newer than `after`, or the deployment `id` (or a newer one).
    const targets = new Map<string, { after?: string; id?: string; kick?: number }>();
    for (const service of watched) {
      const latest = before.get(service);
      if (applied.includes(service)) {
        targets.set(service, { ...(latest ? { after: latest.id } : {}), kick: now() + FIRST_DEPLOYMENT_GRACE_MS });
        this.tools.log(`  ${service}: deploying`);
      } else if (wave.again?.includes(service) || !latest || DEPLOY_FAILED.has(latest.status)) {
        targets.set(service, latest ? { after: latest.id } : {});
        this.deployAgain(service);
        this.tools.log(`  ${service}: deploying again`);
      } else {
        targets.set(service, { id: latest.id });
        this.tools.log(`  ${service}: waiting for its deployment ${latest.id} (${latest.status.toLowerCase()})`);
      }
    }
    await options.afterStart?.();
    const deadline = now() + timeoutMs;
    const waiting = new Set(watched);
    while (waiting.size) {
      for (const service of [...waiting]) {
        const target = targets.get(service) ?? {};
        const latest = this.latestDeployment(service);
        if (!latest || (target.id === undefined && latest.id === target.after)) {
          if (target.kick !== undefined && now() > target.kick) {
            // Railway started no deployment when the service got its image or its settings: start one.
            delete target.kick;
            this.deployAgain(service);
            this.tools.log(`  ${service}: no deployment yet, so one was started`);
          }
          continue;
        }
        target.id = latest.id;
        if (!wave.wait.includes(service)) {
          waiting.delete(service);
          this.tools.log(`  ${service}: ${latest.status.toLowerCase()}`);
          continue;
        }
        if (DEPLOY_FAILED.has(latest.status)) {
          throw new Error(
            `${service}'s deployment ${latest.id} ended ${latest.status}. Look at its ${service === UI_SERVICE ? `build and deploy logs in Railway (a build that can't fetch ${UI_BUILD.repository} needs Railway's GitHub app to have access to it)` : 'deploy logs in Railway'}, then run up again.`,
          );
        }
        if (DEPLOY_DONE.has(latest.status)) {
          waiting.delete(service);
          this.tools.log(`  ${service}: ${latest.status.toLowerCase()}`);
        }
      }
      if (!waiting.size) break;
      if (now() > deadline) {
        throw new Error(
          `${[...waiting].join(', ')} did not finish deploying in time. Look at the deployments in Railway, then run up again.`,
        );
      }
      await this.tools.sleep(10_000);
    }
  }

  /** Waits, `timeoutMs` at most, until each of `services` (the kit, the edge) answers on its domain. */
  async waitReady(services: readonly ('kit' | 'edge')[] = ['kit', 'edge'], timeoutMs = 20 * 60_000): Promise<void> {
    const paths = { kit: '/api/health/ready', edge: '/healthz' } as const;
    const checks = services.map(
      (service) => [service, `https://${this.state.domains[service]}${paths[service]}`] as const,
    );
    const deadline = this.tools.now().getTime() + timeoutMs;
    for (const [service, url] of checks) {
      let last = 'no answer';
      for (;;) {
        try {
          const response = await this.tools.fetch(url);
          if (response.ok) break;
          last = `HTTP ${response.status}`;
        } catch (error) {
          last = (error as Error).message;
        }
        if (this.tools.now().getTime() > deadline) {
          throw new Error(
            `${service} did not answer ${url} in time (${last}). Look at its deploy logs in Railway, then run up again.`,
          );
        }
        await this.tools.sleep(10_000);
      }
      this.tools.log(`  ${service} answers ${url}`);
    }
  }

  /**
   * Registers Voice's clients in the kit and gives Voice the kit's operator organization, set
   * without a deploy: `up` deploys the edge and the runner after it, and the kit again.
   */
  async connectKit(): Promise<void> {
    const password = this.secrets.SEED_ADMIN_PASSWORD;
    if (!password) throw new Error('SEED_ADMIN_PASSWORD is missing from the secrets file: run up first.');
    const result = await kitConnect(
      this.tools.fetch,
      this.kitOrigin(),
      this.settings.ADMIN_EMAIL ?? '',
      password,
      this.kitBase(),
    );
    this.setVariable('kit', 'VOICE_OPERATOR_ORG_ID', result.organizationId);
    this.setVariable('edge', 'VOICE_OPERATOR_ORG_ID', result.organizationId);
    if (result.client) {
      this.keepSecret('KIT_PLATFORM_CLIENT_ID', result.client.clientId);
      this.keepSecret('KIT_PLATFORM_CLIENT_SECRET', result.client.clientSecret);
    }
    const clientId = this.secrets.KIT_PLATFORM_CLIENT_ID;
    const clientSecret = this.secrets.KIT_PLATFORM_CLIENT_SECRET;
    if (!clientId || !clientSecret) {
      throw new Error(
        'The kit has a platform client already, and the secrets file has no copy of it. Revoke it in the kit (Administrator, OAuth clients), then run connect again.',
      );
    }
    this.setVariable('edge', 'KIT_PLATFORM_CLIENT_ID', clientId);
    this.setVariable('edge', 'KIT_PLATFORM_CLIENT_SECRET', clientSecret);
    this.tools.log(`  operator organization ${result.organizationId}; platform client ${clientId}`);
    if (result.plansClient) {
      this.keepSecret('KIT_PLANS_CLIENT_ID', result.plansClient.clientId);
      this.keepSecret('KIT_PLANS_CLIENT_SECRET', result.plansClient.clientSecret);
    }
    const plansId = this.secrets.KIT_PLANS_CLIENT_ID;
    const plansSecret = this.secrets.KIT_PLANS_CLIENT_SECRET;
    if (plansId && plansSecret) {
      this.setVariable('edge', 'KIT_PLANS_CLIENT_ID', plansId);
      this.setVariable('edge', 'KIT_PLANS_CLIENT_SECRET', plansSecret);
      this.tools.log(`  client for plans ${plansId}`);
    } else {
      // Not needed to run: Voice enforces each organization's tier itself.
      this.tools.log(
        "  no client for plans, so the kit isn't told which tier an organization is on. If the kit has one already, revoke it there (Administrator, OAuth clients) and run connect again.",
      );
    }
  }

  /** `connect` on its own, after a kit was reset or the client revoked: then the three deploy again. */
  async connect(): Promise<void> {
    this.load();
    delete this.state.done.connect;
    await this.step('connect', 'Connect Voice to the kit: operator organization and platform client', async () => {
      await this.connectKit();
      await this.runWave({ start: [], again: ['kit', 'edge', 'runner'], wait: ['kit', 'edge', 'runner'] });
    });
  }

  /**
   * Brings a deployment to the definition and the images of this checkout's version: `up` skips the steps
   * it has done, so it changes neither. The database's migrations run first, then an apply gives the kit,
   * the Voice services and the UI their settings, then `connect` registers what a newer Voice needs in the
   * kit and deploys the three again from their newest image. With `postgres`, Postgres is deployed again
   * before all that, with a minute or so without a database: needed only for a change to its image.
   */
  async update(options: { postgres?: boolean } = {}): Promise<void> {
    this.load();
    if (!this.state.done.ready) throw new Error(`"${this.projectName()}" isn't deployed yet: run up first.`);
    this.kitEmail();
    await this.checkVoiceSettings();
    this.tools.log(`${this.dryRun ? 'Dry run: nothing is called or changed.\n' : ''}Update "${this.projectName()}"`);
    const ui = this.state.sourced.includes(UI_SERVICE) ? [UI_SERVICE] : [];
    const waves: { title: string; wave: Wave }[] = [
      ...(options.postgres
        ? [{ title: 'Postgres: Voice and the kit have no database for a moment', wave: again('postgres') }]
        : []),
      { title: "The parser and the kit's migrations", wave: again('parser', 'kit-migrate') },
      {
        title: 'The definition: settings, health checks and copies',
        wave: { start: ['kit', 'edge', 'runner', ...ui], apply: true, wait: ['kit', 'edge', 'runner', ...ui] },
      },
    ];
    if (this.dryRun) {
      for (const { title } of waves) this.tools.log(`~ ${title}`);
      this.tools.log('~ Connect Voice to the kit, then the kit, the edge and the runner from their newest image');
      return;
    }
    if (options.postgres) {
      // Two Postgres containers on one volume overwrite each other's files, so never beside one that starts.
      const latest = this.latestDeployment('postgres');
      if (!latest || !DEPLOY_DONE.has(latest.status)) {
        throw new Error(
          `Postgres's latest deployment is ${latest?.status.toLowerCase() ?? 'missing'}, not running. Look at it in Railway first; nothing was changed.`,
        );
      }
    }
    for (const { title, wave } of waves) {
      this.tools.log(`+ ${title}`);
      await this.runWave(wave, ui.length ? UI_WAVE_TIMEOUT_MS : undefined);
    }
    await this.waitReady(['kit']);
    await this.connect();
    await this.runWave({ start: [], again: ['kit-cron'], wait: [] });
    await this.waitReady();
  }

  async summary(): Promise<void> {
    const { edge } = this.state.domains;
    const site = this.appliedSite();
    this.tools.log('\nThe prototype is up.');
    this.tools.log(
      `  Kit (admin): ${this.kitOrigin()}  sign in as ${this.settings.ADMIN_EMAIL}, password SEED_ADMIN_PASSWORD in ${secretsFile(this.files)}`,
    );
    this.tools.log(
      site
        ? `  Voice UI:    https://${site.uiHost}  (the kit's app switcher lists it too)`
        : `  Voice UI:    none. Set AUTH_HOST and UI_HOST in ${settingsFile(this.files)} to two hosts of a domain you own, and run up again (the guide, "The Voice UI").`,
    );
    this.tools.log(`  Voice API:   https://${edge}/v1  (OpenAI webhook: https://${edge}/hooks/openai/env_openai)`);
    this.tools.log(`  In Claude:   https://${edge}/mcp/voice  (the platform: https://${edge}/mcp/operator)`);
    const missing = this.placeholderKeys();
    const trunk = this.trunkName();
    this.tools.log(
      missing.length
        ? `  Calls:       placeholders for ${missing.join(', ')}. Set them in the secrets file and run up again.`
        : `  Calls:       the operator's keys are set, and the runner keeps the trunk ${trunk} at the carrier, which buying a number needs`,
    );
    const email = this.kitEmail();
    this.tools.log(
      email
        ? `  Email:       the kit sends with ${email.provider}, from ${email.from}`
        : `  Email:       off. The kit keeps each email in its outbox and sends none: set EMAIL_PROVIDER in ${settingsFile(this.files)} and run up again.`,
    );
    const voice = this.voiceSettings();
    this.tools.log(
      voice.on.includes('storage')
        ? `  Storage:     Cloudflare R2, files in ${voice.values.R2_BUCKET}, the deletion log in ${voice.values.R2_DELETION_LOG_BUCKET}`
        : `  Storage:     off. Uploads, documents, greetings and recordings fail, and so does every deletion: set R2_* in the two files and run up again (the guide, "Voice's storage").`,
    );
    if (voice.on.includes('storage') && site) {
      // The files bucket's CORS rules, for the UI's pages: written beside the settings, for wrangler.
      const cors = `${settingsFile(this.files)}.cors.json`;
      writeFileSync(cors, `${JSON.stringify(storageCors(site.uiHost), null, 2)}\n`);
      this.tools.log(
        `               Its CORS rules must let the Voice UI upload from https://${site.uiHost}. Once, with Cloudflare's CLI:`,
      );
      this.tools.log(`    npx wrangler r2 bucket cors set ${voice.values.R2_BUCKET} --file ${cors}`);
    }
    const senders = [
      ...(voice.on.includes('email') ? [`Resend, from ${voice.values.RESEND_FROM}`] : []),
      ...(voice.on.includes('email-ses') ? [`SES, from ${voice.values.SES_FROM}, as a fallback`] : []),
      ...(voice.on.includes('email-fallback') ? [`Postmark, from ${voice.values.POSTMARK_FROM}, as a fallback`] : []),
    ];
    this.tools.log(
      senders.length
        ? `  Voice email: ${senders.join('; ')}`
        : `  Voice email: off. Voice's own emails (staff messages, alerts) fail: set RESEND_FROM and RESEND_API_KEY in the two files and run up again.`,
    );
    const alerts = [
      ...(voice.values.OBSERVABILITY_PAGE_EMAILS ? [`pages to ${voice.values.OBSERVABILITY_PAGE_EMAILS}`] : []),
      ...(voice.values.OBSERVABILITY_DIGEST_EMAILS
        ? [`the digest to ${voice.values.OBSERVABILITY_DIGEST_EMAILS}`]
        : []),
    ];
    this.tools.log(
      `  Alerts:      ${alerts.length ? alerts.join(', ') : 'off (OBSERVABILITY_PAGE_EMAILS, OBSERVABILITY_DIGEST_EMAILS)'}`,
    );
    if (!site || !this.state.ui) return;
    const waiting = Object.entries(this.state.ui.hosts).flatMap(([host, service]) => {
      const status = this.hostStatus(host, service);
      return status?.verified && status.records.every((r) => r.done) ? [] : dnsLines(host, status, service);
    });
    if (!waiting.length) return;
    this.tools.log(
      `  DNS:         waiting for these records at ${site.domain}'s DNS provider. Until they resolve, the kit and the UI don't answer at ${site.authHost} and ${site.uiHost}, no browser can sign in to the kit on Railway's domain either (its cookie is for ${site.domain}), and Voice can't check the kit's tokens (it reads the kit's keys from https://${site.authHost}). Run status to check.`,
    );
    for (const line of waiting) this.tools.log(`    ${line}`);
  }

  async status(): Promise<void> {
    this.load();
    this.tools.log(`Prototype "${this.projectName()}": project ${this.state.projectId ?? '(not made yet)'}`);
    const ui = this.appliedSite() ? this.state.ui : undefined;
    const steps = ['project', 'link', 'apply', 'secrets', 'domains', 'deploy', 'connect', 'voice', 'ready'];
    for (const id of [...steps, ...(ui ? ['ui'] : [])]) {
      this.tools.log(
        `  ${this.state.done[id] ? 'done' : 'open'}  ${id}${this.state.done[id] ? ` ${this.state.done[id]}` : ''}`,
      );
    }
    for (const [service, path] of [
      ['kit', '/api/health/ready'],
      ['edge', '/healthz'],
    ] as const) {
      const domain = this.state.domains[service];
      if (!domain) continue;
      let answer: string;
      try {
        answer = `HTTP ${(await this.tools.fetch(`https://${domain}${path}`)).status}`;
      } catch (error) {
        answer = (error as Error).message;
      }
      this.tools.log(`  ${service}: https://${domain}${path} -> ${answer}`);
    }
    if (!ui || !this.state.projectId) return;
    for (const [host, service] of Object.entries(ui.hosts)) {
      let answer: string;
      try {
        answer = `HTTP ${(await this.tools.fetch(`https://${host}/api/health/ready`)).status}`;
      } catch (error) {
        answer = (error as Error).message;
      }
      this.tools.log(`  ${service}: https://${host}/api/health/ready -> ${answer}`);
      for (const line of dnsLines(host, this.hostStatus(host, service), service)) this.tools.log(`    ${line}`);
    }
  }

  /** Checks the tools, the files and the published images before anything is made. */
  async doctor(): Promise<boolean> {
    this.load();
    let ok = true;
    const report = (good: boolean, line: string) => {
      this.tools.log(`${good ? 'ok  ' : 'FIX '} ${line}`);
      if (!good) ok = false;
    };
    const version = this.tools.run('railway', ['--version']);
    const found = version.status === 0 ? cliVersion(version.stdout) : null;
    report(
      found !== null && isAtLeast(found, MIN_RAILWAY_CLI),
      version.status !== 0
        ? 'the Railway CLI: npm install --global @railway/cli'
        : found !== null && isAtLeast(found, MIN_RAILWAY_CLI)
          ? version.stdout.trim()
          : `${version.stdout.trim()}: the deploy needs ${MIN_RAILWAY_CLI} or later (npm install --global @railway/cli@latest)`,
    );
    if (version.status === 0) {
      const who = this.tools.run('railway', ['whoami']);
      report(
        who.status === 0,
        who.status === 0 ? `signed in: ${who.stdout.trim()}` : 'railway login, or set RAILWAY_API_TOKEN',
      );
    }
    // The Railway CLI evaluates the definition file with Node's type stripping (infra QUESTIONS.md Q11).
    const node = this.tools.run('node', ['--version']);
    const major = Number(/^v(\d+)\./.exec(node.stdout.trim())?.[1] ?? 0);
    report(
      node.status === 0 && major >= NODE_MAJOR,
      node.status === 0 && major >= NODE_MAJOR
        ? `Node ${node.stdout.trim()} (the Railway CLI runs the definition file with it)`
        : `Node ${NODE_MAJOR} or later on PATH: the Railway CLI runs the definition file with it (found: ${node.status === 0 ? node.stdout.trim() : 'none'})`,
    );
    report(
      existsSync(join(this.files.root, 'infra/node_modules/railway')),
      'bun install done at the repository root (the definition file imports the Railway SDK and every package env.ts)',
    );
    report(EMAIL.test(this.settings.ADMIN_EMAIL ?? ''), `ADMIN_EMAIL=${this.settings.ADMIN_EMAIL ?? ''}`);
    const missing = this.placeholderKeys();
    this.tools.log(
      `${missing.length ? 'note' : 'ok  '} operator keys: ${missing.length ? `placeholders for ${missing.join(', ')} (no call connects)` : `all set, so the runner keeps the trunk ${this.trunkName()} at the carrier`}`,
    );
    const { email, problems } = kitEmailSettings(this.settings, this.secrets);
    for (const problem of problems) report(false, `the kit's email: ${problem}`);
    if (!problems.length) {
      this.tools.log(
        email
          ? `ok   the kit's email: ${email.provider}, from ${email.from}`
          : "note the kit's email: off, so the kit keeps each email in its outbox and sends none (EMAIL_PROVIDER)",
      );
    }
    await this.doctorVoice(report);
    let site: Site | null = null;
    let readable = true;
    try {
      site = this.uiSite();
    } catch (error) {
      readable = false;
      report(false, `the Voice UI: ${(error as Error).message}`);
    }
    const applied = this.appliedSite();
    if (site) {
      this.tools.log(
        `ok   the Voice UI: https://${site.uiHost}, and the kit at https://${site.authHost} (up prints the DNS records they need)`,
      );
      this.tools.log(
        `note Railway builds the Voice UI from GitHub, ${UI_BUILD.repository} (${UI_BUILD.dockerfilePath} on ${UI_BUILD.branch}): Railway's GitHub app needs access to that repository (the guide, "The Voice UI")`,
      );
      this.tools.log(
        `note the kit's sign-in cookie is for .${site.domain}, so every site under ${site.domain} gets it, and a browser is signed in to one kit under ${site.domain} at a time: use a browser profile of its own for each (the guide, "The Voice UI")`,
      );
    } else if (readable && !applied) {
      this.tools.log(
        "note the Voice UI: none, as AUTH_HOST and UI_HOST are empty (the kit and the Voice API run on Railway's domains)",
      );
    }
    const moved = applied !== null && (applied.authHost !== site?.authHost || applied.uiHost !== site.uiHost);
    if (readable && moved) {
      this.tools.log(
        site
          ? `note the hosts changed from ${applied.authHost} and ${applied.uiHost}: up moves the kit and the UI to ${site.authHost} and ${site.uiHost}, with new DNS records`
          : `FIX  AUTH_HOST and UI_HOST are empty, but the kit and the UI are at ${applied.authHost} and ${applied.uiHost}: set them again, or run reset to deploy without the UI`,
      );
      if (!site) ok = false;
    }
    for (const tag of Object.values(PROTOTYPE_TAGS)) {
      const found = await published(this.tools.fetch, tag);
      report(found, `${IMAGE}:${tag}${found ? '' : ' is not published: CI publishes it from main (prototype.yml)'}`);
    }
    return ok;
  }

  /** doctor's lines on Voice's own settings: what to fix, and each part on or off. */
  private async doctorVoice(report: (good: boolean, line: string) => void): Promise<void> {
    const voice = voiceSettingsFrom(this.settings, this.secrets);
    for (const problem of voice.problems) report(false, problem);
    try {
      for (const problem of await voiceSchemaProblems(voice.values)) {
        report(false, `Voice would refuse to start with ${problem}`);
      }
    } catch {
      // Without the install, Voice's checks can't be read: the install's own line says to run bun install.
    }
    const v = voice.values;
    const on: Record<VoicePart, string> = {
      storage: `files in ${v.R2_BUCKET}, the deletion log in ${v.R2_DELETION_LOG_BUCKET}`,
      email: `from ${v.RESEND_FROM}`,
      'email-ses': `from ${v.SES_FROM}`,
      'email-fallback': `from ${v.POSTMARK_FROM}`,
      'llm-fallback': `on${v.ANTHROPIC_TEXT_MODEL ? `, ${v.ANTHROPIC_TEXT_MODEL}` : ''}`,
      alerts: [
        ...(v.OBSERVABILITY_PAGE_EMAILS ? [`pages to ${v.OBSERVABILITY_PAGE_EMAILS}`] : []),
        ...(v.OBSERVABILITY_DIGEST_EMAILS ? [`the digest to ${v.OBSERVABILITY_DIGEST_EMAILS}`] : []),
      ].join('; '),
      payments: `on, ${v.STRIPE_SECRET_KEY?.includes('_live_') ? 'WITH REAL MONEY' : 'in test mode'}`,
      'payments-second': `on, ${v.AUTHORIZENET_MODE === 'live' ? 'WITH REAL MONEY' : 'in test mode'}`,
      products: `for the organizations ${v.VOICE_PRODUCT_ORG_IDS}`,
      margins: 'on',
    };
    const off: Record<VoicePart, string> = {
      storage: 'off, so uploads, documents, greetings and recordings fail, and so does every deletion (R2_*)',
      email: "off, so Voice's own emails fail (RESEND_FROM, RESEND_API_KEY)",
      'email-ses': 'off (SES_*)',
      'email-fallback': 'off (POSTMARK_*)',
      'llm-fallback': 'off (ANTHROPIC_API_KEY)',
      alerts: 'off (OBSERVABILITY_PAGE_EMAILS, OBSERVABILITY_DIGEST_EMAILS)',
      payments: 'off, so nothing can be bought (STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET)',
      'payments-second': 'off (AUTHORIZENET_*)',
      products: 'off (VOICE_PRODUCT_ORG_IDS)',
      margins: 'off (BILLING_UNIT_COSTS)',
    };
    for (const part of Object.keys(VOICE_PARTS) as VoicePart[]) {
      const given = VOICE_SETTINGS.some((s) => s.part === part && v[s.name] !== undefined);
      if (voice.on.includes(part)) this.tools.log(`ok   ${VOICE_PARTS[part]}: ${on[part]}`);
      else if (!given) this.tools.log(`note ${VOICE_PARTS[part]}: ${off[part]}`);
    }
    const senders: VoicePart[] = ['email', 'email-ses', 'email-fallback'];
    if (voice.on.includes('alerts') && !senders.some((part) => voice.on.includes(part))) {
      this.tools.log(
        `note ${VOICE_PARTS.alerts} are sent by Voice's email: until RESEND_FROM and RESEND_API_KEY are set, none is`,
      );
    }
    let site: Site | null = null;
    try {
      site = this.uiSite();
    } catch {
      // The hosts' own line says what is wrong with them.
    }
    if (voice.on.includes('storage') && site) {
      this.tools.log(
        `note the files bucket ${v.R2_BUCKET} needs CORS rules that let the Voice UI upload from https://${site.uiHost}: up writes them and prints the command`,
      );
    }
  }

  /**
   * A layout-only project, `<name>-template`, with each secret written as the template function that
   * makes it, and a Railway template generated from it. The prototype's own project has secrets, which
   * a template made from it would copy, so the template comes from a project of its own.
   */
  async makeTemplate(): Promise<void> {
    this.load();
    this.tools.log(
      `${this.dryRun ? 'Dry run: nothing is called or changed.\n' : ''}Template project "${this.projectName()}"`,
    );
    await this.createProject();
    await this.step('apply', `The services, with each secret as a template function (${DEFINITION_FILE})`, () => {
      this.applyDefinition({ PROTOTYPE_TEMPLATE: '1' });
    });
    await this.step('domains', 'Public domains for the kit and the edge', () => {
      for (const [service, port] of Object.entries(PUBLIC_SERVICES)) {
        this.railway(['domain', '--service', service, '--port', String(port), ...this.where(), '--json']);
      }
    });
    await this.step('template', 'A Railway template of it (an unpublished draft in your workspace)', () => {
      const out = this.railway(['templates', 'create', ...this.where(), '--json']);
      this.tools.log(out.trim());
    });
    this.tools.log(
      '\nOpen the draft in Railway (Templates), check each service and variable, then publish it privately or share its link (docs/deployment/railway-prototype.md, "The template").',
    );
  }

  async down(confirmed: boolean): Promise<void> {
    this.load();
    if (!this.state.projectId) throw new Error('This deployment has no Railway project.');
    if (!confirmed) {
      throw new Error(
        `This deletes Railway project ${this.state.projectId} and every service and volume in it. Run down again with --yes.`,
      );
    }
    this.railway(['delete', '--project', this.state.projectId, '--yes', '--json']);
    this.state = emptyState();
    this.saveState();
    this.tools.log('Railway accepted the deletion. The settings and secrets files are left as they are.');
  }

  /**
   * Wipes the deployment and deploys it again from scratch under the same name: deletes the Railway
   * project with every service, database and volume, forgets the old kit's platform client (its
   * database is gone), and runs `up`, which makes a new project. The settings, the passwords and the
   * operator keys in the secrets file are kept, so the admin signs in with the same password.
   */
  async reset(confirmed: boolean): Promise<void> {
    this.load();
    // Checked before anything is deleted: `up` stops on them, which would leave no project at all.
    this.kitEmail();
    await this.checkVoiceSettings();
    const site = this.uiSite();
    if (!confirmed) {
      throw new Error(
        `This deletes ${this.state.projectId ? `Railway project ${this.state.projectId} and ` : ''}every service, database and volume of "${this.projectName()}", then deploys it again from scratch. Run reset again with --yes.`,
      );
    }
    if (this.state.projectId) {
      this.tools.log(`Deleting Railway project ${this.state.projectId} ("${this.projectName()}")`);
      this.railway(['delete', '--project', this.state.projectId, '--yes', '--json']);
    }
    this.forgetSecrets([
      'KIT_PLATFORM_CLIENT_ID',
      'KIT_PLATFORM_CLIENT_SECRET',
      'KIT_PLANS_CLIENT_ID',
      'KIT_PLANS_CLIENT_SECRET',
    ]);
    this.state = emptyState();
    this.saveState();
    this.tools.log('Deploying it again from scratch.\n');
    if (site) {
      this.tools.log(
        `The new project's hosts, ${site.authHost} and ${site.uiHost}, need new DNS records (Railway gives each new host its own): up prints them, to replace the old ones.\n`,
      );
    }
    await this.up();
  }

  /** Removes these secrets from the secrets file, so the next run makes or fetches them afresh. */
  private forgetSecrets(names: readonly string[]): void {
    const path = secretsFile(this.files);
    if (!existsSync(path)) return;
    const kept = readFileSync(path, 'utf8')
      .split(/\r?\n/)
      .filter((line) => !names.some((name) => line.startsWith(`${name}=`)));
    writePrivate(path, `${kept.join('\n').replace(/\n*$/, '')}\n`);
    for (const name of names) delete this.secrets[name];
  }
}

/** Whether GitHub's registry has the tag, asked without credentials, as Railway pulls. */
export async function published(fetcher: typeof fetch, tag: string): Promise<boolean> {
  const name = IMAGE.replace(/^ghcr\.io\//, '');
  try {
    const auth = await fetcher(`https://ghcr.io/token?scope=repository:${name}:pull`);
    const token = ((await auth.json()) as { token?: string }).token ?? '';
    const response = await fetcher(`https://ghcr.io/v2/${name}/manifests/${tag}`, {
      method: 'HEAD',
      headers: {
        authorization: `Bearer ${token}`,
        accept:
          'application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json',
      },
    });
    return response.ok;
  } catch {
    return false;
  }
}

export interface KitClient {
  clientId: string;
  clientSecret: string;
}

export interface KitConnection {
  organizationId: string;
  appUserId: string;
  /** The new platform client, or null when the kit holds one already (it allows one active client). */
  client: KitClient | null;
  /**
   * The new client that says which tier an organization is on (contracts Q284), or null when the kit
   * holds one already or is too old to know what it is for.
   */
  plansClient: KitClient | null;
  /** The session cookie, for a caller that goes on to ask for a token. */
  cookie: string;
}

/** The `name=value` pairs of a response's cookies, for a Cookie header. */
export function cookiesOf(response: Response): string {
  const lines = response.headers.getSetCookie?.() ?? [];
  return lines
    .map((line) => line.split(';')[0]?.trim() ?? '')
    .filter(Boolean)
    .join('; ');
}

/** A refusal from the kit, with its HTTP status. */
export class KitRefused extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/**
 * Signs in to the kit as the seeded super admin, at `base`, with the kit's own `origin` as the Origin
 * header, which the kit checks: its cookies, for a Cookie header.
 */
export async function kitSignIn(
  fetcher: typeof fetch,
  base: string,
  origin: string,
  email: string,
  password: string,
): Promise<string> {
  const signIn = await fetcher(`${base}/api/auth/sign-in/email`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!signIn.ok) {
    throw new KitRefused(
      signIn.status === 403
        ? `The kit refused the admin's sign-in from ${origin}: HTTP 403. It takes only its own origin, which it reads when it starts: run up again once its deployment is live.`
        : `The kit refused the admin's sign-in: HTTP ${signIn.status}. Check ADMIN_EMAIL and SEED_ADMIN_PASSWORD.`,
      signIn.status,
    );
  }
  const cookie = cookiesOf(signIn);
  if (!cookie) throw new Error('The kit signed the admin in but set no session cookie.');
  return cookie;
}

/**
 * Signs in to the kit as the seeded super admin, reads its organization, and registers Voice's
 * platform client (kit docs/configuration.md, "Connecting Voice, step by step", steps 1 and 5) and the
 * client billing sends plans with. The
 * kit is reached at `base` (its Railway domain, which needs no DNS) and told its own `origin`.
 */
export async function kitConnect(
  fetcher: typeof fetch,
  origin: string,
  email: string,
  password: string,
  base = origin,
): Promise<KitConnection> {
  const cookie = await kitSignIn(fetcher, base, origin, email, password);
  const meResponse = await fetcher(`${base}/api/v1/me`, { headers: { cookie, origin } });
  if (!meResponse.ok) throw new Error(`The kit's /api/v1/me answered ${meResponse.status}.`);
  const me = (await meResponse.json()) as { organizationId?: string; appUserId?: string };
  if (!me.organizationId || !me.appUserId) throw new Error("The kit's /api/v1/me names no organization or user.");
  const register = async (name: string, scope: string): Promise<{ client: KitClient | null; refused?: string }> => {
    const response = await fetcher(`${base}/api/v1/admin/oauth-clients`, {
      method: 'POST',
      headers: { cookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ name, scopes: [scope], serviceAppUserId: me.appUserId }),
    });
    if (response.status === 409) return { client: null };
    if (response.status !== 201) {
      return { client: null, refused: `HTTP ${response.status} ${(await response.text()).slice(0, 300)}` };
    }
    const body = (await response.json()) as { clientId?: string; clientSecret?: string };
    if (!body.clientId || !body.clientSecret)
      throw new Error(`The kit made the client "${name}" but sent no id or secret.`);
    return { client: { clientId: body.clientId, clientSecret: body.clientSecret } };
  };
  const platform = await register('DevResponse Voice', 'platform.voice.lookup');
  if (platform.refused !== undefined) throw new Error(`The kit refused the platform client: ${platform.refused}`);
  // A kit from before plans were roles refuses the scope, which stops nothing.
  const plans = await register('DevResponse Voice billing', 'platform.plans.write');
  return {
    organizationId: me.organizationId,
    appUserId: me.appUserId,
    client: platform.client,
    plansClient: plans.client,
    cookie,
  };
}

/** The `error` code of the kit's answer to an administrator route, if it names one. */
function errorCode(text: string): string | undefined {
  try {
    const code = (JSON.parse(text) as { error?: unknown }).error;
    return typeof code === 'string' ? code : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Registers the Voice UI in the kit's app catalog, so the kit's app switcher lists it and launches it
 * with a handoff (kit docs/configuration.md, "Connecting Voice, step by step", step 4). A kit that has
 * it already, as after a change of hosts, is told its new origin. As the seeded super admin.
 */
export async function registerUiApp(
  fetcher: typeof fetch,
  kit: { base: string; origin: string; email: string; password: string },
  uiOrigin: string,
): Promise<'registered' | 'updated'> {
  const cookie = await kitSignIn(fetcher, kit.base, kit.origin, kit.email, kit.password);
  const headers = { cookie, origin: kit.origin, 'content-type': 'application/json' };
  const app = {
    label: 'DevResponse Voice',
    origin: uiOrigin,
    subdomain: new URL(uiOrigin).hostname.split('.')[0],
    sso_audience: `${SSO_AUDIENCE_PREFIX}:${UI_APP_ID}`,
    status: 'available',
  };
  const created = await fetcher(`${kit.base}/api/administrator/enterprise-apps`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ id: UI_APP_ID, ...app }),
  });
  if (created.status === 201) return 'registered';
  const answer = await created.text();
  if (created.status === 409 && errorCode(answer) === 'id_taken') {
    const updated = await fetcher(`${kit.base}/api/administrator/enterprise-apps/${UI_APP_ID}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify(app),
    });
    if (updated.ok) return 'updated';
    throw new KitRefused(
      `The kit refused to move its Voice UI app to ${uiOrigin}: HTTP ${updated.status} ${(await updated.text()).slice(0, 300)}`,
      updated.status,
    );
  }
  throw new KitRefused(
    `The kit refused to register the Voice UI at ${uiOrigin}: HTTP ${created.status} ${answer.slice(0, 300)}`,
    created.status,
  );
}

/** The value of the kit's session cookie, for its session grant. */
export function sessionToken(cookie: string): string | undefined {
  for (const pair of cookie.split(';')) {
    const [name, ...rest] = pair.trim().split('=');
    if (name?.endsWith('session_token')) return decodeURIComponent(rest.join('='));
  }
  return undefined;
}

/** A Voice token for the signed-in admin's organization, from the kit's session grant (ADR-0003). */
export async function voiceToken(
  fetcher: typeof fetch,
  kitOrigin: string,
  voiceOrigin: string,
  connection: KitConnection,
): Promise<string> {
  const token = sessionToken(connection.cookie);
  if (!token) throw new Error('No session_token cookie in the kit sign-in.');
  const response = await fetcher(`${kitOrigin}/api/v1/auth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: kitOrigin },
    body: new URLSearchParams({
      grant_type: 'session',
      session_token: token,
      organization_id: connection.organizationId,
      resource: `${voiceOrigin}/v1`,
    }).toString(),
  });
  const body = (await response.json().catch(() => ({}))) as { access_token?: string };
  if (!response.ok || !body.access_token) {
    throw new Error(`The kit minted no Voice token: HTTP ${response.status} ${JSON.stringify(body).slice(0, 300)}`);
  }
  return body.access_token;
}

/** The command line: `prototype <command> <name> [--dry-run] [--yes]`. */
export async function prototypeCommand(args: readonly string[], root: string, tools: Tools): Promise<number> {
  const flags = new Set(args.filter((a) => a.startsWith('--')));
  const [command, name] = args.filter((a) => !a.startsWith('--'));
  const usage =
    'usage: cli.ts prototype <init|doctor|up|update|connect|status|template|down|reset|keygen> <name> [--dry-run] [--yes] [--postgres]\n' +
    '  docs/deployment/railway-prototype.md explains each command.';
  for (const flag of flags) {
    const known = flag === '--postgres' ? command === 'update' : ['--dry-run', '--yes'].includes(flag);
    if (!known) {
      tools.log(`Unknown option ${flag}.\n${usage}`);
      return 2;
    }
  }
  if (command === 'keygen') {
    tools.log(makeSecret('ed25519-jwk'));
    return 0;
  }
  if (!command || !name) {
    tools.log(usage);
    return 2;
  }
  const files = { root, name };
  const dryRun = flags.has('--dry-run');
  try {
    switch (command) {
      case 'init':
        new Deployment(files, tools).init();
        return 0;
      case 'doctor':
        return (await new Deployment(files, tools).doctor()) ? 0 : 1;
      case 'up':
        await new Deployment(files, tools, { dryRun }).up();
        return 0;
      case 'update':
        await new Deployment(files, tools, { dryRun }).update({ postgres: flags.has('--postgres') });
        return 0;
      case 'connect':
        await new Deployment(files, tools).connect();
        return 0;
      case 'status':
        await new Deployment(files, tools).status();
        return 0;
      case 'template':
        await new Deployment(files, tools, { dryRun, template: true }).makeTemplate();
        return 0;
      case 'down':
        await new Deployment(files, tools).down(flags.has('--yes'));
        return 0;
      case 'reset':
        await new Deployment(files, tools).reset(flags.has('--yes'));
        return 0;
      default:
        tools.log(usage);
        return 2;
    }
  } catch (error) {
    tools.log(`\nStopped: ${(error as Error).message}`);
    tools.log(
      `Fix that, then run the same command again: finished steps are skipped (${stateFile(files, command === 'template')}).`,
    );
    return 1;
  }
}
