# Changelog

All notable user-facing changes to **AGY Overseer (OVSR)** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [5.4.0]

### Added
- **Single-Source Reason Registry, Internal Error Codes & Lightweight Sidecar Diagnostics Ring**: Added `packages/protocol/src/reasons.ts` (4-domain browser-safe label tables, server classification sets, and shared `resolveUnsettledStopReason` priority `residualRisk > stop_failed > stop_proof_incomplete`) and extended internal `ERROR_CODES` with `DEADLINE_EXCEEDED` (HTTP `504` → public `INTERNAL_ERROR`) and `CANCELLED` (HTTP `409` → public `STALE_CONTROL`) while preserving the closed 11-code / 14-field public MCP error contract; added `packages/protocol/src/sidecar-error.ts` for unified Sidecar error serialization with internal `retryable` propagation; and added `packages/sidecar/src/diagnostics-ring.ts` (`SidecarDiagnosticsRing`, bounded `N=16`, token-only `{ source, reason, count, lastAt }` entries with zero raw payloads or paths) exposed via optional `GET /v1/health` `diagnostics`.
- **Driver-Neutral Process Spawn & NDJSON JSON-RPC Transport Foundations**: Extracted `packages/platform/src/spawn-process.ts` (`spawnManagedProcess`) across all 4 managed subprocess call sites (`agy-acp`, `codex-gpt`, `hermes-acp`, `worktree-git-exec`, retaining `spawnAgyProcess` alias) and extracted `packages/drivers/src/json-rpc-transport.ts` (`JsonRpcTransport`, retaining `acp-transport.ts` re-exports) with explicit `retainOnStdoutEof`, synchronous `onResponse` isolation, `onRequest` rejection handling, and throttled diagnostics.

### Changed
- **Single-Track `ProtocolExitFact` Convergence & Lossless UI Error/Reason Wiring**: Converged all write and read paths (`writes-settle.ts`, `writes-case-control.ts`, `writes-advance.ts`, `case-advance-single.ts`, `queries.ts`, `board-exit-projection.ts`, `wait-validate.ts`) onto single-track `ProtocolExitFact` (inserting `delivery`/`question` posts before assembling `ProtocolExitFact`, wiring `caseState` into `computeProtocolSuggestedActions`, verifying historical `current_v`/`current_q` Post IDs in `exit-control-read.ts`, and replacing legacy read-boundary upgrade in-place inside `legacy-compat.ts` under the 80-line cap); re-exported `McpErrorResultBranch` and `PublicErrorCode` type-only from `@ovsr/protocol/ui`, upgraded `ParsedToolResponse<T>` to preserve full 14-field error details across board actions (`write_uncertain`, `STALE_CONTROL`, `BUSY`, `stale_cursor`), and replaced the 4 hand-maintained maps in `packages/ui/src/reason-labels.ts` with direct `@ovsr/protocol/ui` lookups while keeping `@ovsr/ui`'s 29 public runtime exports unchanged.

### Fixed
- **MCP `stdio` EOF/Frame-Size Guards, Transient Wait Read Resilience & Write-Uncertain Safety**: Separated `inputEnded` (allowing in-flight accepted requests to flush responses) from `outputClosed` in `packages/mcp/src/stdio-transport.ts`, removed duplicate stdin EOF closing in `packages/mcp/src/bin.ts`, enforced chunk-safe `4 MiB` frame / `8 KiB` `Content-Length` header limits with persistent output error listeners and `handleMessage` `.catch` guards; unified public `WRITE_UNCERTAIN` projection to `reason: 'write_uncertain'` while blocking `next: 'query_request'`/`'retry'` on non-`requestId` writes (`peer-ask`, `open_scene`); added pre-mapping transient read resilience in `wait`/`submit_wait` without reusing stale caches on final verify; routed all Sidecar HTTP early-return `403`/`404`/`409` errors through `sendError`/`serializeSidecarError`; switched `performCodexReadOnlyThreadRead` to an explicit discriminated union that persists `stopEvidence` before verdict evaluation; and hardened board UI `loadArtifactSlice` (per-slot `loadToken` + real `nextOffset: null` preservation), `handleBootstrapResult` runtime structure guards, and single-point `setBoardErrorBanner` sticky `write_uncertain` protection across silent polls and in-flight detail refreshes.

