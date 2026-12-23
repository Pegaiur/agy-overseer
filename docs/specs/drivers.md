# drivers — 驱动注册表、公共 ACP、`agy-acp`、`worktrees` 与统一 `source-context` 契约

> 覆盖域：`DriverRegistry` 三平级静态/探测能力交集、公共 ACP 传输/会话/生命周期、`agy-acp` 驱动（图片校验、原生 Wire `usageSummary`、持久目录归属）、`worktrees`（建树、原树只读重挂、`scope` 裁剪与 `ReviewBasis` 三态）、唯一 `source-context`（贯通 `entryPaths` 与实际投递后记账）及驱动探活 `./probe`。

## 边界红线

1. **三平级驱动严禁静默降档红线**：
   - `agy-acp`、`codex-gpt`、`hermes-acp` 三驱动平级管理；有效能力由静态声明与探测结果求交集（布尔能力只收窄不放宽，`stop` 冲突取 `null`，`memoryIsolation` 冲突取 `none` 且同步清零 `defaultMemoryScope`）。
   - 请求能力不满足时返回 `capability_unsupported`、`unsatisfied`、`warnings` 及推荐 `candidates`（仅供报错提示），**严禁自动替换其他驱动**。
2. **`session/resume` 严禁降级 `session/new` 与 `preStartBlocked` 退预算红线**：
   - 存在 `resumeSessionId` 或 `sessionId` 时只允许调用 `session/resume`；RPC 失败或返回不匹配 ID 一律落 `blocked/resume_failed`，**同一 Run 绝不退回 `session/new`**。
   - 仅当命中 `PRE_START_BLOCKED_REASONS`（`interaction_unavailable`/`image_unsupported`/`invalid_image`/`start_record_failed`/`resume_failed`）且 `promptWriteState === 'not_called'`、停稳干净时附 `preStartBlocked: true`。
   - 结算退还 `remaining_runs` 时严禁改写 `send_state`、严禁同步新派生排他键（`session_key`/`memory_key`）、严禁写入 `delivered*` 元数据。
3. **实际投递后记账与零早写泄漏红线**：
   - `deliveredReplyPostIds`、`deliveredSourceRunId`、`deliveredSourceMode`、`deliveredEntryPaths` 仅保留为待投递候选，**严禁进入 `onBound`（`updateRunBinding`）、`onBeforeSend`（`markBeforeSend`）、启前失败或未确认投递的结算补丁**。
   - 仅在 `session/prompt` 写确认或真实终帧到达后的 `onStarted`（`markStarted`）原子落账，并成对回显 `sessionKey` + `acpSessionId` 防止锁键被 ACP 会话 ID 覆写。
4. **生产路径零测试后门与权限窄放行红线**：
   - `agy-acp` 固定执行 `agy acp --process-per-session --include-default-customizations=false --disable-telemetry --gemini-dir <dir>`（不传 `--sandbox`），经 `buildWorkerEnv` 清洗宿主变量并注入 `AGY_OVERSEER_WORKER_ROLE=acp`。
   - Windows `.cmd`/`.bat` 经 `cmd.exe /d /s /c` 与 `windowsVerbatimArguments` 安全拉起（兼容 `taskkill /T /F`）；POSIX 以 `detached: true` 建立独立进程组；严禁向生产代码植入测试后门。
   - `session/request_permission` 默认回 `cancelled` 并同步锁存 `interaction_unavailable`；仅有效注入 `ovsr-peer` MCP 服务、目标为 `ovsr-peer/ask_peer`、参数完全一致且存在 `allow_once` 选项时窄放行。
5. **Worktree 只读重挂与物理隔离红线**：
   - 临时工作树、临时及持久 Gemini 会话目录统一锚定 `RuntimeLayout.worktreesDir`（`next` 为 `%TEMP%\agy-overseer-next-worktrees`）；持久目录基于可信基目录校验物理归属，拒绝符号链接/Junction 跨 Case 或跨成员串用。
   - `direct` 模式严禁静默建树且交付 `ReviewBasis: live`（禁伪造 0/0/0）；`reuse` 经 `attachExistingWorktree` 纯只读校验（双向核验 `.git`/`gitdir`/`commondir`/反向 `gitdir`），**严禁新建树、严禁执行 `add/reset/clean`**，异步重挂完成后复核 Case `running` 与 `segment`。
