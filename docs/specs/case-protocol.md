# case-protocol — 4 模板协作状态机、盲审隔离、Worker 直连与控制查询契约

> 覆盖域：`CasePlan` 4 模板状态机（`single` / `consult` / `review_loop` / `salon`）、`TurnContext` 与逻辑返工周期、`ReviewBasis` 三态、`ExitFact` / `ExitEnvelope` 与建议动作表、Review 5 级仲裁、Salon 轮转收敛、完整报告 `ovsr-action` / `ask_peer` / `handover` / 轮内 `peer-mcp`、唯一 `resolveResumePlan`、`overseer_case` 5 动作与 `overseer_query` 10 视图。

## 边界红线

1. **纯协议零 I/O 与完整报告裁决红线**：
   - `compileCasePlan`、`decideReviewGather`、`decideConsultGather`、`decideReworkSettlement`、`decideSalonTurn`、`parseOvsrAction` 与 `resolveResumePlan` 均位于零 `node:*`、零 DOM 的 `@ovsr/protocol`。
   - 所有状态推进与动作解析必须基于完整报告文本，**严禁从预览或自然语言猜测裁决**；报告缺失、截断或落盘失败一律判 `action_parse_incomplete`。
2. **盲审全出口零泄漏与历史遗卷拆分红线**：
   - 未公开盲审集合（`independentReview===true` 的顶层征询 Q 减去同 Case 非 `ask_gather` 广播）由 `buildBlindVisibilityContext` 基于完整 Case 构造，严禁依赖分页切片。
   - 所有 10 个 `overseer_query` 视图、`overseer_wait`、看板与 `source-context` 共用过滤；`artifact` 在磁盘读取前阻断；`reconcile` 拒绝未公开盲审 Run（`STALE_CONTROL/blind_review_pending`）。
   - `blindReviewPending`（含失败遗卷）与 `blockingBlind`（`in_flight` / `ready_to_publish` / `failed_incomplete` / `null`）严格拆分：**失败旧卷持续封存但不禁言后续顾问**，新 Q 广播绝不解封旧 Q。
3. **唯一恢复入口、逻辑周期计费与写权不升级红线**：
   - 恢复方向仅经 Store 控制事务内唯一 `resolveResumePlan` 判定并持久化确认计划，Sidecar 消费确认计划；歧义退出一律 Fail-Closed 报 `INVALID_INPUT/ruling_direction_required`；存在未释放 `unknown` 占位拒绝报 `STALE_CONTROL/unresolved_runs`；**严禁借 `continue` 绕过裁决获取写权**。
   - 同返工周期的 `ask_return`/`handover`/重试继承父 `(stage, cycle)`，不重复消耗 `maxReworks`；`review_loop` 自动/手动返工及生产期直连均强检 `1 + reviewers.length` 完整评审名册配对预算。
4. **Worker 直连深度 1、同树交接停稳与轮内 `peer-mcp` 解耦红线**：
   - `ask_peer` 与 `handover` 仅允许深度 0 且无阻断盲审；`handover` 须先完成前任结算释放并停稳、复核 `running`/segment/无 `unknown` 后再原子移交，同树复用既有工作区（**严禁自动建树、严禁只读升写**）。
   - `--mode=peer` 仅暴露单工具 `ask_peer`，直连既有 Sidecar `POST /v1/peer-ask` 绝不自启 Sidecar；`/v1/peer-ask` **完全脱离父 Run `#runQueues`** 避免死锁，仅扣 1 次预算且无 `returnHold`，子结算绝不独立推进 Case；父停同步撤销凭据、立即唤醒返回 `PARENT_STOPPED` 并级联中断在途子 Run。

## 权威代码与测试锚点

### 纯协议决策与边界投影（`@ovsr/protocol`）
- 计划与回合：`packages/protocol/src/case-plan.ts#compileCasePlan`、`packages/protocol/src/case-plan-members.ts#compileCaseMembers`、`packages/protocol/src/turn-context.ts#computeReworkCycleStats`、`packages/protocol/src/turn-context.ts#inheritTurnContext`
- 动作与退出：`packages/protocol/src/ovsr-action.ts#parseOvsrAction`、`packages/protocol/src/ovsr-action.ts#createOvsrActionScanner`、`packages/protocol/src/exit-boundary.ts#buildProtocolExitFact`、`packages/protocol/src/exit-boundary.ts#buildProtocolExitEnvelope`、`packages/protocol/src/exit-boundary.ts#computeProtocolSuggestedActions`
- 仲裁与恢复：`packages/protocol/src/protocol-decisions.ts#decideReviewGather`、`packages/protocol/src/protocol-decisions.ts#decideConsultGather`、`packages/protocol/src/protocol-decisions.ts#decideReworkSettlement`、`packages/protocol/src/salon-decisions.ts#decideSalonTurn`、`packages/protocol/src/salon-decisions.ts#reconstructSalonRoundVotes`、`packages/protocol/src/resume-plan.ts#resolveResumePlan`

