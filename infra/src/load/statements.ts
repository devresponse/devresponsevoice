// The SQL that makes one batch of a data load inside Postgres, so no record travels over the network.
// It writes what Voice itself would have written for the same conversations: every inbox record has its
// text (sms.messages) or website chat message (chat.messages), and a conversation's summary is what
// inbox.refresh_conversation works out from its records. Every value comes from the record's number, so
// a batch written again is the same. Phone numbers start with +999, a country code nobody has, so no
// loaded number can reach a person.

import { CONVERSATION_SIZES } from './shape.ts';

/** The tool's own tables, in a schema that marks the database as one it may add to and drop. */
export const BOOKKEEPING = `
  CREATE SCHEMA voice_load;
  CREATE TABLE voice_load.runs (
    run integer PRIMARY KEY CHECK (run BETWEEN 1 AND 99),
    orgs integer NOT NULL,
    items bigint NOT NULL,
    anchor timestamptz NOT NULL,
    started_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz
  );
  CREATE TABLE voice_load.batches (
    run integer NOT NULL REFERENCES voice_load.runs (run),
    first_org integer NOT NULL,
    last_org integer NOT NULL,
    items bigint,
    done_at timestamptz,
    PRIMARY KEY (run, first_org)
  );
  -- The ID of organization n of a load: a UUID, as AUTH gives. It starts with n, so a load writes its
  -- indexes in order, and anything else that knows this rule can make the same organizations (docs/load-data.md).
  CREATE FUNCTION voice_load.org_id(run integer, n integer) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT overlay(overlay(lpad(to_hex(n), 6, '0') || substr(md5('org:' || run || ':' || n), 7)
      PLACING '4' FROM 13) PLACING '8' FROM 17)::uuid::text
  $$;
  -- An ID as packages/core/src/ids.ts makes them: the time in base32, then 16 characters (here from a hash).
  CREATE FUNCTION voice_load.id(prefix text, ms bigint, seed text) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT prefix || '_' ||
      ${[45, 40, 35, 30, 25, 20, 15, 10, 5, 0]
        .map((shift) => `substr('0123456789abcdefghjkmnpqrstvwxyz', ((ms >> ${shift}) & 31)::integer + 1, 1)`)
        .join(' || ')} ||
      substr(md5(seed), 1, 16)
  $$;
  CREATE FUNCTION voice_load.at(ms bigint) RETURNS timestamptz
    LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$ SELECT timestamptz '1970-01-01 00:00:00+00' + ms * interval '1 millisecond' $$;
`;

/** For a database filled before organizations had UUIDs: its own rule, so it can still be measured and added to. */
export const EARLIER_ORG_IDS = `
  CREATE FUNCTION voice_load.org_id(run integer, n integer) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT 'org_load' || lpad(run::text, 2, '0') || '_' || lpad(n::text, 8, '0')
  $$;
`;

const quoted = (texts: readonly string[]): string => `ARRAY[${texts.map((t) => `'${t.replaceAll("'", "''")}'`)}]`;

const OPENERS = [
  'Hi, are you open this Saturday?',
  'Do you have anything free tomorrow afternoon?',
  'Can I move my appointment to next week?',
  'How much is a standard visit?',
  'I left my umbrella at your office yesterday.',
  'Is there parking near the entrance?',
  'My order has not arrived yet.',
  'Could someone call me back about my invoice?',
  'Do you take walk-ins?',
  'I need to cancel for Thursday, sorry.',
  'What are your holiday hours?',
  'The heating stopped working again this morning.',
  'Can you send me the quote we talked about?',
  'Bonjour, parlez-vous français?',
  'Thanks, that works for me.',
  'Is the blue one back in stock?',
];
const DETAILS = [
  'It is fairly urgent.',
  'Any time after 3 pm is fine.',
  'There will be two of us.',
  'I am on the second floor, unit 204.',
  'My daughter is coming too.',
  'You can text me here.',
  'I tried calling but the line was busy.',
  'No rush at all.',
  'We met with Dana last time.',
  'Please let me know today if you can.',
  'The one with the wooden handle.',
  'I can bring the paperwork.',
  'Same address as before.',
];
const ANSWERS = [
  'Yes, we are open from 9 to 5 on Saturday.',
  'We have 2:30 pm and 4:15 pm free tomorrow.',
  'No problem, I moved it for you.',
  'A standard visit is 85 dollars plus tax.',
  'We found it, it is at the front desk.',
  'There is free parking behind the building.',
  'Your order left our warehouse this morning.',
  'Someone from the team will call you within the hour.',
  'Walk-ins are welcome before noon.',
  'That is cancelled. Would you like another day?',
  'We are closed on the statutory holidays only.',
  'A technician can be there between 1 and 3 pm.',
  'I just sent the quote to your email.',
  'Oui, bien sûr. Comment puis-je vous aider?',
  'You are booked. See you then!',
  'It is back in stock and we can hold one for you.',
];
const CLOSERS = [
  'Is there anything else I can help with?',
  'Reply here if that changes.',
  'We will send a reminder the day before.',
  'Please bring your confirmation.',
  'Thank you for your patience.',
  'Have a great day!',
  'Ask for the front desk when you arrive.',
];
const FIRST_NAMES =
  'Avery Blake Casey Devon Emery Finley Gray Harper Indigo Jules Kai Logan Morgan Noel Oakley Parker Quinn Reese Sage Taylor Uma Val Wren Yael Zion'.split(
    ' ',
  );
