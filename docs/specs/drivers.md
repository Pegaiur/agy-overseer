# drivers — 三平级驱动、公共 ACP、`worktrees`、`workers.json` v2、会话规划与统一 `source-context` 契约

> 覆盖域：`DriverRegistry` 三平级静态/探测能力交集与 `./probe`、公共 ACP 传输/会话/生命周期、`agy-acp` / `codex-gpt` / `hermes-acp` 三平级真实驱动、Codex `ephemeral` 三态与离线只读 `reconcile`、`workers.json` v2 异步单飞热读、共享会话归属规划器与跨轮 `delta` 去重、`worktrees`（建树、原树只读重挂、`scope` 裁剪与 `ReviewBasis` 三态）及唯一 `source-context`（贯通 `entryPaths` 与投递后记账）。

## 边界红线

1. **三平级驱动严禁静默降档与 `workers.json` v2 只读热加载红线**：
   - `agy-acp`、`codex-gpt`、`hermes-acp` 三驱动平级管理；有效能力由静态声明与探测结果求交集（布尔能力只收窄不放宽，`stop` 冲突取 `null`，`memoryIsolation` 冲突取 `none` 并同步清零 `defaultMemoryScope`）。
   - 请求能力不满足或驱动不可用时返回 `UNSUPPORTED` 并附按 `driverPriority` 稳定排序且通过 `requiredCapabilities × 实探有效能力` 交集过滤的可用 `alternatives`/`candidates`（仅供报错提示；多成员报错在 `message` 中明确具体 `memberId` 与缺失能力名），**严禁自动替换其他驱动**。
   - `workerId`/`profile` 命中已禁用槽位优先报 `INVALID_INPUT/worker_disabled`，缺失 `custom-*` 报 `INVALID_INPUT/worker_preset_missing`。
   - `<pluginDataDir>/workers.json` 按需异步单飞热读（无 mtime/TTL 缓存）；缺失回退默认四槽 `revision: 0`，损坏/不可读/非普通文件/超 `1 MiB`/顶层非法回退上一有效快照或默认并附 `workerWarnings`。
   - v1 仅内存归一化为 v2 **绝不写回磁盘**；单次 `start` 固定不可变快照并将冻结 `snapshotVersion: 1` 落盘 `runs.execution_json`，历史 Run 不随热改漂移。
2. **`session/resume` 禁降 `session/new`、Codex 连续性保护与 `preStartBlocked` 退预算红线**：
   - ACP 存在 `resumeSessionId` 或 `sessionId` 时只允许调用 `session/resume`；RPC 失败或返回不匹配 ID 一律落 `blocked/resume_failed`，**同一 Run 绝不退回 `session/new`**。
   - Codex 续聊前 `thread/read` 检出外部活跃或新轮（或发前被抢占）落 `blocked/external_thread_activity` 退还预算且**绝不新开线程**，下次合法推进以 `prior_blocked` 冷启。
   - 仅当命中 `PRE_START_BLOCKED_REASONS` 且 `promptWriteState === 'not_called'`、停稳干净时附 `preStartBlocked: true`。
   - 结算退还 `remaining_runs` 严禁改写 `send_state`、严禁同步新派生排他键（`session_key`/`memory_key`）、严禁写入 `delivered*` 元数据。
3. **Codex `ephemeral` 三态、离线只读 `reconcile` 与 Hermes `memoryKey` 隔离红线**：
   - `resolveCodexEphemeralPolicy` 严格区分省略 / `true` / `false`；仅新建普通 `single`（`retention !== 'standby'`）或非盲 `consult` 同时省略 `ephemeral` 与 `threadId` 固化 `config.codexDefaultEphemeral: true`，`retention: 'standby'` 默认持久线程（`ephemeral: false` 且禁传 `ephemeral: true`），历史缺省严格保持持久语义。
   - 非 Codex 单发显式传 `ephemeral`（含 `false`）报 `INVALID_INPUT/driver_param_unsupported`，混合 `consult` 不误伤其他驱动；生效临时轮入库固化 `input.ephemeral: true`。
   - 独立盲审（`review` / 盲审 `consult`）与 `salon_blind` 正常首轮无持久历史时均走隔离持久 seed（`ephemeral: false`），其中独立盲审 `review`/`consult` seed 及整条 `self_only` 续聊链实施 `isolatedBlindSeed` 外部脱敏并拦截外部 `reconcile`（仅完整非局部广播后支持 `historyScope: 'self_only'` 同席增量复核），被后续临时重跑替代的旧 seed 不得解锁复用；显式重试、原 Q 补跑与 `ask_reply` 仍强制临时。
   - 外部 `threadId` 仅对 Codex、非临时且 `binding.threadId` 非空时裁剪返回（生效临时轮同步剥离 `binding.threadId`、`input.threadId` 与 `codex-thread:` `input.sessionKey`），并对旧持久 `single` 读边界剥离历史误标 `sessionMode:'ephemeral'`。
   - `reconcileCodexRun` 仅限持久且已绑定 `threadId` 的 Codex Run（临时轮仍拒收），按 `runId` 单飞 `15s`，纯只读不写状态不自动 `release`。
   - `hermes-acp` 继承宿主 `HERMES_HOME` 并清洗敏感变量 + 注入隔离变量，缺 CLI 诚实报 `executable_not_found`；按 `run/case/project/worker` 零磁盘计算逻辑 `memoryKey` 参与 Store 互斥（`BUSY/memory_busy`），独立盲审强制 `run` 域不继承旧键；Gateway 证据经 `packages/drivers/src/hermes-acp-gateway.ts#classifyHermesGatewayEvidence` 归类为 `capabilityDeclared | confirmedActive | activityUnknown` 三态，仅 `confirmedActive` 构成有效网关证据，且常规留锁裁决仍须满足已尝试投递且缺协议终帧（并遵守停稳/异常仲裁优先级：`未停稳风险 > gateway_quiescence_unverified > missing_terminal_frame > 受控常规终态`），绝不因能力宣告或一经确认即拒全部任务。
4. **共享会话归属规划器、双键互斥与跨轮 `delta` 投递后记账红线**：
   - `agy-acp` 与 `codex-gpt` 开启自动复用（覆盖多代理与正交只读待命查询席 `single + retention: 'standby'`），`hermes-acp` 规划器返 `adapter_not_enabled`，普通 `single`（`retention: 'close'`）不自动复用（持久 Codex 单发为 `persistent_manual`）。
   - 同成员排除当前 Run/临时轮/`ask_reply` **仅考察最新持久 Run** 的 6 字段指纹 `{adapter, model, thoughtLevel, mode, access, cwdFolded}`（`mode` 缺省 `auto`）；任一活跃或未释放 `unknown` 报 `BUSY`，已释放 `unknown` 为 `prior_unknown` 禁越过复用更早成功轮。
   - 显式 `sessionKey` 优先，Codex 裸线程键规范为 `codex-thread:<id>`（与历史裸键等价），Store 同核显式键、已绑定线程与 `pendingThreadId`（冲突 `BUSY/session_busy`）；AGY 沿用冻结名册槽位 `m1..m8` 与 `agy-dir:<caseId>:<slot>`。
   - 仅 `mode==='resume' && resumedFromRunId` 启用 `contextMode:'delta'`，沿 `binding.resumedFromRunId` 回溯连续链（断链即止）；`delivered*` 严禁进入 `onBound`/`onBeforeSend`/启前失败结算，仅在 `onStarted` 写确认或终帧后落账（且仅记录完整未截断答卷）。
