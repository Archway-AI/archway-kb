-- Optional dense retrieval for archway.kb.v1. Additive and safe to re-run.
-- Without pgvector installed on the server this file changes nothing and the
-- core schema keeps working on tsvector + pg_trgm alone.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN
    RAISE NOTICE 'pgvector is not available; skipping kb_law_chunks.embedding';
    RETURN;
  END IF;
  CREATE EXTENSION IF NOT EXISTS vector;
  -- Dynamic SQL so this block still parses where the halfvec type is absent.
  EXECUTE 'ALTER TABLE kb.kb_law_chunks ADD COLUMN IF NOT EXISTS embedding halfvec(1024)';
  -- Dense search covers the law lane only; evidence stays lexical.
  EXECUTE 'CREATE INDEX IF NOT EXISTS kb_law_chunks_embedding_hnsw ON kb.kb_law_chunks '
          'USING hnsw (embedding halfvec_cosine_ops) WHERE lane = ''law''';
END
$$;
