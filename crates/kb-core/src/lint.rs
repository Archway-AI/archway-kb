use crate::analyze::{Analysis, Issue, Severity, analyze};
use crate::model::CONTRACT;
use crate::vault::Vault;
use rayon::prelude::*;
use serde::Serialize;

#[derive(Debug, Serialize)]
pub struct LintReport {
    pub contract: &'static str,
    pub files: usize,
    pub errors: usize,
    pub warnings: usize,
    pub wikilinks: usize,
    pub issues: Vec<Issue>,
}

/// Every per-document check plus orphans (no inbound link or edge from another document).
pub fn lint(vault: &Vault) -> (LintReport, Vec<Analysis>) {
    let resolver = vault.resolver();
    let kinds = vault.pod_kinds();
    let analyses: Vec<Analysis> = vault
        .docs
        .par_iter()
        .map(|d| analyze(d, &vault.org_id, &resolver, &kinds))
        .collect();
    let mut inbound = vec![0usize; vault.docs.len()];
    for (i, a) in analyses.iter().enumerate() {
        for &j in &a.outbound {
            if j != i {
                inbound[j] += 1;
            }
        }
    }
    let mut issues: Vec<Issue> = analyses
        .iter()
        .flat_map(|a| a.issues.iter().cloned())
        .collect();
    for rel in &vault.symlinks {
        issues.push(Issue {
            path: rel.clone(),
            line: 1,
            severity: Severity::Error,
            code: "symlink_forbidden",
            message: "symlinks are not allowed inside the vault; it was not followed".into(),
            blocks: None,
        });
    }
    for (i, d) in vault.docs.iter().enumerate() {
        if inbound[i] == 0 && analyses[i].outbound.is_empty() {
            issues.push(Issue {
                path: d.rel.clone(),
                line: 1,
                severity: Severity::Warning,
                code: "orphan",
                message: "no document links here and it links nowhere".into(),
                blocks: None,
            });
        }
    }
    issues.sort_by(|a, b| {
        (a.severity, &a.path, a.line, a.code).cmp(&(b.severity, &b.path, b.line, b.code))
    });
    let errors = issues
        .iter()
        .filter(|i| i.severity == Severity::Error)
        .count();
    let report = LintReport {
        contract: CONTRACT,
        files: vault.docs.len(),
        errors,
        warnings: issues.len() - errors,
        wikilinks: vault.docs.iter().map(|d| d.links.len()).sum(),
        issues,
    };
    (report, analyses)
}
