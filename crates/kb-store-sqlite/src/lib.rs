#![deny(unsafe_code)]
//! SQLite store for archway.kb.v1: the contract's eight tables applied
//! verbatim, FTS5 BM25 + trigram + optional sqlite-vec dense retrieval.

pub mod api;
pub mod embed_http;
pub mod ingest;
pub mod lens;
pub mod query;
pub mod search;
pub mod source;
pub mod telemetry;
mod vec_ext;

use api::{KbError, KbResult};
use rusqlite::{Connection, OpenFlags};
use std::path::Path;

pub const CORE_SQL: &str = include_str!("../../../packages/kb-contract/sql/sqlite_kb_core.sql");
pub const VEC_SQL: &str =
    include_str!("../../../packages/kb-contract/sql/sqlite_kb_optional_vec0.sql");

/// The eight contract tables. FTS5 shadow tables and the vec0 index are indexes over these.
pub const TABLES: [&str; 8] = [
    "kb_pods",
    "kb_law_documents",
    "kb_law_chunks",
    "kb_edges",
    "kb_ingest_quarantine",
    "kb_proposals",
    "kb_retrieval_events",
    "kb_hydrations",
];

/// The text of `CORE_SQL` from `start` through the end of `end`.
fn core_sql_between(start: &str, end: &str) -> &'static str {
    let from = CORE_SQL
        .find(start)
        .expect("CORE_SQL holds the start marker");
    let len = CORE_SQL[from..]
        .find(end)
        .expect("CORE_SQL holds the end marker")
        + end.len();
    &CORE_SQL[from..from + len]
}

/// Upgrade an index created before pods carried hub-assigned metadata: `kind`
/// was generated from the slug (`archway`/`client`/`personal`) and the edge
/// boundary was a slug CHECK. Both tables are rebuilt in place, so documents,
/// proposals and history survive. The next `index` writes the hub's metadata.
fn migrate_neutral_pods(conn: &Connection) -> KbResult<()> {
    let current: bool = conn.query_row(
        "SELECT count(*) FROM pragma_table_info('kb_pods') WHERE name = 'description'",
        [],
        |r| r.get::<_, i64>(0),
    )? > 0;
    if current {
        return Ok(());
    }
    let pods = core_sql_between("CREATE TABLE kb_pods (", ") STRICT;");
    let edges = core_sql_between(
        "CREATE TABLE kb_edges (",
        "CREATE INDEX kb_edges_dst ON kb_edges (org_id, dst_uri);",
    );
    // With foreign keys off and legacy renames, kb_law_documents keeps
    // referencing `kb_pods` by name while the old table moves aside.
    conn.execute_batch("PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON;")?;
    let moved = conn.execute_batch(&format!(
        "BEGIN;
         ALTER TABLE kb_pods RENAME TO kb_pods_legacy;
         ALTER TABLE kb_edges RENAME TO kb_edges_legacy;
         DROP INDEX kb_edges_dst;
         {pods}
         INSERT INTO kb_pods (id, org_id, slug, kind, title, created_at)
           SELECT id, org_id, slug, CASE kind WHEN 'archway' THEN 'primary' WHEN 'client' THEN 'shared' ELSE 'personal' END,
                  title, created_at FROM kb_pods_legacy;
         {edges}
         INSERT INTO kb_edges (id, org_id, src_document_id, src_uri, dst_uri, kind, created_at)
           SELECT id, org_id, src_document_id, src_uri, dst_uri, kind, created_at FROM kb_edges_legacy;
         DROP TABLE kb_edges_legacy;
         DROP TABLE kb_pods_legacy;
         COMMIT;"
    ));
    if moved.is_err() {
        let _ = conn.execute_batch("ROLLBACK");
    }
    conn.execute_batch("PRAGMA legacy_alter_table = OFF; PRAGMA foreign_keys = ON;")?;
    moved?;
    let broken: i64 = conn.query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |r| {
        r.get(0)
    })?;
    if broken > 0 {
        return Err(KbError::Internal(format!(
            "{broken} foreign key violation(s) after the kb_pods migration"
        )));
    }
    Ok(())
}

pub struct Store {
    pub conn: Connection,
    pub org_id: String,
}

impl Store {
    pub fn open(path: &Path, org_id: &str) -> KbResult<Self> {
        vec_ext::register();
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| KbError::Internal(e.to_string()))?;
        }
        let conn = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
        )?;
        Self::init(conn, org_id)
    }

    pub fn open_in_memory(org_id: &str) -> KbResult<Self> {
        vec_ext::register();
        Self::init(Connection::open_in_memory()?, org_id)
    }

    fn init(conn: Connection, org_id: &str) -> KbResult<Self> {
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        let empty: bool = conn.query_row("SELECT count(*) FROM sqlite_master", [], |r| {
            r.get::<_, i64>(0)
        })? == 0;
        if empty {
            // Large pages: sqlite-vec reads multi-MB vector blobs through overflow pages.
            conn.pragma_update(None, "page_size", 65_536i64)?;
        }
        conn.pragma_update(None, "foreign_keys", "ON")?;
        let _: String = conn.query_row("PRAGMA journal_mode = WAL", [], |r| r.get(0))?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        let exists: bool = conn.query_row(
            "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = 'kb_pods'",
            [],
            |r| r.get::<_, i64>(0),
        )? > 0;
        if !exists {
            conn.execute_batch(&format!("BEGIN;\n{CORE_SQL}\n{VEC_SQL}\nCOMMIT;"))?;
        } else {
            migrate_neutral_pods(&conn)?;
        }
        let stored: Option<String> = conn
            .query_row("SELECT org_id FROM kb_pods LIMIT 1", [], |r| r.get(0))
            .ok();
        if let Some(s) = stored
            && s != org_id
        {
            return Err(KbError::Internal(format!(
                "index belongs to another org ({s})"
            )));
        }
        Ok(Store {
            conn,
            org_id: org_id.to_string(),
        })
    }

    pub fn has_vectors(&self) -> bool {
        self.conn
            .query_row("SELECT count(*) FROM kb_law_chunks_vec", [], |r| {
                r.get::<_, i64>(0)
            })
            .unwrap_or(0)
            > 0
    }
}
