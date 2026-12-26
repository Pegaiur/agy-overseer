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
   - `resolveCodexEphemeralPolicy` 严格区分省略 / `true` / `false`；仅新建 `single` 或非盲 `consult` 同时省略 `ephemeral` 与 `threadId` 固化 `config.codexDefaultEphemeral: true`，历史缺省严格保持持久语义。
   - 非 Codex 单发显式传 `ephemeral`（含 `false`）报 `INVALID_INPUT/driver_param_unsupported`，混合 `consult` 不误伤其他驱动；生效临时轮入库固化 `input.ephemeral: true`。
   - `salon_blind` 正常首轮无持久历史时保持持久 seed（`ephemeral: false`），被后续临时重跑替代的旧 seed 不得在公开轮解锁复用；显式重试、原 Q 补跑、独立盲审与 `ask_reply` 强制临时。
   - 外部 `threadId` 仅对 Codex、非临时且 `binding.threadId` 非空时裁剪返回（生效临时轮同步剥离 `binding.threadId`、`input.threadId` 与 `codex-thread:` `input.sessionKey`），并对旧持久 `single` 读边界剥离历史误标 `sessionMode:'ephemeral'`。
   - `reconcileCodexRun` 仅限持久且已绑定 `threadId` 的 Codex Run（临时轮仍拒收），按 `runId` 单飞 `15s`，纯只读不写状态不自动 `release`。
   - `hermes-acp` 继承宿主 `HERMES_HOME` 并清洗敏感变量 + 注入隔离变量，缺 CLI 诚实报 `executable_not_found`；按 `run/case/project/worker` 零磁盘计算逻辑 `memoryKey` 参与 Store 互斥（`BUSY/memory_busy`），独立盲审强制 `run` 域不继承旧键；检出 Gateway 活动即阻断。
4. **共享会话归属规划器、双键互斥与跨轮 `delta` 投递后记账红线**：
   - `agy-acp` 与 `codex-gpt` 开启自动复用，`hermes-acp` 规划器返 `adapter_not_enabled`，`single` 永不自动复用（持久 Codex 单发为 `persistent_manual`）。
   - 同成员排除当前 Run/临时轮/`ask_reply` **仅考察最新持久 Run** 的 6 字段指纹 `{adapter, model, thoughtLevel, mode, access, cwdFolded}`（`mode` 缺省 `auto`）；任一活跃或未释放 `unknown` 报 `BUSY`，已释放 `unknown` 为 `prior_unknown` 禁越过复用更早成功轮。
   - 显式 `sessionKey` 优先，Codex 裸线程键规范为 `codex-thread:<id>`（与历史裸键等价），Store 同核显式键、已绑定线程与 `pendingThreadId`（冲突 `BUSY/session_busy`）；AGY 沿用冻结名册槽位 `m1..m8` 与 `agy-dir:<caseId>:<slot>`。
   - 仅 `mode==='resume' && resumedFromRunId` 启用 `contextMode:'delta'`，沿 `binding.resumedFromRunId` 回溯连续链（断链即止）；`delivered*` 严禁进入 `onBound`/`onBeforeSend`/启前失败结算，仅在 `onStarted` 写确认或终帧后落账（且仅记录完整未截断答卷）。
