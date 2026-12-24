-- archway.kb.v1 SQLite mirror (3.45+): same eight tables and column names as
-- 0001_kb_core.sql. Ids are written by the caller (no uuidv7() in SQLite),
-- arrays are JSON text, FTS5 replaces tsvector and pg_trgm.
-- No row-level security here: one file holds one org. Secret and personal-path
-- scanning has no regex here either; planIngest() is the gate before writes.
-- Run PRAGMA foreign_keys = ON on every connection.
PRAGMA foreign_keys = ON;

-- A slug names a pod and carries no kind: the hub assigns `kind` when it
-- mounts the pod (see infer_pod_kind in kb_edges_pod_boundary for the default).
CREATE TABLE kb_pods (
  id          TEXT PRIMARY KEY CHECK (length(id) = 36 AND id GLOB '????????-????-7???-[89ab]???-????????????' AND replace(id, '-', '') NOT GLOB '*[^0-9a-f]*'),
  org_id      TEXT NOT NULL CHECK (length(org_id) = 36 AND org_id = lower(org_id)),
  slug        TEXT NOT NULL CHECK (length(slug) <= 64 AND slug GLOB '[a-z]*' AND slug NOT GLOB '*[^a-z0-9-]*' AND slug NOT GLOB '*-' AND slug NOT GLOB '*--*'),
  kind        TEXT NOT NULL CHECK (kind IN ('primary', 'shared', 'personal')),
  title       TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 300),
  description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 500),
  pod_group   TEXT CHECK (pod_group IS NULL OR length(trim(pod_group)) BETWEEN 1 AND 100),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (org_id, id),
  UNIQUE (org_id, slug)
) STRICT;

CREATE TABLE kb_law_documents (
  id                TEXT PRIMARY KEY CHECK (length(id) = 36 AND id GLOB '????????-????-7???-[89ab]???-????????????' AND replace(id, '-', '') NOT GLOB '*[^0-9a-f]*'),
  org_id            TEXT NOT NULL,
  pod_id            TEXT NOT NULL,
  path              TEXT NOT NULL CHECK (length(path) <= 512 AND path NOT GLOB '*[^a-z0-9._/-]*' AND path GLOB '[a-z0-9]*'
                                         AND path NOT GLOB '*/[^a-z0-9]*' AND path NOT GLOB '*/'),
  title             TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 300),
  tldr              TEXT NOT NULL DEFAULT '' CHECK (length(tldr) <= 500),
  answers           TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(answers) AND json_type(answers) = 'array' AND json_array_length(answers) <= 50),
  aliases           TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(aliases) AND json_type(aliases) = 'array' AND json_array_length(aliases) <= 50),
  type              TEXT NOT NULL CHECK (length(type) <= 64 AND type GLOB '[a-z]*' AND type NOT GLOB '*[^a-z0-9_-]*'),
  lifecycle         TEXT NOT NULL DEFAULT 'draft' CHECK (lifecycle IN ('draft', 'proposed', 'active', 'superseded', 'retired')),
  lane              TEXT NOT NULL CHECK (lane IN ('law', 'evidence')),
  authority         TEXT NOT NULL CHECK (length(trim(authority)) BETWEEN 1 AND 128),
  scope             TEXT NOT NULL DEFAULT 'company' CHECK (scope = 'company' OR ((scope GLOB 'team:[a-z0-9]*' OR scope GLOB 'personal:[a-z0-9]*')
                                         AND length(scope) <= 72 AND substr(scope, instr(scope, ':') + 1) NOT GLOB '*[^a-z0-9-]*')),
  clearance         TEXT NOT NULL DEFAULT 'general' CHECK (clearance IN ('general', 'confidential', 'restricted')),
  valid_from        TEXT,
  valid_until       TEXT,
  supersedes        TEXT,
  superseded_by     TEXT,
  governs_contracts TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(governs_contracts) AND json_type(governs_contracts) = 'array'),
  governs_symbols   TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(governs_symbols) AND json_type(governs_symbols) = 'array'),
  evidence_refs     TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(evidence_refs) AND json_type(evidence_refs) = 'array'),
  content_sha256    TEXT NOT NULL CHECK (length(content_sha256) = 64 AND content_sha256 NOT GLOB '*[^0-9a-f]*'),
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (org_id, id),
  UNIQUE (org_id, id, lane),
  FOREIGN KEY (org_id, pod_id) REFERENCES kb_pods (org_id, id),
  FOREIGN KEY (org_id, supersedes) REFERENCES kb_law_documents (org_id, id),
  FOREIGN KEY (org_id, superseded_by) REFERENCES kb_law_documents (org_id, id),
  CHECK ((lifecycle = 'superseded') = (superseded_by IS NOT NULL)),
  CHECK (supersedes <> id AND superseded_by <> id),
  CHECK (julianday(valid_until) > julianday(valid_from))
) STRICT;
CREATE UNIQUE INDEX kb_law_documents_active_path ON kb_law_documents (org_id, pod_id, lane, path) WHERE lifecycle = 'active';