## [5.3.0]

### Added
- **Unified Responsive Multi-Column Board Grid & Anchored Full-Width Floating Popover**: Replaced the `920px` split-pane / narrow drill-down dual layout (`isWideLayout`, `narrowDetailOpen`, `NarrowDrillBar`, `ActiveConversationLane`) with a unified responsive CSS Grid (`repeat(auto-fill, minmax(min(100%, 300px), 1fr))` with `align-items: start`) and a single full-width anchored floating detail Popover (`packages/ui/src/components/AnchoredDetailPopover.tsx` + package-internal zero-DOM geometry engine `packages/ui/src/popover-geometry.ts`, keeping `@ovsr/ui`'s 29 public runtime exports unchanged). Active items render as a flat cross-conversation grid strictly ordered with `本会话` first (with conversation eyebrow badges and left accent), while history retains collapsible root-conversation lanes with multi-column grids inside. The Popover features a semi-transparent `evenodd` cutout backdrop keeping the source card crisp and toggleable, aligned caret, automatic `bottom` / `top` / `floating` placement with mid-viewport auto-scroll expansion and compact `height: auto; max-height`, sticky anti-blindness bar (`待决` / `⚠ 占位` + `← 返回所属协作`), scrolling `.ov-detail-head` with single-line sticky `.ov-tabbar`, anchor-preserving Case↔Run drill-down, layered `Escape` dismissal (`ContextPreviewModal` before Popover), and synchronous entry-anchor focus restoration; upgraded offline preview presets to `1440 / 1200 / 760 / 420 / 340px`.
- **Targeted `failed_incomplete` Blind Refill on Original `Q1` & Zero-Active Partial `publish`**: Extended `packages/protocol/src/resume-plan.ts` and `resume-plan-helpers.ts` plus `packages/store/src/gather-broadcast.ts` so `failed_incomplete` blind rounds can refill only missing seats on the original `solicitPostId` (`reuseSolicitPostId: Q1`, preserving read-only formal blind semantics without rewriting a new trigger post), `next: 'review'` starts a fresh `Q2`, and `publish` with zero active runs and existing replies broadcasts partial results (`incomplete: true, missingMembers`) with full idempotent replay while keeping `waiting/needs_ruling/published` without explicit `next` rejected via `ruling_direction_required`.

### Changed
- **Lighter External/Board Blind-Review UX with Explicit Worker-Side Isolation**: Removed adversarial lock walls from external read projections and the live board (`packages/store/src/visibility.ts`, `packages/ui/src/blind-visibility.ts`) in favor of non-blocking light progress hints and explicit worker-side isolation (`checkRunEligibleForWorkerSource` / `isPostVisibleToWorker`) covering cross-case `sourceRunId`, same-case numeric `refs`, delivery selection, and chronological gather broadcast merging; retained strict ephemeral `input.threadId` / `codex-thread:` redaction via `stripEphemeralInputForExternal` and tightened `review_loop` cross-segment `solicitPostId` rail grouping, rerun submitted-state retention, closed-case `salon` visuals, and active `ask_human` `supersededReply` filtering.

### Fixed
- **Driver P1 Guards (ACP Config Merge, Dual-Threshold Permission Breaker, Codex Request Scope & Read-Only Warnings)**: Distinguished full session-open config snapshots from incremental by-`id` `configOptions` merging in `packages/drivers/src/acp-session.ts` (preserving omitted `category`/`options` metadata via synchronous `onResponse`); upgraded `packages/drivers/src/acp-permission.ts` to dual consecutive (5) + cumulative (15) denial breaker thresholds with session-gated reset on real progress; unified `classifyCodexRequestScope` in `packages/drivers/src/codex-gpt-protocol.ts` so wrong-`turnId` requests return `-32602` and unscoped interactive requests count toward the breaker without resetting after trip; added deduplicated `readonly_policy_unverified` warnings in `hermes-acp-helpers.ts` with explicit `access` propagation; and guarded `salon_blind` seed unlocking in `packages/sidecar/src/session-reuse-helpers.ts` against superseded ephemeral reruns.

## [5.2.2]

### Fixed
- **ACP Synchronous Terminal-Frame Latch & Bounded Late-Permission Guard**: Added a synchronous `onResponse` hook in `packages/drivers/src/acp-transport.ts` so a matched `session/prompt` `end_turn` response latches `endTurnLatched` and freezes further text/tool updates before later lines in the same stdout chunk or subsequent microtasks are processed; `acp-lifecycle.ts` / `acp-lifecycle-helpers.ts` now check the latch before permission evaluation and reply to late post-`end_turn` permission requests with bounded cancellation instead of overriding `completed/end_turn` into `blocked/interaction_unavailable`, while preserving in-turn fail-closed permission checks and `onStarted` `start_record_failed` handling.
- **Strict Codex Remote-Completion Boundary & Quiescence-Verified Report Write Failures**: Extracted Codex terminal outcome routing into `packages/drivers/src/codex-gpt-outcome.ts`, tightening remote status parsing (`codex-gpt-turn-readback.ts`, `codex-gpt-connection.ts`) so missing, blank, or `unknown` remote turn statuses never infer `completed` from non-empty text and never enter the report-write path; when a confirmed remote `completed` turn fails to write local `report.md`, it now settles as `failed/artifact_write_failed` (preserving `originalStatus: "completed"` and `originalReason: "completed"`) and releases the run-level lock only after `finalizeCodexSessionOutcome` verifies both the primary and readback processes have stopped (still downgrading to `unknown` if either remains unverified).
- **Board Blind-Hidden `reason` Masking, Batched Trigger-Run Attribution & Suggested-Action Normalization**: Forced `reason: null` on both blind-hidden board Run projections (`projectBoardRun` and `projectEmbeddedCaseRun`, with explicit zero-leak coverage), removed raw `run.reason` output from `RunDetailView`'s blind-hidden branch, and added batched per-page trigger-run lookup (`board-exit-projection.ts` / `board-queries.ts`, zero N+1) that populates `BoardCaseExitProjection.triggerRunId`/`triggerRunStatus`/`triggerRunReason` only when the source run is same-case, visible (`!hiddenRunIds`), and status-aligned (`blocked`/`failed`/`unknown`), with non-blind fault previews falling back to `diagnosticMessage`. Exported single-source `normalizeBoardSuggestedActions` in `@ovsr/protocol/ui` to map legacy `single` `'retry'` actions to `'resume'` and filter MCP-only `'query_detail'` without altering MCP `overseer_wait` contracts.
- **Zero-Active Stop-Control Guard & Stale-Page Lane Ordering**: Centralized `canStopCase` (`running || (waiting && activeRunCount > 0)`) in `packages/ui/src/formatters.ts` across all three `stop-case` UI controls and `controller-ui-actions.ts#stopCase`, preventing zero-active `waiting` cases (including unreleased `unknown` holds) from rendering or invoking stop actions; removed cached tail-page `activeRuns` promotion in `conversation-lanes.ts` so 4-tier lane priority relies strictly on authoritative `activeRunCount` (`needs_decision`/`fault`/`interrupted` waiting → `running` → quiet `waiting` → history).

### Changed
- **Clearer Live Board Status Copy, Wall-Clock Timestamps & Action Hierarchy**: Added a private `packages/ui/src/reason-labels.ts` mapping (merged with `review-basis.ts` delivery/unavailable labels while keeping `@ovsr/ui`'s 29 public runtime exports unchanged) so exit reasons, trigger sub-reasons, and terminal fault cards render localized Chinese labels with raw codes preserved in `title` tooltips; updated `LiveTime` to render `<prefix>于 HH:mm:ss` with full local datetime `title` tooltips (eliminating duration/timestamp ambiguity); split static list-card `.ov-suggested-chip` badges from interactive detail `.ov-suggested-btn` buttons in `board.css`; preferred `sourceRunId ?? triggerRunId` in `review-basis-delivery.ts`; and updated `scripts/ui-preview-scenarios.ts` with Scenario 9 (`settle-clarity`) and aligned Scenario 3 (`unknown-stale`).

## [5.2.1]

### Fixed
- **Single-Run Delivery Validity & `current_v` Alignment**: Updated `commitRunSettlementAndAdvanceTx` to determine delivery validity solely from `decideSingleSettlement` (only `closed/single_completed` writes `effective: true` and sets `cases.current_v = deliveryPostId`); failed, blocked, cancelled, `unknown`, `ask_human`, invalid-action, and actual `stopped_during_settlement` outcomes now archive `effective: false` without advancing `current_v`, keeping `close(acceptVersion)` and `loadEffectiveDeliveryForCase` consistent with multi-member cases.
- **v4.3.0 In-Place Migration & Existing-Ledger Read Compatibility**: Extracted zero-cycle leaf helpers in `packages/store/src/legacy-payloads.ts` to cover both newly migrated and already-migrated v5.0–v5.2.0 ledgers across four legacy gaps: normalizing `isValidDelivery: false` to `effective: false` in migration and read projections (`queries.ts`, `board-queries.ts`, `writes-resume-context.ts`, `writes-case-control.ts`), propagating `payload.returnFromAsk` inside blind-review visibility closure, accepting both `$.plan` and `$.resumePlan` (defaulting missing `targetMembers` to `[]`), and normalizing legacy `pendingWakes` with deterministic revision-independent keys across `listPendingWakesRead`, `clearPendingWakesTx`, and both `recoverTx` branches.
- **Blind-Review `stopEvidence` Masking, Ephemeral `detail` Redaction & Cross-Run Artifact Anchor**: Masked `stopEvidence: null` on external blind-hidden run projections while switching `buildFinalStopReceipt` to internal `internal_gather` stop-evidence inspection (preventing settled local blind runs from being misclassified as `unresolvedRunIds` after memory cleanup); stripped ephemeral `binding.threadId` and `codex-thread:` session keys in external `query(detail)` using the same single-source helper as `board-projection.ts`; anchored `resolveAuthorizedArtifactPath` to `path.join(realpathSafe(runsDir), runId)` with directory/file symlink rejection to block `runs/A -> runs/B` traversal and aligned `queryArtifactView` on both UTF-8 start and end code-point boundaries.
- **Probe-Aware Board IPC Timeouts, Default `implement` Slot Routing & Empty Optional Control Strings**: Extended `resolveIpcTimeoutMs` to apply probe-backed read timeouts to `open_board` and catalog-bearing `board_list` (keeping `includeCatalog: false` at 5000ms and honoring explicit `defaultMs`); routed `overseer_dispatch({ purpose: "implement" })` without explicit slot/adapter to the configured `worker` slot while preserving legacy and hot-rebind `requestId` replays; allowed empty/whitespace optional `reason`/`summary`/`note` strings on `case(pause|close|release)` while keeping `release.workspaceId` and `start`/`resume` strictly non-empty.
- **GPT `default` Change Manifests, Codex Post-Resume Busy & Final-Answer Merge, and `agy-acp` Pre-Start Guard**: Propagated `detail.access` to `resolveSourceRunContext` and replaced unbounded `readFileSync` with a single anchored bounded manifest reader (`<= 256 KiB` with `scopeGaps` element and `diffTruncated` boolean checks) so GPT `default` attaches `[变更清单]` alongside `report.md` and only reports missing/corrupt manifest gaps on worktree write runs; extracted `codex-gpt-turn-readback.ts` to keep `codex-gpt-protocol.ts` and `codex-gpt-session.ts` under the 800-line cap, checked `thread.status.type === "active"` plus top-level/nested `activeWriter` after `thread/resume` and re-checked latched external activity before `thread/settings/update`, and merged same-`id` Codex agent items without empty overwrites, phase downgrades, or stale length-preference; made `agy-acp` fail closed before `mkdirSync` (`blocked/executable_not_found`, `preStartBlocked: true`) when no executable is found and deferred `sessionKey` binding until paired with `acpSessionId`.

## [5.2.0]

### Added
- **Query Conversation Attribution (`callerConversationId` & `conversationId`)**: Propagated read-only MCP actor identity to `overseer_query`, exposing `callerConversationId` on the `projects` view, hoisting `conversationId` onto `CaseStatusView`, projecting blind-safe `conversationId` onto `list` run entries, and preserving untruncated `conversationId` values under `compact` pagination budgets.
- **Controlled Numeric `refs` Expansion & Full/Delta `ask_human` Guidance**: Allowed non-blind `ask_reply` turns to expand up to 16 same-case visible non-control numeric post references (`#N` / `N`, including `gather` `payload.replyPostIds` with cross-reference deduplication and existing `runsDir`/budget guards), and emitted concise `ask_human` format instructions in both full and delta non-inline multi-member prompts (strictly omitted on inline child turns).

### Changed
- **Tightened Write-Boundary `conversationId` Validation**: Unified JSON Schema and runtime validation on `dispatch`, `case(start)`, and `submit_wait` using a single-source Unicode code-point rule (`1–256` non-control, non-whitespace code points after trimming outer non-control whitespace); read-only query filters remain permissive for historical values.
- **Slimmed `ask_reply` Prompts**: Omitted parent full `brief`, parent `imagePaths`/`images`, and duplicate parent `sourceRunId` injection on `via="ask_reply"` turns while attaching a single-line non-blind Case title and self-contained question reminders.
- **End-to-End Parent/Child `deadlineAt` Alignment**: Computed parent run deadlines from a single source across `CaseEngine`, `PeerInlineHub`, `LaunchRunRequest`, and `driver-start-context.ts`, capped inline child run deadlines to parent `deadlineAt`, removed the 50ms lower clamp in `PeerInlineHub`, and enforced external `context.deadlineAt` across `codex-gpt` pre-send handshakes, paginated `project/list`, `turn/start` confirmation, runtime, silence probes, and empty-output final `thread/read` readbacks without deducting startup time from post-`onStarted` `hardTimeoutMs`.

### Fixed
- **Authoritative First-Bind `threadId` Conflict Enforcement (`binding-sync`)**: Delegated `syncRunBindingColumns` to `checkSessionAndMemoryConflicts` (covering unclosed cross-case persistent runs, blind-review generic redaction, and explicit custom `session_key` runs binding a new `threadId`), checked dual `threadId` + `sessionKey` candidates in member rosters, and prevented driver failure settlements from writing back `threadId` values rejected by `onBound`/`onBeforeSend`.
- **Inline `PeerInlineHub` Re-Entrancy, `unknown` Guard, Interruptible Probe & Ordered Shutdown**: Added bidirectional same-case target re-entrancy protection (`BUSY/target_busy`) and blind-redacted `STALE_CONTROL/unresolved_runs` blocking in `reserveInlinePeerAskTx`; enforced a single absolute `askDeadlineAt` across interruptible bounded driver probes, post-reserve wait recomputation, and late-settlement rejection; wired HTTP disconnect (`res.once('close') && !res.writableEnded`) `AbortSignal` cancellation; and drained `PeerInlineHub` (`503 draining`, aborting probes/waiters and cancelling both active `#childWaiters` and late `#childToParent` children with bounded local stop settlement) before closing HTTP/Store during shutdown.
- **Author Worktree Read-Only Isolation**: Isolated read-only reviewers, `ask_reply`, and inline child runs under case-owned author worktrees (covering `review_loop`, single/multi `workspaceMode="worktree"`, legacy `control(start)` intent fallback, and write-originated asks) back to `sourceCheckoutRoot + caseCwdRel` while preserving explicit read-only `workspace.mode="reuse"` mounts (including scoped consults) and `ReviewBasis: frozen` diffs, and prevented `finalizeRunDeliveryArtifacts` from writing bogus `ReviewBasis: live` while preserving `report.md` archival.

## [5.1.0]

### Added
- **React 19 Live Board Overhaul & Host Theme Synchronization**: Upgraded the single-file MCP App board (`@ovsr/ui`) to React 19 with split-pane / narrow drill-down layouts, full Antigravity host theme CSS variable synchronization, root conversation swimlanes with OVSR-derived titles and live status summaries, compact Case-grouped worker sub-lists with pure SVG stop icons, template micro-visuals (`review_loop` rail, `salon` consensus matrix, `blockingBlind` progress bar), collapsible `toolEvents` trajectories, `agy-acp` wire usage summaries, and explicit-preview `updateModelContext` mounting (permanently prohibiting `sendMessage`).
- **3-State `ReviewBasis` & Diff Gap Visibility**: Surfaced `live` / `frozen` / `unavailable` review-basis cards, relative-baseline vs `comparedToRunId` indicators, zero-byte patch disambiguation (`patch_missing_or_empty` retry vs verified zero-change), and blind-safe Case delivery summaries on the live board.
- **Throttled Live Activity Tracking (`hooks.onActivity`, Zero Schema Drift)**: Connected `agy-acp`, `hermes-acp`, and `codex-gpt` runtime activity hooks via leading+trailing 1500ms throttling (`RunActivityTracker`) and single-transaction `StorePort.recordRunActivity` (reusing existing `runs.activity_text`, `runs.updated_at`, and bounded `result_json.toolEvents` with startup anti-overwrite and slow-lock backoff), plus live activity and original diagnostic display in `RunDetailView`.
- **Two-Tier ACP Permission Handling & Read-Only Guard Hardening**: Verified via isolated live probes against `hermes-agent 1.1.1` and `Antigravity ACP Server 1.6.1` that replying `selected(reject_once)` prevents writes while allowing agents to recover cleanly to `end_turn`. Added `acp-permission.ts` with tightened narrow allowlisting (supporting real AGY `call_mcp_tool` nested payloads and private bounded `toolCallMetaById` lookup, blocking `edit`/`delete`/`move`/`execute` kinds), in-flight `reject_once`-only local denial with a synchronous atomic cap of 5, `hermes-acp` read-only `mode` bypass prevention (including default-access `consult`), and read-only boundary hints in `source-context.ts`.
- **Declarative `overseer_query` Validation, `list.caseId` & `case(resume).reason`**: Centralized allowed keys across all 10 `overseer_query` views in `packages/protocol/src/query-views.ts` (Fail-Closed `-32602` on misplaced view parameters such as `includeActivity` outside `projects`), wired SQL-level `list.caseId` filtering, and persisted optional `overseer_case(resume).reason` with idempotent replay recovery.
- **Structured 4-State `BUSY` Lock & Unresolved `unknown` Diagnostics**: Unified workspace write-lock conflict classification (4 occupancy states + `conflictingCaseIds` in the closed 14-field MCP error whitelist) and `session_busy`/`memory_busy` classification (distinguishing active runs `next: "wait"` from pure unreleased `unknown` holds `next: "release"` with `unresolvedRunIds`), while piping compact symbolic original-reason chains into visible `overseer_wait` / `overseer_submit_wait` summaries (strictly masked on blind-hidden runs).

### Changed
- **Single-Source Capability Narrowing & Candidate Filtering**: Moved static × probed capability intersection and 6-way requirement checks into `@ovsr/protocol/drivers.ts` so `recommendWorkerAlternatives`, `DriverRegistry`, and Sidecar `candidates`/`alternatives` share one canonical eligibility filter.
- **Unified Settlement Diagnostics & UI Light/Heavy Field Ownership**: Consolidated single-run and multi-member settlement degradation, `isUnstartedBoundRun`, and redacted diagnostic persistence into `settlement-diagnostics.ts`; isolated list vs detail field ownership in `packages/ui/src/run-merge.ts#mergeListRunIntoCachedDetail` so polling updates never clobber verified `worktreeState`/`diffBytes` or leak newly hidden blind-review caches.
- **Blind-Safe Codex Thread Titles & Desktop Project Resolution**: Routed single and multi-member Codex persistent threads through `resolveRunThreadTitle` (using neutral `OVSR · <template> · <case8> · <memberId>` titles on blind turns), expanded `listAllDesktopProjects` for `data`/`roots[]`/`root` payloads, and mapped worktree runs back to `sourceCheckoutRoot` before project matching.

### Fixed
- **ACP Stop Budget, Uncontrolled Crash Lock Retention & Original Diagnostics**: Unified monotonic 8-second stop deadlines across permission cancellation and Phase 1–3 (`acp-stop-budget.ts`), fixed unreachable `endStdin()` on `deliveryUnconfirmed`, added `stdoutEofSeen` convergence guarding across `pending`/`confirmed`, forced confirmed prompts that exit without a normal RPC response (including `stdin_error` and uncontrolled `blockedReason` crashes without `protocolStop: true`, while keeping empty `{}` → `failed/missing_stop_reason` and prioritizing unsettled `descendants_unverified`) to settle as `unknown/missing_terminal_frame`, and preserved `originalStatus`/`originalReason`/`diagnosticMessage` end-to-end across drivers, Store, Sidecar, Wait, and UI.
- **Codex Interaction Denial Breaker & Session Continuity**: Added `-32602` mismatch rejection on server requests with wrong `threadId`, ordered pre-`turnId` buffering, real-progress-only denial counter resets (ignoring declined/started tool lifecycle chatter), silence-probe wake racing so breaker trips do not misreport `turn_timeout`, lock-preserving `unknown/interaction_unavailable` settlement when already dispatched without a terminal frame, and `mode`-insensitive Codex fingerprint matching for historical persistent threads.
- **Redaction Hardening**: Extended `sanitizeEngineLogText` to cover quoted multi-word secrets/Bearer tokens and quoted/spaced Windows & POSIX paths across both single and multi-member early exits.

## [5.0.0]

### Changed
- **Clean-Room TypeScript 7-Package Architecture**: Rewrote AGY Overseer from the ground up as a strict, zero-circular-dependency 7-package TypeScript workspace (`@ovsr/protocol`, `@ovsr/platform`, `@ovsr/store`, `@ovsr/drivers`, `@ovsr/sidecar`, `@ovsr/mcp`, `@ovsr/ui`) using Node.js `>=22.18.0` native Type Stripping for development/CI while preserving the self-contained 11-file pure-static bundle with zero runtime `node_modules` for end users (Node.js `>=22.13.0` target runtime).
- **Zero-Framework Modular Browser Board (`@ovsr/ui`)**: Rebuilt the single-file MCP App board (`dist/board.html`) into 8 acyclic browser modules + isolated `boot.ts` with responsive split-pane / narrow inline-detail layout, safe bounded DOM Markdown rendering, strict HTML-injection prohibitions, and `node:vm` syntax verification.
- **Pure-Node Deterministic Release Pipeline & Dual-Profile Isolation**: Replaced external zip tooling with pure-Node ZIP32 packaging and strict `verifyReleaseArchive` integrity/AST/path-leakage verification; added physical `next` vs `release` profile isolation across plugin names, MCP server names, board resource URIs, data dirs, and temp worktree dirs.
- **Streamlined CLI Discovery Environment Variables**: Standardized Codex CLI override to `CODEX_CLI_PATH` (removing legacy `CODEX_EXE` and TOML overrides), kept `HERMES_CLI_PATH`, and delegated `agy` and `git` discovery directly to Desktop process `PATH` (removing `AGY_EXE` and `GIT_EXE`). See the environment variable migration table in [INSTALL.md](./INSTALL.md).
- **Unified Single-Source Rules & Roster-Agnostic Skill Handbook**: Unified `release` and `next` channel `rules/AGENTS.md` generation from the single source `plugin/rules/AGENTS.md` (with channel-token substitution and residual-token guard in `scripts/build.ts`), and streamlined `plugin/skills/overseer/SKILL.md` around guidance-first, roster-agnostic catalog selection, explicit `workerId`/`purpose` usage, root-cause batching and rework stop-loss, and pre-rework evidence verification.

### Added
- **Atomic In-Place `v4.3 / v4.4.x → v5.0.0` Ledger Migration**: Opening an existing `v4.3.0` / `v4.4.x` `overseer-v4.sqlite` automatically writes and verifies a `.v43-backup.sqlite` cold backup, then atomically migrates timestamps (`INTEGER` → ISO `TEXT`) and post kinds (`solicit`/`broadcast`/`ask`/`handover` → `question`/`gather`) while preserving `posts.id` continuity, `sqlite_sequence`, and unpublished blind-review redaction.
- **Legacy Sidecar Coexistence Guard**: Detects active legacy v4 Sidecar lock/IPC files (`sidecar-ipc.json`, `sidecar-lock.sqlite`) and fails closed with `BUSY` (`legacy_sidecar_active` / `legacy_sidecar_lock_active`) to prevent dual-Sidecar database contention during upgrades.
- **Living Architecture Specs & Guard Suites**: Established 4 living domain specs under `docs/specs/` (`runtime-packaging.md`, `kernel-store.md`, `drivers.md`, `case-protocol.md`) guarded by automated layering, AST, doc-example, and spec-index tests.
- **Configurable Driver Probe Timeout (`workers.json` & Env)**: Raised the default CLI probe timeout from `2500ms` to `15000ms` to accommodate cold Windows CLI startups (such as `hermes acp --help`), added hot-reloaded top-level `probeTimeoutMs` (`1000`–`60000` ms) in `workers.json` v2 plus `OVSR_DRIVER_PROBE_TIMEOUT_MS` env override, and aligned MCP IPC timeouts for probe-bearing queries, `reconcile`, and dispatches.

### Fixed
- **Prevent False-Success `agy-acp` Runs on Missing `model` Options**: Added a pre-send `requireModelReady` gate on `agy-acp` so transient `session/new` failures (or explicit `session/resume` `configOptions` responses) lacking a ready `model` option / `observed.model`, or RPC errors from `session/set_config_option(model)`, fail closed before `session/prompt` as `blocked/model_unavailable` (`preStartBlocked: true`, refunding budget and omitting `delivered*`), and surfaced deduplicated `configWarnings` in `result.warnings` while keeping `session/resume` without `configOptions` and `thought_level`/`mode` best-effort.
- **ACP Multi-Step Summary/Preview Distortion**: Tracked the post-tool tail segment in `acp-lifecycle.ts` and shared `stripTopLevelOvsrActionFences` from `@ovsr/protocol` so multi-step ACP runs derive `summary` and `preview` from the final post-tool prose (falling back safely to full text when empty or action-only) while keeping `reportText` / `report.md` completely lossless and delegating final preview truncation to Sidecar.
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

[Unreleased]: https://github.com/Pegaiur/agy-overseer/compare/v5.1.0...HEAD
[5.1.0]: https://github.com/Pegaiur/agy-overseer/compare/v5.0.0...v5.1.0
[5.0.0]: https://github.com/Pegaiur/agy-overseer/compare/v4.4.1...v5.0.0
[4.4.1]: https://github.com/Pegaiur/agy-overseer/releases/tag/v4.4.1
[4.4.0]: https://github.com/Pegaiur/agy-overseer/releases/tag/v4.4.0
[4.3.0]: https://github.com/Pegaiur/agy-overseer/releases/tag/v4.3.0
[4.2.0]: https://github.com/Pegaiur/agy-overseer/releases/tag/v4.2.0
[4.1.0]: https://github.com/Pegaiur/agy-overseer/releases/tag/v4.1.0
[4.0.0]: https://github.com/Pegaiur/agy-overseer/releases/tag/v4.0.0
[2.6.0]: https://github.com/Pegaiur/agy-overseer/releases/tag/v2.6.0
