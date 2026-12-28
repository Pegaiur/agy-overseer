# kernel-store — 协议核心、SQLite 4 表账本与进程停稳契约

> 覆盖域：核心错误码与封闭 14 字段错误分支、`canonicalIntent` / `ProtocolExitFact` / `ProtocolExitEnvelope`、`overseer-v4.sqlite`（`user_version = 5`）4 表 `STRICT` Schema 与 10 索引、单事务 `BEGIN IMMEDIATE` + `SAVEPOINT ovsr_advance_sp`、`visibility.ts` Worker 侧盲审隔离与外部轻提示、`return_holds_json`、统一 4 态写锁诊断与 `unknown`/`release`、`recover()`、8s 停稳、环境清洗、`.done` 信号与 `IpcClient` 重连边界。

## 边界红线

1. **纯竞态内核与事务无外部 I/O 红线**：
   - 目录访问、文件读写与工具审批归宿主 Harness；OVSR 仅守并发写锁、会话/记忆键互斥、状态真实性、防递归与本地 IPC 防串台。
   - `@ovsr/store` 全部写方法严格在单事务 `BEGIN IMMEDIATE` 内同步完成，任何子进程、Git 探测、文件写入或网络 I/O 必须严格置于事务之外。
   - `@ovsr/store` 严禁静态导入或同步 `require('node:sqlite')`，仅允许在 `packages/store/src/index.ts#openStore` 与 `packages/store/src/legacy-lock.ts#acquireLegacySidecarLockGuard` 内动态 `await import('node:sqlite')`。
2. **Schema 零漂移、v4.3.0 原子迁移与 Fail-Closed 核验红线**：
   - 连接必须强制开启 `foreign_keys = ON`、`busy_timeout = 2000`、`journal_mode = WAL`、`synchronous = FULL`。
   - 空库（无表且 `user_version === 0`）自动建表；命中现役 v4.3.0 账本（`INTEGER STRICT` 时间列 + `posts.kind` 含 `solicit`/`broadcast`）时由 `packages/store/src/migrate-v43.ts#migrateLegacyV43Schema` 先冷备再单事务原子迁移至 v5 规范 DDL（保留未公开盲审语义并核验外键与完整性）；其他已有库严格核验 `user_version === 5`、4 张 `STRICT` 表、规范列类型与全部 10 个索引名，不符即抛 `ContractError(INVALID_INPUT)`。
3. **写锁与 `unknown` 占位诚实性红线**：
   - 同检出双写或物理路径祖先/子孙重叠（含 `gitState = 'unknown'` 的 `gitProbeAnchor` 重叠）一律由 `packages/store/src/workspace-locks.ts#assertWriteLockAvailable` 与 `#acquireWorkspaceWriteLock` 统一检出并报 `BUSY/workspace_busy`（工作区行缺失报 `NOT_FOUND` 而非误报 `BUSY`），全量遍历全部重叠工作区（`ORDER BY w.id ASC`）区分 4 态占位性质（活跃写 / 未释放 `unknown` / 遗留写锁占位 / 等待归属），分别收集 `r.case_id` 与 `w.owner_case_id` 入 `conflictingCaseIds`；仅未释放 `unknown` 进入 `unresolvedRunIds`，遗留写锁占位 Fail-Closed 报 `BUSY` 但绝不入 `unresolvedRunIds`；`next` 按含活跃写 `'wait'` / 纯未释放 `unknown` `'release'` / 其余 `'query_status'` 推导，**严禁静默建树、严禁自动释放或跨案派生 `close`/`stop`**。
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
- 意图、结算与读兼容：`packages/protocol/src/intent.ts#canonicalIntent`、`packages/protocol/src/intent.ts#normalizeSingleDispatch`、`packages/protocol/src/settlement.ts#decideSingleSettlement`、`packages/protocol/src/write-delivery.ts#evaluateWriteDelivery`、`packages/protocol/src/legacy-compat.ts#upgradeLegacyExitFactToProtocol`
- 5 态 Wait 与 Port 契约：`packages/protocol/src/wait.ts#parseWaitId`、`packages/protocol/src/ports.ts#StorePort`、`packages/protocol/src/ports.ts#DriverPort`、`packages/protocol/src/ports.ts#SignalsPort`
- 路径与环境守门：`packages/platform/src/workspace.ts#probeWorkspace`、`packages/platform/src/linked-worktree.ts#inspectLinkedWorktreePointersSync`、`packages/platform/src/env.ts#buildSidecarEnv`、`packages/platform/src/env.ts#buildWorkerEnv`、`packages/platform/src/env.ts#hasWorkerRoleEnv`
- 进程停稳、信号与 IPC：`packages/platform/src/spawn-process.ts#spawnManagedProcess`、`packages/platform/src/process-tree.ts#createProcessTreeController`、`packages/platform/src/signals.ts#writeDoneSignal`、`packages/platform/src/ipc.ts#IpcClient`