CREATE TABLE kb_law_chunks (
  id           TEXT PRIMARY KEY CHECK (length(id) = 36 AND id GLOB '????????-????-7???-[89ab]???-????????????' AND replace(id, '-', '') NOT GLOB '*[^0-9a-f]*'),
  org_id       TEXT NOT NULL,
  document_id  TEXT NOT NULL,
  lane         TEXT NOT NULL CHECK (lane IN ('law', 'evidence')),
  ord          INTEGER NOT NULL CHECK (ord >= 0),
  heading_path TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(heading_path) AND json_type(heading_path) = 'array' AND json_array_length(heading_path) <= 3),
  breadcrumb   TEXT NOT NULL,
  anchor       TEXT NOT NULL DEFAULT '' CHECK (length(anchor) <= 200),
  body         TEXT NOT NULL CHECK (length(CAST(body AS BLOB)) BETWEEN 1 AND 32768),
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (document_id, ord),
  FOREIGN KEY (org_id, document_id, lane) REFERENCES kb_law_documents (org_id, id, lane) ON DELETE CASCADE ON UPDATE CASCADE,
  CHECK (breadcrumb = CASE json_array_length(heading_path)
                        WHEN 0 THEN ''
                        WHEN 1 THEN heading_path ->> 0
                        WHEN 2 THEN (heading_path ->> 0) || ' > ' || (heading_path ->> 1)
                        ELSE (heading_path ->> 0) || ' > ' || (heading_path ->> 1) || ' > ' || (heading_path ->> 2) END)
) STRICT;

CREATE VIRTUAL TABLE kb_law_chunks_fts USING fts5(breadcrumb, body, content = 'kb_law_chunks', content_rowid = 'rowid', tokenize = 'porter unicode61');
CREATE VIRTUAL TABLE kb_law_chunks_trgm USING fts5(body, content = 'kb_law_chunks', content_rowid = 'rowid', tokenize = 'trigram');
CREATE TRIGGER kb_law_chunks_ai AFTER INSERT ON kb_law_chunks BEGIN
  INSERT INTO kb_law_chunks_fts (rowid, breadcrumb, body) VALUES (new.rowid, new.breadcrumb, new.body);
  INSERT INTO kb_law_chunks_trgm (rowid, body) VALUES (new.rowid, new.body);
END;
CREATE TRIGGER kb_law_chunks_ad AFTER DELETE ON kb_law_chunks BEGIN
  INSERT INTO kb_law_chunks_fts (kb_law_chunks_fts, rowid, breadcrumb, body) VALUES ('delete', old.rowid, old.breadcrumb, old.body);
  INSERT INTO kb_law_chunks_trgm (kb_law_chunks_trgm, rowid, body) VALUES ('delete', old.rowid, old.body);
END;
CREATE TRIGGER kb_law_chunks_au AFTER UPDATE ON kb_law_chunks BEGIN
  INSERT INTO kb_law_chunks_fts (kb_law_chunks_fts, rowid, breadcrumb, body) VALUES ('delete', old.rowid, old.breadcrumb, old.body);
  INSERT INTO kb_law_chunks_trgm (kb_law_chunks_trgm, rowid, body) VALUES ('delete', old.rowid, old.body);
  INSERT INTO kb_law_chunks_fts (rowid, breadcrumb, body) VALUES (new.rowid, new.breadcrumb, new.body);
  INSERT INTO kb_law_chunks_trgm (rowid, body) VALUES (new.rowid, new.body);
END;