5. **生产零后门、窄权限放行、`worktrees` 物理隔离与诚实 Wire 用量红线**：
   - `agy-acp` 固定执行 `agy acp --process-per-session --include-default-customizations=false --disable-telemetry --gemini-dir <dir>`（不传 `--sandbox`），经 `buildWorkerEnv` 清洗宿主变量；Windows `.cmd`/`.bat` 经 `cmd.exe /d /s /c` 安全拉起，POSIX `detached: true`；生产代码严禁植入测试后门。
   - `session/request_permission` 采用两级分流与双阈值熔断（`packages/drivers/src/acp-permission.ts`）：① 窄放行仅限 `reqSessionId === sessionState.sessionId`、已注入 `ovsr-peer` MCP、存在 `allow_once`、非危险 `toolCall.kind`（拒绝 `edit`/`delete`/`move`/`execute`）且精确命中真实 AGY `call_mcp_tool` 嵌套载荷（`ServerName: 'ovsr-peer', ToolName: 'ask_peer', Arguments`，若附 `args` 必深度一致）或直连 `ovsr-peer/ask_peer` 精确形态（拒绝空白填充及孤立 `args`，借私域有界 `toolCallMetaById` 补全仅带 `toolCallId` 报文）；② 在途且无锁存首因、存在 `kind === 'reject_once'` 且同步原子双计数未超限（默认连续允许 `5` 次/第 `6` 次熔断 + 累计允许 `15` 次/第 `16` 次熔断，仅在通过 `sessionId` 与 `promptAcceptingUpdates` 门禁的真实进展事件清零连续计数且永不清零累计计数）时，仅局部回 `selected(reject_once)` 记告警而不杀进程；③ 启前、缺 `reject_once` 或超限时立即建唯一单调停止截止并回 `cancelled` + 锁存 `blocked/interaction_unavailable` 触发强停（文案区分连续/累计上限）。
   - 公共 ACP（`packages/drivers/src/acp-session.ts#applyObservedConfigUpdate`）区分会话打开完整快照与运行期 `configOptions` 按 `id` 局部合并（更新同名项、保留缺省 `category`/`options` 元数据与未提及旧项，并同步刷新 `observed`）；`hermes-acp` 只读任务（含缺省 `access` 下的 `consult`）严禁借显式非 `'ask'` `mode` 绕过 `edit_approval_policy="ask"` 降级守卫，违规直接 `preStartBlocked` 阻断，未观测到该配置项时记录去重告警 `readonly_policy_unverified`；`source-context.ts` 对 `access === 'read'` 幂等注入 `[只读任务边界]` 提示（单发与多成员双入口透传实际 `access`）；`codex-gpt` 经共享 `classifyCodexRequestScope` 对错 `threadId`/错 `turnId` 服务端请求统一回 `-32602`，对当前轮及无作用域交互请求（含 `turnId` 确认前按序缓冲与同步 `onResponse` 锁存、仅真实非交互进展清零且熔断后不复位、静默探活竞速唤醒）达上限（默认 8 次）且已投递无终帧时落 `unknown/interaction_unavailable` 保留占位与原始诊断。
   - 临时工作树与持久会话目录锚定 `RuntimeLayout.worktreesDir` 并以 `realpathSafe` 校验归属拒绝符号链接/Junction；`direct` 交付 `ReviewBasis: live`，`reuse` 纯只读双向核验禁建树/改树；AGY Wire 用量零文件读取、缺项省略不伪造 `0`；Sidecar 唯一经 `prepareCaseContext` + `wrapSourceContextSections` 装配提示词。

## 权威代码与测试锚点

### 协议契约、三态策略与 `workers.json` v2（`@ovsr/protocol` / `@ovsr/platform`）
- 驱动与能力基线：`packages/protocol/src/drivers.ts#CANONICAL_DRIVER_IDS`、`packages/protocol/src/drivers.ts#STATIC_DRIVER_CAPABILITIES`、`packages/protocol/src/drivers.ts#narrowDriverCapabilitiesWithWarnings`、`packages/protocol/src/drivers.ts#narrowDriverCapabilities`、`packages/protocol/src/drivers.ts#checkDriverCapabilityRequirements`、`packages/protocol/src/ports.ts#DriverStartContextPort`、`packages/protocol/src/intent.ts#normalizeSingleDispatch`、`packages/protocol/src/intent.ts#normalizeValidatedEntryPaths`
- Codex 三态与历史兼容：`packages/protocol/src/codex-policy.ts#resolveCodexEphemeralPolicy`、`packages/protocol/src/legacy-compat.ts#normalizeLegacySingleBinding`、`packages/protocol/src/legacy-compat.ts#isLegacyCompatibleCanonicalIntent`
- Workers v2 与冻结快照：`packages/protocol/src/workers-config.ts#parseWorkersConfig`、`packages/protocol/src/workers-config.ts#recommendWorkerAlternatives`、`packages/protocol/src/workers-config.ts#buildWorkerExecutionSnapshot`、`packages/protocol/src/workers-config-schema.ts#BUILTIN_SLOT_DEFAULTS`
- 可执行与 Hermes/Codex 底座：`packages/platform/src/executable.ts#resolveExecutable`、`packages/platform/src/codex-exe.ts#resolveCodexExecutable`、`packages/platform/src/hermes-exe.ts#probeHermesCli`、`packages/platform/src/hermes-exe.ts#resolveHermesMemoryKey`、`packages/platform/src/hermes-exe.ts#buildHermesWorkerEnv`

