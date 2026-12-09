// The R2 rules, the Postgres image's settings and the DNS zone, held to the contracts' numbers.
import { readFileSync } from 'node:fs';
import { DELETION_AND_BACKUPS, UPLOAD_LIMITS } from '@devresponse/voice-contracts';
import { describe, expect, it } from '@devresponse/voice-testing';
import { EDGE_DOMAINS } from '../railway/project.ts';
import { DELETION_LOG_KEPT_DAYS, R2_FILES, renderR2, STAGING_BACKSTOP_DAYS } from '../src/r2.ts';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

describe('R2 rules (7.7)', () => {
  it('match what src/r2.ts writes (`bun run r2` in infra/)', () => {
    for (const name of Object.keys(R2_FILES) as (keyof typeof R2_FILES)[]) {
      expect(read(`r2/${name}`)).toBe(renderR2(name));
    }
  });

  it('delete staging uploads only after the API had its 24 hours', () => {
    expect(STAGING_BACKSTOP_DAYS * 86_400_000).toBeGreaterThan(UPLOAD_LIMITS.UNATTACHED_EXPIRY_MS);
    expect(JSON.parse(read('r2/files-lifecycle.json')).rules).toHaveLength(1);
    expect(JSON.parse(read('r2/files-lifecycle.json')).rules[0].conditions).toEqual({ prefix: 'staging/' });
  });

  it('keep the deletion log locked while a backup may need it, and longer than any backup', () => {
    const lock = JSON.parse(read('r2/deletion-log-lock.json')).rules[0];
    expect(lock.condition.maxAgeSeconds).toBe(DELETION_AND_BACKUPS.BACKUP_RETENTION_DAYS * 86_400);
    expect(lock.prefix).toBe('');
    expect(DELETION_LOG_KEPT_DAYS).toBeGreaterThan(DELETION_AND_BACKUPS.BACKUP_RETENTION_DAYS);
  });

  it('lock the backups for the retention window, so their own token cannot delete them early', () => {
    const lock = JSON.parse(read('r2/backups-lock.json')).rules[0];
    expect(lock).toEqual({
      id: 'no-early-delete',
      enabled: true,
      prefix: '',
      condition: { type: 'Age', maxAgeSeconds: DELETION_AND_BACKUPS.BACKUP_RETENTION_DAYS * 86_400 },
    });
  });
});

describe('the Postgres image (4.4, NF-17)', () => {
  const dockerfile = read('postgres/Dockerfile');
  const backup = read('postgres/voice-backup.sh');

  it('archives at least once a minute and keeps 30 days', () => {
    expect(dockerfile).toContain(`VOICE_ARCHIVE_TIMEOUT_SECONDS=${DELETION_AND_BACKUPS.MAX_DATA_LOSS_MS / 1000} `);
    expect(dockerfile).toContain(`VOICE_BACKUP_RETENTION_DAYS=${DELETION_AND_BACKUPS.BACKUP_RETENTION_DAYS} `);
    expect(dockerfile).toMatch(/^FROM pgvector\/pgvector:pg18@sha256:[0-9a-f]{64}$/m);
  });

  it('deletes backups only through WAL-G, keeping the base backup the oldest minute needs', () => {
    expect(backup).toContain('wal-g delete before FIND_FULL "$cutoff" --confirm');
  });
});

describe('the DNS zone', () => {
  const zone = read('dns/zones/voice.devresponse.com.yaml');

  it('names the edge of each environment', () => {
    expect(EDGE_DOMAINS.production).toBe('voice.devresponse.com');
    expect(zone).toMatch(/^"":\n {2}# .*\n {2}type: ALIAS$/m);
    expect(EDGE_DOMAINS.staging).toBe('staging.voice.devresponse.com');
    expect(zone).toMatch(/^staging:\n {2}type: CNAME$/m);
  });

  it('still holds the placeholders that block applying it until Railway gives the targets', () => {
    // When the first setup fills them in, this list becomes empty: change the test with the zone.
    expect(zone.match(/\S+\.invalid\.?/g)).toEqual([
      'production-edge.railway-target.invalid.',
      'production-verification-token.invalid',
      'staging-edge.railway-target.invalid.',
      'staging-verification-token.invalid',
    ]);
  });
});
