# Contributing to Archway Knowledge

Thank you for contributing to `archway-kb`. Read [ARCHITECTURE.md](ARCHITECTURE.md),
[SECURITY.md](SECURITY.md), and [AGENTS.md](AGENTS.md) before changing behavior.
Report security vulnerabilities privately through [SECURITY.md](SECURITY.md#reporting-a-vulnerability).

## Prerequisites

- **Rust 1.89 or newer** (edition 2024) with `rustfmt` and `clippy` via [rustup](https://rustup.rs/).
- **Node.js 22.18 or newer** and **pnpm 10** (`corepack enable` activates the version pinned in `package.json`).
- **Git**, used by incremental indexing and repository tests.

Rust alone is enough to build and test the `archway-kb` binary. Node.js and pnpm are required for `packages/kb-contract`, `packages/kb-codemods`, and `apps/studio`.

## Build and test

Run these commands from the repository root. They match `.github/workflows/ci.yml`.

Rust workspace (`crates/kb-core`, `crates/kb-store-sqlite`, `crates/kb-server`, `crates/kb-cli`):

```sh
cargo fmt --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --locked
```

TypeScript workspace (`packages/kb-contract`, `packages/kb-codemods`, `apps/studio`):

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

## Architecture and clean-room rules

- Keep the hard boundaries documented in [AGENTS.md](AGENTS.md): at most 8 SQL tables, 4 knowledge MCP tools (`kb_search`, `kb_read`, `kb_context`, `kb_propose_update`), no embedded LLM daemons in the storage engine, and fail-closed `pod://` isolation.
- Never commit customer records, private vault paths, local home-directory paths, internal ticket IDs, or secrets in code, docs, or tests. Use fictional example names such as `acme`, `globex`, and `northstar-cdp`.
- Leave `Cargo.lock` and `pnpm-lock.yaml` unchanged unless your pull request intentionally updates dependencies.

## Submit a pull request

- Work on a feature branch rather than pushing directly to `main`.
- Describe what changed, why it changed, and which local checks passed.
- Add synthetic regression tests for behavior changes. Keep live network calls out of CI.
- Update documentation and [CHANGELOG.md](CHANGELOG.md) when user-facing behavior changes.
- Sign off each commit with `git commit -s`.

By signing off, you certify the [Developer Certificate of Origin 1.1](https://developercertificate.org/).
Contributions are licensed under [Apache-2.0](LICENSE). Preserve attributions in [NOTICE](NOTICE).
