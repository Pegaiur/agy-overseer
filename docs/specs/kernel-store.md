# kernel-store — 协议核心、SQLite 4 表账本与进程停稳契约

> 覆盖域：核心错误码与封闭 14 字段错误分支、`canonicalIntent` / `ProtocolExitFact` / `ProtocolExitEnvelope`、`overseer-v4.sqlite`（`user_version = 5`）4 表 `STRICT` Schema 与 10 索引、单事务 `BEGIN IMMEDIATE` + `SAVEPOINT ovsr_advance_sp`、`visibility.ts` Worker 侧盲审隔离与外部轻提示、`return_holds_json`、统一 4 态写锁诊断与 `unknown`/`release`、`recover()`、8s 停稳、环境清洗、`.done` 信号与 `IpcClient` 重连边界。

## 边界红线

1. **纯竞态内核与事务无外部 I/O 红线**：
   - 目录访问、文件读写与工具审批归宿主 Harness；OVSR 仅守并发写锁、会话/记忆键互斥、状态真实性、防递归与本地 IPC 防串台。
   - `@ovsr/store` 全部写方法严格在单事务 `BEGIN IMMEDIATE` 内同步完成，任何子进程、Git 探测、文件写入、`realpath`/`existsSync` 或网络 I/O 必须严格置于事务之外；全部 9 处工作区写入口（`writes-start-run.ts`、`writes-worker.ts` ×2、`writes-case-open.ts`、`writes-case-multi.ts`、`writes-case-reserve.ts`、`writes-case-step.ts`、`writes-advance.ts`、`writes-inline-peer.ts`）统一在进事务前调用 `packages/store/src/workspace-lookup.ts#preResolveWorkspaceAliasesRead` 生成只读 `pathAliases` 与 `t0` 物理快照。
   - `@ovsr/store` 严禁静态导入或同步 `require('node:sqlite')`，仅允许在 `packages/store/src/index.ts#openStore` 与 `packages/store/src/legacy-lock.ts#acquireLegacySidecarLockGuard` 内动态 `await import('node:sqlite')`。
2. **Schema 零漂移、v4.3.0 原子迁移与 Fail-Closed 核验红线**：
   - 连接必须强制开启 `foreign_keys = ON`、`busy_timeout = 2000`、`journal_mode = WAL`、`synchronous = FULL`。
   - 空库（无表且 `user_version === 0`）自动建表；命中现役 v4.3.0 账本（`INTEGER STRICT` 时间列 + `posts.kind` 含 `solicit`/`broadcast`）时由 `packages/store/src/migrate-v43.ts#migrateLegacyV43Schema` 先冷备再单事务原子迁移至 v5 规范 DDL（保留未公开盲审语义并核验外键与完整性）；其他已有库严格核验 `user_version === 5`、4 张 `STRICT` 表、规范列类型与全部 10 个索引名，不符即抛 `ContractError(INVALID_INPUT)`。
3. **写锁与 `unknown` 占位诚实性红线**：
   - 同检出双写或物理路径祖先/子孙重叠（含 `gitState = 'unknown'` 的 `gitProbeAnchor` 重叠）一律由 `packages/store/src/workspace-locks.ts#assertWriteLockAvailable` 与 `#acquireWorkspaceWriteLock` 统一检出并报 `BUSY/workspace_busy`（工作区行缺失报 `NOT_FOUND` 而非误报 `BUSY`），全量遍历全部重叠工作区（`ORDER BY w.id ASC`）区分 4 态占位性质（活跃写 / 未释放 `unknown` / 遗留写锁占位 / 等待归属），分别收集 `r.case_id` 与 `w.owner_case_id` 入 `conflictingCaseIds`；仅未释放 `unknown` 进入 `unresolvedRunIds`，遗留写锁占位 Fail-Closed 报 `BUSY` 但绝不入 `unresolvedRunIds`；`next` 按含活跃写 `'wait'` / 纯未释放 `unknown` `'release'` / 其余 `'query_status'` 推导，**严禁静默建树、严禁自动释放或跨案派生 `close`/`stop`**。
   - **零 DDL 双类 `t0` 物理快照严格分离**：
     - **工作区写锁快照（`workspaces.lifecycle_json`）**：仅在取得工作区写锁（`writer_run_id IS NOT NULL`）时写入 `lockedPhysicalCheckoutRoot`/`lockedPhysicalCheckoutKey`/`lockedPhysicalAnchor`（只读 `reuse` 不取工作区写锁，故可无此快照）；在 `writer_run_id IS NOT NULL` 或 `owner_case_id IS NOT NULL` 有效期内严禁覆写，全部释放后方可清理/刷新；重叠判定同时消费该快照、事务外预解析 `pathAliases` 与词法回退，运行中 Junction 改指仍拦截原检出并发写。
     - **Run 产生期归属快照（`runs.input_json.expectedLockedCheckout`）**：对全部 Run 预留写入（含 `direct`、`worktree`、只读 `reuse` 与 `writes-inline-peer.ts` 预留只读子 Run，严守 `peer-inline.ts` 零改动），记录该 Run 不可变产生期物理检出归属（共享工作区行被他案持锁时，两类快照可指向不同检出）；锁释后 `sources[]`（`source-freeze-helpers.ts`）与 `sourceRunId`（`case-prompt-required.ts`）优先消费上游 Run 的 `expectedLockedCheckout`（仅缺快照的超旧历史行回退共享 `ws.checkoutRoot`）。
   - Run 落 `unknown` 或非 `cancelled_before_send` 存在未停稳 `stopEvidence` 时，强制降 `unknown`、**保留 `writer_run_id` / `session_key` / `memory_key` 占位、保持 `released_at = NULL`、严禁退款**，并在缺失驱动原始诊断时由 Store/Sidecar 补录 `originalStatus`/`originalReason`（绝不覆写既有驱动诊断），仅可由显式 `release` 解除；`packages/store/src/session-keys.ts#checkSessionAndMemoryConflicts` 合并同一请求项命中的全部 `session_key` 与候选 `threadId` 冲突行，参照 `workspace-locks.ts` 区分活跃运行（`next: 'wait'`）与纯未释放 `unknown` 占位（附 `unresolvedRunIds` 且 `next: 'release'`，盲审不再额外遮蔽诊断线索）。
4. **8s 停稳与 `endTurnReceived` 锁存红线**：
   - `stop()` 单次共享 Promise 并锁存首次 `cause`；原进程已退出时严禁按 PID 调用 `taskkill` / `kill` 追杀。
   - Windows `taskkill /PID <pid> /T /F` 退出码 `0` 或 `128` 均不能证明后代停稳；主动销毁管道触发的 `close` 严禁计入自然 `closeSeen`；`endTurnReceived` 同步锁存后严禁再发协议 cancel，迟到 `stop` 不得覆盖完成事实。
5. **环境防递归与 IPC 严禁盲目重投红线**：
   - `buildSidecarEnv` 仅复制字符串值，大小写不敏感剔除 `ANTIGRAVITY_*` 与 `PLUGIN_*`、不主动注入且保留既有 `AGY_OVERSEER_WORKER_ROLE`（保全 Sidecar 启动期纵深防递归守门）并保留代理/证书/工具链/`OVSR_*`；`SidecarLauncher` 拉起独立 Sidecar 时无条件经 `buildSidecarEnv(options.env ?? process.env)` 清洗、先按原工作目录绝对化入口路径（空白路径 Fail-Closed 报 `SIDECAR_UNAVAILABLE`）并固定 `cwd: os.tmpdir()`（同步/异步 `spawn` 错误直映 `SIDECAR_UNAVAILABLE`，不静默回退业务目录；显式 `CODEX_CLI_PATH`/`HERMES_CLI_PATH` 覆盖建议使用绝对路径）。`buildWorkerEnv` 在此基础上额外大小写不敏感剔除既有 `AGY_OVERSEER_WORKER_ROLE` 并注入唯一目标角色；`hasWorkerRoleEnv` 仅对非空白字符串返回 `true`。
   - `IpcClient` 仅对 `not_delivered_offline`（建连前拒连或 `503 + SIDECAR_OFFLINE`）与 `not_delivered_stale`（`409` + 明确实例/profile 失配证据）允许重连重试最多 1 次；写后断线/超时（`WRITE_UNCERTAIN`）、畸形响应与业务 `409` 严禁自动重投。
