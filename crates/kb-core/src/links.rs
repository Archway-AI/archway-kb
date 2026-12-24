use pulldown_cmark::{Event, Options, Parser, Tag};
use regex::Regex;
use std::ops::Range;
use std::sync::LazyLock;

static WIKILINK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[\[([^\[\]\n]+?)\]\]").unwrap());
static FM_REF: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?m)^[ \t-]*(supersedes|superseded_by|to)[ \t]*:[ \t]*["']?([^"'\n\[\]#]+?)["']?[ \t]*\r?$"#).unwrap()
});
static FM_URI: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"pod://[a-z0-9._/-]+").unwrap());

/// One `[[target#heading|alias]]`. Inside tables the pipe is written `\|`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WikiLink {
    pub target: String,
    pub heading: Option<String>,
    pub alias: Option<String>,
    /// Byte range of `target` in the whole file text.
    pub target_range: Range<usize>,
    pub in_frontmatter: bool,
    pub line: usize,
}

/// A bare reference in frontmatter (`supersedes: x`, `to: x`, or any pod:// URI).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FmRef {
    pub key: String,
    pub value: String,
    pub range: Range<usize>,
    pub line: usize,
}

/// Byte ranges of fenced/indented code blocks and inline code spans.
pub fn code_ranges(body: &str) -> Vec<Range<usize>> {
    if !body.contains('`')
        && !body.contains("~~~")
        && !body.contains("    ")
        && !body.contains('\t')
    {
        return Vec::new();
    }
    let mut out = Vec::new();
    for (ev, range) in Parser::new_ext(body, Options::ENABLE_TABLES).into_offset_iter() {
        match ev {
            Event::Start(Tag::CodeBlock(_)) | Event::Code(_) => out.push(range),
            _ => {}
        }
    }
    out
}

fn inside(ranges: &[Range<usize>], at: usize) -> bool {
    ranges.iter().any(|r| r.start <= at && at < r.end)
}

pub fn parse_inner(inner: &str) -> (Range<usize>, Option<String>, Option<String>) {
    let (main, alias) = match inner.find('|') {
        Some(i) => {
            let main_end = if inner[..i].ends_with('\\') { i - 1 } else { i };
            (&inner[..main_end], Some(inner[i + 1..].to_string()))
        }
        None => (inner, None),
    };
    let (target_len, heading) = match main.find('#') {
        Some(i) => (i, Some(main[i + 1..].to_string())),
        None => (main.len(), None),
    };
    (0..target_len, heading, alias)
}

/// Wikilinks in `text[region]`, skipping code. `offset` is where `region` starts in the file.
pub fn wikilinks(file: &str, region: Range<usize>, in_frontmatter: bool) -> Vec<WikiLink> {
    let part = &file[region.clone()];
    if !part.contains("[[") {
        return Vec::new();
    }
    let code = if in_frontmatter {
        Vec::new()
    } else {
        code_ranges(part)
    };
    let mut out = Vec::new();
    let mut line = crate::frontmatter::line_of(file, region.start);
    let mut counted = 0usize;
    for m in WIKILINK.captures_iter(part) {
        let whole = m.get(0).unwrap();
        if inside(&code, whole.start()) {
            continue;
        }
        line += part.as_bytes()[counted..whole.start()]
            .iter()
            .filter(|&&b| b == b'\n')
            .count();
        counted = whole.start();
        let inner = m.get(1).unwrap();
        let (t, heading, alias) = parse_inner(inner.as_str());
        let abs = region.start + inner.start();
        let target = inner.as_str()[t.clone()].to_string();
        if target.trim().is_empty() && heading.is_some() {
            continue;
        }
        out.push(WikiLink {
            target,
            heading,
            alias,
            target_range: abs + t.start..abs + t.end,
            in_frontmatter,
            line,
        });
    }
    out
}

pub fn fm_refs(file: &str, yaml: Range<usize>) -> Vec<FmRef> {
    let part = &file[yaml.clone()];
    let mut out = Vec::new();
    for m in FM_REF.captures_iter(part) {
        let v = m.get(2).unwrap();
        if v.as_str().trim().is_empty() || v.as_str().starts_with("pod://") {
            continue;
        }
        let abs = yaml.start + v.start();
        out.push(FmRef {
            key: m[1].to_string(),
            value: v.as_str().to_string(),
            range: abs..abs + v.len(),
            line: crate::frontmatter::line_of(file, abs),
        });
    }
    for m in FM_URI.find_iter(part) {
        let abs = yaml.start + m.start();
        out.push(FmRef {
            key: "uri".into(),
            value: m.as_str().to_string(),
            range: abs..abs + m.len(),
            line: crate::frontmatter::line_of(file, abs),
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn links(s: &str) -> Vec<WikiLink> {
        wikilinks(s, 0..s.len(), false)
    }

    #[test]
    fn parses_alias_heading_and_escaped_pipe() {
        let s = "a [[foo]] b [[bar#Sec|Shown]]\n| [[baz\\|alias]] | x |\n";
        let l = links(s);
        assert_eq!(l.len(), 3);
        assert_eq!(l[0].target, "foo");
        assert_eq!(
            (
                l[1].target.as_str(),
                l[1].heading.as_deref(),
                l[1].alias.as_deref()
            ),
            ("bar", Some("Sec"), Some("Shown"))
        );
        assert_eq!(
            (l[2].target.as_str(), l[2].alias.as_deref(), l[2].line),
            ("baz", Some("alias"), 2)
        );
        assert_eq!(&s[l[2].target_range.clone()], "baz");
    }

    #[test]
    fn skips_code() {
        let s = "`[[no]]`\n```\n[[nope]]\n```\n[[yes]]";
        let l = links(s);
        assert_eq!(
            l.iter().map(|l| l.target.as_str()).collect::<Vec<_>>(),
            ["yes"]
        );
        assert_eq!(l[0].line, 5);
    }

    #[test]
    fn frontmatter_refs() {
        let s = "supersedes: old-doc\nsuperseded_by: \"[[x]]\"\nedges:\n  - kind: cites\n    to: law/a.md\nevidence_refs:\n  - pod://archway/evidence/e.md\n";
        let r = fm_refs(s, 0..s.len());
        let vals: Vec<_> = r
            .iter()
            .map(|r| (r.key.as_str(), r.value.as_str()))
            .collect();
        assert_eq!(
            vals,
            [
                ("supersedes", "old-doc"),
                ("to", "law/a.md"),
                ("uri", "pod://archway/evidence/e.md")
            ]
        );
    }
}
