# Retrieval Stack, Corpus Rules & Measured Guardrails

Every retrieval choice in `archway-kb` is grounded in paired ablations and preregistered offline evaluations — never hype or unmeasured defaults.

---

## 1. The 5-Stage Retrieval Pipeline (Default `Arm A1`)

Chosen by a preregistered bake-off on an internal corpus (`p = 0.001`, byte-identical deterministic top-10 across fresh runs, `0` outbound network calls). The default is what ships in `crates/kb-store-sqlite`:

1. **Hard Pre-Filter (Zero Leaks, Zero Zombie Truth):**
   - Enforce `org_id` (`FORCE RLS`), principal `scope`/`clearance` lens, and declared `intent`:
     - `intent: "law"` → serves `lane = 'law'` and excludes `draft`/`proposed` by default.
     - `intent: "evidence"` → serves `lane = 'evidence'` (dated primary captures) with exact provenance.
     - `intent: "both"` → executes both lanes separately and returns two clearly labeled blocks (prevents settled policy and raw evidence from fighting inside one ranked list).
   - **Supersession handling:** For `superseded` documents, resolve `superseded_by` chains toward the terminal active leaf or apply strong demotion rather than blindly deleting mid-chain nodes when a chain is incomplete.
2. **Heading-Section Chunking + Deterministic Breadcrumbs:**
   - Split strictly on `H1 > H2 > H3` boundaries outside code fences; keep Markdown tables intact with headers.
   - Prepend deterministic metadata breadcrumb: `[Pod | Type | Lifecycle | Valid | Title > H2 > H3]`.
3. **Hybrid Stage 1 Fusion (RRF `k = 60`):**
   - **Local / Zero-Infra (`archway-kb` SQLite):** SQLite `FTS5` BM25 fused via RRF (`k = 60`) with **`voyage-4-nano` (`1024d` FP16, Matryoshka, unified embedding space with hosted `voyage-4-large`)**.
   - **Shared Cloud (PG 18):** `tsvector` + `pg_trgm` breadcrumb similarity (or `pg_search` BM25) fused via RRF (`k = 60`) with optional `halfvec(1024)` on `lane = 'law'` only (`<50 MB`/pod).
   - **Zero-Model Offline Floor (`D-bm25`):** Pure SQLite `FTS5` BM25 runs with zero model weights (`~12 ms` p95) for constrained or air-gapped laptops.
4. **Per-Document Diversity Cap (`DOC_CAP = 2`):**
   - Cap to at most 2 chunks per document after fusion so one long document cannot crowd out distinct relevant pages.
5. **No Cross-Encoder Reranker + Structured Section Delivery:**
   - Return the winning section(s) plus full `tldr`, `lifecycle`/`superseded_by` banner, `citation_anchor`, and `{ availability, as_of }` — never blind `text[:4800]` truncation.

---

## 2. Ablation Summary (Internal 710-Document Corpus; Not Reproducible From This Repo)

These quality numbers come from a private 710-document (17,685-chunk) corpus that cannot be published, so they cannot be reproduced from this repository. For reproducible latency numbers on a synthetic 1,500-document vault, see [bench/README.md](../bench/README.md).

| Step | Strict Hit@1 (31 ans) | Lenient Hit@1 | Recall@5 | Blind Plain-Lang (`v2`) | p95 Latency | Takeaway |
| --- | :---: | :---: | :---: | :---: | :---: | --- |
| Legacy Control (`all-MiniLM-L6-v2`, 1 vec/note, 99.6% truncated) | `9/31` | `11/31` | `13/31` | `1/10` | `1.4 ms` | Severe truncation + no lexical recall |
| + Section Chunker + Breadcrumb (`D-minilm-sec`) | `14/31` (`+5`) | `18/31` | `21/31` | — | `1.6 ms` | Eliminating truncation drives immediate lift |
| + SQLite FTS5 BM25 RRF (`AB`) | `17/31` (`+3`) | `25/31` | `23/31` | `7/10` | `13.3 ms` | Chunking + BM25 together = `+8` (62% of total gain) |
| Zero-Vector BM25 Only (`D-bm25`) | `19/31` | `23/31` | `25/31` | — | `12.2 ms` | Strong `$0`-model offline floor |
| **Winner `A1`: `voyage-4-nano` 1024d FP16 + BM25 RRF** | **`22/31` (`+5`)** | **`29/31` (93.5%)** | **`26/31`** | **`9/10`** | **`20.3 ms`** | **Adopted default** (`1024d` ties `2048d` at 33% less disk/RAM; `62.8 ms` p95 at 39,935 chunks) |
| `B1`: `Qwen3-Embedding-0.6B` 1024d + BM25 RRF | `21/31` | `28/31` | `25/31` | `9/10` | `28.8 ms` | Tied on Hit@1, lost Recall@5 tie-breaker, 2× slower build |
| `A2`/`B2`: + `Qwen3-Reranker-0.6B` (top 25) | `19/31` / `20/31` | `27/31` | `26/31` | `8/10` | **`774 ms`** | **Rejected:** hurt Hit@1 (`-3`/`-1`) and failed `300 ms` ceiling |

---

## 3. Authoring Rules That Drive Retrieval Accuracy

1. **No chronological append-logs inside `law/`.** Keep canonical pages `<=8–12 KB` representing current truth only; archive dated run logs into `evidence/` outside the `law` lane.
2. **Answer-first retrieval card at the top of every `law/` page.** Include concise plain-English `tldr:`, 2–4 jargon-free `answers:` questions, and `aliases:` so plain-language queries find specialized specs reliably.
3. **Strict 5-state `lifecycle` + explicit `supersedes` / `superseded_by` links.** Never leave deprecated pages marked `active`.
4. **Topic Hubs for crowded domains (`>=5` decisions).** Maintain one `<=4 KB` compiled truth map per domain for both human navigation and `archway-kb hydrate`.

---

## 4. Measured and Rejected (Do Not Re-Introduce Without Fresh Paired Evidence)

- **Cross-encoder reranking over top-25 (`Qwen3-Reranker-0.6B`):** Regressed Hit@1 (`-3` on A1) and added `+750 ms` p95 / `+2 GB` RAM.
- **Late chunking:** Measured `-29.8%` to `-53.2%` degradation on in-document discrimination.
- **LLM-generated contextual chunk headers:** Beaten by free deterministic metadata breadcrumbs by `+5.8 pts`.
- **Query expansion:** Regressed retrieval accuracy (`0.85 → 0.77`).
- **GraphRAG / graph DB over prose:** Zero Hit@1 gain over plain relational edges at small/medium corpus scale; breaks zero-infra floor.
- **Extraction-on-write memory systems (`mem0`, `Graphiti`, `Cognee`):** Measured `16–22 pts` worse than verbatim chunks; conflates ephemeral memory with governed curation.
- **Vectorizing source code or raw tool stdout:** Code belongs in AST/SCIP + trigram/BM25 code intelligence and sanitized session conclusions in pure BM25 FTS5, both outside this repository and never in the knowledge index.
