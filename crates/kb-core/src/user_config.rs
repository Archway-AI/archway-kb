//! Per-user settings (`~/.config/archway-kb/config.toml`) and vault resolution
//! for commands run without `--vault`.

use crate::atomic::{existing_dir, existing_file, write_atomic};
use crate::config::CONFIG_FILE;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

pub const VAULT_ENV: &str = "ARCHWAY_KB_VAULT";
pub const CONFIG_ENV: &str = "ARCHWAY_KB_CONFIG";

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UserConfig {
    /// Vault used when no `--vault`, no `ARCHWAY_KB_VAULT` and no `./archway-kb.toml`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_vault: Option<String>,
}

/// A non-empty environment variable.
fn env(key: &str) -> Option<String> {
    std::env::var(key).ok().filter(|v| !v.is_empty())
}

/// `ARCHWAY_KB_CONFIG`, else `$XDG_CONFIG_HOME/archway-kb/config.toml`, else
/// `$HOME/.config/archway-kb/config.toml`. None when none of them is set.
pub fn config_path() -> Option<PathBuf> {
    config_path_with(&env)
}

fn config_path_with(get: &dyn Fn(&str) -> Option<String>) -> Option<PathBuf> {
    if let Some(p) = get(CONFIG_ENV) {
        return Some(PathBuf::from(p));
    }
    let base = get("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| get("HOME").map(|h| Path::new(&h).join(".config")))?;
    Some(base.join("archway-kb").join("config.toml"))
}

/// The user config at `path`, or the empty default when the file does not exist.
/// A symlinked config file is refused, never followed.
pub fn load(path: &Path) -> Result<UserConfig, String> {
    if !existing_file(path)? {
        return Ok(UserConfig::default());
    }
    let text = std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
    toml::from_str(&text).map_err(|e| format!("{}: {e}", path.display()))
}

/// Leading `~/` becomes `$HOME/`; a relative path is taken from the config file's directory.
fn expand(raw: &str, config: &Path, home: Option<String>) -> PathBuf {
    let p = match (raw.strip_prefix("~/"), home) {
        (Some(rest), Some(h)) => Path::new(&h).join(rest),
        _ => PathBuf::from(raw),
    };
    if p.is_relative() {
        config.parent().unwrap_or(Path::new(".")).join(p)
    } else {
        p
    }
}

/// The vault a command runs against, in strict priority order:
/// 1. explicit `--vault`;
/// 2. non-empty `ARCHWAY_KB_VAULT`;
/// 3. `.` when `./archway-kb.toml` exists;
/// 4. `default_vault` from the user config;
/// 5. `.` (the historical default).
pub fn resolve_vault(explicit: Option<PathBuf>) -> Result<PathBuf, String> {
    resolve_vault_with(explicit, &env, Path::new("."))
}

fn resolve_vault_with(
    explicit: Option<PathBuf>,
    get: &dyn Fn(&str) -> Option<String>,
    cwd: &Path,
) -> Result<PathBuf, String> {
    if let Some(p) = explicit {
        return Ok(p);
    }
    if let Some(v) = get(VAULT_ENV) {
        return Ok(PathBuf::from(v));
    }
    if std::fs::symlink_metadata(cwd.join(CONFIG_FILE)).is_ok() {
        return Ok(cwd.to_path_buf());
    }
    if let Some(path) = config_path_with(get)
        && let Some(raw) = load(&path)?.default_vault
    {
        let vault = expand(&raw, &path, get("HOME"));
        if !vault.is_dir() {
            return Err(format!(
                "default_vault {raw:?} in {} is not a directory",
                path.display()
            ));
        }
        return Ok(vault);
    }
    Ok(cwd.to_path_buf())
}

/// Record `vault` (canonicalized) as `default_vault` in the user config,
/// atomically. Creates the config directory if needed; refuses a symlinked
/// config file or config directory. Returns the config file written.
pub fn save_default_vault(vault: &Path) -> Result<PathBuf, String> {
    let path = config_path().ok_or_else(|| {
        format!("set {CONFIG_ENV}, XDG_CONFIG_HOME or HOME to save a default vault")
    })?;
    save_default_vault_at(&path, vault)?;
    Ok(path)
}

fn save_default_vault_at(path: &Path, vault: &Path) -> Result<(), String> {
    let canon = vault
        .canonicalize()
        .map_err(|e| format!("{}: {e}", vault.display()))?;
    let shown = canon
        .to_str()
        .ok_or_else(|| format!("{} is not valid UTF-8", canon.display()))?
        .to_string();
    if let Some(dir) = path.parent().filter(|d| !d.as_os_str().is_empty())
        && !existing_dir(dir)?
    {
        std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    }
    let mut cfg = load(path)?;
    cfg.default_vault = Some(shown);
    let text = toml::to_string(&cfg).map_err(|e| format!("{}: {e}", path.display()))?;
    write_atomic(path, text.as_bytes(), Some(0o600))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn getter(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> + use<> {
        let m: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        move |k: &str| m.get(k).filter(|v| !v.is_empty()).cloned()
    }

    #[test]
    fn config_path_priority() {
        let g = getter(&[("HOME", "/h"), ("XDG_CONFIG_HOME", "/x")]);
        assert_eq!(
            config_path_with(&g),
            Some(PathBuf::from("/x/archway-kb/config.toml"))
        );
        let g = getter(&[("HOME", "/h"), ("XDG_CONFIG_HOME", "")]);
        assert_eq!(
            config_path_with(&g),
            Some(PathBuf::from("/h/.config/archway-kb/config.toml"))
        );
        let g = getter(&[(CONFIG_ENV, "/c.toml"), ("HOME", "/h")]);
        assert_eq!(config_path_with(&g), Some(PathBuf::from("/c.toml")));
        assert_eq!(config_path_with(&getter(&[])), None);
    }

    #[test]
    fn resolution_priority_and_default_vault() {
        let d = tempfile::tempdir().unwrap();
        let base = d.path().canonicalize().unwrap();
        let (cwd, vault, cfg) = (base.join("cwd"), base.join("v"), base.join("c/config.toml"));
        std::fs::create_dir_all(&cwd).unwrap();
        std::fs::create_dir_all(&vault).unwrap();
        let cfg_s = cfg.to_str().unwrap().to_string();
        let g = getter(&[(CONFIG_ENV, &cfg_s)]);
        // Nothing configured: the historical `.`.
        assert_eq!(resolve_vault_with(None, &g, &cwd).unwrap(), cwd);
        save_default_vault_at(&cfg, &vault).unwrap();
        assert_eq!(resolve_vault_with(None, &g, &cwd).unwrap(), vault);
        // ./archway-kb.toml beats the user default.
        std::fs::write(cwd.join(CONFIG_FILE), "").unwrap();
        assert_eq!(resolve_vault_with(None, &g, &cwd).unwrap(), cwd);
        // The environment beats the cwd, and --vault beats everything.
        let g = getter(&[(CONFIG_ENV, &cfg_s), (VAULT_ENV, "/env")]);
        assert_eq!(
            resolve_vault_with(None, &g, &cwd).unwrap(),
            PathBuf::from("/env")
        );
        assert_eq!(
            resolve_vault_with(Some("/flag".into()), &g, &cwd).unwrap(),
            PathBuf::from("/flag")
        );
    }

    #[test]
    fn tilde_and_relative_expansion() {
        let c = Path::new("/cfg/archway-kb/config.toml");
        assert_eq!(
            expand("~/kb", c, Some("/home/x".into())),
            PathBuf::from("/home/x/kb")
        );
        assert_eq!(expand("kb", c, None), PathBuf::from("/cfg/archway-kb/kb"));
        assert_eq!(expand("/abs", c, None), PathBuf::from("/abs"));
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_config_is_refused() {
        let d = tempfile::tempdir().unwrap();
        let real = d.path().join("real.toml");
        std::fs::write(&real, "default_vault = \"/x\"\n").unwrap();
        let link = d.path().join("config.toml");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        assert!(load(&link).unwrap_err().contains("symlink"));
        assert!(save_default_vault_at(&link, d.path()).is_err());
        let dir_link = d.path().join("linked-dir");
        std::os::unix::fs::symlink(d.path(), &dir_link).unwrap();
        assert!(save_default_vault_at(&dir_link.join("config.toml"), d.path()).is_err());
    }
}
