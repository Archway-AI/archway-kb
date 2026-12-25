#![forbid(unsafe_code)]
//! `serve` (HTTP JSON + SSE) and `mcp` (stdio JSON-RPC 2.0) front ends over one store.

pub mod connect;
pub mod http;
pub mod mcp;

use kb_core::config::{Config, PrincipalConfig};
use kb_core::embed::Embedder;
use kb_store_sqlite::Store;
use kb_store_sqlite::api::{KbError, KbResult};
use kb_store_sqlite::ingest::{IndexMode, IndexReport, state_path};
use kb_store_sqlite::lens::Lens;
use std::path::PathBuf;
use std::sync::{Mutex, RwLock};

pub struct App {
    pub store: Mutex<Store>,
    /// Swapped only by pod attach and detach, while they hold `store`.
    pub config: RwLock<Config>,
    pub embedder: Option<Box<dyn Embedder>>,
    pub root: PathBuf,
    pub db: PathBuf,
}

impl App {
    pub fn new(
        store: Store,
        config: Config,
        embedder: Option<Box<dyn Embedder>>,
        root: PathBuf,
        db: PathBuf,
    ) -> Self {
        App {
            store: Mutex::new(store),
            config: RwLock::new(config),
            embedder,
            root,
            db,
        }
    }

    /// A snapshot of the config. The read lock is released before this returns,
    /// so no caller ever holds it across a store operation.
    pub fn config(&self) -> KbResult<Config> {
        self.config
            .read()
            .map(|c| c.clone())
            .map_err(|_| KbError::Internal("config lock poisoned".into()))
    }

    fn lock_store(&self) -> KbResult<std::sync::MutexGuard<'_, Store>> {
        self.store
            .lock()
            .map_err(|_| KbError::Internal("store lock poisoned".into()))
    }

    /// Run `f` as `principal` against the store. The lens is recomputed per call
    /// so newly indexed pods are honored and nothing is cached across principals.
    pub fn with<T>(
        &self,
        principal: &PrincipalConfig,
        f: impl FnOnce(&Store, &Lens, Option<&dyn Embedder>) -> KbResult<T>,
    ) -> KbResult<T> {
        let store = self.lock_store()?;
        let lens = store.lens(principal)?;
        f(&store, &lens, self.embedder.as_deref())
    }

    /// Index the vault under the current config and refresh the state file.
    pub fn index(&self, mode: IndexMode) -> KbResult<IndexReport> {
        let mut store = self.lock_store()?;
        let config = self.config()?;
        self.index_locked(&mut store, &config, mode)
    }

    fn index_locked(
        &self,
        store: &mut Store,
        config: &Config,
        mode: IndexMode,
    ) -> KbResult<IndexReport> {
        store
            .index(
                &self.root,
                config,
                mode,
                self.embedder.as_deref(),
                Some(&state_path(&self.db)),
            )
            .map_err(|e| KbError::Internal(e.to_string()))
    }

    /// Change the hub's mounts. Lock order is always `store`, then `config`:
    /// `plan` sees the config as of the store lock, so two changes never race;
    /// the new config is saved and indexed before it becomes visible to readers.
    /// Once the config is saved the change stands, so the index result comes
    /// back separately: an `Err` there means the mount changed but the index
    /// did not follow.
    pub fn remount<T>(
        &self,
        plan: impl FnOnce(&Store, &Config) -> KbResult<(T, Config)>,
    ) -> KbResult<(T, KbResult<IndexReport>)> {
        let mut store = self.lock_store()?;
        let current = self.config()?;
        let (out, next) = plan(&store, &current)?;
        next.save(&self.root).map_err(KbError::Internal)?;
        let report = self.index_locked(&mut store, &next, IndexMode::Incremental);
        *self
            .config
            .write()
            .map_err(|_| KbError::Internal("config lock poisoned".into()))? = next;
        Ok((out, report))
    }

    /// Delete retrieval telemetry older than `retain_days`.
    pub fn prune_telemetry(
        &self,
        retain_days: u32,
    ) -> KbResult<kb_store_sqlite::telemetry::PruneSummary> {
        self.lock_store()?.prune_telemetry(retain_days)
    }
}