6. **历史兼容读边界隔离红线**：
   - 全部历史缺省兼容收拢于 `packages/protocol/src/legacy-compat.ts`（硬上限 `≤ 80` 行），仅执行 normalize-on-read，写路径永远输出最新规范结构。

## 权威代码与测试锚点

### 协议核心与平台原语（`@ovsr/protocol` / `@ovsr/platform`）
- 错误与领域：`packages/protocol/src/errors.ts#buildMcpErrorResultBranch`、`packages/protocol/src/sidecar-error.ts#serializeSidecarError`、`packages/protocol/src/sidecar-error.ts#deserializeSidecarError`、`packages/protocol/src/sidecar-error.ts#tryParseSidecarError`、`packages/protocol/src/reasons.ts#resolveUnsettledStopReason`、`packages/protocol/src/reasons.ts#lookupReasonLabel`、`packages/protocol/src/exit-boundary.ts#buildProtocolExitFact`、`packages/protocol/src/exit-boundary.ts#buildProtocolExitEnvelope`
- 意图、结算与读兼容：`packages/protocol/src/intent.ts#canonicalIntent`、`packages/protocol/src/intent.ts#normalizeSingleDispatch`、`packages/protocol/src/turn-spec.ts#compileInitialTurnSpec`、`packages/protocol/src/turn-spec.ts#compileRunTurnSpec`、`packages/protocol/src/v6-types.ts#parseV6WorkerConfig`、`packages/protocol/src/wait.ts#resolveRequestWaitTrackingKind`、`packages/protocol/src/sources.ts#normalizeValidatedSources`、`packages/protocol/src/settlement.ts#decideSingleSettlement`、`packages/protocol/src/write-delivery.ts#evaluateWriteDelivery`、`packages/protocol/src/legacy-compat.ts#upgradeLegacyExitFactToProtocol`
- 5 态 Wait 与 Port 契约：`packages/protocol/src/wait.ts#parseWaitId`、`packages/protocol/src/ports.ts#StorePort`、`packages/protocol/src/ports.ts#DriverPort`、`packages/protocol/src/ports.ts#SignalsPort`
- 路径与环境守门：`packages/platform/src/workspace.ts#probeWorkspace`、`packages/platform/src/linked-worktree.ts#inspectLinkedWorktreePointersSync`、`packages/platform/src/env.ts#buildSidecarEnv`、`packages/platform/src/env.ts#buildWorkerEnv`、`packages/platform/src/env.ts#hasWorkerRoleEnv`
- 进程停稳、信号与 IPC：`packages/platform/src/spawn-process.ts#spawnManagedProcess`、`packages/platform/src/process-tree.ts#createProcessTreeController`、`packages/platform/src/signals.ts#writeDoneSignal`、`packages/platform/src/ipc.ts#IpcClient`

### SQLite 账本、驱动与 Sidecar 编排（`@ovsr/store` / `@ovsr/drivers` / `@ovsr/sidecar`）
- Schema、迁移与动态入口：`packages/store/src/schema.ts#initializeAndVerifySchema`、`packages/store/src/migrate-v43.ts#migrateLegacyV43Schema`、`packages/store/src/legacy-lock.ts#acquireLegacySidecarLockGuard`、`packages/store/src/index.ts#openStore`
- 写锁、会话键与原语：`packages/store/src/workspace-lookup.ts#preResolveWorkspaceAliasesRead`、`packages/store/src/workspace-lookup.ts#extractLockedPhysicalSnapshot`、`packages/store/src/workspace-lookup.ts#extractRunExpectedLockedCheckout`、`packages/store/src/workspace-lookup.ts#mergeProjectGroupsByRoot`、`packages/store/src/workspace-locks.ts#assertWriteLockAvailable`、`packages/store/src/workspace-locks.ts#acquireWorkspaceWriteLock`、`packages/store/src/session-keys.ts#checkSessionAndMemoryConflicts`、`packages/store/src/writes-primitives.ts#ensureWorkspaceRow`、`packages/store/src/writes-primitives.ts#insertRunRow`、`packages/store/src/writes-primitives.ts#resolveEffectiveRunSettlement`、`packages/store/src/writes-primitives.ts#applySettledRunRowInTx`、`packages/store/src/binding-sync.ts#syncRunBindingColumns`
- 启停与预留：`packages/store/src/writes-start-run.ts#startCaseTx`、`packages/store/src/writes-start-run.ts#markStartedTx`、`packages/store/src/writes-start-run.ts#recordRunActivityTx`、`packages/store/src/writes-worker.ts#createWorkerDispatchTx`、`packages/store/src/writes-worker.ts#continueWorkerDispatchTx`、`packages/store/src/writes-worker.ts#retireWorkerTx`、`packages/store/src/writes-worker-lease.ts#acquireWorkerLeaseInTx`、`packages/store/src/writes-case-open.ts#openV6RoomTx`、`packages/store/src/writes-case-step.ts#stepV6RoomTx`、`packages/store/src/writes-case-multi.ts#startMultiMemberCaseTx`、`packages/store/src/source-freeze.ts#freezeCaseSourcesRead`、`packages/store/src/writes-case-reserve.ts#reserveCaseRunsTx`、`packages/store/src/writes-inline-peer.ts#reserveInlinePeerAskTx`、`packages/store/src/return-holds.ts#consumeReturnHold`
- 结算、恢复与控制：`packages/store/src/writes-advance.ts#settleRunAndAdvanceWithSavepointTx`、`packages/store/src/writes-advance-helpers.ts#findSegmentFaultSettlementInTx`、`packages/store/src/writes-advance-helpers.ts#resolveSegmentFaultBlockInTx`、`packages/store/src/writes-advance-helpers.ts#commitEffectiveDeliveryInTx`、`packages/store/src/writes-settlement-fallback.ts#commitSettlementFallbackTx`、`packages/store/src/writes-settle.ts#recoverTx`、`packages/store/src/writes-control.ts#reserveStopControlTx`、`packages/store/src/writes-control.ts#releaseRunTx`
- 盲审、广播与投影：`packages/store/src/gather-broadcast.ts#publishBlindSolicitInTx`、`packages/store/src/gather-broadcast.ts#hasActiveDirectRunForSolicit`、`packages/store/src/legacy-payloads.ts#stripEphemeralInputForExternal`、`packages/store/src/exit-control-read.ts#loadLatestSegmentExitControlFields`、`packages/store/src/queries.ts#queryCaseDetailAllPostsRead`、`packages/store/src/queries.ts#listProjectsRead`、`packages/store/src/queries-workers.ts#queryWorkersViewRead`、`packages/store/src/visibility.ts#buildBlindVisibilityContext`、`packages/store/src/visibility.ts#checkRunEligibleForWorkerSource`、`packages/store/src/visibility.ts#isPostVisibleToWorker`、`packages/store/src/queries-views.ts#queryArtifactView`
- 驱动抽象与注册表：`packages/drivers/src/types.ts#DriverAdapter`、`packages/drivers/src/fake-driver.ts#createFakeDriver`、`packages/drivers/src/registry.ts#DriverRegistry`
- Sidecar 引擎与结算容错：`packages/sidecar/src/diagnostics-ring.ts#SidecarDiagnosticsRing`、`packages/sidecar/src/settlement-guard.ts#executeSettlementWithGuard`、`packages/sidecar/src/settlement-guard.ts#UnresolvedSettlementFaultTracker`、`packages/sidecar/src/case-engine.ts#CaseEngine`、`packages/sidecar/src/case-engine-multi.ts`、`packages/sidecar/src/engine-helpers.ts#buildSettlementSignalTasks`、`packages/sidecar/src/run-runtime-state.ts#RunRuntimeState`、`packages/sidecar/src/driver-start-context.ts#buildDriverStartContext`、`packages/sidecar/src/activity-throttle.ts#RunActivityTracker`、`packages/sidecar/src/settlement-diagnostics.ts#resolveOutcomeSettlement`、`packages/sidecar/src/settlement-diagnostics.ts#buildEarlyExitSettlementInput`
- Sidecar 服务与 HTTP IPC：`packages/sidecar/src/service.ts#SidecarService`、`packages/sidecar/src/http-server.ts#createSidecarHttpServer`、`packages/sidecar/src/http-server.ts#mapContractErrorToHttpStatus`、`packages/sidecar/src/lock.ts#acquireSingleFlightLock`、`packages/sidecar/src/lock.ts#writeJsonAtomic`、`packages/sidecar/src/entry.ts#startSidecar`

