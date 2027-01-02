## Why

Explain the problem this change solves or link the related issue (for example, `Closes #123`).

## What changed

- Summarize the code, schema, or documentation changes.
- Note any breaking changes, migrations, or compatibility impacts.

## Verification

List the commands you ran and their results (for example, `cargo test --locked`, `cargo clippy`, and `pnpm typecheck && pnpm lint && pnpm test && pnpm build`). Include screenshots for UI changes.

## Checklist

- [ ] Commits are signed off with the Developer Certificate of Origin (`git commit -s`) under Apache-2.0 Section 5.
- [ ] Local checks pass (`cargo fmt --check`, `cargo clippy --workspace --all-targets --locked -- -D warnings`, `cargo test --locked`, and `pnpm typecheck && pnpm lint && pnpm test && pnpm build`).
- [ ] Clean-room check: no secrets, personal paths, private registry URLs, internal hostnames, or proprietary third-party fixtures.
- [ ] Added or updated GitHub Actions use full 40-character commit SHAs and `persist-credentials: false`.
