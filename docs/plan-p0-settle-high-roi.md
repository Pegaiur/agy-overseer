# plan-p0-settle-high-roi

> 状态：施工中

## 1. 目标与非目标

### 目标（`v5.2.1` 短平快高价值收口版 · 零 `@ovsr/ui` 改动 · 零 Schema 能力扩张）

基于 `next@007b7b3`（`v5.2.0`），结合独立单盲方案评审意见做减量收紧，以 4 个紧致 Wave 收口 **P0 结算/迁移正确性缺陷** 与 **纯向后兼容的高频高 ROI 修复**，保持 7 包单向 DAG、4 表 `STRICT` DDL、公开 MCP Schema 与全部 `@ovsr/ui` 代码零改动：

- **模块 A · P0 Store 结算交付与 v4.3.0 迁移读路径（闭环 `docs/inbox.md` 待办 #1）**
  1. **`single` 交付有效性与 `current_v` 语义对齐**：修复 `packages/store/src/writes-settle.ts#commitRunSettlementAndAdvanceTx` 在非有效终态下仍写入未标 `effective: false` 的交付帖并无条件递增 `current_v` 的缺陷。以 `decideSingleSettlement` 的最终裁决作为唯一有效性依据：仅 `decision.nextCaseState === 'closed' && decision.reason === 'single_completed'` 写入 `effective: true` 且置 `current_v = deliveryPostId`（保持现行协议中合法 `completed` 优先于结算期停止的契约）；其余 `failed`/`blocked`/`cancelled`/`unknown`/`ask_human`/`invalid_action`/`action_parse_incomplete`/实际判为 `stopped_during_settlement` 在写入归档帖时显式标 `effective: false` 且保持 `current_v` 不变；`preStartBlocked`/`cancelled_before_send` 维持不写交付帖。经核查，恢复段走多成员管线 `packages/store/src/writes-advance.ts` 已在 Store 事务内按 `INVALID_DELIVERY_WAIT_REASONS` 排除无效交付，**不追加重复生产修补**，仅补行为回归验证。
  2. **v4.3.0 原地迁移与读路径 4 处历史结构断裂**（迁移写 + 读边界双保险，同时覆盖新迁移库与已在 v5.0–v5.2.0 迁移完成的存量库；纯函数归一原语落入无反向依赖叶子模块 `packages/store/src/legacy-payloads.ts`（拟新增），确保 `@ovsr/store` 零循环导入）：
     - 历史无效交付 `isValidDelivery: false`：迁移时补标 `effective: false`（保留原字段追溯）；读边界 `loadEffectiveDeliveryForCase`、`closeCaseTx` 以及 `packages/store/src/queries.ts` / `packages/store/src/board-queries.ts` 的 `delivery` 帖读投影统一将明确 `isValidDelivery: false` 归一为 `effective: false`（自动覆盖 `case-engine-resume.ts` 返工比较与看板投影，零 UI 改动）；
     - 历史盲审 `returnFromAsk` 传递隐藏：`packages/store/src/visibility.ts#computeBlindVisibilityContextFromRows` 将引用隐藏帖的 `payload.returnFromAsk` 纳入传递隐藏闭环（现有 `isSolicitPost` 已强制要求 `independentReview === true`，无需额外根排除逻辑）；
     - 历史 `resumePlan` 读兼容：`packages/store/src/migrate-v43.ts` 迁移补齐 `plan`（缺 `targetMembers` 归一 `[]`）；`packages/store/src/writes-resume-context.ts#loadSegmentConfirmedResumePlan` SQL 与解析同时兼容 `$.plan` 与 `$.resumePlan`（优先 `plan`，缺 `targetMembers` 归一 `[]`）；
     - 历史 `pendingWakes` 形状兼容：`legacy-payloads.ts` 统一兼容 v5 `PendingWake` 与 v4 `{ waitId, runId?, status, endedAt }`（毫秒值转 ISO），旧 run 映射原生 `run:<runId>:<status>` key，旧 segment 采用不依赖变动 `revision` 的稳定历史 key（如 `legacy-segment:<waitId>:<status>`）并补齐 `caseId`/`segment`/`reason`，按逻辑身份在 `recoverTx` 去重、按实际 key 在 `clearPendingWakesTx` 精准清除。
- **模块 B · 纯兼容高频 MCP/Sidecar 语义快修（精选 `docs/inbox.md` 待办 #4-①）**
  3. **`open_board` / `board_list` 探活 IPC 超时放宽**：`packages/mcp/src/entry.ts#resolveIpcTimeoutMs` 对默认带目录探活的 `open_board` 与 `board_list`（`includeCatalog !== false`）采用探活感知读超时，保留 `board_list(includeCatalog: false)` 5s 快读与显式 `timeouts.defaultMs` 最优先。
  4. **`dispatch(implement)` 省参走 `worker` 槽**：`packages/sidecar/src/service.ts` 在省 `profile`/`workerId`/`adapter` 且 `purpose: 'implement'` 时推断 `'worker'` 槽（经核查 `resolveDispatchReplayOverrides` 已按旧帖实际槽位决定是否恢复推断槽位，历史无 `workerId` 旧帖与新帖热重绑均可无损重放）。
  5. **`pause`/`close`/`release` 可选说明字段允许空串 `""`**：`packages/mcp/src/validation-primitives.ts` 与 `packages/mcp/src/validation.ts` 对 `pause.reason`、`close.reason`/`close.summary`、`release.reason`/`release.note` 放行空串/空白串（由 Sidecar 归一为 `undefined`，仍拒收非字符串）；`release.workspaceId` 严格维持非空校验。
