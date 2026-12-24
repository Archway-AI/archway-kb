use crate::model::{Clearance, PodKind};
use crate::patterns::is_pod_slug;
use crate::pod_uri::{PodKinds, infer_pod_kind};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};

pub const CONFIG_FILE: &str = "archway-kb.toml";

// Scalars come before tables so `save` always produces valid TOML.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub org_id: Option<String>,
    /// Single-pod checkout: the vault root is this pod (holds `law/` and `evidence/`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pod: Option<String>,
    /// The pod's own name for itself. A hub attaching it may override it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Single-pod mode only. A hub never reads this from a pod it attaches.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<PodKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_principal: Option<String>,
    #[serde(default, skip_serializing_if = "EmbedderConfig::is_empty")]
    pub embedder: EmbedderConfig,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub principals: Vec<PrincipalConfig>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub pods: BTreeMap<String, PodConfig>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PodConfig {
    /// Hub-local overrides. `title` and `description` default to the attached
    /// pod's own `archway-kb.toml`; `group` and `kind` are only ever set here.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Display grouping, such as `Clients`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<PodKind>,
    /// An attached pod outside the hub: absolute, or relative to the vault root.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// Where the pod lives inside `path`, when it is part of a larger repository.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subdir: Option<String>,
    /// Refuse proposals and renames that would write into this pod.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub read_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PrincipalConfig {
    pub name: String,
    /// Pod slugs. `*` means every primary and shared pod; personal pods are only ever named.
    pub pods: Vec<String>,
    pub scopes: Vec<String>,
    pub clearance: Clearance,
    /// SHA-256 hex of the bearer token for `serve`. The token itself never lives here.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token_sha256: Option<String>,
    /// May accept or decline proposals. Off unless granted.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub can_decide: bool,
    /// May call `debug/search`, whose filter counts describe documents the caller cannot read.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub can_debug: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EmbedderConfig {
    /// `none` (lexical floor) or `http` (local OpenAI-compatible `/embeddings` endpoint).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dim: Option<usize>,
}

impl EmbedderConfig {
    fn is_empty(&self) -> bool {
        self.kind.is_none() && self.url.is_none() && self.model.is_none() && self.dim.is_none()
    }
}

/// One pod directory as the engine sees it: where its `law/` and `evidence/`
/// live, and the metadata the hub resolved for it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PodMount {
    pub slug: String,
    pub kind: PodKind,
    pub title: String,
    pub description: String,
    pub group: Option<String>,
    /// Canonical directory holding `law/` and `evidence/`.
    pub root: PathBuf,
    /// Canonical `path` of an attached pod (the repository it sits in); `root` otherwise.
    pub repo_root: PathBuf,
    pub read_only: bool,
    /// Attached with `path`, rather than a child directory of the vault root.
    pub external: bool,
}

/// `subdir` joined onto the canonical `base` one normal component at a time,
/// refusing symlinks. `label` names the setting in errors.
pub fn resolve_subdir(label: &str, base: &Path, subdir: &str) -> Result<PathBuf, String> {
    let bad = |why: &str| Err(format!("{label} {subdir:?} {why}"));
    if !crate::vault::clean_rel(subdir) {
        return bad("must be a clean relative path with no empty, `.` or `..` segments");
    }
    let mut at = base.to_path_buf();
    for c in Path::new(subdir).components() {
        let Component::Normal(part) = c else {
            return bad("must be relative with no `.` or `..` segments");
        };
        at.push(part);
        match std::fs::symlink_metadata(&at) {
            Ok(m) if m.file_type().is_symlink() => return bad("passes through a symlink"),
            Ok(m) if m.is_dir() => {}
            Ok(_) => return bad("is not a directory"),
            Err(e) => return Err(format!("{label} {subdir:?}: {e}")),
        }
    }
    let canon = at
        .canonicalize()
        .map_err(|e| format!("{label} {subdir:?}: {e}"))?;
    if canon == base || !canon.starts_with(base) {
        return bad("must stay strictly inside the pod path");
    }
    Ok(canon)
}

