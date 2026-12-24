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

- [ ] `pnpm run typecheck`
- [ ] `pnpm run version:check`
- [ ] `pnpm run test:all`
- [ ] `pnpm run build` (if affecting bundle, board UI, or plugin assets)

## Contributor Checklist

- [ ] **Contribution guidelines**: Follows [CONTRIBUTING.md](https://github.com/Pegaiur/agy-overseer/blob/main/CONTRIBUTING.md) 7-package DAG layering rules, TypeScript native type-stripping rules, `<= 800`-line file cap, project Non-Goals, and version isolation (no manual version bumps in routine PRs).
- [ ] **No sensitive data**: Verified the diff contains no API keys, `~/.codex/auth.json`, `ANTIGRAVITY_CSRF_TOKEN`, unredacted logs, personal home paths, or private repo paths.
- [ ] **Offline CI hygiene**: Live tests (`tests/live/`) remain excluded from automated CI.
