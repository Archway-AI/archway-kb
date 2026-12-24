#![allow(dead_code)]
use std::path::Path;

pub fn write(root: &Path, rel: &str, body: &str) {
    let p = root.join(rel);
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, body).unwrap();
}

pub fn fm(title: &str, extra: &str) -> String {
    format!("---\ntitle: {title}\ntype: policy\nauthority: ops\nlifecycle: active\n{extra}---\n")
}

/// A small vault exercising every reference form rename has to rewrite.
pub fn rename_vault(root: &Path) {
    write(
        root,
        "archway/law/policies/refunds.md",
        &format!(
            "{}# Refunds\nCustomers get refunds within 30 days.\n",
            fm("Refunds", "")
        ),
    );
    write(
        root,
        "archway/law/policies/refunds-v0.md",
        &format!(
            "{}# Old refunds\nSee the current rule.\n",
            fm("Old refunds", "").replace(
                "lifecycle: active",
                "lifecycle: superseded\nsuperseded_by: \"[[refunds]]\""
            )
        ),
    );
    write(
        root,
        "archway/law/handbook.md",
        &format!(
            "{}# Handbook\nPlain [[refunds]], aliased [[refunds|the refund rule]], headed [[refunds#Refunds]], path [[policies/refunds]], lane [[law/policies/refunds.md]].\n\n| rule | link |\n|---|---|\n| refunds | [[refunds\\|Refund policy]] |\n\n`[[refunds]]` in code stays.\n",
            fm(
                "Handbook",
                "edges:\n  - kind: cites\n    to: \"[[refunds]]\"\n  - kind: related\n    to: pod://archway/law/policies/refunds.md\n"
            )
        ),
    );
    write(
        root,
        "archway/evidence/tickets/t-1.md",
        "---\ntitle: Ticket 1\ntype: ticket\nauthority: support\nlifecycle: active\nedges:\n  - kind: evidence\n    to: law/policies/refunds\n---\n# Ticket\nApplied [[pod://archway/law/policies/refunds.md|refunds]].\n",
    );
}
