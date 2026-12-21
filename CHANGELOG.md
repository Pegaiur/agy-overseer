# Changelog

All notable user-facing changes to **AGY Overseer (OVSR)** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Bilingual repository storefront ([README.md](./README.md) in English and [README.zh-CN.md](./README.zh-CN.md) in Simplified Chinese) with architecture and blind-review Mermaid diagrams, 3-step Quick Start, and honest platform/driver status disclosures.
- Community governance files: [CHANGELOG.md](./CHANGELOG.md), [CONTRIBUTING.md](./CONTRIBUTING.md), [SECURITY.md](./SECURITY.md), and GitHub Issue / Pull Request templates.

### Changed
- Hardened diagnostic redaction in `scripts/live.mjs sidecar-logs` to sanitize `bootstrap-diag.json` and log tails via `redactSensitiveText` and fold the user home directory prefix into `%USERPROFILE%`.
- Unified secret redaction in `scripts/probes/codex-thread-lifecycle-probe.mjs` onto `redactSensitiveText` and clarified its live side-effect and non-CI boundaries.
- Streamlined repository documentation and updated `.gitignore` / `.gitattributes` for public release hygiene.

## [4.2.0]

### Added
- **Built-in slot rebinding in `workers.json` v2**: All 4 built-in slots (`worker`, `heavy-worker`, `agy-expert`, `gpt-expert`) can now override `adapter` to any registered driver (`agy-acp`, `codex-gpt`, `hermes-acp`).
- **Top-level `driverPriority`**: Stable catalog ordering and unavailable-driver `alternatives` recommendation order without ever silently downgrading or switching drivers, with isolated fallback warnings on invalid entries, plus `node scripts/live.mjs configure-workers priority`.
- **Bundled configuration guide**: Added [workers-config.md](./plugin/skills/overseer/workers-config.md) directly inside the 11-file pure static bundle.

### Changed
- Routed capabilities, dispatch parameter validation, snapshot freezing, and zero-prompt `workers-probe` checks dynamically against each slot's effective `adapter`.
- Preserved idempotent replay lookup precedence and froze single `start` snapshots across hot `workers.json` rebinding.
- Automatically cleared incompatible `label` and `purposeHint` overrides when rebinding `gpt-expert` back to `codex-gpt`, and aligned driver-specific parameter boundaries (such as rejecting `ephemeral: false` on `hermes-acp`).

## [4.1.0]

### Added
- **Hermes Agent ACP driver (`hermes-acp`) verified on Windows**: Inherits the user's Hermes home by default with `HERMES_IGNORE_RULES=1` / `HERMES_ACCEPT_HOOKS=1` session-level isolation and logical `memoryKey` mutual exclusion (overriding `HERMES_HOME` only when `hermesHome` is explicitly configured). Supports unique `provider:model` suffix matching, `edit_approval_policy="workspace_session"` for write tasks, fail-closed `"ask"` downgrade for read-only tasks, a 45s default RPC timeout, and zero-prompt handshake probing in `workers-probe`.
- Live board waiting-convergence states and stop controls for active child runs.

### Changed
- Enabled `peerMode: "inline"` by default on multi-member templates and `inlinePeer: true` by default on built-in ACP slots (with `codex-gpt` silently falling back to end-of-turn `ovsr-action`), persisting and displaying `execution.inlinePeerActive`.
- Improved `codex-gpt` thread titles, full JSON projection for MCP queries, `consult` / blind-review `solicit` directive forwarding, multi-line `ovsr-action` parsing, and `workers` CLI v2 flags.

### Fixed
- Hardened inline `ovsr-peer/ask_peer` allowlisting and synchronization in `agy-acp`, cancellation handling in `peer-server`, history-replay suppression and config retention during `hermes-acp` `session/resume`, and `salon` convergence hints.

## [4.0.0]

### Added
- **Lean Collaboration Architecture (`Case + Workspace + Run + Post`)**: New isolated `overseer-v4.sqlite` ledger (`SCHEMA_VERSION = 5`) and `runs-v4/` artifact storage with minimal 3-row single-dispatch writes.
- **Unified `overseer_case` orchestration**: Supports `single`, `consult`, `review_loop`, and `salon` templates (`start` / `pause` / `resume` / `close` / `release`), including explicit `release` for crash-recovered `unknown` holds.
- **Single-point blind-review visibility filtering**: Masks unpublished independent-review replies, previews, and artifact links across all read and board paths until a single `broadcast` post reveals the full set.
- **In-place worktree re-attachment (`reuse`) & `scope` freezing**: Allows `review_loop` and `consult` rework rounds to reuse existing worktrees without silently creating new ones, while scoping diffs and disclosing out-of-scope edits.
- **First-class driver registry & worker-to-worker communication**: Unified `agy-acp`, `codex-gpt`, and `hermes-acp` registration with `workers.json` v2 (in-memory compatible with v1), end-of-turn `ovsr-action`, and optional inline single-tool `peer-mcp` (`run-mcp.mjs --mode=peer`).
- Rebuilt MCP App live board case view (`case-card`).

### Changed
- Upgraded local IPC protocol to `IPC_MAJOR = 4` with conservative idle-takeover checks for legacy v3 sidecars.
- Adopted a pure concurrency-governance model with host-delegated permissions: removed local project allowlists, `host-policy.json`, `.NET` / `icacls` / ACL tooling, and `sidecars/daemon/`, shipping a self-contained static bundle with pure Node + `taskkill /T /F` 8-second process-tree stop verification.
- Expanded `overseer_query` to 10 views and updated `overseer_stop` to support freezing cases and cascading interruption to child runs.

### Migration Notes
- `overseer-v4.sqlite` is physically separated from legacy `overseer-v2.sqlite`; legacy databases remain untouched as offline read-only archives. See [INSTALL.md](./INSTALL.md) for upgrade instructions.

## [2.6.0]

### Added
- Orthogonal bounded wait tools: read-only `overseer_wait` and background submit-and-wait `overseer_submit_wait`, with unified monotonic timeout budgets, `nextWait` continuation tokens, and a 15-second fallback reconciliation tick.

### Changed
- Standardized the top-level MCP `timeoutSeconds: 660` contract, synchronous cancellation registration, and `superseded` segment detection across single runs and multi-round sessions.

[Unreleased]: https://github.com/Pegaiur/agy-overseer/compare/v4.2.0...HEAD
[4.2.0]: https://github.com/Pegaiur/agy-overseer/releases/tag/v4.2.0
[4.1.0]: https://github.com/Pegaiur/agy-overseer/releases/tag/v4.1.0
[4.0.0]: https://github.com/Pegaiur/agy-overseer/releases/tag/v4.0.0
[2.6.0]: https://github.com/Pegaiur/agy-overseer/releases/tag/v2.6.0
