-- inbox: one Gmail-style inbox across every channel, built from events (db/README.md, "inbox").
-- Worker role: inbox.
--
-- The inbox is a read model. Only the inbox worker writes items, from the events of calls, chat,
-- sms and email; it is eventually consistent with them, normally within a second. What belongs to
-- the inbox itself is the team's work on a conversation: status, assignee, snooze, labels, notes and
-- who has read what. Nothing outside inbox points in here, and inbox never writes another module's
-- tables: a reply or a "mark handled" goes out as an event (inbox.reply.requested.v1,
-- inbox.conversation.closed.v1) for the channel module to act on.
--
-- Rules that make the projection safe to apply more than once and out of order:
--   * one item per source record: UNIQUE (org_id, source_module, source_id, occurred_at), where
--     occurred_at is the source record's own creation time and never changes;
--   * an event only changes an item when its source_version is newer (inbox.upsert_item);
--   * each event is recorded in inbox.consumed_events in the same transaction (skips repeats);
--   * a conversation's summary is recomputed from its items, so arrival order doesn't matter.
--
-- Links out of this module: org_id into core.orgs; contact_id into core.contacts.
--
-- Events (inbox.outbox): inbox.conversation.updated.v1, inbox.conversation.closed.v1,
-- inbox.reply.requested.v1, inbox.note.created.v1.

SELECT voice.create_module('inbox');

-- Conversations ------------------------------------------------------------------------------------
-- One conversation per contact while it is open or snoozed; when it is done, the next item from that
-- contact starts a new one. Before a contact is known, items group by identity_key: 'phone:+1...',
-- 'email:name@example.com', 'telegram:<account>', 'whatsapp:<account>' or 'chat:<chat conversation id>'.
-- A conversation with a contact keeps no identity_key, so when core deletes the contact (the foreign key
-- sets contact_id to null) no unique index can refuse the delete; the core.contact.deleted.v1 consumer
-- then gives it back the identity of its threads where no other open conversation holds it.

CREATE TABLE inbox.conversations (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  contact_id text,
  identity_key text,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'snoozed', 'done', 'spam', 'trash')),
  assignee_id text,
  snoozed_until timestamptz,
  subject text,
  preview text,
  channels text[] NOT NULL DEFAULT '{}',
  item_count integer NOT NULL DEFAULT 0 CHECK (item_count >= 0),
  first_item_at timestamptz,
  last_item_at timestamptz,
  last_incoming_at timestamptz,
  needs_action boolean NOT NULL DEFAULT false,
  status_changed_at timestamptz NOT NULL DEFAULT now(),
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, contact_id) REFERENCES core.contacts (org_id, id) ON DELETE SET NULL (contact_id),
  CONSTRAINT conversations_snooze CHECK ((status = 'snoozed') = (snoozed_until IS NOT NULL))
);
CREATE UNIQUE INDEX conversations_one_active_per_contact ON inbox.conversations (org_id, contact_id)
  WHERE contact_id IS NOT NULL AND status IN ('open', 'snoozed');
CREATE UNIQUE INDEX conversations_one_active_per_identity ON inbox.conversations (org_id, identity_key)
  WHERE contact_id IS NULL AND status IN ('open', 'snoozed');
CREATE INDEX conversations_list ON inbox.conversations (org_id, status, last_item_at DESC NULLS LAST, id DESC);
CREATE INDEX conversations_assignee ON inbox.conversations (org_id, assignee_id, status, last_item_at DESC NULLS LAST)
  WHERE assignee_id IS NOT NULL;
CREATE INDEX conversations_needs_action ON inbox.conversations (org_id, last_item_at DESC) WHERE needs_action;
CREATE INDEX conversations_contact ON inbox.conversations (org_id, contact_id, last_item_at DESC) WHERE contact_id IS NOT NULL;
CREATE INDEX conversations_snoozed ON inbox.conversations (snoozed_until) WHERE status = 'snoozed';
SELECT voice.track_updated_at('inbox.conversations');
SELECT voice.track_version('inbox.conversations');
SELECT voice.org_table('inbox.conversations');

