// The permission descriptions against the rules (QUESTIONS.md Q54): W1-KIT translates these lines and
// a customer's administrator grants keys by them, so a line must not promise what its key can't do alone.

import { describe, expect, it } from '@devresponse/voice-testing';
import {
  OPERATOR_PERMISSIONS,
  ROUTE_GROUPS,
  ROUTE_SCOPES,
  type RouteGroup,
  type ScopeRule,
  VOICE_PERMISSION_DESCRIPTION_MAX_LENGTH,
  VOICE_PERMISSION_DESCRIPTIONS,
  VOICE_PERMISSIONS,
  type VoicePermission,
} from '../src/permissions.ts';

/** Each write or delete that needs several keys together: its group and the keys. */
const JOINT_WRITES: ReadonlyArray<readonly [RouteGroup, readonly VoicePermission[]]> = ROUTE_GROUPS.flatMap((group) => {
  const { write, delete: remove } = ROUTE_SCOPES[group];
  return [write, remove ?? null]
    .filter((rule): rule is ScopeRule => rule !== null && rule.kind === 'all' && rule.permissions.length >= 2)
    .map((rule) => [group, rule.kind === 'token' ? [] : rule.permissions] as const);
});

/** The part of a description before its first full stop: what the key does by itself. */
function alone(key: VoicePermission): string {
  return VOICE_PERMISSION_DESCRIPTIONS[key].split('. ')[0] ?? '';
}

describe('permission descriptions say what the rules allow (10.9; QUESTIONS.md Q54)', () => {
  it('finds the writes that need two keys: organization settings, numbers, deleting call and chat records, AI replies and operator billing', () => {
    expect(JOINT_WRITES.map(([group]) => group)).toEqual([
      'org',
      'numbers',
      'calls',
      'appointments',
      'chat.conversations',
      'ops.chat',
      'ops.billing.catalog',
      'ops.billing.accounts',
      'ops.billing.promos',
      'ops.billing.checks',
      'ops.billing.provider',
    ]);
  });

  it('names the other key in the description of each key a joint write needs', () => {
    for (const [group, keys] of JOINT_WRITES) {
      for (const key of keys) {
        for (const partner of keys) {
          if (partner === key) continue;
          if (!VOICE_PERMISSION_DESCRIPTIONS[key].includes(partner)) {
            throw new Error(`${key} can't write ${group} without ${partner}, and its description doesn't say so`);
          }
        }
      }
    }
  });

  it('names only catalog keys, and never the key being described', () => {
    for (const key of VOICE_PERMISSIONS) {
      const named = VOICE_PERMISSION_DESCRIPTIONS[key].match(/voice\.[a-z]+\.[a-z]+/g) ?? [];
      for (const other of named) {
        expect(VOICE_PERMISSIONS as readonly string[]).toContain(other);
        expect(other).not.toBe(key);
      }
    }
  });

  it('does not offer phone numbers or Voice settings as something voice.agents.manage does by itself', () => {
    expect(alone('voice.agents.manage')).toBe('Configure agents, their facts and greetings');
    expect(alone('voice.agents.manage')).not.toMatch(/number|setting/i);
    expect(VOICE_PERMISSION_DESCRIPTIONS['voice.agents.manage']).toMatch(
      /voice\.billing\.manage to buy or release numbers/,
    );
    expect(VOICE_PERMISSION_DESCRIPTIONS['voice.agents.manage']).toMatch(
      /voice\.outbound\.manage to change Voice settings/,
    );
  });

  it('says that reading calls together with voice.agents.manage deletes call records for good (review item 54)', () => {
    expect(VOICE_PERMISSION_DESCRIPTIONS['voice.calls.read']).toMatch(
      /With voice\.agents\.manage, also delete calls and appointments for good/,
    );
    expect(alone('voice.calls.read')).not.toMatch(/delete|change|archive|update/i);
  });

  it('says what voice.calls.manage handles by itself, and that a reminder call needs voice.outbound.manage too (review item 54)', () => {
    expect(alone('voice.calls.manage')).toBe(
      'Handle calls: read them, update messages, create and change appointments, archive calls',
    );
    expect(alone('voice.calls.manage')).not.toMatch(/delete/i);
    expect(VOICE_PERMISSION_DESCRIPTIONS['voice.calls.manage']).toMatch(
      /reminder call also needs voice\.outbound\.manage/,
    );
    expect(VOICE_PERMISSION_DESCRIPTIONS['voice.outbound.manage']).toMatch(/a reminder call voice\.calls\.manage/);
  });

  it("says the operator keys count only in the operator's own organization", () => {
    for (const key of OPERATOR_PERMISSIONS) {
      expect(VOICE_PERMISSION_DESCRIPTIONS[key]).toMatch(/^Operator, in the DevResponse organization only: /);
    }
    for (const key of VOICE_PERMISSIONS) {
      if (!(OPERATOR_PERMISSIONS as readonly VoicePermission[]).includes(key)) {
        expect(VOICE_PERMISSION_DESCRIPTIONS[key]).not.toMatch(/^Operator/);
      }
    }
  });

  it('fits each description in the catalog line', () => {
    expect(VOICE_PERMISSION_DESCRIPTION_MAX_LENGTH).toBe(200);
    for (const key of VOICE_PERMISSIONS) {
      expect(VOICE_PERMISSION_DESCRIPTIONS[key].length).toBeLessThanOrEqual(VOICE_PERMISSION_DESCRIPTION_MAX_LENGTH);
    }
  });
});
