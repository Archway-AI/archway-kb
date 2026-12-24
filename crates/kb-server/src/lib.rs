#![forbid(unsafe_code)]
//! `serve` (HTTP JSON + SSE) and `mcp` (stdio JSON-RPC 2.0) front ends over one store.

pub mod http;
pub mod mcp;

use kb_core::config::{Config, PrincipalConfig};
use kb_core::embed::Embedder;
use kb_store_sqlite::Store;
use kb_store_sqlite::api::{KbError, KbResult};
use kb_store_sqlite::lens::Lens;
use std::path::PathBuf;
use std::sync::Mutex;

pub struct App {
    pub store: Mutex<Store>,
    pub config: Config,
    pub embedder: Option<Box<dyn Embedder>>,
    pub root: PathBuf,
    pub db: PathBuf,
}

impl App {
    /// Run `f` as `principal` against the store. The lens is recomputed per call
    /// so newly indexed pods are honored and nothing is cached across principals.
    pub fn with<T>(
        &self,
        principal: &PrincipalConfig,
        f: impl FnOnce(&Store, &Lens, Option<&dyn Embedder>) -> KbResult<T>,
    ) -> KbResult<T> {
        let store = self
            .store
            .lock()
            .map_err(|_| KbError::Internal("store lock poisoned".into()))?;
        let lens = store.lens(principal)?;
        f(&store, &lens, self.embedder.as_deref())
    }
}