6. **Wire `usageSummary` 诚实性与唯一 `source-context` 红线**：
   - Wire 用量仅消费本轮 `session/prompt.result.usage` 与 `usage_update._meta.antigravity.turnUsage`，零文件读取；真实 `0` 保留，缺失字段一律省略，严禁伪造 `0`。
   - Sidecar 生产路径唯一经 `@ovsr/drivers` 真实 `prepareCaseContext` + `wrapSourceContextSections` 装配提示词，将 `cases.config_json.entryPaths` 渲染进 `[必读契约与入口]`，严禁生产/测试分叉。

## 权威代码与测试锚点

### 协议契约与驱动注册表（`@ovsr/protocol` / `@ovsr/drivers`）
- 驱动类型与能力基线：`packages/protocol/src/drivers.ts#CANONICAL_DRIVER_IDS`、`packages/protocol/src/ports.ts#DriverStartContextPort`、`packages/protocol/src/intent.ts#normalizeSingleDispatch`
- 注册表与探活：`packages/drivers/src/registry.ts#DriverRegistry`、`packages/drivers/src/registry.ts#STATIC_DRIVER_CAPABILITIES`、`packages/drivers/src/registry.ts#intersectCapabilities`、`packages/drivers/src/probe.ts#probeDriver`、`packages/drivers/src/probe.ts#createDriverDoctorProbe`

### 公共 ACP 底座与 `agy-acp` 驱动
- 传输与会话：`packages/drivers/src/acp-transport.ts#AcpTransport`、`packages/drivers/src/acp-session.ts#initializeAcpSession`、`packages/drivers/src/acp-session.ts#openAcpSession`、`packages/drivers/src/acp-session.ts#applyAcpSessionConfig`
- 生命周期与终态仲裁：`packages/drivers/src/acp-lifecycle.ts#startAcpLifecycle`、`packages/drivers/src/acp-lifecycle-helpers.ts#arbitrateAcpOutcome`、`packages/drivers/src/acp-lifecycle-helpers.ts#matchNarrowPermissionApproval`
- AGY 驱动、图片与用量：`packages/drivers/src/agy-acp.ts#createAgyAcpDriver`、`packages/drivers/src/agy-acp.ts#spawnAgyProcess`、`packages/drivers/src/agy-acp-images.ts#validateAndLoadAgyImages`、`packages/drivers/src/agy-acp-usage.ts#AgyWireUsageTracker`

### Worktrees、统一 `source-context` 与 Sidecar/Store/MCP 接线
- Worktrees 与三态评审依据：`packages/drivers/src/worktrees.ts#createWorktreeManager`、`packages/drivers/src/worktree-diff-parse.ts#filterUnifiedDiffByScope`、`packages/drivers/src/worktree-review-basis.ts#buildFrozenReviewBasis`、`packages/drivers/src/worktree-review-basis.ts#compareFrozenDeliveries`
- 唯一上下文装配：`packages/drivers/src/source-context.ts#prepareCaseContext`、`packages/drivers/src/source-context.ts#resolveUnifiedContext`、`packages/drivers/src/source-context.ts#wrapSourceContextSections`、`packages/drivers/src/source-context-helpers.ts#loadFrozenChangesSections`
- Sidecar/Store/MCP 贯通：`packages/sidecar/src/entry.ts#startSidecar`、`packages/sidecar/src/dispatch-parse.ts#parseSingleDispatchPlan`、`packages/sidecar/src/dispatch-context.ts#prepareSingleDispatchPromptContext`、`packages/sidecar/src/dispatch-context.ts#dispatchSingleByWorkspaceMode`、`packages/sidecar/src/dispatch-context.ts#finalizeRunDeliveryArtifacts`、`packages/sidecar/src/dispatch-context.ts#resolveSourceRunFromStore`、`packages/store/src/writes-start-run.ts#updateRunBindingTx`、`packages/mcp/src/validation.ts#validateDispatchInput`