-- Same rule as kb.pod_link_allowed(): both URIs well formed, then same pod or
-- primary -> shared. The CHECK covers syntax; the triggers below look each
-- pod's kind up in kb_pods, inferring it for a pod that is not mounted.
CREATE TABLE kb_edges (
  id              TEXT PRIMARY KEY CHECK (length(id) = 36 AND id GLOB '????????-????-7???-[89ab]???-????????????' AND replace(id, '-', '') NOT GLOB '*[^0-9a-f]*'),
  org_id          TEXT NOT NULL,
  src_document_id TEXT NOT NULL,
  src_uri         TEXT NOT NULL CHECK (length(src_uri) <= 600 AND src_uri GLOB 'pod://[a-z]*/*' AND substr(src_uri, 7) NOT GLOB '*[^a-z0-9._/-]*'
                    AND substr(src_uri, 7) NOT GLOB '*/[^a-z0-9]*' AND src_uri NOT GLOB '*/'
                    AND (substr(src_uri, instr(substr(src_uri, 7), '/') + 7) GLOB 'law/?*' OR substr(src_uri, instr(substr(src_uri, 7), '/') + 7) GLOB 'evidence/?*')),
  dst_uri         TEXT NOT NULL CHECK (length(dst_uri) <= 600 AND dst_uri GLOB 'pod://[a-z]*/*' AND substr(dst_uri, 7) NOT GLOB '*[^a-z0-9._/-]*'
                    AND substr(dst_uri, 7) NOT GLOB '*/[^a-z0-9]*' AND dst_uri NOT GLOB '*/'
                    AND (substr(dst_uri, instr(substr(dst_uri, 7), '/') + 7) GLOB 'law/?*' OR substr(dst_uri, instr(substr(dst_uri, 7), '/') + 7) GLOB 'evidence/?*')),
  src_pod         TEXT GENERATED ALWAYS AS (substr(src_uri, 7, instr(substr(src_uri, 7), '/') - 1)) VIRTUAL,
  dst_pod         TEXT GENERATED ALWAYS AS (substr(dst_uri, 7, instr(substr(dst_uri, 7), '/') - 1)) VIRTUAL,
  kind            TEXT NOT NULL CHECK (kind IN ('cites', 'supersedes', 'governs', 'evidence', 'related')),
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (org_id, src_document_id, dst_uri, kind),
  FOREIGN KEY (org_id, src_document_id) REFERENCES kb_law_documents (org_id, id) ON DELETE CASCADE,
  CHECK (src_pod GLOB '[a-z]*' AND src_pod NOT GLOB '*[^a-z0-9-]*' AND src_pod NOT GLOB '*-' AND src_pod NOT GLOB '*--*'
     AND dst_pod GLOB '[a-z]*' AND dst_pod NOT GLOB '*[^a-z0-9-]*' AND dst_pod NOT GLOB '*-' AND dst_pod NOT GLOB '*--*'
     AND length(src_pod) <= 64 AND length(dst_pod) <= 64)
) STRICT;
-- Generated columns are not reliable in BEFORE triggers, so the pods are re-derived from the URIs.
CREATE TRIGGER kb_edges_pod_boundary_insert BEFORE INSERT ON kb_edges
WHEN (SELECT s <> d AND NOT (
  COALESCE((SELECT kind FROM kb_pods WHERE org_id = NEW.org_id AND slug = s),
           CASE WHEN s = 'archway' THEN 'primary' WHEN s = 'personal' OR s GLOB 'personal-*' THEN 'personal' ELSE 'shared' END) = 'primary'
  AND COALESCE((SELECT kind FROM kb_pods WHERE org_id = NEW.org_id AND slug = d),
           CASE WHEN d = 'archway' THEN 'primary' WHEN d = 'personal' OR d GLOB 'personal-*' THEN 'personal' ELSE 'shared' END) = 'shared')
  FROM (SELECT substr(NEW.src_uri, 7, instr(substr(NEW.src_uri, 7), '/') - 1) AS s,
               substr(NEW.dst_uri, 7, instr(substr(NEW.dst_uri, 7), '/') - 1) AS d))
BEGIN
  SELECT RAISE(ABORT, 'kb_edges_pod_boundary: link not allowed');
END;
CREATE TRIGGER kb_edges_pod_boundary_update BEFORE UPDATE ON kb_edges
WHEN (SELECT s <> d AND NOT (
  COALESCE((SELECT kind FROM kb_pods WHERE org_id = NEW.org_id AND slug = s),
           CASE WHEN s = 'archway' THEN 'primary' WHEN s = 'personal' OR s GLOB 'personal-*' THEN 'personal' ELSE 'shared' END) = 'primary'
  AND COALESCE((SELECT kind FROM kb_pods WHERE org_id = NEW.org_id AND slug = d),
           CASE WHEN d = 'archway' THEN 'primary' WHEN d = 'personal' OR d GLOB 'personal-*' THEN 'personal' ELSE 'shared' END) = 'shared')
  FROM (SELECT substr(NEW.src_uri, 7, instr(substr(NEW.src_uri, 7), '/') - 1) AS s,
               substr(NEW.dst_uri, 7, instr(substr(NEW.dst_uri, 7), '/') - 1) AS d))
BEGIN
  SELECT RAISE(ABORT, 'kb_edges_pod_boundary: link not allowed');
END;
CREATE INDEX kb_edges_dst ON kb_edges (org_id, dst_uri);

