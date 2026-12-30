# Contributing to AGY Overseer

Thank you for your interest in contributing to **AGY Overseer (OVSR)**!

> For a product overview, see [README.md](./README.md). For end-user installation, upgrades, and rollback redlines, see [INSTALL.md](./INSTALL.md). For living engineering specs and workspace redlines, see [docs/specs/](./docs/specs/runtime-packaging.md) and [AGENTS.md](./AGENTS.md).

---

## Quick Start for Contributors

### Prerequisites
- **Node.js `>= 22.18.0`** for development & CI (runs `.ts` files directly via native unflagged TypeScript Type Stripping, plus built-in `node:sqlite` and `node:test`).
  - *Note: Prebuilt end-user static release bundles target **Node.js `>= 22.13.0`** with zero runtime `node_modules`.*
- **pnpm** (matching `package.json#packageManager`)
- **Platform scope for tests**: `pnpm run test:portable` runs cross-platform pure unit tests (`@ovsr/protocol` + `@ovsr/ui`) on any OS; the full offline suite (`pnpm run test:all`, including Windows bundle/system E2E tests) targets Windows without requiring Antigravity Desktop; isolated live checks (`pnpm run live`) require Windows with local CLIs configured.

### Core Commands

```powershell
# Install workspace & build dependencies (esbuild, typescript, MCP UI build deps)
pnpm install

# Full-repo 3-tier TypeScript type check (protocol / node / browser ui)
pnpm run typecheck

# Verify version sync across root package.json, @ovsr/protocol, plugin/plugin.json, and all 7 subpackages
pnpm run version:check

# Non-blocking pre-edit single-file line capacity check (pass paths or default to current diff)
pnpm run check:capacity

# 4 offline test tiers:
pnpm run test:spec       # Living spec index, active plan/notes, and path/link guards (specs, AGENTS.md, inbox.md)
pnpm run test:portable   # Cross-platform pure unit tests (protocol + ui, zero Node I/O)
pnpm test                # Architecture guards + all unit tests (offline)
pnpm run test:all        # Full offline suite (architecture + unit + integration + system)

# Build runtime bundles, board.html, and 11-file static bundle (defaults to next profile)
pnpm run build

# Generate offline board prototype preview (dev-temp/board-preview.html, powered by mountReactBoard)
pnpm run ui:preview

# Assemble verified release ZIP + .sha256 in dist/release/ (release profile)
pnpm run release

# Run quick offline gate (typecheck -> version:check -> test -> build; excludes integration/system — run pnpm run test:all for full verification)
pnpm run verify

# Side-by-side local refresh for the isolated next channel (dry-run by default)
node scripts/refresh-next.ts [--apply]

# Local refresh for the official release channel from a verified ZIP (dry-run by default; decoupled from version bumps/releases)
node scripts/install-release.ts [--apply]

# Isolated live integration checks (Windows, next profile only, excluded from CI)
pnpm run live
```

### Pull Request Checklist

- **Version Isolation**: `packages/protocol/src/version.ts`, root `package.json`, `plugin/plugin.json`, and all 7 `packages/*/package.json` files must stay synchronized (verified by `pnpm run version:check`). Routine feature, bug-fix, and doc PRs **must not bump version numbers**.
- **TypeScript Native Type Stripping Discipline**: Keep `strict`, `noEmit`, `erasableSyntaxOnly`, `verbatimModuleSyntax`, and `allowImportingTsExtensions` green — no `enum`, no parameter properties, no runtime `namespace`, no custom path aliases; keep all 6 non-UI packages pure `.ts` with explicit `.ts` relative extensions (while `@ovsr/ui` additionally enables `jsx: "react-jsx"` with `types: []` and explicit `.tsx` relative imports).
- **Single-File Cohesion Guideline**: No hard single-file line cap is enforced; split source and test files by cohesive responsibility (`pnpm run check:capacity` provides a non-blocking ~800-line reference hint). Do not minify formatting, strip comments, or mechanically split files just to chase line counts.
- **Commit Messages**: Use Conventional Commits (`feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:`, `perf:`). Clear Chinese or English descriptions are welcome.
- **Verification**: Before opening a PR, run `pnpm run typecheck`, `pnpm run version:check`, `pnpm run test:all`, and `pnpm run build`.

---

## Project Boundaries & Non-Goals

Please ensure proposals and PRs respect these core boundaries:

1. **Pure Concurrency Governance**: Permissions, workspace allowlists, and command approvals belong to the host harness. Do not introduce ACL/DACL checks, `.NET` binaries, `host-policy.json`, or Bearer auth on the single-user loopback IPC (see [SECURITY.md](./SECURITY.md)).
2. **Explicit Worktree Authorization**: Active write conflicts on the same checkout must return `BUSY`. Never silently auto-create Git worktrees, and never auto-clean, auto-merge, or auto-push branches.
3. **Non-Goals**: Do not add generic CLI command passthrough, interactive PTY terminals, chat UIs, background scheduling queues/DAGs, or automated `git merge` / `git push`.
4. **Honest State Reporting**: Never fabricate successful cancellation, silently downgrade models/drivers, or hide missing stop evidence (unverified holds must remain `unknown` until explicitly cleared via `release`).
5. **Do Not Touch User Environments**: Never modify `~/.codex` or `~/.gemini/config/config.json`, and never log or commit API keys, `~/.codex/auth.json`, `ANTIGRAVITY_CSRF_TOKEN`, personal home paths, or private repository paths.

---

## 7-Package TypeScript Architecture

All workspace packages under `packages/` form a strict **7-package acyclic one-way DAG** enforced by `tests/architecture/layers.test.ts` and three isolated `tsconfig` layers (`packages/protocol/tsconfig.json`, `tsconfig.node.json`, `packages/ui/tsconfig.json`):

```text
@ovsr/protocol  (zero node:*, zero DOM)
  ├── @ovsr/platform  (node:* only; ./ipc, ./doctor)
  │     ├── @ovsr/store    (dynamic await import('node:sqlite') only)
  │     ├── @ovsr/drivers  (agy-acp, codex-gpt, hermes-acp, worktrees, source-context)
  │     │     └── @ovsr/sidecar  (depends on protocol, platform, store, drivers)
  │     └── @ovsr/mcp      (depends ONLY on protocol & platform; zero store/drivers/sidecar/ui/sqlite)
  └── @ovsr/ui        (browser-only, types: [], depends ONLY on @ovsr/protocol/ui + react + react-dom + ext-apps + zod)
```

- Place shared contracts in the lowest layer permitted by this DAG rather than duplicating code across packages.
- Keep pure library entrypoints (`entry.ts` / `index.ts`) side-effect-free and physically separated from CLI/browser bootstrap entrypoints (`bin.ts` / `boot.ts`).
- Read the corresponding living spec under `docs/specs/` before modifying cross-layer contracts:
  - [docs/specs/runtime-packaging.md](./docs/specs/runtime-packaging.md)
  - [docs/specs/kernel-store.md](./docs/specs/kernel-store.md)
  - [docs/specs/drivers.md](./docs/specs/drivers.md)
  - [docs/specs/case-protocol.md](./docs/specs/case-protocol.md)