5. **生产零后门、窄权限放行、`worktrees` 物理隔离与诚实 Wire 用量红线**：
   - `agy-acp` 固定执行 `agy acp --process-per-session --include-default-customizations=false --disable-telemetry --gemini-dir <dir>`（不传 `--sandbox`），经 `buildWorkerEnv` 清洗宿主变量；Windows `.cmd`/`.bat` 经 `cmd.exe /d /s /c` 安全拉起，POSIX `detached: true`；生产代码严禁植入测试后门。
   - `session/request_permission` 窄权限放行（`packages/drivers/src/acp-permission.ts`）：仅限 `reqSessionId === sessionState.sessionId`、已注入 `ovsr-peer` MCP、存在 `allow_once`、命中目标白名单，且精确匹配实证形态 ①（`name === 'call_mcp_tool'` + 闭合 `rawInput` `{ ServerName: 'ovsr-peer', ToolName: 'ask_peer', Arguments }` + 若附 `args` 深度一致 + 禁 `edit`/`delete`/`move`，允许实证 `kind === 'execute'`）或形态 ②（结构化 `name`/`toolName` 直连 `ovsr-peer/ask_peer`，禁 `edit`/`delete`/`move`/`execute`，彻底禁止仅凭 `title` 独立认证工具身份；私域有界 `toolCallMetaById` 缓存含 `_meta` 且仅补缺、内外层 `_meta` 或多通知关键字段冲突即拒）。
   - 三驱动对称交互拒收双阈值熔断（`packages/protocol/src/interaction-breaker.ts#InteractionBreaker`、`packages/drivers/src/acp-activity.ts#shouldResetAcpPermissionDenials`）：默认允许连续 `5` 次、累计 `15` 次拒收（第 `6` 次连续或第 `16` 次累计触发熔断），**仅可识别且明确成功的工具或命令执行**清零连续计数（ACP 仅放行通过 `sessionId` 与 `promptAcceptingUpdates` 门禁且无错误/拒收/取消标记、并在 `upsertToolCallMeta` 前命中已知 `toolCallId` 或自带非空工具名/标题的 `tool_call_update(completed)`，纯正文/思考/用量块与未登记孤儿更新严禁清零），累计与写类拒收计数永不清零且熔断后不可复位；ACP 在途无锁存首因且存在 `reject_once` 未超限时局部回 `selected(reject_once)` 记告警不杀进程，停机阶段（`firstStopCause !== null`）优先直接 `cancel_and_stop` 不放行白名单亦不记账，启前、缺 `reject_once` 或超限时立即建唯一单调 `stopDeadline` 回 `cancelled` + 锁存 `blocked/interaction_unavailable` 强停（文案区分连续/累计上限）。
   - 公共 ACP 配置合并与只读边界：`packages/drivers/src/acp-session.ts#applyObservedConfigUpdate` 区分会话打开完整快照与运行期 `configOptions` 按 `id` 局部合并（保缺省 `category`/`options` 元数据与未提及旧项，同步刷新 `observed`）；`hermes-acp` 只读任务（含缺省 `access` 下的 `consult`）严禁借显式非 `'ask'` `mode` 绕过 `edit_approval_policy="ask"` 守卫（违规直接 `preStartBlocked` 阻断，未观测到配置项记去重告警 `readonly_policy_unverified`）；`source-context.ts` 对 `access === 'read'` 幂等注入 `[只读任务边界]`（单发/多成员双入口透传实际 `access`）。
   - `codex-gpt` 作用域与熔断守卫：经共享 `classifyCodexRequestScope` 对错 `threadId`/错 `turnId` 服务端请求统一回 `-32602`，同轮与无作用域交互请求统一走 `5/15` 对称熔断（含 `turnId` 同步 `onResponse` 锁存前按序缓冲、静默探活竞速唤醒），触发熔断且已投递无终帧时落 `unknown/interaction_unavailable` 留锁并保留原始诊断。
   - 临时工作树与持久会话目录锚定 `RuntimeLayout.worktreesDir` 并以 `realpathSafe` 校验归属拒绝符号链接/Junction；`direct` 交付 `ReviewBasis: live`，`reuse` 纯只读双向核验禁建树/改树；AGY Wire 用量零文件读取、缺项省略不伪造 `0`；Sidecar 唯一经 `prepareCaseContext` + `wrapSourceContextSections` 装配提示词。

## 权威代码与测试锚点

### 协议契约、三态策略与 `workers.json` v2（`@ovsr/protocol` / `@ovsr/platform`）
- 驱动能力基线：`packages/protocol/src/drivers.ts#CANONICAL_DRIVER_IDS`、`packages/protocol/src/drivers.ts#STATIC_DRIVER_CAPABILITIES`、`packages/protocol/src/drivers.ts#narrowDriverCapabilitiesWithWarnings`、`packages/protocol/src/drivers.ts#narrowDriverCapabilities`、`packages/protocol/src/drivers.ts#checkDriverCapabilityRequirements`
- 驱动策略、熔断与端口：`packages/protocol/src/driver-policy.ts#clipAllowedValuesForDisplay`、`packages/protocol/src/driver-policy.ts#sanitizeRunLiveness`、`packages/protocol/src/driver-policy.ts#mergeRunLiveness`、`packages/protocol/src/interaction-breaker.ts#InteractionBreaker`、`packages/protocol/src/execution-summary.ts#resolveExecutionSummary`、`packages/protocol/src/reasons.ts#resolveUnsettledStopReason`、`packages/protocol/src/ports.ts#DriverStartContextPort`、`packages/protocol/src/intent.ts#normalizeSingleDispatch`、`packages/protocol/src/intent.ts#normalizeValidatedEntryPaths`
- Codex 三态与历史兼容：`packages/protocol/src/codex-policy.ts#resolveCodexEphemeralPolicy`、`packages/protocol/src/legacy-compat.ts#normalizeLegacySingleBinding`、`packages/protocol/src/legacy-compat.ts#isLegacyCompatibleCanonicalIntent`
- Workers v2 与冻结快照：`packages/protocol/src/workers-config.ts#parseWorkersConfig`、`packages/protocol/src/workers-config.ts#recommendWorkerAlternatives`、`packages/protocol/src/workers-config.ts#buildWorkerExecutionSnapshot`、`packages/protocol/src/workers-config-schema.ts#BUILTIN_SLOT_DEFAULTS`
- 可执行与 Hermes/Codex 底座：`packages/platform/src/executable.ts#resolveExecutable`、`packages/platform/src/codex-exe.ts#resolveCodexExecutable`、`packages/platform/src/hermes-exe.ts#probeHermesCli`、`packages/platform/src/hermes-exe.ts#resolveHermesMemoryKey`、`packages/platform/src/hermes-exe.ts#buildHermesWorkerEnv`、`packages/platform/src/spawn-process.ts#spawnManagedProcess`

