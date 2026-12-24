# Changelog

All notable user-facing changes to **AGY Overseer (OVSR)** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed
- **Unified Single-Source Rules & Roster-Agnostic Skill Handbook**: Unified `release` and `next` channel `rules/AGENTS.md` generation from the single source `plugin/rules/AGENTS.md` (with channel-token substitution and residual-token guard in `scripts/build.ts`), and streamlined `plugin/skills/overseer/SKILL.md` around guidance-first, roster-agnostic catalog selection, explicit `workerId`/`purpose` usage, root-cause batching and rework stop-loss, and pre-rework evidence verification.

### Fixed
- **ACP Multi-Step Summary/Preview Distortion**: Tracked the post-tool tail segment in `acp-lifecycle.ts` and shared `stripTopLevelOvsrActionFences` from `@ovsr/protocol` so multi-step ACP runs derive `summary` and `preview` from the final post-tool prose (falling back safely to full text when empty or action-only) while keeping `reportText` / `report.md` completely lossless and delegating final preview truncation to Sidecar.

## [5.0.0]

### Changed
- **Clean-Room TypeScript 7-Package Architecture**: Rewrote AGY Overseer from the ground up as a strict, zero-circular-dependency 7-package TypeScript workspace (`@ovsr/protocol`, `@ovsr/platform`, `@ovsr/store`, `@ovsr/drivers`, `@ovsr/sidecar`, `@ovsr/mcp`, `@ovsr/ui`) using Node.js `>=22.18.0` native Type Stripping for development/CI while preserving the self-contained 11-file pure-static bundle with zero runtime `node_modules` for end users (Node.js `>=22.13.0` target runtime).
- **Zero-Framework Modular Browser Board (`@ovsr/ui`)**: Rebuilt the single-file MCP App board (`dist/board.html`) into 8 acyclic browser modules + isolated `boot.ts` with responsive split-pane / narrow inline-detail layout, safe bounded DOM Markdown rendering, strict HTML-injection prohibitions, and `node:vm` syntax verification.
- **Pure-Node Deterministic Release Pipeline & Dual-Profile Isolation**: Replaced external zip tooling with pure-Node ZIP32 packaging and strict `verifyReleaseArchive` integrity/AST/path-leakage verification; added physical `next` vs `release` profile isolation across plugin names, MCP server names, board resource URIs, data dirs, and temp worktree dirs.
- **Streamlined CLI Discovery Environment Variables**: Standardized Codex CLI override to `CODEX_CLI_PATH` (removing legacy `CODEX_EXE` and TOML overrides), kept `HERMES_CLI_PATH`, and delegated `agy` and `git` discovery directly to Desktop process `PATH` (removing `AGY_EXE` and `GIT_EXE`). See the environment variable migration table in [INSTALL.md](./INSTALL.md).

### Added
- **Atomic In-Place `v4.3 / v4.4.x → v5.0.0` Ledger Migration**: Opening an existing `v4.3.0` / `v4.4.x` `overseer-v4.sqlite` automatically writes and verifies a `.v43-backup.sqlite` cold backup, then atomically migrates timestamps (`INTEGER` → ISO `TEXT`) and post kinds (`solicit`/`broadcast`/`ask`/`handover` → `question`/`gather`) while preserving `posts.id` continuity, `sqlite_sequence`, and unpublished blind-review redaction.
- **Legacy Sidecar Coexistence Guard**: Detects active legacy v4 Sidecar lock/IPC files (`sidecar-ipc.json`, `sidecar-lock.sqlite`) and fails closed with `BUSY` (`legacy_sidecar_active` / `legacy_sidecar_lock_active`) to prevent dual-Sidecar database contention during upgrades.
- **Living Architecture Specs & Guard Suites**: Established 4 living domain specs under `docs/specs/` (`runtime-packaging.md`, `kernel-store.md`, `drivers.md`, `case-protocol.md`) guarded by automated layering, AST, doc-example, and spec-index tests.
- **Configurable Driver Probe Timeout (`workers.json` & Env)**: Raised the default CLI probe timeout from `2500ms` to `15000ms` to accommodate cold Windows CLI startups (such as `hermes acp --help`), added hot-reloaded top-level `probeTimeoutMs` (`1000`–`60000` ms) in `workers.json` v2 plus `OVSR_DRIVER_PROBE_TIMEOUT_MS` env override, and aligned MCP IPC timeouts for probe-bearing queries, `reconcile`, and dispatches.