-- Which conversation each channel thread feeds: a chat conversation, an SMS thread, an email thread,
-- or a single call. Lets a later event for the same thread land in the same conversation, and lets
-- a contact link move the thread's items in one step.
CREATE TABLE inbox.source_threads (
  org_id text NOT NULL,
  source_module text NOT NULL CHECK (source_module ~ '^[a-z][a-z0-9_]*$'),
  source_thread_id text NOT NULL,
  conversation_id text NOT NULL,
  contact_id text,
  identity_key text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, source_module, source_thread_id),
  FOREIGN KEY (org_id, conversation_id) REFERENCES inbox.conversations (org_id, id) ON DELETE CASCADE
);
CREATE INDEX source_threads_conversation ON inbox.source_threads (org_id, conversation_id);
SELECT voice.track_updated_at('inbox.source_threads');
SELECT voice.org_table('inbox.source_threads');

-- Items ----------------------------------------------------------------------------------------------
-- Every message, call, voicemail, request and note, partitioned by month of occurred_at so old months
-- can be detached or dropped whole. Long bodies (email HTML, transcripts) stay in their module or in
-- object storage; the item keeps a preview, the text to search and a pointer.

CREATE TABLE inbox.items (
  id text NOT NULL,
  org_id text NOT NULL,
  conversation_id text NOT NULL,
  occurred_at timestamptz NOT NULL,
  channel text NOT NULL CHECK (channel IN ('call', 'voicemail', 'chat', 'telegram', 'whatsapp', 'sms', 'email', 'note', 'system')),
  kind text NOT NULL CHECK (kind IN ('incoming', 'outgoing', 'note', 'activity')),
  source_module text NOT NULL CHECK (source_module ~ '^[a-z][a-z0-9_]*$'),
  source_id text NOT NULL,
  source_thread_id text NOT NULL,
  source_version bigint NOT NULL CHECK (source_version >= 1),
  author_kind text NOT NULL CHECK (author_kind IN ('contact', 'agent', 'staff', 'system')),
  author_id text,
  author_name text,
  subject text,
  preview text,
  search_text text,
  body_ref text,
  attachments jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(attachments) = 'array'),
  delivery text CHECK (delivery IN ('pending', 'sent', 'delivered', 'failed')),
  needs_action boolean NOT NULL DEFAULT false,
  search tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('simple', coalesce(subject, '') || ' ' || coalesce(author_name, '')), 'A')
    || setweight(to_tsvector('simple', coalesce(search_text, preview, '')), 'B')
  ) STORED,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, occurred_at, id),
  UNIQUE (org_id, source_module, source_id, occurred_at)
) PARTITION BY RANGE (occurred_at);
CREATE INDEX items_conversation ON inbox.items (org_id, conversation_id, occurred_at);
CREATE INDEX items_recent ON inbox.items (org_id, occurred_at DESC);
CREATE INDEX items_search ON inbox.items USING gin (search);
CREATE INDEX items_needs_action ON inbox.items (org_id, conversation_id) WHERE needs_action;
CREATE INDEX items_source_thread ON inbox.items (org_id, source_module, source_thread_id);
CREATE TABLE inbox.items_default PARTITION OF inbox.items DEFAULT;
SELECT voice.track_updated_at('inbox.items');
SELECT voice.org_table('inbox.items');