### 无头 MCP、5 态 Wait 与 Gate 1 测试锚点（`@ovsr/mcp` / `tests/`）
- MCP 服务端与边界：`packages/mcp/src/entry.ts#createMcpServer`、`packages/mcp/src/validation.ts#validateDispatchInput`、`packages/mcp/src/validation-primitives.ts#defaultNextActionForError`、`packages/mcp/src/validation-primitives.ts#projectErrorToMcpBranch`、`packages/mcp/src/stdio-transport.ts#attachStdioTransport`、`packages/mcp/src/roots.ts#RootsManager`、`packages/mcp/src/sidecar-launcher.ts#SidecarLauncher`
- 5 态 Wait 与预算裁剪：`packages/mcp/src/wait-projection.ts#projectRunWaitItem`、`packages/mcp/src/wait-validate.ts#isTransientWaitReadError`、`packages/mcp/src/wait-orchestrator.ts#runWaitOrchestrator`、`packages/mcp/src/wait-budget.ts#fitWaitOutputToBudget`
- 单元测试套件：`tests/unit/protocol/protocol-w1a.test.ts`、`tests/unit/platform/platform-w1a.test.ts`、`tests/unit/platform/linked-worktree.test.ts`、`tests/unit/store/store-w1a.test.ts`、`tests/unit/store/workspace-locks.test.ts`、`tests/unit/store/physical-lock-and-zero-tx-io.test.ts`、`tests/unit/store/wave1-settlement-contracts.test.ts`、`tests/unit/sidecar/case-engine.test.ts`、`tests/unit/sidecar/wave4-multi-signal-order.test.ts`、`tests/unit/sidecar/wave1-runtime-hardening.test.ts`、`tests/unit/sidecar/wave1-settlement-guard.test.ts`、`tests/unit/sidecar/wave3-activity-keepalive.test.ts`、`tests/unit/mcp/wait-and-mcp.test.ts`、`tests/unit/mcp/wave3-transport-and-wait.test.ts`、`tests/unit/mcp/sidecar-launcher-env-cwd.test.ts`
- 集成与系统套件：`tests/integration/w1a-platform-process.test.ts`、`tests/integration/gate1-sidecar-mcp.test.ts`、`tests/integration/case-large-post-history.test.ts`、`tests/integration/inbox-cleanup-wave1.test.ts`、`tests/integration/inbox-cleanup-wave4-regressions.test.ts`、`tests/integration/wave1-runtime-hardening.test.ts`、`tests/integration/wave1-runtime-resilience.test.ts`、`tests/integration/wave3b-store-wait-hardening.test.ts`、`tests/system/gate1-crash-and-bundle.test.ts`

## 核心契约表

### 1. `overseer-v4.sqlite`（`user_version = 5`）4 表 `STRICT` 与 10 索引

| 对象名 | 类型 | 列数 / 键定义 | 核心不变量 |
| :--- | :--- | :--- | :--- |
| `cases` | `STRICT` 表 | 21 列 | `template` 4 枚举、`state` 3 态（`running`/`waiting`/`closed`）、`revision>=1`、`segment>=1`、JSON 列全 `json_valid` |
| `workspaces` | `STRICT` 表 | 11 列 | `checkout_key UNIQUE`、写锁原子 `WHERE id=? AND writer_run_id IS NULL AND (owner_case_id IS NULL OR owner_case_id=?)` |
| `runs` | `STRICT` 表 | 26 列 | `UNIQUE(trigger_post_id, member_id)`、8 状态、`send_state` 3 态；未释放占位以 `released_at IS NULL` 表达 |
| `posts` | `STRICT` 表 | 12 列 | 7 类 `kind`；`control` 必同时有 `request_id` 与 `receipt_json`，非 `control` 必双 `NULL`；`reply` 必有 `ref_post_id` 与 `from_member` |
| `posts_request_uq` | 部分唯一索引 | `posts(request_id)` | `WHERE request_id IS NOT NULL`（跨端幂等唯一锚点） |
| `posts_run_kind_uq` | 部分唯一索引 | `posts(source_run_id, kind)` | `WHERE source_run_id IS NOT NULL AND kind IN ('delivery','gather')` |
| `posts_reply_uq` | 部分唯一索引 | `posts(ref_post_id, from_member)` | `WHERE kind='reply' AND ref_post_id IS NOT NULL AND from_member IS NOT NULL` |
| `posts_gather_uq` | 部分唯一索引 | `posts(ref_post_id)` | `WHERE kind='gather' AND ref_post_id IS NOT NULL`（按征询引用唯一，支持同段 `ask_gather` + `gather`） |
| `runs_active_session_uq` | 部分唯一索引 | `runs(session_key)` | `WHERE session_key IS NOT NULL AND released_at IS NULL`（含未释放 `unknown` 互斥） |
| `runs_active_memory_uq` | 部分唯一索引 | `runs(memory_key)` | `WHERE memory_key IS NOT NULL AND released_at IS NULL`（含未释放 `unknown` 互斥） |
| `cases_list_idx` | 普通索引 | `cases(updated_at DESC, id DESC)` | 支撑 `listCases` 稳定键集分页 |
| `runs_list_idx` | 普通索引 | `runs(updated_at DESC, id DESC)` | 支撑 `listRuns` 稳定键集分页 |
| `runs_case_idx` | 普通索引 | `runs(case_id, segment, created_at)` | 支撑按 Case/段有序投影运行列表 |
| `posts_case_idx` | 普通索引 | `posts(case_id, id)` | 支撑按 Case 顺序读取控制帖与交付帖 |

- **4 表精确列清单**：
  - `cases`（21 列）：`id, template, project_id, project_root, title, brief, actor_subject, conversation_id, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at, closed_at`。
  - `workspaces`（11 列）：`id, checkout_key, checkout_root, repo_key, kind, base_commit, owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at`。
  - `runs`（26 列）：`id, case_id, segment, trigger_post_id, member_id, workspace_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, session_key, memory_key, turn_id, status, reason, send_state, activity_text, result_json, created_at, started_at, updated_at, ended_at, released_at`。
  - `posts`（12 列）：`id, case_id, segment, kind, from_member, to_members_json, ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at`。

