//! Port of `packages/kb-contract/src/chunks.ts`: H1 > H2 > H3 sections outside
//! code fences, GitHub-style anchors. Same input, same chunks.

use regex::Regex;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::LazyLock;

static HEADING: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(#{1,3})[ \t]+(.+?)[ \t#]*$").unwrap());
static FENCE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[ \t]{0,3}(```|~~~)").unwrap());

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ChunkDraft {
    pub ord: usize,
    pub heading_path: Vec<String>,
    pub breadcrumb: String,
    pub anchor: String,
    pub body: String,
}

pub fn breadcrumb_of(path: &[String]) -> String {
    path.join(" > ")
}

pub fn slug_of(text: &str) -> String {
    let lower = text.to_lowercase();
    let kept: String = lower
        .chars()
        .filter(|c| matches!(c, 'a'..='z' | '0'..='9' | ' ' | '_' | '-'))
        .collect();
    let mut out = String::with_capacity(kept.len());
    let mut in_run = false;
    for c in kept.trim().chars() {
        if c == ' ' || c == '_' {
            if !in_run {
                out.push('-');
            }
            in_run = true;
        } else {
            out.push(c);
            in_run = false;
        }
    }
    out
}

pub fn chunk_sections(markdown: &str) -> Vec<ChunkDraft> {
    struct Section<'a> {
        path: Vec<String>,
        anchor: String,
        lines: Vec<&'a str>,
    }
    let mut sections: Vec<Section> = Vec::new();
    let mut used: HashMap<String, usize> = HashMap::new();
    let mut current = Section {
        path: Vec::new(),
        anchor: String::new(),
        lines: Vec::new(),
    };
    let mut fence: Option<&str> = None;

    for raw in markdown.split('\n') {
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        let f = FENCE.captures(line).map(|c| c.get(1).unwrap().as_str());
        if let Some(marker) = f {
            fence = match fence {
                None => Some(marker),
                Some(open) if open == marker => None,
                keep => keep,
            };
        }
        let h = if fence.is_none() && f.is_none() {
            HEADING.captures(line)
        } else {
            None
        };
        let Some(h) = h else {
            current.lines.push(line);
            continue;
        };
        let depth = h[1].len();
        let title = h[2].to_string();
        let mut path: Vec<String> = current.path.iter().take(depth - 1).cloned().collect();
        path.push(title.clone());
        let base = slug_of(&title);
        let n = *used.get(&base).unwrap_or(&0);
        used.insert(base.clone(), n + 1);
        let anchor = if n == 0 { base } else { format!("{base}-{n}") };
        sections.push(std::mem::replace(
            &mut current,
            Section {
                path,
                anchor,
                lines: Vec::new(),
            },
        ));
    }
    sections.push(current);

    sections
        .into_iter()
        .filter_map(|s| {
            let body = js_trim(&s.lines.join("\n")).to_string();
            (!body.is_empty()).then_some((s.path, s.anchor, body))
        })
        .enumerate()
        .map(|(ord, (heading_path, anchor, body))| ChunkDraft {
            ord,
            breadcrumb: breadcrumb_of(&heading_path),
            heading_path,
            anchor,
            body,
        })
        .collect()
}

/// `String.prototype.trim`: Unicode White_Space plus line terminators and BOM.
pub fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

/// Deterministic context prefix: `[Pod | Type | Lifecycle | Valid | Title > Section]`.
pub fn context_prefix(
    pod: &str,
    doc_type: &str,
    lifecycle: &str,
    valid: &str,
    title: &str,
    breadcrumb: &str,
) -> String {
    let section = if breadcrumb.is_empty() || breadcrumb == title {
        title.to_string()
    } else if let Some(rest) = breadcrumb
        .strip_prefix(title)
        .and_then(|r| r.strip_prefix(" > "))
    {
        format!("{title} > {rest}")
    } else {
        format!("{title} > {breadcrumb}")
    };
    format!("[{pod} | {doc_type} | {lifecycle} | {valid} | {section}]")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_h1_h2_h3_and_keeps_h4_in_body() {
        let md = "intro\n# Title\ntext\n## Part A\na\n#### deep\nd\n### Sub\ns\n## Part B\nb";
        let c = chunk_sections(md);
        let crumbs: Vec<_> = c.iter().map(|c| c.breadcrumb.as_str()).collect();
        assert_eq!(
            crumbs,
            [
                "",
                "Title",
                "Title > Part A",
                "Title > Part A > Sub",
                "Title > Part B"
            ]
        );
        assert_eq!(c[2].body, "a\n#### deep\nd");
        assert_eq!(c.iter().map(|c| c.ord).collect::<Vec<_>>(), [0, 1, 2, 3, 4]);
    }

    #[test]
    fn ignores_headings_inside_fences_and_dedupes_anchors() {
        let md = "# A\n```\n# not\n```\n# A\nx\n## A?!\ny";
        let c = chunk_sections(md);
        assert_eq!(c.len(), 3);
        assert_eq!(c[0].body, "```\n# not\n```");
        assert_eq!(
            [c[0].anchor.as_str(), &c[1].anchor, &c[2].anchor],
            ["a", "a-1", "a-2"]
        );
    }

    #[test]
    fn mismatched_fence_markers_do_not_close() {
        let c = chunk_sections("```\n~~~\n# no\n```\n# yes\nz");
        assert_eq!(c.len(), 2);
        assert_eq!(c[1].breadcrumb, "yes");
    }

    #[test]
    fn tables_stay_in_one_section() {
        let md = "## T\n| a | b |\n|---|---|\n| [[x\\|y]] | 2 |\n";
        let c = chunk_sections(md);
        assert_eq!(c.len(), 1);
        assert!(c[0].body.contains("[[x\\|y]]"));
    }

    #[test]
    fn slug_matches_contract() {
        assert_eq!(slug_of("Hello, World_2 -- x"), "hello-world-2----x");
        assert_eq!(slug_of("  Trim me  "), "trim-me");
        assert_eq!(slug_of("Ünïcode Ok"), "ncode-ok");
    }

    #[test]
    fn trailing_hashes_and_crlf() {
        let c = chunk_sections("# Head ##\r\nbody\r\n");
        assert_eq!(c[0].breadcrumb, "Head");
        assert_eq!(c[0].body, "body");
    }

    #[test]
    fn prefix() {
        assert_eq!(
            context_prefix(
                "archway",
                "decision",
                "active",
                "always",
                "Refunds",
                "Refunds > Rules"
            ),
            "[archway | decision | active | always | Refunds > Rules]"
        );
    }
}