### SQLite 账本、驱动与 Sidecar 编排（`@ovsr/store` / `@ovsr/drivers` / `@ovsr/sidecar`）
- Schema、迁移与动态入口：`packages/store/src/schema.ts#initializeAndVerifySchema`、`packages/store/src/migrate-v43.ts#migrateLegacyV43Schema`、`packages/store/src/legacy-lock.ts#acquireLegacySidecarLockGuard`、`packages/store/src/index.ts#openStore`
- 写路径与投影：`packages/store/src/workspace-locks.ts#assertWriteLockAvailable`、`packages/store/src/workspace-locks.ts#acquireWorkspaceWriteLock`、`packages/store/src/session-keys.ts#checkSessionAndMemoryConflicts`、`packages/store/src/writes-primitives.ts#ensureWorkspaceRow`、`packages/store/src/writes-primitives.ts#insertRunRow`、`packages/store/src/writes-primitives.ts#resolveEffectiveRunSettlement`、`packages/store/src/writes-primitives.ts#applySettledRunRowInTx`、`packages/store/src/writes-advance-helpers.ts#findSegmentFaultSettlementInTx`、`packages/store/src/writes-advance-helpers.ts#resolveSegmentFaultBlockInTx`、`packages/store/src/writes-advance-helpers.ts#commitEffectiveDeliveryInTx`、`packages/store/src/writes-settlement-fallback.ts#commitSettlementFallbackTx`、`packages/store/src/gather-broadcast.ts#publishBlindSolicitInTx`、`packages/store/src/gather-broadcast.ts#hasActiveDirectRunForSolicit`、`packages/store/src/legacy-payloads.ts#stripEphemeralInputForExternal`、`packages/store/src/exit-control-read.ts#loadLatestSegmentExitControlFields`、`packages/store/src/queries.ts#queryCaseDetailAllPostsRead`、`packages/store/src/writes-start-run.ts#startCaseTx`、`packages/store/src/writes-start-run.ts#markStartedTx`、`packages/store/src/writes-start-run.ts#recordRunActivityTx`、`packages/store/src/binding-sync.ts#syncRunBindingColumns`、`packages/store/src/writes-case-multi.ts#startMultiMemberCaseTx`、`packages/store/src/writes-advance.ts#settleRunAndAdvanceWithSavepointTx`、`packages/store/src/writes-resume.ts#resumeCaseTx`、`packages/store/src/writes-case-reserve.ts#reserveCaseRunsTx`、`packages/store/src/writes-case-reserve.ts#reserveInlinePeerAskTx`、`packages/store/src/writes-settle.ts#recoverTx`、`packages/store/src/writes-control.ts#reserveStopControlTx`、`packages/store/src/writes-control.ts#releaseRunTx`、`packages/store/src/visibility.ts#buildBlindVisibilityContext`、`packages/store/src/visibility.ts#checkRunEligibleForWorkerSource`、`packages/store/src/visibility.ts#isPostVisibleToWorker`、`packages/store/src/return-holds.ts#consumeReturnHold`、`packages/store/src/queries-views.ts#queryArtifactView`
- 驱动抽象与注册表：`packages/drivers/src/types.ts#DriverAdapter`、`packages/drivers/src/fake-driver.ts#createFakeDriver`、`packages/drivers/src/registry.ts#DriverRegistry`
- Sidecar 引擎与 HTTP IPC：`packages/sidecar/src/diagnostics-ring.ts#SidecarDiagnosticsRing`、`packages/sidecar/src/settlement-guard.ts#executeSettlementWithGuard`、`packages/sidecar/src/settlement-guard.ts#UnresolvedSettlementFaultTracker`、`packages/sidecar/src/case-engine.ts#CaseEngine`、`packages/sidecar/src/engine-helpers.ts#buildSettlementSignalTasks`、`packages/sidecar/src/run-runtime-state.ts#RunRuntimeState`、`packages/sidecar/src/driver-start-context.ts#buildDriverStartContext`、`packages/sidecar/src/activity-throttle.ts#RunActivityTracker`、`packages/sidecar/src/settlement-diagnostics.ts#resolveOutcomeSettlement`、`packages/sidecar/src/settlement-diagnostics.ts#buildEarlyExitSettlementInput`、`packages/sidecar/src/service.ts#SidecarService`、`packages/sidecar/src/http-server.ts#createSidecarHttpServer`、`packages/sidecar/src/http-server.ts#mapContractErrorToHttpStatus`、`packages/sidecar/src/lock.ts#acquireSingleFlightLock`、`packages/sidecar/src/entry.ts#startSidecar`

