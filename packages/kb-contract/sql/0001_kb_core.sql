-- archway.kb.v1 core schema. Stock PostgreSQL 18 only: uuidv7(), tsvector,
-- pg_trgm (contrib) and FORCE ROW LEVEL SECURITY. No third-party extension.
-- Regex literals are copied verbatim from src/patterns.ts; tests keep them equal.
-- Every function pins search_path = pg_catalog, pg_temp. Naming pg_temp last
-- stops a caller's temporary types and tables from shadowing pg_catalog names.
BEGIN;

CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public;
CREATE SCHEMA kb;
REVOKE ALL ON SCHEMA kb FROM PUBLIC;

-- Tenant of the current transaction. Unset, blank or malformed app.org_id
-- yields NULL, and NULL matches no row: fail closed.
CREATE FUNCTION kb.current_org_id() RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE WHEN s ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN s::pg_catalog.uuid END
  FROM (SELECT NULLIF(btrim(current_setting('app.org_id', true)), '') AS s) AS setting
$$;

-- Default kind for a pod with no kb_pods row; same as inferPodKind().
CREATE FUNCTION kb.pod_kind(slug text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE WHEN slug = 'archway' THEN 'primary' WHEN slug = 'personal' OR slug LIKE 'personal-%' THEN 'personal' ELSE 'shared' END
$$;

-- The pod slug of a well-formed pod:// URI, else NULL; same grammar as parsePodUri().
CREATE FUNCTION kb.pod_of_uri(uri text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE WHEN length(uri) <= 600 THEN (regexp_match(uri, '^pod://([a-z][a-z0-9]*(-[a-z0-9]+)*)/(law|evidence)/([a-z0-9][a-z0-9._-]*(/[a-z0-9][a-z0-9._-]*)*)$'))[1] END
$$;

-- Same rule as podLinkAllowed(): same pod, or primary -> shared. Never NULL,
-- because a CHECK or an IF passes or skips on NULL.
CREATE FUNCTION kb.pod_link_allowed_by_kind(src_pod text, src_kind text, dst_pod text, dst_kind text) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $$
  SELECT COALESCE(src_pod = dst_pod OR (src_kind = 'primary' AND dst_kind = 'shared'), false)
$$;

-- checkPodLink() without registered kinds: both URIs well formed, kinds inferred from the slugs.
CREATE FUNCTION kb.pod_link_allowed(src text, dst text) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $$
  SELECT COALESCE(s IS NOT NULL AND d IS NOT NULL AND kb.pod_link_allowed_by_kind(s, kb.pod_kind(s), d, kb.pod_kind(d)), false)
  FROM (SELECT kb.pod_of_uri(src) AS s, kb.pod_of_uri(dst) AS d) AS m
$$;

CREATE FUNCTION kb.pod_uris_valid(uris text[]) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $$
  SELECT COALESCE(bool_and(kb.pod_of_uri(u) IS NOT NULL), true) FROM unnest(uris) AS u
$$;

-- Same verdict as ingestViolation(): 'raw_secret', 'personal_path' or NULL.
CREATE FUNCTION kb.ingest_violation(body text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE
    WHEN body ~ '-----BEGIN ([A-Z]+ )*PRIVATE KEY-----'
      OR body ~ '(^|[^A-Za-z0-9_])(gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{60,})'
      OR body ~ '(^|[^A-Za-z0-9_])(AKIA|ASIA)[A-Z0-9]{16}'
      OR body ~ '(^|[^A-Za-z0-9_])xox[abprs]-[A-Za-z0-9-]{10,}'
      OR body ~ '(^|[^A-Za-z0-9_])[rs]k_live_[A-Za-z0-9]{16,}'
      OR body ~ '(^|[^A-Za-z0-9_])sk-[A-Za-z0-9_-]{20,}'
      OR body ~ '(^|[^A-Za-z0-9_])eyJ[A-Za-z0-9_-]{10,}[.]eyJ[A-Za-z0-9_-]{10,}[.][A-Za-z0-9_-]{10,}'
      OR body ~ '[a-z][a-z0-9+.-]*://[^/:@ \t\r\n]+:[^/@ \t\r\n]+@'
      THEN 'raw_secret'
    WHEN body ~ '(^|[^A-Za-z0-9_.-])/Users/[^/ \t\r\n]+'
      OR body ~ '(^|[^A-Za-z0-9_.-])/home/[^/ \t\r\n]+'
      OR body ~ '[A-Za-z]:\\Users\\'
      OR body ~ '(^|[ \t\r\n])~/'
      THEN 'personal_path'
  END
$$;

CREATE TABLE kb.kb_pods (
  id          uuid PRIMARY KEY DEFAULT uuidv7() CHECK (uuid_extract_version(id) = 7),
  org_id      uuid NOT NULL DEFAULT kb.current_org_id(),
  slug        text NOT NULL CHECK (length(slug) <= 64 AND slug ~ '^[a-z][a-z0-9]*(-[a-z0-9]+)*$'),
  -- Stored, not derived: a pod's slug never decides what it may link to.
  kind        text NOT NULL DEFAULT 'shared' CHECK (kind IN ('primary', 'shared', 'personal')),
  title       text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 300),
  description text NOT NULL DEFAULT '' CHECK (length(description) <= 500),
  pod_group   text CHECK (pod_group IS NULL OR length(btrim(pod_group)) BETWEEN 1 AND 100),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE (org_id, slug)
);

CREATE TABLE kb.kb_law_documents (
  id                uuid PRIMARY KEY DEFAULT uuidv7() CHECK (uuid_extract_version(id) = 7),
  org_id            uuid NOT NULL DEFAULT kb.current_org_id(),
  pod_id            uuid NOT NULL,
  path              text NOT NULL CHECK (length(path) <= 512 AND path ~ '^[a-z0-9][a-z0-9._-]*(/[a-z0-9][a-z0-9._-]*)*$'),
  title             text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 300),
  tldr              text NOT NULL DEFAULT '' CHECK (length(tldr) <= 500),
  answers           text[] NOT NULL DEFAULT '{}' CHECK (cardinality(answers) <= 50),
  aliases           text[] NOT NULL DEFAULT '{}' CHECK (cardinality(aliases) <= 50),
  type              text NOT NULL CHECK (type ~ '^[a-z][a-z0-9_-]{0,63}$'),
  lifecycle         text NOT NULL DEFAULT 'draft'
                    CHECK (lifecycle IN ('draft', 'proposed', 'active', 'superseded', 'retired')),
  lane              text NOT NULL CHECK (lane IN ('law', 'evidence')),
  authority         text NOT NULL CHECK (length(btrim(authority)) BETWEEN 1 AND 128),
  scope             text NOT NULL DEFAULT 'company'
                    CHECK (scope ~ '^(company|team:[a-z0-9][a-z0-9-]{0,62}|personal:[a-z0-9][a-z0-9-]{0,62})$'),
  clearance         text NOT NULL DEFAULT 'general' CHECK (clearance IN ('general', 'confidential', 'restricted')),
  valid_from        timestamptz,
  valid_until       timestamptz,
  supersedes        uuid,
  superseded_by     uuid,
  governs_contracts text[] NOT NULL DEFAULT '{}' CHECK (cardinality(governs_contracts) <= 100),
  governs_symbols   text[] NOT NULL DEFAULT '{}' CHECK (cardinality(governs_symbols) <= 100),
  evidence_refs     text[] NOT NULL DEFAULT '{}' CHECK (cardinality(evidence_refs) <= 100 AND kb.pod_uris_valid(evidence_refs)),
  content_sha256    text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE (org_id, id, lane),
  FOREIGN KEY (org_id, pod_id) REFERENCES kb.kb_pods (org_id, id),
  FOREIGN KEY (org_id, supersedes) REFERENCES kb.kb_law_documents (org_id, id),
  FOREIGN KEY (org_id, superseded_by) REFERENCES kb.kb_law_documents (org_id, id),
  CHECK ((lifecycle = 'superseded') = (superseded_by IS NOT NULL)),
  CHECK (supersedes <> id AND superseded_by <> id),
  CHECK (valid_until > valid_from),
  CHECK (kb.ingest_violation(concat_ws(E'\n', title, tldr, array_to_string(answers, E'\n'), array_to_string(aliases, E'\n'))) IS NULL)
);
-- One active document per path; superseded and retired versions keep theirs.
CREATE UNIQUE INDEX kb_law_documents_active_path ON kb.kb_law_documents (org_id, pod_id, lane, path) WHERE lifecycle = 'active';

-- One row per H1 > H2 > H3 section. lane is copied from the parent through
-- the composite foreign key so the optional dense index can filter on it.
CREATE TABLE kb.kb_law_chunks (
  id           uuid PRIMARY KEY DEFAULT uuidv7() CHECK (uuid_extract_version(id) = 7),
  org_id       uuid NOT NULL DEFAULT kb.current_org_id(),
  document_id  uuid NOT NULL,
  lane         text NOT NULL CHECK (lane IN ('law', 'evidence')),
  ord          integer NOT NULL CHECK (ord >= 0),
  heading_path text[] NOT NULL DEFAULT '{}' CHECK (cardinality(heading_path) <= 3),
  breadcrumb   text NOT NULL,
  anchor       text NOT NULL DEFAULT '' CHECK (length(anchor) <= 200),
  body         text NOT NULL CHECK (octet_length(body) BETWEEN 1 AND 32768),
  tsv          tsvector GENERATED ALWAYS AS
                 (setweight(to_tsvector('english', breadcrumb), 'A') || setweight(to_tsvector('english', body), 'B')) STORED,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, ord),
  FOREIGN KEY (org_id, document_id, lane) REFERENCES kb.kb_law_documents (org_id, id, lane)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CHECK (breadcrumb = array_to_string(heading_path, ' > ')),
  CHECK (kb.ingest_violation(breadcrumb || E'\n' || body) IS NULL)
);
CREATE INDEX kb_law_chunks_tsv ON kb.kb_law_chunks USING gin (tsv);
-- Lexical ranking runs on tsv; fuzzy (typo-tolerant) matching runs on the
-- short breadcrumb, where trigram similarity stays cheap.
CREATE INDEX kb_law_chunks_trgm ON kb.kb_law_chunks USING gin (breadcrumb public.gin_trgm_ops);