-- Creates the monthly partitions from from_month through months_ahead months after it. A daily job
-- (inbox.partitions) calls it with the current month and 3, so the default partition stays empty.
-- If rows for a month did land in items_default (the job didn't run for months), creating that
-- month's partition would fail on them; they are moved out first, in the same transaction: the
-- new month is built as a plain table, the rows go from the default partition into it, and it is
-- attached. Creating a partition needs the parent's owner, so it runs as its definer; only
-- voice_inbox_platform may call it. Every name is schema-qualified (search_path is pg_catalog).
CREATE FUNCTION inbox.ensure_partitions(from_month date DEFAULT current_date, months_ahead integer DEFAULT 3)
  RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  first_month date := date_trunc('month', from_month)::date;
  month_start date;
  month_end date;
  part text;
  cols text;
  created integer := 0;
BEGIN
  -- Every column but the generated ones, which INSERT can't name.
  SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) INTO cols
    FROM pg_attribute
   WHERE attrelid = 'inbox.items'::regclass AND attnum > 0 AND NOT attisdropped AND attgenerated = '';
  FOR i IN 0 .. months_ahead LOOP
    month_start := (first_month + make_interval(months => i))::date;
    month_end := (month_start + interval '1 month')::date;
    part := format('items_%s', to_char(month_start, 'YYYY_MM'));
    CONTINUE WHEN to_regclass(format('inbox.%I', part)) IS NOT NULL;
    IF EXISTS (
      SELECT 1 FROM inbox.items_default
       WHERE occurred_at >= month_start::timestamptz AND occurred_at < month_end::timestamptz
    ) THEN
      -- Lock the parent first, so no insert routes a new row of this month to the default meanwhile.
      LOCK TABLE inbox.items IN ACCESS EXCLUSIVE MODE;
      EXECUTE format(
        'CREATE TABLE inbox.%I (LIKE inbox.items INCLUDING DEFAULTS INCLUDING GENERATED INCLUDING CONSTRAINTS)',
        part
      );
      EXECUTE format(
        'WITH moved AS (DELETE FROM inbox.items_default WHERE occurred_at >= %L AND occurred_at < %L RETURNING %s)
         INSERT INTO inbox.%I (%s) SELECT %s FROM moved',
        month_start::timestamptz, month_end::timestamptz, cols, part, cols, cols
      );
      EXECUTE format(
        'ALTER TABLE inbox.items ATTACH PARTITION inbox.%I FOR VALUES FROM (%L) TO (%L)',
        part, month_start::timestamptz, month_end::timestamptz
      );
    ELSE
      EXECUTE format(
        'CREATE TABLE inbox.%I PARTITION OF inbox.items FOR VALUES FROM (%L) TO (%L)',
        part, month_start::timestamptz, month_end::timestamptz
      );
    END IF;
    created := created + 1;
  END LOOP;
  RETURN created;
END
$$;
REVOKE ALL ON FUNCTION inbox.ensure_partitions(date, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION inbox.ensure_partitions(date, integer) TO voice_inbox_platform;
SELECT inbox.ensure_partitions((date_trunc('month', now()) - interval '12 months')::date, 15);

-- Labels, read state, saved views ------------------------------------------------------------------

CREATE TABLE inbox.labels (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 60),
  color text,
  parent_id text,
  position integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, parent_id) REFERENCES inbox.labels (org_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX labels_org_name ON inbox.labels (org_id, lower(btrim(name)));
SELECT voice.track_updated_at('inbox.labels');
SELECT voice.org_table('inbox.labels');

CREATE TABLE inbox.conversation_labels (
  org_id text NOT NULL,
  conversation_id text NOT NULL,
  label_id text NOT NULL,
  added_by text,
  added_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, conversation_id, label_id),
  FOREIGN KEY (org_id, conversation_id) REFERENCES inbox.conversations (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, label_id) REFERENCES inbox.labels (org_id, id) ON DELETE CASCADE
);
CREATE INDEX conversation_labels_label ON inbox.conversation_labels (org_id, label_id, conversation_id);
SELECT voice.org_table('inbox.conversation_labels');

-- Per person: a conversation is unread for them when its last incoming item is newer than last_read_at.
CREATE TABLE inbox.read_state (
  org_id text NOT NULL,
  user_id text NOT NULL,
  conversation_id text NOT NULL,
  last_read_at timestamptz NOT NULL,
  starred boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_id, conversation_id),
  FOREIGN KEY (org_id, conversation_id) REFERENCES inbox.conversations (org_id, id) ON DELETE CASCADE
);
CREATE INDEX read_state_starred ON inbox.read_state (org_id, user_id) WHERE starred;
SELECT voice.track_updated_at('inbox.read_state');
SELECT voice.org_table('inbox.read_state');

