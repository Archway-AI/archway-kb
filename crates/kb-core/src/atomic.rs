//! Atomic file replacement and symlink refusal shared by every writer that
//! touches files outside a pod's documents (manifests, user config, MCP config).

use std::io::Write;
use std::path::Path;

/// Err when `path` is a symlink; Ok(true) when it exists as a regular file,
/// Ok(false) when it does not exist. Anything else (a directory) is refused.
pub fn existing_file(path: &Path) -> Result<bool, String> {
    match std::fs::symlink_metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!("{}: {e}", path.display())),
        Ok(m) if m.file_type().is_symlink() => Err(format!(
            "{} is a symlink; refusing to follow it",
            path.display()
        )),
        Ok(m) if m.is_file() => Ok(true),
        Ok(_) => Err(format!("{} is not a regular file", path.display())),
    }
}

/// Err when `path` is a symlink or exists as something other than a directory.
pub fn existing_dir(path: &Path) -> Result<bool, String> {
    match std::fs::symlink_metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!("{}: {e}", path.display())),
        Ok(m) if m.file_type().is_symlink() => Err(format!(
            "{} is a symlink; refusing to follow it",
            path.display()
        )),
        Ok(m) if m.is_dir() => Ok(true),
        Ok(_) => Err(format!("{} is not a directory", path.display())),
    }
}

/// Write `bytes` to `dst` through a fresh temp file in the same directory,
/// then rename over `dst`. Refuses a symlinked `dst`. `mode` (Unix only) is the
/// temp file's permission bits, so the content is never readable more widely.
pub fn write_atomic(dst: &Path, bytes: &[u8], mode: Option<u32>) -> Result<(), String> {
    existing_file(dst)?;
    let dir = match dst.parent() {
        Some(p) if !p.as_os_str().is_empty() => p,
        _ => Path::new("."),
    };
    let name = dst
        .file_name()
        .ok_or_else(|| format!("{} has no file name", dst.display()))?
        .to_string_lossy();
    let tmp = dir.join(format!(
        ".{name}.{}.{}.tmp",
        std::process::id(),
        crate::ids::new_id()
    ));
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(mode.unwrap_or(0o644));
    }
    #[cfg(not(unix))]
    let _ = mode;
    let result = opts
        .open(&tmp)
        .and_then(|mut f| {
            f.write_all(bytes)?;
            f.sync_all()
        })
        .and_then(|_| std::fs::rename(&tmp, dst));
    result.map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("{}: {e}", dst.display())
    })
}

/// Unix permission bits on `path`; a no-op elsewhere.
pub fn set_mode(path: &Path, mode: u32) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
            .map_err(|e| format!("{}: {e}", path.display()))
    }
    #[cfg(not(unix))]
    {
        let _ = (path, mode);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replaces_files_and_refuses_symlinks() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("a.toml");
        write_atomic(&p, b"one", None).unwrap();
        write_atomic(&p, b"two", None).unwrap();
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "two");
        assert_eq!(std::fs::read_dir(d.path()).unwrap().count(), 1);
        #[cfg(unix)]
        {
            let link = d.path().join("link.toml");
            std::os::unix::fs::symlink(&p, &link).unwrap();
            assert!(write_atomic(&link, b"x", None).is_err());
            assert_eq!(std::fs::read_to_string(&p).unwrap(), "two");
        }
    }
}
