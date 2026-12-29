-- knowledge: what the agent knows: facts, documents, chunks and vectors, and the questions it
-- couldn't answer (db/README.md, "knowledge"). Worker roles: parser (documents) and runner.
--
-- Links out of this module: org_id into core.orgs. upload_id names the core.uploads row by id, with no
-- foreign key: deleting a document releases its upload, and core deletes the released row. The conversation a
-- question came from is source_module and source_id.
--
-- Events (knowledge.outbox): knowledge.doc.updated.v1, knowledge.question.unanswered.v1, and the public
-- events it emits through the event sink as knowledge.<public type>.v1 (knowledge_document.*,
-- search_index.progress).
-- Consumes: appointments.service.created.v1, appointments.service.updated.v1,
-- appointments.service.deleted.v1 (a searchable copy of each service as a fact of kind 'service', in
-- version order, none for an organization deleted), and
-- calls.call.deleted.v1 (the call's unanswered questions go with it).

SELECT voice.create_module('knowledge');

CREATE TABLE knowledge.facts (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  kind text NOT NULL CHECK (kind IN ('faq', 'service', 'hours', 'closure', 'policy', 'other')),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id)
);
-- One weekly-hours row per organization (PUT /v1/hours upserts on it).
CREATE UNIQUE INDEX facts_one_hours ON knowledge.facts (org_id) WHERE kind = 'hours';
-- Lists read one kind, in the order the organization added them.
CREATE INDEX facts_kind_order ON knowledge.facts (org_id, kind, created_at, id);
SELECT voice.track_updated_at('knowledge.facts');
SELECT voice.org_table('knowledge.facts');

-- The newest appointments.service.*.v1 applied to each service's searchable copy (its aggregate
-- version), kept after the service's deletion: an event applied late (an older version, or one after
-- the deletion) changes nothing (consumers.ts, applyServiceEvent).
CREATE TABLE knowledge.service_versions (
  org_id text NOT NULL REFERENCES core.orgs (id),
  service_id text NOT NULL,
  source_version bigint NOT NULL CHECK (source_version >= 1),
  applied_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, service_id)
);
SELECT voice.org_table('knowledge.service_versions');

CREATE TABLE knowledge.docs (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  upload_id text NOT NULL,
  title text,
  type text NOT NULL CHECK (type IN ('pdf', 'docx', 'txt', 'md')),
  file_prefix text,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'processing', 'ready', 'failed', 'deleting')),
  stage text CHECK (stage IN ('extracting', 'chunking', 'embedding', 'indexing')),
  progress integer CHECK (progress BETWEEN 0 AND 100),
  progress_event_at timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  parse_kills integer NOT NULL DEFAULT 0 CHECK (parse_kills >= 0),
  error jsonb,
  warnings jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(warnings) = 'array'),
  page_count integer,
  ocr_page_count integer,
  chunk_count integer,
  purged_at timestamptz,
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id)
);
CREATE INDEX docs_org_status ON knowledge.docs (org_id, status, created_at, id);
-- The queued_document dead man's switch: the wait of the oldest queued document, from its updated_at.
CREATE INDEX docs_queued ON knowledge.docs (updated_at) WHERE status = 'queued';
SELECT voice.track_updated_at('knowledge.docs');
SELECT voice.track_version('knowledge.docs');
SELECT voice.org_table('knowledge.docs');

CREATE TABLE knowledge.chunks (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  kind text NOT NULL DEFAULT 'document' CHECK (kind IN ('document', 'faq', 'service')),
  doc_id text,
  fact_id text,
  seq integer NOT NULL,
  text text NOT NULL,
  language text NOT NULL CHECK (language IN ('en', 'fr')),
  tsv tsvector GENERATED ALWAYS AS (
    to_tsvector(CASE language WHEN 'fr' THEN 'french'::regconfig ELSE 'english'::regconfig END, text)
  ) STORED,
  token_count integer NOT NULL,
  page integer,
  source text NOT NULL DEFAULT 'text_layer' CHECK (source IN ('text_layer', 'ocr', 'fact')),
  ocr_confidence integer CHECK (ocr_confidence BETWEEN 0 AND 100),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, doc_id) REFERENCES knowledge.docs (org_id, id),
  FOREIGN KEY (org_id, fact_id) REFERENCES knowledge.facts (org_id, id) ON DELETE CASCADE,
  CHECK ((kind = 'document') = (doc_id IS NOT NULL)),
  CHECK ((kind = 'document') = (fact_id IS NULL))
) WITH (autovacuum_vacuum_scale_factor = 0.02, autovacuum_analyze_scale_factor = 0.02);
CREATE INDEX chunks_tsv ON knowledge.chunks USING gin (tsv);
CREATE INDEX chunks_doc ON knowledge.chunks (org_id, doc_id, seq);
CREATE INDEX chunks_fact ON knowledge.chunks (org_id, fact_id);
SELECT voice.org_table('knowledge.chunks');