-- A saved search or filter. user_id null means shared with the whole team.
CREATE TABLE inbox.saved_views (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  user_id text,
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 60),
  filter jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(filter) = 'object'),
  sort text NOT NULL DEFAULT 'newest' CHECK (sort IN ('newest', 'oldest', 'needs_action')),
  position integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id)
);
SELECT voice.track_updated_at('inbox.saved_views');
SELECT voice.org_table('inbox.saved_views');

-- Projection health ----------------------------------------------------------------------------------

-- How far the inbox has read each module's events. The lag alert compares last_occurred_at with now.
CREATE TABLE inbox.projection_state (
  source_module text PRIMARY KEY,
  last_event_id uuid,
  last_occurred_at timestamptz,
  events_applied bigint NOT NULL DEFAULT 0,
  events_skipped bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);
SELECT voice.track_updated_at('inbox.projection_state');
SELECT voice.platform_table('inbox.projection_state');

-- A rebuild: the inbox asks each module to emit its records again and replays them into empty tables.
CREATE TABLE inbox.rebuilds (
  id text PRIMARY KEY,
  org_id text,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'failed')),
  modules text[] NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  detail jsonb NOT NULL DEFAULT '{}'
);
SELECT voice.platform_table('inbox.rebuilds');

-- Projection functions --------------------------------------------------------------------------------
-- The inbox worker calls these as voice_inbox, with voice.org_id set, in the transaction that also
-- records the event in inbox.consumed_events. Row-level security applies inside them.

-- The conversation a channel thread feeds: the one it already feeds, else the contact's (or the
-- identity's) open or snoozed conversation, else a new one. Safe under concurrent calls: the unique
-- indexes decide, and the loser reads the winner's row.
CREATE FUNCTION inbox.resolve_conversation(
  p_org_id text,
  p_source_module text,
  p_source_thread_id text,
  p_contact_id text,
  p_identity_key text,
  p_new_id text
) RETURNS text
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
DECLARE
  found_id text;
BEGIN
  SELECT st.conversation_id INTO found_id
  FROM inbox.source_threads st
  JOIN inbox.conversations c ON c.org_id = st.org_id AND c.id = st.conversation_id
  WHERE st.org_id = p_org_id AND st.source_module = p_source_module AND st.source_thread_id = p_source_thread_id
    AND c.status IN ('open', 'snoozed');
  IF found_id IS NOT NULL THEN
    RETURN found_id;
  END IF;

  FOR attempt IN 1 .. 3 LOOP
    IF p_contact_id IS NOT NULL THEN
      SELECT id INTO found_id FROM inbox.conversations
      WHERE org_id = p_org_id AND contact_id = p_contact_id AND status IN ('open', 'snoozed');
    ELSE
      SELECT id INTO found_id FROM inbox.conversations
      WHERE org_id = p_org_id AND contact_id IS NULL AND identity_key = p_identity_key AND status IN ('open', 'snoozed');
    END IF;
    EXIT WHEN found_id IS NOT NULL;

    INSERT INTO inbox.conversations (id, org_id, contact_id, identity_key)
    VALUES (p_new_id, p_org_id, p_contact_id, CASE WHEN p_contact_id IS NULL THEN p_identity_key END)
    ON CONFLICT DO NOTHING
    RETURNING id INTO found_id;
    EXIT WHEN found_id IS NOT NULL;
  END LOOP;
  IF found_id IS NULL THEN
    RAISE EXCEPTION 'inbox.resolve_conversation: no conversation for % %', p_source_module, p_source_thread_id;
  END IF;

  INSERT INTO inbox.source_threads (org_id, source_module, source_thread_id, conversation_id, contact_id, identity_key)
  VALUES (p_org_id, p_source_module, p_source_thread_id, found_id, p_contact_id, p_identity_key)
  ON CONFLICT (org_id, source_module, source_thread_id) DO UPDATE
    SET conversation_id = excluded.conversation_id, contact_id = excluded.contact_id, identity_key = excluded.identity_key;
  RETURN found_id;
