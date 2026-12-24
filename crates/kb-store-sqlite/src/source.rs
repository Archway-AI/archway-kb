//! Read-only views of vault source files: the raw document and the rename
//! preview. Both start from a lens-visible index row and never write.

use crate::Store;
use crate::api::*;
use crate::lens::Lens;
use crate::query::uri_of;
use kb_core::config::Config;
use kb_core::model::{CONTRACT, DocMeta};
use kb_core::patterns::find_raw_secret;
use kb_core::pod_uri::PodUri;
use kb_core::rename::{self, FileEdit, RenameError};
use kb_core::vault::{Vault, resolve_rel};
use rusqlite::OptionalExtension;
use std::collections::BTreeSet;
use std::path::Path;

/// Vault-relative path of an indexed document.
pub fn source_rel(config: &Config, pod: &str, m: &DocMeta) -> String {
    match &config.pod {
        Some(_) => format!("{}/{}", m.lane, m.path),
        None => format!("{pod}/{}/{}", m.lane, m.path),
    }
}

/// One line per group of spans: `(1-based line, line before, line after)`.
fn changed_lines(e: &FileEdit) -> Vec<(u32, String, String)> {
    let text = &e.before;
    let mut out: Vec<(usize, usize, String)> = Vec::new();
    for (r, new) in &e.spans {
        let start = text[..r.start].rfind('\n').map_or(0, |i| i + 1);
        let end = text[r.end..].find('\n').map_or(text.len(), |i| r.end + i);
        match out.last_mut() {
            Some((s, _, line)) if *s == start => {
                let shift = line.len() as isize - (end - start) as isize;
                let at = |o: usize| (o - start) as isize + shift;
                line.replace_range(at(r.start) as usize..at(r.end) as usize, new);
            }
            _ => {
                let mut line = text[start..end].to_string();
                line.replace_range(r.start - start..r.end - start, new);
                out.push((start, end, line));
            }
        }
    }
    out.into_iter()
        .map(|(start, end, after)| {
            let n = text[..start].matches('\n').count() as u32 + 1;
            (n, text[start..end].to_string(), after)
        })
        .collect()
}

impl Store {
    /// `GET /v1/kb/docs/{id}/raw`. Anything that is not a lens-visible, indexed,
    /// non-symlinked, secret-free file reads as missing. A file edited since
    /// indexing is a conflict: the lens decision covered the indexed bytes only.
    pub fn raw_doc(
        &self,
        lens: &Lens,
        id: &str,
        root: &Path,
        config: &Config,
    ) -> KbResult<KbRawDocument> {
        let (meta, pod) = self.visible_doc(lens, id)?;
        let indexed: String = self
            .conn
            .prepare_cached("SELECT content_sha256 FROM kb_law_documents WHERE id = ?1")?
            .query_row([&meta.id], |r| r.get(0))
            .optional()?
            .ok_or(KbError::NotFound)?;
        let rel = source_rel(config, &pod, &meta);
        let (_, file) = resolve_rel(root, config, &rel).map_err(|_| KbError::NotFound)?;
        let markdown = std::fs::read_to_string(file).map_err(|_| KbError::NotFound)?;
        if find_raw_secret(&markdown).is_some() {
            return Err(KbError::NotFound);
        }
        let content_sha256 = kb_core::ids::sha256_hex(markdown.as_bytes());
        if content_sha256 != indexed {
            return Err(KbError::Conflict(
                "the source file changed since it was indexed; reindex and retry".into(),
            ));
        }
        Ok(KbRawDocument {
            contract: CONTRACT,
            id: meta.id.clone(),
            uri: uri_of(&pod, &meta),
            content_sha256,
            markdown,
        })
    }

