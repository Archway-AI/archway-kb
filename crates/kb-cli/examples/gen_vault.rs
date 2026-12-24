//! Deterministic synthetic vault shaped like a typical multi-pod engineering wiki: ~1,500 files, ~24 MB,
//! ~16k wikilinks, 300+ append-logs, supersession chains, tables with `\|`
//! links, four pods including a personal one. No real data.
//!
//! cargo run --release -p kb-cli --example gen_vault -- <out-dir> [files]

use std::fmt::Write as _;
use std::path::Path;

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
    fn pick<'a>(&mut self, xs: &'a [&'a str]) -> &'a str {
        xs[self.below(xs.len())]
    }
}

const WORDS: &[&str] = &[
    "refund",
    "policy",
    "customer",
    "segment",
    "audience",
    "warehouse",
    "pipeline",
    "contract",
    "renewal",
    "invoice",
    "ledger",
    "resort",
    "booking",
    "loyalty",
    "member",
    "points",
    "campaign",
    "email",
    "journey",
    "consent",
    "privacy",
    "retention",
    "schema",
    "event",
    "identity",
    "profile",
    "merge",
    "suppression",
    "deliverability",
    "sender",
    "domain",
    "approval",
    "escalation",
    "owner",
    "deadline",
    "quarter",
    "budget",
    "forecast",
    "margin",
    "pricing",
    "discount",
    "inventory",
    "fulfillment",
    "shipping",
    "return",
    "exchange",
    "warranty",
    "support",
    "ticket",
    "incident",
    "postmortem",
    "runbook",
    "deploy",
    "rollback",
    "migration",
    "index",
    "search",
    "latency",
    "throughput",
    "capacity",
    "vendor",
    "onboarding",
    "handoff",
    "review",
    "decision",
    "rationale",
    "evidence",
    "metric",
    "dashboard",
    "attribution",
    "conversion",
    "churn",
    "cohort",
    "experiment",
    "variant",
    "holdout",
    "baseline",
    "target",
    "governance",
    "lifecycle",
    "supersession",
    "boundary",
    "clearance",
    "scope",
    "authority",
    "steward",
    "audit",
    "compliance",
];
const TYPES: &[&str] = &[
    "policy", "decision", "runbook", "spec", "note", "meeting", "ticket", "report",
];
const POD_SPLIT: &[(&str, usize)] = &[
    ("archway", 80),
    ("client-northstar", 13),
    ("client-acme", 4),
    ("personal-sam", 3),
];

fn sentence(r: &mut Rng, n: usize) -> String {
    let mut s = String::new();
    for i in 0..n {
        if i > 0 {
            s.push(' ');
        }
        s.push_str(r.pick(WORDS));
    }
    let mut c = s.chars();
    c.next()
        .map(|f| f.to_uppercase().collect::<String>() + c.as_str())
        .unwrap_or_default()
        + "."
}

fn paragraph(r: &mut Rng, bytes: usize) -> String {
    let mut p = String::new();
    while p.len() < bytes {
        let n = 8 + r.below(10);
        p.push_str(&sentence(r, n));
        p.push(' ');
    }
    p.trim_end().to_string()
}

struct Doc {
    pod: String,
    lane: &'static str,
    path: String,
    stem: String,
    title: String,
    log: bool,
}