### Fixed
- **Prevent False-Success `agy-acp` Runs on Missing `model` Options**: Added a pre-send `requireModelReady` gate on `agy-acp` so transient `session/new` failures (or explicit `session/resume` `configOptions` responses) lacking a ready `model` option / `observed.model`, or RPC errors from `session/set_config_option(model)`, fail closed before `session/prompt` as `blocked/model_unavailable` (`preStartBlocked: true`, refunding budget and omitting `delivered*`), and surfaced deduplicated `configWarnings` in `result.warnings` while keeping `session/resume` without `configOptions` and `thought_level`/`mode` best-effort.
- **Windows 8.3 Short-Path Normalization & Rehearsal Symlink Error Contract**: Canonicalized existing local checkout roots in `checkCheckoutCompatibility` and legacy `frozenCwd` replay checks so Windows 8.3 short paths (`RUNNER~1` vs full user directory) never trigger false `source_checkout_mismatch` or `REQUEST_CONFLICT`, and threw typed `ContractError(INVALID_ARGUMENT)` when rejecting symlinks in rehearsal directory helpers.
- **Inline `ovsr-peer` Compatibility with `hermes-acp`**: Included required `env: []` on the injected `ovsr-peer` MCP server entry during `session/new` so inline peer turns work reliably on `hermes-acp`.
- **Migrated Windows v4.4.x Worktree `reuse` Re-Attachment**: Recovered missing `sourceCheckoutRoot` from deterministic historical case/run or direct-workspace ownership during migration and reuse resolution, and normalized `checkoutKey` slash/case comparison in `prepareRunBeforeDriverStart` so migrated Windows backslash worktree keys re-attach cleanly without relaxing real cross-repo or identity-drift rejection.
- **Windows CLI Discovery Parity (`v4.4.1`)**: Prioritized `HERMES_CLI_PATH` → `PATH` → `commonPaths` in `resolveHermesExecutable`, and restricted Windows executable auto-discovery to `.exe`/`.cmd`/`.bat`/`.com` intersected with `PATHEXT` so `.js`/`.vbs` scripts never hijack binary resolution.
- **Cross-Version Project & Workspace Merging**: Folded Windows slash/drive-case differences when deduplicating `direct` workspaces and grouping project summaries across legacy readable IDs and hash IDs.

### Upgrade & Rollback Notes
- Back up `PLUGIN_DATA` (and any unmerged worktrees under `%TEMP%\agy-overseer-worktrees`) before starting `v5.0.0` for the first time. Rolling back to `v4.4.x` **must** restore the pre-upgrade `PLUGIN_DATA` snapshot because the migrated v5 SQLite database still satisfies `v4.4.1`'s basic schema check. See [INSTALL.md](./INSTALL.md).

## [4.4.1]

### Fixed
- **Respect User `PATH` Before Fallback CLI Locations**: Updated executable discovery for Hermes, Antigravity (`agy`), and Git to search `PATH`/`PATHEXT` before hardcoded fallback install directories (while keeping explicit `HERMES_CLI_PATH` / `AGY_EXE` / `GIT_EXE` overrides highest priority), preventing stale default installs such as `%USERPROFILE%\.hermes\bin\hermes.exe` from shadowing newer CLIs in `PATH` (for example Hermes Desktop).
- **Filter Non-Executable Windows Script Extensions**: Restricted Windows `PATHEXT`, bare-command, and `where.exe` auto-discovery (including Codex `where.exe` fallback) to directly spawnable executable extensions (`.exe`, `.cmd`, `.bat`, `.com`), preventing `.js`/`.vbs` scripts in `PATH` from hijacking valid binaries.
- **Honest Timeout Reporting & Codex `PATH` Priority**: Prevented `ETIMEDOUT` errors on slow `PATH` entries from silently falling back to stale default installs across Hermes, Git, AGY, and Codex; updated AGY driver probing to report `agy_probe_failed` instead of `agy_not_installed` on timeouts; and prioritized `PATH` ahead of legacy static/extension directories for Codex while preserving Codex Desktop `bin\<hash>` priority and avoiding extension-directory `readdir` delays when higher-priority candidates already match.