- **模块 C · 高 ROI 驱动与盲审/查询小口子（精选 `docs/inbox.md` 待办 #3-②③④ & #4-③）**
  6. **`source-context` GPT `default` 保留上游变更清单**：`packages/sidecar/src/dispatch-context.ts` 向来源解析器透传 `detail.access`（区分 worktree 只读重挂与 worktree 写轮）；以单次锚定、有界读取（`<= 256 KiB`）共享函数替换原无界 `inspectFrozenArchiveGapsForGptDefault`，在 GPT `default` 有 `report.md` 且存在归档 `files.json` 时附带 `[变更清单]` 并继续传播 `scopeGaps`/`diffTruncated`，仅 worktree 写轮缺失清单时报 gap，direct 只读与 worktree 只读均零误报。
  7. **`codex-gpt` `thread/resume` 后补忙态检查 + 终稿防覆写**：先将纯 AgentItem 归并、回合回读与忙态判定内聚拆出至 `packages/drivers/src/codex-gpt-turn-readback.ts`（拟新增，单向依赖无环）释放 `codex-gpt-protocol.ts`（790 行）与 `codex-gpt-session.ts`（787 行）容量；`isCodexThreadBusy` 补齐 `thread.status?.type === 'active'` 及顶层/嵌套 `activeWriter` 识别；在 `thread/resume` 返回并校验 `returnedId` 后、进入 `onBound` 前检查忙态，且在 `thread/settings/update` 前的最后一次异步等待（`onBound`/`assertCurrent`）后复核已锁存的 `externalActivityBeforeSend`（零额外 RPC 封闭异步窗口）；`collectCodexFinalReport` 改为按 `id` 归并，拒绝空正文覆写与已确认终稿的阶段降级，同阶段非空终稿采用最新快照（不做长度优先，防保留已撤回旧终稿）。
  8. **4 处极小边界加固**：
     - 盲审隐藏态 `stopEvidence: null`：`packages/store/src/visibility.ts` 在外部投影（`filterRunStatusForViewer` / `filterRunDetailForViewer`）显式输出 `stopEvidence: null`；同步修正 `packages/sidecar/src/engine-helpers.ts#buildFinalStopReceipt` 改用内部视图 `store.queryRunStatus(targetRunId, 'internal_gather')` 获取真实停稳证据参与本地判定且不向回执透出原始证据对象；
     - `query(detail)` 洗临时轮 `threadId`：`packages/store/src/queries.ts#queryRunDetailRead` 复用 `legacy-payloads.ts` 的 `stripEphemeralBindingForExternal`，对外部视图临时轮剥离 `binding.threadId` 与 `codex-thread:` 前缀 `binding.sessionKey` / 顶层 `sessionKey`（与 `board-projection.ts` 单源一致，不影响持久轮与 `internal_gather`）；
     - `queryArtifactView` UTF-8 起止双对齐与防跨 Run 授权收窄：先修正 `packages/store/src/board-artifact.ts#resolveAuthorizedArtifactPath` 锚点——以 `path.join(realpathSafe(runsDir), runId)` 作为预期目录锚点并校验目录与叶文件均非符号链接/junction，防止 `runs/A -> runs/B` 跨 Run 读取；`packages/store/src/queries-views-extra.ts` 复用 `alignUtf8Start`、`alignUtf8Boundary` 与该授权函数（保持先盲审拦截、再读盘/回调；按 `postId` 回查 `source_run_id` 成功路径保留，无 `resolvedRunId` 时 Fail-Closed）；
     - `agy-acp` 缺 exe 走 `preStartBlocked` 与删早期 `sessionKey`：`packages/drivers/src/agy-acp.ts` 在 `!options.buildSpawnSpec` 且 `resolveExe` 返回 `null`（非超时/中止）时，在 `mkdirSync(geminiDir)` 前直接返回 `createImmediateBlockedHandle`（`blocked`/`executable_not_found`/`preStartBlocked: true`，`warnings: ['agy_not_installed']`）；从 `baseBinding` 移除提前写入的 `sessionKey`（改由 `buildAcpSessionBinding` 与 `acpSessionId` 成对写入）。
- **模块 D · `docs/inbox.md` 精确清理与误收裁定**
  9. 删除已闭环子项；对照 `INSTALL.md` 与 `CHANGELOG.md`（v5.0.0 环境变量迁移表），从待办 #2 正式裁撤 `codex-config-toml`、`CODEX_EXE`/`AGY_EXE`/`GIT_EXE` 及旧 AGY/Git 常用安装位回退（保留现行 Codex/Hermes 既有自动发现，与待办 #2 真实 Windows 安全项）。

### 非目标（严禁范围蔓延，明确留在 `docs/inbox.md` 交后续版本）

- **`single` 模板 `members` 缺省 `worker` 用途调整（原 B4-2）**：经单盲核查，涉及非 `single` 模板权限边界与旧 `case(start)` 控制帖重放 `REQUEST_CONFLICT` 兼容设计，为不拖长 `v5.2.1` 明确延期留在 `docs/inbox.md` 待办 #4。
- **`overseer_submit_wait` 放行顶层 `mode`（原 B5-1）**：经单盲核查，`docs/specs/case-protocol.md` 与 `tests/unit/protocol/protocol.test.ts` 已固化拒收契约，且含 `members` 的 `start` 分支未消费顶层 `mode`，属公开 Schema 能力增量，明确延期留给 `v5.3.0`。
- 三驱动 `dispose()` / `CaseEngine#disposeAll()` 停机改造（留下一可靠性专项）；
- Windows `.cmd`/`.bat` 引号与 `%VAR%` 转义、MSIX `WindowsApps` `EPERM` 与 App Execution Alias 容错、UNC / NTFS ADS / 远程 `file://host/` 全链路路径守卫（留下一 Windows 安全专项）；
- `review_loop` 返工前版缺失 Fail-Open、二次 `salon_blind` 退回临时、`agy-acp` `sessionDir` 锚定与 `resetStaleDir`、`worktrees` `GIT_*` 清洗/大 diff 截断/新增有界读；
- `wait`/`submit_wait` 瞬时 IPC 容错及 `summary`/`nextWait`/`kind:'request'`/`advisories` 字段对齐、Store 写锁/`reuse` 外层防撕裂、`list`/`case_list` 索引方向与 `filterHash` + 消除 N+1 盲审查库、`query(projects)` `sessionRoot` 与 `case_detail` 省参投影；
- 全部 `@ovsr/ui` 看板改动。

