-- The knowledge base (design 8 `kb_docs`, `kb_chunks`, `kb_vectors`, `kb_index_state`,
-- `kb_index_outbox`; 7.6, 7.7; packages/db SCHEMA.md). Postgres is the system of record for every
-- chunk and vector, so any search index can be rebuilt from these tables without re-embedding.
--
-- Where these differ from SCHEMA.md (QUESTIONS.md Q7, Q8):
-- - `kb_chunks` also holds the chunks of FAQs and services (`kind`), which belong to their
--   `org_facts` row (`fact_id`) rather than to a document, so `doc_id` is null for them.
-- - `kb_vectors` has one row per chunk and index generation, `generation` in its key, and
--   `embedding` is null while the chunk is in the generation by keyword only (a re-embed, 7.6
--   "Generations"). A chunk belongs to a generation exactly when it has a row here for it.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE kb_docs (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs (id),
  upload_id text NOT NULL,
  title text,
  type text NOT NULL CHECK (type IN ('pdf', 'docx', 'txt', 'md')),
  file_prefix text,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'processing', 'ready', 'failed', 'deleting')),
  stage text CHECK (stage IN ('extracting', 'chunking', 'embedding', 'indexing')),
  progress int CHECK (progress BETWEEN 0 AND 100),
  attempts int NOT NULL DEFAULT 0,
  error jsonb,
  warnings jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(warnings) = 'array'),
  page_count int,
  ocr_page_count int,
  chunk_count int,
  purged_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id)
);
CREATE INDEX kb_docs_org_status ON kb_docs (org_id, status, created_at, id);
SELECT voice_track_updated_at('kb_docs');
SELECT voice_org_table('kb_docs');

CREATE TABLE kb_chunks (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs (id),
  kind text NOT NULL DEFAULT 'document' CHECK (kind IN ('document', 'faq', 'service')),
  doc_id text,
  fact_id text,
  seq int NOT NULL,
  text text NOT NULL,
  language text NOT NULL CHECK (language IN ('en', 'fr')),
  tsv tsvector GENERATED ALWAYS AS (
    to_tsvector(CASE language WHEN 'fr' THEN 'french'::regconfig ELSE 'english'::regconfig END, text)
  ) STORED,
  token_count int NOT NULL,
  page int,
  source text NOT NULL DEFAULT 'text_layer' CHECK (source IN ('text_layer', 'ocr', 'fact')),
  ocr_confidence int CHECK (ocr_confidence BETWEEN 0 AND 100),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, doc_id) REFERENCES kb_docs (org_id, id),
  FOREIGN KEY (org_id, fact_id) REFERENCES org_facts (org_id, id) ON DELETE CASCADE,
  CHECK ((kind = 'document') = (doc_id IS NOT NULL)),
  CHECK ((kind = 'document') = (fact_id IS NULL))
) WITH (autovacuum_vacuum_scale_factor = 0.02, autovacuum_analyze_scale_factor = 0.02);
CREATE INDEX kb_chunks_tsv ON kb_chunks USING gin (tsv);
CREATE INDEX kb_chunks_doc ON kb_chunks (org_id, doc_id, seq);
CREATE INDEX kb_chunks_fact ON kb_chunks (org_id, fact_id);
SELECT voice_org_table('kb_chunks');

CREATE TABLE kb_vectors (
  org_id text NOT NULL REFERENCES orgs (id),
  chunk_id text NOT NULL,
  generation int NOT NULL CHECK (generation >= 1),
  fingerprint text NOT NULL,
  embedding vector(1024),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (chunk_id, generation),
  FOREIGN KEY (org_id, chunk_id) REFERENCES kb_chunks (org_id, id) ON DELETE CASCADE
) WITH (autovacuum_vacuum_scale_factor = 0.02, autovacuum_analyze_scale_factor = 0.02);
CREATE INDEX kb_vectors_space ON kb_vectors (org_id, generation);
-- Vectors are unit length (contracts Q82), so inner product ranks as cosine does. One index for
-- every fingerprint (QUESTIONS.md Q9); searches filter by organization and generation.
CREATE INDEX kb_vectors_hnsw ON kb_vectors USING hnsw (embedding vector_ip_ops);
SELECT voice_org_table('kb_vectors');

CREATE TABLE kb_index_state (
  org_id text NOT NULL REFERENCES orgs (id),
  adapter text NOT NULL,
  generation int NOT NULL CHECK (generation >= 1),
  fingerprint text NOT NULL,
  status text NOT NULL CHECK (status IN ('building', 'active', 'retired')),
  chunk_count int NOT NULL DEFAULT 0,
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, adapter, generation)
);
SELECT voice_track_updated_at('kb_index_state');
SELECT voice_org_table('kb_index_state');

CREATE TABLE kb_index_outbox (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs (id),
  generation int NOT NULL,
  operation text NOT NULL CHECK (operation IN ('upsert', 'remove', 'drop_space')),
  chunk_id text,
  doc_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  applied_at timestamptz
);
CREATE INDEX kb_index_outbox_pending ON kb_index_outbox (created_at) WHERE applied_at IS NULL;
CREATE INDEX kb_index_outbox_org_pending ON kb_index_outbox (org_id, id) WHERE applied_at IS NULL;
SELECT voice_org_table('kb_index_outbox');
