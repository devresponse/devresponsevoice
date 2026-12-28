// DevResponse Voice safety net (design 9.1, IN-10; docs/briefs/W1-SAFE.md).
//
// The Twilio Function a trunk's disaster recovery URL points at: Twilio requests it when every
// origination address of the trunk fails, so it answers with Voice completely down. It reads the
// dialled number in its account's Sync map (`{ mode, backup, language }`, pushed by Voice's map sync)
// and forwards the call to the organization's backup number, plays a short message, or plays it and
// records a voicemail. A number missing from the map, or a map it can't read, gets the message in
// English and then in French, and a voicemail. It adds one item to its account's Sync list for each
// call it takes and one for each recording that completes, which Voice's import job reads.
//
// It is uploaded to Twilio Functions as is (modules/calls/safety-net/src/deploy.ts) and runs with nothing
// but what that runtime gives it: the `Twilio` global for TwiML and `context.getTwilioClient()` for
// Sync. It is `protected`, so Twilio refuses any request its account didn't sign. It never logs, so it
// never writes a caller's number anywhere but its own account's Sync list.
//
// One file, four steps, chosen by the `step` query parameter of URLs it gives Twilio itself:
//   (none)     the disaster recovery request: look the number up and answer
//   dialed     after <Dial>: a forward that wasn't answered continues as a voicemail
//   recorded   after <Record>: say goodbye
//   recording  the recording status callback: add the recording's item to the list

const E164 = /^\+[1-9][0-9]{1,14}$/;
const MODES = ['forward', 'voicemail', 'message'];
/** A forward that nobody answers within this many seconds continues as a voicemail (briefs Q24). */
const FORWARD_TIMEOUT_SECONDS = 30;
/** The longest voicemail (briefs Q24). */
const VOICEMAIL_MAX_SECONDS = 120;
/** Silence that ends a voicemail. */
const VOICEMAIL_SILENCE_SECONDS = 5;
/** Tries to write a recording's item: Twilio doesn't call a failed recording status callback again. */
const RECORDING_ITEM_ATTEMPTS = 3;
/** Call items expire at Twilio if Voice never reads them; recording items never do. */
const CALL_ITEM_TTL_SECONDS = 14 * 86400;

const VOICES = {
  en: { language: 'en-US', voice: 'Polly.Joanna' },
  fr: { language: 'fr-CA', voice: 'Polly.Chantal' },
};

// Approved by Yuri on 9 December 2026 (modules/calls/safety-net/QUESTIONS.md Q1). No organization name:
// the map holds only numbers, modes and languages (9.1).
const TEXTS = {
  en: {
    voicemail:
      "Sorry, we can't take your call right now. Please leave a message after the tone, and we'll call you back.",
    message: "Sorry, we can't take your call right now. Please call again later. Goodbye.",
    goodbye: 'Thank you. Goodbye.',
  },
  fr: {
    voicemail:
      'Désolé, nous ne pouvons pas prendre votre appel pour le moment. Laissez un message après le signal sonore et nous vous rappellerons.',
    message: 'Désolé, nous ne pouvons pas prendre votre appel pour le moment. Veuillez rappeler plus tard. Au revoir.',
    goodbye: 'Merci. Au revoir.',
  },
};

/** `en`, `fr`, or `both` for a number the map doesn't give. */
function languagesOf(lang) {
  return lang === 'en' || lang === 'fr' ? [lang] : ['en', 'fr'];
}

function e164(value) {
  return typeof value === 'string' && E164.test(value) ? value : null;
}

function say(response, lang, key) {
  for (const l of languagesOf(lang)) response.say(VOICES[l], TEXTS[l][key]);
}

/** This Function's own URL with a step: absolute when the runtime names its domain and path. */
function stepUrl(context, params) {
  const query = Object.keys(params)
    .filter((name) => params[name] !== null && params[name] !== undefined)
    .map((name) => `${encodeURIComponent(name)}=${encodeURIComponent(params[name])}`)
    .join('&');
  const base = context.DOMAIN_NAME && context.PATH ? `https://${context.DOMAIN_NAME}${context.PATH}` : '';
  return `${base}?${query}`;
}

function sync(context) {
  return context.getTwilioClient().sync.v1.services(context.SYNC_SERVICE_SID);
}

function isNotFound(error) {
  return Boolean(error) && (error.status === 404 || error.code === 20404);
}

/**
 * The map's entry for a number: `{ mode, backup, language }`, null when the number isn't there or its
 * entry isn't one Voice writes. Throws when the map can't be read.
 */