---

## 2. 行为契约表（输入 / 预期转移 / 禁止行为）

| 编号 | 场景与输入 | 预期状态转移 / 返回契约 | 禁止行为 |
| :--- | :--- | :--- | :--- |
| **A1-1** | `single` 首段 `commitRunSettlementAndAdvanceTx`：`decideSingleSettlement` 返回 `nextCaseState='closed'` 且 `reason='single_completed'`（含合法完成优先于结算期停止） | 写 `delivery` 帖显式带 `effective: true`；`cases.current_v = deliveryPostId`；`state = 'closed'` | 禁止写成自增计数 `current_v + 1`；禁止把已判 `single_completed` 的交付标为无效 |
| **A1-2** | `single` 首段 `decideSingleSettlement` 非 `single_completed`（`failed`/`blocked`/`cancelled`/`unknown`/`ask_human`/`invalid_action`/`action_parse_incomplete`/实际判为 `stopped_during_settlement`） | 若 `!isPreStartBlocked && !isCancelledBeforeSend && deliveryPayload !== null`，归档 `delivery` 帖显式标 `effective: false`；`cases.current_v` 保持不变；处于 `waiting` 且无未释放 `unknown` 时，`close(acceptVersion: <无效 deliveryPostId>)` 拒收（`INVALID_INPUT` / `invalid_accept_version`）；已关闭/未释放 `unknown` 保持各自更高优先级拒绝语义 | 禁止写入未标 `effective: false` 的交付帖；禁止递增 `current_v`；禁止在 `isPreStartBlocked` 或 `isCancelledBeforeSend` 时写交付帖 |
| **A2-1** | v4.3.0 迁移库或已迁移历史库含 `delivery` 帖 `payload.isValidDelivery === false`（缺 `effective`） | `migrate-v43.ts` 补标 `effective: false`（保留原字段）；`loadEffectiveDeliveryForCase`、`closeCaseTx` 及 `queries.ts`/`board-queries.ts` 的 `delivery` 帖读投影均将 `isValidDelivery === false` 归一为 `effective: false`（覆盖返工比较与看板投影） | 禁止将 `isValidDelivery: false` 当作有效交付用于复审、返工比较、`close(acceptVersion)` 或看板当前交付 |
| **A2-2** | v4.3.0 迁移库盲审期间存在 `kind='question'`（原 `solicit`）且 `payload.returnFromAsk = <askPostId>`，且 `<askPostId>` 已被隐藏 | `computeBlindVisibilityContextFromRows` 按「隐藏 ask → 引用它的回归帖 → 后续触发 Run 与回复」传递隐藏 | 禁止经 `returnFromAsk` 链条泄漏未公开盲审上下文 |
| **A2-3** | v4.3.0 迁移库 `control(resume)` 帖将已确认计划存于 `payload.resumePlan`（缺 `plan`，可能省 `targetMembers`） | `migrate-v43.ts` 补齐 `plan`（缺 `targetMembers` 归一 `[]`）；`loadSegmentConfirmedResumePlan` SQL 与解析同时兼容 `$.plan` / `$.resumePlan`（优先 `plan`，缺 `targetMembers` 归一 `[]`） | 禁止 0 孤儿恢复期因读不到 `resumePlan` 越段回退前段写 Run；禁止因 `targetMembers` 缺失抛异常 |
| **A2-4** | v4.3.0 迁移库 `cases.config_json.pendingWakes` 为旧形态 `{ waitId, runId?, status, endedAt }`（毫秒时间戳，segment wake 的 `runId === waitId` 且无 `revision`） | 保留原生 v5 key；旧 run 归一为 `scope:'run'` + 原生 key `run:<runId>:<status>`；旧 segment（`*.s<N>` 或 `status='awaiting_human'`）归一为 `scope:'segment'` + 稳定历史 key `legacy-segment:<waitId>:<status>`（补齐 `caseId`/`segment`/ISO `createdAt`/`reason`）；`recoverTx` 按逻辑身份去重不重复追加，`clearPendingWakesTx` 按实际 `wakeKeys` 精准清除 | 禁止依赖变动 `revision` 生成旧 key；禁止静默丢弃旧 `pendingWakes` 或清不掉导致重启反复补发 |
| **B3** | MCP 调用 `open_board` 或 `board_list`（省略 `includeCatalog` 或 `includeCatalog: true`），且未显式覆盖 `timeouts.defaultMs` | `resolveIpcTimeoutMs` 采用探活感知读超时 `max(5000, resolveDriverProbeTimeoutMs + 5000)`；显式 `board_list(includeCatalog: false)` 保持 5000ms 快读；显式 `timeouts.defaultMs` 最优先 | 禁止默认探活路径卡死 5000ms 误报 `SIDECAR_OFFLINE` |
| **B4-1** | `overseer_dispatch({ purpose: 'implement', brief })` 未指定 `profile`/`workerId`/`adapter` | 推断走 `workers.json` 的 `worker` 槽（继承槽位重绑 adapter/model/effort/disabled 检查与快照冻结）；同 `requestId` 在旧无 `workerId` 控制帖及新帖热重绑后均可无损重放，真实意图变更仍报 `REQUEST_CONFLICT` | 禁止忽略 `worker` 槽裸跑默认 `agy-acp`；禁止破坏存量 `requestId` 重放或改变省略 `purpose` 的默认咨询语义 |
| **B5-2** | `overseer_case` 执行 `pause`/`close`/`release` 时传 `reason: ""`、`summary: ""`、`note: ""` 或纯空白串 | MCP 校验层放行（由 Sidecar 归一为 `undefined`）；传非字符串抛 `-32602`；`release.workspaceId` 严格维持非空校验 | 禁止放宽 `release.workspaceId` 或 `start`/`resume` 必填/非空字符串校验；禁止放行非字符串类型 |
| **C6** | `resolveSourceRunContext`：`profile='gpt'`, `mode='default'`，上游存在非空 `report.md`，且携带 `sourceRun.access` | 若存在 `<runsDir>/<runId>/files.json`（或属 worktree 写轮），经单次锚定有界读（`<= 256 KiB`）在 `[上游报告]` 后追加有界 `[变更清单]` 并汇总 `scopeGaps`/`diffTruncated`；仅 worktree 写轮缺失/损坏清单报 gap，direct 只读与 worktree 只读重挂轮无清单零误报 | 禁止在 `default` 模式塞入全量 `diff.patch`；禁止无界 `readFileSync`；禁止对只读 worktree 重挂轮误报缺清单 gap |
| **C7-1** | `codex-gpt` 续聊在 `thread/resume` 返回并校验 `returnedId` 后，以及 `thread/settings/update` 前最后一次异步等待后 | 校验 `externalActivityBeforeSend \|\| isCodexThreadBusy(resumeRes)`（支持 `thread.status.type === 'active'` 及顶层/嵌套 `activeWriter`）；在 `onBound`/`assertCurrent` 完成后、`thread/settings/update` 发送前复核已锁存的 `externalActivityBeforeSend`（零新增 RPC）；若忙即结算 `blocked`/`busy`/`preStartBlocked: true` | 禁止在线程正忙或异步窗口已收到外部 `turn/started` 时调用 `thread/settings/update` 或 `turn/start` |
| **C7-2** | `codex-gpt` 同一 `item.id` 收到多次更新 | `collectCodexFinalReport` 按 `id` 归并：拒绝空正文覆写已有非空文本，拒绝将已确认 `final_answer`/`finalAnswer` 降级为 `null`/`commentary`；同阶段非空终稿采用最新快照（不做长度优先，避免将旧 commentary 正文与新终稿阶段拼接） | 禁止空更新覆写终稿；禁止用长度优先规则保留已被合法精简替代的旧终稿 |
| **C8-1** | 盲审未公开 Run 的外部查询与内部停止回执 | `filterRunStatusForViewer` / `filterRunDetailForViewer` 外部视图显式输出 `stopEvidence: null`；`buildFinalStopReceipt` 内部调用 `store.queryRunStatus(targetRunId, 'internal_gather')` 读取真实停稳证据参与 `stoppedRunIds`/`unresolvedRunIds` 判定，且不向回执泄漏原始证据 | 禁止外部查询泄漏盲审 `stopEvidence`；禁止因外部脱敏把已停稳本地盲审 Run 误判进 `unresolvedRunIds` |
| **C8-2** | 临时轮（`isEphemeral === true`）的 `query(detail)`（`viewer !== 'internal_gather'`） | 复用单源 `stripEphemeralBindingForExternal` 剥离 `binding.threadId` 与 `codex-thread:` 前缀 `binding.sessionKey` / 顶层 `sessionKey`（保留持久轮与 `internal_gather`） | 禁止外部 `query(detail)` 泄漏临时 Codex 线程 ID |
| **C8-3** | `queryArtifactView` 读产物切片（磁盘分窗或 `readFileBytes` 回调） | 保持先盲审拦截再读盘/回调；`resolveAuthorizedArtifactPath` 锚定 `path.join(realpathSafe(runsDir), runId)` 并拒绝目录/叶文件符号链接或 junction，限定 `.md`/`diff.patch` 白名单，缺 `resolvedRunId` 时 Fail-Closed（保留 `postId -> source_run_id` 成功路径）；输出经 `alignUtf8Start` / `alignUtf8Boundary` 双对齐零 `U+FFFD` | 禁止通过 `runs/A -> runs/B` 符号链接/junction 跨 Run 读取；禁止多字节字符起止截断乱码 |
| **C8-4** | `agy-acp` 启动时 `!options.buildSpawnSpec` 且 `resolveExe` 返回 `null`（未超时/中止）；以及 `baseBinding` 构造 | 缺 exe 在 `mkdirSync(geminiDir)` 前直接返回 `createImmediateBlockedHandle`（`blocked`/`executable_not_found`/`preStartBlocked: true`, `warnings:['agy_not_installed']`）；`baseBinding` 不再预写 `sessionKey`，仅随 `acpSessionId` 成对写入 | 禁止异步 `spawn ENOENT` 消耗预算或留空目录；禁止无 `acpSessionId` 时提前绑定 `sessionKey` |

