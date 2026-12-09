// The safety net's Twilio Function (`function/safety-net.js`; design 9.1, IN-10; briefs Q24 to Q27),
// loaded on Bun and Node 24 the way Twilio's runtime loads it, against the fake runtime and Sync. Voice
// isn't running here at all: the Function answers from the map alone.

import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { functionHash, functionSource, SYNC_NAMES } from '../src/function.ts';
import { SafetyNetListItemSchema } from '../src/list.ts';
import { mapItemFor, type SafetyNetMapItem } from '../src/map.ts';
import { FakeFunctionsRuntime, FakeSync, type FakeVoiceResponse, loadFunction, type TwimlVerb } from './fake-twilio.ts';

const FUNCTION_FILE = new URL('../function/safety-net.js', import.meta.url);
const SYNC_SID = ['IS', '0'.repeat(32)].join('');

const VOICE_NUMBER = '+15145550101';
const OTHER_VOICE_NUMBER = '+15145550102';
const BACKUP = '+15145550150';
const CALLER = '+15145550190';

let sync: FakeSync;
let runtime: FakeFunctionsRuntime;

beforeEach(() => {
  sync = new FakeSync(SYNC_SID);
  runtime = new FakeFunctionsRuntime({
    handler: loadFunction(FUNCTION_FILE),
    sync,
    environment: { SYNC_SERVICE_SID: SYNC_SID, SYNC_MAP_NAME: SYNC_NAMES.map, SYNC_LIST_NAME: SYNC_NAMES.list },
  });
});

function setMap(number: string, item: SafetyNetMapItem | Record<string, unknown>): void {
  sync.map(SYNC_NAMES.map).set(number, item as Record<string, unknown>);
}

function call(params: Partial<Record<string, string>> = {}): Promise<FakeVoiceResponse> {
  const event: Record<string, string> = { CallSid: 'CA0001', To: VOICE_NUMBER, From: CALLER, ...params };
  for (const [k, v] of Object.entries(event)) if (v === undefined) delete event[k];
  return runtime.invoke(event);
}

function verbs(response: FakeVoiceResponse): string[] {
  return response.verbs.map((v) => v.verb);
}

function one(response: FakeVoiceResponse, verb: string): TwimlVerb {
  const found = response.verbs.filter((v) => v.verb === verb);
  expect(found.length).toBe(1);
  return found[0] as TwimlVerb;
}

function says(response: FakeVoiceResponse): Array<{ language: unknown; text: string | null }> {
  return response.verbs.filter((v) => v.verb === 'Say').map((v) => ({ language: v.attributes.language, text: v.text }));
}

function listItems(): Array<Record<string, unknown>> {
  return sync.list(SYNC_NAMES.list).map((item) => item.data);
}

