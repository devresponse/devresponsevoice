-- knowledge: what the agent knows: facts, documents, chunks and vectors, and the questions it
-- couldn't answer (db/README.md, "knowledge"). Worker roles: parser (documents) and runner.
--
-- Links out of this module: org_id into core.orgs; upload_id into core.uploads. The conversation a
-- question came from is source_module and source_id.
--
-- Events (knowledge.outbox): knowledge.doc.updated.v1, knowledge.question.unanswered.v1.

SELECT voice.create_module('knowledge');

CREATE TABLE knowledge.facts (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  kind text NOT NULL CHECK (kind IN ('faq', 'service', 'hours', 'policy', 'other')),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id)
);
CREATE INDEX facts_org_kind ON knowledge.facts (org_id, kind);
SELECT voice.track_updated_at('knowledge.facts');
SELECT voice.org_table('knowledge.facts');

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
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, upload_id) REFERENCES core.uploads (org_id, id)
);
CREATE INDEX docs_org_status ON knowledge.docs (org_id, status, created_at, id);
SELECT voice.track_updated_at('knowledge.docs');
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

-- Chunk changes waiting to reach the search index (a work queue inside this module, not events).
CREATE TABLE knowledge.index_queue (
  id bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  adapter text NOT NULL,
  generation integer NOT NULL,
  operation text NOT NULL CHECK (operation IN ('upsert', 'delete', 'delete_doc')),
  chunk_id text,
  doc_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  applied_at timestamptz
);
CREATE INDEX index_queue_pending ON knowledge.index_queue (adapter, id) WHERE applied_at IS NULL;
SELECT voice.org_table('knowledge.index_queue');

CREATE TABLE knowledge.drift_state (
  org_id text PRIMARY KEY REFERENCES core.orgs (id),
  run_id text NOT NULL,
  finished_at timestamptz NOT NULL
);
SELECT voice.org_table('knowledge.drift_state');

CREATE TABLE knowledge.unanswered_questions (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  source_module text NOT NULL,
  source_id text NOT NULL,
  question text NOT NULL,
  answered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id)
);
CREATE INDEX unanswered_questions_open ON knowledge.unanswered_questions (org_id, created_at DESC) WHERE answered_at IS NULL;
CREATE INDEX unanswered_questions_source ON knowledge.unanswered_questions (org_id, source_module, source_id);
SELECT voice.org_table('knowledge.unanswered_questions');
