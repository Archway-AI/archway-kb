use std::ops::Range;

/// Where the YAML block sits in the file. `yaml` excludes the `---` fences;
/// `body` starts after the closing fence's line break.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Split {
    pub yaml: Option<Range<usize>>,
    pub body: Range<usize>,
}

pub fn split(text: &str) -> Split {
    let all = Split {
        yaml: None,
        body: 0..text.len(),
    };
    let first_end = match text.find('\n') {
        Some(i) => i,
        None => return all,
    };
    if text[..first_end].trim_end_matches('\r') != "---" {
        return all;
    }
    let start = first_end + 1;
    let mut pos = start;
    while pos <= text.len() {
        let end = text[pos..].find('\n').map_or(text.len(), |i| pos + i);
        let line = text[pos..end].trim_end_matches('\r');
        if line == "---" || line == "..." {
            let body_start = (end + 1).min(text.len());
            return Split {
                yaml: Some(start..pos),
                body: body_start..text.len(),
            };
        }
        if end == text.len() {
            break;
        }
        pos = end + 1;
    }
    all
}

pub fn line_of(text: &str, offset: usize) -> usize {
    text.as_bytes()[..offset.min(text.len())]
        .iter()
        .filter(|&&b| b == b'\n')
        .count()
        + 1
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_frontmatter() {
        let t = "---\ntitle: A\n---\n# Body\n";
        let s = split(t);
        assert_eq!(&t[s.yaml.clone().unwrap()], "title: A\n");
        assert_eq!(&t[s.body], "# Body\n");
        assert_eq!(split("# no fm").yaml, None);
        assert_eq!(split("---\nunterminated").yaml, None);
        let crlf = "---\r\na: 1\r\n---\r\nx";
        assert_eq!(&crlf[split(crlf).body], "x");
    }
}