### 驱动注册表、`./probe`、公共 ACP 与三平级真实驱动（`@ovsr/drivers`）
- 注册表与探活：`packages/drivers/src/registry.ts#DriverRegistry`、`packages/drivers/src/registry.ts#createDefaultDriverRegistry`、`packages/drivers/src/registry.ts#intersectCapabilities`、`packages/drivers/src/probe.ts#probeDriver`、`packages/drivers/src/probe.ts#createDriverDoctorProbe`
- 公共传输与 ACP 会话/策略：`packages/drivers/src/json-rpc-transport.ts#JsonRpcTransport`、`packages/drivers/src/json-rpc-transport.ts#JsonRpcError`、`packages/drivers/src/acp-transport.ts#AcpTransport`、`packages/drivers/src/acp-session.ts#openAcpSession`、`packages/drivers/src/acp-session.ts#applyObservedConfigUpdate`、`packages/drivers/src/acp-policy.ts#buildAcpSessionBinding`、`packages/drivers/src/acp-policy.ts#buildAcpConfigDiagnosticsSnapshot`、`packages/drivers/src/acp-policy.ts#extractFullAcpAllowedValues`
- ACP 活性、生命周期、权限与停机预算：`packages/drivers/src/acp-activity.ts#createAcpActivityController`、`packages/drivers/src/acp-activity.ts#dispatchAcpSessionNotification`、`packages/drivers/src/acp-activity.ts#shouldResetAcpPermissionDenials`、`packages/drivers/src/acp-lifecycle.ts#startAcpLifecycle`、`packages/drivers/src/acp-lifecycle-helpers.ts#arbitrateAcpOutcome`、`packages/drivers/src/acp-permission.ts#matchNarrowPermissionApproval`、`packages/drivers/src/acp-permission.ts#evaluateAcpPermissionRequest`、`packages/drivers/src/acp-permission.ts#upsertToolCallMeta`、`packages/drivers/src/acp-stop-budget.ts#computePhase1SliceBudgets`、`packages/drivers/src/acp-stop-budget.ts#runPhase1GracefulStop`、`packages/drivers/src/acp-stop-budget.ts#createStdoutEofConvergenceGuard`
- `agy-acp` 驱动：`packages/drivers/src/agy-acp.ts#createAgyAcpDriver`、`packages/drivers/src/agy-acp.ts#spawnAgyProcess`、`packages/drivers/src/agy-acp-images.ts#validateAndLoadAgyImages`、`packages/drivers/src/agy-acp-usage.ts#AgyWireUsageTracker`
- `codex-gpt` 会话与策略：`packages/drivers/src/codex-gpt.ts#createCodexGptDriver`、`packages/drivers/src/codex-gpt.ts#reconcileCodexRun`、`packages/drivers/src/codex-gpt-session.ts#startCodexGptSession`、`packages/drivers/src/codex-gpt-policy.ts#evaluateCodexPreSendPolicyGate`、`packages/drivers/src/codex-gpt-policy.ts#requestCodexThreadStart`、`packages/drivers/src/codex-gpt-policy.ts#requestCodexTurnStart`、`packages/drivers/src/codex-gpt-policy.ts#buildCodexConfigDiagnostics`
- `codex-gpt` 活性、连接与协议：`packages/drivers/src/codex-gpt-liveness.ts#createCodexLivenessCoordinator`、`packages/drivers/src/codex-gpt-liveness.ts#runCodexTurnWaitLoop`、`packages/drivers/src/codex-gpt-connection.ts#performCodexReadOnlyThreadRead`、`packages/drivers/src/codex-gpt-connection.ts#listAllDesktopProjects`、`packages/drivers/src/codex-gpt-connection.ts#raceCodexProbeWithWake`、`packages/drivers/src/codex-gpt-protocol.ts#matchDesktopProject`、`packages/drivers/src/codex-gpt-protocol.ts#classifyCodexRequestScope`、`packages/drivers/src/codex-gpt-protocol.ts#classifyCodexNotificationActivity`、`packages/drivers/src/codex-gpt-protocol.ts#buildCodexInteractionLimitOutcome`
- `hermes-acp` 驱动：`packages/drivers/src/hermes-acp.ts#createHermesAcpDriver`、`packages/drivers/src/hermes-acp-gateway.ts#classifyHermesGatewayEvidence`、`packages/drivers/src/hermes-acp-gateway.ts#mergeHermesGatewayState`、`packages/drivers/src/hermes-acp-helpers.ts#detectHermesGatewayEvidence`、`packages/drivers/src/hermes-acp-helpers.ts#isHermesReadonlyTask`、`packages/drivers/src/hermes-acp-helpers.ts#negotiateHermesSessionConfig`、`packages/drivers/src/hermes-acp-helpers.ts#assertHermesReadonlyPolicyBeforePrompt`

### Worktrees、统一 `source-context`、热读与会话规划（`@ovsr/drivers` / `@ovsr/sidecar` / `@ovsr/store`）
- Worktrees 与评审依据：`packages/drivers/src/worktrees.ts#createWorktreeManager`、`packages/drivers/src/worktree-git-exec.ts#execGitManaged`、`packages/drivers/src/worktree-diff-parse.ts#filterUnifiedDiffByScope`、`packages/drivers/src/worktree-review-basis.ts#buildFrozenReviewBasis`、`packages/drivers/src/worktree-review-basis.ts#compareFrozenDeliveries`
- 唯一上下文装配：`packages/drivers/src/source-context.ts#prepareCaseContext`、`packages/drivers/src/source-context.ts#resolveUnifiedContext`、`packages/drivers/src/source-context.ts#wrapSourceContextSections`、`packages/drivers/src/source-context.ts#injectReadonlyTaskBoundary`、`packages/drivers/src/source-context-required.ts#assertRequiredArtifactsPrepared`、`packages/drivers/src/source-context-helpers.ts#loadFrozenChangesSections`、`packages/drivers/src/source-context-notes.ts#buildWorkspaceCoordAnchorLine`、`packages/drivers/src/source-context-notes.ts#resolveOmittedImagesNoteForTurn`、`packages/drivers/src/driver-source-context.ts#resolveDriverTargetCheckout`、`packages/drivers/src/driver-source-context.ts#resolveDriverSourceContext`、`packages/drivers/src/driver-source-context.ts#assembleDriverPromptAndDeliveryMeta`、`packages/platform/src/linked-worktree.ts#inspectLinkedWorktreePointersSync`
- 热读与会话规划：`packages/sidecar/src/workers.ts#WorkersConfigLoader`、`packages/sidecar/src/workers.ts#computeAvailableWorkerAlternatives`、`packages/sidecar/src/workers.ts#assertDirectAdapterCapabilitiesAndThrow`、`packages/sidecar/src/workers.ts#resolveWorkerAndBuildSnapshot`、`packages/sidecar/src/session-reuse.ts#planMemberSessionReuse`、`packages/sidecar/src/session-reuse.ts#collectResumeDeltaChain`、`packages/sidecar/src/session-reuse-helpers.ts#checkSalonBlindRunUnlock`、`packages/sidecar/src/session-reuse-helpers.ts#extractGatherSelectedRunIds`、`packages/sidecar/src/session-wiring.ts#computeHermesReservationMemoryKey`、`packages/sidecar/src/standby-context.ts#prepareStandbySinglePromptContext`、`packages/sidecar/src/agy-session-cleanup.ts#cleanupClosedCaseAgySessionDirs`
- Sidecar/Store/MCP 贯通：`packages/sidecar/src/entry.ts#startSidecar`、`packages/sidecar/src/service-query.ts#handleFullQueryView`、`packages/sidecar/src/dispatch-context.ts#prepareSingleDispatchPromptContext`、`packages/store/src/session-keys.ts#normalizeSessionResourceKey`、`packages/store/src/writes-start-run.ts#updateRunBindingTx`、`packages/mcp/src/validation.ts#validateDispatchInput`