/// An attached pod's own `archway-kb.toml`, if it has one. A symlink is refused, never followed.
pub fn load_manifest(root: &Path) -> Result<Option<Config>, String> {
    let p = root.join(CONFIG_FILE);
    let shown = p.display();
    match std::fs::symlink_metadata(&p) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("{shown}: {e}")),
        Ok(m) if m.file_type().is_symlink() => {
            return Err(format!("{shown} is a symlink; refusing to read it"));
        }
        Ok(m) if !m.is_file() => return Err(format!("{shown} is not a file")),
        Ok(_) => {}
    }
    let text = std::fs::read_to_string(&p).map_err(|e| format!("{shown}: {e}"))?;
    toml::from_str(&text)
        .map(Some)
        .map_err(|e| format!("{shown}: {e}"))
}

/// The metadata limits `kb_pods` enforces, checked before anything is indexed.
fn check_meta(m: &PodMount) -> Result<(), String> {
    let n = |s: &str| s.trim().chars().count();
    if !(1..=300).contains(&n(&m.title)) {
        return Err(format!("pod {}: title must be 1..300 characters", m.slug));
    }
    if m.description.chars().count() > 500 {
        return Err(format!(
            "pod {}: description exceeds 500 characters",
            m.slug
        ));
    }
    if m.group
        .as_deref()
        .is_some_and(|g| !(1..=100).contains(&n(g)))
    {
        return Err(format!("pod {}: group must be 1..100 characters", m.slug));
    }
    Ok(())
}

/// An attached pod's kind when the hub assigned none. Never primary: only the
/// hub operator can grant that, so a repository named `archway` cannot self-escalate.
fn external_pod_kind(slug: &str) -> PodKind {
    match infer_pod_kind(slug) {
        PodKind::Primary => PodKind::Shared,
        k => k,
    }
}

/// A child of the vault root that holds `law/` or `evidence/`.
fn has_lane_dir(dir: &Path) -> bool {
    ["law", "evidence"]
        .iter()
        .any(|l| std::fs::symlink_metadata(dir.join(l)).is_ok_and(|m| m.is_dir()))
}

impl Config {
    pub fn load(root: &Path) -> Result<Self, String> {
        let p = root.join(CONFIG_FILE);
        match std::fs::read_to_string(&p) {
            Ok(s) => toml::from_str(&s).map_err(|e| format!("{CONFIG_FILE}: {e}")),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(e) => Err(format!("{CONFIG_FILE}: {e}")),
        }
    }

    /// Write `archway-kb.toml` atomically: a temp file beside it, then rename.
    /// Comments in a hand-edited file are not preserved.
    pub fn save(&self, root: &Path) -> Result<(), String> {
        let text = toml::to_string(self).map_err(|e| format!("{CONFIG_FILE}: {e}"))?;
        let dst = root.join(CONFIG_FILE);
        if std::fs::symlink_metadata(&dst).is_ok_and(|m| m.file_type().is_symlink()) {
            return Err(format!(
                "{CONFIG_FILE} is a symlink; refusing to replace it"
            ));
        }
        let tmp = root.join(format!(".{CONFIG_FILE}.{}.tmp", std::process::id()));
        std::fs::write(&tmp, text)
            .and_then(|_| std::fs::rename(&tmp, &dst))
            .map_err(|e| {
                let _ = std::fs::remove_file(&tmp);
                format!("{CONFIG_FILE}: {e}")
            })
    }

    pub fn org_id(&self) -> String {
        self.org_id
            .clone()
            .unwrap_or_else(crate::ids::default_org_id)
    }

    /// A mounted pod's resolved kind, else the hub's `pods.<slug>.kind`, else [`infer_pod_kind`].
    pub fn pod_kind(&self, slug: &str, mounts: &[PodMount]) -> PodKind {
        mounts
            .iter()
            .find(|m| m.slug == slug)
            .map(|m| m.kind)
            .or_else(|| self.pods.get(slug).and_then(|p| p.kind))
            .unwrap_or_else(|| infer_pod_kind(slug))
    }

