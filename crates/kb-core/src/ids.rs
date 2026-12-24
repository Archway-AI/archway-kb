use sha2::{Digest, Sha256};

/// Deterministic UUIDv7-shaped id: SHA-256 of the parts, with the version and
/// variant bits set so it passes the contract's UUIDv7 CHECK.
pub fn derived_id(parts: &[&str]) -> String {
    let mut h = Sha256::new();
    for p in parts {
        h.update((p.len() as u64).to_le_bytes());
        h.update(p.as_bytes());
    }
    let d = h.finalize();
    let mut b = [0u8; 16];
    b.copy_from_slice(&d[..16]);
    b[6] = 0x70 | (b[6] & 0x0f);
    b[8] = 0x80 | (b[8] & 0x3f);
    uuid::Uuid::from_bytes(b).hyphenated().to_string()
}

pub fn new_id() -> String {
    uuid::Uuid::now_v7().hyphenated().to_string()
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let d = Sha256::digest(bytes);
    let mut s = String::with_capacity(64);
    for b in d {
        s.push_str(&format!("{b:02x}"));
    }
    s
}

pub fn pod_id(org_id: &str, slug: &str) -> String {
    derived_id(&["pod", org_id, slug])
}

pub fn doc_id(org_id: &str, pod: &str, lane: &str, path: &str) -> String {
    derived_id(&["doc", org_id, pod, lane, path])
}

pub fn chunk_id(doc_id: &str, ord: usize) -> String {
    derived_id(&["chunk", doc_id, &ord.to_string()])
}

pub const DEFAULT_ORG_SEED: &str = "archway-kb/local-org";

pub fn default_org_id() -> String {
    derived_id(&["org", DEFAULT_ORG_SEED])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::patterns::UUIDV7;

    #[test]
    fn derived_ids_are_valid_uuidv7_and_stable() {
        let a = doc_id("o", "archway", "law", "a.md");
        assert!(UUIDV7.is_match(&a), "{a}");
        assert_eq!(a, doc_id("o", "archway", "law", "a.md"));
        assert_ne!(a, doc_id("o", "archway", "law", "b.md"));
        assert!(UUIDV7.is_match(&new_id()));
        assert!(UUIDV7.is_match(&default_org_id()));
    }
}