const LAST_NAMES =
  'Abbott Bergeron Chan Diallo Evans Fournier Garcia Hughes Ivanov Johal Kaur Lam Martin Nguyen Okafor Patel Quigley Roy Singh Tremblay Usman Vega Wong Xu Young Zhang'.split(
    ' ',
  );
const TRADES = [
  'Dental',
  'Plumbing',
  'Auto Repair',
  'Bakery',
  'Law Office',
  'Hair Studio',
  'Veterinary Clinic',
  'Heating and Air',
  'Physiotherapy',
  'Flower Shop',
  'Property Care',
  'Driving School',
];
const ZONES = [
  'America/Toronto',
  'America/Toronto',
  'America/Vancouver',
  'America/Edmonton',
  'America/Winnipeg',
  'America/Halifax',
  'America/Montreal',
];

/** Element `hash` (any bigint expression that is not negative) of a list. */
const one = (texts: readonly string[], hash: string): string => `(${quoted(texts)})[1 + (${hash}) % ${texts.length}]`;

const DAY_MS = 86_400_000;
/** Chats are kept 90 days (CHAT_LIMITS.RETENTION_DAYS); loaded ones start inside that. */
const CHAT_DAYS = 80;
const TEXT_DAYS = 360;
/** The longest conversation lasts under 3 hours 15 minutes, so none ends in the future. */
const YOUNGEST_MS = 4 * 3_600_000;

/** The months before the load's start that its records fall in. */
export const LOAD_MONTHS = 12;

/** Statements every batch starts with. Each lasts until the end of the transaction. */
export const BATCH_SETTINGS = `
  SET LOCAL ROLE NONE;
  SET LOCAL synchronous_commit = off;
  SET LOCAL jit = off;
  SET LOCAL work_mem = '64MB';
  SET LOCAL gin_pending_list_limit = '32MB'`;

/**
 * The statements of one batch, in order. $1 is the run, $2 its anchor in milliseconds; the first takes
 * the batch's organizations as $3 (numbers), $4 (conversations before each) and $5 (conversations of each).
 */