CREATE TABLE knowledge.vectors (
  org_id text NOT NULL REFERENCES core.orgs (id),
  chunk_id text NOT NULL,
  generation integer NOT NULL CHECK (generation >= 1),
  fingerprint text NOT NULL,
  embedding vector(1024),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (chunk_id, generation),
  FOREIGN KEY (org_id, chunk_id) REFERENCES knowledge.chunks (org_id, id) ON DELETE CASCADE
) WITH (autovacuum_vacuum_scale_factor = 0.02, autovacuum_analyze_scale_factor = 0.02);
CREATE INDEX vectors_space ON knowledge.vectors (org_id, generation);
CREATE INDEX vectors_hnsw ON knowledge.vectors USING hnsw (embedding vector_ip_ops);
SELECT voice.org_table('knowledge.vectors');

CREATE TABLE knowledge.index_state (
  org_id text NOT NULL REFERENCES core.orgs (id),
  adapter text NOT NULL,
  generation integer NOT NULL CHECK (generation >= 1),
  fingerprint text NOT NULL,
  status text NOT NULL CHECK (status IN ('building', 'active', 'retired')),
  chunk_count integer NOT NULL DEFAULT 0,
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, adapter, generation)
);
CREATE UNIQUE INDEX index_state_one_active ON knowledge.index_state (org_id, adapter) WHERE status = 'active';
SELECT voice.track_updated_at('knowledge.index_state');
SELECT voice.org_table('knowledge.index_state');

-- Chunk changes waiting to reach an external search index (a work queue inside this module, not
-- events), one row per external space (adapter and generation): upsert a chunk, delete a chunk
-- (chunk_id), delete a document's or a FAQ's or service's chunks (delete_doc, doc_id), or drop the
-- space (drop_space, before a rebuild or after a retirement).
CREATE TABLE knowledge.index_queue (
  id bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  adapter text NOT NULL,
  generation integer NOT NULL,
  operation text NOT NULL CHECK (operation IN ('upsert', 'delete', 'delete_doc', 'drop_space')),
  chunk_id text,
  doc_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  applied_at timestamptz
);
CREATE INDEX index_queue_pending ON knowledge.index_queue (org_id, adapter, id) WHERE applied_at IS NULL;
-- The search_outbox dead man's switch: the age of the oldest row not applied.
CREATE INDEX index_queue_pending_age ON knowledge.index_queue (created_at) WHERE applied_at IS NULL;
SELECT voice.org_table('knowledge.index_queue');

CREATE TABLE knowledge.drift_state (
  org_id text PRIMARY KEY REFERENCES core.orgs (id),
  run_id text NOT NULL,
  finished_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX drift_state_run ON knowledge.drift_state (run_id);
SELECT voice.org_table('knowledge.drift_state');

CREATE TABLE knowledge.unanswered_questions (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  source_module text NOT NULL,
  source_id text NOT NULL,
  question text NOT NULL CHECK (length(question) BETWEEN 1 AND 500),
  answered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id)
);
CREATE INDEX unanswered_questions_open ON knowledge.unanswered_questions (org_id, created_at DESC) WHERE answered_at IS NULL;
CREATE INDEX unanswered_questions_order ON knowledge.unanswered_questions (org_id, created_at, id);
CREATE INDEX unanswered_questions_source ON knowledge.unanswered_questions (org_id, source_module, source_id);
SELECT voice.org_table('knowledge.unanswered_questions');