END
$$;

-- Recomputes a conversation's summary from its items, so the result is the same in any arrival order.
-- The preview is the latest message's (not a note's or an activity's).
-- needs_action: an item that asks for it (an unhandled voicemail, callback request or hand-off), or a
-- conversation in a messaging channel whose latest message is the other party's (nobody answered yet).
CREATE FUNCTION inbox.refresh_conversation(p_org_id text, p_conversation_id text) RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  UPDATE inbox.conversations c SET
    item_count = s.item_count,
    first_item_at = s.first_item_at,
    last_item_at = s.last_item_at,
    last_incoming_at = s.last_incoming_at,
    channels = s.channels,
    needs_action = s.flagged OR coalesce(s.last_message_kind = 'incoming', false),
    preview = s.preview,
    subject = coalesce(c.subject, s.subject)
  FROM (
    SELECT
      count(*)::integer AS item_count,
      min(occurred_at) AS first_item_at,
      max(occurred_at) AS last_item_at,
      max(occurred_at) FILTER (WHERE kind = 'incoming') AS last_incoming_at,
      coalesce(array_agg(DISTINCT channel) FILTER (WHERE channel NOT IN ('note', 'system')), '{}') AS channels,
      coalesce(bool_or(needs_action), false) AS flagged,
      (array_agg(kind ORDER BY occurred_at DESC, id DESC) FILTER (
        WHERE kind IN ('incoming', 'outgoing') AND channel IN ('chat', 'telegram', 'whatsapp', 'sms', 'email')
      ))[1] AS last_message_kind,
      (array_agg(preview ORDER BY occurred_at DESC, id DESC) FILTER (WHERE kind IN ('incoming', 'outgoing')))[1] AS preview,
      (array_agg(subject ORDER BY occurred_at) FILTER (WHERE subject IS NOT NULL))[1] AS subject
    FROM inbox.items
    WHERE org_id = p_org_id AND conversation_id = p_conversation_id
  ) s
  WHERE c.org_id = p_org_id AND c.id = p_conversation_id;
END
$$;

-- Moves everything of conversation p_from into p_into (items, threads, labels, read state, an assignee
-- p_into lacks) and deletes p_from. Used when two conversations turn out to be one contact's.
CREATE FUNCTION inbox.merge_conversation(p_org_id text, p_from text, p_into text) RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  IF p_from = p_into THEN
    RETURN;
  END IF;
  UPDATE inbox.items SET conversation_id = p_into WHERE org_id = p_org_id AND conversation_id = p_from;
  UPDATE inbox.source_threads SET conversation_id = p_into WHERE org_id = p_org_id AND conversation_id = p_from;
  INSERT INTO inbox.conversation_labels (org_id, conversation_id, label_id, added_by, added_at)
  SELECT org_id, p_into, label_id, added_by, added_at FROM inbox.conversation_labels
  WHERE org_id = p_org_id AND conversation_id = p_from
  ON CONFLICT DO NOTHING;
  INSERT INTO inbox.read_state AS r (org_id, user_id, conversation_id, last_read_at, starred)
  SELECT org_id, user_id, p_into, last_read_at, starred FROM inbox.read_state
  WHERE org_id = p_org_id AND conversation_id = p_from
  ON CONFLICT (org_id, user_id, conversation_id) DO UPDATE
    SET last_read_at = greatest(r.last_read_at, excluded.last_read_at), starred = r.starred OR excluded.starred;
  UPDATE inbox.conversations i SET assignee_id = f.assignee_id
  FROM inbox.conversations f
  WHERE i.org_id = p_org_id AND i.id = p_into AND i.assignee_id IS NULL
    AND f.org_id = p_org_id AND f.id = p_from AND f.assignee_id IS NOT NULL;
  DELETE FROM inbox.conversations WHERE org_id = p_org_id AND id = p_from;
  PERFORM inbox.refresh_conversation(p_org_id, p_into);