### 分层验证套件（`tests/`）
- 驱动单测：`tests/unit/drivers/registry-and-usage.test.ts`、`tests/unit/drivers/acp-core-and-images.test.ts`、`tests/unit/drivers/source-context.test.ts`、`tests/unit/drivers/acp-rework2-regressions.test.ts`、`tests/unit/drivers/acp-rework3-regressions.test.ts`、`tests/unit/drivers/w2a-r4-regressions.test.ts`
- 集成与系统测试：`tests/integration/w2a-agy-acp.test.ts`、`tests/integration/w2a-worktrees.test.ts`、`tests/integration/w2a-rework-regressions.test.ts`、`tests/integration/gate2-sidecar-drivers.test.ts`、`tests/integration/gate2-rework-regressions.test.ts`、`tests/system/gate2-bundle-acp.test.ts`

## 核心契约表

### 1. 三平级驱动静态能力基线表

| 驱动 ID | `role` | `stop` | `inlinePeer` | `resumeSession` | `supportsImages` | `supportsWorktree` | `memoryIsolation` | `defaultMemoryScope` |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `agy-acp` | `acp` | `process` | `true` | `true` | `true` | `true` | `none` | `null` |
| `codex-gpt` | `gpt` | `external` | `false` | `true` | `false` | `true` | `none` | `null` |
| `hermes-acp` | `hermes` | `protocol` | `true` | `true` | `false` | `true` | `session_rules` | `case` |

### 2. ACP 握手、图片附件、8s 停稳与原生 Wire 用量契约

| 阶段 / 维度 | 强制参数与上限 | 失败语义与不变量 |
| :--- | :--- | :--- |
| JSON-RPC 传输 | 逐行 NDJSON 2.0，递增数字 ID；普通 RPC 默认 `15_000ms`；`session/prompt` 超时为 `null`（交由 `1_800_000ms` 任务截止器） | `stdin.write() === false` 仅背压非失败；stdout EOF 立即拒控制 RPC、保留 prompt 待排空仲裁 |
| 会话打开与配置 | `initialize(protocolVersion:1, fs:false, terminal:false)` → `session/resume` 或 `session/new`（显式 `mcpServers`）→ `model → thought_level → mode` | `resume` 失败/错 ID 落 `blocked/resume_failed` 禁退 `new`；配置分离记录 `requested`/`observed` 禁伪造 |
| 图片附件 | 0–4 张 PNG/JPEG（魔数与声明 MIME 一致），单张 `<= 5 MiB`，总计 `<= 12 MiB`；`{ type: 'image', mimeType, data: rawBase64 }`（无 data URI） | 缺 `promptCapabilities.image === true` 报 `image_unsupported`；非法/超限报 `invalid_image`，均属 `preStartBlocked` |
| 8s 停稳与仲裁 | 单入口首因锁存、单调 8s 预算（4s 优雅 / 3s 强杀 / 1s 收尾），`session/cancel` + 有界 `session/close`（`<= 1s`） | `stdin_error` 与显式 `blockedReason` 优先；无阻断 `end_turn` 锁存护航；未停稳或强杀强制降 `unknown` 留锁 |
| Wire `usageSummary` | 6 累计字段 + `maxContextTokens` / `steps` / `cacheHitRate` / `firstStepCacheHitRate` / `cacheDropCount` | 零文件读取；终帧优先否则最后可信累计；缺项省略不伪造 `0`；存在未观测尾步时禁误报 `cacheDropCount: 0` |

### 3. 持久目录归属、`preStartBlocked` 与投递记账边界

