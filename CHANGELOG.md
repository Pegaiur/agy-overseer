# Changelog

All notable user-facing changes to **AGY Overseer (OVSR)** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [4.4.0]

### Added
- **Default Ephemeral Policy & Cross-Round `thread/resume` for `codex-gpt`**: Automatically runs forced-isolation turns (`review`, blind `consult`, explicit `salon_blind` retries, `ask_reply`) as ephemeral (`ephemeral: true`), defaults `single` and non-blind `consult` (without explicit `threadId` or `ephemeral: false`) to ephemeral with tri-state persistence (`ephemeral: true | false | undefined`), enables lightweight directory-free cross-round `thread/resume` with `expectedLastTurnId` continuity verification and delta context, and strips `threadId` / `codex-thread:*` lock keys across board summaries and detail drawers for ephemeral runs while preserving explicit persistent runs.
- **Modular Protocol & Orchestration Decomposition**: Extracted `src/shared/protocol-resume.mjs` as the acyclic single source of truth for resume planning, `src/sidecar/case-prompt.mjs` and `src/sidecar/peer-inline.mjs` for prompt assembly and inline peer handling, `src/ctl/bundle-manifest.mjs` for shared static-bundle path guards, and `scripts/lib/sidecar-logs.mjs` for reusable sanitized sidecar log inspection.

### Changed
- **Unified `source-context` Assembly & Board v4 Contract**: Consolidated neutral context assembly across drivers, aligned MCP App board v4 nested `result` projections with strict blind-review zeroing, and surfaced `caseEngine.getRuntimeCounts()` with global 3-table leak checks in test harnesses.
- **Git Process-Tree Termination & Cancellation Hygiene**: Converged `src/adapters/worktrees.mjs#spawnGitCore` onto `src/platform/process-tree.mjs#spawnManagedProcess` two-stage stop (graceful kill before `taskkill /T /F` escalation) and wired `AbortSignal` / cancellation cleanup cleanly across `ctl`, `mcp`, `sidecar`, and `adapters`.
- **Domain-Organized Protocol Integration Suite**: Reorganized 7 overgrown protocol integration test files (715–799 lines) into focused 269–608 line domain modules under `tests/integration/case/`, deduplicating worker-registry setup onto `tests/support/case-protocol.mjs#makeMutableWorkersState` and polling onto `tests/support/env.mjs#waitFor`.

### Fixed
- **Blind-Review Recovery Tri-State & `consult` Switching**: Separated current solicit blindness (`currentSolicitBlind`) from publication status (`currentSolicitPublished`), enforcing fail-closed `STALE_CONTROL(blind_review_pending)` on `in_flight`, preserving `ready_to_publish` broadcast passthrough, reopening isolated blind reviews directly on `failed_incomplete`, preventing custom `pause` reasons (`ask_human`, `no_gather_broadcast`) from masking blind recovery, and aligning `ask_human` routing and `exit.suggestedActions` when a `consult` switches between open and blind rounds.
- **Non-Blind `consult` `ask_reply` Failure Symmetry & `returnHold` Integrity**: Unified sibling-timing failure settlement through the origin `consult` solicit (supporting dual broadcasts in one settlement transaction, SAVEPOINT rollback recovery, and clearing stale `peerActionFailure` on hold reuse) and restricted read-only `retry` target auto-binding to single-seat faults / `ask_reply` so `pause` never skips another seat's pending `returnHold`.
- **Sequential `salon` Continuity & `maxRounds` Enforcement**: Unified post-blind round calculation (`computeNextSalonRoundAfterBlind`), anchored post-blind cursor resets on ledger broadcast facts (`pendingBlindBroadcastPostId`) even across subsequent `pause` controls, replaced the 4-reason retry whitelist with O(1) reply-fact `turnSettled` checks, and prevented late `ask_reply` completions/failures or intervening failed blind reviews from reversing already-advanced seats after old-segment hold refunds.
- **Atomic Run Binding, Early-Exit Cleanup & `imagePaths` Propagation**: Persisted run bindings and `imagePaths` in a single transaction, fixed early-exit 3-table cleanup, peer lock keys, AGY orphan directory cleanup, wire final-step accounting, double driver probing, and Windows fake-process stdin timer races in tests.

## [4.3.0]