    /// `POST /v1/kb/rename/preview`: the engine's own rename plan, never applied,
    /// reduced to the lines of referring files this lens may see. Hidden
    /// referrers are never counted or named. A refusal they cause (pod boundary,
    /// inexpressible link, read-only pod) says only that some referrer caused it.
    pub fn rename_preview(
        &self,
        lens: &Lens,
        root: &Path,
        config: &Config,
        input: KbRenamePreviewInput,
    ) -> KbResult<KbRenamePreview> {
        let uri = |s: &str, field: &str| {
            PodUri::parse(s.trim())
                .ok_or_else(|| KbError::BadRequest(format!("{field} must be a pod:// URI")))
        };
        let from = uri(&input.from_uri, "from_uri")?;
        let to = uri(&input.to_uri, "to_uri")?;
        self.visible_doc(lens, &from.to_string())?;
        if !lens.pods.contains(&to.pod) {
            return Err(KbError::Forbidden);
        }
        let vault = Vault::load_with(root, config.clone()).map_err(KbError::Internal)?;
        // A referring file's pod:// URI and title, if this lens may see it.
        let visible = |rel: &str| -> Option<(String, String)> {
            let (pod, lane, path) = vault.locate(rel)?;
            let u = PodUri {
                pod,
                lane: lane?,
                path,
            }
            .to_string();
            let (m, _) = self.visible_doc(lens, &u).ok()?;
            Some((u, m.title))
        };
        let (from_s, to_s) = (from.to_string(), to.to_string());
        let plan = rename::plan(&vault, &from_s, &to_s).map_err(|e| match e {
            RenameError::NotADocument(_) => KbError::NotFound,
            RenameError::Exists(_) => KbError::Conflict(format!("{to_s} already exists")),
            RenameError::Symlink(_) | RenameError::InvalidTarget(_) => {
                KbError::BadRequest(e.to_string())
            }
            RenameError::PodBoundary { ref file, .. } => KbError::Conflict(match visible(file) {
                Some((u, _)) => format!(
                    "pod_boundary: after the move {u} would link across a pod boundary; nothing written"
                ),
                None => "pod_boundary: after the move a link would cross a pod boundary; nothing written".into(),
            }),
            RenameError::Inexpressible { ref file, .. } => KbError::Conflict(match visible(file) {
                Some((u, _)) => format!("{u} cannot express its link after the move"),
                None => "a link cannot be expressed after the move".into(),
            }),
            // A hidden referrer's pod is not named.
            RenameError::ReadOnly(pod) if lens.pods.contains(&pod) => {
                KbError::ReadOnly(format!("pod {pod} is attached read-only; nothing written"))
            }
            RenameError::ReadOnly(_) => KbError::ReadOnly(
                "a referring document lives in a read-only pod; nothing written".into(),
            ),
        })?;
        let mut changes = Vec::new();
        for e in plan.edits.iter().filter(|e| !e.spans.is_empty()) {
            let Some((uri, title)) = visible(&e.rel) else {
                continue;
            };
            for (line, before, after) in changed_lines(e) {
                changes.push(KbRenameChange {
                    uri: uri.clone(),
                    title: title.clone(),
                    line,
                    before,
                    after,
                });
            }
        }
        changes.sort_by(|a, b| (&a.uri, a.line).cmp(&(&b.uri, b.line)));
        let files: BTreeSet<&str> = changes.iter().map(|c| c.uri.as_str()).collect();
        Ok(KbRenamePreview {
            contract: CONTRACT,
            from_uri: from_s.clone(),
            to_uri: to_s.clone(),
            total_rewrites: changes.len() as u32,
            affected_files: files.len() as u32,
            changes,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spans_on_one_line_become_one_change() {
        let before = "a\nx [[old]] y [[old|o]]\nz [[old]]\n".to_string();
        let at = |n: usize, s: &str| {
            let i = before.match_indices(s).nth(n).unwrap().0;
            (i..i + s.len(), "new-name".to_string())
        };
        let e = FileEdit {
            rel: "p/law/a.md".into(),
            new_rel: "p/law/a.md".into(),
            after: String::new(),
            rewrites: 3,
            spans: vec![at(0, "old"), at(1, "old"), at(2, "old")],
            before: before.clone(),
        };
        assert_eq!(
            changed_lines(&e),
            [
                (
                    2,
                    "x [[old]] y [[old|o]]".into(),
                    "x [[new-name]] y [[new-name|o]]".into()
                ),
                (3, "z [[old]]".into(), "z [[new-name]]".into()),
            ]
        );
    }
}
