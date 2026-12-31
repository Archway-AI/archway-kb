# @archwayai/kb-codemods

Deterministic codemods that repair common Markdown wiki pathologies and move the wiki into the `archway.kb.v1` pod layout. They run offline. They make no network calls and use no LLM. The same input always gives the same bytes.

## Safety model

- **Dry-run is the default.** Without `--apply`, nothing under `--vault` is written. The JSON report holds the full change plan.
- **Never guess.** A broken link is retargeted only when exactly one document in the pod matches. Zero matches is reported as `dangling`, more than one as `ambiguous`. Unknown status values, unknown folders, lane conflicts and slug collisions go to the review list untouched.
- **Minimal diffs.** A file is rewritten only when it changes. In frontmatter, only the entry that changed is re-rendered; every other line keeps its bytes.
- **Journaled apply.** Before writing, `--apply` saves every touched file's prior content to `<vault>/.kb-codemods/journal/`. Then it writes each file to a temp path and renames it into place. It refuses to write if a file changed on disk since it was read. `rollback` restores the latest run, then renames its journal from `.json` to `.rolled-back` under `.kb-codemods/journal/` and keeps it as an audit receipt.
- **Confined to the vault.** Symlinks inside the vault are never read or written through. The walk lists them in the report as `symlinksSkipped`. `--apply` and `rollback` stop before the first write if any target path is not a plain relative path, leaves the vault, or passes through a symlink. `--journal` must be a `.json` file name in `.kb-codemods/journal/`.
- **Idempotent.** A second run changes nothing (`git status` stays clean).

`<vault>/.kb-codemods/redirects.json` maps old paths to new ones after a migration. Commit it. Do not commit `journal/`: it holds full copies of the pages. Add `.kb-codemods/journal/` to the vault's `.gitignore`.

## Usage

```sh
node packages/kb-codemods/src/cli.ts <command> --vault ~/my-vault/Wiki [--dry-run | --apply] [--json]
node packages/kb-codemods/src/cli.ts migrate-wiki-layout --vault ~/my-vault/Wiki --pod my-kb
```

| Command | What it does |
| --- | --- |
| `normalize-lifecycle` | Maps legacy `status`/`lifecycle` strings to `draft \| proposed \| active \| superseded \| retired` (table in `src/lifecycle.ts`). Flags zombie-active pages (supersession or deprecation markers in the first 3 KB). With `--apply-safe-supersessions`, a zombie page is marked `superseded` only if its marker or `superseded_by` resolves to exactly one page. Unwraps a one-element `superseded_by: [target]` list to a string; flags longer lists and maps as `malformed_superseded_by`. |
| `repair-links-and-edges` | Escapes `[[Target\|Alias]]` pipes inside tables and unescapes them outside. Normalizes `edges:`, `relates_to:`, `fed_by:`, `supersedes:` and `superseded_by:` targets to canonical IDs. Retargets case-changed or folder-moved links that have exactly one match. Rewrites the legacy list form of `edges:` (`{ type, target }` objects and bare strings) to archway.kb.v1 `{ kind, to }`: the legacy type maps through `EDGE_KIND_MAP` in `src/links.ts` (unknown types become `related`), each `to` is written as Rust `canonical_ref` spells it (`[[law/x/y]]` for a document, lowercased when it does not resolve; lowercase `pod://...`; other URLs untouched), and repeated `(kind, to)` pairs are dropped. An unresolved target is reported but still converted. |
| `split-append-logs` | For law pages of at least `--min-bytes` (15360) with at least `--min-dated-headers` (2) `##`/`###` `YYYY-MM-DD` sections: keeps the latest `--keep-latest` (1) section and moves the older ones, byte for byte, to `[Wiki/]Logs/<slug>-log.md`, or `<pod>/evidence/logs/<slug>-log.md` for migrated pages (`lane: evidence`). It skips interleaved or out-of-order logs and says why. |
| `migrate-wiki-layout` | Moves `[Wiki/]<Folder>/<Name>.md` to `<pod>/<law\|evidence>/<category>/<slug>.md` using the folder rules in `src/rules.ts`. Fills missing `title`, `type`, `lane`, `pod`, `authority` (from `owner`, else `<pod>/<category>`) and `clearance` (`general`, raised by `confidential`/`restricted` tags). Rewrites every link and edge that pointed at a moved page and records redirects. On migrated and pod-layout pages, a `scope` padded with whitespace is trimmed, a `scope` that is not `company`, `team:<id>` or `personal:<id>` becomes `company` (the original goes to `legacy_scope`), and a `tldr` over 500 characters is collapsed and cut at the last sentence, or at the last word with `...`. Backward-compatible alias: `migrate-keystone-layout` runs the same codemod and shares the same journal format. |
| `scaffold-tldr-and-answers` | For active hub/adr/sop/runbook pages missing `tldr` or `answers`: drafts stubs from the first prose paragraph and from `##` headings that end in `?`. The stubs go to a review pack (`--review-pack <file>`, or the report). It never writes into the vault. |
| `all` | Runs the five codemods in the order above, then audits before vs after. |
| `audit-report` | Read-only. Compares current queue counts with what `all` would leave, plus gold survival (`--gold <file>`). |
| `rollback` | Restores the files from the latest journal (or `--journal <name>`). |
| `manifest` | Prints the sha256 tree manifest of the vault. |

`--report`, `--markdown` and `--review-pack` must point outside the vault, compared after resolving symlinks, and must not be symlinks. `--pod` (default `archway`) names the pod for legacy pages.

A gold manifest is a JSON array of refs, or `{ "entries": [...] }`. A ref survives when it resolves to exactly one page by path, pod-relative path, redirect, title or alias, and any `superseded_by` chain from there resolves too.

## Reports

Each fixed defect is an `edit` with a `queue`. Each defect left for a person is a `finding`. The audit counts both, per queue, on the before and after snapshots:

`lifecycle_drift`, `zombie_active`, `link_defects`, `append_logs`, `missing_answer_card`, `legacy_layout`.

Reports contain vault-relative paths only.

## Proofs

```sh
pnpm --filter @archwayai/kb-codemods test      # mini fixture + 500-file synthetic vault
node packages/kb-codemods/scripts/bench.ts     # 1,500 files / 24 MiB: dry-run purity, timed applies, second-run git status
node packages/kb-codemods/scripts/generate-vault.ts --out <empty dir> --gold <file>
```

The synthetic vault is generated from word lists with a seeded PRNG. It contains no real data.

## Limits

- Only top-level folders in `FOLDER_RULES` migrate. Anything else is reported as `unknown_folder`.
- `Clients/` is never migrated, and no codemod edits a `Clients/` page, not even its links to pages that move. Client pages belong in their own `shared` pods (for example `pod://globex/...` or `pod://northstar-cdp/...`), each in its own repository, not in the hub's `primary` pod. `migrate-wiki-layout` still reports each one as `unknown_folder`.
- Frontmatter that is not a plain YAML mapping of top-level keys (anchors, merge keys, complex keys) is reported as `malformed_frontmatter` and left alone.
- Attachments (non-`.md` files) are not moved. Links to them are not checked.
- Files that are not valid UTF-8 are skipped and listed in `summary.filesSkipped`.