    /// [`Config::pod_kind`] for every pod the hub names or mounts.
    pub fn pod_kinds(&self, mounts: &[PodMount]) -> PodKinds {
        self.pods
            .iter()
            .filter_map(|(slug, p)| Some((slug.clone(), p.kind?)))
            .chain(mounts.iter().map(|m| (m.slug.clone(), m.kind)))
            .collect()
    }

    /// The single-pod checkout's kind: hub entry, then top-level `kind`, then
    /// primary (personal for `personal` and `personal-*`).
    fn single_kind(&self, slug: &str) -> PodKind {
        self.pods
            .get(slug)
            .and_then(|p| p.kind)
            .or(self.kind)
            .unwrap_or_else(|| {
                if slug == "personal" || slug.starts_with("personal-") {
                    PodKind::Personal
                } else {
                    PodKind::Primary
                }
            })
    }

    /// A pod the hub owns outright (single-pod checkout or a child directory):
    /// every field comes from this config.
    fn local_mount(&self, slug: &str, root: PathBuf, kind: PodKind, single: bool) -> PodMount {
        let pc = self.pods.get(slug);
        let own = |f: fn(&PodConfig) -> Option<String>, top: &Option<String>| {
            pc.and_then(f)
                .or_else(|| single.then(|| top.clone()).flatten())
        };
        PodMount {
            slug: slug.to_string(),
            kind,
            title: own(|p| p.title.clone(), &self.title).unwrap_or_else(|| slug.to_string()),
            description: own(|p| p.description.clone(), &self.description).unwrap_or_default(),
            group: pc.and_then(|p| p.group.clone()),
            repo_root: root.clone(),
            root,
            read_only: self.is_read_only(slug),
            external: false,
        }
    }

    pub fn is_read_only(&self, slug: &str) -> bool {
        self.pods.get(slug).is_some_and(|p| p.read_only)
    }

    /// Every pod mount, or why the configuration is unsafe to use. See [`Config::validate`].
    pub fn pod_mounts(&self, vault_root: &Path) -> Result<Vec<PodMount>, String> {
        self.mounts_and_links(vault_root).map(|(m, _)| m)
    }

    /// Resolve and check every pod mount: single-pod mode, attached `[pods.<slug>] path`
    /// pods, and (in multi-pod mode) child directories of the vault root named like pods.
    /// Mount roots may not overlap or nest.
    pub fn validate(&self, vault_root: &Path) -> Result<Vec<PodMount>, String> {
        self.pod_mounts(vault_root)
    }