### 存储预留、盲审过滤与 10 视图（`@ovsr/store`）
- 多代理写路径：`packages/store/src/writes-case-multi.ts#startMultiMemberCaseTx`、`packages/store/src/writes-case-multi.ts#publishBroadcastAndReserveTx`、`packages/store/src/writes-advance.ts#settleRunAndAdvanceWithSavepointTx`、`packages/store/src/writes-resume.ts#resumeCaseTx`、`packages/store/src/writes-case-reserve.ts#reserveCaseRunsTx`、`packages/store/src/writes-case-reserve.ts#reserveInlinePeerAskTx`
- 可见性与查询：`packages/store/src/visibility.ts#buildBlindVisibilityContext`、`packages/store/src/visibility.ts#checkArtifactBlindBlock`、`packages/store/src/return-holds.ts#consumeReturnHold`、`packages/store/src/queries-views.ts#queryArtifactView`、`packages/store/src/queries-views.ts#queryListRunsView`、`packages/store/src/queries-views.ts#queryCaseListView`、`packages/store/src/queries-views.ts#queryProjectsView`

### Sidecar 编排、轮内 `peer-mcp` 与 Gate 3 测试（`@ovsr/sidecar` / `@ovsr/mcp` / `tests/`）
- 编排与直连：`packages/sidecar/src/case-engine.ts#CaseEngine`、`packages/sidecar/src/case-engine-multi.ts#settleMultiMemberRun`、`packages/sidecar/src/case-engine-stop.ts#executeStopOrchestration`、`packages/sidecar/src/case-advance.ts#buildMultiSettlementPlan`、`packages/sidecar/src/case-prompt.ts#buildMultiMemberPromptBundle`、`packages/sidecar/src/peer-inline.ts#PeerInlineHub`、`packages/sidecar/src/service-case-multi.ts#handleFullQueryView`
- MCP 与单工具：`packages/mcp/src/peer-server.ts#createPeerMcpServer`、`packages/mcp/src/entry.ts#runMcpCli`、`packages/mcp/src/validation.ts#validateCaseInput`、`packages/mcp/src/validation.ts#validateQueryInput`、`packages/mcp/src/wait-validate.ts#buildCompactExit`
- 测试套件：`tests/unit/protocol/w3a-collaboration-protocol.test.ts`、`tests/unit/protocol/w3a-rework-regressions.test.ts`、`tests/integration/w3a-store-savepoint-visibility.test.ts`、`tests/integration/gate3-collaboration-kernel.test.ts`、`tests/system/gate3-peer-mcp-and-bundle.test.ts`

## 核心契约表

### 1. 4 模板默认参数与自主闭环状态机

| 模板 | 人数 | 默认 `maxRuns` | 默认 `startMode` | 默认 `independentReview` | 默认 `peerMode` | 状态推进与收敛规则 |
| :--- | :---: | :---: | :--- | :---: | :--- | :--- |
| `single` | 1 | 1 | `sequential` | `false` | `end_turn` | 有效 `complete` → `closed/converged/single_completed`；发送前取消退预算关案 |
| `consult` | 1–8 | 8 | `blind_parallel` | `false` | `inline` | 全员只读并行；仅 `independentReview===true` 形成盲审；齐卷落 `waiting/converged/consult_gathered` |
| `review_loop` | 2–8 | 12 | `sequential` | `true` | `inline` | 严格互斥分区 `author/write` + `reviewer/read` + `advisor/read`；同段闭环 `I1 → R1 → I2 → R2`，评审强制盲审 |
| `salon` | 2–8 | 12 | `blind_parallel` | `false` | `inline` | `advisor/read` 不计票；`salon_blind` 绝不收敛；`unanimous` 须同公开轮参与席全员显式 `complete`（隐式完成与回绕清票，跨段可恢复票） |

