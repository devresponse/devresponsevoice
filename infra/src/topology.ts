// What runs on Railway (design 4.4, 7.7, 9.3), as plain data: infra/railway/project.ts turns it into
// Railway's project definition, and infra/test/topology.test.ts holds it to the design. No value
// here is a secret: a secret is named, and its value stays in Railway's secret store (`'kept'`).

import { DELETION_AND_BACKUPS, PARSER_LIMITS, PLAN_CALL_LIMIT_SECONDS } from '@devresponse/voice-contracts';
import type { DiscoveredEnv } from '@devresponse/voice-core';

export const REPOSITORY = 'devresponse/devresponsevoice';

/** The two environments (9.3). Staging follows `main`; production runs only a commit a person promotes. */
export const ENVIRONMENTS = ['staging', 'production'] as const;
export type Environment = (typeof ENVIRONMENTS)[number];

export type Role = 'edge' | 'runner' | 'parser';

/**
 * A variable's value: a literal, a reference to another service's variable (Railway resolves
 * `${{service.NAME}}` itself), or `'kept'`: set in Railway by a person (a secret, or a value not known yet), never in this file.
 */
export type VariableSpec = { literal: string } | 'kept';

export interface AppService {
  name: Role;
  role: Role;
  /** Copies running at once (4.4: "at least 2 copies of each" for edge and runner). */
  replicas: number;
  /** Seconds the old copy keeps running beside the new one before it is told to stop. */
  overlapSeconds: number;
  /** Seconds between the stop signal and the kill: how long a deploying copy may drain (9.3). */
  drainingSeconds: number;
  /** Only the edge is reachable from the internet; the others only over the private network. */
  public: boolean;
  /** Applies the migrations before the new copies start (packages/db runbook). */
  migrates: boolean;
  /** The service's own values; serviceVariables adds every variable its role's packages declare. */
  variables: Record<string, VariableSpec>;
}

export const PORT = 8080;

/** The private URL of Voice's database, built by Railway from the Postgres service's variables. */
const DATABASE_URL: VariableSpec = {
  // biome-ignore lint/suspicious/noTemplateCurlyInString: Railway's reference syntax, resolved by Railway
  literal: 'postgresql://voice:${{postgres.VOICE_DB_PASSWORD}}@${{postgres.RAILWAY_PRIVATE_DOMAIN}}:5432/voice',
};

/** Variables the image and Railway read that no package declares. */
export const PLATFORM_VARIABLES = ['ROLE', 'PORT', 'NODE_ENV'] as const;

const common = (role: Role): Record<string, VariableSpec> => ({
  ROLE: { literal: role },
  PORT: { literal: String(PORT) },
  NODE_ENV: { literal: 'production' },
});

/**
 * A service's variables: every variable a package declares for its role in `env.ts` (core's
 * `discoverEnv`, read when Railway's CLI runs infra/railway/project.ts) as `'kept'`, then the
 * service's own literals over them. `railway config apply` deletes a service variable the file
 * doesn't name, so each declared variable is listed and a value someone sets in Railway survives the
 * next apply. Derived, never hand-kept, so a package that declares a variable needs no change here
 * (infra/QUESTIONS.md Q11).
 */
export function serviceVariables(
  service: { role: Role; variables: Record<string, VariableSpec> },
  declared: readonly DiscoveredEnv[],
): Record<string, VariableSpec> {
  const names = declared
    .filter((d) => (d.declaration.roles as readonly string[]).includes(service.role))
    .flatMap((d) => Object.keys(d.declaration.vars))
    .sort();
  return { ...Object.fromEntries(names.map((name) => [name, 'kept' as const])), ...service.variables };
}

/** A margin past the longest call, for the runner to hang up, write its last rows and exit. */
export const RUNNER_DRAIN_MARGIN_SECONDS = 60;