### 驱动注册表、`./probe`、公共 ACP 与三平级真实驱动（`@ovsr/drivers`）
- 注册表与探活：`packages/drivers/src/registry.ts#DriverRegistry`、`packages/drivers/src/registry.ts#createDefaultDriverRegistry`、`packages/drivers/src/registry.ts#intersectCapabilities`、`packages/drivers/src/probe.ts#probeDriver`、`packages/drivers/src/probe.ts#createDriverDoctorProbe`
- 公共 ACP 底座：`packages/drivers/src/acp-transport.ts#AcpTransport`、`packages/drivers/src/acp-session.ts#openAcpSession`、`packages/drivers/src/acp-session.ts#applyObservedConfigUpdate`、`packages/drivers/src/acp-lifecycle.ts#startAcpLifecycle`、`packages/drivers/src/acp-lifecycle-helpers.ts#arbitrateAcpOutcome`、`packages/drivers/src/acp-permission.ts#matchNarrowPermissionApproval`、`packages/drivers/src/acp-permission.ts#evaluateAcpPermissionRequest`、`packages/drivers/src/acp-permission.ts#shouldResetAcpPermissionDenials`、`packages/drivers/src/acp-permission.ts#upsertToolCallMeta`、`packages/drivers/src/acp-stop-budget.ts#computePhase1SliceBudgets`、`packages/drivers/src/acp-stop-budget.ts#runPhase1GracefulStop`、`packages/drivers/src/acp-stop-budget.ts#createStdoutEofConvergenceGuard`
- `agy-acp` 驱动：`packages/drivers/src/agy-acp.ts#createAgyAcpDriver`、`packages/drivers/src/agy-acp.ts#spawnAgyProcess`、`packages/drivers/src/agy-acp-images.ts#validateAndLoadAgyImages`、`packages/drivers/src/agy-acp-usage.ts#AgyWireUsageTracker`
- `codex-gpt` 驱动：`packages/drivers/src/codex-gpt.ts#createCodexGptDriver`、`packages/drivers/src/codex-gpt.ts#reconcileCodexRun`、`packages/drivers/src/codex-gpt-session.ts#startCodexGptSession`、`packages/drivers/src/codex-gpt-connection.ts#listAllDesktopProjects`、`packages/drivers/src/codex-gpt-connection.ts#raceCodexProbeWithWake`、`packages/drivers/src/codex-gpt-protocol.ts#matchDesktopProject`、`packages/drivers/src/codex-gpt-protocol.ts#classifyCodexRequestScope`、`packages/drivers/src/codex-gpt-protocol.ts#classifyCodexNotificationActivity`、`packages/drivers/src/codex-gpt-protocol.ts#buildCodexInteractionLimitOutcome`
- `hermes-acp` 驱动：`packages/drivers/src/hermes-acp.ts#createHermesAcpDriver`、`packages/drivers/src/hermes-acp-helpers.ts#detectHermesGatewayEvidence`、`packages/drivers/src/hermes-acp-helpers.ts#isHermesReadonlyTask`、`packages/drivers/src/hermes-acp-helpers.ts#negotiateHermesSessionConfig`、`packages/drivers/src/hermes-acp-helpers.ts#assertHermesReadonlyPolicyBeforePrompt`

### Worktrees、统一 `source-context`、热读与会话规划（`@ovsr/drivers` / `@ovsr/sidecar` / `@ovsr/store`）
- Worktrees 与评审依据：`packages/drivers/src/worktrees.ts#createWorktreeManager`、`packages/drivers/src/worktree-git-exec.ts#execGitManaged`、`packages/drivers/src/worktree-diff-parse.ts#filterUnifiedDiffByScope`、`packages/drivers/src/worktree-review-basis.ts#buildFrozenReviewBasis`、`packages/drivers/src/worktree-review-basis.ts#compareFrozenDeliveries`
- 唯一上下文装配：`packages/drivers/src/source-context.ts#prepareCaseContext`、`packages/drivers/src/source-context.ts#resolveUnifiedContext`、`packages/drivers/src/source-context.ts#wrapSourceContextSections`、`packages/drivers/src/source-context.ts#injectReadonlyTaskBoundary`、`packages/drivers/src/source-context-helpers.ts#loadFrozenChangesSections`、`packages/drivers/src/driver-source-context.ts#resolveDriverSourceContext`、`packages/drivers/src/driver-source-context.ts#assembleDriverPromptAndDeliveryMeta`、`packages/platform/src/linked-worktree.ts#inspectLinkedWorktreePointersSync`
- 热读与会话规划：`packages/sidecar/src/workers.ts#WorkersConfigLoader`、`packages/sidecar/src/workers.ts#computeAvailableWorkerAlternatives`、`packages/sidecar/src/workers.ts#assertDirectAdapterCapabilitiesAndThrow`、`packages/sidecar/src/workers.ts#resolveWorkerAndBuildSnapshot`、`packages/sidecar/src/session-reuse.ts#planMemberSessionReuse`、`packages/sidecar/src/session-reuse.ts#collectResumeDeltaChain`、`packages/sidecar/src/session-reuse-helpers.ts#checkSalonBlindRunUnlock`、`packages/sidecar/src/session-reuse-helpers.ts#extractGatherSelectedRunIds`、`packages/sidecar/src/session-wiring.ts#computeHermesReservationMemoryKey`、`packages/sidecar/src/agy-session-cleanup.ts#cleanupClosedCaseAgySessionDirs`
- Sidecar/Store/MCP 贯通：`packages/sidecar/src/entry.ts#startSidecar`、`packages/sidecar/src/service-query.ts#handleFullQueryView`、`packages/sidecar/src/dispatch-context.ts#prepareSingleDispatchPromptContext`、`packages/store/src/session-keys.ts#normalizeSessionResourceKey`、`packages/store/src/writes-start-run.ts#updateRunBindingTx`、`packages/mcp/src/validation.ts#validateDispatchInput`