### Changed
- **Streamlined User-Facing Documentation**: Simplified bilingual READMEs, `INSTALL.md`, `CHANGELOG.md`, `SECURITY.md`, `workers-config.md`, bundled plugin README, and contributor templates around product workflows and verified runtime behavior.

## [4.4.0]

### Added
- **Cleaner Codex Sessions by Default**: Routine single tasks and non-blind consultations now run in ephemeral Codex sessions by default so one-off runs do not clutter your Codex thread list. Ephemeral runs trade off thread-list persistence and manual `threadId` resume; when you want to inspect or continue a Codex session later, explicitly opt in with `ephemeral: false`.
- **Cross-Round Context Reuse for Persistent Codex Runs**: Multi-round persistent Codex discussions (`salon`, author threads, and persistent consultations) now reuse thread context across rounds with incremental delta updates and continuity checks.

### Changed
- **Consistent Blind-Review Masking on the Live Board**: Unified context assembly across drivers and tightened board summary/detail projections so ephemeral Codex runs never display dead thread links and unpublished blind reviews remain strictly hidden until broadcast.
- **Cleaner Process Stopping & Cancellation**: Unified Git worktree subprocess termination under two-stage graceful shutdown before forced tree stop, and tightened cancellation cleanup when runs or waits are aborted.

### Fixed
- **Blind-Review Recovery & Mode Switching**: Fixed edge cases when recovering interrupted or failed blind reviews, pausing after blind rounds, or switching consultations between open and blind rounds so pending reviews are never prematurely exposed or misrouted.
- **Multi-Member Consultations & Peer Requests**: Fixed failure recovery when a worker requests help from a peer during non-blind consultations, ensuring pending turns settle symmetrically without skipping another seat's work.
- **Roundtable Salon Continuity**: Fixed post-blind round counting, round-limit enforcement, and late peer-reply handling so completed or already-advanced seats cannot be rolled back.
- **Run Binding, Early-Exit Cleanup & Attachments**: Fixed atomic persistence of run bindings and image attachments, Windows 8.3 short-path worktree canonicalization, orphan session directory cleanup on early exits, and duplicate driver probes.

## [4.3.0]

### Added
- **Clearer Collaboration Outcomes & Configurable Review Loops**: Introduced structured 4-class outcomes (*converged*, *needs your decision*, *fault*, *interrupted*) across wait results and the live board, with explicit suggested actions whenever a decision is needed. Review loops now support configurable automatic rework & re-review cycles (when `maxReworks > 0` with sufficient run budget), and roundtables converge automatically on unanimous agreement by default.
- **Cross-Round AGY Session Reuse & Usage Visibility**: AGY workers now reuse sessions across rounds with incremental delta context to reduce redundant prompt overhead, and report real wire token/cache usage summaries.

### Changed
- **Documentation & Test Suite Organization**: Updated existing bilingual READMEs, plugin rules/skills, and engineering contracts to match the v4.3 collaboration protocol, and reorganized the offline test suite by architectural layer with cross-platform portable unit test guards.

### Fixed
- **Honest Codex Probe Diagnostics**: Surfaced indeterminate Codex probe failures honestly instead of misreporting Codex as missing, and aborted in-flight probes promptly upon cache invalidation.
- **Windows Path, Redaction & Archive Reliability**: Improved Windows 8.3 short-path expansion, archive extraction stability, redact-before-truncate diagnostic formatting, and timer/settlement cleanup.

## [4.2.0]