---

## 3. 分波实施清单（checkbox）与文件归属

### 变更前 800 行容量与无环预检

| 文件 | 当前行数 / 上限 | 余量 | 结构预检策略 |
| :--- | :---: | :---: | :--- |
| `packages/drivers/src/codex-gpt-protocol.ts` | 790 / 800 | **10（警戒）** | Wave 3 先将纯 AgentItem 归并、回合回读与忙态判定内聚拆出至 `packages/drivers/src/codex-gpt-turn-readback.ts`（拟新增，单向依赖无环，原文件 re-export 保持导出兼容），降至 ~670 行再改 |
| `packages/drivers/src/codex-gpt-session.ts` | 787 / 800 | **13（警戒）** | Wave 3 复用新模块忙态 helper，净增 <= 8 行（保持 <= 795 行；逼近时再抽出独立 `resume` 小段） |
| `packages/mcp/src/entry.ts` | 774 / 800 | **26（注意）** | Wave 2 仅在 `resolveIpcTimeoutMs` 增 5–6 行（终值 ~780 行） |
| `packages/drivers/src/source-context-helpers.ts` | 766 / 800 | **34（注意）** | Wave 3 直接用共享有界读取+格式化函数替换旧 `inspectFrozenArchiveGapsForGptDefault`，净变化约 -5 ~ +10 行 |
| `packages/store/src/legacy-payloads.ts`（拟新增） | 0 / 800 | 800 | **零反向依赖叶子模块**（仅依赖 `@ovsr/protocol` / `db-types.ts`），承载 `isEffectiveDeliveryPayload`、`normalizeDeliveryPayloadOnRead`、`normalizePendingWakeEntry`、`stripEphemeralBindingForExternal`，避免 `queries-legacy-helpers.ts <-> writes-resume-context.ts` 形成包内值导入环 |
| 其余涉及生产文件（`source-context.ts` 726、`queries.ts` 722、`writes-resume-context.ts` 713、`migrate-v43.ts` 712、`service.ts` 712、`agy-acp.ts` 710、`validation.ts` 660、`board-queries.ts` 641、`writes-settle.ts` 605、`visibility.ts` 557、`dispatch-context.ts` 590、`writes-case-control.ts` 480、`engine-helpers.ts` 477、`queries-views-extra.ts` 355、`validation-primitives.ts` 238、`board-artifact.ts` 200） | 200–726 / 800 | 74–600 | 余量充裕；严守 7 包单向 DAG 与包内零值导入环 |
| 既有高水位测试文件（`store-w1a.test.ts` 791、`w3a-collaboration-protocol.test.ts` 787） | 787–791 / 800 | **禁止塞新用例** | 新增回归落入 `tests/integration/p0-settle-and-v43-migration.test.ts`（拟新增）及余量充裕的既有测试文件 |

