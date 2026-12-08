import { IdSchema, uploadFolder, uploadStagingKey } from '@devresponse/voice-contracts';
import { describe, expect, it } from '@devresponse/voice-testing';
import { ID_PREFIXES, type IdKind, idTime, isPrefixedId, newId, newPrefixedId, PREFIXED_ID } from '../src/ids.ts';

describe('prefixed IDs (design 10.4 "Format")', () => {
  it('starts with the kind prefix and carries 26 base32 characters', () => {
    const id = newId('contact');
    expect(id).toMatch(/^con_[0-9a-hjkmnp-tv-z]{26}$/);
    expect(isPrefixedId(id, 'contact')).toBe(true);
    expect(isPrefixedId(id, 'message')).toBe(false);
  });

  it('passes IdSchema and the upload key helpers, for every kind (contracts Q187)', () => {
    for (const kind of Object.keys(ID_PREFIXES) as IdKind[]) {
      const id = newId(kind);
      expect(IdSchema.safeParse(id).success).toBe(true);
      expect(id.length).toBeLessThanOrEqual(128);
      expect(uploadStagingKey('org_1', id)).toBe(`staging/org_1/${id}`);
      expect(uploadFolder(newId('agent'), id)).toContain(`/files/${id}/`);
    }
  });

  it('gives every kind its own prefix', () => {
    const prefixes = Object.values(ID_PREFIXES);
    expect(new Set(prefixes).size).toBe(prefixes.length);
  });

  it('sorts by creation time and keeps the time', () => {
    const earlier = newId('call', 1_765_000_000_000);
    const later = newId('call', 1_765_000_000_001);
    expect(earlier < later).toBe(true);
    expect(idTime(earlier)).toBe(1_765_000_000_000);
  });

  it('is random after the time', () => {
    const ids = new Set(Array.from({ length: 1000 }, () => newId('call', 0)));
    expect(ids.size).toBe(1000);
  });

  it('refuses a malformed prefix or time', () => {
    expect(() => newPrefixedId('Con')).toThrow(TypeError);
    expect(() => newPrefixedId('c')).toThrow(TypeError);
    expect(() => newPrefixedId('con', -1)).toThrow(RangeError);
    expect(() => newPrefixedId('con', 2 ** 48)).toThrow(RangeError);
    expect(PREFIXED_ID.test(newPrefixedId('abcdefgh', 2 ** 48 - 1))).toBe(true);
  });
});
