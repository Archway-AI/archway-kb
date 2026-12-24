//! Benchmarks the release `archway-kb` binary on a vault from `gen_vault`.
//! Every number is wall time for a fresh process (startup included) and peak
//! RSS from `/usr/bin/time -l`. The hybrid arm uses the real HTTP embedder
//! adapter against a loopback stub (hashed bag of words, 1024d): it measures
//! the engine (HTTP round trip, sqlite-vec KNN, RRF), not model inference.
//!
//! cargo run --release -p kb-cli --example bench -- <vault> [runs]

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Instant;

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
    "schema",
    "identity",
    "suppression",
    "deliverability",
    "escalation",
    "pricing",
    "inventory",
    "shipping",
    "warranty",
    "incident",
    "runbook",
    "rollback",
    "migration",
    "latency",
    "vendor",
    "decision",
    "evidence",
    "attribution",
    "churn",
    "cohort",
    "governance",
];

fn bin() -> PathBuf {
    let exe = std::env::current_exe().unwrap();
    exe.parent().unwrap().parent().unwrap().join("archway-kb")
}

struct Sample {
    ms: f64,
    rss_mb: f64,
    stdout: String,
    ok: bool,
}

fn run(args: &[&str]) -> Sample {
    let t = Instant::now();
    let out = Command::new("/usr/bin/time")
        .arg("-l")
        .arg(bin())
        .args(args)
        .output()
        .unwrap();
    let ms = t.elapsed().as_secs_f64() * 1000.0;
    let err = String::from_utf8_lossy(&out.stderr);
    let rss = err
        .lines()
        .find(|l| l.contains("maximum resident set size"))
        .and_then(|l| l.split_whitespace().next())
        .and_then(|n| n.parse::<f64>().ok())
        .unwrap_or(0.0);
    Sample {
        ms,
        rss_mb: rss / 1_048_576.0,
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        ok: out.status.success(),
    }
}

fn stats(name: &str, xs: &[Sample]) -> serde_json::Value {
    let mut ms: Vec<f64> = xs.iter().map(|s| s.ms).collect();
    ms.sort_by(f64::total_cmp);
    let pct = |p: f64| ms[((p * ms.len() as f64).ceil() as usize).clamp(1, ms.len()) - 1];
    let rss = xs.iter().map(|s| s.rss_mb).fold(0.0, f64::max);
    let v = serde_json::json!({
        "name": name, "runs": ms.len(), "p50_ms": pct(0.50), "p95_ms": pct(0.95), "max_ms": pct(1.0),
        "peak_rss_mb": rss, "all_ok": xs.iter().all(|s| s.ok),
    });
    println!("{v}");
    v
}

fn queries(n: usize) -> Vec<String> {
    let mut s = 0x2545_f491_4f6c_dd1du64;
    let mut next = || {
        s ^= s << 13;
        s ^= s >> 7;
        s ^= s << 17;
        s as usize
    };
    (0..n)
        .map(|_| {
            (0..2 + next() % 3)
                .map(|_| WORDS[next() % WORDS.len()])
                .collect::<Vec<_>>()
                .join(" ")
        })
        .collect()
}

fn stub_vector(text: &str) -> Vec<f32> {
    let mut v = vec![0f32; 1024];
    for w in text
        .to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| w.len() > 2)
    {
        let h = w.bytes().fold(0xcbf2_9ce4_8422_2325u64, |h, b| {
            (h ^ b as u64).wrapping_mul(0x100_0000_01b3)
        });
        v[(h % 1024) as usize] += 1.0;
    }
    let n = v.iter().map(|x| x * x).sum::<f32>().sqrt().max(1e-6);
    v.iter().map(|x| x / n).collect()
}

/// Minimal OpenAI-compatible `/embeddings` server on loopback, keep-alive aware.
fn stub_embedder() -> u16 {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for conn in l.incoming().flatten() {
            std::thread::spawn(move || {
                let mut r = BufReader::new(conn.try_clone().unwrap());
                let mut w = conn;
                loop {
                    let mut len = 0usize;
                    let mut line = String::new();
                    loop {
                        line.clear();
                        if r.read_line(&mut line).unwrap_or(0) == 0 {
                            return;
                        }
                        if line == "\r\n" {
                            break;
                        }
                        if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                            len = v.trim().parse().unwrap_or(0);
                        }
                    }
                    let mut body = vec![0u8; len];
                    if r.read_exact(&mut body).is_err() {
                        return;
                    }
                    let req: serde_json::Value = serde_json::from_slice(&body).unwrap_or_default();
                    let data: Vec<_> = req["input"]
                        .as_array()
                        .map(|a| a.iter().enumerate().map(|(i, t)| serde_json::json!({"index": i, "embedding": stub_vector(t.as_str().unwrap_or(""))})).collect())
                        .unwrap_or_default();
                    let out = serde_json::json!({ "data": data }).to_string();
                    let _ = write!(
                        w,
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{out}",
                        out.len()
                    );
                }
            });
        }
    });
    port
}

