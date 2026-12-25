// The R2 rules, the Postgres image's settings and the DNS zone, held to the contracts' numbers.
import { readFileSync } from 'node:fs';
import { DEAD_MANS_SWITCHES, DELETION_AND_BACKUPS, UPLOAD_LIMITS } from '@devresponse/voice-contracts';
import { describe, expect, it } from '@devresponse/voice-testing';
import { CHAT_DOMAINS, EDGE_DOMAINS } from '../railway/project.ts';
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

  it("reports the backups dead man's switch only after a backup and its delete both succeeded (13.4)", () => {
    expect(DEAD_MANS_SWITCHES.backups.owner).toBe('W1-INFRA');
    expect(read('postgres/voice-backups-switch.sql')).toContain("voice_report_dead_mans_switch('backups', age_ms)");
    expect(dockerfile).toContain(
      'COPY infra/postgres/voice-backups-switch.sql infra/postgres/voice-volume-report.sql /usr/local/share/voice/',
    );
    expect(backup).toContain('-f /usr/local/share/voice/voice-backups-switch.sql');
    expect(backup).toMatch(/if wal-g delete before FIND_FULL "\$cutoff" --confirm; then\n\s+report_backups \|\| echo /);
  });
});

/** octoDNS's order for a zone's names (natsort's default): text compared as text, digit runs as numbers. */
function naturalOrder(a: string, b: string): number {
  const key = (name: string) => name.split(/(\d+)/).map((part, i) => (i % 2 ? Number(part) : part));
  const [x, y] = [key(a), key(b)];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const [p, q] = [x[i] ?? '', y[i] ?? ''];
    if (p !== q) return p < q ? -1 : 1;
  }
  return x.length - y.length;
}

describe('the DNS zone', () => {
  const zone = read('dns/zones/voice.devresponse.com.yaml');
  const names = [...zone.matchAll(/^(?:"([^"]*)"|([^\s#:-][^\s:]*)):$/gm)].map((m) => m[1] ?? m[2] ?? '');

  it('names the edge and the text chat of each environment, and leaves the apex to the Voice UI', () => {
    expect(EDGE_DOMAINS.production).toBe('api.voice.devresponse.com');
    expect(zone).toMatch(/^api:\n {2}type: CNAME$/m);
    expect(EDGE_DOMAINS.staging).toBe('staging.voice.devresponse.com');
    expect(zone).toMatch(/^staging:\n {2}type: CNAME$/m);
    // voice.devresponse.com is the Voice UI's production host (Yuri, 11 December 2026; QUESTIONS.md Q5).
    expect(CHAT_DOMAINS.production).toBe('chat.voice.devresponse.com');
    expect(CHAT_DOMAINS.staging).toBe('chat.staging.voice.devresponse.com');
    const hosts = ['api', 'chat', 'chat.staging', 'staging'];
    expect(names).toEqual([...hosts.map((name) => `_railway-verify.${name}`), ...hosts]);
  });

  it("keeps the names in octoDNS's natural order, as config.yaml's enforce_order makes it refuse any other", () => {
    expect(naturalOrder('s9', 's10')).toBeLessThan(0);
    expect(naturalOrder('_railway-verify.staging', 'staging')).toBeLessThan(0);
    expect(names).toEqual([...names].sort(naturalOrder));
  });

  it('still holds the placeholders that block applying it until Railway gives the targets', () => {
    // When the first setup fills them in, this list becomes empty: change the test with the zone.
    expect(zone.match(/\S+\.invalid\.?/g)).toEqual([
      'production-verification-token.invalid',
      'production-chat-verification-token.invalid',
      'staging-chat-verification-token.invalid',
      'staging-verification-token.invalid',
      'production-edge.railway-target.invalid.',
      'production-chat.railway-target.invalid.',
      'staging-chat.railway-target.invalid.',
      'staging-edge.railway-target.invalid.',
    ]);
  });
});