### 分层验证套件（`tests/`）
- 协议与平台单测：`tests/unit/protocol/w4a-codex-workers-policy.test.ts`、`tests/unit/protocol/wave3-interaction-breaker.test.ts`、`tests/unit/protocol/wave4a-workers-mode-config.test.ts`、`tests/unit/platform/probe-timeout-and-priority.test.ts`
- 驱动单测：`tests/unit/drivers/registry-and-usage.test.ts`、`tests/unit/drivers/acp-core-and-images.test.ts`、`tests/unit/drivers/acp-peer-permission-and-empty-output.test.ts`、`tests/unit/drivers/source-context.test.ts`、`tests/unit/drivers/debt-audit-regressions.test.ts`、`tests/unit/drivers/acp-rework2-regressions.test.ts`、`tests/unit/drivers/acp-rework3-regressions.test.ts`、`tests/unit/drivers/w2a-r4-regressions.test.ts`、`tests/unit/drivers/wave2-3-acp-hardening.test.ts`、`tests/unit/drivers/wave3-acp-stop-and-arbitration.test.ts`、`tests/unit/drivers/wave4-transport-and-diagnostics.test.ts`、`tests/unit/drivers/wave2-observability-and-policy.test.ts`
- Wave 2 集成与系统：`tests/integration/w2a-agy-acp.test.ts`、`tests/integration/w2a-worktrees.test.ts`、`tests/integration/gate2-sidecar-drivers.test.ts`、`tests/integration/gate2-rework-regressions.test.ts`、`tests/integration/wave2-3-drivers-hardening.test.ts`、`tests/integration/wave3-drivers-liveness-and-codex-probe.test.ts`、`tests/integration/wave3-review-regressions.test.ts`、`tests/integration/wave4a-policy-gates-and-reuse-drift.test.ts`、`tests/integration/wave4a-review-regressions.test.ts`、`tests/integration/wave4a-workers-mode-replay.test.ts`、`tests/system/gate2-bundle-acp.test.ts`
- Wave 4 驱动与 Gate 4：`tests/integration/w4a-codex-gpt.test.ts`、`tests/integration/w4a-hermes-acp.test.ts`、`tests/integration/w4a-r3-regressions.test.ts`、`tests/integration/gate4-session-reuse.test.ts`、`tests/integration/gate4-workers-ephemeral.test.ts`、`tests/integration/gate4-legacy-compat.test.ts`、`tests/integration/gate4-rework-regressions.test.ts`、`tests/integration/gate4-r2-regressions.test.ts`、`tests/integration/inbox-cleanup-wave3.test.ts`、`tests/integration/inbox-cleanup-wave4-regressions.test.ts`

## 核心契约表

### 1. 三平级驱动静态能力基线表

| 驱动 ID | `role` | `stop` | `inlinePeer` | `resumeSession` | `supportsImages` | `supportsWorktree` | `memoryIsolation` | `defaultMemoryScope` |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `agy-acp` | `acp` | `process` | `true` | `true` | `true` | `true` | `none` | `null` |
| `codex-gpt` | `gpt` | `external` | `false` | `true` | `false` | `true` | `none` | `null` |
| `hermes-acp` | `hermes` | `protocol` | `true` | `true` | `false` | `true` | `session_rules` | `case` |

### 2. ACP 握手、图片附件、8s 停稳与原生 Wire 用量契约（`agy-acp`）

| 阶段 / 维度 | 强制参数与上限 | 失败语义与不变量 |
| :--- | :--- | :--- |
| JSON-RPC 传输 | 逐行 NDJSON 2.0，递增数字 ID；普通 RPC 默认 `15_000ms`；`session/prompt` 超时为 `null`（交由 `1_800_000ms` 截止器） | `stdin.write() === false` 仅背压非失败；stdout EOF 立即拒控制 RPC、保留 prompt 待排空仲裁 |
| 会话打开与配置 | `initialize(protocolVersion:1, fs:false, terminal:false)` → `session/resume` / `session/new` → `model → thought_level → mode` | `resume` 失败/错 ID 落 `blocked/resume_failed` 禁退 `new`；`agy-acp` 开启 `requireModelReady` 启前门禁（`new` 或显式返 `configOptions` 的 `resume` 缺 `model`/空 `observed.model` 或 `set_config_option(model)` 报 RPC 错一律落 `blocked/model_unavailable` + `preStartBlocked: true`，`resume` 省略 `configOptions` 与 `thought_level`/`mode` 仍 best-effort）；配置分离记录 `requested`/`observed` 禁伪造且 `configWarnings` 去重透传 `result.warnings` |
| 图片附件 | 0–4 张 PNG/JPEG（魔数与声明 MIME 一致），单张 `<= 5 MiB`，总计 `<= 12 MiB`；rawBase64（无 data URI） | 缺 `promptCapabilities.image === true` 报 `image_unsupported`；非法/超限报 `invalid_image`，均属 `preStartBlocked` |
| 8s 停稳与仲裁 | 唯一单调 `stopDeadline`（权限拒绝回复写回调与阶段 1–3 共用 8s 预算）；阶段 1 预留 `closeReserve`/`exitMargin` 切片；`deliveryUnconfirmed` 显式提前 `endStdin()`；`pending`/`confirmed` 共用 `stdoutEofSeen` 500ms 收敛守卫；异步 `onStarted` 异常不覆写已锁存 `blockedReason` | 未停稳风险（如 `descendants_unverified`）优先级最高，其次 `gateway_quiescence_unverified`，再其次确认送达且无正常 RPC 响应（区分空对象 `{}` → `failed/missing_stop_reason`；含 `stdin_error` 及非受控 `protocolStop !== true` 的 `blockedReason` 崩退）强制落 `unknown/missing_terminal_frame` 留锁；全降级路径与 `agy-acp.ts` 缺基线降级均贯通 `originalStatus`/`originalReason` 且严守 6 键 `StopEvidence` |
| Wire `usageSummary` | 6 累计字段 + `maxContextTokens`/`steps`/`cacheHitRate`/`firstStepCacheHitRate`/`cacheDropCount` | 零文件读取；终帧优先否则最后可信累计；缺项省略不伪造 `0`；存在未观测尾步时禁误报 `cacheDropCount: 0` |

### 3. `codex-gpt`、`hermes-acp`、Codex `ephemeral` 三态与离线 `reconcile` 契约