export const APP_SERVICES: readonly AppService[] = [
  {
    name: 'edge',
    role: 'edge',
    replicas: 2,
    overlapSeconds: 30,
    // The edge is stateless (9.3); its copies stop pg-boss within JOBS_STOP_TIMEOUT_MS (30 s by default).
    drainingSeconds: 60,
    public: true,
    migrates: true,
    variables: {
      ...common('edge'),
      DATABASE_URL,
    },
  },
  {
    name: 'runner',
    role: 'runner',
    replicas: 2,
    overlapSeconds: 30,
    // 9.3 "drain": the old copy stays up until its last call ends, at most the plan's call limit.
    drainingSeconds: PLAN_CALL_LIMIT_SECONDS + RUNNER_DRAIN_MARGIN_SECONDS,
    public: false,
    migrates: true,
    variables: { ...common('runner'), DATABASE_URL },
  },
  {
    name: 'parser',
    role: 'parser',
    replicas: 1,
    overlapSeconds: 30,
    // A file in progress finishes within the per-document limit (7.7); then the copy exits.
    drainingSeconds: Math.ceil(PARSER_LIMITS.DOCUMENT_TIMEOUT_MS / 1000) + 30,
    public: false,
    migrates: false,
    // 7.7 "Where": no database URL, no storage or model keys.
    variables: common('parser'),
  },
];

/** The bucket names in each environment (infra/r2/README in infra/runbook.md, "Buckets"). */
export function buckets(environment: Environment): { files: string; backups: string; deletionLog: string } {
  return {
    files: `voice-files-${environment}`,
    backups: `voice-backups-${environment}`,
    deletionLog: `voice-deletion-log-${environment}`,
  };
}

export interface PostgresService {
  name: 'postgres';
  dockerfile: string;
  /** Only changes to its own files rebuild and restart it, never an app merge. */
  watchPatterns: string[];
  mountPath: string;
  drainingSeconds: number;
  variables: (environment: Environment) => Record<string, VariableSpec>;
}

export const POSTGRES: PostgresService = {
  name: 'postgres',
  dockerfile: 'infra/postgres/Dockerfile',
  watchPatterns: ['infra/postgres/**'],
  mountPath: '/var/lib/postgresql',
  // A fast shutdown, including archiving the last WAL segment.
  drainingSeconds: 60,
  variables: (environment) => ({
    POSTGRES_PASSWORD: 'kept',
    VOICE_DB_PASSWORD: 'kept',
    WALG_S3_PREFIX: { literal: `s3://${buckets(environment).backups}/walg` },
    AWS_ENDPOINT: 'kept',
    AWS_ACCESS_KEY_ID: 'kept',
    AWS_SECRET_ACCESS_KEY: 'kept',
    WALG_PGP_KEY: 'kept',
    VOICE_ARCHIVE_TIMEOUT_SECONDS: { literal: String(DELETION_AND_BACKUPS.MAX_DATA_LOSS_MS / 1000) },
    VOICE_BACKUP_RETENTION_DAYS: { literal: String(DELETION_AND_BACKUPS.BACKUP_RETENTION_DAYS) },
  }),
};

/**
 * Where each environment's app services take their code from (9.3). Staging: `main`, deployed by
 * Railway's own GitHub connection once the commit's checks pass, with no token in GitHub. Production:
 * no branch, so no merge ever reaches it; it runs exactly the commit a person promotes
 * (`PROMOTE_COMMIT`, infra/runbook.md "Promote to production").
 */
export function sourceFor(
  environment: Environment,
  promoteCommit: string | undefined,
): { branch: string | null; commitSha: string | null; checkSuites: boolean } {
  if (environment === 'staging') return { branch: 'main', commitSha: null, checkSuites: true };
  if (promoteCommit === undefined || !/^[0-9a-f]{40}$/.test(promoteCommit)) {
    throw new Error(
      'production runs only a promoted commit: set PROMOTE_COMMIT to the full 40-character commit staging runs (infra/runbook.md)',
    );
  }
  return { branch: null, commitSha: promoteCommit, checkSuites: false };
}