### 2. `single` 结算推进、`recover()` 与两事务控制矩阵

| 触发条件 / 方法 | Run 状态与占位 | Case 状态 / `exitClass` / `reason` | 幂等与控制不变量 |
| :--- | :--- | :--- | :--- |
| 普通单发 Worker（`keep: false`，含显式重试）有效 `completed`（无动作或合法 `complete`） | `completed`，释写锁、设 `released_at`、自动退役清 `owner_case_id` 并清临时 AGY 目录（保留 `runs-v4/<runId>/` 工件） | `closed` / `converged` / `single_completed`（`v6.retiredAt` 置位） | `effectiveDelivery: true`，写有效 `delivery`（`effective: true`）并推进 `current_v = deliveryPostId`；结算期收停止但合法有效完成仍可自动退役 |
| 持久探索 Worker（`keep: true`，房外独立派发或按 `workerId` 续问，无预算池上限 `remaining_runs = 0`）有效 `completed` | `completed`，释运行占位、设 `released_at`，**保留 Worker AGY 目录（`gemini-worker-<workerId>`）与 Codex 持久线程** | `waiting`（派生运行态 `idle`） / `converged` / `standby_ready`（Worker 实体的 `suggestedActions` 为 `[]`） | `effectiveDelivery: true` 推进 `current_v = deliveryPostId` 供 `sources[]` 消费；空闲期间不阻塞 Sidecar `reload`/排空；显式 `dispatch(action:'retire')` 退役并安全清理自身 AGY 目录；借入房间期间 `leasedCaseId !== null` 拒收房外直派与 `retire`（`BUSY/worker_leased`） |
| `single` / Worker 合法完成但写交付未核实（`deliveryAssessment.effective === false` 且 `reason ∈ {'write_delivery_unverified','stopped_during_settlement'}`） | `completed`，释 `writer_run_id`，**保留 `owner_case_id`** | `waiting` / `needs_ruling` / `write_delivery_unverified`（结算期遇停落 `waiting` / `interrupted` / `stopped_during_settlement`） | 交付归档 `effective: false`、不写 `deliveryPostId` 锚点、**不推进 `current_v`**；不与合法 `ask_human`/动作无效等其他非有效评估混淆 |
| 有效 `rework`（含其显式重试，阶段 `rework`） | `completed`，释 `writer_run_id`，**保留 `owner_case_id`** | `waiting` / `converged` / `single_completed`（锚点 `stage: 'rework'`） | 写有效 `delivery` 并推进 `current_v = deliveryPostId`，供调用方按需处理 |
| `cancelled` + `cancelled_before_send` | `cancelled`，释写锁、设 `released_at`（房内退房间预算 +1；持久 Worker 保持目录） | 默认单发（`keep: false`）自动退役 `closed` / `interrupted` / `cancelled_before_send`；持久 Worker（`keep: true`）维持 `waiting`（`idle`） / `interrupted` / `cancelled_before_send` | 默认单发退役清空闲 `owner_case_id`，持久 Worker 不自动退役并可按 `workerId` 续问，均不伪造交付内容 |
| `completed` + `ask_human` / 动作无效 | `completed`，释 `writer_run_id`，**保留 `owner_case_id`** | `waiting` / `needs_ruling` / `ask_human` 或 `invalid_action` | 未退役/未闭案不释放 `owner_case_id` 归属 |
| `blocked` / `failed` / 普通 `cancelled` | 保持真实终态，释 `writer_run_id`，保留 `owner_case_id` | `waiting` / `fault`（`run_<status>`）或 `interrupted`（`run_cancelled`） | 结算期间收到停止时改落 `stopped_during_settlement` 且保留真实 Run 终态 |
| `unknown` 或非发送前取消且未停稳 | 强制 `unknown`，**保留写/会话/记忆占位、`released_at=NULL`、不退款** | `waiting` / `fault` / `run_unknown` | 计入 `unresolvedRunIds`，阻断同检出写、同键复用与 Worker/房间后续操作 |
| `recover({ instanceId })` | 旧实例在途 → `unknown/handle_lost`（保留占位） | 全部遗留 `running` 行 → `waiting`（有孤儿 `handle_lost` / 0 孤儿 `sidecar_crashed_mid_transition`） | 写 Run 级 `unknown` + 段级 `standby` 两级 `pendingWakes`（读兼容旧 `awaiting_human` 并保原 key 清除与逻辑去重），同事务收口 `pending:true` stop 帖 |
| `reserveStopControl` + `finalizeStopControl` | 统一支持 `runId` / `workerId` / `caseId` 规范目标，第一事务冻结精确 `targetRunIds`（按 `workerId` 查 `candidateCaseIds` 跨房定位在途 Run） | 不改写终态事实 | 第一事务写 `pending:true` 防重入抢号；第二事务仅停稳冻结列表并原地定稿删 `pending`，重放恒返定稿回执 |
| `releaseRunTx`（`dispatch(action:'release', runId)`） | 按 `runId` 房内房外统一释放：清除匹配 `writer_run_id`、设 `released_at`、记 `binding.explicitRelease` | 归属 `cases.revision + 1`，向 `run.case_id` 追加 `control(release)`；已闭案/已退役补清 `owner_case_id` | 先重放 `requestId`；无需 `caseId`/`expectedRevision`/`confirmedStopped`；在途报 `STALE_CONTROL/run_still_active` |
| `closeCaseTx`（`case(action:'close')`） | 全房强制核查 `SELECT ... FROM runs WHERE case_id = ? AND released_at IS NULL`（封堵 `case-78df606f`） | 零活跃且零未释放 `unknown` 方可闭房；同事务原子归还所有借入持久 Worker 租约（`leasedCaseId=null`）、清空闲 `owner_case_id` | V6 Worker 拒收 `close`（`use_retire_for_worker`）；历史 V5 Case 仍支持按零未释放占位闭案；已移除 `pauseCaseTx` 与 `acceptVersion`/`reviewId` |

### 3. Run 生命周期状态迁移与只读投影契约

