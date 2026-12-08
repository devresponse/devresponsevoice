// The expected signatures are computed here with node:crypto, step by step from the vendors' written
// algorithms, never with the functions under test.

import { createHash, createHmac } from 'node:crypto';
import { describe, expect, it } from '@devresponse/voice-testing';
import {
  STANDARD_WEBHOOK_TOLERANCE_MS,
  standardWebhookSignature,
  twilioBodyHashMatches,
  twilioSignature,
  twilioSignatureSettings,
  verifyStandardWebhook,
  verifyTwilioSignature,
} from '../src/signatures.ts';

const KEY_BYTES = Buffer.from('phase0-test-signing-key-32-bytes');
const BARE = KEY_BYTES.toString('base64');
const PREFIXED = `whsec_${BARE}`;
const BODY = '{"object":"event","id":"evt_1","type":"live.transport.incoming","data":{"é":"ü"}}';
const NOW_S = 1_765_175_468;
const NOW_MS = NOW_S * 1000;

function expectedStandard(id: string, timestamp: string, body: string): string {
  return `v1,${createHmac('sha256', KEY_BYTES).update(`${id}.${timestamp}.${body}`, 'utf8').digest('base64')}`;
}
function headers(signature: string, timestamp = String(NOW_S), id = 'msg_1'): Record<string, string> {
  return { 'webhook-id': id, 'webhook-timestamp': timestamp, 'webhook-signature': signature };
}

describe('Standard Webhooks (OpenAI)', () => {
  const good = expectedStandard('msg_1', String(NOW_S), BODY);

  it('signs id.timestamp.body with the base64-decoded key, prefixed with whsec_ or bare', () => {
    expect(standardWebhookSignature(PREFIXED, 'msg_1', String(NOW_S), BODY)).toBe(good);
    expect(standardWebhookSignature(BARE, 'msg_1', String(NOW_S), BODY)).toBe(good);
  });

  it('verifies a good signature with either spelling of the secret', () => {
    expect(verifyStandardWebhook(PREFIXED, headers(good), BODY, NOW_MS)).toBe(true);
    expect(verifyStandardWebhook(BARE, headers(good), BODY, NOW_MS)).toBe(true);
  });

  it('accepts any one of several space-separated signatures, as during a key rotation', () => {
    const other = `v1,${createHmac('sha256', 'another key').update('x').digest('base64')}`;
    expect(verifyStandardWebhook(PREFIXED, headers(`${other} ${good}`), BODY, NOW_MS)).toBe(true);
    expect(verifyStandardWebhook(PREFIXED, headers(`${good} ${other}`), BODY, NOW_MS)).toBe(true);
    expect(verifyStandardWebhook(PREFIXED, headers(`v1a,xyz ${other} ${good}`), BODY, NOW_MS)).toBe(true);
    expect(verifyStandardWebhook(PREFIXED, headers(`${other} ${other}`), BODY, NOW_MS)).toBe(false);
  });

  it('refuses a tampered body, ID or timestamp, and another key', () => {
    expect(verifyStandardWebhook(PREFIXED, headers(good), `${BODY} `, NOW_MS)).toBe(false);
    expect(verifyStandardWebhook(PREFIXED, headers(good, String(NOW_S), 'msg_2'), BODY, NOW_MS)).toBe(false);
    expect(verifyStandardWebhook(PREFIXED, headers(good, String(NOW_S + 1)), BODY, NOW_MS)).toBe(false);
    const wrongKey = `whsec_${Buffer.from('some other key some other key 32').toString('base64')}`;
    expect(verifyStandardWebhook(wrongKey, headers(good), BODY, NOW_MS)).toBe(false);
  });

  it('refuses a signature without its version, or with another version', () => {
    const bare = good.slice(3);
    expect(verifyStandardWebhook(PREFIXED, headers(bare), BODY, NOW_MS)).toBe(false);
    expect(verifyStandardWebhook(PREFIXED, headers(`v2,${bare}`), BODY, NOW_MS)).toBe(false);
    expect(verifyStandardWebhook(PREFIXED, headers(''), BODY, NOW_MS)).toBe(false);
  });

  it('allows five minutes either way and no more', () => {
    for (const offset of [-300, -299, 0, 299, 300]) {
      const ts = String(NOW_S + offset);
      expect(verifyStandardWebhook(PREFIXED, headers(expectedStandard('msg_1', ts, BODY), ts), BODY, NOW_MS)).toBe(
        true,
      );
    }
    for (const offset of [-301, 301, -86_400, 86_400]) {
      const ts = String(NOW_S + offset);
      expect(verifyStandardWebhook(PREFIXED, headers(expectedStandard('msg_1', ts, BODY), ts), BODY, NOW_MS)).toBe(
        false,
      );
    }
    expect(STANDARD_WEBHOOK_TOLERANCE_MS).toBe(300_000);
  });

  it('refuses a timestamp that is not a number, even when the signature matches it', () => {
    for (const ts of ['', 'soon', 'NaN', 'Infinity', '2026-12-08T06:31:08Z']) {
      expect(verifyStandardWebhook(PREFIXED, headers(expectedStandard('msg_1', ts, BODY), ts), BODY, NOW_MS)).toBe(
        false,
      );
    }
  });

  it('refuses when a header or the secret is missing', () => {
    for (const missing of ['webhook-id', 'webhook-timestamp', 'webhook-signature']) {
      const partial = headers(good);
      delete partial[missing];
      expect(verifyStandardWebhook(PREFIXED, partial, BODY, NOW_MS)).toBe(false);
    }
    const emptyKeySignature = `v1,${createHmac('sha256', '').update(`msg_1.${NOW_S}.${BODY}`).digest('base64')}`;
    expect(verifyStandardWebhook('', headers(emptyKeySignature), BODY, NOW_MS)).toBe(false);
  });
});