### Wave 1 · P0 Store 结算交付与 v4.3.0 迁移/读路径收口（模块 A）

- [x] **1.1 叶子模块抽离**：新增 `packages/store/src/legacy-payloads.ts`（拟新增），导出 `isEffectiveDeliveryPayload`、`normalizeDeliveryPayloadOnRead`（明确 `isValidDelivery === false` 且缺 `effective` 时补标 `effective: false` 保留原字段）、`normalizePendingWakeEntry`（含稳定历史 segment key 与逻辑身份去重键）与 `stripEphemeralBindingForExternal`（供 Wave 3 复用）。
- [x] **1.2 `single` 首段交付与 `current_v` 对齐**：修改 `packages/store/src/writes-settle.ts#commitRunSettlementAndAdvanceTx`，先计算 `decision = decideSingleSettlement(...)`，以 `isEffectiveSingleDelivery = decision.nextCaseState === 'closed' && decision.reason === 'single_completed'` 写入 `effective: isEffectiveSingleDelivery`；仅当 `isEffectiveSingleDelivery` 为真时置 `nextCurrentV = deliveryPostId`，其余情况保持 `current_v` 不变。
- [x] **1.3 v4.3.0 原地迁移与 4 处读路径修复**：
  - `packages/store/src/migrate-v43.ts`：迁移 `delivery` 补标 `effective: false`（遇 `isValidDelivery === false`）；迁移 `control(resume)` 补齐 `plan`（缺 `targetMembers` 归一 `[]`）；迁移 `cases.config_json.pendingWakes` 复用 `normalizePendingWakeEntry` 归一。
  - `packages/store/src/writes-resume-context.ts`、`packages/store/src/writes-case-control.ts`、`packages/store/src/queries.ts`、`packages/store/src/board-queries.ts`：`loadEffectiveDeliveryForCase` 与 `closeCaseTx` 复用 `isEffectiveDeliveryPayload`；`queries.ts` 与 `board-queries.ts` 的 `delivery` 帖读投影调用 `normalizeDeliveryPayloadOnRead`（自动覆盖 `case-engine-resume.ts` 返工比较与看板，零 UI 修改）；`loadSegmentConfirmedResumePlan` SQL 与解析同时兼容 `$.plan` 与 `$.resumePlan`（优先 `plan`，缺 `targetMembers` 归一 `[]`）。
  - `packages/store/src/visibility.ts#computeBlindVisibilityContextFromRows`：将 `payload.returnFromAsk` 指向隐藏帖的回归帖纳入传递隐藏闭环。
  - `packages/store/src/queries.ts#listPendingWakesRead` 与 `packages/store/src/writes-settle.ts`（`clearPendingWakesTx`、`recoverTx`）：统一复用 `normalizePendingWakeEntry`，保证旧形态唤醒可读、按实际 `wakeKeys` 精准清除，且 `recoverTx` 两条恢复分支按逻辑身份去重不重复追加。
- [x] **1.4 Wave 1 离线回归**：新增 `tests/integration/p0-settle-and-v43-migration.test.ts`（拟新增），覆盖首段有效/失败/中断/合法完成遇结算期停止/非法动作/`ask_human`、恢复段行为验证（不改 `case-advance-single.ts`）、区分已关闭/未释放 `unknown`/无效 Post ID 的 `close(acceptVersion)` 断言，以及 4 项 v4.3.0 迁移与**已迁移存量库**读兼容（含详情/看板/返工比较）。

### Wave 2 · 纯兼容高频 MCP/Sidecar 语义快修（模块 B）