### 分层验证套件（`tests/`）
- 驱动与策略单测：`tests/unit/protocol/w4a-codex-workers-policy.test.ts`、`tests/unit/platform/probe-timeout-and-priority.test.ts`、`tests/unit/drivers/registry-and-usage.test.ts`、`tests/unit/drivers/acp-core-and-images.test.ts`、`tests/unit/drivers/source-context.test.ts`、`tests/unit/drivers/debt-audit-regressions.test.ts`、`tests/unit/drivers/acp-rework2-regressions.test.ts`、`tests/unit/drivers/acp-rework3-regressions.test.ts`、`tests/unit/drivers/w2a-r4-regressions.test.ts`、`tests/unit/drivers/wave2-3-acp-hardening.test.ts`、`tests/unit/drivers/wave3-acp-stop-and-arbitration.test.ts`
- Wave 2 集成与系统：`tests/integration/w2a-agy-acp.test.ts`、`tests/integration/w2a-worktrees.test.ts`、`tests/integration/gate2-sidecar-drivers.test.ts`、`tests/integration/gate2-rework-regressions.test.ts`、`tests/integration/wave2-3-drivers-hardening.test.ts`、`tests/system/gate2-bundle-acp.test.ts`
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
| `codex-gpt` 会话 | stdio JSON-RPC `initialize` → `project/list`（兼容 `data`/`projects`/`items` 与 `roots[]`/`root`，worktree 以 `sourceCheckoutRoot` 匹配，路径精确/最长祖先优先于 `fallbackProjectName`）→ `thread/start`/`thread/resume` → 仅新建持久线程 `thread/name/set` → `turn/start`；断线允许单次只读 `thread/read` 补读 | 续聊前 `thread/read` 遇外部活跃或新轮落 `blocked/external_thread_activity` 退预算禁新开线程；`stop: 'external'` 不伪造取消；错 `threadId`/错 `turnId` 请求经 `classifyCodexRequestScope` 回 `-32602`，同轮与无作用域连续交互拒收熔断（含 `turnId` 同步 `onResponse` 锁存前按序缓冲、仅真实非交互进展清零且熔断后不复位、静默探活竞速唤醒）在已投递无终帧时严守 `unknown/interaction_unavailable` 留锁 |
| Codex `ephemeral` 三态 | 严格区分省略 / `true` / `false`；新建 `single` 或非盲 `consult` 同省 `ephemeral`+`threadId` 固化 `codexDefaultEphemeral: true` | 非 Codex 单发显式 `ephemeral`（含 `false`）报 `driver_param_unsupported`；`salon_blind` 正常首轮持久 seed（被后续临时重跑替代后禁解锁复用）、显式重试/原 Q 补跑强制临时；生效临时轮固化 `input.ephemeral: true` |
| 离线只读 `reconcile` | `service-query.ts#handleFullQueryView` → `reconcileCodexRun`；按 `runId` 单飞 `15s`；输出终态与 `<= 4 KiB`（`4096 B`）摘要 | 仅持久且已绑定 `threadId` 的 Codex Run 可调（临时轮仍拒收，盲审不再额外加外部锁）；纯只读不写状态不自动 `release` |
| 外部 `threadId` 投影 | `queries.ts` / `queries-views.ts` / `legacy-payloads.ts` + `legacy-compat.ts#normalizeLegacySingleBinding` | 仅 Codex、非临时且 `binding.threadId` 非空时裁剪返回（生效临时轮同步剥离 `binding.threadId`、`input.threadId` 与 `codex-thread:` `input.sessionKey`）；旧持久 `single` 读边界剥离历史误标 `sessionMode:'ephemeral'` |
| `hermes-acp` 与 `memoryKey` | 复用公共 ACP；继承 `HERMES_HOME` + `buildHermesWorkerEnv` 隔离变量；4 域 `memoryKey`（`run`/`case`/`project`/`worker`，默认 `case`）；只读任务未观测到 `edit_approval_policy` 记去重 `readonly_policy_unverified` 告警 | 缺 CLI 诚实报 `executable_not_found`；独立盲审强制 `run` 域不继承旧键；`memoryKey` 参与 Store `memory_key` 互斥（`BUSY/memory_busy`）；检出 Gateway 活动阻断 |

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
| 规划器与 6 字段指纹 | `planMemberSessionReuse` / `buildSessionFingerprint` / `fingerprintsEqual` | `{adapter, model, thoughtLevel, mode, access, cwdFolded}`（`mode` 缺省 `auto`；双方均为 `codex-gpt` 时忽略 `mode` 差异兼容历史持久指纹，`agy-acp` 保留原 `mode` 校验）；`agy-acp`/`codex-gpt` 自动复用，`hermes-acp` 返 `adapter_not_enabled`，`single` 永不自动复用；仅考察同成员最新持久 Run |
| 复用意图与阻断边界 | `planMemberSessionReuse` / `checkSalonBlindRunUnlock` | 任一活跃或未释放 `unknown` 报 `BUSY`；Codex resume 须 `completed && releasedAt!==null`、有 `threadId` 与 `turnId`、目标与指纹一致；`salon_blind` 需齐卷 broadcast 解锁且校验该 seed `runId` 确为广播选中项（已被临时重跑替代者禁解锁复用）；已释放 `unknown` 为 `prior_unknown` 禁越过复用 |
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
| 答卷与来源预算 | 单答卷 `16_384 B`、总答卷 `24_576` UTF-16（保代理对）；ACP default `6_144 B` / GPT default `12_288 B`；`changes` 清单 `256 KiB` / diff `16_384 B` / 新增 8×`3_072 B`（总 `12_288` 字符） | 先屏蔽 `hidden`/`blindPending`/`masked`；`changes` 仅接受 `worktree` 来源，双向核验清单与 diff 文件段及 `added/` 物理锚定，严禁暴露作者报告 |
| MCP/Store 透传 | `cases.config_json` 存 `entryPaths`/`imagePaths`/`scope`/`codexDefaultEphemeral`；`runs.input_json` 存完整入参；`runs.execution_json` 存冻结 `snapshotVersion: 1`；`runs.result_json` 留存 `usageSummary`/`config`/`toolEvents`/`reviewBasis` | `sourceMode: 'changes'` 必配 `sourceRunId`；`workspace.mode: 'reuse'` 必配 `workspaceId`；`isolation` 与 `workspace.mode` 冲突即报 `INVALID_INPUT`；原始 `reportText` 绝不写库 |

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
| 历史样本 A：旧 `waiting` 无 `ExitFact` + 已/未释放混合 `unknown` + 缺 `protocolVersion` 按 v0 | `packages/protocol/src/legacy-compat.ts#normalizeLegacyWaitingExit` | `tests/integration/gate4-legacy-compat.test.ts` |
| 历史样本 B：旧 `review_completed`（全员显式 approve → `converged/review_approved`；删 replies / 混隐式 / 旧 `verdict` → `needs_ruling/review_unverified`） | `packages/protocol/src/legacy-compat.ts#normalizeLegacyProtocolReason` | `tests/integration/gate4-legacy-compat.test.ts` |
| 历史样本 C：缺 `ephemeralTriState` 旧 start 控制帖（省略与 `ephemeral:false` 幂等重放；改 `ephemeral:true` 或目录报 `REQUEST_CONFLICT`） | `packages/protocol/src/legacy-compat.ts#isLegacyCompatibleCanonicalIntent` | `tests/integration/gate4-legacy-compat.test.ts` |
| 历史样本 D：旧持久 Codex `single` 剥离误标保留 `threadId`/`reconcile`、旧非盲 `consult` 续链写 `resumedFromRunId`、磁盘 v1 `workers.json` 内存归一化零回写 | `packages/protocol/src/legacy-compat.ts#normalizeLegacySingleBinding`、`packages/protocol/src/workers-config.ts#parseWorkersConfig` | `tests/integration/gate4-legacy-compat.test.ts` |