CREATE TABLE kb.kb_edges (
  id              uuid PRIMARY KEY DEFAULT uuidv7() CHECK (uuid_extract_version(id) = 7),
  org_id          uuid NOT NULL DEFAULT kb.current_org_id(),
  src_document_id uuid NOT NULL,
  src_uri         text NOT NULL,
  dst_uri         text NOT NULL,
  kind            text NOT NULL CHECK (kind IN ('cites', 'supersedes', 'governs', 'evidence', 'related')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, src_document_id, dst_uri, kind),
  FOREIGN KEY (org_id, src_document_id) REFERENCES kb.kb_law_documents (org_id, id) ON DELETE CASCADE,
  CONSTRAINT kb_edges_pod_uris CHECK (kb.pod_uris_valid(ARRAY[src_uri, dst_uri]))
);
CREATE INDEX kb_edges_dst ON kb.kb_edges (org_id, dst_uri);

-- src_uri is derived from the source document, never trusted from the writer,
-- so a shared pod's document cannot pose as the primary pod to cross the boundary.
CREATE FUNCTION kb.edges_derive_src_uri() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  NEW.src_uri := (
    SELECT 'pod://' || p.slug || '/' || d.lane || '/' || d.path
    FROM kb.kb_law_documents d JOIN kb.kb_pods p ON p.org_id = d.org_id AND p.id = d.pod_id
    WHERE d.org_id = NEW.org_id AND d.id = NEW.src_document_id);
  RETURN NEW;