- [x] **2.1 探活 IPC 超时放宽**：修改 `packages/mcp/src/entry.ts#resolveIpcTimeoutMs`，对 `op === 'open_board'` 与 `op === 'board_list' && context?.input?.['includeCatalog'] !== false` 应用探活感知读超时，保留 `includeCatalog: false` 5s 快读与显式 `timeouts.defaultMs` 最优先。
- [x] **2.2 `dispatch(implement)` 走 `worker` 槽**：修改 `packages/sidecar/src/service.ts` 的 `inferredDefaultSlotId`，在省 `profile`/`workerId`/`adapter` 且 `purpose === 'implement'` 时推断 `'worker'` 槽；核验与既有 `resolveDispatchReplayOverrides` 重放路径零冲突。
- [x] **2.3 控制说明字段空串兼容**：在 `packages/mcp/src/validation-primitives.ts` 新增 `assertOptionalAllowEmptyString`，在 `packages/mcp/src/validation.ts#validateCaseInput` 对 `pause.reason`、`close.reason`/`close.summary`、`release.reason`/`release.note` 放行空串/空白串（保持 `release.workspaceId` 非空校验与非字符串拒收）。
- [x] **2.4 Wave 2 离线回归**：增量补测至 `tests/integration/probe-timeout-config.test.ts`、`tests/integration/v5-r1-guards-and-routing.test.ts` 与 `tests/unit/mcp/wait-and-mcp.test.ts`。

### Wave 3 · 驱动与盲审/查询高 ROI 边界加固（模块 C）

- [x] **3.1 `source-context` GPT `default` 补齐上游变更清单**：
  - 在 `packages/sidecar/src/dispatch-context.ts` 与 `packages/drivers/src/source-context.ts` 的 `SourceRunRecord` 透传可选 `access`（来自 `detail.access`）。
  - 在 `packages/drivers/src/source-context-helpers.ts` 抽出共享有界读取与格式化函数（`<= 256 KiB` 锚定校验 + 解析 + 复用 `formatFrozenManifestSection`），替换原无界 `inspectFrozenArchiveGapsForGptDefault`。
  - 修改 `packages/drivers/src/source-context.ts#resolveSourceRunContext`：GPT `default` 有 `report.md` 时单次调用共享函数附带 `[变更清单]` 并汇总 `scopeGaps`/`diffTruncated`；仅 worktree 写轮缺失清单时报 gap，direct 只读与 worktree 只读重挂轮零误报。
- [x] **3.2 `codex-gpt` 容量预拆出 + 忙态闭环 + 终稿防覆写**：
  - 从 `packages/drivers/src/codex-gpt-protocol.ts` 内聚拆出纯函数至 `packages/drivers/src/codex-gpt-turn-readback.ts`（拟新增，单向依赖无环，由 `codex-gpt-protocol.ts` re-export 保持导出稳定）。
  - 在 `isCodexThreadBusy` 补齐 `thread.status?.type === 'active'` 与顶层/嵌套 `activeWriter` 识别；在 `packages/drivers/src/codex-gpt-session.ts` 的 `thread/resume` 返回并校验 `returnedId` 后检查忙态，并在 `onBound`/`assertCurrent` 完成后、`thread/settings/update` 发送前复核已锁存的 `externalActivityBeforeSend`（零额外 RPC 封闭异步窗口）。
  - 改造 `collectCodexFinalReport` 为按 `id` 归并：拒绝空正文覆盖与已确认终稿的阶段降级，同阶段非空终稿采用最新快照（移除长度优先），避免拼接旧 commentary 正文与新终稿阶段。
- [x] **3.3 4 处极小边界加固**：
  - `packages/store/src/visibility.ts` & `packages/sidecar/src/engine-helpers.ts`：外部 `filterRunStatusForViewer`/`filterRunDetailForViewer` 盲审隐藏态显式输出 `stopEvidence: null`；`buildFinalStopReceipt` 改用 `store.queryRunStatus(targetRunId, 'internal_gather')` 进行内部停稳判定且不向回执透出原始证据。
  - `packages/store/src/queries.ts` & `packages/store/src/board-projection.ts`：共用 `legacy-payloads.ts#stripEphemeralBindingForExternal`，在 `queryRunDetailRead` 对外部视图临时轮剥离 `binding.threadId` 与 `codex-thread:` 前缀 `sessionKey`。
  - `packages/store/src/board-artifact.ts` & `packages/store/src/queries-views-extra.ts`：先修正 `resolveAuthorizedArtifactPath` 以 `path.join(realpathSafe(runsDir), runId)` 为授权目录锚点并校验目录及叶文件非符号链接/junction，随后由 `queryArtifactView` 复用 `alignUtf8Start`、`alignUtf8Boundary` 与该授权函数（保持先盲审拦截，保留 `postId -> source_run_id` 成功路径，缺 `resolvedRunId` 时 Fail-Closed）。
  - `packages/drivers/src/agy-acp.ts`：`!options.buildSpawnSpec` 且 `resolveExe` 返回 `null`（非超时/中止）时在 `mkdirSync` 前返回 `createImmediateBlockedHandle`（`blocked`/`executable_not_found`/`preStartBlocked: true`，`warnings: ['agy_not_installed']`）；从 `baseBinding` 移除提前写入的 `sessionKey`。
- [x] **3.4 Wave 3 离线回归**：增量补测至 `tests/unit/drivers/source-context.test.ts`、`tests/unit/drivers/debt-audit-regressions.test.ts`、`tests/integration/w4a-codex-gpt.test.ts`、`tests/integration/w2a-agy-acp.test.ts`、`tests/integration/w3a-rework-store-regressions.test.ts` 与 `tests/integration/v5-r4-final-fixes.test.ts`。

### Wave 4 · 活体 Spec 回写、`docs/inbox.md` 精修与 `v5.2.1` 验证发版（模块 D）

- [x] **4.1 回写 3 份活体域 Spec**（见第 4 节逐项清单）。
- [x] **4.2 精确清理与精修 `docs/inbox.md`**（见第 4 节清单，严格保留延期的 B4-2 与 B5-1）。
- [ ] **4.3 `v5.2.1` 版本同步与全量离线门禁**：通过 `pnpm run version:bump` / 同步元数据并更新 `CHANGELOG.md`，运行全套离线测试、构建与发行验包。

---

## 4. 活体 Spec 回写与 `docs/inbox.md` 精确更新清单

### 活体 Spec 回写（3 份）

