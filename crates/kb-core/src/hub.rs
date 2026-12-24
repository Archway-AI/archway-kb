//! Hub mount changes shared by `archway-kb pod attach|detach` and
//! `POST /v1/kb/pods/attach|detach`, so the CLI and HTTP paths cannot drift.
//! Each returns the next [`Config`], already validated; callers save and re-index.

use crate::config::{CONFIG_FILE, Config, load_manifest, resolve_subdir};
use crate::model::PodKind;
use crate::patterns::is_pod_slug;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Default)]
pub struct AttachRequest {
    /// The pod directory or the repository holding it (see `subdir`).
    pub path: PathBuf,
    /// Mount slug; defaults to the pod manifest's `pod`.
    pub slug: Option<String>,
    pub subdir: Option<String>,
    pub title: Option<String>,
    pub description: Option<String>,
    pub group: Option<String>,
    pub kind: Option<PodKind>,
    pub read_only: bool,
}

/// True when `slug` is mounted from outside the hub with `[pods.<slug>] path`.
pub fn is_attached(hub: &Config, slug: &str) -> bool {
    hub.pods.get(slug).is_some_and(|p| p.path.is_some())
}

/// Refuse an invalid slug or one already attached.
pub fn check_attachable(hub: &Config, slug: &str) -> Result<(), String> {
    if !is_pod_slug(slug) {
        return Err(format!("{slug:?} is not a valid pod slug"));
    }
    if is_attached(hub, slug) {
        return Err(format!("pod {slug} is already attached; detach it first"));
    }
    Ok(())
}

/// Resolve the slug, refuse a duplicate, record only explicit overrides, then
/// validate the whole layout (symlinked manifest, shadowing, overlap, metadata).
/// The attached pod's own `kind` is never read, so it cannot make itself primary.
pub fn plan_attach(
    hub: &Config,
    vault_root: &Path,
    a: AttachRequest,
) -> Result<(String, Config), String> {
    if let Some(p) = &hub.pod {
        return Err(format!(
            "{} is a single-pod vault (pod = {p:?}); attach pods to a hub made with `archway-kb init --hub`",
            vault_root.display()
        ));
    }
    let path = a
        .path
        .canonicalize()
        .map_err(|e| format!("{}: {e}", a.path.display()))?;
    let root = match &a.subdir {
        Some(sub) => resolve_subdir("subdir", &path, sub)?,
        None => path.clone(),
    };
    let manifest = load_manifest(&root)?;
    let Some(slug) = a.slug.or_else(|| manifest.and_then(|m| m.pod)) else {
        return Err(format!(
            "{} has no pod slug: pass a slug (`--as <slug>`), or set pod = \"...\" in its {CONFIG_FILE}",
            root.display(),
        ));
    };
    check_attachable(hub, &slug)?;
    let mut next = hub.clone();
    let entry = next.pods.entry(slug.clone()).or_default();
    entry.path = Some(path.display().to_string());
    entry.subdir = a.subdir;
    entry.read_only = a.read_only;
    // Only explicit overrides land in the hub; the rest stays live from the pod.
    for (field, value) in [
        (&mut entry.title, a.title),
        (&mut entry.description, a.description),
        (&mut entry.group, a.group),
    ] {
        if value.is_some() {
            *field = value;
        }
    }
    if a.kind.is_some() {
        entry.kind = a.kind;
    }
    next.validate(vault_root)?;
    Ok((slug, next))
}

/// The hub without `slug`'s `[pods.<slug>]` entry, validated. `None` when
/// `slug` is not an attached pod. Open proposals are the caller's check: the
/// config cannot see them.
pub fn plan_detach(hub: &Config, vault_root: &Path, slug: &str) -> Option<Result<Config, String>> {
    if !is_attached(hub, slug) {
        return None;
    }
    let mut next = hub.clone();
    next.pods.remove(slug);
    Some(next.validate(vault_root).map(|_| next))
}