END
$$;
CREATE TRIGGER kb_edges_derive_src_uri BEFORE INSERT OR UPDATE ON kb.kb_edges
  FOR EACH ROW EXECUTE FUNCTION kb.edges_derive_src_uri();

-- Fires after kb_edges_derive_src_uri (same-event triggers run in name
-- order). Kinds come from the org's kb_pods rows; an unregistered pod gets
-- kb.pod_kind(). A CHECK cannot read kb_pods, so this is a trigger.
CREATE FUNCTION kb.enforce_edge_pod_boundary() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  src_pod pg_catalog.text := kb.pod_of_uri(NEW.src_uri);
  dst_pod pg_catalog.text := kb.pod_of_uri(NEW.dst_uri);
  src_kind pg_catalog.text := COALESCE((SELECT p.kind FROM kb.kb_pods p WHERE p.org_id = NEW.org_id AND p.slug = src_pod), kb.pod_kind(src_pod));
  dst_kind pg_catalog.text := COALESCE((SELECT p.kind FROM kb.kb_pods p WHERE p.org_id = NEW.org_id AND p.slug = dst_pod), kb.pod_kind(dst_pod));
BEGIN
  IF src_pod IS NULL OR dst_pod IS NULL THEN
    RAISE EXCEPTION 'pod_boundary: edge URIs must be pod:// URIs' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT kb.pod_link_allowed_by_kind(src_pod, src_kind, dst_pod, dst_kind) THEN
    RAISE EXCEPTION 'pod_boundary: link from % (%) to % (%) is not allowed', src_pod, src_kind, dst_pod, dst_kind
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER kb_edges_pod_boundary BEFORE INSERT OR UPDATE ON kb.kb_edges
  FOR EACH ROW EXECUTE FUNCTION kb.enforce_edge_pod_boundary();

