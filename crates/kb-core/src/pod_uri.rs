use crate::model::{Lane, PodKind};
use crate::patterns::{POD_URI, POD_URI_MAX};
use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PodUri {
    pub pod: String,
    pub lane: Lane,
    pub path: String,
}

impl PodUri {
    pub fn parse(uri: &str) -> Option<Self> {
        if uri.len() > POD_URI_MAX {
            return None;
        }
        let m = POD_URI.captures(uri)?;
        Some(Self {
            pod: m[1].to_string(),
            lane: Lane::parse(&m[3])?,
            path: m[4].to_string(),
        })
    }
}

impl std::fmt::Display for PodUri {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "pod://{}/{}/{}", self.pod, self.lane, self.path)
    }
}

/// The kind of a pod no hub assigned one: `archway` is primary, `personal` and
/// `personal-*` are personal, everything else is shared.
pub fn infer_pod_kind(slug: &str) -> PodKind {
    if slug == "archway" {
        PodKind::Primary
    } else if slug == "personal" || slug.starts_with("personal-") {
        PodKind::Personal
    } else {
        PodKind::Shared
    }
}

pub fn pod_kind_of(slug: &str) -> PodKind {
    infer_pod_kind(slug)
}

/// Same pod, or primary -> shared. Everything else is rejected.
pub fn pod_link_allowed_by_kind(
    src_pod: &str,
    src_kind: PodKind,
    dst_pod: &str,
    dst_kind: PodKind,
) -> bool {
    src_pod == dst_pod || (src_kind == PodKind::Primary && dst_kind == PodKind::Shared)
}

/// Each pod's kind as the hub assigned it; a pod missing here gets [`infer_pod_kind`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PodKinds(BTreeMap<String, PodKind>);

impl PodKinds {
    pub fn of(&self, slug: &str) -> PodKind {
        self.0
            .get(slug)
            .copied()
            .unwrap_or_else(|| infer_pod_kind(slug))
    }

    pub fn link_allowed(&self, src_pod: &str, dst_pod: &str) -> bool {
        pod_link_allowed_by_kind(src_pod, self.of(src_pod), dst_pod, self.of(dst_pod))
    }
}

impl FromIterator<(String, PodKind)> for PodKinds {
    fn from_iter<I: IntoIterator<Item = (String, PodKind)>>(iter: I) -> Self {
        Self(iter.into_iter().collect())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkVerdict {
    Allowed,
    MalformedUri,
    NotAllowed,
}

pub fn check_pod_link(src: &str, dst: &str, kinds: &PodKinds) -> LinkVerdict {
    match (PodUri::parse(src), PodUri::parse(dst)) {
        (Some(s), Some(d)) if kinds.link_allowed(&s.pod, &d.pod) => LinkVerdict::Allowed,
        (Some(_), Some(_)) => LinkVerdict::NotAllowed,
        _ => LinkVerdict::MalformedUri,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::patterns::is_pod_slug;
    use serde_json::Value;

    const FIXTURE: &str =
        include_str!("../../../packages/kb-contract/fixtures/boundary-cases.json");

    #[test]
    fn reproduces_contract_boundary_fixture() {
        let v: Value = serde_json::from_str(FIXTURE).unwrap();
        for case in v["slugs"].as_array().unwrap() {
            let slug = case["slug"].as_str().unwrap();
            let valid = case["valid"].as_bool().unwrap();
            assert_eq!(is_pod_slug(slug), valid, "{slug}");
            if valid {
                assert_eq!(
                    infer_pod_kind(slug).as_str(),
                    case["kind"].as_str().unwrap(),
                    "{slug}"
                );
            }
        }
        for case in v["uris"].as_array().unwrap() {
            let uri = case["uri"].as_str().unwrap();
            assert_eq!(
                PodUri::parse(uri).is_some(),
                case["valid"].as_bool().unwrap(),
                "{uri}"
            );
        }
        for case in v["links"].as_array().unwrap() {
            let (s, d) = (case["src"].as_str().unwrap(), case["dst"].as_str().unwrap());
            let kinds: PodKinds = case["kinds"]
                .as_object()
                .into_iter()
                .flatten()
                .map(|(k, v)| (k.clone(), PodKind::parse(v.as_str().unwrap()).unwrap()))
                .collect();
            assert_eq!(
                check_pod_link(s, d, &kinds) == LinkVerdict::Allowed,
                case["allowed"].as_bool().unwrap(),
                "{s} -> {d}"
            );
        }
    }

    #[test]
    fn round_trips() {
        let u = PodUri::parse("pod://globex/evidence/tickets/t-1.md").unwrap();
        assert_eq!(u.pod, "globex");
        assert_eq!(u.lane, Lane::Evidence);
        assert_eq!(u.path, "tickets/t-1.md");
        assert_eq!(u.to_string(), "pod://globex/evidence/tickets/t-1.md");
    }

    #[test]
    fn slug_length_is_capped() {
        assert!(is_pod_slug(&"a".repeat(64)));
        assert!(!is_pod_slug(&"a".repeat(65)));
    }
}