### 2. `TurnContext`、`ExitFact` / `suggestedActions` 与 `blockingBlind` 三态

| 结构 / 分支 | 封闭键集 / 判定条件 | 强制语义与输出 |
| :--- | :--- | :--- |
| `TurnContext` | `stage, via, originRunId, deliveryPostId, solicitPostId, broadcastPostId, cycle, round` | `stage ∈ {single,consult,implement,review,rework,salon_blind,salon_turn}`；`ask_return`/`handover` 严格继承父 `(stage, cycle)` |
| `ExitFact` | 顶层仅 `class, reason, anchor`；`anchor` 仅 8 白名单键（仅 `stage` 必填） | 严禁落账 `round`/`via`/正文/预览/路径/计数/建议动作；`running.exit = null` |
| `suggestedActions`（`converged`） | `review_approved` / 其他收敛 | `close, resume:rework`；其余收敛为 `close, resume`（有未释放 `unknown` 先插 `release` 再截断 `<= 3`） |
| `suggestedActions`（`needs_ruling`） | 返工争议/无变化/缺 `outcome`/盲审或多人 `ask_human`；`review_incomplete`/`review_unverified`；`blind_review_pending` | 依次为 `resume:rework, resume:review, close`、`resume:review, close`、`resume:publish, close`（可公开时）；其余 `resume, close` |
| `suggestedActions`（`fault`/`interrupted`） | 故障、取消与暂停 | `resume, close`；`wait` 精简投影仅保留 `class, reason, anchor, suggestedActions`，旧段 `superseded` 绝不借用新段 `exit` |
| `blockingBlind` 三态 | `in_flight`（`blocked=true`）/ `ready_to_publish`（`blocked=true`）/ `failed_incomplete`（`blocked=false`） | `failed_incomplete` 持续封存旧答卷，但不禁言后续顾问与新独立评审；仅 `ready_to_publish` 允许 `next='publish'` |

### 3. Review 5 级固定仲裁与返工 `ReviewBasis` 三态

| 优先级 / 模式 | 命中条件 | 结算决策与退出原因 |
| :--- | :--- | :--- |
| Review 1 级 | 任一回复 `actionError` | `needs_ruling / action_parse_incomplete`（优先）或 `invalid_action` |
| Review 2 级 | 任一有效 `ask_human` | `needs_ruling / ask_human`（锚点仅收集 `questionPostIds` 与 `askerMemberIds`） |
| Review 3 级 | 空答卷、缺/非法 `outcome` 或 `unverified` | `needs_ruling / review_unverified` |
| Review 4 级 | 任一 `changes_requested` | 检 `reworksUsed >= maxReworks` → `max_reworks_reached`；再检 `remainingRuns < 1+reviewers.length` → `budget_exhausted`；否则自动返工 |
| Review 5 级 | 全员显式 `approve` | `reviewBasis.kind==='unavailable'` 降为 `review_unverified`，否则 `waiting/converged/review_approved` |
| 返工 `live` | `direct` 工作区（保留 `workspaceId`/`scope`） | 须显式 `outcome='changed'`，漏写判 `rework_outcome_missing`，严禁伪造零变更统计 |
| 返工 `frozen` | `worktree`/`reuse` 写交付逐项对比上版 | 有真实变化允许省略 `outcome`；零变更或逐项同前版判 `rework_no_change`（即使声称 `changed`） |
| 返工 `unavailable` | 证据缺失、读盘失败或截断致对比不可成立 | 禁止自动复审与推进 `current_v`，落 `needs_ruling / review_unverified` |

### 4. `ovsr-action`、回合末直连与轮内 `peer-mcp`

| 机制 | 封闭入参 / 约束 | 记账、预算与故障语义 |
| :--- | :--- | :--- |
| `ovsr-action` | 唯一末尾顶层围栏，JSON `<= 8192B`，块后仅空白；4 封闭动作 `ask_peer`/`handover`/`ask_human`/`complete` | 文本 `<= 2000`、`refs <= 16×512`、`options <= 5×200`；`review` 仅 `{approve,changes_requested,unverified}`，`rework` 仅 `{changed,disputed,no_change}` |
| 回合末 `ask_peer` | 深度 0、无阻断盲审、`to` 属 `canAsk` 白名单（1–8 项去重） | 原子预扣 `N+1` 并写 `return_holds_json[askPostId]=1`；齐卷写 `ask_gather` 并由 `ask_return` 消费 hold；缺卷无在途退 hold 落 `peer_ask_incomplete` |
| 回合末 `handover` | 深度 0、单目标属 `canHandover`、写交接须目标为 `producer` | 前任先结算释放停稳，复核 `running`/segment/无 `unknown` 后原子创建交接帖与后继，复用同工作区 |
| 轮内 `peer-mcp` | `--mode=peer` 仅暴露 `ask_peer(to<=64, question 1..4000, refs<=16×512)` | 仅扣 1 预算无 hold、`sourceRunId=null`；等 `min(90s, 父余期)`（HTTP 95s）；超 64 KiB 截断披露；父停即刻返 `PARENT_STOPPED` 并级联中断子 Run |