| 维度 / 阶段 | 路径 / 方法锚点 | 强制语义与防泄漏边界 |
| :--- | :--- | :--- |
| 持久目录与锁键 | `<worktreesDir>/gemini-case-<caseId>-m<slot>`；锁键 `agy-dir:<caseId>:m<slot>` | 基于可信基目录 `realpathSafe` 核验归属并拒绝符号链接/Junction；续聊目录缺失必落 `resume_failed` 禁新建空目录 |
| 临时目录清理 | `<worktreesDir>/gemini-<runId>` | 仅在未启动或 `isStopEvidenceSettled === true` 后清理；停稳证据不足或清理失败保留并在 `result` 披露 |
| `onBound` | `StorePort.updateRunBinding`（`writes-start-run.ts#updateRunBindingTx`） | 仅写基础会话绑定（`geminiDir`/`keepSessionDir`/`sessionKey`），**绝不改写 `send_state`**、**绝不写 `delivered*`** |
| `onBeforeSend` | `StorePort.markBeforeSend`（`writes-start-run.ts#markBeforeSendTx`） | 置 `send_state` 为 `sending`/`bound`，纵深剥离 `delivered*` 防止未写确认早记账 |
| `onStarted` | `StorePort.markStarted({ binding })`（`writes-start-run.ts#markStartedTx`） | 仅在 `session/prompt` 写确认或真实终帧到达后落账 `delivered*` 与成对 `sessionKey` + `acpSessionId` |
| `preStartBlocked` | `writes-settle.ts#commitRunSettlementAndAdvanceTx` | 仅 `send_state === 'none'` 且非 `unknown` 时退还 `remaining_runs`；不改 `send_state`、不同步派生排他键、剥离 `delivered*` |

### 4. Worktrees、`scope` 裁剪与 `ReviewBasis` 三态契约

| 模式 / 态 | 目录与归档行为 | 精确契约与不变量 |
| :--- | :--- | :--- |
| `direct` | 不建工作树；仅冻结 `<runsDir>/<runId>/report.md` | 交付 `ReviewBasis: { kind: 'live', workspaceId, scope, note }`，严禁伪造 0/0/0 |
| `worktree` | 于 `layout.worktreesDir` 执行 `worktree add --detach <base>` 并入账 `workspaces(kind='worktree', base_commit)` | 终态经 `freezeDelivery` 原子写 `files.json`/`diff.patch`（`<= 4 MiB` UTF-8 截断）/`added/<rel>`（单文件 `<= 1 MiB`）/`report.md`/前后图片；入账失败回滚清理工作树 |
| `reuse` | 经 `attachExistingWorktree` 纯只读双向核验既有树（含 `.git` / `gitdir` / `commondir` / 反向 `gitdir`） | 严禁新建树、严禁 `add/reset/clean`；异步重挂完成后复核 Case `running` 与 `segment`；隔离树缺基线仲裁为 `unknown/missing_baseline_commit` |
| `scope` 裁剪 | 按 `cwdRel` 转 checkout 坐标，Windows 折叠大小写；`--literal-pathspecs --no-renames` + 二次 diff 段过滤 | 范围外仅在 `outOfScope` 披露路径；跨范围 rename/copy 丢弃补丁段并记入 `scopeGaps` |
| `ReviewBasis` | `live` / `frozen`（`filesPath`/`diffPath`/`hasChanges`/三类计数）/ `unavailable`（`reason`） | rework 对比顺序：三类路径数组 → diff 截断 → diff 逐字节 → 新增文件元数据/长度/逐字节，缺件或截断返 `unavailable` |

### 5. 统一 `source-context` 装配、预算与 MCP/Store 透传字段

