import { describe, expect, it } from '@devresponse/voice-testing';
import { addressKey } from '../src/client-address.ts';
import { MemoryRateLimitStore } from '../src/rate-limit.ts';

describe('addressKey', () => {
  it('counts an IPv6 address as its /64, however it is written', () => {
    for (const address of ['2001:db8:0:7::1', '2001:0DB8:0:7:ffff:1:2:3', '2001:db8:0:7::192.0.2.9']) {
      expect(addressKey(address)).toBe('2001:db8:0:7::/64');
    }
    expect(addressKey('::1')).toBe('0:0:0:0::/64');
    expect(addressKey('2001:db8:0:8::1')).toBe('2001:db8:0:8::/64');
  });

  it('keeps an IPv4 address, also one written as IPv6', () => {
    expect(addressKey(' 192.0.2.1 ')).toBe('192.0.2.1');
    expect(addressKey('::ffff:192.0.2.1')).toBe('192.0.2.1');
    expect(addressKey('0:0:0:0:0:ffff:192.0.2.1')).toBe('192.0.2.1');
  });

  it('has one key for no address', () => {
    expect([addressKey(undefined), addressKey('  ')]).toEqual(['unknown', 'unknown']);
  });
});

describe('MemoryRateLimitStore', () => {
  it('forgets the oldest source when it is full', () => {
    const store = new MemoryRateLimitStore(2);
    for (const key of ['a', 'b', 'b', 'c']) store.hit(key, 1_000, 10);
    expect(store.hit('b', 1_000, 10).count).toBe(3);
    expect(store.hit('a', 1_000, 10).count).toBe(1);
  });
});