### 无头 MCP、5 态 Wait 与 Gate 1 测试锚点（`@ovsr/mcp` / `tests/`）
- MCP 服务端与边界：`packages/mcp/src/entry.ts#createMcpServer`、`packages/mcp/src/validation.ts#validateDispatchInput`、`packages/mcp/src/validation-primitives.ts#defaultNextActionForError`、`packages/mcp/src/validation-primitives.ts#projectErrorToMcpBranch`、`packages/mcp/src/stdio-transport.ts#attachStdioTransport`、`packages/mcp/src/roots.ts#RootsManager`、`packages/mcp/src/sidecar-launcher.ts#SidecarLauncher`
- 5 态 Wait 与预算裁剪：`packages/mcp/src/wait-projection.ts#projectRunWaitItem`、`packages/mcp/src/wait-validate.ts#isTransientWaitReadError`、`packages/mcp/src/wait-orchestrator.ts#runWaitOrchestrator`、`packages/mcp/src/wait-budget.ts#fitWaitOutputToBudget`
- 单元测试套件：`tests/unit/protocol/protocol-w1a.test.ts`、`tests/unit/platform/platform-w1a.test.ts`、`tests/unit/platform/linked-worktree.test.ts`、`tests/unit/store/store-w1a.test.ts`、`tests/unit/store/workspace-locks.test.ts`、`tests/unit/store/wave1-settlement-contracts.test.ts`、`tests/unit/sidecar/case-engine.test.ts`、`tests/unit/sidecar/wave1-runtime-hardening.test.ts`、`tests/unit/sidecar/wave1-settlement-guard.test.ts`、`tests/unit/sidecar/wave3-activity-keepalive.test.ts`、`tests/unit/mcp/wait-and-mcp.test.ts`、`tests/unit/mcp/wave3-transport-and-wait.test.ts`、`tests/unit/mcp/sidecar-launcher-env-cwd.test.ts`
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
| `completed`（无动作或合法 `complete`） | `completed`，释写锁、设 `released_at`、闭案清 `owner_case_id` | `closed` / `converged` / `single_completed` | 结算期间收停止但合法完成仍可关闭；写 `delivery` + `current_v = deliveryPostId` |
| `cancelled` + `cancelled_before_send` | `cancelled`，释写锁、设 `released_at`、**退预算 +1** | `closed` / `interrupted` / `cancelled_before_send` | 闭案补清空闲 `owner_case_id`，不伪造交付内容 |
| `completed` + `ask_human` / 动作无效 | `completed`，释 `writer_run_id`，**保留 `owner_case_id`** | `waiting` / `needs_ruling` / `ask_human` 或 `invalid_action` | 未闭案不释放 `owner_case_id` 归属 |
| `blocked` / `failed` / 普通 `cancelled` | 保持真实终态，释 `writer_run_id`，保留 `owner_case_id` | `waiting` / `fault`（`run_<status>`）或 `interrupted`（`run_cancelled`） | 结算期间收到停止时改落 `stopped_during_settlement` 且保留真实 Run 终态 |
| `unknown` 或非发送前取消且未停稳 | 强制 `unknown`，**保留写/会话/记忆占位、`released_at=NULL`、不退款** | `waiting` / `fault` / `run_unknown` | 计入 `unresolvedRunIds`，阻断同检出写与同键复用 |
| `recover({ instanceId })` | 旧实例在途 → `unknown/handle_lost`（保留占位） | 全部遗留 `running` Case → `waiting`（有孤儿 `handle_lost` / 0 孤儿 `sidecar_crashed_mid_transition`） | 写 Run 级 `unknown` + 段级 `awaiting_human` 两级 `pendingWakes`，同事务收口 `pending:true` stop 帖 |
| `reserveStopControl` + `finalizeStopControl` | 目标 Run 列表登记（校验 `expectedRevision`） | 不改写终态事实 | 第一事务写 `pending:true` 防重入抢号；第二事务原地定稿删 `pending`，重放恒返定稿回执 |
| `releaseRun`（`action='release'`） | 清除匹配 `writer_run_id`、设 `released_at`、记 `binding.explicitRelease` | `revision+1`，追加 `control(release)`；闭案补清 `owner_case_id` | 先重放 `requestId`；`confirmedStopped` 仅显式 `false` 报 `INVALID_INPUT`；在途报 `STALE_CONTROL` |

### 3. Run 生命周期状态迁移与只读投影契约

| 操作 / 视图 | 前置校验与守门条件 | 状态变更或投影字段 |
| :--- | :--- | :--- |
| `startCase`（`single`） | 事务内重核 `request_id`（同 `canonicalIntent` + 折叠 `frozenCwd` 重放，不符 `REQUEST_CONFLICT`）；写锁/祖先重叠与 `session_key`/`memory_key` 冲突报 `BUSY` | 最小写 `1 Case + 1 control(start) + 1 Run`；扣 `remaining_runs`；回执 `{ accepted: true, requestId, caseId, runId, segment: 1, revision: 1, waitId }` |
| `reserveKeys` / `markBeforeSend` / `markStarted` / `recordRunActivity` / `markStopping` | 强校验 `instance_id === input.instanceId` 且 Run 仍在途，旧实例或已终态一律报 `STALE_CONTROL` | 预占互斥键；`send_state` 由 `none → sending/bound`（不倒退）；首次落 `started_at` 不覆盖且 `markStartedTx` 仅在 `activity_text` 为空/初始态时写入默认文案（防倒覆盖早到真实活动）；`recordRunActivityTx` 在零 Schema 变更下更新单行限长 `activity_text`（`<=256`）、`updated_at` 与合并有界 `result_json.toolEvents`；在途切 `stopping` |
| `queryRequest` / `queryRunStatus` / `queryRunDetail` | 只读无副作用；生效临时轮由 `stripEphemeralBindingForExternal` 与 `stripEphemeralInputForExternal` 剥离 `threadId` 与 `codex-thread:` 键（外部不再因盲审掩蔽 `activityText`/`reason`/`stopEvidence`/`result`） | 还原请求回执（含 `pending`）、Run 状态、`isUnresolvedUnknown`、`stopEvidence`、`originalStatus`/`originalReason`、完整 `binding`/`result`/`workspace`（`SettleAndAdvanceResult` 与 `resumeCaseTx` 同步透传最终有效 `reason`） |
| `queryCaseStatus` / `queryCaseDetail` | 读边界经 `packages/store/src/exit-control-read.ts#resolveNormalizedSegmentExitFact` 与 `upgradeLegacyExitFactToProtocol` 升格历史 `exitFact` 或缺失出点（不改写存量 SQLite JSON） | 输出单轨 4 类 `ProtocolExitEnvelope`（含 `exitClass`/`triggerRunId` 只读兼容别名；闭案无未释放 `unknown` 恒返 `suggestedActions: []`，闭案仍有未释放 `unknown` 仅返 `['release']`）、`unresolvedRunIds`、`activeRunCount`、运行/帖子/工作区明细 |
| `listCases` / `listRuns` / `listProjects` | `limit` 限定 `1–100`，游标非法报 `INVALID_INPUT` | 严格 `(updated_at DESC, id DESC)` 键集分页与按 `project_id` 聚合项目汇总 |

