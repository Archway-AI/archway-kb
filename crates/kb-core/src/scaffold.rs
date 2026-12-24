//! Day-0 scaffolding: a neutral single pod (`init`, `pod new`) or a thin hub
//! (`init --hub`). Every refusal happens before the first write, and the
//! manifest is written last, so a failed run can simply be retried.

use crate::atomic::{existing_dir, existing_file, set_mode, write_atomic};
use crate::config::{CONFIG_FILE, Config, PrincipalConfig};
use crate::model::{Clearance, PodKind};
use crate::patterns::{SCOPE, is_pod_slug};
use serde::Serialize;
use std::path::{Path, PathBuf};

pub const GITIGNORE_ENTRY: &str = ".archway-kb/";

/// Where the directories and the starter document go.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Layout {
    /// `archway-kb init`: `law/{decisions,patterns,runbooks,concepts}/`, `evidence/`,
    /// starter `law/decisions/0001-knowledge-base-charter.md`.
    Init,
    /// `archway-kb pod new`: `law/`, `evidence/`, starter `law/charter.md`.
    PodNew,
}

impl Layout {
    fn dirs(self) -> &'static [&'static str] {
        match self {
            Layout::Init => &[
                "law",
                "law/decisions",
                "law/patterns",
                "law/runbooks",
                "law/concepts",
                "evidence",
            ],
            Layout::PodNew => &["law", "evidence"],
        }
    }

    pub fn starter_rel(self) -> &'static str {
        match self {
            Layout::Init => "law/decisions/0001-knowledge-base-charter.md",
            Layout::PodNew => "law/charter.md",
        }
    }
}

#[derive(Debug, Clone)]
pub struct PodSpec {
    pub slug: String,
    /// Defaults to the title-cased slug.
    pub title: Option<String>,
    pub description: Option<String>,
    /// `Some(owner)` makes a personal pod: `personal:<owner>` scope, restricted
    /// clearance, owner-only permissions on Unix.
    pub personal_owner: Option<String>,
    pub starter: bool,
    pub layout: Layout,
}

#[derive(Debug, Clone, Serialize)]
pub struct Scaffolded {
    /// Canonical pod directory.
    pub root: PathBuf,
    pub slug: String,
    pub org_id: String,
    pub title: String,
    pub kind: PodKind,
    /// Pod-relative path of the starter document, when one was written.
    pub starter: Option<String>,
    pub gitignore_updated: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct HubScaffolded {
    pub root: PathBuf,
    pub org_id: String,
    pub gitignore_updated: bool,
}

/// Lowercase kebab-case slug from a directory name: `My KB` -> `my-kb`.
/// None when nothing valid remains (for example a name starting with a digit).
pub fn slug_from_name(name: &str) -> Option<String> {
    let mut out = String::new();
    for c in name.chars().flat_map(char::to_lowercase) {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            out.push(c);
        } else if !out.is_empty() && !out.ends_with('-') {
            out.push('-');
        }
    }
    let out = out.trim_end_matches('-').to_string();
    is_pod_slug(&out).then_some(out)
}

/// The slug for a pod at `path`, from its final directory name.
pub fn derive_slug(path: &Path) -> Result<String, String> {
    let abs = path
        .canonicalize()
        .or_else(|_| std::path::absolute(path))
        .map_err(|e| format!("{}: {e}", path.display()))?;
    let name = abs
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    slug_from_name(&name).ok_or_else(|| {
        format!(
            "cannot derive a pod slug from {:?}; pass --slug <lowercase-kebab-case>",
            name
        )
    })
}