| 维度 | 上限 / 顺序 / 持久化位置 | 强制不变量 |
| :--- | :--- | :--- |
| 段落顺序 | 协作元信息 → 增量提示 → 委托简报 → 参考路径 → `[必读契约与入口]` → 静态指南 → `delivery` → 已公开答卷 → 材料缺口 → 不完整提醒 | `entryPaths`（0–16 条相对路径，每项 1–512 字符）纯指针不读文件、不改 `scope`、不增 DB 列；未变 delta 省略 |
| 答卷与来源预算 | 单答卷 `16_384 B`、总答卷 `24_576` UTF-16（保代理对）；ACP default `6_144 B`、GPT default `12_288 B`；`changes` 清单 `256 KiB` / diff `16_384 B` / 新增 8 个 × `3_072 B`（总 `12_288` 字符） | 先屏蔽 `hidden`/`blindPending`/`masked`；`changes` 仅接受 `worktree` 来源，双向核验清单与 diff 文件段及 `added/` 物理锚定，严禁暴露作者报告 |
| MCP/Store 透传 | `cases.config_json` 存 `entryPaths`/`imagePaths`/`scope`；`runs.input_json` 存完整入参；`runs.result_json` 留存 `usageSummary`/`config`/`toolEvents`/`reviewBasis` | `sourceMode: 'changes'` 必配 `sourceRunId`；`workspace.mode: 'reuse'` 必配 `workspaceId`；`isolation` 与 `workspace.mode` 冲突即报 `INVALID_INPUT`；原始 `reportText` 绝不写库 |

### 6. 驱动探活 `./probe` 与 `agy-acp` 运行参数契约

| 接口 / 项 | 权威锚点 | 精确行为与错误口径 |
| :--- | :--- | :--- |
| `probeDriver` / `DriverRegistry.probe` | `packages/drivers/src/probe.ts#probeDriver`、`packages/drivers/src/registry.ts#DriverRegistry` | 统一归一化为 `{ id, available, reason, warnings, capabilities, exe? }`；异常一律转为 `available: false`；`agy-acp` 缺可执行文件返 `executable_not_found` |
| `createDriverDoctorProbe` | `packages/drivers/src/probe.ts#createDriverDoctorProbe` | 外部注入 `@ovsr/platform` 的 `runDoctor`，严格维持 7 包单向 DAG（`@ovsr/platform` 零反向依赖 `@ovsr/drivers`） |
| `resolveExecutable` | `packages/platform/src/executable.ts#resolveExecutable` | 支持透传 `baseEnv.PATH`；Windows 优先命中 `.cmd`/`.exe` 并跳过无扩展名 POSIX shim，防误拉不可执行脚本 |
| `buildAgyAcpArgs` / `spawnAgyProcess` | `packages/drivers/src/agy-acp.ts#buildAgyAcpArgs`、`packages/drivers/src/agy-acp.ts#spawnAgyProcess` | 固定 `acp --process-per-session --include-default-customizations=false --disable-telemetry --gemini-dir <dir>`；不传 `--sandbox` |
| `AgyWireUsageTracker` | `packages/drivers/src/agy-acp-usage.ts#AgyWireUsageTracker` | `cacheHitRate = cachedRead / (input + cachedRead)`（保留 4 位小数）；单调回退重置基准不计正向步骤；`cacheDropCount` 仅计可证实 `Δinput>0 && ΔcachedRead===0` |

### 7. Gate 2 必打穿接缝与验证锚点