### 4. 8s 四阶段停稳、`.done` 信号与 `IpcClient` 重连契约

| 模块 | 核心参数 / 结构 | 强制不变量与边界 |
| :--- | :--- | :--- |
| `process-tree` 阶段 1–4 | 默认 8000ms（4000 / 3000 / 1000 / 证据）；小预算前两段向下取整、余数归收尾；`skipGracefulWait=true` 优雅置 `0` | `stop()` 单次共享 Promise 锁存首次 `cause`；已退出绝不按 PID 追杀；`endTurnReceived` 锁存后不发 cancel |
| `stopEvidence`（精确 6 键） | `{ protocolStop, forced, killExit, exitSeen, closeSeen, residualRisk }` | 风险优先级：`kill_timeout` → `process_still_alive` → `pipe_open_after_exit` → `kill_failed` → `descendants_unverified`；主动毁管不计自然 `closeSeen` |
| `.done` 信号 | `<id>.done`，载荷 `{ v: 1, runId, status, endedAt }`，默认落 `RuntimeLayout.signalsDir` | ID 匹配 `[a-zA-Z0-9._-]{1,128}` 且不含 `..`；读上限 512B（超限 `TOO_LARGE`）；同目录 `wx` + 原子 `rename`；退避 20/50/120ms；默认保留 7 天 / 1000 文件 |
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
- **幂等意图与 `ephemeral` 三态契约**：
  - `canonicalIntent` 对对象键按字典序递归排序、数组严格保序；
  - 顶层剥离展示/会话/路径/等待键（`actor` / `actorSubject` / `conversation` / `conversationId` / `wait*` / `title` / `cwd` / `targetPath` / `workspacePath` / `projectRoot` / `projectId` / `requestId`）；
  - 严格区分 `ephemeral` 省略（`unspecified`）、显式 `false`（`persistent`）与显式 `true`（`ephemeral`）；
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
- **`visibility.ts` Worker 侧盲审隔离与外部轻提示**：`buildBlindVisibilityContext(db, caseId, caseState)` 强制复用既有 `caseState`（零逐案 `SELECT state` SQL），分离全案未广播集 `unpublishedSolicitIds`（经 `checkRunEligibleForWorkerSource` 与 `isPostVisibleToWorker` 供 Worker 侧显式隔离）与当前未 superseded 盲 Q 进度态（`closed` 恒清零外部 `blindReviewPending`/`blockingBlind`）；删除外部死透传过滤器；`packages/store/src/gather-broadcast.ts` 统一事务内零活跃直接 Run 核查、原席位最新回复筛选与 `gather` 广播构造（`resumeCaseTx(publish)`、`publishBroadcastAndReserveTx` 与 `planGatherStageAdvance` 三路同源）。
- **`return_holds_json` 防双退不变量**：`ask_peer` 原子预扣 `N+1` 并登记 `return_holds_json[askPostId]=1`；`ask_return` 消耗 hold 不二次扣款，发送前失败恢复 hold 且幂等防双退；轮内 `peer-ask` 仅扣 1 预算且不写 `returnHold`。
- **动态加载与零泄漏**：`packages/store/src/index.ts#openStore` 与 `packages/store/src/legacy-lock.ts#acquireLegacySidecarLockGuard` 为生产 Store 路径唯二动态 `await import('node:sqlite')` 入口；`run-mcp.mjs`（含 `peer-server.ts`）与 `@ovsr/protocol` / `@ovsr/ui` 零接触 SQLite。

### 8. Sidecar HTTP IPC 原子排空与 5 态 `overseer_wait` 契约（W1B）