async function readEntry(context, number) {
  let item;
  try {
    item = await sync(context).syncMaps(context.SYNC_MAP_NAME).syncMapItems(number).fetch();
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
  const data = item && typeof item.data === 'object' && item.data !== null ? item.data : null;
  if (data === null || MODES.indexOf(data.mode) < 0) return null;
  const backup = e164(data.backup);
  if (data.mode === 'forward' && backup === null) return null;
  return { mode: data.mode, backup, language: data.language === 'fr' ? 'fr' : 'en' };
}

/** Adds an item to the account's list. Never fails the call: an item it can't write is lost. */
async function addItem(context, data, ttl) {
  const params = { data };
  if (ttl) params.ttl = ttl;
  await sync(context).syncLists(context.SYNC_LIST_NAME).syncListItems.create(params);
}

function record(context, response, lang, to, from) {
  response.record({
    maxLength: VOICEMAIL_MAX_SECONDS,
    timeout: VOICEMAIL_SILENCE_SECONDS,
    playBeep: true,
    method: 'POST',
    action: stepUrl(context, { step: 'recorded', lang }),
    recordingStatusCallback: stepUrl(context, { step: 'recording', to, from }),
    recordingStatusCallbackMethod: 'POST',
    recordingStatusCallbackEvent: 'completed',
  });
  // Reached only when nothing was recorded: <Record> goes to its action once it has a recording.
  say(response, lang, 'goodbye');
  response.hangup();
}

function voicemail(context, response, lang, to, from) {
  say(response, lang, 'voicemail');
  record(context, response, lang, to, from);
}

async function answer(context, event) {
  const response = new Twilio.twiml.VoiceResponse();
  const to = e164(event.To);
  const from = e164(event.From);
  let entry = null;
  let reason = 'mapped';
  if (to === null) {
    reason = 'not_in_map';
  } else {
    try {
      entry = await readEntry(context, to);
      if (entry === null) reason = 'not_in_map';
    } catch (_error) {
      reason = 'map_unreadable';
    }
  }

  let action = entry === null ? 'fallback' : entry.mode;
  if (action === 'forward') {
    // Never forward to a number of the same map: it would come straight back here (briefs Q24).
    let loops = entry.backup === to;
    if (!loops) {
      try {
        loops = (await readEntry(context, entry.backup)) !== null;
      } catch (_error) {
        loops = true;
      }
    }
    if (loops) {
      action = 'voicemail';
      reason = 'forward_loop';
    }
  }

  try {
    await addItem(
      context,
      {
        kind: 'call',
        callSid: typeof event.CallSid === 'string' ? event.CallSid : null,
        to: to,
        from: from,
        at: new Date().toISOString(),
        mode: entry === null ? null : entry.mode,
        outcome: action,
        reason: reason,
      },
      CALL_ITEM_TTL_SECONDS,
    );
  } catch (_error) {
    // The call matters more than its count: answer it anyway.
  }

  const lang = entry === null ? 'both' : entry.language;
  if (action === 'forward') {
    response.dial(
      {
        // 9.1: "with the original caller ID"; the dialled number when the caller's is withheld.
        callerId: from === null ? to : from,
        timeout: FORWARD_TIMEOUT_SECONDS,
        method: 'POST',
        action: stepUrl(context, { step: 'dialed', lang, to, from }),
      },
      entry.backup,
    );
  } else if (action === 'message') {
    say(response, lang, 'message');
    response.hangup();
  } else {
    voicemail(context, response, lang, to, from);
  }
  return response;
}

/** After <Dial>: a forward that wasn't answered (busy, no answer, failed) continues as a voicemail. */
function dialed(context, event) {
  const response = new Twilio.twiml.VoiceResponse();
  if (event.DialCallStatus === 'completed') {
    response.hangup();
  } else {
    voicemail(context, response, event.lang, e164(event.to), e164(event.from));
  }
  return response;
}

function recorded(_context, event) {
  const response = new Twilio.twiml.VoiceResponse();
  say(response, event.lang, 'goodbye');
  response.hangup();
  return response;
}

/** The recording status callback: one list item per completed recording, which the import reads. */
async function recording(context, event) {
  if (event.RecordingStatus === 'completed' && typeof event.RecordingSid === 'string' && event.RecordingSid !== '') {
    const seconds = Number.parseInt(event.RecordingDuration, 10);
    const started = Date.parse(event.RecordingStartTime);
    const item = {
      kind: 'recording',
      callSid: typeof event.CallSid === 'string' ? event.CallSid : null,
      to: e164(event.to),
      from: e164(event.from),
      recordingSid: event.RecordingSid,
      durationSeconds: Number.isFinite(seconds) && seconds >= 0 ? seconds : null,
      at: new Date(Number.isFinite(started) ? started : Date.now()).toISOString(),
    };
    for (let attempt = 1; ; attempt++) {
      try {
        await addItem(context, item);
        break;
      } catch (error) {
        if (attempt >= RECORDING_ITEM_ATTEMPTS) throw error;
      }
    }
  }
  return new Twilio.twiml.VoiceResponse();
}

exports.handler = async (context, event, callback) => {
  const step = event.step;
  try {
    if (step === 'dialed') return callback(null, dialed(context, event));
    if (step === 'recorded') return callback(null, recorded(context, event));
    if (step === 'recording') return callback(null, await recording(context, event));
    return callback(null, await answer(context, event));
  } catch (error) {
    if (step === 'recording') return callback(error);
    // A caller always hears something: the fallback voicemail, as if the map were unreadable.
    const response = new Twilio.twiml.VoiceResponse();
    voicemail(context, response, 'both', e164(event.To), e164(event.From));
    return callback(null, response);
  }
};