| 驱动 / 维度 | 强制参数与行为 | 失败语义与边界不变量 |
| :--- | :--- | :--- |
| `codex-gpt` 会话 | stdio JSON-RPC `initialize` → `project/list`（兼容 `data`/`projects`/`items` 与 `roots[]`/`root`，worktree 以 `sourceCheckoutRoot` 匹配且路径优先）→ `thread/start`/`thread/resume` → 新建持久线程或盲写 seed 转公开续聊授权补刷 `thread/name/set`（`applyCodexPreSendThreadMetadata`，发前外部超时归 `deadline_exceeded`）→ `turn/start`；断线允许单次只读 `thread/read` 补读 | 续聊前 `thread/read` 遇外部活跃或新轮落 `blocked/external_thread_activity` 退预算禁新开线程；`stop: 'external'` 不伪造取消；错 `threadId`/错 `turnId` 请求经 `classifyCodexRequestScope` 回 `-32602`，同轮与无作用域交互拒收走 `5/15` 对称 `InteractionBreaker`（含 `turnId` 同步 `onResponse` 锁存前按序缓冲、仅明确成功工具/命令执行清零连续计数且熔断后不复位、静默探活竞速唤醒），已投递无终帧严守 `unknown/interaction_unavailable` 留锁 |
| Codex `ephemeral` 三态 | 严格区分省略 / `true` / `false`；新建普通 `single`（非 `standby`）或非盲 `consult` 同省 `ephemeral`+`threadId` 固化 `codexDefaultEphemeral: true`；`retention: 'standby'` 默认持久（`ephemeral: false`） | 非 Codex 单发显式 `ephemeral`（含 `false`）报 `driver_param_unsupported`；独立盲审 `review`/`consult` 与 `salon_blind` 正常首轮走隔离持久 seed（被临时重跑替代禁解锁复用），显式重试/原 Q 补跑/`ask_reply` 强制临时；生效临时轮固化 `input.ephemeral: true` |
| 离线只读 `reconcile` | `service-query.ts#handleFullQueryView` → `reconcileCodexRun`；按 `runId` 单飞 `15s`；输出终态与 `<= 4 KiB`（`4096 B`）摘要 | 仅持久且已绑定 `threadId` 的 Codex Run 可调（临时轮仍拒收，盲审不再额外加外部锁）；纯只读不写状态不自动 `release` |
| 外部 `threadId` 投影 | `queries.ts` / `queries-views.ts` / `legacy-payloads.ts` + `legacy-compat.ts#normalizeLegacySingleBinding` | 仅 Codex、非临时且 `binding.threadId` 非空时裁剪返回（生效临时轮同步剥离 `binding.threadId`、`input.threadId` 与 `codex-thread:` `input.sessionKey`）；旧持久 `single` 读边界剥离历史误标 `sessionMode:'ephemeral'` |
| `hermes-acp` 与 `memoryKey` | 复用公共 ACP；继承 `HERMES_HOME` + `buildHermesWorkerEnv` 隔离变量；4 域 `memoryKey`（`run`/`case`/`project`/`worker`，默认 `case`）；只读任务未观测到 `edit_approval_policy` 记去重 `readonly_policy_unverified` 告警；Gateway 经 `hermes-acp-gateway.ts` 归类为 `capabilityDeclared \| confirmedActive \| activityUnknown` 三态 | 缺 CLI 诚实报 `executable_not_found`；独立盲审强制 `run` 域不继承旧键；`memoryKey` 参与 Store `memory_key` 互斥（`BUSY/memory_busy`）；仅 `confirmedActive` 构成有效网关证据，在已尝试投递且缺协议终帧时按停稳/异常优先级落 `unknown/gateway_quiescence_unverified` 留锁（不因仅宣告或一经确认即拒全部任务） |

### 4. `workers.json` v2 异步单飞热读与冻结执行快照契约

| 维度 | 权威锚点 | 精确契约与错误隔离口径 |
| :--- | :--- | :--- |
| 单飞热读与回退 | `packages/sidecar/src/workers.ts#WorkersConfigLoader` | 按需异步读盘、同轮并发合并单飞、完即释放零 mtime/TTL 缓存；文件缺失→默认四槽 `revision: 0`；损坏/不可读/非普通文件/超 `1 MiB`/顶层非法→回退上一有效快照或默认 + `workerWarnings` |
| v1 归一化与局部隔离 | `packages/protocol/src/workers-config.ts#parseWorkersConfig` | v1 仅内存归一化为 v2 **绝不写回磁盘**；单槽字段错、坏 `custom-*` 预设、坏 `driverPriority` 局部隔离并记录 `workerWarnings`，不拖垮其余有效槽位 |
| 派发解析与目录投影 | `resolveWorkerAndBuildSnapshot` / `computeAvailableWorkerAlternatives` / `assertDirectAdapterCapabilitiesAndThrow` / `handleFullQueryView(projects)` | 禁用槽优先 `INVALID_INPUT/worker_disabled`，缺失 `custom-*` 报 `worker_preset_missing`；驱动不可用或能力失配报 `UNSUPPORTED`（多成员在 `message` 中明确 `memberId` 与缺失能力名），经静态预剪枝 + 调用级原始 `probeCache` + `probeTimeoutMs` 透传实探收窄后输出按 `driverPriority` 稳定排序且满足 `requiredCapabilities` 交集的 `alternatives`/`candidates`（零自动换驱动）；同号重放先自原控制帖恢复生效 `adapter` 且成员诊断 ID 绝不覆写原始 `m.id` 校验语义 |
| 冻结快照 | `buildWorkerExecutionSnapshot` → `runs.execution_json` | 单次 `start` 固定同一不可变快照并将 `snapshotVersion: 1` 落盘 `runs.execution_json`，历史 Run 永不随配置热改漂移 |

### 5. 共享会话归属规划器、双键互斥、跨轮 `delta` 与投递后记账契约

| 维度 / 阶段 | 路径 / 符号锚点 | 强制语义与防泄漏边界 |
| :--- | :--- | :--- |
| 规划器与 6 字段指纹 | `planMemberSessionReuse` / `buildSessionFingerprint` / `fingerprintsEqual` | `{adapter, model, thoughtLevel, mode, access, cwdFolded}`（`mode` 缺省 `auto`；双方均为 `codex-gpt` 时忽略 `mode` 差异，`agy-acp` 保留原 `mode` 校验）；`agy-acp`/`codex-gpt` 对多代理与 `single + retention: 'standby'` 开启自动复用，`hermes-acp` 返 `adapter_not_enabled`，普通 `single`（`retention: 'close'`）不自动复用；仅考察同成员最新持久 Run |
| 复用意图与阻断边界 | `planMemberSessionReuse` / `checkSalonBlindRunUnlock` | 任一活跃或未释放 `unknown` 报 `BUSY`；Codex resume 须 `completed && releasedAt!==null`、有 `threadId` 与 `turnId`、目标与指纹一致；盲审 seed（`salon_blind` / `review` / 盲审 `consult`）需对应广播选中原 seed `runId`（独立盲审 `review`/`consult` 仅在 `historyScope: 'self_only'` 且完整非局部广播、广播后无公开污染下解锁，断链严禁静默冷启）；已释放 `unknown` 为 `prior_unknown` 禁越过复用 |
| 双键与跨案线程互斥 | `normalizeSessionResourceKey` / `checkSessionAndMemoryConflicts` | 显式 `sessionKey` 优先，Codex 裸键规范为 `codex-thread:<id>`（与历史裸键等价）；Store 同核显式键、已绑定线程与 `pendingThreadId`（冲突 `BUSY/session_busy`）；临时轮与 `ask_reply` 不继承主线程锁；AGY 沿用 `m1..m8` 与 `agy-dir:<caseId>:<slot>` |
| 跨轮 `delta` 连续链 | `collectResumeDeltaChain` / `prepareCaseContext` | 仅 `mode==='resume' && resumedFromRunId` 启用 `contextMode:'delta'`，断链即止收集 `deliveredReplyPostIds` 并集 + 同成员自产 reply + `deliveredSourceKeys`；先解析候选再做差集，仅本链自产交付省略补丁与新增正文 |
| `onBound` / `onBeforeSend` | `updateRunBindingTx` / `markBeforeSendTx` | 仅写基础绑定与 `send_state`，纵深剥离 `delivered*` 防止未写确认早记账 |
| `onStarted` / `preStartBlocked` | `markStartedTx` / `commitRunSettlementAndAdvanceTx` | 仅 `onStarted` 在写确认/真实终帧后原子落账 `delivered*`（仅完整未截断答卷入账）与成对 `sessionKey`+`acpSessionId`；`preStartBlocked` 覆盖 `send_state==='none'` 及已 `bound` 但未启动（`started_at IS NULL && turn_id IS NULL`）且非 `unknown`，退预算/恢复 `return_holds`/剥离 `delivered*` 且不改 `send_state` |

### 6. Worktrees、`scope` 裁剪与 `ReviewBasis` 三态契约

