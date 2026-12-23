# Contributing to AGY Overseer

Thank you for your interest in contributing to **AGY Overseer (OVSR)**!

> For a product overview, see [README.md](./README.md). For end-user installation and upgrades, see [INSTALL.md](./INSTALL.md). For full engineering invariants, see [docs/impl-contract.md](./docs/impl-contract.md) and [AGENTS.md](./AGENTS.md).

---

## Quick Start for Contributors

### Prerequisites
- **Node.js >= 22.13.0** (uses built-in unflagged `node:sqlite` and `node:test`)
- **pnpm** (see `packageManager` in `package.json`)
- **Platform scope for tests**: `pnpm run test:portable` runs cross-platform pure unit tests (`shared + ui`) on any OS; the full offline suite (`pnpm run test:all`, including Windows bundle/system E2E tests) targets Windows without requiring Antigravity Desktop; live integration checks (`scripts/live.mjs`) require Windows with Antigravity Desktop running.

### Core Commands

```powershell
# Install development dependencies (esbuild & MCP UI build deps)
pnpm install

# Architecture guards + unit tests (offline)
pnpm test

# Portable cross-platform unit tests (shared + ui)
pnpm run test:portable

# Full offline suite (architecture + unit + integration + system)
pnpm run test:all

# Build single-file board UI & 11-file static plugin bundle (dist/agy-overseer/)
pnpm run build

# Assemble release ZIP + .sha256 in dist/release/ and run verifyReleaseArchive
pnpm run release

# Check version consistency across package.json, src/shared/primitives.mjs, and plugin/plugin.json
pnpm run version:check
```

### Pull Request Checklist

- **Version Isolation**: `scripts/version.mjs` is the single source of truth for version strings. Routine feature, bug-fix, and doc PRs **must not edit `scripts/version.mjs` or manually bump version numbers** (releases are managed via `pnpm run version:bump` / `sync`).
- **Commit Messages**: Use Conventional Commits (`feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:`, `perf:`). Clear English or Chinese PR descriptions and commits are both welcome.
- **Testing Scope**: Cover edge cases in unit tests (`tests/unit/`) where possible; reserve integration (`tests/integration/`) and system (`tests/system/`) tests for cross-layer wiring, concurrency timing, and release verification. Before opening a PR, run `pnpm run version:check`, `pnpm run test:all`, and `pnpm run build`.

---

## Project Boundaries & Non-Goals

Please ensure proposals and PRs respect these core boundaries:

1. **Pure Concurrency Governance**: Permissions, workspace allowlists, and command approvals belong to the host harness. Do not reintroduce ACL/DACL checks, `.NET` binaries, `host-policy.json`, or Bearer auth on the single-user loopback IPC (see [SECURITY.md](./SECURITY.md)).
2. **Explicit Worktree Authorization**: Active write conflicts on the same checkout must return `BUSY`. Never silently auto-create Git worktrees, and never auto-clean, auto-merge, or auto-push branches.
3. **Non-Goals**: Do not add generic CLI command passthrough, interactive PTY terminals, chat UIs, background scheduling queues/DAGs, or automated `git merge` / `git push`.
4. **Honest State Reporting**: Never fabricate successful cancellation, silently downgrade models/drivers, or hide missing stop evidence (unverified holds must remain `unknown` until explicitly cleared via `release`).
5. **Do Not Touch User Environments**: Never modify `~/.codex` or `~/.gemini/config/config.json`, and never log or commit API keys, `~/.codex/auth.json`, `ANTIGRAVITY_CSRF_TOKEN`, personal home paths, or private repository paths.

---

## Architecture Overview

All modules under `src/` follow a strict **one-way dependency graph** enforced by `tests/architecture/layers.test.mjs`:

```text
shared -> platform -> store -> adapters -> ctl -> sidecar -> mcp -> ui
```

- Place shared logic in the lowest layer allowed by this direction instead of duplicating code across layers.
- `src/ui/` is a pure browser bundle and must not import server-side contracts (`contract.mjs`, `tool-defs.mjs`, `case.mjs`, `peer.mjs`, `paths.mjs`).
- For detailed module inventories, banned legacy modules, and ledger/IPC invariants, see [AGENTS.md](./AGENTS.md) and [docs/impl-contract.md](./docs/impl-contract.md).

---

## Special Directories Notice

- **`fixtures/panel-bug-app/`**: An **intentionally broken fixture app** with planted layout and color defects used to test multi-agent debugging and blind-review workflows. Do not open bug reports or PRs to "fix" it unless deliberately updating test scenarios.
- **`scripts/probes/`**: Manual live probe scripts (such as `scripts/probes/codex-thread-lifecycle-probe.mjs`) talk to live local engines, may consume model quota, and write under `dev-temp/`. Keep them manual-only and excluded from CI.

---

## Advanced: Live Development & Worker CLI (Windows)

The commands below require a local checkout on Windows with Antigravity Desktop running (and are not shipped in the end-user release ZIP):

```powershell
# Full dev refresh: build check -> atomic plugin install -> idle sidecar rotate -> MCP refresh -> L1-L3 verify
node scripts/live.mjs reload-dev

# Rotate an idle sidecar only / run preflight / inspect redacted sidecar logs / live tests
node scripts/live.mjs reload-sidecar
node scripts/live.mjs preflight
node scripts/live.mjs sidecar-logs
node scripts/live.mjs test-live
```

### Worker Configuration CLI (`scripts/live.mjs`)

> Host-terminal only; blocked inside spawned worker contexts.

```powershell
# Inspect, validate, and zero-prompt probe workers.json
node scripts/live.mjs workers-list
node scripts/live.mjs workers-check
node scripts/live.mjs workers-probe --id worker

# Rebind built-in slots or clear model/effort
node scripts/live.mjs configure-workers set worker --adapter hermes-acp --memory-scope case --reload
node scripts/live.mjs configure-workers set worker --clear-model --clear-effort
node scripts/live.mjs configure-workers set gpt-expert --adapter agy-acp --model gemini-4-neon --effort xhigh --label "AGY 复核"

# Add or remove custom-* presets
node scripts/live.mjs configure-workers add custom-hermes-proj --adapter hermes-acp --memory-scope project
node scripts/live.mjs configure-workers remove custom-hermes-proj

# Set or clear top-level driverPriority
node scripts/live.mjs configure-workers priority hermes-acp,codex-gpt --reload
node scripts/live.mjs configure-workers priority --clear --reload

# Reset to built-in 4 default slots
node scripts/live.mjs configure-workers reset --reload
```

> Read-only redacted health diagnostics live in `src/ctl/doctor.mjs` (`runDoctor`) and are not exposed as a `scripts/live.mjs` subcommand.
