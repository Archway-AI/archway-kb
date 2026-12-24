use crate::Store;
use crate::api::{KbError, KbResult, PrincipalLens};
use kb_core::config::PrincipalConfig;
use kb_core::model::{Clearance, PodKind};

/// What a principal may see. Everything outside it looks missing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Lens {
    pub principal: String,
    pub pods: Vec<String>,
    pub scopes: Vec<String>,
    pub clearance: Clearance,
    /// May accept or decline proposals.
    pub can_decide: bool,
    /// May see `debug/search` stage scores and filter counts.
    pub can_debug: bool,
}

impl Lens {
    pub fn clearances(&self) -> Vec<&'static str> {
        Clearance::ALL
            .iter()
            .filter(|c| **c <= self.clearance)
            .map(|c| c.as_str())
            .collect()
    }

    pub fn allows(&self, pod: &str, scope: &str, clearance: Clearance) -> bool {
        self.pods.iter().any(|p| p == pod)
            && self.scopes.iter().any(|s| s == scope)
            && clearance <= self.clearance
    }

    pub fn as_principal_lens(&self) -> PrincipalLens {
        PrincipalLens {
            principal: self.principal.clone(),
            scopes: self.scopes.clone(),
            clearance: self.clearance,
        }
    }

    /// Narrow to a simulated lens: scopes intersect, clearance takes the lower,
    /// pods and capabilities stay the caller's.
    pub fn clamp(&self, sim: &PrincipalLens) -> KbResult<Lens> {
        let scopes: Vec<String> = sim
            .scopes
            .iter()
            .filter(|s| self.scopes.contains(s))
            .cloned()
            .collect();
        if scopes.is_empty() {
            return Err(KbError::BadRequest(
                "lens.scopes do not overlap the caller's scopes".into(),
            ));
        }
        Ok(Lens {
            principal: sim.principal.clone(),
            pods: self.pods.clone(),
            scopes,
            clearance: sim.clearance.min(self.clearance),
            can_decide: self.can_decide,
            can_debug: self.can_debug,
        })
    }
}

impl Store {
    /// `lensForPrincipal`: expand `*` to every primary and shared pod in the
    /// index, by the kind the hub stored. Personal pods are visible only when named.
    pub fn lens(&self, p: &PrincipalConfig) -> KbResult<Lens> {
        let mut stmt = self
            .conn
            .prepare_cached("SELECT slug, kind FROM kb_pods ORDER BY slug")?;
        let rows: Vec<(String, String)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<_, _>>()?;
        let wild = p.pods.iter().any(|w| w == "*");
        let mut pods: Vec<String> = rows
            .into_iter()
            .filter(|(s, kind)| {
                p.pods.iter().any(|w| w == s) || (wild && kind != PodKind::Personal.as_str())
            })
            .map(|(s, _)| s)
            .collect();
        pods.dedup();
        Ok(Lens {
            principal: p.name.clone(),
            pods,
            scopes: p.scopes.clone(),
            clearance: p.clearance,
            can_decide: p.can_decide,
            can_debug: p.can_debug,
        })
    }
}