| 模式 / 态 | 目录与归档行为 | 精确契约与不变量 |
| :--- | :--- | :--- |
| `direct` | 不建工作树；仅冻结 `<runsDir>/<runId>/report.md` | 交付 `ReviewBasis: { kind: 'live', workspaceId, scope, note }`，严禁伪造 0/0/0 |
| `worktree` | 于 `layout.worktreesDir` 建树并 `freezeDelivery`（diff `<= 4 MiB` / 新增单 `<= 1 MiB` / `report.md`） | 入账失败或排空立即回滚清理新建工作树；持久会话目录基于可信基目录 `realpathSafe` 核验归属拒符号链接/Junction |
| `reuse` | 经 `attachExistingWorktree` 纯只读双向核验既有树（`.git`/`gitdir`/`commondir`/反向 `gitdir`） | 严禁新建树、严禁 `add/reset/clean`；异步重挂完成后复核 Case `running` 与 `segment`；隔离树缺基线落 `unknown/missing_baseline_commit` |
| `scope` 裁剪 | 按 `cwdRel` 转 checkout 坐标、Windows 折叠大小写、`--literal-pathspecs --no-renames` + 二次 diff 段过滤 | 范围外仅在 `outOfScope` 披露路径；跨范围 rename/copy 丢弃补丁段并记入 `scopeGaps` |
| `ReviewBasis` | `live` / `frozen`（`filesPath`/`diffPath`/`hasChanges`/相对基线三类计数/`comparedToRunId`）/ `unavailable`（`reason`） | `frozen` 的三类文件计数恒相对 `baseCommit` 基线，`hasChanges` 在存在 `comparedToRunId` 时表达相对上版交付差异；rework 对比顺序：三类路径数组 → diff 截断 → diff 逐字节 → 新增文件元数据/长度/逐字节，缺件或截断返 `unavailable` |

### 7. 统一 `source-context` 装配、预算与 MCP/Store 透传字段

| 维度 | 上限 / 顺序 / 持久化位置 | 强制不变量 |
| :--- | :--- | :--- |
| 段落顺序 | 协作元信息 → 增量提示 → 委托简报 → 参考路径 → `[必读契约与入口]` → 静态指南 → `delivery` → 已公开答卷 → 材料缺口 → 不完整提醒 | `entryPaths`（0–16 条相对路径，每项 1–512 字符）纯指针不读文件、不改 `scope`、不增 DB 列；未变 delta 省略 |
| 答卷、必需工件与来源预算 | **必需工件通道**（`source-context-required.ts`）：单件 `64 KiB` / 本轮去重合计 `128 KiB`（覆盖跨案 `sources[]`、`salon_turn` 前席、`rework` 有效 `gather` 及同版后续公开续谈、`ask_return` 答疑与显式 `#postId`，超限 Fail-Closed 抛 `required_artifact_too_large` 绝不以摘录冒充）；**一般历史通道**：单答卷 `16_384 B`、总答卷 `24_576` UTF-16（保代理对）；旧单源 ACP default `6_144 B` / GPT default `12_288 B`；`changes` 清单 `256 KiB` / diff `16_384 B` / 新增 8×`3_072 B`（总 `12_288` 字符） | 先屏蔽 `hidden`/`blindPending`/`masked`；`changes` 仅接受 `worktree` 来源，双向核验清单与 diff 文件段及 `added/` 物理锚定，严禁暴露作者报告；`single + retention: 'standby'` 正常 `delta` 仅注新 `message` + 稳定范围 + 1 行现检出核实提示，冷回退披露重置原因且绝不重放已完旧题（保留未完 `ask_human`/中断查询原题） |
| MCP/Store 透传 | `cases.config_json` 存 `entryPaths`/`imagePaths`/`scope`/`codexDefaultEphemeral`；`runs.input_json` 存完整入参；`runs.execution_json` 存冻结 `snapshotVersion: 1`；`runs.result_json` 留存 `usageSummary`/`config`/`toolEvents`/`reviewBasis` | 任意 `sourceMode`（`default`/`changes`）均必配非空 `sourceRunId`（由 `packages/protocol/src/intent.ts#normalizeValidatedSourceSelection` 单源校验）；`workspace.mode: 'reuse'` 必配 `workspaceId`；`isolation` 与 `workspace.mode` 冲突即报 `INVALID_INPUT`；原始 `reportText` 绝不写库 |

### 8. 驱动探活 `./probe` 与运行参数契约

| 接口 / 项 | 权威锚点 | 精确行为与错误口径 |
| :--- | :--- | :--- |
| `probeDriver` / `DriverRegistry.probe` | `packages/drivers/src/probe.ts#probeDriver`、`packages/drivers/src/registry.ts#DriverRegistry` | 统一归一化 `{ id, available, reason, warnings, capabilities, exe? }`；异常一律转 `available: false`；支持三驱动离线注入 `env`/`PATH`/`resolveExe`/`execCodexProbe`/`execHermesProbe` |
| `createDriverDoctorProbe` | `packages/drivers/src/probe.ts#createDriverDoctorProbe` | 外挂注入 `@ovsr/platform` 的 `runDoctor`，严格维持 7 包单向 DAG（`@ovsr/platform` 零反向依赖 `@ovsr/drivers`） |
| `resolveExecutable` / `resolveCodexExecutable` / `probeHermesCli` | `packages/platform/src/executable.ts#resolveExecutable`、`packages/platform/src/codex-exe.ts#resolveCodexExecutable`、`packages/platform/src/hermes-exe.ts#probeHermesCli`、`packages/platform/src/probe-config.ts#resolveDriverProbeTimeoutMs` | `PATH` 优先于本地 Desktop/扩展/常用安装位；Windows 仅放行 `.exe/.cmd/.bat/.com` 拒脚本扩展名；遇 `ETIMEDOUT`/`ABORTED` 立即中止禁静默降级，驱动探活诚实报 `*_probe_failed` 而非未安装；CLI 探活超时默认 `15_000ms`（可经 `workers.json` 顶层 `probeTimeoutMs` 或 `OVSR_DRIVER_PROBE_TIMEOUT_MS` 在 `1_000–60_000ms` 内配置，MCP 对含探测/reconcile 的 IPC 同步放宽对应预算） |
| `buildAgyAcpArgs` / `spawnAgyProcess` | `packages/drivers/src/agy-acp.ts#buildAgyAcpArgs`、`packages/drivers/src/agy-acp.ts#spawnAgyProcess` | 固定 `acp --process-per-session --include-default-customizations=false --disable-telemetry --gemini-dir <dir>`；不传 `--sandbox` |
| `AgyWireUsageTracker` | `packages/drivers/src/agy-acp-usage.ts#AgyWireUsageTracker` | `cacheHitRate = cachedRead / (input + cachedRead)`（保留 4 位小数）；单调回退重置基准不计正向步骤；`cacheDropCount` 仅计可证实 `Δinput>0 && ΔcachedRead===0` |

### 9. Gate 2 & Gate 4 必打穿接缝与 4 类合成历史样本回归锚点