END
$$;

-- Applies one source record to the inbox. Returns false when the stored item is already as new or
-- newer (a repeated or late event), true when it inserted or updated.
CREATE FUNCTION inbox.upsert_item(
  p_id text,
  p_org_id text,
  p_conversation_id text,
  p_occurred_at timestamptz,
  p_channel text,
  p_kind text,
  p_source_module text,
  p_source_id text,
  p_source_thread_id text,
  p_source_version bigint,
  p_author_kind text,
  p_author_id text DEFAULT NULL,
  p_author_name text DEFAULT NULL,
  p_subject text DEFAULT NULL,
  p_preview text DEFAULT NULL,
  p_search_text text DEFAULT NULL,
  p_body_ref text DEFAULT NULL,
  p_attachments jsonb DEFAULT '[]',
  p_delivery text DEFAULT NULL,
  p_needs_action boolean DEFAULT false
) RETURNS boolean
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
DECLARE
  applied boolean;
  previous_conversation text;
BEGIN
  SELECT conversation_id INTO previous_conversation FROM inbox.items
  WHERE org_id = p_org_id AND source_module = p_source_module AND source_id = p_source_id AND occurred_at = p_occurred_at;

  INSERT INTO inbox.items AS i (
    id, org_id, conversation_id, occurred_at, channel, kind, source_module, source_id, source_thread_id,
    source_version, author_kind, author_id, author_name, subject, preview, search_text, body_ref, attachments,
    delivery, needs_action
  ) VALUES (
    p_id, p_org_id, p_conversation_id, p_occurred_at, p_channel, p_kind, p_source_module, p_source_id, p_source_thread_id,
    p_source_version, p_author_kind, p_author_id, p_author_name, p_subject, p_preview, p_search_text, p_body_ref,
    coalesce(p_attachments, '[]'), p_delivery, p_needs_action
  )
  ON CONFLICT (org_id, source_module, source_id, occurred_at) DO UPDATE SET
    conversation_id = excluded.conversation_id,
    channel = excluded.channel,
    kind = excluded.kind,
    source_thread_id = excluded.source_thread_id,
    source_version = excluded.source_version,
    author_kind = excluded.author_kind,
    author_id = excluded.author_id,
    author_name = excluded.author_name,
    subject = excluded.subject,
    preview = excluded.preview,
    search_text = excluded.search_text,
    body_ref = excluded.body_ref,
    attachments = excluded.attachments,
    delivery = excluded.delivery,
    needs_action = excluded.needs_action
  WHERE i.source_version < excluded.source_version
  RETURNING true INTO applied;

  IF coalesce(applied, false) THEN
    PERFORM inbox.refresh_conversation(p_org_id, p_conversation_id);
    IF previous_conversation IS NOT NULL AND previous_conversation <> p_conversation_id THEN
      PERFORM inbox.refresh_conversation(p_org_id, previous_conversation);
    END IF;
  END IF;
  RETURN coalesce(applied, false);
END
$$;

-- Drops a thread's routing once none of its items is left, and a conversation once it holds no item
-- and no thread.
CREATE FUNCTION inbox.drop_if_empty(p_org_id text, p_source_module text, p_source_thread_id text, p_conversation_id text)
  RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  DELETE FROM inbox.source_threads st
  WHERE st.org_id = p_org_id AND st.source_module = p_source_module AND st.source_thread_id = p_source_thread_id
    AND NOT EXISTS (
      SELECT 1 FROM inbox.items i
      WHERE i.org_id = p_org_id AND i.source_module = p_source_module AND i.source_thread_id = p_source_thread_id
    );
  DELETE FROM inbox.conversations c
  WHERE c.org_id = p_org_id AND c.id = p_conversation_id
    AND NOT EXISTS (SELECT 1 FROM inbox.items i WHERE i.org_id = p_org_id AND i.conversation_id = p_conversation_id)
    AND NOT EXISTS (SELECT 1 FROM inbox.source_threads st WHERE st.org_id = p_org_id AND st.conversation_id = p_conversation_id);
