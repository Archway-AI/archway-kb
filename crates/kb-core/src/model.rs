use serde::{Deserialize, Serialize};

pub const CONTRACT: &str = "archway.kb.v1";

macro_rules! str_enum {
    ($name:ident { $($var:ident = $s:literal),+ $(,)? }) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
        #[serde(rename_all = "snake_case")]
        pub enum $name { $($var),+ }
        impl $name {
            pub const ALL: &'static [$name] = &[$($name::$var),+];
            pub fn as_str(self) -> &'static str { match self { $($name::$var => $s),+ } }
            pub fn parse(s: &str) -> Option<Self> { match s { $($s => Some($name::$var),)+ _ => None } }
        }
        impl std::fmt::Display for $name {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { f.write_str(self.as_str()) }
        }
    };
}

str_enum!(Lifecycle { Draft = "draft", Proposed = "proposed", Active = "active", Superseded = "superseded", Retired = "retired" });
str_enum!(Lane { Law = "law", Evidence = "evidence" });
str_enum!(Clearance { General = "general", Confidential = "confidential", Restricted = "restricted" });
str_enum!(Intent { Law = "law", Evidence = "evidence", Both = "both" });
// How a pod may link: primary -> shared only, personal sealed. The hub assigns
// a kind when it mounts a pod; `pod_uri::infer_pod_kind` is the fallback.
str_enum!(PodKind { Primary = "primary", Shared = "shared", Personal = "personal" });
str_enum!(EdgeKind { Cites = "cites", Supersedes = "supersedes", Governs = "governs", Evidence = "evidence", Related = "related" });
str_enum!(DeclineCode {
    MissingBusinessRule = "missing_business_rule",
    WrongJudgment = "wrong_judgment",
    WrongToneOrCreative = "wrong_tone_or_creative",
    BadOrStaleData = "bad_or_stale_data",
    TimingOnly = "timing_only",
});
str_enum!(QuarantineReason {
    Malformed = "malformed",
    Oversized = "oversized",
    RawSecret = "raw_secret",
    PersonalPath = "personal_path",
    PodBoundary = "pod_boundary",
});

impl Intent {
    pub fn includes(self, lane: Lane) -> bool {
        matches!(
            (self, lane),
            (Intent::Both, _) | (Intent::Law, Lane::Law) | (Intent::Evidence, Lane::Evidence)
        )
    }
}

/// `KbDocumentMeta` from the contract, field for field and in contract order.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DocMeta {
    pub id: String,
    pub pod_id: String,
    pub path: String,
    pub title: String,
    pub tldr: String,
    pub answers: Vec<String>,
    pub aliases: Vec<String>,
    #[serde(rename = "type")]
    pub doc_type: String,
    pub lifecycle: Lifecycle,
    pub lane: Lane,
    pub authority: String,
    pub scope: String,
    pub clearance: Clearance,
    pub valid_from: Option<String>,
    pub valid_until: Option<String>,
    pub supersedes: Option<String>,
    pub superseded_by: Option<String>,
    pub governs_contracts: Vec<String>,
    pub governs_symbols: Vec<String>,
    pub evidence_refs: Vec<String>,
}