fn main() {
    let mut args = std::env::args().skip(1);
    let out = args.next().expect("usage: gen_vault <out-dir> [files]");
    let total: usize = args.next().map(|s| s.parse().unwrap()).unwrap_or(1500);
    let root = Path::new(&out);
    let mut r = Rng(0x9e37_79b9_7f4a_7c15);

    let mut docs: Vec<Doc> = Vec::new();
    for (pod, pct) in POD_SPLIT {
        let n = total * pct / 100
            + usize::from(*pod == "archway")
                * (total
                    - POD_SPLIT
                        .iter()
                        .map(|(_, p)| total * p / 100)
                        .sum::<usize>());
        for i in 0..n {
            let lane = if i % 10 < 7 { "law" } else { "evidence" };
            let dir = [
                "wiki/decisions",
                "wiki/policies",
                "wiki/runbooks",
                "logs",
                "meetings",
                "specs",
            ][i % 6];
            let stem = format!("{}-{}-{i:04}", r.pick(WORDS), r.pick(WORDS));
            let title = format!("{} {} {i}", r.pick(WORDS), r.pick(WORDS));
            let log = dir == "logs" || i % 23 == 0;
            docs.push(Doc {
                pod: pod.to_string(),
                lane,
                path: format!("{dir}/{stem}.md"),
                stem,
                title,
                log,
            });
        }
    }
    let by_pod = |pod: &str| {
        docs.iter()
            .enumerate()
            .filter(|(_, d)| d.pod == pod)
            .map(|(i, _)| i)
            .collect::<Vec<_>>()
    };
    let pods: std::collections::HashMap<String, Vec<usize>> = POD_SPLIT
        .iter()
        .map(|(p, _)| (p.to_string(), by_pod(p)))
        .collect();

    let mut links = 0usize;
    let mut bytes = 0usize;
    let mut logs = 0usize;
    for (i, d) in docs.iter().enumerate() {
        let same = &pods[&d.pod];
        let mut link = |r: &mut Rng, style: usize| -> String {
            links += 1;
            let t = &docs[same[r.below(same.len())]];
            let target = if t.stem == d.stem { &docs[same[0]] } else { t };
            let (x, y) = (&target.stem, &target.title);
            match style % 4 {
                0 => format!("[[{x}]]"),
                1 => format!("[[{x}|{y}]]"),
                2 => format!("[[{x}#Context]]"),
                _ => format!("[[{x}\\|{y}]]"),
            }
        };
        let idx_in_pod = same.iter().position(|&j| j == i).unwrap();
        let superseded = d.lane == "law"
            && idx_in_pod % 17 == 5
            && idx_in_pod + 1 < same.len()
            && docs[same[idx_in_pod + 1]].lane == "law";
        let lifecycle = if superseded {
            "superseded"
        } else if idx_in_pod % 29 == 3 {
            "draft"
        } else {
            "active"
        };
        let mut fm = format!(
            "---\ntitle: {}\ntype: {}\nauthority: {}\nlifecycle: {lifecycle}\nclearance: {}\ntldr: {}\n",
            d.title,
            TYPES[i % TYPES.len()],
            r.pick(&["ops", "eng", "finance", "legal"]),
            ["general", "general", "general", "confidential"][i % 4],
            sentence(&mut r, 12)
        );
        if superseded {
            let _ = writeln!(
                fm,
                "superseded_by: \"[[{}]]\"",
                docs[same[idx_in_pod + 1]].stem
            );
        }
        if i % 5 == 0 {
            let _ = writeln!(fm, "governs_contracts: [{}-api]", r.pick(WORDS));
        }
        let _ = writeln!(
            fm,
            "edges:\n  - kind: cites\n    to: \"{}\"\n  - kind: related\n    to: \"{}\"",
            link(&mut r, 0),
            link(&mut r, 0)
        );
        fm.push_str("---\n");

        let mut body = format!(
            "# {}\n\n{}\n\n## Context\n\n",
            d.title,
            paragraph(&mut r, 400)
        );
        let target = if d.log {
            26_000 + r.below(8_000)
        } else {
            9_000 + r.below(6_000)
        };
        let mut section = 0;
        while body.len() < target {
            section += 1;
            if d.log {
                let _ = writeln!(
                    body,
                    "## 2026-{:02}-{:02} {}\n",
                    1 + section % 12,
                    1 + section % 28,
                    r.pick(WORDS)
                );
            } else {
                let _ = writeln!(body, "## {} {}\n", r.pick(WORDS), section);
                if section % 3 == 0 {
                    let _ = writeln!(body, "### {} detail\n", r.pick(WORDS));
                }
            }
            let mut p = paragraph(&mut r, 700);
            if r.below(target / 750) < 8 {
                let at = p[..p.len() / 2].rfind(' ').unwrap_or(0);
                let l = link(&mut r, section);
                p.insert_str(at, &format!(" {l}"));
            }
            body.push_str(&p);
            body.push_str("\n\n");
            if section % 9 == 0 {
                let l = link(&mut r, 3);
                let _ = writeln!(
                    body,
                    "| field | link |\n|---|---|\n| {} | {l} |\n",
                    r.pick(WORDS)
                );
            }
            if section % 7 == 0 {
                body.push_str("```sh\narchway-kb search \"[[not-a-link]]\"\n```\n\n");
            }
        }
        logs += usize::from(d.log);
        let text = fm + &body;
        bytes += text.len();
        let p = root.join(&d.pod).join(d.lane).join(&d.path);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, text).unwrap();
    }
    println!(
        "{{\"files\": {}, \"bytes\": {bytes}, \"wikilinks\": {links}, \"append_logs\": {logs}}}",
        docs.len()
    );
}