END
$$;

-- Removes a source record's item (deleted at the source for retention or on request). A thread left
-- with no item, and a conversation left with nothing, go with it.
CREATE FUNCTION inbox.delete_item(p_org_id text, p_source_module text, p_source_id text) RETURNS integer
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
DECLARE
  removed integer := 0;
  gone record;
BEGIN
  FOR gone IN
    DELETE FROM inbox.items
    WHERE org_id = p_org_id AND source_module = p_source_module AND source_id = p_source_id
    RETURNING conversation_id, source_thread_id
  LOOP
    removed := removed + 1;
    PERFORM inbox.refresh_conversation(p_org_id, gone.conversation_id);
    PERFORM inbox.drop_if_empty(p_org_id, p_source_module, gone.source_thread_id, gone.conversation_id);
  END LOOP;
  RETURN removed;
END
$$;

-- Removes every item of a channel thread (a chat conversation erased, an SMS or email thread deleted)
-- and the thread's routing; a conversation left with nothing goes too.
CREATE FUNCTION inbox.delete_thread(p_org_id text, p_source_module text, p_source_thread_id text) RETURNS integer
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
DECLARE
  removed integer := 0;
  touched text[];
  conversation text;
BEGIN
  SELECT array_agg(DISTINCT s.conversation_id) INTO touched FROM (
    SELECT conversation_id FROM inbox.items
    WHERE org_id = p_org_id AND source_module = p_source_module AND source_thread_id = p_source_thread_id
    UNION
    SELECT conversation_id FROM inbox.source_threads
    WHERE org_id = p_org_id AND source_module = p_source_module AND source_thread_id = p_source_thread_id
  ) s;
  DELETE FROM inbox.items
  WHERE org_id = p_org_id AND source_module = p_source_module AND source_thread_id = p_source_thread_id;
  GET DIAGNOSTICS removed = ROW_COUNT;
  DELETE FROM inbox.source_threads
  WHERE org_id = p_org_id AND source_module = p_source_module AND source_thread_id = p_source_thread_id;
  FOREACH conversation IN ARRAY coalesce(touched, '{}') LOOP
    PERFORM inbox.refresh_conversation(p_org_id, conversation);
    PERFORM inbox.drop_if_empty(p_org_id, p_source_module, p_source_thread_id, conversation);
  END LOOP;
  RETURN removed;
END
$$;