1. **`docs/specs/kernel-store.md`**
   - 结算与交付契约：`packages/store/src/writes-settle.ts#commitRunSettlementAndAdvanceTx` 补记以 `decideSingleSettlement` 为唯一有效性依据，仅 `single_completed` 写 `effective: true` 且 `current_v = deliveryPostId`，其余非有效终态归档 `effective: false` 且不推进 `current_v`。
   - v4.3.0 迁移与读兼容：`packages/store/src/legacy-payloads.ts`（拟新增）、`packages/store/src/migrate-v43.ts`、`packages/store/src/writes-resume-context.ts`、`packages/store/src/writes-case-control.ts`、`packages/store/src/visibility.ts`、`packages/store/src/queries.ts`、`packages/store/src/board-queries.ts` 补记 4 处历史兼容（含已迁移库读投影归一与稳定历史 segment wake key）。
   - 盲审与查询边界：`packages/store/src/visibility.ts` 与 `packages/sidecar/src/engine-helpers.ts#buildFinalStopReceipt` 补记外部盲审 `stopEvidence: null` 与内部真实停稳判定分离；`packages/store/src/queries.ts#queryRunDetailRead` 补记剥离临时轮 `threadId`/`codex-thread:` 键；`packages/store/src/board-artifact.ts#resolveAuthorizedArtifactPath` 与 `packages/store/src/queries-views-extra.ts#queryArtifactView` 补记 `realpath(runsDir)/runId` 防符号链接跨 Run 锚点与 UTF-8 起止双对齐。
2. **`docs/specs/drivers.md`**
   - `source-context`：`packages/drivers/src/source-context.ts#resolveSourceRunContext` 与 `packages/sidecar/src/dispatch-context.ts` 补记 GPT `default` 单次有界读取附带 `[变更清单]` 并按 `access` 区分 worktree 读写轮。
   - `codex-gpt`：`packages/drivers/src/codex-gpt-session.ts` 与 `packages/drivers/src/codex-gpt-turn-readback.ts`（拟新增）补记 `thread/resume` 后与 `thread/settings/update` 前双检忙态（含 `status.type === 'active'` 及顶层/嵌套 `activeWriter`）及按 `id` 归并防空覆写/阶段降级规则。
   - `agy-acp`：`packages/drivers/src/agy-acp.ts` 补记缺可执行文件直接 `preStartBlocked`（`executable_not_found`、不建目录）及 `sessionKey` 仅随 `acpSessionId` 成对写入。
3. **`docs/specs/case-protocol.md`**
   - `packages/sidecar/src/service.ts` 补记 `dispatch(implement)` 省参默认走 `worker` 槽（兼容旧控制帖重放）；
   - `packages/mcp/src/validation.ts` 补记 `pause`/`close`/`release` 可选说明字段（`reason`/`summary`/`note`，不含 `workspaceId`）允许空串；
   - `packages/mcp/src/entry.ts#resolveIpcTimeoutMs` 补记 `open_board` 与默认 `board_list` 放宽至探活感知超时。

### `docs/inbox.md` 精确更新清单

- **整条删除**：待办 #1（`[v4→v5 审计 P0] Store 结算交付与 v4.3.0 迁移读路径专项`）随模块 A 全收闭环后删除。
- **待办 #2 误收裁撤与精修**（依据 `INSTALL.md` 与 `CHANGELOG.md` v5.0.0 环境变量迁移表：移除 `codex-config-toml` 与 `CODEX_EXE`/`AGY_EXE`/`GIT_EXE` 及旧 AGY/Git 安装位硬回退；保留现行 Codex/Hermes 既有自动发现能力不动）：
  - 保留为：`[v4→v5 审计 P1] Windows 平台可执行发现与路径/命令安全专项（高优先）：MSIX WindowsApps EPERM 过滤与 App Execution Alias 容错；统一 Windows .cmd/.bat 引号与 %VAR% 转义及 UNC/NTFS ADS/远程 file://host/ 本地路径守卫（涉及 packages/platform/src/codex-exe.ts、packages/platform/src/executable.ts、packages/platform/src/workspace.ts、packages/platform/src/hermes-exe.ts、packages/platform/src/layout.ts、packages/mcp/src/roots.ts）`。
- **待办 #3 精修**：移除已闭环的 ② 后半（`source-context` GPT `default` 丢上游变更清单）、③ 前半（`agy-acp` 缺 exe 未走 `preStartBlocked` 与提前写 `baseBinding.sessionKey`）及整条 ④（`codex-gpt` 终稿覆写与 `thread/resume` 后忙态检查）；保留 ① 三驱动 `dispose()` / `CaseEngine#disposeAll()`、② `review_loop` 返工前版缺失 Fail-Open、③ `agy-acp` `sessionDir` 锚定 / `resetStaleDir` / 二次 `salon_blind` 退回临时、⑤ `worktrees` `GIT_*` 清洗/大 diff 截断/新增有界读。
- **待办 #4 精修**：移除 ① 中的 `dispatch(implement)` 走 `worker` 槽、`open_board`/`board_list` 探活超时放宽与 `pause`/`close`/`release` 空串兼容，以及 ③ 前三项（`queryArtifactView`、`query(detail)` 洗临时轮 `threadId`、盲审 `stopEvidence: null`）；**明确保留** ① 中延期的 `single` 模板 `worker` 不降权只读、② 全部（含 `wait`/`submit_wait` 容错对齐及 `SUBMIT_WAIT_SHARED_PROPS` + `submit-wait.ts` 补 `mode`）与 ③ 后半（写锁/`reuse` 防撕裂、`list`/`case_list` 索引方向与 `filterHash` + 消除 N+1 盲审查库、`query(projects)` `sessionRoot` 与 `case_detail` 省参投影评估）。
- **待办 #5 与暂缓区**：保持不动。

---

## 5. 验收标准（自动验证 / 人工确认单列）