-- One-strike dead letter. It stores a hash, never the payload, and has no
-- retry columns: a quarantined (source_uri, content_sha256) is terminal.
CREATE TABLE kb.kb_ingest_quarantine (
  id             uuid PRIMARY KEY DEFAULT uuidv7() CHECK (uuid_extract_version(id) = 7),
  org_id         uuid NOT NULL DEFAULT kb.current_org_id(),
  source_uri     text NOT NULL CHECK (length(source_uri) BETWEEN 1 AND 2048),
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  reason         text NOT NULL CHECK (reason IN ('malformed', 'oversized', 'raw_secret', 'personal_path', 'pod_boundary')),
  detail         text NOT NULL CHECK (length(detail) <= 1000 AND kb.ingest_violation(detail) IS NULL),
  byte_size      integer NOT NULL CHECK (byte_size >= 0),
  quarantined_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, source_uri, content_sha256)
);

CREATE TABLE kb.kb_proposals (
  id                 uuid PRIMARY KEY DEFAULT uuidv7() CHECK (uuid_extract_version(id) = 7),
  org_id             uuid NOT NULL DEFAULT kb.current_org_id(),
  target_document_id uuid,
  proposed_by        text NOT NULL CHECK (length(proposed_by) BETWEEN 1 AND 200),
  title              text CHECK (length(btrim(title)) BETWEEN 1 AND 300),
  proposed_markdown  text NOT NULL CHECK (octet_length(proposed_markdown) BETWEEN 1 AND 262144),
  rationale          text NOT NULL CHECK (length(btrim(rationale)) BETWEEN 1 AND 4000),
  evidence_refs      text[] NOT NULL DEFAULT '{}' CHECK (cardinality(evidence_refs) <= 100 AND kb.pod_uris_valid(evidence_refs)),
  status             text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'accepted', 'declined', 'withdrawn')),
  decline_code       text CHECK (decline_code IN
                       ('missing_business_rule', 'wrong_judgment', 'wrong_tone_or_creative', 'bad_or_stale_data', 'timing_only')),
  decided_by         text CHECK (length(decided_by) BETWEEN 1 AND 200),
  decided_at         timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, target_document_id) REFERENCES kb.kb_law_documents (org_id, id) ON DELETE SET NULL (target_document_id),
  CHECK ((status = 'declined') = (decline_code IS NOT NULL)),
  CHECK ((status IN ('accepted', 'declined')) = (decided_by IS NOT NULL AND decided_at IS NOT NULL)),
  CHECK (kb.ingest_violation(concat_ws(E'\n', title, proposed_markdown, rationale)) IS NULL)
);
CREATE INDEX kb_proposals_status ON kb.kb_proposals (org_id, status, created_at);