| 端点 / 机制 | 关键参数与门禁 | 强制语义与错误返回 |
| :--- | :--- | :--- |
| `GET /v1/health`（兼容 `/health`） | 回环 `127.0.0.1`、`Host: 127.0.0.1:<port>`、禁 `Origin` | 返回 `ok`/`ready`/`draining`/`activeRuns`/`activeCases`/`waitingCases`/`ipcMajor: 4`/5 项 `features`/可选 `diagnostics`（`{ source, reason, count, lastAt }`）与可选 `unresolvedSettlementFaults`/`version`/`instanceId`/`profile`/`port` 与响应头 `X-Overseer-Version`、`X-Overseer-Instance-Id`、`x-ovsr-profile` |
| `POST /v1/call` / `POST /v1/peer-ask` | JSON 上限 `256 KiB`（超限 `413`）；排空中直接 `503 SIDECAR_OFFLINE` | 路由 `dispatch`、`case(start/pause/resume/close/release)`、`stop`、`query` 10 视图与轮内 `peer-ask`；合法请求重置 `300_000ms` 空闲计时（`<=0` 禁用） |
| `POST /v1/admin/reload` | 强校验 `ifInstanceId`（不符 `409 INSTANCE_MISMATCH`） | 共用原子排空门禁：同步置 `draining=true` 后检 `activeHttpRequests===1` 且无活跃 Run/引擎任务（单独 `waiting` Case 不阻塞）；忙则回滚返 `409 BUSY`，成功返 `202` 刷出后仅触发一次按序关停（IPC → disposeAll → signals.flush → Store → 内核锁） |
| 5 无头 MCP 核心与防递归 | 封闭输入（拒未知键）、写 `requestId` 禁 `salon.` 前缀、非法参 `-32602` | `hasWorkerRoleEnv` 命中非空角色在 `tools/call` 返 `-32001`/`UNSUPPORTED` 且拦截 Sidecar 启动；其余 5 非 W1 工具规范列出并诚实返 `UNSUPPORTED`；双向 `roots/list` 500ms 超时、同代单飞、`listChanged: true` 才缓存 |
| `overseer_wait` 5 态与 512 KiB 裁剪 | 原始 `1..64` / 去重 `1..32`；`waitId` 严禁前导零且 `<=280`；入口全锁段 | `pending` / `settled`（含 `unknown`） / `awaiting_human`（含 `fault`） / `superseded`（禁借新段 `exit`） / `error`（未来段永久锁存）；先监听 `.done` 再权威查询 + 15s 兜底 + 绕过缓存终核；按完整 JSON-RPC 字节执行 4 步裁剪，Step 4 返 `TOO_LARGE, next: 'refresh'` |

## 变更决策与待偿债务