    /// Mounts plus pod-named symlinks at the vault root, which are never followed.
    pub fn mounts_and_links(
        &self,
        vault_root: &Path,
    ) -> Result<(Vec<PodMount>, Vec<PathBuf>), String> {
        for (slug, pc) in &self.pods {
            if !is_pod_slug(slug) {
                return Err(format!("pods.{slug}: not a valid pod slug"));
            }
            if self.pod.is_some() && (pc.path.is_some() || pc.subdir.is_some()) {
                return Err(format!(
                    "pods.{slug}: `path` and `subdir` need multi-pod mode; remove top-level `pod`"
                ));
            }
            if pc.subdir.is_some() && pc.path.is_none() {
                return Err(format!("pods.{slug}.subdir needs pods.{slug}.path"));
            }
        }
        let hub = vault_root
            .canonicalize()
            .map_err(|e| format!("vault root {}: {e}", vault_root.display()))?;
        if let Some(p) = &self.pod {
            if !is_pod_slug(p) {
                return Err(format!("pod {p:?} is not a valid pod slug"));
            }
            let m = self.local_mount(p, hub, self.single_kind(p), true);
            check_meta(&m)?;
            return Ok((vec![m], Vec::new()));
        }
        let mut mounts = Vec::new();
        for (slug, pc) in &self.pods {
            let Some(path) = &pc.path else { continue };
            let base = vault_root.join(path);
            let base = base
                .canonicalize()
                .map_err(|e| format!("pods.{slug}.path {path:?}: {e}"))?;
            if !base.is_dir() {
                return Err(format!("pods.{slug}.path {path:?} is not a directory"));
            }
            let root = match &pc.subdir {
                Some(sub) => resolve_subdir(&format!("pods.{slug}.subdir"), &base, sub)?,
                None => base.clone(),
            };
            if hub.starts_with(&root) {
                return Err(format!(
                    "pods.{slug} contains the vault root; attach a directory beside or below it"
                ));
            }
            // The pod's own manifest names and describes it. Its `kind` is never
            // read: an attached repository cannot promote itself inside the hub.
            let manifest = load_manifest(&root).map_err(|e| format!("pods.{slug}: {e}"))?;
            let theirs = |f: fn(&Config) -> Option<String>, g: fn(&PodConfig) -> Option<String>| {
                manifest
                    .as_ref()
                    .and_then(|m| f(m).or_else(|| m.pods.get(slug).and_then(g)))
            };
            // A shadowed local pod would silently drop out of the index.
            let local = vault_root.join(slug);
            if std::fs::symlink_metadata(&local).is_ok_and(|m| m.is_dir())
                && has_lane_dir(&local)
                && local.canonicalize().ok().as_ref() != Some(&root)
            {
                return Err(format!(
                    "pods.{slug}: external mount would shadow local pod directory {slug}"
                ));
            }
            let m = PodMount {
                slug: slug.clone(),
                kind: pc.kind.unwrap_or_else(|| external_pod_kind(slug)),
                title: pc
                    .title
                    .clone()
                    .or_else(|| theirs(|m| m.title.clone(), |p| p.title.clone()))
                    .unwrap_or_else(|| slug.clone()),
                description: pc
                    .description
                    .clone()
                    .or_else(|| theirs(|m| m.description.clone(), |p| p.description.clone()))
                    .unwrap_or_default(),
                group: pc.group.clone(),
                root,
                repo_root: base,
                read_only: pc.read_only,
                external: true,
            };
            check_meta(&m)?;
            mounts.push(m);
        }
        let mut links = Vec::new();
        for e in std::fs::read_dir(vault_root).map_err(|e| e.to_string())? {
            let e = e.map_err(|e| e.to_string())?;
            let name = e.file_name().to_string_lossy().to_string();
            if !is_pod_slug(&name) {
                continue;
            }
            let ft = e.file_type().map_err(|e| e.to_string())?;
            if ft.is_symlink() {
                links.push(e.path());
            } else if ft.is_dir()
                && !mounts.iter().any(|m| m.slug == name)
                // Any lowercase name is a valid slug, so a plain `docs/` is a pod
                // only when the hub names it or it holds a lane directory.
                && (self.pods.contains_key(&name) || has_lane_dir(&e.path()))
            {
                let kind = self.pod_kind(&name, &[]);
                let m = self.local_mount(&name, hub.join(&name), kind, false);
                check_meta(&m)?;
                mounts.push(m);
            }
        }
        mounts.sort_by(|a, b| a.slug.cmp(&b.slug));
        links.sort();
        for (i, a) in mounts.iter().enumerate() {
            for b in &mounts[i + 1..] {
                if a.root.starts_with(&b.root) || b.root.starts_with(&a.root) {
                    return Err(format!(
                        "pods {} and {} overlap ({} and {}); pod roots may not nest",
                        a.slug,
                        b.slug,
                        a.root.display(),
                        b.root.display()
                    ));
                }
            }
        }
        Ok((mounts, links))
    }

    /// The named principal, or the configured default, or the fail-closed local
    /// default: primary and shared pods, `company` scope, `general` clearance.
    /// The local default is the operator at the keyboard, so it may decide and debug.
    pub fn principal(&self, name: Option<&str>) -> Result<PrincipalConfig, String> {
        let wanted = name.or(self.default_principal.as_deref());
        match wanted {
            Some(n) => self
                .principals
                .iter()
                .find(|p| p.name == n)
                .cloned()
                .ok_or_else(|| format!("unknown principal {n:?}")),
            None => Ok(PrincipalConfig {
                name: "local".into(),
                pods: vec!["*".into()],
                scopes: vec!["company".into()],
                clearance: Clearance::General,
                token_sha256: None,
                can_decide: true,
                can_debug: true,
            }),
        }
    }
}
