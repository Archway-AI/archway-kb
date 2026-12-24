#![forbid(unsafe_code)]
//! archway.kb.v1 core: Markdown + frontmatter parsing, section chunking,
//! secret and pod-boundary scanning, lint, and atomic rename. No I/O beyond
//! reading and writing vault files.

pub mod analyze;
pub mod atomic;
pub mod chunk;
pub mod config;
pub mod embed;
pub mod frontmatter;
pub mod hub;
pub mod ids;
pub mod links;
pub mod lint;
pub mod model;
pub mod patterns;
pub mod pod_uri;
pub mod rename;
pub mod scaffold;
pub mod time_fmt;
pub mod user_config;
pub mod vault;