### 自动验证（全部离线可执行）

1. **增量与复用回归用例清单**
   - `tests/integration/p0-settle-and-v43-migration.test.ts`（拟新增，复用现有迁移 DDL 与种子夹具）：
     - `single` 首段：有效完成（含合法完成优先于结算期停止）写 `effective: true` 且 `current_v === deliveryPostId`；`failed`/`blocked`/`cancelled`/`unknown`/`ask_human`/`invalid_action`/实际 `stopped_during_settlement` 写 `effective: false` 且 `current_v` 不变；分别断言 `waiting` 无未释放 `unknown` 调 `close(acceptVersion: <无效 Post ID>)` 报 `invalid_accept_version`，已关闭/未释放 `unknown` 维持各自高优先级拒收，字符串 Run ID 独立核验；`preStartBlocked`/`cancelled_before_send` 不写交付帖；
     - `single` 恢复段行为回归：`completed` + `ask_human` / `invalid_action` / `rework_disputed` 落盘 `effective: false` 且不推进 `current_v`；
     - v4.3.0 迁移 + 已迁移存量库 4 连测：① `isValidDelivery: false` 迁移补标 + 存量库详情/看板/返工比较/`close(acceptVersion)` 全部按无效处理；② `returnFromAsk` 盲审传递隐藏不泄漏；③ `$.resumePlan`（含缺省 `targetMembers`）0 孤儿恢复不越段、不崩；④ 旧形态 `pendingWakes`（run + segment，含 `runId === waitId` 与毫秒时间）读出、按 `wakeKeys` 精准清除、`recover()` 两分支不重复生成。
   - `tests/integration/v5-legacy-v43-migration.test.ts`、`tests/unit/ui/review-basis.test.ts`、`tests/unit/ui/review-basis-regressions.test.ts`：零修改全绿。
   - `tests/integration/probe-timeout-config.test.ts`：补 `resolveIpcTimeoutMs` 对 `open_board`、`board_list`（默认/`includeCatalog: true`/`includeCatalog: false`）与显式 `defaultMs` 断言。
   - `tests/integration/v5-r1-guards-and-routing.test.ts`：补 `dispatch(implement)` 省参走 `worker` 槽（尊重重绑/禁用）、热重绑重放及旧无 `workerId` 控制帖重放兼容。
   - `tests/unit/mcp/wait-and-mcp.test.ts`：补 `pause`/`close`/`release` 放行 `reason`/`summary`/`note` 空串与空白串，且 `release.workspaceId: ""` 与非字符串仍报 `-32602`。
   - `tests/unit/drivers/source-context.test.ts`：补 GPT `default` 在 direct 只读、worktree 只读重挂（无清单零误报）与 worktree 写轮（附带 `[变更清单]`、传播 `scopeGaps`/`diffTruncated`、缺损报 gap、不塞全量 diff）三种场景。
   - `tests/unit/drivers/debt-audit-regressions.test.ts` & `tests/integration/w4a-codex-gpt.test.ts`：补 `collectCodexFinalReport` 拒绝空更新/阶段降级且同阶段非空终稿取最新快照（含更短合法修订）；补 `thread/resume` 返回忙态（含顶层/嵌套 `activeWriter`、`status.type === 'active'`）及 `onBound`/`assertCurrent` 异步窗口锁存外部活动时零次调用 `thread/settings/update`。
   - `tests/integration/w2a-agy-acp.test.ts`：补缺 exe 返回 `blocked/executable_not_found` + `preStartBlocked: true` 且不建目录；补 `onBound` 在拿到 `acpSessionId` 前不含 `sessionKey`。
   - `tests/integration/w3a-rework-store-regressions.test.ts` & `tests/integration/v5-r4-final-fixes.test.ts`：补盲审外部 `status`/`detail` 输出 `stopEvidence: null` **及「盲审隐藏态 + 已发送本地取消 + 已停稳 + 内存已清理」的 `buildFinalStopReceipt` 归入 `stoppedRunIds` 而非 `unresolvedRunIds`**；补 `query(detail)` 剥离临时轮 `threadId`/`codex-thread:` 键；补 `queryArtifactView` 中文多字节任意 `offset` 零 `U+FFFD`、`postId -> source_run_id` 成功路径与 `runs/A -> runs/B` 符号链接/junction 跨 Run 拒读。

2. **全仓门禁命令（全部必须退出码 0）**
   ```bash
   pnpm run typecheck
   pnpm run version:check
   pnpm run check:capacity
   pnpm run test:spec
   pnpm run test:portable
   pnpm run test:all
   pnpm run build
   pnpm run release
   ```

### 人工确认（轻量收口）

1. **方案与版本拍板**：确认按本收紧后的 `v5.2.1` 方案施工（B4-2 与 `submit_wait.mode` 延期留待 `v5.3.0`；待办 #2 旧环境变量与旧 AGY/Git 回退正式裁撤）。
2. **隔离环境快速烟雾（可选，推荐发包前做 1 次）**：在独立隔离目录执行 `--profile=next` 触发一次 `open_board` 与省参 `overseer_dispatch(implement)` 实机冒烟，确认未干扰现役 Sidecar 与现役 `overseer-v4.sqlite`。

---

## 6. 版本建议

**定稿建议：`v5.2.1`（Patch）**

- 经单盲评审收紧后，本版彻底移除公开 MCP Schema 与跨模板默认权限增量（B4-2、`submit_wait.mode` 均延期留待 `v5.3.0`），100% 为 P0 正确性修复、历史兼容补齐、安全边界加固与无破坏性兼容修复，严格契合 SemVer Patch 与「短平快、不拖长本版本」目标。
- 发版时按 `AGENTS.md` 统一通过 `pnpm run version:bump` 同步元数据与 `CHANGELOG.md`，并经 `pnpm run version:check` 与 `pnpm run release` 校验通过。