| 操作 / 视图 | 前置校验与守门条件 | 状态变更或投影字段 |
| :--- | :--- | :--- |
| `createWorkerDispatchTx` / `continueWorkerDispatchTx` / `retireWorkerTx` | 单事务核 `request_id`（含 `SlotCallerOverrides` 解耦显式覆盖与槽位默认值，兼容热改配置原样重放）、`0..1` 租约（`leasedCaseId === null`）与跨 `[workerId, ...participatedCaseIds]` 全仓零 `released_at IS NULL` 物理空闲；写锁/祖先重叠与 `session_key`/`memory_key` 冲突报 `BUSY`（已释放历史行归属同 `workerInstanceId` 豁免跨房冲突，未释放行零豁免） | Worker 实例以 `wrk-<uuid>` 落库 `cases`（`template='single', remaining_runs=0`, `config_json.v6.kind='worker'`）；全部归属 Run 强制落盘 `execution_json.workerInstanceId`；退役单事务清 `owner_case_id` 并由 Sidecar 安全清理 `gemini-worker-<workerId>` |
| `openV6RoomTx` / `stepV6RoomTx` | 事务内原子借入空闲持久 Worker（`keep:true, access:'read'`，写 `leasedCaseId`/`leasedMemberId` 并追加 `participatedCaseIds`）；`step` 单事务四步线性序（全房零 `released_at IS NULL` → `removeMembers` 归还租约记 `removedMemberIds` 禁同名复用 → `addMembers` 分配单调 `slotIndex` 或原子借入并按 `canAskSpec` 重解析全员 `canAsk`、递增 `rosterRevision` → 按需 `publish` → 经 `resolveStepPlan` 启动执行段并退还 `return_holds_json`） | `open` 写 Room 行（`policy: null|'round_robin'|'verify_loop'` 零 DDL 映射 `template: 'consult'|'salon'|'review_loop'`，`segment=1, revision=1, executed: true`）；纯变更 `step` 保持 `waiting` 与 `segment` 不变（`executed: false`）；执行型 `step` 递增 `segment+1, revision+1` 并保留 `current_v` 与 `reworks_used`（`executed: true`） |
| `reserveKeys` / `markBeforeSend` / `markStarted` / `recordRunActivity` / `markStopping` | 强校验 `instance_id === input.instanceId` 且 Run 仍在途，旧实例或已终态一律报 `STALE_CONTROL` | 预占互斥键（透传 `workerInstanceId`）；`send_state` 由 `none → sending/bound`（不倒退）；首次落 `started_at` 不覆盖且 `markStartedTx` 仅在 `activity_text` 为空/初始态时写入默认文案；`recordRunActivityTx` 在零 Schema 变更下更新单行限长 `activity_text`（`<=256`）、`updated_at` 与合并有界 `result_json.toolEvents`；在途切 `stopping` |
| `queryRequest` / `queryRunStatus` / `queryRunDetail` / `queryWorkersViewRead` | 只读无副作用；生效临时轮/隔离盲审链由 `stripEphemeralBindingForExternal`/`stripEphemeralInputForExternal`/`stripEphemeralResultForExternal` 剥离内部锚点与 `codex://threads/` URI；`queryRunStatusView` 联读 V6 Worker `revision` 透出 `workerId`/`workerRevision` | 还原请求回执（含 `pending`）、Run 状态、`isUnresolvedUnknown`、`stopEvidence`、`originalStatus`/`originalReason`、完整 `binding`/`result`/`workspace`；`queryWorkersViewRead` 常数次批量 SQL 派生 Worker 4 态（`idle`/`busy`/`unresolved`/`retired`）与租约归属 |
| `queryCaseStatus` / `queryCaseDetail` | 读边界经 `packages/store/src/exit-control-read.ts#resolveNormalizedSegmentExitFact` 与 `upgradeLegacyExitFactToProtocol` 升格历史 `exitFact` 或缺失出点（不改写存量 SQLite JSON） | 输出单轨 4 类 `ProtocolExitEnvelope`（`suggestedActions` 按 `room` / `worker` / `legacy_v5` 实体能力约束：Worker 仅未释放时返 `['release']` 否则 `[]`，历史 V5 仅保留适用 `release`/`close`，V6 房间输出规范 `step`/`step:*`/`close`/`release`）、`unresolvedRunIds`、`activeRunCount`、运行/帖子/工作区明细 |
| `listCases` / `listRuns` | `limit` 限定 `1–100`，游标非法报 `INVALID_INPUT` | 严格 `(updated_at DESC, id DESC)` 键集游标分页 |
| `listProjects`（`listProjectsRead`） | 无游标只读聚合查询（`packages/store/src/queries.ts#listProjectsRead`） | 按 `project_id` 聚合项目汇总并按 `last_updated_at DESC, project_id ASC` 排序（非游标分页） |

### 4. 8s 四阶段停稳、`.done` 信号与 `IpcClient` 重连契约

| 模块 | 核心参数 / 结构 | 强制不变量与边界 |
| :--- | :--- | :--- |
| `process-tree` 阶段 1–4 | 默认 8000ms（4000 / 3000 / 1000 / 证据）；小预算前两段向下取整、余数归收尾；`skipGracefulWait=true` 优雅置 `0` | `stop()` 单次共享 Promise 锁存首次 `cause`；已退出绝不按 PID 追杀；`endTurnReceived` 锁存后不发 cancel |
| `stopEvidence`（精确 6 键） | `{ protocolStop, forced, killExit, exitSeen, closeSeen, residualRisk }` | 风险优先级：`kill_timeout` → `process_still_alive` → `pipe_open_after_exit` → `kill_failed` → `descendants_unverified`；主动毁管不计自然 `closeSeen` |
| `.done` 信号 | `<id>.done`，载荷 `{ v: 1, runId, status, endedAt }`，默认落 `RuntimeLayout.signalsDir` | ID 匹配 `[a-zA-Z0-9._-]{1,128}` 且不含 `..`；读上限 512B（超限 `TOO_LARGE`），读边界兼容历史 `awaiting_human` 归一为 `standby`（不改写磁盘文件）；同目录 `wx` + 原子 `rename`；退避 20/50/120ms；默认保留 7 天 / 1000 文件 |
| `IpcClient` 重连边界 | `not_delivered_offline`（建连前拒连 / `503 + SIDECAR_OFFLINE`）；`not_delivered_stale`（`409` + 明确失配证据）；`health`/`requestReload` 支持 `AbortSignal` | 仅上述两类明确未投递允许重连重试最多 1 次；写后断线/超时（`WRITE_UNCERTAIN`）、畸形响应与业务 `409` 严禁自动重投；预取消诚实返 `not_attempted` 零网络请求 |
| 公开 11 错误码与 14 字段分支 | 必填 `code`/`message`/`next` + 11 可选字段（含 `conflictingCaseIds`，`suggestedActions` 去重 `<=3`） | `buildMcpErrorResultBranch` 与 `wrapBusinessError` 封闭输出 14 键白名单，`ProtocolExitFact` 严禁正文/路径/预览/问题 |

### 5. 公开 11 错误码、内部契约码映射与封闭 14 字段

| 内部 / 传输错误码 | 映射公开错误码 | 典型触发场景 |
| :--- | :--- | :--- |
| `INVALID_ARGUMENT` | `INVALID_INPUT` | 非法 CLI 参数、越界路径隔离拦截 |
| `SIDECAR_UNAVAILABLE` / `SIDECAR_PROTOCOL` | `SIDECAR_OFFLINE` | 建连失败、运行态缺失、`ipcMajor !== 4` 或畸形响应 |
| `INSTANCE_MISMATCH` | `STALE_CONTROL` | `x-ovsr-instance-id` 或 `x-ovsr-profile` 失配 |
| `RECURSION_BLOCKED` / `DRIVER_UNAVAILABLE` | `UNSUPPORTED` | `hasWorkerRoleEnv` 拦截递归派发或驱动不可用 |
| `WRITE_UNCERTAIN` | `INTERNAL_ERROR` | 写请求发出后断线或超时（严禁自动重投；有非空 `requestId` 时 `next: 'query_request'`，无则 `'query_status'`） |
| `DEADLINE_EXCEEDED` | `INTERNAL_ERROR` | 编排总截止超时（HTTP `504`、`next: 'query_status'`，与单次读超时 `SIDECAR_UNAVAILABLE` 分离） |
| `CANCELLED` | `STALE_CONTROL` | 显式取消、父运行已停或客户端断连（HTTP `409`、`next: 'query_status'`） |

- **公开 11 错误码全集**：`WORKSPACE_REQUIRED`、`WORKSPACE_AMBIGUOUS`、`NOT_FOUND`、`REQUEST_CONFLICT`、`STALE_CONTROL`、`BUSY`、`SIDECAR_OFFLINE`、`UNSUPPORTED`、`TOO_LARGE`、`INVALID_INPUT`、`INTERNAL_ERROR`。
- **封闭 14 字段白名单**：
  - 必填（3）：`code`、`message`、`next`；
  - 可选（11）：`requestId`、`reason`、`projectId`、`checkoutRoot`、`accepted`、`candidates`、`conflictingRunIds`、`conflictingCaseIds`、`alternatives`、`suggestedActions`（去重且 `<= 3` 枚举）、`unresolvedRunIds`。
