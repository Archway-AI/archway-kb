-- Optional dense retrieval for the SQLite mirror. Load the sqlite-vec
-- extension on the connection first; without it this statement fails, so
-- apply it only where sqlite-vec is present. Insert law-lane chunks only,
-- matching the lane = 'law' HNSW index in 0002_kb_optional_halfvec.sql.
-- sqlite-vec has no half-precision type, so vectors are float[1024].
CREATE VIRTUAL TABLE IF NOT EXISTS kb_law_chunks_vec USING vec0(
  chunk_rowid INTEGER PRIMARY KEY,
  embedding float[1024] distance_metric=cosine
);