| 门禁接缝 / 样本 | 权威实现锚点 | 实证测试锚点 |
| :--- | :--- | :--- |
| 仓外零 `node_modules` 静包 + `PATH` 可控 ACP 单发、`entryPaths`/`imagePaths`/Wire 用量与发送后记账 | `packages/sidecar/src/entry.ts#startSidecar`、`packages/drivers/src/agy-acp.ts#createAgyAcpDriver`、`packages/store/src/writes-start-run.ts#updateRunBindingTx` | `tests/integration/gate2-sidecar-drivers.test.ts`、`tests/system/gate2-bundle-acp.test.ts` |
| `session/resume` 落 `resume_failed` 退预算、IPC 写后断线禁重投、8s 停稳与 `worktree`/`scope`/`reuse` | `packages/drivers/src/acp-session.ts#openAcpSession`、`packages/drivers/src/acp-lifecycle.ts#startAcpLifecycle`、`packages/drivers/src/worktrees.ts#createWorktreeManager` | `tests/integration/gate2-sidecar-drivers.test.ts`、`tests/system/gate2-bundle-acp.test.ts` |
| 共享会话规划器与跨轮 `delta`（连续链/指纹冷启/`external_thread_activity` 退预算/已释放 `unknown`/跨案 `codex-thread:<id>` 互斥/投递后落账） | `packages/sidecar/src/session-reuse.ts#planMemberSessionReuse`、`packages/sidecar/src/session-reuse.ts#collectResumeDeltaChain`、`packages/store/src/session-keys.ts#normalizeSessionResourceKey` | `tests/integration/gate4-session-reuse.test.ts`、`tests/integration/w4a-codex-gpt.test.ts` |
| `workers.json` v2 异步单飞热读、局部坏项隔离、`driverPriority`/`alternatives`、冻结 `snapshotVersion: 1`、Codex 三态、离线单飞 `reconcile` 与 Hermes `memoryKey` | `packages/sidecar/src/workers.ts#WorkersConfigLoader`、`packages/sidecar/src/service-query.ts#handleFullQueryView`、`packages/sidecar/src/session-wiring.ts#computeHermesReservationMemoryKey` | `tests/integration/gate4-workers-ephemeral.test.ts`、`tests/integration/w4a-hermes-acp.test.ts` |
| 历史样本 A：旧 `waiting` 无 `ExitFact` + 已/未释放混合 `unknown` + 缺 `protocolVersion` 按 v0 | `packages/store/src/exit-control-read.ts#normalizeLegacyProtocolExitFactRead`、`packages/protocol/src/legacy-compat.ts#upgradeLegacyExitFactToProtocol` | `tests/integration/gate4-legacy-compat.test.ts` |
| 历史样本 B：旧 `review_completed`（全员显式 approve → `converged/review_approved`；删 replies / 混隐式 / 旧 `verdict` → `needs_ruling/review_unverified`） | `packages/protocol/src/legacy-compat.ts#normalizeLegacyProtocolReason` | `tests/integration/gate4-legacy-compat.test.ts` |
| 历史样本 C：缺 `ephemeralTriState` 旧 start 控制帖（省略与 `ephemeral:false` 幂等重放；改 `ephemeral:true` 或目录报 `REQUEST_CONFLICT`） | `packages/protocol/src/legacy-compat.ts#isLegacyCompatibleCanonicalIntent` | `tests/integration/gate4-legacy-compat.test.ts` |
| 历史样本 D：旧持久 Codex `single` 剥离误标保留 `threadId`/`reconcile`、旧非盲 `consult` 续链写 `resumedFromRunId`、磁盘 v1 `workers.json` 内存归一化零回写 | `packages/protocol/src/legacy-compat.ts#normalizeLegacySingleBinding`、`packages/protocol/src/workers-config.ts#parseWorkersConfig` | `tests/integration/gate4-legacy-compat.test.ts` |

## 变更决策与待偿债务

### 已定架构决策
- **三平级驱动零后门默认装配与上下文拆分**：`packages/sidecar/src/entry.ts#startSidecar` 与 `createDefaultDriverRegistry({ includeAdapters: true })` 直接装配生产态三驱动（离线测试仅经临时 `PATH` 或构造注入假子进程，生产零后门）；`packages/sidecar/src/dispatch-context.ts` 独立承载上下文与 worktree 编排，严守 800 行单文件上限。
- **Worktree 回滚、`reuse` 复核与共享指针核验**：显式 `worktree` 建树后入账失败或排空立即回滚清理；`reuse` 异步只读 `attachExistingWorktree` 后必复核 Case `running` 与 `segment`；`worktrees.ts` 与 `board-projection.ts` 共享 `packages/platform/src/linked-worktree.ts#inspectLinkedWorktreePointersSync` 纯同步五步核验。
- **单飞热读、冻结快照与能力单一真相源**：`WorkersConfigLoader` 按需异步单飞热读并将生效快照以 `snapshotVersion: 1` 冻结入 `runs.execution_json`；`STATIC_DRIVER_CAPABILITIES`/`narrowDriverCapabilitiesWithWarnings`/`checkDriverCapabilityRequirements` 下沉 `@ovsr/protocol/drivers.ts` 单源维护，消除 `candidates`/`alternatives` 口径漂移与冗余探活。
  - `parseWorkersConfig` 对显式 `enabled: false` 且含非法字段的内置槽保禁用并优先报 `worker_disabled`，对未显式禁用但含非法字段的内置槽局部隔离报 `worker_config_invalid`（不回落 `enabled: true`、不入候选、不写回磁盘）；开放槽位/预设级可选 `mode` 并保 `agy-acp` 默认 `mode="auto"`。
- **共享会话规划、投递后记账与历史读边界**：会话规划与连续链 `delta` 收口于 `session-reuse.ts`/`session-wiring.ts`（`checkSalonBlindRunUnlock` 阻断被临时重跑替代的旧 `salon_blind` seed 解锁）；`onBound`/`onBeforeSend`/启前失败纵深剥离 `delivered*`，仅 `onStarted` 落账；历史兼容集中于 `packages/protocol/src/legacy-compat.ts`（`<= 80` 行，纯读边界）。
  - **W4 `salon_blind` 与独立盲审隔离持久 seed 边界**：`salon` 首轮盲写（`salon_blind`）在次轮 `salon_turn` 复用同一公开持久线程，按 `tests/integration/gate4-workers-ephemeral.test.ts` 契约保留其离线 `reconcile` 能力；仅独立盲审 `review` / `consult` 的隔离持久 seed 及整条 `self_only` 续聊链（`packages/sidecar/src/session-reuse.ts#planMemberSessionReuse`、`packages/store/src/legacy-payloads.ts#isIsolatedBlindSessionRun`）实施 `isolatedBlindSeed` 外部脱敏（`stripEphemeralBindingForExternal`/`stripEphemeralInputForExternal` 及 `result.evidence` 的 `codex://threads/` URI）并拦截外部 `reconcile`。
- **中性底座、ACP 同步终帧锁存与停稳优先级**：
  - 受管子进程拉起下沉至 `packages/platform/src/spawn-process.ts#spawnManagedProcess`，跨驱动传输抽离为 `packages/drivers/src/json-rpc-transport.ts#JsonRpcTransport`（`acp-transport.ts` 薄重导出），消除驱动间反向依赖。
  - `acp-transport.ts` 为目标 RPC 设同步 `onResponse` 钩子，匹配 `session/prompt` 响应即早于微任务锁存 `endTurnLatched`，晚到权限请求在 `acp-lifecycle-helpers.ts#dispatchAcpServerRequest` 仅走有界取消不覆写停稳首因。
  - 实证 `agy acp` 调 `call_mcp_tool` 恒标 `kind: 'execute'` 且 `selected(reject_once)` 可恢复 `end_turn`：仅严格闭合形态 ① 允许 `kind: 'execute'`，严禁仅凭 `title` 认证工具身份；`arbitrateAcpOutcome` 确立 `未停稳风险 > gateway_quiescence_unverified > missing_terminal_frame > 受控常规终态` 优先级并经 `resolveUnsettledStopReason` 与 Codex 统一降级原因；`worktree-git-exec.ts#isGitStopConfirmed` 维持现状（仅 Git 短辅助命令超时诊断，恒返 `ok: false`）。
  - 正常 `end_turn` 空回统一仲裁（AGY/Hermes 共享）：读轮结 `failed/empty_output`；隔离工作树写轮延后交 Sidecar 冻结依据判定（保合法无文本变更交付，且 `missing_baseline_commit` 优先落 `unknown`）。