### 已定架构决策
- **会话/记忆互斥以 `released_at IS NULL` 为唯一真相**：部分唯一索引 `runs_active_session_uq` 与 `runs_active_memory_uq` 统一使用 `released_at IS NULL`，使“在途 Run”与“未显式 `release` 的 `unknown` Run”在数据库索引层天然同口径互斥，`releaseRun` 写入 `released_at` 即原子解锁。
- **退出信封溯源过滤非退出控制帖**：`queryCaseStatus` 优先溯源最近一条携带 `exit`（兼容历史 `exitFact`）的 `control` 帖并用实时 `unresolvedRunIds` 刷新，避免后续 `control(stop)` 或 `control(release)` 帖遮挡结构化退出事实。
- **结算期停止不误伤正常 `stop` 路径**：`stoppedDuringSettlement` 仅由显式结算期停止标记驱动，避免普通 `markStopping -> cancelled` 流程被误判为 `stopped_during_settlement` 而丢失 `run_cancelled` 语义。
- **单文件精炼拆分与统一写锁诊断（v5 收尾）**：将 `@ovsr/store` 写路径拆分为 `writes-start-run.ts`、`writes-settle.ts` 与 `writes-control.ts`，并抽离 `packages/store/src/workspace-locks.ts` 统一单发/多成员/恢复/预留/自动推进全部写锁预检与精确原子加锁（4 态占位分类 + 14 字段错误白名单透出 `conflictingCaseIds` + `session-keys.ts` 盲审公开资格核验）；外层 `start`/`resume` 事务直抛结构化 `BUSY`，`SAVEPOINT` 局部回滚落 `waiting/fault/workspace_busy` 保持封闭 `ExitFact` 8 键零污染，全仓单文件严格守在 800 行硬上限内。
- **零 Schema 变更的运行期活动节流、统一终态诊断与会话/记忆占位指引（运行时加固）**：新增 `packages/store/src/writes-start-run.ts#recordRunActivityTx` 与 `packages/sidecar/src/activity-throttle.ts#RunActivityTracker`（leading+trailing 1500ms 节流、指纹去重、慢锁/报错按返回结束时刻记录退避、结算前 `takeAndDispose` 防倒覆盖），复用既有 `runs.activity_text`/`updated_at`/`result_json.toolEvents` 不增表不增列；抽离 `packages/sidecar/src/settlement-diagnostics.ts` 收拢单发/多成员终态降级、`isUnstartedBoundRun` 与脱敏限长 `diagnosticMessage`（覆盖含空格引文凭据与引文路径脱敏、多成员早退脱敏）及 `originalStatus`/`originalReason` 保留，Store 独立强降与 `recoverTx` 缺失补录不覆写且经 `visibility.ts` 盲审严格剥离；`packages/store/src/session-keys.ts#checkSessionAndMemoryConflicts` 合并同项 `session_key` 与候选 `threadId` 冲突行统一判定 `next: 'wait' | 'release'` 并透出 `unresolvedRunIds`。
- **内部无界全帖读取、零环 Store 原语与强类型 Sidecar 收敛（`v5.1.0` 后维护治理）**：在 `packages/store/src/queries.ts#queryCaseDetailAllPostsRead` 区分内部全帖读接口与外部 `limit: 1..500` 分页契约，修复 Sidecar 状态机 13 处内部读取在 >500 帖历史下的静默截断（`tests/integration/case-large-post-history.test.ts`）；抽离无环叶子模块 `packages/store/src/exit-control-read.ts` 与 `packages/store/src/writes-primitives.ts`（含零开关 `ensureWorkspaceRow`/`insertRunRow`/`resolveEffectiveRunSettlement`/`applySettledRunRowInTx`），彻底清零 `@ovsr/store` 全部双向值导入环；`@ovsr/sidecar` 全量切换为强类型 `StoreHandle` / `Pick<StoreHandle, ...>`（保留 `StorePort` 作为最小协议基类），清零全部 22 处强转与 6 处鸭子探针，并仅将 `launchRun().finally()` 同生命周期 10 个 per-run 集合归组为 `packages/sidecar/src/run-runtime-state.ts#RunRuntimeState`；纯同步只读 Git linked worktree 五步指针核验下沉至 `packages/platform/src/linked-worktree.ts#inspectLinkedWorktreePointersSync`（Store 保持零 Git 子进程调用）。
- **首次绑定 `threadId` 权威冲突校验与轮内目标防重入（Tier 2 · `plan-worker-communication`）**：`packages/store/src/binding-sync.ts#syncRunBindingColumns`（`binding_json` 为必需内部契约）移除手写 SQL，统一委托 `packages/store/src/session-keys.ts#checkSessionAndMemoryConflicts`（覆盖未闭案历史持久 Run、未公开盲审泛型脱敏与「已持显式自定义 `session_key` 但首次绑定新 `threadId`」路径且不覆写原显式键）；`session-keys.ts` 3a 名册检查同步比对 `threadId` 与 `extractCodexThreadIdFromKey(sessionKey)` 双键候选；`packages/store/src/writes-primitives.ts#assertTargetMembersNotBusy` 抽离同案活跃目标席检查谓词，在 `packages/store/src/writes-case-reserve.ts#reserveInlinePeerAskTx` 拦截同案未释放 `unknown`（`STALE_CONTROL/unresolved_runs`，隐藏脱敏）与目标席任意活跃重入（`BUSY/target_busy`），并在 `reserveCaseRunsInCurrentTx` / `packages/store/src/writes-advance.ts` 拦截指向活跃轮内子 Run 的反向重入（`onlyInlineChildren: true`，不强杀迟到子 Run）。
- **`single` 交付有效性对齐、v4.3.0 历史兼容与盲审/产物边界收口（Tier 2 · `plan-p0-settle-high-roi`）**：`packages/store/src/writes-settle.ts#commitRunSettlementAndAdvanceTx` 以 `decideSingleSettlement` 最终裁决作为唯一交付有效性依据（仅 `closed/single_completed` 写入 `effective: true` 且置 `current_v = deliveryPostId`，其余非有效终态归档 `effective: false` 且不推进 `current_v`）；抽离零反向依赖叶子模块 `packages/store/src/legacy-payloads.ts` 统一承载 `isEffectiveDeliveryPayload`、`normalizeDeliveryPayloadOnRead`（迁移写 + `queries.ts`/`board-queries.ts`/`writes-resume-context.ts`/`writes-case-control.ts` 读投影全覆盖已迁移存量库）、`normalizePendingWakeEntry`/`getPendingWakeLogicalId`（稳定历史 segment key 不依赖变动 `revision`，打通 `migrate-v43.ts`/`listPendingWakesRead`/`clearPendingWakesTx`/`recoverTx` 双分支去重）与 `stripEphemeralBindingForExternal`（`queries.ts#queryRunDetailRead` 与 `board-projection.ts` 单源剥离临时轮 `threadId`/`codex-thread:` 键）；`packages/store/src/visibility.ts` 纳入 `payload.returnFromAsk` 盲审传递隐藏并在外部状态/详情隐藏态显式输出 `stopEvidence: null`，同步由 `packages/sidecar/src/engine-helpers.ts#buildFinalStopReceipt` 经 `internal_gather` 读取真实停稳证据参与本地判定而不外泄证据；`packages/store/src/board-artifact.ts#resolveAuthorizedArtifactPath` 锚定 `path.join(realpathSafe(runsDir), runId)` 并拒绝目录/叶文件符号链接或 Junction，`packages/store/src/queries-views-extra.ts#queryArtifactView` 复用其授权锚点与 UTF-8 起止双对齐（`alignUtf8Start`/`alignUtf8Boundary`）且缺失 `resolvedRunId` 时 Fail-Closed（回归锚点：`tests/integration/p0-settle-and-v43-migration.test.ts`、`tests/integration/w3a-rework-store-regressions.test.ts`、`tests/integration/v5-r4-final-fixes.test.ts`）。