- **幂等意图、`ephemeral` 三态与 `mode` 三态契约**：
  - `canonicalIntent` 对对象键按字典序递归排序、数组严格保序；
  - 顶层剥离展示/会话/路径/等待键（`actor` / `actorSubject` / `conversation` / `conversationId` / `wait*` / `title` / `cwd` / `targetPath` / `workspacePath` / `projectRoot` / `projectId` / `requestId`）；
  - 严格区分 `ephemeral` 省略（`unspecified`）、显式 `false`（`persistent`）与显式 `true`（`ephemeral`）；
  - 单席（`writes-worker-lease.ts` `modeValue` + `callerOverrides.mode`）与多成员（`case-plan.ts` / `writes-case-open-helpers.ts` `members[i].mode`）`canonicalIntent` 严格区分 `mode` 省略（键缺席）、显式 `null` 与显式非空字符串；热改期间同 `requestId` 省略重放沿用已存控制帖三态原值，任何三态覆盖差异必报 `REQUEST_CONFLICT`；升级前已落盘于 `execution_json` / `memberExecutionSnapshots` 的 `mode: null`（无 `members_json` / `runs.input_json` 显式 `null` 与 `host_default_preserved` 决策依据）绝不回溯重解；
  - 旧控制帖缺失 `ephemeralTriState` 时，仅允许在读边界经 `isLegacyCompatibleCanonicalIntent` 与 `unspecified`/`persistent` 对齐，绝不模糊 `ephemeral=true`。
- **`ProtocolExitFact` 白名单键与 4 类 `ProtocolExitEnvelope`**：
  - `ProtocolExitFact` 顶层仅允许 `class`、`reason`、`anchor` 3 键，`anchor` 仅允许 8 白名单键（`stage`/`cycle`/`sourceRunId`/`deliveryPostId`/`solicitPostId`/`broadcastPostId`/`questionPostIds`/`askerMemberIds`，仅 `stage` 必填），严禁正文、路径、预览或提问文本落盘；
  - `ProtocolExitEnvelope` 固定 4 类 `converged` / `needs_ruling` / `fault` / `interrupted`，携带去重且 `<= 3` 项的 `PROTOCOL_SUGGESTED_ACTIONS`（闭案无未释放 `unknown` 恒返 `[]`，闭案含未释放 `unknown` 保留 `unresolvedRunIds` 且仅返 `['release']`；`CaseStatusView.exit` 与 `StoreSettlementPortResult.exit` 保留 `exitClass`/`triggerRunId` 只读兼容别名）。

### 6. Gate 1 必打穿接缝清单（W1A + W1B）

| 验收接缝 | 权威实现锚点 | 实证测试锚点 |
| :--- | :--- | :--- |
| 4 表 `STRICT` Schema + 10 索引核验与 PRAGMA | `packages/store/src/schema.ts#initializeAndVerifySchema` | `tests/unit/store/store-w1a.test.ts` |
| 同检出双写 `BUSY` 与 `gitState=unknown` 祖先重叠 | `packages/store/src/writes-start-run.ts#startCaseTx` | `tests/unit/store/store-w1a.test.ts`、`tests/integration/gate1-sidecar-mcp.test.ts` |
| 跨端 `request_id` 幂等重放（单启动）与 `REQUEST_CONFLICT` | `packages/store/src/writes-start-run.ts#startCaseTx`、`packages/sidecar/src/case-engine.ts#CaseEngine` | `tests/integration/gate1-sidecar-mcp.test.ts` |
| 两事务 `stop` 预占定稿、重放不误停新段与 `external` 不伪造取消 | `packages/store/src/writes-control.ts#reserveStopControlTx`、`packages/sidecar/src/case-engine.ts#CaseEngine` | `tests/unit/sidecar/case-engine.test.ts`、`tests/integration/gate1-sidecar-mcp.test.ts` |
| 真实进程强杀崩溃 `recover()` 落 `unknown` + `pendingWakes` + `release` | `packages/store/src/writes-settle.ts#recoverTx`、`packages/sidecar/src/entry.ts#startSidecar` | `tests/system/gate1-crash-and-bundle.test.ts` |
| 8s 四阶段停稳、`endTurnReceived` 锁存与 6 键 `stopEvidence` | `packages/platform/src/process-tree.ts#createProcessTreeController` | `tests/unit/platform/platform-w1a.test.ts`、`tests/integration/w1a-platform-process.test.ts` |
| 防递归守门、`ifInstanceId` 409 与原子排空（`waiting` Case 不阻断） | `packages/sidecar/src/http-server.ts#createSidecarHttpServer`、`packages/mcp/src/entry.ts#createMcpServer` | `tests/unit/mcp/wait-and-mcp.test.ts`、`tests/integration/gate1-sidecar-mcp.test.ts` |
| `overseer_wait` 5 态、双向 `roots/list` 与 512 KiB 4 步裁剪 | `packages/mcp/src/wait-orchestrator.ts#runWaitOrchestrator`、`packages/mcp/src/wait-budget.ts#fitWaitOutputToBudget` | `tests/unit/mcp/wait-and-mcp.test.ts` |
| 仓外零 `node_modules` 静态包 `dispatch -> query -> wait` 闭环 | `scripts/build.ts#buildAll`、`packages/mcp/src/entry.ts#createMcpServer` | `tests/system/gate1-crash-and-bundle.test.ts` |
| `legacy-compat.ts` 读边界兼容（`<= 80` 行硬上限） | `packages/protocol/src/legacy-compat.ts#upgradeLegacyExitFactToProtocol` | `tests/unit/protocol/protocol-w1a.test.ts` |

### 7. 多成员 `SAVEPOINT ovsr_advance_sp`、Worker 侧盲审隔离与 `return_holds_json` 事务不变量（W3）

- **单事务 + `SAVEPOINT ovsr_advance_sp` 边界**：外层 `BEGIN IMMEDIATE` 结算 Run 终态、释放写锁、落盘 reply/delivery、执行 `planAdvance` 与广播写入；仅后继预留包入 `SAVEPOINT ovsr_advance_sp`，遇可恢复错误（`BUSY`/`REQUEST_CONFLICT`/`budget_exhausted`/`return_hold_insufficient`）局部回滚消除半批 Run/孤儿帖/部分扣款，同时保留已成立交付与广播并切入 `waiting`；`publishBroadcastAndReserveTx` 与 `reserveCaseRunsTx` / `reserveInlinePeerAskTx` 各自使用独立原子事务。
- **`visibility.ts` Worker 侧盲审隔离与外部轻提示**：`buildBlindVisibilityContext(db, caseId, caseState)` 强制复用既有 `caseState`（零逐案 `SELECT state` SQL），分离全案未广播集 `unpublishedSolicitIds`（经 `checkRunEligibleForWorkerSource` 与 `isPostVisibleToWorker` 供 Worker 侧显式隔离）与当前未 superseded 盲 Q 进度态（`closed` 恒清零外部 `blindReviewPending`/`blockingBlind`）；`packages/store/src/gather-broadcast.ts` 统一事务内零活跃直接 Run 核查、原席位最新回复筛选与 `gather` 广播构造（`stepV6RoomTx(publish)`、`publishBroadcastAndReserveTx` 与 `planGatherStageAdvance` 三路同源）。
- **`return_holds_json` 防双退不变量**：`ask_peer` 原子预扣 `N+1` 并登记 `return_holds_json[askPostId]=1`；`ask_return` 消耗 hold 不二次扣款，发送前失败恢复 hold 且幂等防双退；轮内 `peer-ask` 仅扣 1 预算且不写 `returnHold`。
- **动态加载与零泄漏**：`packages/store/src/index.ts#openStore` 与 `packages/store/src/legacy-lock.ts#acquireLegacySidecarLockGuard` 为生产 Store 路径唯二动态 `await import('node:sqlite')` 入口；`run-mcp.mjs`（含 `peer-server.ts`）与 `@ovsr/protocol` / `@ovsr/ui` 零接触 SQLite。