export const BATCH_STATEMENTS: readonly { name: string; params: 'shares' | 'run' | 'none'; text: string }[] = [
  {
    name: 'organizations of the batch',
    params: 'shares',
    text: `CREATE TEMP TABLE load_org ON COMMIT DROP AS
      SELECT s.n, s.before, s.conversations, $1::integer AS run, $2::bigint AS anchor,
        voice_load.org_id($1::integer, s.n) AS org_id,
        $2::bigint - (400 + s.n % 300) * ${DAY_MS}::bigint AS born,
        'org:' || $1 || ':' || s.n AS seed
      FROM unnest($3::integer[], $4::bigint[], $5::integer[]) AS s (n, before, conversations)`,
  },
  {
    name: 'conversations of the batch',
    params: 'none',
    text: `CREATE TEMP TABLE load_conv ON COMMIT DROP AS
      SELECT k.*,
        voice_load.id(CASE WHEN is_sms THEN 'thr' ELSE 'chc' END, start_ms, seed) AS thread_id,
        voice_load.id('icv', start_ms, 'i' || seed) AS conversation_id,
        CASE WHEN is_sms OR (h >> 40) % 10 < 6 THEN voice_load.id('con', start_ms, 'c' || seed) END AS contact_id,
        '+9992' || lpad(run::text, 2, '0') || lpad(c::text, 8, '0') AS phone,
        start_ms + (size - 1) * gap_ms AS last_ms,
        start_ms + (size - 1 - (size + 1) % 2) * gap_ms AS last_incoming_ms
      FROM (
        SELECT j.*, anchor - ${YOUNGEST_MS}
          - (CASE WHEN is_sms THEN ${TEXT_DAYS} ELSE ${CHAT_DAYS} END * ${DAY_MS}::bigint * power(((h >> 12) & 1048575) / 1048576.0::double precision, 2))::bigint AS start_ms,
          CASE WHEN is_sms THEN 30000 + (h >> 33) % 570000 ELSE 4000 + (h >> 33) % 56000 END AS gap_ms
        FROM (
          SELECT o.run, o.anchor, o.org_id, o.n, c, o.run || ':' || c AS seed,
            hashint8extended(c, o.run) & 9223372036854775807 AS h,
            (ARRAY[${CONVERSATION_SIZES}])[1 + c % ${CONVERSATION_SIZES.length}] AS size,
            (hashint8extended(c, o.run + 1000) & 1023) < 614 AS is_sms
          FROM load_org o, generate_series(o.before, o.before + o.conversations - 1) AS c
        ) j
      ) k`,
  },
  {
    name: 'messages of the batch',
    params: 'none',
    text: `CREATE TEMP TABLE load_msg ON COMMIT DROP AS
      SELECT m.*, voice_load.at(at_ms) AS at,
        voice_load.id(CASE WHEN is_sms THEN 'msg' ELSE 'chm' END, at_ms, seed) AS message_id,
        CASE WHEN incoming
          THEN ${one(OPENERS, 'h')} || ' ' || ${one(DETAILS, 'h >> 8')}
          ELSE ${one(ANSWERS, 'h')} || ' ' || ${one(CLOSERS, 'h >> 8')}
        END || CASE WHEN (h >> 16) % 4 = 0 THEN ' Ref ' || upper(substr(md5(seed), 20, 8)) ELSE '' END AS body
      FROM (
        SELECT v.org_id, v.thread_id, v.conversation_id, v.contact_id, v.is_sms, i AS seq, v.size,
          i % 2 = 0 AS incoming, (v.h >> 20) % 10 < CASE WHEN v.is_sms THEN 4 ELSE 8 END AS by_agent,
          v.start_ms + i * v.gap_ms AS at_ms, 'm' || v.seed || ':' || i AS seed,
          hashint8extended(v.c * 32 + i, v.run + 2000) & 9223372036854775807 AS h
        FROM load_conv v, generate_series(0, v.size - 1) AS i
      ) m`,
  },
  { name: 'table statistics', params: 'none', text: 'ANALYZE load_org' },
  { name: 'table statistics', params: 'none', text: 'ANALYZE load_conv' },
  { name: 'table statistics', params: 'none', text: 'ANALYZE load_msg (thread_id, is_sms, seq)' },
  {
    name: 'core.orgs',
    params: 'none',
    text: `INSERT INTO core.orgs (id, name, timezone, locale, kit_synced_at, created_at, updated_at)
      SELECT org_id, ${one(LAST_NAMES, 'n::bigint')} || ' ' || ${one(TRADES, 'n / 7')} || ' ' || n,
        ${one(ZONES, 'n / 3')}, CASE WHEN n % 5 = 0 THEN 'fr' ELSE 'en' END,
        voice_load.at(anchor), voice_load.at(born), voice_load.at(born)
      FROM load_org ORDER BY n`,
  },
  {
    name: 'core.agents',
    params: 'none',
    text: `INSERT INTO core.agents (id, org_id, name, languages, created_at, updated_at)
      SELECT voice_load.id('agt', born, seed), org_id, 'Front desk', '{en,fr}', voice_load.at(born), voice_load.at(born)
      FROM load_org ORDER BY n`,
  },
  {
    name: 'core.phone_numbers',
    params: 'none',
    text: `INSERT INTO core.phone_numbers (id, org_id, agent_id, e164, capabilities, carrier, carrier_number_id, credential_id, created_at, updated_at)
      SELECT voice_load.id('num', born, seed), org_id, voice_load.id('agt', born, seed),
        '+9991' || lpad(run::text, 2, '0') || lpad(n::text, 8, '0'), '{voice,sms}', 'load', org_id, 'cred_load',
        voice_load.at(born), voice_load.at(born)
      FROM load_org ORDER BY n`,
  },
  {
    name: 'chat.widgets',
    params: 'none',
    text: `INSERT INTO chat.widgets (id, org_id, public_key, agent_id, name, websites, color, answer_level, created_at, updated_at)
      SELECT voice_load.id('chw', born, seed), org_id, 'load_' || md5(seed), voice_load.id('agt', born, seed),
        'Website chat', ARRAY['https://' || replace(org_id, '_', '-') || '.example'], '#2563eb', 'ai',
        voice_load.at(born), voice_load.at(born)
      FROM load_org ORDER BY n`,
  },
  {
    name: 'core.contacts',
    params: 'none',
    text: `INSERT INTO core.contacts (id, org_id, display_name, created_at, updated_at)
      SELECT contact_id, org_id, ${one(FIRST_NAMES, 'h')} || ' ' || ${one(LAST_NAMES, 'h >> 8')},
        voice_load.at(start_ms), voice_load.at(start_ms)
      FROM load_conv WHERE contact_id IS NOT NULL ORDER BY org_id, start_ms`,
  },
  {
    name: 'core.contact_identities',
    params: 'none',
    text: `INSERT INTO core.contact_identities (id, org_id, contact_id, kind, value, value_norm, is_primary, source_module, created_at, updated_at)
      SELECT voice_load.id('cid', start_ms, seed), org_id, contact_id, 'phone', phone, phone, true,
        CASE WHEN is_sms THEN 'sms' ELSE 'chat' END, voice_load.at(start_ms), voice_load.at(start_ms)
      FROM load_conv WHERE contact_id IS NOT NULL ORDER BY org_id, start_ms`,
  },
  {
    name: 'sms.threads',
    params: 'none',
    text: `INSERT INTO sms.threads (id, org_id, phone_number_id, other_e164, contact_id, last_message_at, created_at, updated_at)
      SELECT v.thread_id, v.org_id, voice_load.id('num', o.born, o.seed), v.phone, v.contact_id,
        voice_load.at(v.last_ms), voice_load.at(v.start_ms), voice_load.at(v.last_ms)
      FROM load_conv v JOIN load_org o ON o.org_id = v.org_id WHERE v.is_sms ORDER BY v.org_id, v.start_ms`,
  },
  {
    name: 'chat.conversations',
    params: 'none',
    text: `INSERT INTO chat.conversations (id, org_id, widget_id, session_hash, session_expires_at, contact_id, visitor_name,
        visitor_phone, language, page_url, message_count, request_count, answered_seq, last_message_at, created_at, updated_at)
      SELECT v.thread_id, v.org_id, voice_load.id('chw', o.born, o.seed), sha256(v.seed::bytea), voice_load.at(v.last_ms + ${DAY_MS}),
        v.contact_id, CASE WHEN v.contact_id IS NOT NULL THEN ${one(FIRST_NAMES, 'v.h')} END,
        CASE WHEN v.contact_id IS NOT NULL THEN v.phone END, CASE WHEN v.n % 5 = 0 THEN 'fr' ELSE 'en' END,
        'https://' || replace(v.org_id, '_', '-') || '.example/contact', v.size, 0, v.size - 1,
        voice_load.at(v.last_ms), voice_load.at(v.start_ms), voice_load.at(v.last_ms)
      FROM load_conv v JOIN load_org o ON o.org_id = v.org_id WHERE NOT v.is_sms ORDER BY v.org_id, v.start_ms`,
  },
  {
    name: 'sms.messages',
    params: 'none',
    text: `INSERT INTO sms.messages (id, org_id, thread_id, direction, body, segments, encoding, status, carrier, carrier_message_id,
        credential_id, sent_by_kind, purpose, paid_by, occurred_at, status_at, version, created_at, updated_at)
      SELECT message_id, org_id, thread_id, CASE WHEN incoming THEN 'inbound' ELSE 'outbound' END, body, 1, 'gsm7',
        CASE WHEN incoming THEN 'received' WHEN h % 100 = 0 THEN 'undelivered' ELSE 'delivered' END, 'load', message_id,
        'cred_load', CASE WHEN incoming THEN NULL WHEN by_agent THEN 'agent' ELSE 'staff' END,
        CASE WHEN NOT incoming THEN 'reply' END, CASE WHEN NOT incoming THEN 'deployment' END,
        at, at, CASE WHEN incoming THEN 1 ELSE 3 END, at, at
      FROM load_msg WHERE is_sms ORDER BY org_id, at_ms`,
  },
  {
    name: 'chat.messages',
    params: 'none',
    text: `INSERT INTO chat.messages (id, org_id, conversation_id, seq, sender, author_id, text, client_id, answered_by, created_at)
      SELECT message_id, org_id, thread_id, seq, CASE WHEN incoming THEN 'visitor' WHEN by_agent THEN 'agent' ELSE 'staff' END,
        CASE WHEN NOT incoming AND NOT by_agent THEN 'user_load_1' END, body,
        CASE WHEN incoming THEN message_id END, CASE WHEN NOT incoming AND by_agent THEN 'ai' END, at
      FROM load_msg WHERE NOT is_sms ORDER BY org_id, at_ms`,
  },
  {
    name: 'inbox.conversations',
    params: 'none',
    text: `INSERT INTO inbox.conversations (id, org_id, contact_id, identity_key, status, snoozed_until, preview, channels, item_count,
        first_item_at, last_item_at, last_incoming_at, needs_action, status_changed_at, created_at, updated_at)
      SELECT v.conversation_id, v.org_id, v.contact_id, CASE WHEN v.contact_id IS NULL THEN 'chat:' || v.thread_id END,
        v.status, CASE WHEN v.status = 'snoozed' THEN voice_load.at(v.anchor + (1 + v.h % 60) * ${DAY_MS}) END, m.body,
        ARRAY[CASE WHEN v.is_sms THEN 'sms' ELSE 'chat' END], v.size, voice_load.at(v.start_ms), voice_load.at(v.last_ms),
        voice_load.at(v.last_incoming_ms), v.size % 2 = 1, voice_load.at(v.last_ms), voice_load.at(v.start_ms), voice_load.at(v.last_ms)
      FROM (
        SELECT c.*, CASE
          WHEN (h >> 50) % 100 < 2 THEN 'spam'
          WHEN (h >> 50) % 100 < 4 THEN 'snoozed'
          WHEN (h >> 50) % 100 < CASE WHEN anchor - last_ms < ${14 * DAY_MS} THEN 65 ELSE 12 END THEN 'open'
          ELSE 'done' END AS status
        FROM load_conv c
      ) v JOIN load_msg m ON m.thread_id = v.thread_id AND m.seq = v.size - 1
      ORDER BY v.org_id, v.last_ms`,
  },
  {
    name: 'inbox.source_threads',
    params: 'none',
    text: `INSERT INTO inbox.source_threads (org_id, source_module, source_thread_id, conversation_id, contact_id, identity_key, created_at, updated_at)
      SELECT org_id, CASE WHEN is_sms THEN 'sms' ELSE 'chat' END, thread_id, conversation_id, contact_id,
        CASE WHEN contact_id IS NULL THEN 'chat:' || thread_id ELSE 'phone:' || phone END, voice_load.at(start_ms), voice_load.at(start_ms)
      FROM load_conv ORDER BY org_id, thread_id`,
  },
  {
    name: 'inbox.items',
    params: 'none',
    text: `INSERT INTO inbox.items (id, org_id, conversation_id, occurred_at, channel, kind, source_module, source_id, source_thread_id,
        source_version, author_kind, author_id, preview, search_text, delivery, created_at, updated_at)
      SELECT voice_load.id('itm', at_ms, seed), org_id, conversation_id, at, CASE WHEN is_sms THEN 'sms' ELSE 'chat' END,
        CASE WHEN incoming THEN 'incoming' ELSE 'outgoing' END, CASE WHEN is_sms THEN 'sms' ELSE 'chat' END, message_id, thread_id,
        CASE WHEN is_sms AND NOT incoming THEN 3 ELSE 1 END,
        CASE WHEN incoming THEN 'contact' WHEN by_agent THEN 'agent' ELSE 'staff' END,
        CASE WHEN NOT is_sms AND NOT incoming AND NOT by_agent THEN 'user_load_1' END, body, CASE WHEN is_sms THEN body END,
        CASE WHEN is_sms AND NOT incoming THEN CASE WHEN h % 100 = 0 THEN 'failed' ELSE 'delivered' END END, at, at
      FROM load_msg ORDER BY org_id, at_ms`,
  },
  {
    name: 'inbox.read_state',
    params: 'none',
    text: `INSERT INTO inbox.read_state (org_id, user_id, conversation_id, last_read_at, starred, updated_at)
      SELECT org_id, 'user_load_1', conversation_id, voice_load.at(last_ms), h % 40 = 0, voice_load.at(last_ms)
      FROM load_conv WHERE (h >> 45) % 10 < 7 ORDER BY org_id, conversation_id`,
  },
];

/** The tables a load fills. The last statement of a load vacuums them, so the first reads are normal ones. */
export const LOADED_TABLES = [
  'core.orgs',
  'core.agents',
  'core.phone_numbers',
  'core.contacts',
  'core.contact_identities',
  'chat.widgets',
  'chat.conversations',
  'chat.messages',
  'sms.threads',
  'sms.messages',
  'inbox.conversations',
  'inbox.source_threads',
  'inbox.items',
  'inbox.read_state',
] as const;