describe('Twilio request signatures', () => {
  const TOKEN = 'twilio-test-token-0000';
  const URL_ = 'https://phase0.example/hooks/twilio/call-status?kind=a&x=1';
  const PARAMS = {
    To: '+14155550100',
    CallSid: 'CA123',
    From: '+14155550101',
    CallStatus: 'ringing',
    Digits: '',
    to: 'lower',
  };
  // Written out by hand: the URL, then each name and value, names in byte order (capitals first).
  const DATA = `${URL_}CallSidCA123CallStatusringingDigitsFrom+14155550101To+14155550100tolower`;

  it('signs the URL and the sorted parameters with HMAC-SHA1 by default', () => {
    const expected = createHmac('sha1', TOKEN).update(DATA).digest('base64');
    expect(twilioSignature(TOKEN, URL_, PARAMS)).toBe(expected);
    expect(verifyTwilioSignature(TOKEN, URL_, PARAMS, expected)).toBe(true);
  });

  it('signs with HMAC-SHA256 when asked', () => {
    const expected = createHmac('sha256', TOKEN).update(DATA).digest('base64');
    expect(twilioSignature(TOKEN, URL_, PARAMS, 'sha256')).toBe(expected);
    expect(verifyTwilioSignature(TOKEN, URL_, PARAMS, expected, 'sha256')).toBe(true);
    expect(verifyTwilioSignature(TOKEN, URL_, PARAMS, expected, 'sha1')).toBe(false);
  });

  it('signs the URL alone when there are no parameters (GET, or a JSON body)', () => {
    const expected = createHmac('sha1', TOKEN).update(URL_).digest('base64');
    expect(twilioSignature(TOKEN, URL_, {})).toBe(expected);
  });

  it('refuses a changed URL, parameter or key, and a missing signature or key', () => {
    const good = twilioSignature(TOKEN, URL_, PARAMS);
    expect(verifyTwilioSignature(TOKEN, `${URL_}&y=2`, PARAMS, good)).toBe(false);
    expect(verifyTwilioSignature(TOKEN, URL_.replace('https', 'http'), PARAMS, good)).toBe(false);
    expect(verifyTwilioSignature(TOKEN, URL_, { ...PARAMS, CallStatus: 'completed' }, good)).toBe(false);
    expect(verifyTwilioSignature(TOKEN, URL_, { ...PARAMS, Extra: '' }, good)).toBe(false);
    expect(verifyTwilioSignature(`${TOKEN}x`, URL_, PARAMS, good)).toBe(false);
    expect(verifyTwilioSignature(TOKEN, URL_, PARAMS, undefined)).toBe(false);
    expect(verifyTwilioSignature(TOKEN, URL_, PARAMS, '')).toBe(false);
    expect(verifyTwilioSignature(TOKEN, URL_, PARAMS, `${good}=`)).toBe(false);
    expect(verifyTwilioSignature('', URL_, PARAMS, createHmac('sha1', '').update(DATA).digest('base64'))).toBe(false);
  });

  it('does not throw on a signature that is not ASCII', () => {
    expect(verifyTwilioSignature(TOKEN, URL_, PARAMS, 'ééééééééééééééééééééééééééé=')).toBe(false);
  });
});