### 8. Sidecar HTTP IPC 原子排空与 5 态 `overseer_wait` 契约（W1B）

| 端点 / 机制 | 关键参数与门禁 | 强制语义与错误返回 |
| :--- | :--- | :--- |
| `GET /v1/health`（兼容 `/health`） | 回环 `127.0.0.1`、`Host: 127.0.0.1:<port>`、禁 `Origin` | 返回 `ok`/`ready`/`draining`/`activeRuns`/`activeCases`/`waitingCases`/`ipcMajor: 4`/5 项 `features`/可选 `diagnostics`（`{ source, reason, count, lastAt }`）与可选 `unresolvedSettlementFaults`/`version`/`instanceId`/`profile`/`port` 与响应头 `X-Overseer-Version`、`X-Overseer-Instance-Id`、`x-ovsr-profile` |
| `POST /v1/call` / `POST /v1/peer-ask` | JSON 上限 `256 KiB`（超限 `413`）；排空中直接 `503 SIDECAR_OFFLINE` | 单轨路由 V6 `dispatch`（创建/续问/`retire`/`release`）、`case(open/step/close)`、`stop`（`runId`/`workerId`/`caseId`）、`query` 11 视图（含 `workers`）与轮内 `peer-ask`；合法请求重置 `300_000ms` 空闲计时（`<=0` 禁用） |
| `POST /v1/admin/reload` | 强校验 `ifInstanceId`（不符 `409 INSTANCE_MISMATCH`） | 共用原子排空门禁：同步置 `draining=true` 后检 `activeHttpRequests===1` 且无活跃 Run/引擎任务（单独 `waiting` Case 不阻塞；`CaseEngine#getActivityCounts().inFlightTasks` 严禁计入 `#pendingSignalPromises`）；忙则回滚返 `409 BUSY`，成功返 `202` 刷出后仅触发一次按序关停（IPC → disposeAll → signals.flush → Store → 内核锁） |
| 多轮结算信号调序与原子写 | `case-engine-multi.ts`、`lock.ts#writeJsonAtomic`、`engine-helpers.ts#createFsArtifactWriter` | 先同步发起并跟踪 `emitMultiSettlementSignals`（入 `#pendingSignalPromises`）→ 立即遍历 `settled.reservedRunIds` 调 `launchStoredRun` → 原任务末尾再 `await signalPromise`（同步异常时仍排空抑制次级拒绝不掩盖主错误）；`lock.ts#writeJsonAtomic` 委托 `writeFileAtomicSync`（写 `.tmp` 与改名同处 `try` 内必清残余），`createFsArtifactWriter` 异步委托 `writeFileAtomicAsync`（零 `Atomics.wait`） |
| 无头 MCP 核心与防递归 | 封闭输入（拒未知键）、写 `requestId` 禁 `salon.` 前缀、非法参 `-32602` | `packages/mcp/src/entry.ts` 全量实现全部 10 规范工具（详见 [case-protocol.md](case-protocol.md)）；`hasWorkerRoleEnv` 命中非空角色在 `tools/call` 返 `-32001`/`UNSUPPORTED` 且拦截 Sidecar 启动；双向 `roots/list` 500ms 超时、同代单飞、`listChanged: true` 才缓存 |
| `overseer_wait` 5 态与 512 KiB 裁剪 | 原始 `1..64` / 去重 `1..32`；`waitId` 严禁前导零且 `<=280`；入口全锁段 | `pending` / `settled`（含 `unknown`） / `standby`（同段全部 `waiting`，含活跃暂停、收敛、裁决、故障与中断；存在活跃子 Run 时透出全案 `activeRunCount` 并归入 Step 1/2 可剥离观测键） / `superseded`（禁借新段 `exit`） / `error`（未来段永久锁存）；先监听 `.done` 再权威查询 + 15s 兜底 + 绕过缓存终核；按完整 JSON-RPC 字节执行 4 步裁剪，Step 4 返 `TOO_LARGE, next: 'refresh'` |

## 变更决策与待偿债务

### 已定架构决策
- **会话/记忆互斥以 `released_at IS NULL` 为唯一真相**：部分唯一索引 `runs_active_session_uq` 与 `runs_active_memory_uq` 统一使用 `released_at IS NULL`，使在途 Run 与未显式 `release` 的 `unknown` Run 在数据库索引层天然同口径互斥，`releaseRun` 写入 `released_at` 即原子解锁。
- **退出信封溯源过滤与结算期停止边界**：`queryCaseStatus` 优先溯源本段最近携带 `exit`（兼容历史 `exitFact`）的 `control` 帖并实时刷新 `unresolvedRunIds`，避免后续 `stop`/`release` 控制帖遮挡退出事实；`stoppedDuringSettlement` 仅由显式结算期停止标记驱动，不误伤普通 `markStopping -> cancelled`。
- **单文件精炼拆分、零环 Store 原语与统一写锁诊断**：
  - `@ovsr/store` 写路径按职责拆分为 `writes-start-run.ts`、`writes-settle.ts`、`writes-control.ts` 与零环叶模块 `exit-control-read.ts`、`writes-primitives.ts`（清零全部双向值导入环）；`workspace-locks.ts` 统一全部写锁预检与原子加锁（4 态占位分类 + 14 字段透出 `conflictingCaseIds`），`SAVEPOINT` 局部回滚落 `waiting/fault/workspace_busy` 保持封闭 `ExitFact` 8 键零污染。
  - `queries.ts#queryCaseDetailAllPostsRead` 隔离内部无界全帖读与外部 `limit: 1..500` 分页，修复 >500 帖历史静默截断；`@ovsr/sidecar` 全量切换为强类型 `StoreHandle` 并将 `launchRun().finally()` 同生命周期的 10 个 per-run 集合归组为 `RunRuntimeState`；Git linked worktree 五步核验下沉至 `packages/platform/src/linked-worktree.ts#inspectLinkedWorktreePointersSync`（Store 零 Git 子进程）。
- **零 Schema 变更的运行期活动保活、终态诊断与冲突校验**：
  - `RunActivityTracker`（leading+trailing 1500ms 节流、两处指纹短路均接入 15s 同类有效活动保活刷新 `runs.updated_at`、无事件绝不造假心跳、结算前 `takeAndDispose` 防倒覆盖）经 `recordRunActivityTx` 复用既有列，不增表不增列。
  - `settlement-diagnostics.ts` 收拢终态降级、`isUnstartedBoundRun`、脱敏限长 `diagnosticMessage` 与 `originalStatus`/`originalReason` 保留；Store 强降与 `recoverTx` 缺失补录绝不覆写驱动原始诊断。
  - `binding-sync.ts#syncRunBindingColumns` 委托 `session-keys.ts#checkSessionAndMemoryConflicts` 统一首次绑定 `threadId` 与 `session_key` 双键冲突核验（合并冲突行判定 `next: 'wait' | 'release'`）；`assertTargetMembersNotBusy` 在 `reserveInlinePeerAskTx` 拦截未释放 `unknown`（`STALE_CONTROL/unresolved_runs`）与目标席活跃重入（`BUSY/target_busy`），并在 `writes-advance.ts`/`reserveCaseRunsInCurrentTx` 拦截指向活跃轮内子 Run 的反向重入（不强杀迟到子 Run）。
