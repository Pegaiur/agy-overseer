# Contributing to AGY Overseer

Thank you for your interest in contributing to **AGY Overseer (OVSR)**! Before opening a pull request, please review our engineering boundaries, layered architecture, and verification workflow.

> For a concise overview of the project, see [README.md](./README.md). For release installation and upgrade instructions, see [INSTALL.md](./INSTALL.md). For full engineering invariants, see [docs/impl-contract.md](./docs/impl-contract.md) and [AGENTS.md](./AGENTS.md).

---

## Development Setup & Commands

### Prerequisites
- **Node.js >= 22.13.0** (uses built-in unflagged `node:sqlite` and `node:test`)
- **pnpm** (see `packageManager` in `package.json`)
- **Windows + Antigravity Desktop App** for live integration testing (unit and integration test suites run offline without Desktop)

### Core Commands

```powershell
# Install development dependencies (esbuild & MCP UI build deps)
pnpm install

# Run unit tests
pnpm test

# Run full unit + integration tests
pnpm run test:all

# Build single-file MCP App board & 11-file pure static bundle (dist/agy-overseer/)
pnpm run build

# Assemble release ZIP + .sha256 in dist/release/ and run verifyReleaseArchive
pnpm run release

# Check version consistency across package.json, src/shared/primitives.mjs, and plugin/plugin.json
pnpm run version:check
```

### Live Development Reload (Requires Running Antigravity Desktop on Windows)

```powershell
# Full dev refresh: build check -> atomic plugin install -> idle sidecar rotate -> MCP refresh -> L1-L3 verify
node scripts/live.mjs reload-dev

# Rotate an idle sidecar only
node scripts/live.mjs reload-sidecar

# Diagnostics & worker management
node scripts/live.mjs preflight
node scripts/live.mjs sidecar-logs
node scripts/live.mjs workers-list
node scripts/live.mjs workers-check
node scripts/live.mjs workers-probe --id worker
node scripts/live.mjs test-live
```

> Read-only redacted health checks live in `src/ctl/doctor.mjs` (`runDoctor`) and are not registered as a `scripts/live.mjs` subcommand.

---

## Architecture & Strict Layering

All source modules under `src/` follow a strict **one-way dependency graph**:

```text
shared -> platform -> store -> adapters -> ctl -> sidecar -> mcp -> ui
```

- `src/shared/`: Pure constants, schemas, state machines, `case.mjs`, `peer.mjs`, `workers.mjs` v2, and workspace lexing (zero I/O side effects; zero Node built-ins except `node:path` in `paths.mjs`).
- `src/platform/`: Stateless OS/FS I/O, environment blacklist sanitization, executable discovery (`discovery.mjs`, `hermes-exe.mjs`), Git workspace detection, and pure Node + `taskkill /T /F` process-tree stop verification (`process-tree.mjs`).
- `src/store/`: Isolated `overseer-v4.sqlite` (`SCHEMA_VERSION = 5`) four-table ledger (`cases`, `workspaces`, `runs`, `posts`) and single-point blind-review visibility filtering (`visibility.mjs`).
- `src/adapters/`: Shared ACP transport/session layers, `driver-registry.mjs`, first-class drivers (`agy-acp`, `codex-gpt`, `hermes-acp`), `worktrees.mjs` (`reuse` & `scope` freezing), and `source-context.mjs`.
- `src/ctl/`: CLI/control helpers (`workers.mjs`, `doctor.mjs`, `sidecar-client.mjs`, `errors.mjs`).
- `src/sidecar/`: On-demand single-instance daemon (`case-engine`, `case-advance`, `case-dispatch`, `case-settlement`, `peer`, `ipc`).
- `src/mcp/`: Thin stdio MCP server exposing 10 tools, bidirectional `roots/list`, on-demand sidecar startup, `peer-server.mjs` (`--mode=peer`), `wait-*`, and `ui://` resource serving.
- `src/ui/`: 8-module acyclic browser bundle (`board.mjs`, `case-card.mjs`, `run-card.mjs`, `shell.mjs`, `controller.mjs`, `state-store.mjs`, `primitives.mjs`, `markdown.mjs`). Must not import server-side contracts (`contract.mjs`, `tool-defs.mjs`, `case.mjs`, `peer.mjs`, `paths.mjs`).

When reusing logic across layers, place it in the lowest layer permitted by the dependency direction rather than duplicating code.

---

## Project Boundaries & Non-Goals

Please ensure proposals and PRs respect the core boundaries:

1. **Pure Concurrency Governance**: Permissions, workspace allowlists, and command approvals belong to the host harness. Do not reintroduce ACL/DACL checks, `.NET` binaries, `host-policy.json`, or Bearer auth on the single-user loopback IPC (see [SECURITY.md](./SECURITY.md)).
2. **Explicit Worktree Authorization**: Active write conflicts on the same checkout must return `BUSY`. Never silently auto-create Git worktrees, and never auto-clean, auto-merge, or auto-push branches.
3. **Non-Goals**: Do not add generic CLI command passthrough, interactive PTY terminals, chat boxes, background scheduling queues/DAGs, or automated `git merge` / `git push`.
4. **Honest State Reporting**: Never fabricate successful cancellation, silently downgrade models/drivers, or hide missing stop evidence (unverified holds must remain `unknown` until explicitly cleared via `release`).
5. **Do Not Touch User Environments**: Never modify `~/.codex` or `~/.gemini/config/config.json`, and never log or commit API keys, `~/.codex/auth.json`, `ANTIGRAVITY_CSRF_TOKEN`, personal home paths, or private repository paths.

---

## Special Directories Notice

- **`fixtures/panel-bug-app/`**: This is an **intentionally broken fixture app** with planted layout and color defects used to test multi-agent debugging and blind-review workflows. Please do **not** report bugs in it or submit PRs to "fix" the fixture unless you are deliberately updating test scenarios.
- **`scripts/probes/`**: Scripts such as `scripts/probes/codex-thread-lifecycle-probe.mjs` connect to live local engines (e.g., Codex app-server), create real sessions/threads, send live turns that may consume model quota, and write reports under `dev-temp/`. They are strictly for **manual developer verification** and must **never** be added to automated CI pipelines.

---

## Version Isolation & Commit Conventions

- **Version Isolation Discipline**: `scripts/version.mjs` is the single source of truth and sync gate for `package.json`, `src/shared/primitives.mjs`, and `plugin/plugin.json`. Regular feature, bug-fix, and documentation PRs **must not modify `scripts/version.mjs` or manually bump version strings**. Maintainers manage releases exclusively through `pnpm run version:bump` / `sync`.
- **Conventional Commits**: Use Conventional Commits headers (`feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:`, `perf:`, etc.). Existing repository comments and history default to Chinese; clear English or Chinese commit messages and PR descriptions are welcome for community contributions.
- **Testing Guidelines**: Prefer covering edge cases in lower-level unit tests (`tests/unit/`), reserving integration tests (`tests/integration/`) for cross-layer wiring and concurrency timing. Before opening a PR, make sure `pnpm run version:check`, `pnpm run test:all`, and `pnpm run build` all pass.