describe('twilioBodyHashMatches', () => {
  const body = '{"CallSid":"CA123","é":1}';
  const hash = createHash('sha256').update(body, 'utf8').digest('hex');

  it('compares the bodySHA256 query parameter with the SHA-256 of the body, in hex', () => {
    expect(twilioBodyHashMatches(`https://phase0.example/hooks/twilio/x?bodySHA256=${hash}`, body)).toBe(true);
    expect(twilioBodyHashMatches(`https://phase0.example/hooks/twilio/x?a=1&bodySHA256=${hash}&b=2`, body)).toBe(true);
  });

  it('refuses a changed body, a missing parameter and an empty one', () => {
    expect(twilioBodyHashMatches(`https://phase0.example/x?bodySHA256=${hash}`, `${body}\n`)).toBe(false);
    expect(twilioBodyHashMatches('https://phase0.example/x', body)).toBe(false);
    expect(twilioBodyHashMatches('https://phase0.example/x?bodySHA256=', body)).toBe(false);
    expect(twilioBodyHashMatches(`https://phase0.example/x?bodysha256=${hash}`, body)).toBe(false);
  });
});

describe('twilioSignatureSettings', () => {
  it('is null without the header: the auth token signed', () => {
    expect(twilioSignatureSettings(undefined)).toBeNull();
  });

  it('reads the key ID and the algorithm', () => {
    expect(twilioSignatureSettings('key=KY123,algorithm=HMAC_SHA256')).toEqual({ key: 'KY123', algorithm: 'sha256' });
    expect(twilioSignatureSettings('key=KY123,algorithm=HMAC_SHA1')).toEqual({ key: 'KY123', algorithm: 'sha1' });
    expect(twilioSignatureSettings('algorithm=hmac-sha256, key=KY123')).toEqual({ key: 'KY123', algorithm: 'sha256' });
    expect(twilioSignatureSettings('key=KY123')).toEqual({ key: 'KY123', algorithm: 'sha1' });
  });

  it('tolerates spaces, capitals and an equals sign inside the key ID', () => {
    expect(twilioSignatureSettings(' Key = KY123 , Algorithm = HMAC_SHA256 ')).toEqual({
      key: 'KY123',
      algorithm: 'sha256',
    });
    expect(twilioSignatureSettings('key=a2V5LWlk==,algorithm=HMAC_SHA256')).toEqual({
      key: 'a2V5LWlk==',
      algorithm: 'sha256',
    });
  });

  it('is null, and does not throw, for a header it cannot read', () => {
    for (const header of [
      '',
      ',',
      ',,,',
      '=',
      '===',
      'key',
      'key=',
      'garbage',
      'algorithm=HMAC_SHA256',
      '=KY1,=x',
      'a=b;c=d',
      '\u0000',
    ]) {
      expect(twilioSignatureSettings(header)).toBeNull();
    }
  });

  it('is not fooled by names from the object prototype', () => {
    expect(twilioSignatureSettings('__proto__=x,constructor=y,toString=z')).toBeNull();
    expect(twilioSignatureSettings('__proto__=x,key=KY1')).toEqual({ key: 'KY1', algorithm: 'sha1' });
  });
});
