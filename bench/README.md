# Benchmarks

`bench/results/` holds raw output from the synthetic latency benchmark for the `archway-kb` engine.

| File | What it is |
| --- | --- |
| `results/2026-12-23-apple-m-series-synthetic-1500.json` | Per-step timings (`p50_ms`, `p95_ms`, `max_ms`, `peak_rss_mb`, `runs`) |
| `results/2026-12-23-apple-m-series-synthetic-1500.log` | The full run log, including the `lint` summary and `index` reports |

## Setup

- **Hardware class:** an Apple M-series (Apple Silicon) desktop, release build.
- **Corpus:** 1,500 synthetic Markdown documents (about 24 MB, about 16,900 wikilinks, 30,252 chunks) from `crates/kb-cli/examples/gen_vault.rs`. The generator is deterministic and uses no real data.
- **Embeddings:** the lexical steps use no model. The hybrid steps use a deterministic stub embedder, so they measure the engine's dense and fusion path, not a real model.

The `git_head` in the log is the commit of the throwaway synthetic vault that the generator created for that run. It is not a commit of this repository.

## Reproduce

From the repository root:

```sh
cargo run --release -p kb-cli --example gen_vault -- /tmp/v \
  && (cd /tmp/v && git init -q && git add -A && git commit -qm v) \
  && cargo run --release -p kb-cli --example bench -- /tmp/v
```

Absolute numbers depend on the machine. Compare runs on the same hardware.

The retrieval-quality ablations in [docs/RETRIEVAL.md](../docs/RETRIEVAL.md) come from a separate internal corpus and are not reproducible from this repository.
