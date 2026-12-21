## Summary

<!-- Briefly describe what this PR changes and why. -->

## Related Issue(s)

<!-- e.g. Fixes #123 -->

## Type of Change

- [ ] Bug fix (`fix:`)
- [ ] Feature (`feat:`)
- [ ] Documentation (`docs:`)
- [ ] Refactor / maintenance (`refactor:` / `chore:`)
- [ ] Tests (`test:`)

## Verification

<!-- List the commands run and their results. -->

- [ ] `node scripts/version.mjs check`
- [ ] `pnpm test` / `pnpm run test:all`
- [ ] `pnpm run build` (if affecting bundle, board UI, or plugin assets)

## Contributor Checklist

- [ ] **Version isolation**: Did not modify `scripts/version.mjs` or manually bump version numbers in routine PRs.
- [ ] **Layered architecture & Non-Goals**: Respects `shared -> platform -> store -> adapters -> ctl -> sidecar -> mcp -> ui` and project Non-Goals (no PTY, generic CLI passthrough, scheduler queue/DAG, auto `git merge`/`push`, or duplicate host permission layers).
- [ ] **No sensitive data**: Verified the diff contains no API keys, `~/.codex/auth.json`, `ANTIGRAVITY_CSRF_TOKEN`, unredacted logs, personal home directory paths, or private repository paths.
- [ ] **No live probe in CI**: Scripts under `scripts/probes/` remain manual-only and excluded from automated CI.