- **三驱动对称 5/15 熔断、观测真相与 Hermes 三态 Gateway**：
  - `packages/protocol/src/interaction-breaker.ts#InteractionBreaker` 统一三驱动连续 5 / 累计 15 双阈值熔断，**仅可识别且明确成功的工具/命令执行**清零连续计数（ACP 由 `acp-activity.ts#shouldResetAcpPermissionDenials` 仅放行无错 `tool_call_update(completed)`，Codex 在 `dispatchCodexServerRequest` 先分类写类/非写类再计次，纯文本/思考/用量块永不清零）。
  - `packages/protocol/src/driver-policy.ts` 统一 `ConfigDiagnosticsSnapshot`/`RunLiveness`/`InteractionSummary`/`DeliveryAssessment` 与 Codex 对象态 `sandbox` 脱敏解码；`acp-policy.ts` 在 `binding_json.configDiagnostics` 单源落盘截断展示列表（`allowedValues <= 32 项 × <= 64 字符`，策略匹配仍用未截断全量列表），`acp-session.ts` 区分会话打开快照与运行期 `configOptions` 按 `id` 局部合并。
  - `packages/drivers/src/hermes-acp-gateway.ts` 将 Gateway 拆为 `capabilityDeclared | confirmedActive | activityUnknown` 三态，仅 `confirmedActive` 构成有效网关证据，在已尝试投递且缺协议终帧时按停稳/异常优先级触发 `unknown/gateway_quiescence_unverified` 留锁。
- **零提权启前门禁、只读隔离与复用观测漂移**：
  - `mode_unsupported`/`sandbox_readonly` 纳入 `PRE_START_BLOCKED_REASONS` 于 `beforePromptWrite` 终核：`codex-gpt` 只读启用单向收窄（新线程 `sandbox: "read-only"`，续聊 `turn/start` `sandboxPolicy: { type: "readOnly" }`，仅参数专属正则确证未受理拒收时降级告警），写任务仅确证 `sandbox.type === 'readOnly'` 阻断（严禁误拦 `workspaceWrite + on-request + user`）；`agy-acp`/`hermes-acp` 写任务显式 `mode` 失配报 `blocked/mode_unsupported`（Hermes 锁定 `negotiation.resolvedModel` 防跨提供方后缀漂移，只读严禁绕过 `edit_approval_policy="ask"`）。
  - `packages/sidecar/src/case-launch-context.ts#shouldIsolateReadOnlyFromWorktree` 将本案作者工作树下的只读成员隔离回 `sourceCheckoutRoot + caseCwdRel`（保留显式只读 `workspace.mode='reuse'`）；`session-reuse.ts` 叠加历史 `observed` 策略/模式/模型漂移检查，阻断历史 `mismatch`/`unsupported` 且续聊禁退 `session/new`；`worktree-review-basis.ts` 区分首次交付与返工前版缺失（后者落 `unavailable(previous_delivery_missing)`）。
  - **只读驱动与工作树硬边界**：`agy-acp` 只读禁主动切换 `plan`/`default` 并记录 `readonly_policy_unverified`（`packages/drivers/src/agy-acp.ts`）；只读工作树 Run 仅归档报告且 `reviewBasis: null`，严禁将他人修改冻结为自身交付（`packages/sidecar/src/dispatch-context.ts`）。
- **Codex 专项边界（全窗口 `deadlineAt`、单飞活性收敛、终稿严格态与盲写补刷标题）**：
  - `codex-gpt-session.ts` 拒绝绑定时清零未获接受的 `threadId` 防失败回写；外部 `deadlineAt` 覆盖发前握手/建续线程/发前 `thread/read`/`turn/start`/运行期/回读全窗口（发前外部超时归 `blocked/deadline_exceeded` + `preStartBlocked: true`，不把 `hardTimeoutMs` 提前扣在握手期）。
  - `codex-gpt-liveness.ts#createCodexLivenessCoordinator` 统一持久轮早探活（不刷新 `activityVersion` 不耗延长次数）、`requestReadback?()` 按需唤醒与延长耗尽前受硬截止约束的最终必读；临时轮（选项 A）仅允许同连接 `thread/read(includeTurns: false)` 观测，绝不伪造完成。
  - `codex-gpt-turn-readback.ts` 与 `codex-gpt-outcome.ts` 缺失/空白远端状态保守落 `unknown`，仅规范化 `completed` 可写 `report.md`；`mergeCodexAgentItem`/`collectCodexFinalReport` 拒绝空覆写与终稿阶段降级并取同阶段最新快照（含任意带 `phase` 项时仅 `final_answer`/`finalAnswer` 计终稿）；确认远端完成后本地写报告失败落 `failed/artifact_write_failed`（保 `originalStatus/originalReason: 'completed'`），主/回读双进程停稳后释放运行级占位，任一未停稳仍降 `unknown`。
  - `codex-gpt-connection.ts#performCodexReadOnlyThreadRead` 返回显式判别联合 `CodexReadOnlyThreadReadResult`，调用方先存 `stopEvidence` 再判成败；`matchDesktopProject` 跨盘存在异盘根证据时返 `null` 并记 `desktop_project_unmatched` 告警。
  - 沙龙盲写 seed 转公开续聊补刷真实主题标题仅在 `phase === 'launch'` 且原绑定 `threadTitleKind === 'blind_placeholder'` 授权（可观测外部改名自动撤销补刷，仅覆盖进入公开续聊席位，已成功改名不可回滚）；`dispatch-parse.ts#resolveRunThreadTitle` 的 `shortCase` 剥离 `case-` 取前 8 位。
- **跨驱动上下文装配、GPT 清单与三态实跑档位**：
  - `driver-source-context.ts` 统一三驱动 `sourceRunId` 强解析与非 Git 坐标回溯（仅明确 `gitState === 'non_git'` 才按 `cwdRel` 回溯，`unknown` 禁外扩）；`source-context-notes.ts` 提供首轮 1 行坐标纯指针与 `[未附图片附件说明]`（仅 `onStarted` 记账与 `delta` 去重）；GPT `default` 存在 `report.md` 时单次有界读（`<= 256 KiB`）附 `[变更清单]` 且仅对 worktree 写轮报缺损 gap。
  - `packages/protocol/src/execution-summary.ts#resolveExecutionSummary` 为三驱动 `requested`/`observed` 唯一权威实现（显式 `null` 立即终止防 `model/rerouted` 复活旧值，未观测返 `null` 禁回填 `requested`，`binding.reasoningEffort` 兜底仅限 `codex-gpt`）；`settlement-diagnostics.ts` 写盘成功时零 `stat` 记录精确 UTF-8 `reportBytes`。
  - 三驱动补齐 `DriverAdapter.dispose?()`；`agy-acp` 无 `buildSpawnSpec` 且缺可执行文件时在建目录前直接 `blocked/executable_not_found` + `preStartBlocked: true`，`sessionKey` 改与 `acpSessionId` 成对写入。

### 待偿债务（随后续波次清偿）
- 当前无活跃待偿债务；Wave 2/3 记录的「`codex-gpt`/`hermes-acp` 真实驱动与共享会话归属规划器」及「多代理协作跨轮 `delta` 去重与盲审可见性联动」两项债务已随 Wave 4 全部清偿。
