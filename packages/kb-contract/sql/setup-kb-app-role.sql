-- Least-privilege roles for archway.kb.v1. Run after 0001_kb_core.sql as a
-- superuser (BYPASSRLS and ownership transfer need one). Safe to re-run.
--
-- kb_app is a NOLOGIN group role. Give each service its own login role that
-- inherits it, with the password set out of band, never in this file:
--   CREATE ROLE kb_runtime LOGIN NOSUPERUSER NOBYPASSRLS INHERIT IN ROLE kb_app;
-- Each transaction must then run SET LOCAL app.org_id = '<org uuid>'.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kb_app') THEN
    CREATE ROLE kb_app NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kb_search') THEN
    CREATE ROLE kb_search NOLOGIN;
  END IF;
END
$$;
ALTER ROLE kb_app NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;

GRANT USAGE ON SCHEMA kb TO kb_app;
GRANT EXECUTE ON FUNCTION kb.current_org_id(), kb.pod_kind(text), kb.pod_of_uri(text), kb.pod_link_allowed(text, text),
  kb.pod_link_allowed_by_kind(text, text, text, text), kb.pod_uris_valid(text[]), kb.ingest_violation(text),
  kb.edges_derive_src_uri(), kb.enforce_edge_pod_boundary() TO kb_app;

-- Pods are provisioned by the schema owner; the runtime only reads them.
GRANT SELECT ON kb.kb_pods TO kb_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON kb.kb_law_documents, kb.kb_law_chunks, kb.kb_edges TO kb_app;
GRANT SELECT, INSERT, UPDATE ON kb.kb_proposals TO kb_app;
-- Append-only: quarantine rows, retrieval events and hydrations are never rewritten.
GRANT SELECT, INSERT ON kb.kb_ingest_quarantine, kb.kb_retrieval_events, kb.kb_hydrations TO kb_app;

-- kb_search only owns kb.search_chunks(). It bypasses RLS so the planner can
-- use the GIN indexes, cannot log in, and can read ids, filter columns, tsv
-- and breadcrumb headings only: never a body, title or proposal text.
ALTER ROLE kb_search NOLOGIN NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
GRANT USAGE ON SCHEMA kb TO kb_search;
GRANT EXECUTE ON FUNCTION kb.current_org_id() TO kb_search;
GRANT SELECT (id, org_id, pod_id, type, lifecycle, lane, scope, clearance, valid_from, valid_until) ON kb.kb_law_documents TO kb_search;
GRANT SELECT (id, org_id, document_id, breadcrumb, tsv) ON kb.kb_law_chunks TO kb_search;
ALTER FUNCTION kb.search_chunks(text, text, timestamptz, text, text[], integer, uuid[], text[]) OWNER TO kb_search;
REVOKE ALL ON FUNCTION kb.search_chunks(text, text, timestamptz, text, text[], integer, uuid[], text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kb.search_chunks(text, text, timestamptz, text, text[], integer, uuid[], text[]) TO kb_app;

-- Defense in depth: the kb runtime needs no temporary objects. Every kb
-- function already pins search_path = pg_catalog, pg_temp, so pg_temp objects
-- cannot shadow its types. In a database dedicated to kb, also remove TEMP:
--   REVOKE TEMPORARY ON DATABASE <kb database> FROM PUBLIC;
-- Revoking from kb_app alone does nothing while PUBLIC holds TEMP. This script
-- does not revoke it because the database may be shared with other services.