### 5. `resolveResumePlan` 自动推导与 `overseer_case` 5 动作

| 动作 / 场景 | 前置与入参约束 | 核心路由与不变量 |
| :--- | :--- | :--- |
| `case(start)` | 4 模板、`brief 1..32768`、`members 1..8`、`projectId`/`projectPath` 互斥 | 原子写 Case + `control(start)` + 初始征询 + N Runs，`revision=1, segment=1` |
| `case(pause)` | 非 `closed`、`expectedRevision` 校验 | 转 `waiting/interrupted`（非法 reason 归 `paused`），不主动杀进程 |
| `case(resume)` | 仅 `waiting`、零 `unresolvedRunIds`、`extraRuns=0..32`、`targetMembers=1..8` | 省略 `next` 遇歧义必报 `ruling_direction_required`；`rework` 强绑同案同当前 V 真实评审 `gather`；`publish` 仅在 `ready_to_publish` 原子解封零新 Run |
| `case(close)` | 非 `closed`、零未释放 `unknown`、可选 `summary`/`acceptVersion`/`reviewId` | 仅同案可见有效 `delivery` Post 更新 `currentV`，Run 引用不改 V；严禁绕过盲审屏蔽 |
| `case(release)` | 同案非活跃 `runId`、`confirmedStopped` 仅显式 `false` 拒绝 | 校验工作区与写占位归属，记录显式释放事实，不篡改 Run 终态或 Case 段号 |

### 6. `overseer_query` 10 视图单一盲审投影矩阵

| `view` | 关键入参 | 投影输出与盲审边界 |
| :--- | :--- | :--- |
| `projects` | `includeActivity?`, `includeWorkers?` | 返回 `projects[]` + `workspaces[]`，可选附活跃/工作树计数与 Workers 能力快照 |
| `list` | `projectId?`, `conversationId?`, `adapter?`, `status?`, `threadId?`, `detail?`, `limit=1..50`, `cursor?` | `compact` 默认 12 条按 6144B 缩页重算游标；外部按 `threadId` 过滤排除隐藏盲审 Run 防侧信道 |
| `status` | `runId` | 返回运行状态投影；仅可见且持久化绑定的 `codex-gpt` 附 `threadId`，隐藏 Run 掩蔽 `activityText` |
| `detail` | `runId` | 经盲审过滤的完整 Run + `projectId`/`projectRoot`/`workspace`；隐藏时清空 `input`/`binding`/`result` |
| `artifact` | `runId` / `postId` 二选一，`kind=report\|diff`，`offset>=0`，`limit=4..65536` | UTF-8 码点对齐字节分页；**磁盘读取前先经盲审拦截**，隐藏时返 `content=null, hidden=true` |
| `request` | `requestId` | 还原原始受理回执，外部视角剥离 `canonicalIntent` 与敏感会话键 |
| `reconcile` | `runId` | 仅持久化且已绑定 `threadId` 的 `codex-gpt` 可用；未公开盲审 Run 拒绝报 `blind_review_pending` |
| `case_list` | `projectId?`, `conversationId?`, `state?`, `template?`, `detail?`, `limit=1..50`, `cursor?` | `compact` 默认 12 条按 6144B 缩页重算游标（不含完整 V/Q） |
| `case_status` | `caseId` | 输出 `state/revision/segment/waitId/remainingRuns/currentV/currentQ/blindReviewPending/blockingBlind/unresolvedRunIds/exit` |
| `case_detail` | `caseId`, `afterPostId>=0`, `limit=1..500`, `detail=compact\|full` | `full` 含 `posts`/`runs`/`workspaces`/`returnHolds`；`compact` 取当前分页结果末 12 帖，成员剥离敏感键 |