| Gate 2 接缝 | 权威实现锚点 | 实证测试锚点 |
| :--- | :--- | :--- |
| 仓外零 `node_modules` 静包 + `PATH` 可控 ACP 单发全链路 | `packages/sidecar/src/entry.ts#startSidecar`、`packages/drivers/src/agy-acp.ts#createAgyAcpDriver` | `tests/system/gate2-bundle-acp.test.ts` |
| `entryPaths` 进提示、`imagePaths` 进图片块、Wire `usageSummary` 不伪造 0 与发送后记账 | `packages/sidecar/src/dispatch-context.ts#prepareSingleDispatchPromptContext`、`packages/store/src/writes-start-run.ts#updateRunBindingTx` | `tests/integration/gate2-sidecar-drivers.test.ts`、`tests/system/gate2-bundle-acp.test.ts` |
| `session/resume` 失败落 `blocked/resume_failed` + `preStartBlocked` 退预算禁降 `session/new` | `packages/drivers/src/acp-session.ts#openAcpSession`、`packages/store/src/writes-settle.ts#commitRunSettlementAndAdvanceTx` | `tests/integration/gate2-sidecar-drivers.test.ts`、`tests/system/gate2-bundle-acp.test.ts` |
| 真实 HTTP IPC 写后断线与超时计数精确为 `1`（`WRITE_UNCERTAIN`）+ `query(request)` 核实 | `packages/platform/src/ipc.ts#IpcClient`、`packages/mcp/src/entry.ts#createMcpServer` | `tests/integration/gate2-sidecar-drivers.test.ts` |
| 真实 ACP 子进程经 `overseer_stop` 触发 8s 停稳（优雅取消 + 强杀 `unknown` 留锁待 `release` + `endTurn` 锁存） | `packages/drivers/src/acp-lifecycle.ts#startAcpLifecycle`、`packages/sidecar/src/case-engine.ts#CaseEngine` | `tests/integration/gate2-sidecar-drivers.test.ts`、`tests/system/gate2-bundle-acp.test.ts` |
| 真实 Git 临时仓 `worktree` 建树、`scope`/`outOfScope`、`ReviewBasis=frozen` 与 `reuse` 原树重挂 | `packages/sidecar/src/dispatch-context.ts#dispatchSingleByWorkspaceMode`、`packages/drivers/src/worktrees.ts#createWorktreeManager` | `tests/integration/gate2-sidecar-drivers.test.ts`、`tests/system/gate2-bundle-acp.test.ts` |

## 变更决策与待偿债务

### 已定架构决策
- **Sidecar 上下文与 Worktree 编排独立拆分**：新增 `packages/sidecar/src/dispatch-context.ts` 统一承载 `resolveSourceRunFromStore`、`prepareSingleDispatchPromptContext`、`dispatchSingleByWorkspaceMode` 与 `finalizeRunDeliveryArtifacts`，既保持生产唯一上下文入口，又使 `case-engine.ts` 与 `service.ts` 严格控于 800 行硬上限内。
- **零测试后门的可控 ACP 验证**：Sidecar 默认注册表直接接入生产态 `createAgyAcpDriver({ baseTempDir: layout.worktreesDir, resolveSourceRun, baseEnv: env })`；离线集成与仓外静包测试通过临时 `PATH` 下的 `agy.cmd`/`agy` 包装运行 `tests/support/fake-acp-worker.ts`，100% 走真实生产路径。
- **写后记账双端防御**：除 `acp-lifecycle.ts` 仅在 `onStarted` 携带 `pendingDeliveryMeta` 外，Store 层的 `updateRunBindingTx`、`markBeforeSendTx` 及 `send_state === 'none'` 结算分支均纵深剥离 `delivered*` 键，确保任何早退路径均无投递元数据泄漏。
- **Worktree 建树失败回滚与 `reuse` 异步复核**：显式 `worktree` 建树后若入账事务失败或触发排空，立即回滚清理新建工作树；`reuse` 模式在 `CaseEngine` 异步执行只读 `attachExistingWorktree` 后立即复核 Case `running` 与 `segment`，防止停机竞态继续启动驱动。

### 待偿债务（随后续波次清偿）
- **`codex-gpt` 与 `hermes-acp` 真实驱动及会话归属规划器**：位置 `packages/drivers/src/registry.ts#createDefaultDriverRegistry`（Wave 2 已落地首个真实驱动 `agy-acp`，其余两驱动保持 `implemented: false` 静态能力占位）；偿还条件：Wave 4 落地 `codex-gpt`（含 `ephemeral` 三态、`external_thread_activity` 退预算）、`hermes-acp`（继承 home + `memoryKey` 互斥）与共享会话归属规划器后删行。
- **多代理模板协作上下文增量去重与盲审可见性联动**：位置 `packages/sidecar/src/dispatch-context.ts#prepareSingleDispatchPromptContext`（Wave 2 贯通 `single` 模板上下文与 `sourceMode: 'changes'`）；偿还条件：Wave 3 接入 `consult`/`review_loop`/`salon`、盲审过滤与连续链 `delta` 去重后删行。