### Added
- **Built-in slot rebinding in `workers.json` v2**: All 4 built-in slots (`worker`, `heavy-worker`, `agy-expert`, `gpt-expert`) can now override `adapter` to any registered driver (`agy-acp`, `codex-gpt`, `hermes-acp`).
- **Top-level `driverPriority`**: Stable catalog ordering and unavailable-driver `alternatives` recommendation order without ever silently downgrading or switching drivers, with isolated fallback warnings on invalid entries.
- **Bundled configuration guide**: Added [workers-config.md](./plugin/skills/overseer/workers-config.md) directly inside the 11-file pure static bundle.

### Changed
- Routed capabilities, dispatch parameter validation, snapshot freezing, and zero-prompt worker probing dynamically against each slot's effective `adapter`.
- Preserved idempotent replay lookup precedence and froze single `start` snapshots across hot `workers.json` rebinding.
- Automatically cleared incompatible `label` and `purposeHint` overrides when rebinding `gpt-expert` back to `codex-gpt`, and aligned driver-specific parameter boundaries (such as rejecting `ephemeral: false` on `hermes-acp`).

## [4.1.0]

### Added
- **Hermes Agent ACP driver (`hermes-acp`) verified on Windows**: Inherits the user's Hermes home by default with `HERMES_IGNORE_RULES=1` / `HERMES_ACCEPT_HOOKS=1` session-level isolation and logical `memoryKey` mutual exclusion (overriding `HERMES_HOME` only when `hermesHome` is explicitly configured). Supports unique `provider:model` suffix matching, `edit_approval_policy="workspace_session"` for write tasks, fail-closed `"ask"` downgrade for read-only tasks, a 45s default RPC timeout, and zero-prompt handshake probing.
- Live board waiting-convergence states and stop controls for active child runs.

### Changed
- Enabled `peerMode: "inline"` by default on multi-member templates and `inlinePeer: true` by default on built-in ACP slots (with `codex-gpt` silently falling back to end-of-turn `ovsr-action`), persisting and displaying `execution.inlinePeerActive`.
- Improved `codex-gpt` thread titles, full JSON projection for MCP queries, `consult` / blind-review directive forwarding, multi-line `ovsr-action` parsing, and `workers.json` v2 support.

### Fixed
- Hardened inline `ovsr-peer/ask_peer` allowlisting and synchronization in `agy-acp`, cancellation handling in `peer-server`, history-replay suppression and config retention during `hermes-acp` `session/resume`, and `salon` convergence hints.

## [4.0.0]

### Added
- **Lean Collaboration Architecture (`Case + Workspace + Run + Post`)**: New isolated `overseer-v4.sqlite` ledger (`SCHEMA_VERSION = 5`) and `runs-v4/` artifact storage with minimal 3-row single-dispatch writes.
- **Unified `overseer_case` orchestration**: Supports `single`, `consult`, `review_loop`, and `salon` templates (`start` / `pause` / `resume` / `close` / `release`), including explicit `release` for crash-recovered `unknown` holds.
- **Single-point blind-review visibility filtering**: Masks unpublished independent-review replies, previews, and artifact links across all read and board paths until a single broadcast/gather reveals the full set.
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

[Unreleased]: https://github.com/Pegaiur/agy-overseer/compare/v5.0.0...HEAD
[5.0.0]: https://github.com/Pegaiur/agy-overseer/compare/v4.4.1...v5.0.0
[4.4.1]: https://github.com/Pegaiur/agy-overseer/releases/tag/v4.4.1
[4.4.0]: https://github.com/Pegaiur/agy-overseer/releases/tag/v4.4.0
[4.3.0]: https://github.com/Pegaiur/agy-overseer/releases/tag/v4.3.0
[4.2.0]: https://github.com/Pegaiur/agy-overseer/releases/tag/v4.2.0
[4.1.0]: https://github.com/Pegaiur/agy-overseer/releases/tag/v4.1.0
[4.0.0]: https://github.com/Pegaiur/agy-overseer/releases/tag/v4.0.0
[2.6.0]: https://github.com/Pegaiur/agy-overseer/releases/tag/v2.6.0