fn main() {
    let mut args = std::env::args().skip(1);
    let vault = PathBuf::from(args.next().expect("usage: bench <vault> [runs]"));
    let runs: usize = args.next().map(|s| s.parse().unwrap()).unwrap_or(100);
    let v = vault.to_str().unwrap();
    let db_lex = vault.join(".archway-kb/bench-lexical.db");
    let db_hyb = vault.join(".archway-kb/bench-hybrid.db");
    for p in [&db_lex, &db_hyb] {
        for ext in ["", "-wal", "-shm", ".state.json"] {
            let _ = std::fs::remove_file(format!("{}{ext}", p.display()));
        }
    }
    let lex = db_lex.to_str().unwrap();
    let mut results = Vec::new();

    let lint: Vec<Sample> = (0..20)
        .map(|_| run(&["--vault", v, "--json", "lint"]))
        .collect();
    let report: serde_json::Value = serde_json::from_str(&lint[0].stdout).unwrap();
    println!(
        "{}",
        serde_json::json!({"lint_summary": {"files": report["files"], "errors": report["errors"], "warnings": report["warnings"], "wikilinks": report["wikilinks"]}})
    );
    results.push(stats("lint --json", &lint));

    let full = run(&["--vault", v, "--db", lex, "--json", "index", "--full"]);
    println!("{}", full.stdout.trim());
    results.push(stats("index --full (lexical)", &[full]));

    let target = std::fs::read_dir(vault.join("archway/law/wiki/policies"))
        .unwrap()
        .flatten()
        .next()
        .unwrap()
        .path();
    let mut inc = Vec::new();
    for i in 0..20 {
        let mut f = std::fs::OpenOptions::new()
            .append(true)
            .open(&target)
            .unwrap();
        writeln!(f, "\nBench edit {i} on the renewal escalation runbook.").unwrap();
        let s = run(&["--vault", v, "--db", lex, "--json", "index"]);
        let r: serde_json::Value = serde_json::from_str(&s.stdout).unwrap();
        assert_eq!(
            (r["mode"].as_str(), r["indexed"].as_u64()),
            (Some("incremental"), Some(1)),
            "{}",
            s.stdout
        );
        inc.push(s);
    }
    results.push(stats("index (incremental, 1 file)", &inc));

    let qs = queries(runs);
    let lexical: Vec<Sample> = qs
        .iter()
        .map(|q| run(&["--vault", v, "--db", lex, "--json", "search", q]))
        .collect();
    results.push(stats("search (lexical floor, D-bm25)", &lexical));

    let port = stub_embedder();
    let cfg = vault.join("archway-kb.toml");
    let previous = std::fs::read_to_string(&cfg).ok();
    std::fs::write(&cfg, format!("[embedder]\nkind = \"http\"\nurl = \"http://127.0.0.1:{port}/embeddings\"\nmodel = \"stub-1024\"\ndim = 1024\n")).unwrap();
    let hyb = db_hyb.to_str().unwrap();
    let full = run(&["--vault", v, "--db", hyb, "--json", "index", "--full"]);
    println!("{}", full.stdout.trim());
    results.push(stats("index --full (hybrid, stub embedder)", &[full]));
    let hybrid: Vec<Sample> = qs
        .iter()
        .map(|q| run(&["--vault", v, "--db", hyb, "--json", "search", q]))
        .collect();
    results.push(stats("search (hybrid BM25 + dense RRF)", &hybrid));
    match previous {
        Some(p) => std::fs::write(&cfg, p).unwrap(),
        None => std::fs::remove_file(&cfg).unwrap(),
    }
    let hits = |xs: &[Sample]| {
        xs.iter()
            .filter(|s| s.stdout.contains("\"chunk_id\""))
            .count()
    };
    println!(
        "{}",
        serde_json::json!({"queries_with_hits": {"lexical": hits(&lexical), "hybrid": hits(&hybrid), "of": qs.len()}})
    );
    let out = Path::new(&vault).join(".archway-kb/bench.json");
    std::fs::write(&out, serde_json::to_string_pretty(&results).unwrap()).unwrap();
    eprintln!("wrote {}", out.display());
}