- **Store 盲审去硬锁、Worker 来源资格、单源广播构造与临时轮 `input.threadId` 脱敏（Tier 2 · `plan-blind-review-lighten-and-driver-guards`）**：`packages/store/src/visibility.ts` 强制传入既有 `caseState`（彻底消除逐案 `SELECT state FROM cases` SQL，批量路径经 `buildBlindVisibilityContextBatch` 复用行状态），删除外部死透传过滤与 `checkArtifactBlindBlock`，将未广播盲审隔离精准收口至 Worker 侧 `checkRunEligibleForWorkerSource`（单条 `JOIN cases` 校验跨案 `sourceRunId`）与 `isPostVisibleToWorker`，并在闭案时恒清零 `blindReviewPending`/`blockingBlind`；新增零环模块 `packages/store/src/gather-broadcast.ts` 统一 `hasActiveDirectRunForSolicit`、`selectLatestRepliesForSolicit`、`loadAndBuildGatherBroadcastForSolicit` 与 `publishBlindSolicitInTx`，使 `resumeCaseTx(publish)`、`publishBroadcastAndReserveTx` 与 `planGatherStageAdvance` 共享同一选卷与 `incomplete`/`missingMembers` 广播构造（双 `publish` 幂等重放完整保留）；`packages/store/src/legacy-payloads.ts#stripEphemeralInputForExternal` 同步接入 `queries.ts` 与 `board-projection.ts` 补齐生效临时轮 `input.threadId` 与 `codex-thread:` `input.sessionKey` 外部脱敏；同步清理 `board-queries.ts`/`board-counts.ts` 筛选期不再消费的 `ensureBatchVis` 死调用（回归锚点：`tests/integration/wave2-blind-lighten-and-refill.test.ts`、`tests/integration/wave2-rework-regressions.test.ts`）。

- **错误语义、单源 `reasons.ts` 与三层停稳/冲突原因统一（Tier 2 · `plan-error-communication` Wave 1）**：保持公开 11 错误码与封闭 14 字段 `McpErrorResultBranch` 不变，在 `packages/protocol/src/errors.ts` 增补内部 `DEADLINE_EXCEEDED`（`INTERNAL_ERROR` / HTTP `504` / `next: 'query_status'`）与 `CANCELLED`（`STALE_CONTROL` / HTTP `409` / `next: 'query_status'`），并在 `packages/mcp/src/validation-primitives.ts#defaultNextActionForError` 将 `WRITE_UNCERTAIN` 按非空 `requestId` 分流为 `'query_request'` 或 `'query_status'`（禁落 `'retry'`）；新增零主持工具令牌的单源注册表 `packages/protocol/src/reasons.ts`（向 `@ovsr/protocol/ui` 仅暴露浏览器安全查询函数，`exit-boundary.ts#classifyExitReason` 从其派生），抽离共享停稳函数 `resolveUnsettledStopReason({ residualRisk, stopErrored })` 统一 Sidecar（`settlement-diagnostics.ts`/`run-runtime-state.ts`）与 Store（`writes-primitives.ts`，停写 `unsettled_process` 且不覆写上层具体降级原因）兜底词为 `residualRisk ?? (stopErrored ? 'stop_failed' : 'stop_proof_incomplete')`；补齐全部 6 处 `expectedRevision` 冲突的 `reason: 'revision_mismatch'` 并将 `writes-case-control.ts` 写侧未释放占位统一为 `reason: 'unresolved_runs'`。

- **退出事实双契约单轨收敛（Tier 2 · `plan-error-communication` Wave 2）**：彻底删除旧 `buildExitFact`/`parseExitFact`/`buildExitEnvelope`/`defaultSuggestedActionsForExit` 与 `normalizeLegacyWaitingExit`，全写路径（`packages/store/src/writes-settle.ts#commitRunSettlementAndAdvanceTx` 先插 `delivery`/`question` 帖拿到真实 ID 再装配 `ProtocolExitFact`、`recoverTx`、`packages/store/src/writes-case-control.ts#pauseCaseTx`/`#closeCaseTx` 统一经 `resolveLatestCaseTurnStage`、`writes-advance.ts` 与 `case-advance-single.ts` 严格隔离有效交付与归档交付）在 `payload_json` 与 `receipt_json` 均停写旧 `exitFact` 唯一落盘 `exit: ProtocolExitFact`（`stoppedDuringSettlement` 置外围 `payload`）；`packages/protocol/src/exit-boundary.ts#computeProtocolSuggestedActions`/`#buildProtocolExitEnvelope` 增 `caseState?: CaseState`（闭案无未释放 `unknown` 恒返 `[]`，闭案含未释放 `unknown` 保留 `unresolvedRunIds` 且仅返 `['release']`）；公开读投影 `CaseStatusView.exit`、`StoreSettlementPortResult.exit`、看板 `board-exit-projection.ts` 与 MCP `packages/mcp/src/wait-validate.ts#buildCompactExit` 统一收敛至单轨 `ProtocolExitEnvelope` / `PROTOCOL_SUGGESTED_ACTIONS`（保留 `exitClass`/`triggerRunId` 只读兼容别名、`queryRequest` 原始回执只读语义、以及 `legacy-compat.ts#upgradeLegacyExitFactToProtocol` 与 `buildCompactExit` 同 `ipcMajor` 旧 Sidecar 读边界转译；回归锚点：`tests/integration/wave2-exit-single-track.test.ts`、`tests/integration/board-exit-projection.test.ts`）。