/// `my-kb` -> `My Kb`.
pub fn title_from_slug(slug: &str) -> String {
    slug.split('-')
        .filter(|w| !w.is_empty())
        .map(|w| {
            let mut c = w.chars();
            c.next()
                .map(|f| f.to_uppercase().chain(c).collect::<String>())
                .unwrap_or_default()
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn today_utc() -> Result<String, String> {
    time::OffsetDateTime::now_utc()
        .date()
        .format(time::macros::format_description!("[year]-[month]-[day]"))
        .map_err(|e| e.to_string())
}

/// Refuse a symlinked or non-directory target and an existing manifest.
/// Nothing is written.
fn check_target(root: &Path) -> Result<(), String> {
    match std::fs::symlink_metadata(root) {
        Ok(m) if m.file_type().is_symlink() => {
            return Err(format!(
                "{} is a symlink; refusing to initialize through it",
                root.display()
            ));
        }
        Ok(m) if !m.is_dir() => return Err(format!("{} is not a directory", root.display())),
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(format!("{}: {e}", root.display())),
    }
    let manifest = root.join(CONFIG_FILE);
    if std::fs::symlink_metadata(&manifest).is_ok() {
        return Err(format!(
            "{} already exists; refusing to overwrite it",
            manifest.display()
        ));
    }
    existing_file(&root.join(".gitignore"))?;
    Ok(())
}

fn create_root(root: &Path) -> Result<PathBuf, String> {
    std::fs::create_dir_all(root).map_err(|e| format!("{}: {e}", root.display()))?;
    root.canonicalize()
        .map_err(|e| format!("{}: {e}", root.display()))
}

/// Append `.archway-kb/` to `<root>/.gitignore` unless an equivalent line is
/// already there. Existing lines are kept; a symlinked `.gitignore` is refused.
pub fn ensure_gitignore(root: &Path) -> Result<bool, String> {
    let p = root.join(".gitignore");
    let mut text = if existing_file(&p)? {
        std::fs::read_to_string(&p).map_err(|e| format!("{}: {e}", p.display()))?
    } else {
        String::new()
    };
    let present = text.lines().any(|l| {
        matches!(
            l.trim(),
            ".archway-kb" | ".archway-kb/" | "/.archway-kb" | "/.archway-kb/"
        )
    });
    if present {
        return Ok(false);
    }
    if !text.is_empty() && !text.ends_with('\n') {
        text.push('\n');
    }
    text.push_str(GITIGNORE_ENTRY);
    text.push('\n');
    write_atomic(&p, text.as_bytes(), None)?;
    Ok(true)
}

#[derive(Serialize)]
struct StarterFront<'a> {
    id: String,
    title: &'a str,
    tldr: &'a str,
    #[serde(rename = "type")]
    doc_type: &'a str,
    lifecycle: &'a str,
    lane: &'a str,
    authority: String,
    scope: &'a str,
    clearance: Clearance,
    created: &'a str,
    updated: &'a str,
}

fn starter_text(spec: &PodSpec, title: &str, scope: &str) -> Result<String, String> {
    let today = today_utc()?;
    let personal = spec.personal_owner.is_some();
    let (doc_title, stem) = match spec.layout {
        Layout::Init => ("Knowledge base charter", "0001-knowledge-base-charter"),
        Layout::PodNew => ("Pod charter", "charter"),
    };
    let authority = match (spec.layout, personal) {
        (Layout::PodNew, true) => format!("{}/self", spec.slug),
        _ => format!("{}/core", spec.slug),
    };
    let front = StarterFront {
        id: crate::ids::new_id(),
        title: doc_title,
        tldr: "What this pod holds, how its documents are organised, and how changes are proposed and decided.",
        doc_type: "decision",
        lifecycle: "active",
        lane: "law",
        authority,
        scope,
        clearance: if personal {
            Clearance::Restricted
        } else {
            Clearance::General
        },
        created: &today,
        updated: &today,
    };
    let yaml = serde_yaml::to_string(&front).map_err(|e| e.to_string())?;
    let layout = match spec.layout {
        Layout::Init => {
            "- `law/decisions/`: choices that were made, and why.\n\
             - `law/patterns/`: reusable ways of working.\n\
             - `law/runbooks/`: step-by-step procedures.\n\
             - `law/concepts/`: definitions of the terms this pod uses.\n\
             - `evidence/`: notes, transcripts and data that law documents cite.\n"
        }
        Layout::PodNew => {
            "- `law/`: the rules people and agents follow.\n\
             - `evidence/`: notes, transcripts and data that law documents cite.\n"
        }
    };
    let audience = if personal {
        "This is a personal pod. It is never part of a hub's `*` lens; only a principal that names it can read it."
    } else {
        "Every principal whose lens includes this pod can read it."
    };
    Ok(format!(
        "---\n{yaml}---\n# {doc_title}\n\n\
         ## Decision\n\n\
         {title} keeps its durable knowledge as Markdown in this pod. {audience}\n\n\
         ## Layout\n\n{layout}\n\
         ## Changes\n\n\
         Agents propose edits with `kb_propose_update`, and a person accepts or declines each proposal. \
         New documents cite this charter as [[{stem}]] until they have closer neighbours to link to.\n"
    ))
}

/// Scaffold a standalone pod at `root`: `archway-kb.toml` (fresh UUIDv7
/// `org_id`, `pod`, `title`, optional `description`), lane directories,
/// `.gitignore`, and unless disabled a starter charter that lints clean.
pub fn scaffold_pod(root: &Path, spec: &PodSpec) -> Result<Scaffolded, String> {
    if !is_pod_slug(&spec.slug) {
        return Err(format!(
            "{:?} is not a valid pod slug (lowercase kebab-case, starting with a letter)",
            spec.slug
        ));
    }
    let scope = match &spec.personal_owner {
        Some(owner) => format!("personal:{owner}"),
        None => "company".to_string(),
    };
    if !SCOPE.is_match(&scope) {
        return Err(format!(
            "owner {:?} must be lowercase letters, digits and hyphens (scope {scope:?})",
            spec.personal_owner.as_deref().unwrap_or("")
        ));
    }
    let title = spec
        .title
        .clone()
        .unwrap_or_else(|| title_from_slug(&spec.slug));
    if !(1..=300).contains(&title.trim().chars().count()) {
        return Err("title must be 1..300 characters".into());
    }
    if spec
        .description
        .as_ref()
        .is_some_and(|d| d.chars().count() > 500)
    {
        return Err("description exceeds 500 characters".into());
    }
    check_target(root)?;
    for d in spec.layout.dirs() {
        existing_dir(&root.join(d))?;
    }
    let starter_path = root.join(spec.layout.starter_rel());
    let write_starter = spec.starter && !existing_file(&starter_path)?;

    let personal = spec.personal_owner.is_some();
    let (dir_mode, file_mode) = if personal {
        (Some(0o700), Some(0o600))
    } else {
        (None, None)
    };
    let root = create_root(root)?;
    if let Some(m) = dir_mode {
        set_mode(&root, m)?;
    }
    for d in spec.layout.dirs() {
        let p = root.join(d);
        std::fs::create_dir_all(&p).map_err(|e| format!("{}: {e}", p.display()))?;
        if let Some(m) = dir_mode {
            set_mode(&p, m)?;
        }
    }
    let gitignore_updated = ensure_gitignore(&root)?;
    let starter = if write_starter {
        let text = starter_text(spec, &title, &scope)?;
        write_atomic(&starter_path, text.as_bytes(), file_mode)?;
        Some(spec.layout.starter_rel().to_string())
    } else {
        None
    };
    let org_id = crate::ids::new_id();
    let config = Config {
        org_id: Some(org_id.clone()),
        pod: Some(spec.slug.clone()),
        title: Some(title.clone()),
        description: spec.description.clone(),
        kind: personal.then_some(PodKind::Personal),
        ..Config::default()
    };
    write_manifest(&root, &config, file_mode)?;
    Ok(Scaffolded {
        kind: if personal {
            PodKind::Personal
        } else {
            PodKind::Primary
        },
        root,
        slug: spec.slug.clone(),
        org_id,
        title,
        starter,
        gitignore_updated,
    })
}

/// Scaffold a thin hub at `root`: `archway-kb.toml` with a fresh `org_id` and a
/// `local` principal over every primary and shared pod, plus `.gitignore`.
pub fn scaffold_hub(
    root: &Path,
    title: Option<String>,
    description: Option<String>,
) -> Result<HubScaffolded, String> {
    check_target(root)?;
    let root = create_root(root)?;
    let gitignore_updated = ensure_gitignore(&root)?;
    let org_id = crate::ids::new_id();
    let config = Config {
        org_id: Some(org_id.clone()),
        title,
        description,
        default_principal: Some("local".into()),
        principals: vec![PrincipalConfig {
            name: "local".into(),
            pods: vec!["*".into()],
            scopes: vec!["company".into()],
            clearance: Clearance::General,
            token_sha256: None,
            can_decide: true,
            can_debug: true,
        }],
        ..Config::default()
    };
    write_manifest(&root, &config, None)?;
    Ok(HubScaffolded {
        root,
        org_id,
        gitignore_updated,
    })
}

fn write_manifest(root: &Path, config: &Config, mode: Option<u32>) -> Result<(), String> {
    let text = toml::to_string(config).map_err(|e| format!("{CONFIG_FILE}: {e}"))?;
    write_atomic(&root.join(CONFIG_FILE), text.as_bytes(), mode)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slugs_and_titles() {
        assert_eq!(slug_from_name("My KB").as_deref(), Some("my-kb"));
        assert_eq!(
            slug_from_name("  Acme__Ops  2 ").as_deref(),
            Some("acme-ops-2")
        );
        assert_eq!(slug_from_name("2024 notes"), None);
        assert_eq!(slug_from_name("---"), None);
        assert_eq!(title_from_slug("my-kb"), "My Kb");
        assert_eq!(title_from_slug("personal-sam"), "Personal Sam");
    }

    #[test]
    fn refuses_bad_input_before_writing() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().join("kb");
        let spec = |slug: &str, owner: Option<&str>| PodSpec {
            slug: slug.into(),
            title: None,
            description: None,
            personal_owner: owner.map(str::to_string),
            starter: true,
            layout: Layout::PodNew,
        };
        assert!(scaffold_pod(&root, &spec("Bad Slug", None)).is_err());
        assert!(scaffold_pod(&root, &spec("ok", Some("Not Ok"))).is_err());
        assert!(!root.exists());
        let s = scaffold_pod(&root, &spec("ok", None)).unwrap();
        assert_eq!(s.starter.as_deref(), Some("law/charter.md"));
        assert!(scaffold_pod(&root, &spec("ok", None)).is_err());
    }

    #[test]
    fn gitignore_is_appended_once() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join(".gitignore"), "target").unwrap();
        assert!(ensure_gitignore(d.path()).unwrap());
        assert!(!ensure_gitignore(d.path()).unwrap());
        assert_eq!(
            std::fs::read_to_string(d.path().join(".gitignore")).unwrap(),
            "target\n.archway-kb/\n"
        );
    }
}