describe('the safety-net Function', () => {
  it('is one self-contained file: no require, no logging, no network but the Sync client', () => {
    expect(functionSource).not.toMatch(/\brequire\s*\(/);
    expect(functionSource).not.toMatch(/\bconsole\./);
    expect(functionSource).not.toMatch(/(^|[^.\w])fetch\s*\(/);
    expect(functionSource).not.toMatch(/\bprocess\./);
    expect(functionHash).toMatch(/^[0-9a-f]{64}$/);
  });

  describe('forward', () => {
    beforeEach(() => setMap(VOICE_NUMBER, { mode: 'forward', backup: BACKUP, language: 'en' }));

    it("dials the backup number with the caller's number as caller ID, for 30 seconds", async () => {
      const response = await call();
      expect(verbs(response)).toEqual(['Dial']);
      const dial = one(response, 'Dial');
      expect(dial.text).toBe(BACKUP);
      expect(dial.attributes.callerId).toBe(CALLER);
      expect(dial.attributes.timeout).toBe(30);
    });

    it("shows the dialled number when the caller's is withheld or isn't E.164", async () => {
      for (const from of [undefined, '', 'anonymous', 'sip:someone@example.test', '5145550190']) {
        const response = await call(from === undefined ? { From: undefined } : { From: from });
        expect(one(response, 'Dial').attributes.callerId).toBe(VOICE_NUMBER);
      }
    });

    it('hangs up after a forward that was answered', async () => {
      const dial = one(await call(), 'Dial');
      const after = await runtime.follow(dial.attributes.action, { DialCallStatus: 'completed' });
      expect(verbs(after)).toEqual(['Hangup']);
    });

    it('continues as a voicemail when the forward fails or nobody answers', async () => {
      for (const status of ['busy', 'no-answer', 'failed', 'canceled']) {
        const dial = one(await call(), 'Dial');
        const after = await runtime.follow(dial.attributes.action, { DialCallStatus: status });
        expect(verbs(after)).toEqual(['Say', 'Record', 'Say', 'Hangup']);
        expect(says(after)[0]?.language).toBe('en-US');
      }
    });

    it('never forwards to a number in its own map: that would come straight back (voicemail instead)', async () => {
      setMap(OTHER_VOICE_NUMBER, { mode: 'voicemail', backup: null, language: 'en' });
      setMap(VOICE_NUMBER, { mode: 'forward', backup: OTHER_VOICE_NUMBER, language: 'en' });
      const response = await call();
      expect(verbs(response)).toEqual(['Say', 'Record', 'Say', 'Hangup']);
      expect(listItems()[0]).toMatchObject({ outcome: 'voicemail', reason: 'forward_loop', mode: 'forward' });

      setMap(VOICE_NUMBER, { mode: 'forward', backup: VOICE_NUMBER, language: 'en' });
      expect(verbs(await call())).toEqual(['Say', 'Record', 'Say', 'Hangup']);
    });

    it("takes a voicemail when the map can't be read to check the backup number", async () => {
      // The first read works; the check of the backup number fails.
      sync.failMapReadsAfter = 1;
      const response = await call();
      expect(verbs(response)).toEqual(['Say', 'Record', 'Say', 'Hangup']);
    });
  });

  describe('voicemail', () => {
    it("plays the message in the organization's language, records at most 2 minutes, then says goodbye", async () => {
      setMap(VOICE_NUMBER, { mode: 'voicemail', backup: null, language: 'fr' });
      const response = await call();
      expect(verbs(response)).toEqual(['Say', 'Record', 'Say', 'Hangup']);
      expect(says(response).map((s) => s.language)).toEqual(['fr-CA', 'fr-CA']);
      const record = one(response, 'Record');
      expect(record.attributes.maxLength).toBe(120);
      expect(record.attributes.recordingStatusCallbackEvent).toBe('completed');

      const goodbye = await runtime.follow(record.attributes.action, { RecordingSid: 'RE0001' });
      expect(verbs(goodbye)).toEqual(['Say', 'Hangup']);
      expect(says(goodbye)[0]?.language).toBe('fr-CA');
    });

    it('adds the recording to the list once Twilio says it is ready, also after the caller hung up', async () => {
      setMap(VOICE_NUMBER, { mode: 'voicemail', backup: null, language: 'en' });
      const record = one(await call(), 'Record');
      // The status callback arrives on its own, whether or not the caller is still on the line.
      await runtime.follow(record.attributes.recordingStatusCallback, {
        CallSid: 'CA0001',
        RecordingSid: 'RE0001',
        RecordingStatus: 'completed',
        RecordingDuration: '42',
        RecordingStartTime: 'Sat, 05 Dec 2026 14:32:10 +0000',
        RecordingUrl: 'https://api.twilio.com/should/not/be/kept',
      });
      const items = listItems().filter((i) => i.kind === 'recording');
      expect(items).toEqual([
        {
          kind: 'recording',
          callSid: 'CA0001',
          to: VOICE_NUMBER,
          from: CALLER,
          recordingSid: 'RE0001',
          durationSeconds: 42,
          at: '2026-12-05T14:32:10.000Z',
        },
      ]);
      expect(SafetyNetListItemSchema.parse(items[0])).toBeTruthy();
      expect(JSON.stringify(items)).not.toContain('https://');
    });

    it('adds nothing for a recording that failed or holds no audio', async () => {
      setMap(VOICE_NUMBER, { mode: 'voicemail', backup: null, language: 'en' });
      const record = one(await call(), 'Record');
      for (const status of ['failed', 'absent']) {
        await runtime.follow(record.attributes.recordingStatusCallback, {
          CallSid: 'CA0001',
          RecordingSid: 'RE0002',
          RecordingStatus: status,
        });
      }
      expect(listItems().filter((i) => i.kind === 'recording')).toEqual([]);
    });

    it("keeps a withheld caller's number out of the recording's item", async () => {
      setMap(VOICE_NUMBER, { mode: 'voicemail', backup: null, language: 'en' });
      const record = one(await call({ From: 'anonymous' }), 'Record');
      await runtime.follow(record.attributes.recordingStatusCallback, {
        CallSid: 'CA0001',
        RecordingSid: 'RE0003',
        RecordingStatus: 'completed',
        RecordingDuration: '7',
      });
      expect(listItems().find((i) => i.kind === 'recording')).toMatchObject({ from: null, to: VOICE_NUMBER });
    });

    it("tries the recording's item again before giving up: Twilio won't call back twice", async () => {
      setMap(VOICE_NUMBER, { mode: 'voicemail', backup: null, language: 'en' });
      const record = one(await call(), 'Record');
      sync.failNextListWrites = 2;
      await runtime.follow(record.attributes.recordingStatusCallback, {
        CallSid: 'CA0001',
        RecordingSid: 'RE0005',
        RecordingStatus: 'completed',
      });
      expect(
        listItems()
          .filter((i) => i.kind === 'recording')
          .map((i) => i.recordingSid),
      ).toEqual(['RE0005']);
    });

    it('fails the status callback when the list cannot be written, so Twilio reports it', async () => {
      setMap(VOICE_NUMBER, { mode: 'voicemail', backup: null, language: 'en' });
      const record = one(await call(), 'Record');
      sync.failListWrites = true;
      await expect(
        runtime.follow(record.attributes.recordingStatusCallback, {
          CallSid: 'CA0001',
          RecordingSid: 'RE0004',
          RecordingStatus: 'completed',
        }),
      ).rejects.toThrow();
    });
  });

  describe('message', () => {
    it('plays the message and hangs up', async () => {
      setMap(VOICE_NUMBER, { mode: 'message', backup: null, language: 'en' });
      const response = await call();
      expect(verbs(response)).toEqual(['Say', 'Hangup']);
      expect(says(response)[0]?.language).toBe('en-US');
    });
  });

  describe('a number the map does not give', () => {
    it('plays the message in English then French, then takes a voicemail', async () => {
      const response = await call();
      expect(verbs(response)).toEqual(['Say', 'Say', 'Record', 'Say', 'Say', 'Hangup']);
      expect(says(response).map((s) => s.language)).toEqual(['en-US', 'fr-CA', 'en-US', 'fr-CA']);
      expect(listItems()[0]).toMatchObject({ outcome: 'fallback', reason: 'not_in_map', mode: null });
      const goodbye = await runtime.follow(one(response, 'Record').attributes.action, {});
      expect(says(goodbye).map((s) => s.language)).toEqual(['en-US', 'fr-CA']);
    });

    it('does the same when the map cannot be read', async () => {
      setMap(VOICE_NUMBER, { mode: 'forward', backup: BACKUP, language: 'fr' });
      sync.failMapReads = true;
      const response = await call();
      expect(verbs(response)).toEqual(['Say', 'Say', 'Record', 'Say', 'Say', 'Hangup']);
      expect(listItems()[0]).toMatchObject({ outcome: 'fallback', reason: 'map_unreadable' });
    });

    it("treats an entry Voice doesn't write as missing", async () => {
      for (const bad of [
        { mode: 'party', backup: null, language: 'en' },
        { mode: 'forward', backup: null, language: 'en' },
        { mode: 'forward', backup: 'not a number', language: 'en' },
      ]) {
        setMap(VOICE_NUMBER, bad);
        expect(verbs(await call())).toEqual(['Say', 'Say', 'Record', 'Say', 'Say', 'Hangup']);
      }
    });

    it("answers a dialled number that isn't E.164 without reading the map", async () => {
      const response = await call({ To: 'sip:unknown@example.test' });
      expect(verbs(response)).toEqual(['Say', 'Say', 'Record', 'Say', 'Say', 'Hangup']);
      expect(sync.reads).toEqual([]);
    });
  });

  describe('the list of calls taken', () => {
    it('adds one call item per call, with the mode used and what it did', async () => {
      setMap(VOICE_NUMBER, { mode: 'message', backup: null, language: 'en' });
      await call();
      const items = listItems();
      expect(items.length).toBe(1);
      const item = SafetyNetListItemSchema.parse(items[0]);
      expect(item).toMatchObject({
        kind: 'call',
        callSid: 'CA0001',
        to: VOICE_NUMBER,
        from: CALLER,
        mode: 'message',
        outcome: 'message',
        reason: 'mapped',
      });
      expect(sync.list(SYNC_NAMES.list)[0]?.ttl).toBe(14 * 86400);
    });

    it("still answers the call when the list can't be written", async () => {
      setMap(VOICE_NUMBER, { mode: 'message', backup: null, language: 'en' });
      sync.failListWrites = true;
      expect(verbs(await call())).toEqual(['Say', 'Hangup']);
    });
  });

  describe('the map items Voice writes', () => {
    it('are the ones the Function reads, for every mode and language', async () => {
      const cases: Array<[Parameters<typeof mapItemFor>[0], string[]]> = [
        [{ safety_net_mode: 'forward', backup_number: BACKUP, locale: 'en-CA' }, ['Dial']],
        [{ safety_net_mode: 'forward', backup_number: null, locale: 'en-CA' }, ['Say', 'Record', 'Say', 'Hangup']],
        [{ safety_net_mode: 'voicemail', backup_number: BACKUP, locale: 'fr-CA' }, ['Say', 'Record', 'Say', 'Hangup']],
        [{ safety_net_mode: 'message', backup_number: null, locale: 'fr' }, ['Say', 'Hangup']],
      ];
      for (const [org, expected] of cases) {
        setMap(VOICE_NUMBER, mapItemFor(org));
        const response = await call();
        expect(verbs(response)).toEqual(expected);
        if (org.locale.startsWith('fr')) expect(says(response)[0]?.language).toBe('fr-CA');
      }
    });

    it('never carry a backup number unless the mode is forward', () => {
      expect(mapItemFor({ safety_net_mode: 'voicemail', backup_number: BACKUP, locale: 'en-US' })).toEqual({
        mode: 'voicemail',
        backup: null,
        language: 'en',
      });
      expect(mapItemFor({ safety_net_mode: 'nonsense', backup_number: null, locale: 'french' }).mode).toBe('voicemail');
      expect(mapItemFor({ safety_net_mode: 'message', backup_number: null, locale: 'French' }).language).toBe('en');
      expect(mapItemFor({ safety_net_mode: 'message', backup_number: null, locale: 'FR-ca' }).language).toBe('fr');
    });
  });

  it('renders TwiML a carrier reads, with text escaped', async () => {
    setMap(VOICE_NUMBER, { mode: 'forward', backup: BACKUP, language: 'en' });
    const xml = (await call()).toString();
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?><Response><Dial ')).toBe(true);
    expect(xml).toContain(`>${BACKUP}</Dial>`);
    expect(xml).toContain('step=dialed');
    expect(xml).not.toContain('step=dialed&lang'); // & is escaped in an attribute
  });
});