- **单源 Sidecar 错误信封、取消/截止/读超时语义分离（Tier 2 · `plan-error-communication` Wave 3）**：新增 `packages/protocol/src/sidecar-error.ts`（`serializeSidecarError`/`deserializeSidecarError`/`tryParseSidecarError`）统一 Sidecar HTTP 错误编解码并透传内部 `retryable`（不扩公开 14 字段）；`packages/sidecar/src/http-server.ts`、`packages/platform/src/ipc.ts`、`packages/mcp/src/entry.ts` 与 `packages/mcp/src/peer-server.ts` 共同复用单源解析；`packages/store/src/writes-case-reserve.ts` 两处 `PARENT_STOPPED` 与 `IpcClient`/`SidecarLauncher` `AbortSignal` 预取消/读取消迁至 `ERROR_CODES.CANCELLED`（保 `reason: 'aborted'` 与 `details.attempted`，绝不覆写写后 `WRITE_UNCERTAIN`），`IpcClient` 单次 HTTP 读超时保持 `SIDECAR_UNAVAILABLE`（`retryable: true`）与总截止 `DEADLINE_EXCEEDED`（HTTP `504`）严格分离；回归锚点：`tests/unit/mcp/wave3-transport-and-wait.test.ts`、`tests/integration/worker-communication-hardening.test.ts`。

- **Sidecar 轻量内存诊断环与 `.done` 发射复用（Tier 2 · `plan-error-communication` Wave 4）**：新增 `packages/sidecar/src/diagnostics-ring.ts#SidecarDiagnosticsRing`（容量 `N=16`，同 `{ source, reason }` 聚合递增 `count` 并刷新 `lastAt`，仅允许稳定标识符令牌、结构性阻断路径/凭据/原始 NDJSON/自由异常正文），统一承接无 Run 归属后台静默失败（`launchRun` 拒绝、`.done` 写失败、`clearPendingWakes` 失败、关案/停机清理失败，严禁记录高频 `RunActivityTracker` 节流）并经 `GET /v1/health` 可选 `diagnostics` 字段暴露；合并 `packages/sidecar/src/engine-helpers.ts#buildSettlementSignalTasks` / `#writeDoneSignalSafe` 与 `packages/sidecar/src/case-engine-multi.ts#emitMultiSettlementSignals` 两处重复 `.done` 发射逻辑；回归锚点：`tests/unit/drivers/wave4-transport-and-diagnostics.test.ts`。

- **结算三级容错、跨成员本段故障阻断、停机全量清理与 15s 活性保活（Tier 2 · `plan-driver-runtime-contracts` Wave 1 & 3）**：零 DDL 保持 4 表 `STRICT` 与 10 索引不变——① `packages/store/src/db-types.ts` 显式区分 `BEGIN` 失败、确认回滚成功与提交/回滚状态不明；自 `packages/store/src/writes-advance.ts` 拆出 `packages/store/src/writes-advance-helpers.ts`（`findSegmentFaultSettlementInTx`/`resolveSegmentFaultBlockInTx`/`commitEffectiveDeliveryInTx`），在 `planAdvance` 及副作用前识别当前 running 段是否已出现故障结算（`settlement_failed`/`unknown`），保留兄弟自身结算事实并阻断广播、内嵌续派与误退 hold，最后一个非轮内兄弟统一切案至 `waiting/fault`；② 新增 `packages/store/src/writes-settlement-fallback.ts#commitSettlementFallbackTx` 与 `packages/sidecar/src/settlement-guard.ts#executeSettlementWithGuard` / `#UnresolvedSettlementFaultTracker` 落地正式结算与早退结算三级容错守卫（可证明未提交的瞬时 `SQLITE_BUSY` 最多 1 次短退避重试且重读状态重算决策、严禁重跑归档/冻结/驱动 → 最小故障结算落 `unknown/settlement_failed`、`released_at = NULL` 留全锁且发 `.done` → 持续不可写记入 `SidecarDiagnosticsRing` 与有界未结故障经 `GET /v1/health` `unresolvedSettlementFaults` 暴露）；`packages/sidecar/src/case-engine.ts` 隔离准备失败分支 `#settleEarlyExit` 异常防外层二次结算，并将 `pendingHandoverByCase` 改为 Store 提交返回后的同一同步调用栈内登记；③ 升级 `CaseEngine#disposeAll()` 覆盖正在启动的迟到句柄与全部在途句柄并下调三驱动 `dispose()`；④ 打通 `ports.ts#onActivity` → `packages/sidecar/src/activity-throttle.ts#RunActivityTracker`（两处指纹短路均接入 15s 同类有效活动保活落库刷新 `runs.updated_at`，无事件绝不造假心跳）→ `recordRunActivityTx` → 正式结算合并 `takeAndDispose()` 末窗活性（回归锚点：`tests/unit/store/wave1-settlement-contracts.test.ts`、`tests/unit/sidecar/wave1-settlement-guard.test.ts`、`tests/integration/wave1-runtime-resilience.test.ts`、`tests/unit/sidecar/wave3-activity-keepalive.test.ts`）。

### 待偿债务（随后续波次清偿）
- 当前域暂无未清偿架构债务（原「持久化退出事实双契约单轨迁移」已于 `plan-error-communication` Wave 2 清偿）。