CREATE TABLE kb.kb_retrieval_events (
  id               uuid PRIMARY KEY DEFAULT uuidv7() CHECK (uuid_extract_version(id) = 7),
  org_id           uuid NOT NULL DEFAULT kb.current_org_id(),
  tool             text NOT NULL CHECK (tool IN ('kb_search', 'kb_read', 'kb_context', 'debug_search')),
  principal        text NOT NULL CHECK (length(principal) BETWEEN 1 AND 200),
  intent           text NOT NULL CHECK (intent IN ('law', 'evidence', 'both')),
  query            text NOT NULL DEFAULT '' CHECK (length(query) <= 4000),
  as_of            timestamptz NOT NULL,
  result_chunk_ids uuid[] NOT NULL DEFAULT '{}' CHECK (cardinality(result_chunk_ids) <= 100),
  latency_ms       integer NOT NULL CHECK (latency_ms >= 0),
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE kb.kb_hydrations (
  id           uuid PRIMARY KEY DEFAULT uuidv7() CHECK (uuid_extract_version(id) = 7),
  org_id       uuid NOT NULL DEFAULT kb.current_org_id(),
  principal    text NOT NULL CHECK (length(principal) BETWEEN 1 AND 200),
  task         text NOT NULL CHECK (length(btrim(task)) BETWEEN 1 AND 4000),
  intent       text NOT NULL CHECK (intent IN ('law', 'evidence', 'both')),
  as_of        timestamptz NOT NULL,
  token_budget integer NOT NULL CHECK (token_budget BETWEEN 256 AND 32000),
  tokens_used  integer NOT NULL CHECK (tokens_used BETWEEN 0 AND token_budget),
  chunk_ids    uuid[] NOT NULL DEFAULT '{}' CHECK (cardinality(chunk_ids) <= 500),
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- Canonical hybrid retrieval: ts_rank_cd over tsv and trigram over breadcrumb,
-- fused by reciprocal rank (k = 60). Under RLS the planner cannot use GIN
-- indexes for the non-LEAKPROOF @@ and <% operators, so this runs as SECURITY
-- DEFINER under kb_search (setup-kb-app-role.sql): BYPASSRLS, NOLOGIN, and
-- column grants that exclude every text body. Tenancy is enforced here by the
-- same kb.current_org_id(); unset app.org_id returns nothing. It returns ids
-- and ranks only; callers read text through RLS. pod_ids and doc_types narrow
-- before ranking, so a filter is never starved by the top 50; NULL skips one.
CREATE FUNCTION kb.search_chunks(query text, intent text DEFAULT 'law', as_of timestamptz DEFAULT now(),
  max_clearance text DEFAULT 'general', scopes text[] DEFAULT ARRAY['company'], max_results integer DEFAULT 10,
  pod_ids uuid[] DEFAULT NULL, doc_types text[] DEFAULT NULL)
RETURNS TABLE (chunk_id uuid, document_id uuid, bm25_rank bigint, trigram_rank bigint, rrf numeric)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET pg_trgm.word_similarity_threshold = 0.4
-- A generic plan cannot see the query text and falls back to sequential scans.
SET plan_cache_mode = force_custom_plan AS $$
  WITH org AS (SELECT kb.current_org_id() AS id),
  visible AS (
    SELECT d.id FROM kb.kb_law_documents d, org
    WHERE d.org_id = org.id AND d.lifecycle = 'active' AND (intent = 'both' OR d.lane = intent)
      AND array_position(ARRAY['general', 'confidential', 'restricted'], d.clearance)
          <= array_position(ARRAY['general', 'confidential', 'restricted'], max_clearance)
      AND d.scope = ANY (scopes)
      AND (pod_ids IS NULL OR d.pod_id = ANY (pod_ids)) AND (doc_types IS NULL OR d.type = ANY (doc_types))
      AND (d.valid_from IS NULL OR d.valid_from <= as_of) AND (d.valid_until IS NULL OR d.valid_until > as_of)),
  bm25 AS (
    SELECT c.id, c.document_id, row_number() OVER (ORDER BY ts_rank_cd(c.tsv, websearch_to_tsquery('english', query)) DESC, c.id) AS r
    FROM kb.kb_law_chunks c, org
    WHERE c.org_id = org.id AND c.tsv @@ websearch_to_tsquery('english', query) AND c.document_id IN (SELECT id FROM visible)
    ORDER BY r LIMIT 50),
  trigram AS (
    SELECT c.id, c.document_id, row_number() OVER (ORDER BY public.word_similarity(query, c.breadcrumb) DESC, c.id) AS r
    FROM kb.kb_law_chunks c, org
    WHERE c.org_id = org.id AND query OPERATOR(public.<%) c.breadcrumb AND c.document_id IN (SELECT id FROM visible)
    ORDER BY r LIMIT 50)
  SELECT id, min(document_id::pg_catalog.text)::pg_catalog.uuid, min(r) FILTER (WHERE arm = 'bm25'), min(r) FILTER (WHERE arm = 'trigram'),
         round(sum(1.0 / (60 + r)), 6) AS rrf
  FROM (SELECT 'bm25' AS arm, * FROM bm25 UNION ALL SELECT 'trigram', * FROM trigram) AS ranked
  GROUP BY id ORDER BY rrf DESC, id LIMIT least(max_results, 50)
$$;

-- Every tenant table: RLS on, forced for the owner too, one policy keyed on
-- app.org_id for reads and writes, and nothing granted to PUBLIC.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['kb_pods', 'kb_law_documents', 'kb_law_chunks', 'kb_edges',
                           'kb_ingest_quarantine', 'kb_proposals', 'kb_retrieval_events', 'kb_hydrations'] LOOP
    EXECUTE format('ALTER TABLE kb.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE kb.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON kb.%I FROM PUBLIC', t);
    EXECUTE format('CREATE POLICY %I ON kb.%I USING (org_id = (SELECT kb.current_org_id())) '
                   'WITH CHECK (org_id = (SELECT kb.current_org_id()))', t || '_tenant', t);
  END LOOP;
END
$$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA kb FROM PUBLIC;

COMMIT;