-- A channel thread's contact changed: a visitor gave a number, a caller was matched, a contact was
-- merged or deleted. p_contact_id is the contact the thread names now (null: none). Returns the
-- conversation the thread feeds afterwards, or null for a thread the inbox doesn't know.
--   * With a contact: an open or snoozed conversation that holds only that contact's threads takes the
--     contact (or is merged into the contact's open one); one shared with other threads gives this
--     thread's items to the contact's open conversation. A done, spam or trash conversation keeps its
--     items and takes the contact when nothing else in it names another.
--   * Without one: when no thread of the conversation names its contact any more, the conversation
--     goes back to the thread's identity, unless another open conversation already holds it.
CREATE FUNCTION inbox.link_contact(
  p_org_id text,
  p_source_module text,
  p_source_thread_id text,
  p_contact_id text,
  p_new_id text
) RETURNS text
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
DECLARE
  old_conversation text;
  old_status text;
  old_contact text;
  old_identity text;
  thread_identity text;
  others integer;
  target text;
BEGIN
  SELECT st.conversation_id, st.identity_key, c.status, c.contact_id, c.identity_key
    INTO old_conversation, thread_identity, old_status, old_contact, old_identity
  FROM inbox.source_threads st
  JOIN inbox.conversations c ON c.org_id = st.org_id AND c.id = st.conversation_id
  WHERE st.org_id = p_org_id AND st.source_module = p_source_module AND st.source_thread_id = p_source_thread_id
  FOR UPDATE OF c;
  IF old_conversation IS NULL THEN
    RETURN NULL;
  END IF;

  UPDATE inbox.source_threads SET contact_id = p_contact_id
  WHERE org_id = p_org_id AND source_module = p_source_module AND source_thread_id = p_source_thread_id;

  IF p_contact_id IS NULL THEN
    IF (old_contact IS NOT NULL OR old_identity IS NULL) AND thread_identity IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM inbox.source_threads
      WHERE org_id = p_org_id AND conversation_id = old_conversation AND contact_id IS NOT NULL
        AND contact_id = old_contact
    ) THEN
      UPDATE inbox.conversations c SET
        contact_id = NULL,
        identity_key = CASE
          WHEN c.status NOT IN ('open', 'snoozed') OR NOT EXISTS (
            SELECT 1 FROM inbox.conversations o
            WHERE o.org_id = p_org_id AND o.contact_id IS NULL AND o.identity_key = thread_identity
              AND o.status IN ('open', 'snoozed') AND o.id <> old_conversation
          ) THEN thread_identity
        END
      WHERE c.org_id = p_org_id AND c.id = old_conversation;
    END IF;
    RETURN old_conversation;
  END IF;

  IF old_contact IS NOT DISTINCT FROM p_contact_id THEN
    RETURN old_conversation;
  END IF;

  SELECT count(*) INTO others FROM inbox.source_threads
  WHERE org_id = p_org_id AND conversation_id = old_conversation
    AND NOT (source_module = p_source_module AND source_thread_id = p_source_thread_id)
    AND contact_id IS DISTINCT FROM p_contact_id;

  IF old_status NOT IN ('open', 'snoozed') THEN
    IF others = 0 THEN
      UPDATE inbox.conversations SET contact_id = p_contact_id, identity_key = NULL
      WHERE org_id = p_org_id AND id = old_conversation;
    END IF;
    RETURN old_conversation;
  END IF;

  SELECT id INTO target FROM inbox.conversations
  WHERE org_id = p_org_id AND contact_id = p_contact_id AND status IN ('open', 'snoozed') AND id <> old_conversation;

  IF target IS NULL THEN
    IF others = 0 THEN
      UPDATE inbox.conversations SET contact_id = p_contact_id, identity_key = NULL
      WHERE org_id = p_org_id AND id = old_conversation;
      RETURN old_conversation;
    END IF;
    INSERT INTO inbox.conversations (id, org_id, contact_id) VALUES (p_new_id, p_org_id, p_contact_id)
    RETURNING id INTO target;
  END IF;

  IF others = 0 THEN
    PERFORM inbox.merge_conversation(p_org_id, old_conversation, target);
  ELSE
    UPDATE inbox.items SET conversation_id = target
    WHERE org_id = p_org_id AND conversation_id = old_conversation
      AND source_module = p_source_module AND source_thread_id = p_source_thread_id;
    UPDATE inbox.source_threads SET conversation_id = target
    WHERE org_id = p_org_id AND source_module = p_source_module AND source_thread_id = p_source_thread_id;
    PERFORM inbox.refresh_conversation(p_org_id, old_conversation);
    PERFORM inbox.refresh_conversation(p_org_id, target);
  END IF;
  RETURN target;
END
$$;

-- Conversations with their unread flag for one person.
CREATE VIEW inbox.conversation_list WITH (security_invoker = true) AS
SELECT
  c.*,
  r.user_id,
  coalesce(r.starred, false) AS starred,
  (c.last_incoming_at IS NOT NULL AND c.last_incoming_at > coalesce(r.last_read_at, '-infinity')) AS unread
FROM inbox.conversations c
LEFT JOIN inbox.read_state r ON r.org_id = c.org_id AND r.conversation_id = c.id;
GRANT SELECT ON inbox.conversation_list TO voice_inbox, voice_inbox_platform;