### Added
- **Explicit v4 Collaboration State Protocol**: Introduced pure protocol planning (`CasePlan`, `TurnContext`, `ExitEnvelope`), single-transaction atomic store advancement (`ExitFact` persistence), 4-class structured exit projections (`converged`, `needs_ruling`, `fault`, `interrupted`) across `overseer_wait` / `overseer_submit_wait` / MCP App live board, fail-closed `resume` on ambiguous exits with `suggestedActions`, autonomous `review_loop` convergence via `complete.outcome` (explicit `changed` on direct reworks; objective diff re-review on worktrees), `ReviewBasis` tracking, and default `unanimous` convergence for `salon`.
- **Cross-round `agy-acp` `session/resume`, exact delta context & wire usage summaries**: Reuses `acpSessionId` across rounds with deterministic per-member directory lock keys and safe cleanup on case close, delivers exact delta context (`contextMode: "delta"`, `deliveredReplyPostIds`), and captures pure ACP wire `usageSummary` (`source: "acp_wire"`, including cache hit rate metrics).
- Bilingual repository storefront ([README.md](./README.md) in English and [README.zh-CN.md](./README.zh-CN.md) in Simplified Chinese) with architecture and blind-review Mermaid diagrams, 3-step Quick Start, and honest platform/driver status disclosures.
- Community governance files: [CHANGELOG.md](./CHANGELOG.md), [CONTRIBUTING.md](./CONTRIBUTING.md), [SECURITY.md](./SECURITY.md), and GitHub Issue / Pull Request templates.

### Changed
- Consolidated shared platform and release primitives (`src/platform/probe-budget.mjs`, `src/platform/codex-config-toml.mjs`, `scripts/lib/zip.mjs`), unified `realpathSafe`, case-insensitive `resolveWindowsSystemRoot`, strict RFC 3629 `trimIncompleteUtf8Tail`, structured `retryableCollision` error classification in `worktrees.mjs`, and redact-before-`truncateHeadTail` diagnostic formatting in `codex-gpt*`.
- Reorganized the offline test suite into `tests/{architecture,unit,integration,system,support}/` with strict single-direction layering guards, 800-line file limits, and cross-platform `test:portable` enforcement.
- Hardened diagnostic redaction in `scripts/live.mjs sidecar-logs` to sanitize `bootstrap-diag.json` and log tails via `redactSensitiveText` and fold the user home directory prefix into `%USERPROFILE%`.
- Unified secret redaction in `scripts/probes/codex-thread-lifecycle-probe.mjs` onto `redactSensitiveText` and clarified its live side-effect and non-CI boundaries.
- Streamlined repository documentation and updated `.gitignore` / `.gitattributes` for public release hygiene.

### Fixed
- **Windows Codex discovery & probe truthfulness**: Filtered protected MSIX `WindowsApps` (`spawn EPERM`) paths while preserving user App Execution Aliases, prioritized Codex Desktop `%LOCALAPPDATA%\OpenAI\Codex\bin\<hash>` and `config.toml` `CODEX_CLI_PATH`, surfaced `indeterminate` Codex probe errors honestly (`probe_failed` / `codex_probe_failed`) instead of misreporting `executable_not_found`, and propagated `AbortSignal` through `createCodexProbeCache.invalidate()` so in-flight `reg.exe`/`where.exe` probes abort promptly.
- **Windows 8.3 short paths, NTFS Junction safety & PowerShell extraction**: Unified `.native` 8.3 short-path expansion with sandbox `EPERM/EACCES` fallback across production and test helpers, guarded cross-member NTFS Junction reuse/deletion in worktrees, and switched release test extraction to `.NET ZipFile::ExtractToDirectory` with case-insensitive `PSModulePath` stripping.
- Fixed `Promise.race` timer leaks in `case-engine.mjs`, protocol recovery/settlement edge cases, and fail-fast assertions in test support helpers.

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

[Unreleased]: https://github.com/Pegaiur/agy-overseer/compare/v4.4.0...HEAD
[4.4.0]: https://github.com/Pegaiur/agy-overseer/releases/tag/v4.4.0
[4.3.0]: https://github.com/Pegaiur/agy-overseer/releases/tag/v4.3.0
[4.2.0]: https://github.com/Pegaiur/agy-overseer/releases/tag/v4.2.0
[4.1.0]: https://github.com/Pegaiur/agy-overseer/releases/tag/v4.1.0
[4.0.0]: https://github.com/Pegaiur/agy-overseer/releases/tag/v4.0.0
[2.6.0]: https://github.com/Pegaiur/agy-overseer/releases/tag/v2.6.0