### 7. Gate 3 必打穿事故接缝清单（W3A + W3B）

| 验收接缝 | 权威实现锚点 | 实证测试锚点 |
| :--- | :--- | :--- |
| 自主 `review_loop` 闭环、`rework_no_change`/`rework_outcome_missing`、配对预算与 `ReviewBasis` 三态 | `packages/protocol/src/protocol-decisions.ts#decideReviewGather`、`packages/sidecar/src/case-advance.ts#buildMultiSettlementPlan` | `tests/integration/gate3-collaboration-kernel.test.ts` |
| 盲审齐卷前全 10 视图（含 `artifact` 读盘前拦截）与 `wait` 零泄漏 + 历史失败盲审拆分 | `packages/store/src/visibility.ts#buildBlindVisibilityContext`、`packages/store/src/queries-views.ts#queryArtifactView` | `tests/integration/w3a-store-savepoint-visibility.test.ts`、`tests/integration/gate3-collaboration-kernel.test.ts` |
| `salon` `unanimous` 同轮全员显式 `complete` 收敛（顾问不计票、盲写不收敛、隐式清票） | `packages/protocol/src/salon-decisions.ts#decideSalonTurn`、`packages/sidecar/src/case-advance.ts#buildMultiSettlementPlan` | `tests/unit/protocol/w3a-collaboration-protocol.test.ts`、`tests/integration/gate3-collaboration-kernel.test.ts` |
| `ask_peer` 深度 1 / `N+1` / `return_holds_json` 返航与同树停稳 `handover` | `packages/sidecar/src/case-advance-helpers.ts#buildAskPeerReservation`、`packages/sidecar/src/case-engine-multi.ts#settleMultiMemberRun` | `tests/integration/gate3-collaboration-kernel.test.ts` |
| `SAVEPOINT` 故障注入、`resolveResumePlan` 歧义 Fail-Closed 与 `publish` 原子解封 | `packages/store/src/writes-advance.ts#settleRunAndAdvanceWithSavepointTx`、`packages/store/src/writes-resume.ts#resumeCaseTx` | `tests/integration/gate3-collaboration-kernel.test.ts` |
| 真实 `--mode=peer` 仓外静包无死锁问答（含 64 KiB 截断）与父停级联 `PARENT_STOPPED` | `packages/mcp/src/peer-server.ts#createPeerMcpServer`、`packages/sidecar/src/peer-inline.ts#PeerInlineHub` | `tests/system/gate3-peer-mcp-and-bundle.test.ts` |

## 变更决策与待偿债务

### 已定架构决策
- **彻底消除 `fallbackPrepareCaseContext`**：所有 4 模板、返工、沙龙、直连问询与交接回合统一经 `packages/sidecar/src/case-prompt.ts#buildMultiMemberPromptBundle` 调用 `@ovsr/drivers` 权威 `prepareCaseContext`，确保盲审隔离与 `entryPaths` 贯通零分叉。
- **窄权限放行支持白名单目标校验**：`PeerToolApprovalRule` 在保留 `expectedArgs` 精确深度比对的同时扩展 `allowedTargets` 封闭白名单校验，使真实 ACP 驱动在轮内动态问询时仍严守最小权限放行。
- **双端物理隔离零 SQLite**：`packages/mcp/src/peer-server.ts` 仅依赖 `@ovsr/protocol` 与 `@ovsr/platform` 的 `IpcClient` 直连 `/v1/peer-ask`（无 `reconnect`、绝不自启 Sidecar），由 `scripts/build.ts` 的 `metafile` + AST 断言强验证编入 `run-mcp.mjs` 且零 `node:sqlite`。

### 待偿债务（随后续波次清偿）
- **Codex 实时 `reconcile` 驱动对账与三驱动齐平**：位置 `packages/sidecar/src/service-case-multi.ts#handleFullQueryView`（Wave 3 已完成盲审/持久化/线程绑定门禁与账本观测返回）；偿还条件：Wave 4 落地 `codex-gpt` 驱动后接入实时外部线程对账并删行。
- **看板投影与 10 工具完整 Desktop 增配**：位置 `packages/mcp/src/entry.ts#createMcpServer`（Wave 3 已贯通 5 无头核心工具全量 4 模板 / 5 动作 / 10 视图与 `--mode=peer`）；偿还条件：Wave 5 补齐剩余 5 个 Desktop 增配工具与纯浏览器看板并删行。