## 变更决策与待偿债务

### 已定架构决策
- **三平级驱动零后门默认装配**：`packages/sidecar/src/entry.ts#startSidecar` 与 `createDefaultDriverRegistry({ includeAdapters: true })` 直接装配生产态 `agy-acp` / `codex-gpt` / `hermes-acp`；离线测试仅通过临时 `PATH` 或构造注入可控假子进程验证，生产代码零测试后门。
- **Sidecar 上下文与 Worktree 编排独立拆分**：`packages/sidecar/src/dispatch-context.ts` 统一承载 `resolveSourceRunFromStore`、`prepareSingleDispatchPromptContext`、`dispatchSingleByWorkspaceMode` 与 `finalizeRunDeliveryArtifacts`，保持生产唯一上下文入口且严守 800 行单文件上限。
- **Worktree 建树失败回滚与 `reuse` 异步复核**：显式 `worktree` 建树后若入账事务失败或触发排空，立即回滚清理新建工作树；`reuse` 模式在 `CaseEngine` 异步执行只读 `attachExistingWorktree` 后立即复核 Case `running` 与 `segment`。
- **单飞热读与冻结快照分离**：`WorkersConfigLoader` 按需异步单飞热读 `workers.json` 并将生效配置冻结为 `snapshotVersion: 1` 写入 `runs.execution_json`，兼顾热改即生效与历史 Run 不可变性；单槽/坏预设/坏优先级局部隔离告警，不拖垮全局可用槽位。
- **共享规划器与双端写后记账防御**：会话归属规划与连续链 `delta` 统一收口于 `session-reuse.ts` + `session-wiring.ts`，Store 在预留事务内同步核验显式键、绑定线程、`pendingThreadId` 与 `memory_key`；`onBound`/`onBeforeSend`/启前失败纵深剥离 `delivered*`，仅 `onStarted` 落账。
- **历史兼容严守读边界**：旧持久 `single` 剥离误标 `sessionMode:'ephemeral'`、缺 `ephemeralTriState` 控制帖跨端幂等、旧 `waiting`/`review_completed` 保守投影全部收拢在 `packages/protocol/src/legacy-compat.ts`（`<= 80` 行），写路径始终输出最新规范结构。
- **能力收窄与候选资格单一真相源（v5 收尾）**：将静态 × 实探能力求交集（`narrowDriverCapabilitiesWithWarnings` / `narrowDriverCapabilities`）与 6 项需求校验（`checkDriverCapabilityRequirements`）下沉至 `@ovsr/protocol/drivers.ts`，由 `recommendWorkerAlternatives` 与 `DriverRegistry#intersectCapabilities` 共同复用；Sidecar `computeAvailableWorkerAlternatives` 与 `assertDirectAdapterCapabilitiesAndThrow` 统一静态预剪枝、调用级原始 `probeCache` 复用与 `driverPriority` 稳定排序，消除 `candidates` 与 `alternatives` 口径漂移与冗余探活。
- **ACP 权限/停机模块抽离、送达缺终帧留锁与 `isGitStopConfirmed` 维持现状（运行时加固）**：经隔离实机探针实证 `hermes-agent 1.1.1` 与 `Antigravity ACP Server 1.6.1` 在 `selected(reject_once)` 下均不落盘并可正常恢复 `end_turn` 后，抽离 `packages/drivers/src/acp-permission.ts`（含 AGY `call_mcp_tool` 嵌套载荷校验、私域有界 `toolCallMetaById` 与同步原子限流 `reject_once` 分流）与 `packages/drivers/src/acp-stop-budget.ts`（唯一单调 `stopDeadline`、阶段 1 切片预留、`deliveryUnconfirmed` 提前 `endStdin`、`stdoutEofSeen` 收敛守卫）；`arbitrateAcpOutcome` 确立 `未停稳风险 > Gateway 未静默 > 送达无正常 RPC 响应缺终帧 unknown/missing_terminal_frame > 受控常规终态` 优先级并全路径透出 `originalStatus`/`originalReason`；`packages/drivers/src/worktree-git-exec.ts#isGitStopConfirmed` 经评审确认维持现状（仅用于 Git 短辅助命令超时诊断，恒返 `ok: false` 且不解锁主 Run）。
- **静态能力表、`entryPaths` 单源化与三驱动 `source-context` 前置装配收口（`v5.1.0` 后维护治理）**：将 `STATIC_DRIVER_CAPABILITIES` 与 `CANONICAL_DRIVER_IDS` 下沉至 `packages/protocol/src/drivers.ts` 单一真相源（UI 经 `@ovsr/protocol/ui` 只读消费）；`packages/drivers/src/source-context-helpers.ts#normalizeEntryPaths` 委托 `packages/protocol/src/intent.ts#normalizeValidatedEntryPaths` 消除重复校验；抽离 `packages/drivers/src/driver-source-context.ts` 统一三驱动 `sourceRunId` 强解析、worktree 宿主坐标回溯、`createImmediateBlockedHandle` 与 prompt/待投递元数据装配，同时按合法差异契约表保留各驱动独立的检出坐标推导、可执行探测回退、目录准备顺序与 `onStarted` 记账边界；`packages/drivers/src/worktrees.ts` 与 `packages/store/src/board-projection.ts` 共同复用 `packages/platform/src/linked-worktree.ts#inspectLinkedWorktreePointersSync` 纯同步五步指针核验。
- **本案工作树只读隔离、绑定拒绝不回写与 `codex-gpt` 全窗口 `deadlineAt`（Tier 2 · `plan-worker-communication`）**：`packages/store/src/writes-case-multi.ts` 与 `writes-start-run.ts` 持久化 `workspaceMode`，由 `packages/sidecar/src/case-launch-context.ts#shouldIsolateReadOnlyFromWorktree` / `#resolveStoredRunLaunchWorkspace` 将本案作者工作树（`review_loop` / 本案 `workspaceMode='worktree'` 含单发恢复及旧版 `control(start)` `canonicalIntent` 兜底 / 写席拉起的答疑）下的只读成员隔离回 `sourceCheckoutRoot + caseCwdRel`（保留显式只读 `workspace.mode='reuse'` 含带 `scope` 检查现场与 `ReviewBasis: frozen` 注入），`packages/sidecar/src/dispatch-context.ts#finalizeRunDeliveryArtifacts` 对已隔离只读 worktree Run 返回 `reviewBasis: null` 且照常写入 `report.md`；`packages/drivers/src/codex-gpt-session.ts#startCodexGptSession` 在 `onBound`/`onBeforeSend` 拒绝新绑定时清除未获接受的 `threadId` 防止失败结算回写，并通过 `packages/sidecar/src/driver-start-context.ts#buildDriverStartContext` 接收外部 `context.deadlineAt` 覆盖启动后握手重算、逐页裁剪 `project/list`、建/续线程、发前 `thread/read`、`turn/start` 确权、运行期、静默探活与终稿 `thread/read` 全窗口（发送前受外部期限触发的 RPC 超时统一归一为 `blocked/deadline_exceeded` + `preStartBlocked: true`，不把运行期 `hardTimeoutMs` 提前扣在进程启动阶段；回归锚点：`tests/integration/worker-comm-codex-deadline.test.ts`）。
- **GPT `default` 变更清单、Codex 忙态/终稿预拆与 `agy-acp` 启前阻断（Tier 2 · `plan-p0-settle-high-roi`）**：`packages/sidecar/src/dispatch-context.ts#resolveSourceRunFromStore` 向 `SourceRunRecordLike` 透传 `detail.access`，`packages/drivers/src/source-context-helpers.ts#loadFrozenManifestForGptDefault` 以单次锚定有界读（`<= 256 KiB` + `scopeGaps` 元素与 `diffTruncated` 布尔校验）与共享 `formatFrozenManifestSection` 替换原无界 `inspectFrozenArchiveGapsForGptDefault`，在 GPT `default` 存在 `report.md` 时附带 `[变更清单]` 并仅对 worktree 写轮报告缺失/损坏清单 gap（direct 与 worktree 只读重挂零误报）；从 `packages/drivers/src/codex-gpt-protocol.ts` 内聚拆出零环叶子模块 `packages/drivers/src/codex-gpt-turn-readback.ts`（原文件 re-export 保持导出稳定），`isCodexThreadBusy` 补齐 `thread.status.type === 'active'` 及顶层/嵌套 `activeWriter` 识别，`codex-gpt-session.ts` 在 `thread/resume` 后与 `onBound`/`assertCurrent` 异步等待后、`thread/settings/update` 前零新增 RPC 复核忙态，`mergeCodexAgentItem`/`collectCodexFinalReport` 拒绝空覆写与终稿阶段降级并采用同阶段最新快照（非长度优先）；`packages/drivers/src/agy-acp.ts` 在无 `buildSpawnSpec` 且缺可执行文件时于建目录前直接返回 `blocked/executable_not_found` + `preStartBlocked: true`，并从 `baseBinding` 移除早期 `sessionKey` 改由 `buildAcpSessionBinding` 与 `acpSessionId` 成对写入（回归锚点：`tests/unit/drivers/source-context.test.ts`、`tests/unit/drivers/debt-audit-regressions.test.ts`、`tests/integration/w4a-codex-gpt.test.ts`、`tests/integration/w2a-agy-acp.test.ts`）。
- **ACP 终帧同步锁存与 Codex 严格完成态边界/写报告失败释放占位（Tier 2 · `plan-settle-and-board-clarity`）**：`packages/drivers/src/acp-transport.ts` 为目标 RPC 增加同步 `onResponse` 钩子，在 `#processLine` 匹配到 `session/prompt` 成功响应时早于 Promise 微任务及同 stdout chunk 后续行同步触发 `packages/drivers/src/acp-lifecycle.ts#latchPromptSuccessSync`，立即锁存 `endTurnLatched` 并冻结正文/工具更新；抽离 `packages/drivers/src/acp-lifecycle-helpers.ts#dispatchAcpServerRequest` 在权限求值前判锁存，终帧已锁存后的晚到权限仅走有界取消回复（预算耗尽按 `acp-stop-budget.ts` 允许跳过），绝不返回 `allow_once` 且不覆写 `blockedReason`/`firstStopCause`，同时严格保留回合进行中 fail-closed 权限与 `onStarted` 异常 `start_record_failed`；抽离零环模块 `packages/drivers/src/codex-gpt-outcome.ts`（原 `packages/drivers/src/codex-gpt-connection.ts` re-export 兼容），`codex-gpt-turn-readback.ts` 与 `codex-gpt-connection.ts#parseCodexTurnCompletedNotification` 缺失或空白远端状态均保守返回 `unknown` 不凭正文推断 `completed`，仅规范化后的 `completed` 允许进入报告写盘路径；确认远端完成后本地写 `report.md` 失败返回 `status: 'failed', reason: 'artifact_write_failed'`（`result` 附 `originalStatus: 'completed'`、`originalReason: 'completed'`），由 `finalizeCodexSessionOutcome` 核验主进程与回读进程双双停稳后释放运行级占位，任一未停稳仍降级 `unknown`（回归锚点：`tests/unit/drivers/wave3-acp-stop-and-arbitration.test.ts`、`tests/unit/drivers/debt-audit-regressions.test.ts`、`tests/unit/drivers/codex-gpt-outcome.test.ts`、`tests/integration/w4a-codex-gpt.test.ts`）。