- **`single` 阶段分流交付有效性、v4.3.0 兼容与盲审/产物边界**：
  - `single` 结算按阶段精准分流（不按首段 vs `segment >= 2` 粗分）：普通 `single` 阶段（含其显式 `retry`）有效完成写 `effective: true` 交付、推进 `current_v` 并直接 `closed/converged/single_completed`；写交付未核实归档 `effective: false`、不推进 `current_v` 并落 `waiting/needs_ruling/write_delivery_unverified`（结算期遇停落 `waiting/interrupted/stopped_during_settlement`）；`single` 有效 `rework`（含其显式 `retry`）写有效交付、推进 `current_v` 并落 `waiting/converged/single_completed`（锚点 `stage: 'rework'`）。
  - **多成员写轮结算期遇停**：区别于普通 `single` 有效完成遇停仍可闭案，多成员写轮遇停时不推进 `current_v`、交付保持 `effective: false`，原本有效的评估同步落 `stopped_during_settlement`（已有具体失因不覆盖，见 `packages/sidecar/src/case-advance-helpers.ts`、`packages/store/src/writes-advance.ts`）。
  - `legacy-payloads.ts` 单源承载 `isEffectiveDeliveryPayload`、`normalizeDeliveryPayloadOnRead`、`normalizePendingWakeEntry`（历史 segment key 稳定去重）与 `stripEphemeralBindingForExternal`/`stripEphemeralInputForExternal`（同步剥离临时轮 `input.threadId` 与 `codex-thread:` `input.sessionKey`）。
  - `visibility.ts` 强制传既有 `caseState`（零逐案查库，闭案恒清零 `blindReviewPending`/`blockingBlind`），未广播隔离收口至 Worker 侧 `checkRunEligibleForWorkerSource` 与 `isPostVisibleToWorker`；`gather-broadcast.ts` 单源统一三路齐卷选卷与广播构造；`board-artifact.ts#resolveAuthorizedArtifactPath` 锚定 `realpathSafe(runsDir)/runId` 拒符号链接/Junction 并由 `queryArtifactView` 复用 UTF-8 起止双对齐与缺失 `resolvedRunId` Fail-Closed。
- **V6 Worker-First 零 DDL 4 表映射、物理占用闭合与热改幂等边界**：
  - 保持 `overseer-v4.sqlite`（`user_version = 5`）4 张 `STRICT` 表与 10 个索引零 DDL 变更：V6 Worker 实例以 `wrk-<uuid>` 落库 `cases`（`template = 'single'`, `remaining_runs = 0`, `config_json.v6.kind = 'worker'`），V6 协作房间以 `case-<uuid>` 落库 `cases`（`policy` 映射到 `consult`/`salon`/`review_loop`，`config_json.v6.kind = 'room'`）；无 `config_json.v6` 存量行无缝按历史 V5 Case 只读查询、引用 `sources[]`、`release` 与 `close`，拒收 V6 `step`（`UNSUPPORTED/legacy_v5_case_readonly`）与 Worker 续问/退役（`INVALID_INPUT/not_a_v6_worker`）。
  - 统一以 `runs.released_at IS NULL` 作为在途与未释放 `unknown` 唯一物理占位真相：`closeCaseTx` 全房核查零未释放占位（彻底封堵 `case-78df606f`）并原子归还借入持久 Worker 租约；`writes-worker-lease.ts` 经 `candidateCaseIds = [workerId, ...participatedCaseIds, leasedCaseId?]` 与 `execution_json.workerInstanceId` 核查 Worker 跨房物理空闲与 `0..1` 租约；`session-keys.ts` 对同一 `workerInstanceId` 已释放历史行豁免跨案冲突，对未释放行零豁免。
  - `writes-case-step.ts#stepV6RoomTx` 在单事务内按「全房空闲核查 → 删席归还租约记 `removedMemberIds` 禁同名复用 → 加席分配单调 `slotIndex` 或原子借入并按 `canAskSpec` 重解析全员 `canAsk`、递增 `rosterRevision` → 按需 `publish` → 经 `resolveStepPlan` 启动执行段并退还 `return_holds_json`」线性执行；`writes-worker-lease.ts#SlotCallerOverrides` 解耦调用方显式覆盖与槽位派生默认值，保障 `workers.json` 热改/禁用后原样重放成功且省略显式覆盖必报 `REQUEST_CONFLICT`；`source-freeze.ts` 在建树/占锁前冻结 `sources[]`（单件 `64 KiB` / 合计 `128 KiB`）并兼容含 `canHandover` 的历史 V5 圆桌名册读取。
  - `queries-workers.ts#queryWorkersViewRead` 常数次批量 SQL（零 N+1）派生 Worker 4 态与租约归属取代 `standbySeats`；`exit-boundary.ts` 按 `room` / `worker` / `legacy_v5` 实体能力约束公开 `suggestedActions`（`step`/`step:*` 仅限 V6 Room）；彻底物理删除 `writes-resume.ts`、`writes-resume-self-only.ts`、`queries-standby.ts` 与 `pauseCaseTx`/`acceptVersion`/`reviewId` 等废弃分支。
  - `packages/protocol/src/reasons.ts` 为单源原因与三层停稳兜底注册表：`resolveUnsettledStopReason` 严格按优先级返回 `residualRisk ?? (stopErrored ? 'stop_failed' : 'stop_proof_incomplete')`；`sidecar-error.ts` 统一 HTTP 错误编解码并透传 `retryable`；`SidecarDiagnosticsRing`（容量 `N=16`）承接无 Run 归属后台静默失败并经 `/v1/health` `diagnostics` 暴露。
- **事务外预解析、双类 `t0` 快照与信号不扩排空窗口**：以零 DDL 双快照分离解决可变 Junction 改指漂移与锁释后历史来源错归，同时避免在 `BEGIN IMMEDIATE` 写事务内做 `realpath` 阻塞 SQLite 写锁或用 `~` 猜测短路径（`queries-projects.ts#mergeProjectGroupsByRoot` 同步对齐 `foldFrozenCwdKey`）；`#pendingSignalPromises` 不计入 `inFlightTasks`，避免慢 `.done` 写盘放大 `/v1/admin/reload` `409 BUSY` 窗口。
- **结算三级容错、本段故障阻断与停机全量清理**：
  - `db-types.ts` 区分 `BEGIN` 失败、确认回滚成功与提交/回滚状态不明；`writes-advance-helpers.ts` 在 `planAdvance` 前识别当前 running 段是否已出现故障结算（`settlement_failed`/`unknown`），保留兄弟自身结算事实并阻断广播/续派/误退 hold，最后一个非轮内兄弟切案 `waiting/fault`。
  - `settlement-guard.ts#executeSettlementWithGuard` + `writes-settlement-fallback.ts#commitSettlementFallbackTx` 落地三级容错（可证明未提交瞬时 `SQLITE_BUSY` 至多短退避重试 1 次，重试须重读最新状态、重算决策且严禁重跑归档/冻结/驱动 → 最小故障结算落 `unknown/settlement_failed`、`released_at = NULL` 留全锁发 `.done` → 持续不可写记入诊断环与 `unresolvedSettlementFaults`）；`CaseEngine` 隔离准备失败 `#settleEarlyExit` 防二次结算，`disposeAll()` 覆盖正在启动迟到句柄与全部在途句柄并下调三驱动 `dispose()`。

### 待偿债务（随后续波次清偿）
- 当前域暂无未清偿架构债务（原「持久化退出事实双契约单轨迁移」已于 `plan-error-communication` Wave 2 清偿）。