CREATE TABLE kb_ingest_quarantine (
  id             TEXT PRIMARY KEY CHECK (length(id) = 36 AND id GLOB '????????-????-7???-[89ab]???-????????????' AND replace(id, '-', '') NOT GLOB '*[^0-9a-f]*'),
  org_id         TEXT NOT NULL,
  source_uri     TEXT NOT NULL CHECK (length(source_uri) BETWEEN 1 AND 2048),
  content_sha256 TEXT NOT NULL CHECK (length(content_sha256) = 64 AND content_sha256 NOT GLOB '*[^0-9a-f]*'),
  reason         TEXT NOT NULL CHECK (reason IN ('malformed', 'oversized', 'raw_secret', 'personal_path', 'pod_boundary')),
  detail         TEXT NOT NULL CHECK (length(detail) <= 1000),
  byte_size      INTEGER NOT NULL CHECK (byte_size >= 0),
  quarantined_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (org_id, source_uri, content_sha256)
) STRICT;

CREATE TABLE kb_proposals (
  id                 TEXT PRIMARY KEY CHECK (length(id) = 36 AND id GLOB '????????-????-7???-[89ab]???-????????????' AND replace(id, '-', '') NOT GLOB '*[^0-9a-f]*'),
  org_id             TEXT NOT NULL,
  target_document_id TEXT REFERENCES kb_law_documents (id) ON DELETE SET NULL,
  proposed_by        TEXT NOT NULL CHECK (length(proposed_by) BETWEEN 1 AND 200),
  title              TEXT CHECK (length(trim(title)) BETWEEN 1 AND 300),
  proposed_markdown  TEXT NOT NULL CHECK (length(CAST(proposed_markdown AS BLOB)) BETWEEN 1 AND 262144),
  rationale          TEXT NOT NULL CHECK (length(trim(rationale)) BETWEEN 1 AND 4000),
  evidence_refs      TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(evidence_refs) AND json_type(evidence_refs) = 'array'),
  status             TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'accepted', 'declined', 'withdrawn')),
  decline_code       TEXT CHECK (decline_code IN ('missing_business_rule', 'wrong_judgment', 'wrong_tone_or_creative', 'bad_or_stale_data', 'timing_only')),
  decided_by         TEXT CHECK (length(decided_by) BETWEEN 1 AND 200),
  decided_at         TEXT,
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ((status = 'declined') = (decline_code IS NOT NULL)),
  CHECK ((status IN ('accepted', 'declined')) = (decided_by IS NOT NULL AND decided_at IS NOT NULL))
) STRICT;

CREATE TABLE kb_retrieval_events (
  id               TEXT PRIMARY KEY CHECK (length(id) = 36 AND id GLOB '????????-????-7???-[89ab]???-????????????' AND replace(id, '-', '') NOT GLOB '*[^0-9a-f]*'),
  org_id           TEXT NOT NULL,
  tool             TEXT NOT NULL CHECK (tool IN ('kb_search', 'kb_read', 'kb_context', 'debug_search')),
  principal        TEXT NOT NULL CHECK (length(principal) BETWEEN 1 AND 200),
  intent           TEXT NOT NULL CHECK (intent IN ('law', 'evidence', 'both')),
  query            TEXT NOT NULL DEFAULT '' CHECK (length(query) <= 4000),
  as_of            TEXT NOT NULL,
  result_chunk_ids TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(result_chunk_ids) AND json_type(result_chunk_ids) = 'array' AND json_array_length(result_chunk_ids) <= 100),
  latency_ms       INTEGER NOT NULL CHECK (latency_ms >= 0),
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;

CREATE TABLE kb_hydrations (
  id           TEXT PRIMARY KEY CHECK (length(id) = 36 AND id GLOB '????????-????-7???-[89ab]???-????????????' AND replace(id, '-', '') NOT GLOB '*[^0-9a-f]*'),
  org_id       TEXT NOT NULL,
  principal    TEXT NOT NULL CHECK (length(principal) BETWEEN 1 AND 200),
  task         TEXT NOT NULL CHECK (length(trim(task)) BETWEEN 1 AND 4000),
  intent       TEXT NOT NULL CHECK (intent IN ('law', 'evidence', 'both')),
  as_of        TEXT NOT NULL,
  token_budget INTEGER NOT NULL CHECK (token_budget BETWEEN 256 AND 32000),
  tokens_used  INTEGER NOT NULL CHECK (tokens_used BETWEEN 0 AND token_budget),
  chunk_ids    TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(chunk_ids) AND json_type(chunk_ids) = 'array' AND json_array_length(chunk_ids) <= 500),
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;