- **驱动 P1 守卫收口与 `salon_blind` seed 广播核验（Tier 2 · `plan-blind-review-lighten-and-driver-guards`）**：① `packages/drivers/src/acp-session.ts` 区分会话打开完整快照与运行期 `configOptions` 按 `id` 合并（同步 `onResponse` 防同 chunk 覆盖、保留省略的 `category`/`options` 元数据并据合并项更新 `observed`，删除 `hermes-acp-helpers.ts` 重复合并）；② `packages/drivers/src/acp-permission.ts` 升级为连续 5 次（第 6 次熔断）+ 累计 15 次（第 16 次熔断）双阈值，并经 `shouldResetAcpPermissionDenials`（在 `acp-lifecycle.ts` 通过 `expectedSid !== null && notifSessionId === expectedSid` 与 `promptAcceptingUpdates` 门禁后仅对非空白文本或 `tool_call_update(completed)` 归零连续计数）；③ `packages/drivers/src/codex-gpt-protocol.ts#classifyCodexRequestScope` 由 `codex-gpt-connection.ts` 与 `codex-gpt-session.ts` 共享，错 `turnId` 回 `-32602`、无作用域交互请求统一计入熔断（`turn/start` 经同步 `onResponse` 锁存 `turnId` 且熔断后不再清零计数）；④ `hermes-acp-helpers.ts` 补充去重告警 `readonly_policy_unverified`，`source-context.ts` 微调 `[只读任务边界]` 强调原生只读工具，Sidecar 单发/多成员双入口显式透传 `access`；⑤ 拆出 `packages/sidecar/src/session-reuse-helpers.ts#checkSalonBlindRunUnlock` 在保留 `salon_blind` 正常首轮持久 seed 的同时阻断已被临时重跑替代的旧 seed 解锁；⑥ `reconcileCodexRun` 与外部 `threadId` 移除盲审硬锁并独立加固生效临时轮 `input.threadId` 脱敏（新增共享测试夹具 `tests/support/in-process-child.ts`、`tests/support/mock-acp-child.ts`）。

### 待偿债务（随后续波次清偿）
- 当前无活跃待偿债务；Wave 2/3 记录的「`codex-gpt`/`hermes-acp` 真实驱动与共享会话归属规划器」及「多代理协作跨轮 `delta` 去重与盲审可见性联动」两项债务已随 Wave 4 全部清偿。
