# case-protocol — 4 模板协作状态机、盲审隔离、Desktop 10 工具与看板投影契约

> 覆盖域：`CasePlan` 4 模板状态机（`single` / `consult` / `review_loop` / `salon`）、`TurnContext` 与逻辑返工周期、`ReviewBasis` 三态、`ExitFact` / `ExitEnvelope` 与建议动作表、Review 5 级仲裁、Salon 轮转收敛、完整报告 `ovsr-action` / `ask_peer` / `handover` / 轮内 `peer-mcp`、唯一 `resolveResumePlan`、`overseer_case` 5 动作、`overseer_query` 10 视图、Desktop 增配 5 工具（合共 10 工具）、`submit_wait` 512 KiB 4 步裁剪、Store 看板双重遮罩/双游标投影及 React 19 纯浏览器看板 UI 交互契约。

## 边界红线

1. **纯协议零 I/O 与完整报告裁决红线**：
   - `compileCasePlan`、`decideReviewGather`、`decideConsultGather`、`decideReworkSettlement`、`decideSalonTurn`、`parseOvsrAction` 与 `resolveResumePlan` 均位于零 `node:*`、零 DOM 的 `@ovsr/protocol`。
   - 所有状态推进与动作解析必须基于完整报告文本，**严禁从预览或自然语言猜测裁决**；报告缺失、截断或落盘失败一律判 `action_parse_incomplete`。
2. **盲审全出口零泄漏、临时线程清洗与历史遗卷拆分红线**：
   - 未公开盲审集合（`independentReview===true` 的顶层征询 Q 减去同 Case 非 `ask_gather` 广播）由 `buildBlindVisibilityContext` 基于完整 Case 构造，严禁依赖分页切片。
   - 10 个 `overseer_query` 视图、`overseer_wait`、看板全出口与 `source-context` 共用过滤；`artifact` 在磁盘读取前阻断；`reconcile` 与 `open_scene` 拒绝未公开盲审 Run（`STALE_CONTROL/blind_review_pending`）。
   - `blindReviewPending`（含失败遗卷）与 `blockingBlind`（`in_flight` / `ready_to_publish` / `failed_incomplete` / `null`）严格拆分：**失败旧卷持续封存但不禁言后续顾问**，新 Q 广播绝不解封旧 Q。
   - Store 看板 Run 投影严格遵循**先盲审白名单投影 → 再经 `sanitizeEphemeralBoardRun` 清洗临时轮 → 最后展开看板装饰**；临时轮在 `starting` 即识别、禁亮现场、删除顶层与嵌套 `binding.threadId` 及 `codex-thread:` `sessionKey`。
   - UI 层执行二次盲审防泄：绝不渲染隐藏 Run/Post 正文、工具、证据、警告及产物入口；盲审关联答卷即便缺 `hidden` 标记也必须强制屏蔽；等待面板仅提取最新可见 `ask_human.question`。
3. **唯一恢复入口、逻辑周期计费、写权不升级与独立占位核查红线**：
   - 恢复方向仅经 Store 控制事务内唯一 `resolveResumePlan` 判定并持久化确认计划；歧义退出一律 Fail-Closed 报 `INVALID_INPUT/ruling_direction_required`；存在未释放 `unknown` 占位拒绝报 `STALE_CONTROL/unresolved_runs`；**严禁借 `continue` 绕过裁决获取写权**。
   - 同返工周期的 `ask_return`/`handover`/重试继承父 `(stage, cycle)`，不重复消耗 `maxReworks`；`review_loop` 自动/手动返工及生产期直连均强检 `1 + reviewers.length` 完整评审名册配对预算。
   - UI 独立占位区（`.ov-case-occupancy`）展示未释放 `unknown`、额外 `unresolvedRunIds`（顶层空数组具明确清除语义）及遗留 `writerRunId`，仅提示确认停稳后在主对话显式 `release`，**严禁自动清除**。
4. **Worker 直连、轮内 `peer-mcp`、Desktop 10 工具与预算保底红线**：
   - `ask_peer` 与 `handover` 仅允许深度 0 且无阻断盲审；`handover` 须先完成前任结算释放并停稳再原子移交，复用同工作区（严禁自动建树、严禁只读升写）。
   - `--mode=peer` 仅暴露单工具 `ask_peer`，直连既有 Sidecar `POST /v1/peer-ask` 绝不自启 Sidecar；完全脱离父队列避免死锁，仅扣 1 预算无 `returnHold`，父停即刻返回 `PARENT_STOPPED` 并级联中断子 Run。
   - 主 MCP `tools/list` 无条件恒列 10 规范工具，`resources/list` 唯一返回看板资源，`resources/read` 严格读 `${PLUGIN_ROOT}/dist/board.html`（零 Sidecar 拉起、10 MiB/空白门禁）；`wait`/`submit_wait` 严禁注册为 Sidecar IPC op；普通工具受 512 KiB 门禁限制，`submit_wait` 4 步裁剪保底回执绝不被外层普通门禁覆盖。

## 权威代码与测试锚点

### 纯协议决策、边界投影与 UI 只读白名单（`@ovsr/protocol`）
- 计划与回合：`packages/protocol/src/case-plan.ts#compileCasePlan`、`packages/protocol/src/case-plan-members.ts#compileCaseMembers`、`packages/protocol/src/turn-context.ts#computeReworkCycleStats`、`packages/protocol/src/turn-context.ts#inheritTurnContext`
- 动作与退出：`packages/protocol/src/ovsr-action.ts#parseOvsrAction`、`packages/protocol/src/ovsr-action.ts#createOvsrActionScanner`、`packages/protocol/src/exit-boundary.ts#buildProtocolExitFact`、`packages/protocol/src/exit-boundary.ts#buildProtocolExitEnvelope`、`packages/protocol/src/exit-boundary.ts#computeProtocolSuggestedActions`
- 仲裁与恢复：`packages/protocol/src/protocol-decisions.ts#decideReviewGather`、`packages/protocol/src/protocol-decisions.ts#decideConsultGather`、`packages/protocol/src/protocol-decisions.ts#decideReworkSettlement`、`packages/protocol/src/salon-decisions.ts#decideSalonTurn`、`packages/protocol/src/resume-plan.ts#resolveResumePlan`
- 工具与 UI 白名单：`packages/protocol/src/tools.ts#buildCanonicalToolDefinitions`、`packages/protocol/src/tool-schemas.ts#QUERY_TOOL_SCHEMA`、`packages/protocol/src/tool-schemas.ts#CASE_START_COLLAB_PROPERTIES`、`packages/protocol/src/tool-schemas.ts#CONVERSATION_ID_WRITE_SCHEMA`、`packages/protocol/src/conversation-id.ts#CONVERSATION_ID_PATTERN`、`packages/protocol/src/conversation-id.ts#sanitizeConversationId`、`packages/protocol/src/conversation-id.ts#assertOptionalConversationId`、`packages/protocol/src/conversation-id.ts#extractActorConversationId`、`packages/protocol/src/query-views.ts#QUERY_VIEW_ALLOWED_KEYS`、`packages/protocol/src/query-views.ts#findDisallowedQueryKeys`、`packages/protocol/src/ui.ts#CANONICAL_DRIVER_IDS`、`packages/protocol/src/ui.ts#BOARD_TOOL_NAMES`、`packages/protocol/src/ui.ts#BOARD_EXIT_CLASS_META`、`packages/protocol/src/ui.ts#SUGGESTED_ACTION_LABELS`、`packages/protocol/src/ui.ts#parseUnifiedDiff`、`packages/protocol/src/ui.ts#reconstructSalonRoundVotes`（并自 `./drivers.ts` 重导出 `ReviewBasis` / `WorktreeScopeGap` 类型）、`packages/protocol/src/errors.ts#buildMcpErrorResultBranch`

### 存储写路径、盲审过滤与双游标看板查询（`@ovsr/store`）
- 多代理写路径：`packages/store/src/writes-case-multi.ts#startMultiMemberCaseTx`、`packages/store/src/writes-advance.ts#settleRunAndAdvanceWithSavepointTx`、`packages/store/src/writes-resume.ts#resumeCaseTx`、`packages/store/src/writes-case-reserve.ts#reserveCaseRunsTx`、`packages/store/src/writes-case-reserve.ts#reserveInlinePeerAskTx`
- 可见性与 10 视图：`packages/store/src/visibility.ts#buildBlindVisibilityContext`、`packages/store/src/visibility.ts#checkArtifactBlindBlock`、`packages/store/src/queries-views.ts#queryArtifactView`、`packages/store/src/queries-views.ts#queryListRunsView`、`packages/store/src/queries-views.ts#queryCaseListView`
- 看板投影与双游标：`packages/store/src/board-projection.ts#projectBoardRun`、`packages/store/src/board-projection.ts#sanitizeEphemeralBoardRun`、`packages/store/src/board-projection.ts#projectCompactCase`、`packages/store/src/board-queries.ts#listBoardRead`、`packages/store/src/board-queries.ts#queryBoardRunDetailRead`、`packages/store/src/board-queries.ts#queryBoardCaseDetailRead`、`packages/store/src/board-artifact.ts#queryBoardArtifactSliceRead`

### Sidecar 编排、MCP 10 工具、看板 UI 与 Gate 3 / Gate 5 测试
- Sidecar 编排与看板服务：`packages/sidecar/src/case-engine.ts#CaseEngine`、`packages/sidecar/src/dispatch-parse.ts#resolveRunThreadTitle`、`packages/sidecar/src/dispatch-parse.ts#deriveFallbackProjectName`、`packages/sidecar/src/case-advance.ts#buildMultiSettlementPlan`、`packages/sidecar/src/case-advance-gather.ts#planGatherStageAdvance`、`packages/sidecar/src/case-advance-history.ts#extractSalonHistory`、`packages/sidecar/src/case-prompt.ts#buildMultiMemberPromptBundle`、`packages/sidecar/src/peer-inline.ts#PeerInlineHub`、`packages/sidecar/src/board-service.ts#handleOpenBoard`、`packages/sidecar/src/board-service.ts#handleBoardList`、`packages/sidecar/src/board-service.ts#handleBoardDetail`、`packages/sidecar/src/scene.ts#handleOpenScene`
- MCP 10 工具与预算：`packages/mcp/src/entry.ts#createMcpServer`、`packages/mcp/src/board-mcp.ts#readBoardHtmlResource`、`packages/mcp/src/wait-projection.ts#projectCaseWaitItem`、`packages/mcp/src/submit-wait.ts#runSubmitWaitOrchestrator`、`packages/mcp/src/wait-budget.ts#fitWaitOutputToBudget`、`packages/mcp/src/wait-budget.ts#enforceNormalRpcBudget`、`packages/mcp/src/peer-server.ts#createPeerMcpServer`
- 纯浏览器看板 UI：`packages/ui/src/react-mount.tsx#mountReactBoard`、`packages/ui/src/board-lifecycle.ts#attachBoardLifecycle`、`packages/ui/src/state-model.ts#resetBoardSessionState`、`packages/ui/src/request-guard.ts#captureRequestContext`、`packages/ui/src/case-merge.ts#compareCaseAuthority`、`packages/ui/src/state-store.ts#mergeBoardSnapshot`、`packages/ui/src/run-merge.ts#mergeListRunIntoCachedDetail`、`packages/ui/src/run-merge.ts#buildActiveCaseRunsFingerprint`、`packages/ui/src/controller.ts#createBoardController`、`packages/ui/src/controller-ui-actions.ts#createBoardControlAndViewHandlers`、`packages/ui/src/rpc-queue.ts#createBoardRpcQueue`、`packages/ui/src/host-context.ts#attachHostModelContext`、`packages/ui/src/template-visuals.ts#deriveBlockingBlindVisual`、`packages/ui/src/review-loop-visuals.ts#deriveReviewLoopRail`、`packages/ui/src/salon-visuals.ts#deriveSalonConsensusMatrix`、`packages/ui/src/run-observability.ts#deriveToolEventsSummary`、`packages/ui/src/run-observability.ts#deriveAgyUsageSummaryDisplay`、`packages/ui/src/run-observability.ts#deriveRunDiagnostics`、`packages/ui/src/review-basis.ts#deriveRunReviewBasis`、`packages/ui/src/review-basis.ts#deriveRunDiffTabMode`、`packages/ui/src/review-basis-delivery.ts#deriveCaseDeliverySummary`、`packages/ui/src/components/ReviewBasisSection.tsx#ReviewBasisSection`、`packages/ui/src/components/ReviewBasisSection.tsx#CaseDeliverySummarySection`、`packages/ui/src/components/CaseDetailView.tsx#CaseDetailView`、`packages/ui/src/components/CaseTemplateVisuals.tsx#CaseTemplateVisuals`、`packages/ui/src/components/RunDetailView.tsx#RunDetailView`、`packages/ui/src/components/RunOverviewTab.tsx#RunOverviewTab`、`packages/ui/src/components/DiffViewer.tsx#DiffViewer`、`packages/ui/src/markdown-ast.ts#parseMarkdownAst`
- 分级测试套件：`tests/unit/protocol/w3a-collaboration-protocol.test.ts`、`tests/unit/protocol/blind-resume-and-salon-continuity.test.ts`、`tests/integration/gate3-collaboration-kernel.test.ts`、`tests/integration/case-large-post-history.test.ts`、`tests/integration/debt-audit-sidecar-store.test.ts`、`tests/system/gate3-peer-mcp-and-bundle.test.ts`、`tests/unit/mcp/w5a-submit-wait-budget.test.ts`、`tests/integration/w5a-board-projection-and-mcp.test.ts`、`tests/unit/ui/board.test.ts`、`tests/unit/ui/board-state-and-cards.test.ts`、`tests/unit/ui/session-reset-and-guard.test.ts`、`tests/unit/ui/wave4-observability.test.ts`、`tests/unit/ui/wave4-template-regressions.test.ts`、`tests/unit/ui/wave4-runtime-hardening.test.ts`、`tests/unit/ui/review-basis.test.ts`、`tests/unit/ui/review-basis-regressions.test.ts`、`tests/integration/ui-react-board.test.ts`、`tests/integration/ui-react-wave4.test.ts`、`tests/integration/ui-react-wave4-hardening.test.ts`、`tests/integration/ui-react-review-basis.test.ts`、`tests/integration/gate5-board-ui-and-projection.test.ts`

## 核心契约表

### 1. 4 模板默认参数与自主闭环状态机

| 模板 | 人数 | 默认 `maxRuns` | 默认 `startMode` | 默认 `independentReview` | 默认 `peerMode` | 状态推进与收敛规则 |
| :--- | :---: | :---: | :--- | :---: | :--- | :--- |
| `single` | 1 | 1 | `sequential` | `false` | `end_turn` | 有效 `complete` → `closed/converged/single_completed`；发送前取消退预算关案 |
| `consult` | 1–8 | 8 | `blind_parallel` | `false` | `inline` | 全员只读并行；仅 `independentReview===true` 形成盲审；齐卷落 `waiting/converged/consult_gathered` |
| `review_loop` | 2–8 | 12 | `sequential` | `true` | `inline` | 严格互斥分区 `author/write` + `reviewer/read` + `advisor/read`；同段闭环 `I1 → R1 → I2 → R2`，评审强制盲审 |
| `salon` | 2–8 | 12 | `blind_parallel` | `false` | `inline` | `advisor/read` 不计票；`salon_blind` 绝不收敛；`unanimous` 须同公开轮参与席全员显式 `complete`（隐式与回绕清票，跨段可恢复） |

### 2. `TurnContext`、`ExitFact`、Review 5 级仲裁与 `ReviewBasis` 三态

| 结构 / 优先级 | 命中条件 / 封闭约束 | 结算决策与退出语义 |
| :--- | :--- | :--- |
| `TurnContext` | `stage, via, originRunId, deliveryPostId, solicitPostId, broadcastPostId, cycle, round` | `stage ∈ {single,consult,implement,review,rework,salon_blind,salon_turn}`；`ask_return`/`handover` 严格继承父 `(stage, cycle)`，不重复消耗 `maxReworks` |
| `ExitFact` | 顶层仅 `class, reason, anchor`；`anchor` 仅 8 白名单键（仅 `stage` 必填） | 严禁落账 `round`/`via`/正文/预览/路径/计数/建议动作；`running.exit = null` |
| `suggestedActions`（`converged`） | `review_approved` / 其他收敛 | `close, resume:rework`；其余收敛为 `close, resume`（存在未释放 `unknown` 时先插 `release` 再截断 `<= 3`） |
| `suggestedActions`（`needs_ruling`） | 返工争议/无变化/缺 `outcome`/多人 `ask_human`；`review_incomplete`/`review_unverified`；`blind_review_pending` | 依次为 `resume:rework, resume:review, close`、`resume:review, close`、`resume:publish, close`（可公开时）；其余 `resume, close` |
| `suggestedActions`（`fault`/`interrupted`） | 故障、取消与暂停 | `resume, close`；`wait` 精简投影仅保留 `class, reason, anchor, suggestedActions`，旧段 `superseded` 绝不借用新段 `exit` |
| `blockingBlind` 三态 | `in_flight`（`blocked=true`）/ `ready_to_publish`（`blocked=true`）/ `failed_incomplete`（`blocked=false`） | 按当前实际征询帖判定盲审与公开标记；`failed_incomplete` 持续封存旧答卷但不污染后续公开/开放 Q；仅 `ready_to_publish` 允许 `next='publish'`；`salon` 顾问席保留 `lastSeatIndex` 且中段盲写后切入 `maxSalonTurnRound + 1` |
| Review 1 级 | 任一回复 `actionError` | `needs_ruling / action_parse_incomplete`（优先）或 `invalid_action` |
| Review 2 级 | 任一有效 `ask_human` | `needs_ruling / ask_human`（锚点仅收集 `questionPostIds` 与 `askerMemberIds`） |
| Review 3 级 | 空答卷、缺/非法 `outcome` 或 `unverified` | `needs_ruling / review_unverified` |
| Review 4 级 | 任一 `changes_requested` | 检 `reworksUsed >= maxReworks` → `max_reworks_reached`；再检 `remainingRuns < 1+reviewers.length` → `budget_exhausted`；否则自动返工 |
| Review 5 级 | 全员显式 `approve` | `reviewBasis.kind==='unavailable'` 降为 `review_unverified`，否则 `waiting/converged/review_approved` |
| `ReviewBasis` 三态 | `live`（`direct`）/ `frozen`（`worktree`/`reuse`）/ `unavailable` | `live` 漏写 `changed` 判 `rework_outcome_missing`；`frozen` 零变更判 `rework_no_change`；`unavailable` 禁自动复审 |
| `ovsr-action` & 直连 | 唯一末尾围栏 JSON `<= 8192B`，4 封闭动作 `ask_peer`/`handover`/`ask_human`/`complete` | 回合末 `ask_peer` 预扣 `N+1` 写 `return_holds_json`；轮内 `peer-mcp` 仅扣 1 预算无 hold、64 KiB 截断披露、父停级联 `PARENT_STOPPED` |

### 3. `overseer_case` 5 动作与 `overseer_query` 10 视图单一盲审投影矩阵

| 动作 | 前置与入参约束 | 核心路由与不变量 |
| :--- | :--- | :--- |
| `case(start)` | 4 模板、`brief 1..32768`、`members 1..8`、`projectId`/`projectPath` 互斥 | 原子写 Case + `control(start)` + 初始征询 + N Runs，`revision=1, segment=1` |
| `case(pause)` | 非 `closed`、`expectedRevision` 校验 | 转 `waiting/interrupted`（非法 reason 归 `paused`），不主动杀进程 |
| `case(resume)` | 仅 `waiting`、零 `unresolvedRunIds`、`extraRuns=0..32`、`targetMembers=1..8`、`reason?` | 省略 `next` 遇歧义报 `ruling_direction_required`；`rework` 强绑同案同当前 V 真实评审 `gather`；`publish` 仅在 `ready_to_publish` 原子解封零新 Run；可选 `reason` 落盘 `control(resume)` 帖并在幂等重放恢复 |
| `case(close)` | 非 `closed`、零未释放 `unknown`、可选 `summary`/`acceptVersion`/`reviewId` | 仅同案可见有效 `delivery` Post 更新 `currentV`，Run 引用不改 V；严禁绕过盲审屏蔽 |
| `case(release)` | 同案非活跃 `runId`、`confirmedStopped` 仅显式 `false` 拒绝 | 校验工作区与写占位归属，记录显式释放事实，不篡改 Run 终态或 Case 段号 |

| `query` 视图 | 关键入参 | 投影输出与盲审边界 |
| :--- | :--- | :--- |
| `projects` | `projectId?`, `projectPath?`, `includeActivity?`, `includeWorkers?`（由 `QUERY_VIEW_ALLOWED_KEYS` 唯一约束，跨视图错传报 `-32602`） | 返回 `projects[]` + `workspaces[]` + 顶层只读 `callerConversationId: string \| null`（从 MCP `_meta` 经 `extractActorConversationId` 提取；同 IPC 代旧 Sidecar 复用过渡期可能缺字段），传 `projectPath` 时按工作区筛选并附 `focusPath`，可选附活跃/工作树计数与 Workers 能力快照 |
| `list` | `caseId?`, `projectId?`, `projectPath?`, `conversationId?`, `adapter?`, `status?`, `threadId?`, `detail?`/`projection?`, `limit=1..50`, `cursor?` | `caseId` 在 SQL 分页前过滤（Sidecar 直连同步强校验非空串）；`compact` 与 `full`（列表专属 `FullRunListItem`，不改动 `status`/`detail` 共享 `RunStatusView`）经盲审过滤后均附所属 Case 创建归属 `conversationId: string \| null`（仅作账本创建联系线索，与看板隐藏 Run 保留归属一致）；`compact` 默认 12 条按 6144B 缩页重算游标（严禁截断 `conversationId`，单条不可裁字段本身超预算时在外层 512 KiB 可交付 RPC 限额内保留完整项并推进游标）；外部按 `threadId` 过滤排除隐藏盲审与临时轮防侧信道 |
| `status` | `runId` | 返回运行状态投影（不新增 `conversationId`）；仅可见且持久化绑定的 `codex-gpt` 附 `threadId`，隐藏 Run 掩蔽 `activityText` |
| `detail` | `runId` | 经盲审过滤的完整 Run + `projectId`/`projectRoot`/`workspace`（不新增 `conversationId`）；隐藏时清空 `input`/`binding`/`result` |
| `artifact` | `runId` / `postId` 二选一，`kind=report\|diff`，`offset>=0`，`limit=4..65536` | UTF-8 码点对齐字节分页；**磁盘读取前先经盲审拦截**，隐藏时返 `content=null, hidden=true` |
| `request` | `requestId` | 还原原始受理回执，外部视角剥离 `canonicalIntent` 与敏感会话键 |
| `reconcile` | `runId` | 仅持久化且已绑定 `threadId` 的 `codex-gpt` 可用；未公开盲审 Run 拒绝报 `blind_review_pending` |
| `case_list` | `projectId?`, `projectPath?`, `conversationId?`, `state?`, `template?`, `detail?`/`projection?`, `limit=1..50`, `cursor?` | `compact` 与 `full` 均附创建归属 `conversationId: string \| null`（仅作账本创建联系线索）；`compact` 默认 12 条按 6144B 缩页重算游标（不含完整 V/Q，严禁截断 `conversationId`） |
| `case_status` | `caseId` | 输出 `conversationId/state/revision/segment/waitId/remainingRuns/currentV/currentQ/blindReviewPending/blockingBlind/unresolvedRunIds/exit`（`conversationId` 为账本创建归属线索，非实时持锁或鉴权证明） |
| `case_detail` | `caseId`, `afterPostId>=0`, `limit=1..500`, `detail`/`projection=compact\|full` | `full` 含 `posts`/`runs`/`workspaces`/`returnHolds`；`compact` 取当前分页结果末 12 帖，成员剥离敏感键 |

### 4. Store 看板双重遮罩、双游标分页与 Desktop 增配 5 工具

| 工具 / 机制 | 可见性 / 执行位置 | 精确入参、分页与投影契约 |
| :--- | :--- | :--- |
| `overseer_open_board` | `["model","app"]` / IPC 读 | 严格 `{}`；`entrypoints` 含 `global`/`aux_pane`（`hideFloatingComposer:true`）；固定 `limit:3`、`bootstrapOnly:true`、`nextCursor:null`、不含 `casesNextCursor`；透传从 `_meta` 提取的只读 `conversationId`、`hasConversationContext` 及同筛选口径 `totalRunCount`/`totalCaseCount` |
| `overseer_submit_wait` | `["model"]` / MCP 编排 | 复用 dispatch 4 分支 + case `start`/`resume` 2 分支 + `timeoutSec(1..600)`；单次提交禁重试；硬截止 640 s；5 态映射（旧段 `superseded` 禁串入新段 `exit`；与 `overseer_wait` 同口径对可见未释放 `unknown` 在 `summary` 输出短符号原因码链如 `descendants_unverified（原：blocked/interaction_unavailable）`，自由文本停止备注仅留 `detail` 不入短 `summary`，盲审隐藏项零泄漏） |
| `overseer_board_list` | `["app"]` / IPC 读 | 双游标独立分页（`cursor -> nextCursor` / `casesCursor -> casesNextCursor`），`limit=1..50` 默认 30；可选 `includeCatalog?: boolean`（默认 `true`，静默轮询抽屉关闭时跳过 `workers.json`/驱动探活）；返回只读 `conversationId`（MCP `_meta` 按 `antigravity.google/root_conversation_id` → `conversation_id` → `parent_conversation_id` → `conversationId` 优先级提取并校验，仍严禁下发顶层 `instanceId`）、全局计数（`activeRunCount`/`activeCaseCount`/`waitingCaseCount`/`unresolvedUnknownCount` 严格 `status='unknown' AND released_at IS NULL`）、同筛选口径分页总数（`totalRunCount`/`totalCaseCount`，复用分页路径与 `threadId` 盲审/临时轮排除谓词）与独立于 `scope` 的 `hasConversationContext`；无会话上下文请求 `scope='conversation'` 时前后端统一降级 `effectiveScope='all'` 并对齐游标 `filterHash`；`filterHash` 不含 `limit`，错侧/改条件报 `STALE_CONTROL`，损坏报 `INVALID_INPUT` |
| `overseer_board_detail` | `["app"]` / IPC 读 | 严格三分支 `{runId}` / `{runId,artifactKind,offset?,limit?}`（UTF-8 码点对齐切片、盲审零读盘）/ `{caseId,afterPostId?,limit?}`（成员剥离敏感键、内嵌 runs 双重清洗） |
| `overseer_open_scene` | `["app"]` / IPC 写 | 严格 `{runId}` 或 `{caseId}`；Codex 持久线程唤起 `codex://threads/<id>`，临时轮禁唤起；缺失/未核实 worktree 严禁回退项目根 |
| 双重遮罩硬顺序 | Store `projectBoardRun` | **先盲审白名单重建（`caseTemplate` 允许透传公开模板、`caseTitle` 强制 `null`）→ 再 `sanitizeEphemeralBoardRun`（删顶层与嵌套 `binding.threadId` 及 `codex-thread:` 键）→ 最后展开看板装饰（非盲审 Run 透传 `caseTemplate`/`caseTitle`）**，覆盖 `open_board`/`board_list`/`board_detail` 全出口 |
| 512 KiB 4 步裁剪 & 14 字段错误 | MCP 出口边界 | Step 1 缩 `summary/reason` → Step 2 清 `aliases/advisories` 缩 `exit` → Step 3 精简 `items` 留最小 `receipt` → Step 4 `submit_wait` 保底受理事实；错误恒含 14 规范字段（含可选 `conflictingCaseIds`） |

### 5. 纯浏览器看板 UI 4 类 `data-exit-class`、6 项中文建议动作与交互不变量

| `data-exit-class` | 徽章（色系） | 时间前缀 | 等待面板标题 | 回退与版本规则 |
| :--- | :--- | :---: | :--- | :--- |
| `converged` | 已收敛（绿） | 收敛 | 阶段已收敛，等待主对话决策 | `waiting` 缺合法结构化出点（含旧 `review_completed`/`published`）保守回退 `needs_ruling` |
| `needs_ruling` | 待裁决（橙） | 暂停 | 暂停等待人工决策 | `closed` 仅具备结构化 `exit` 才显分类徽章，保留「结案」时间前缀 |
| `fault` | 异常阻断（红） | 阻断 | 异常阻断，等待人工核实 | `running` 清除旧出点；Case 合并严格按 `revision -> segment -> updatedAt` 防倒退 |
| `interrupted` | 已中断（中性） | 中断 | 协作已中断，等待人工决策 | 禁止从旧版本恢复旧 `exit` 或已 `release` 占位；`unresolvedRunIds: []` 具清除语义 |

| `data-suggested-action` | 精确中文徽章 | `data-suggested-action` | 精确中文徽章 |
| :--- | :--- | :--- | :--- |
| `close` | 结案（close） | `resume` | 继续恢复（resume） |
| `resume:rework` | 原树返工（rework） | `resume:review` | 重新盲审（review） |
| `resume:publish` | 公开答卷（publish） | `release` | 释放占用（release） |

| UI 交互与状态维度 | 强制契约与防竞态语义 |
| :--- | :--- |
| 工具白名单与宿主协议 | 仅调用 `overseer_board_list`/`overseer_board_detail`/`overseer_stop`/`overseer_open_scene`（并发调度峰值 `<= 4`，`overseer_stop` 高优不饿死）；授权 `toggle-aux-pane(fileView)` + `toFileUri`；`aux_pane` 仅提供显式预览后的 `updateModelContext` 挂载胶囊与复制（`global` 纯复制，**永久禁止 `sendMessage`**，零 `HOST_ONLY_TOOL_NAMES`，盲审隐藏项零注入，`release` 仅提供停稳核查清单）；连接后具备 `serverTools` 才主动拉取列表 |
| 定时器、退避与双形态布局 | 可见且有工具时活跃态 3s 轮询、无活跃任务自动退避至 ~9s，重见立即刷新，盲审安全 `afterPostId` 增量续拉（跨段/盲审解封自动回退全拉）；1s 局部更新耗时/跨午夜日期（不破坏划词选区与焦点）；宽屏 `>= 920px` `38%/62%` 双栏主从，窄栏 `< 920px` 推入式 Drill-down 附防失明粘性返回栏；`cleanup` 清双定时器与监听 |
| 泳道分组、Case 聚合下属 Worker 与双游标分页 | 默认「全部对话」（仅 `hasConversationContext === false` 禁用「当前对话」，会话上下文丢失时自动回落 `scope='all'` 并拒收错配尾页）；顶部 KPI 脉冲条与 Workers/Workspaces 抽屉（Workspace 按 `projectPath` 过滤；红灯占位点击仅在已加载范围定位并显式标注）；活跃区全部完整展开并按根会话分组、`本会话` 高亮置顶，泳道头展示由非盲审项派生的 OVSR 内部标题 + `#<8位>` 短 ID + 跨视图去重状态摘要（运行中按在途下属 Worker 计数不与母 Case 叠加 / 待决策 / 未停稳）；混合视图采用方案 B 紧凑附庸清单——非 `single` 母 Case 以 `.ov-case-group` 聚合下属同会话 Worker 运行行（在途运行即时展开，已结束运行折叠于 `已结束运行 N 条` 且不再重复坠入底部历史区；`closed` Case 绝不吞并意外在途 Run；`single` 非选中/`waiting` 保持独立 Run 卡不双层嵌套；未加载母 Case 的孤儿 Run 独立降级并保留 `所属协作` 直达；选中折叠历史子 Run 自动双层展开所在 Case 清单与历史泳道）；主列表紧凑停止按钮使用零汉字、零 emoji 的内联 SVG 图标并保留 `aria-label`/`title`；历史区按根会话可折叠分组（`本会话` 置顶 → 其他 `OVSR` 按更新时间倒序 → `其他记录` 置底；默认展开单泳道/本会话/最近 1 个历史 `OVSR` 近 5 条并保活选中卡片；缺非盲审标题回退 `本会话 · <8位>` / `OVSR · <8位>`）；独立 Run 卡展示 `caseTemplate`、轮段 `sN`、非盲审 `caseTitle`（盲审隐藏项 UI 二次阻断父 Case 标题回退）与阻止冒泡直达 `selectCase`；普通加载仅发 `cursor`、`caseOnly` 仅发 `casesCursor`，分页按钮显示剩余/已加载条数（旧后端省略平滑回退），轮询不截断已加载尾页 |
| 竞态隔离、切片与停止 | 请求序号/筛选代次/实例与会话变化隔离陈旧响应，筛选失败回滚，完整列表到达后忽略迟到 bootstrap；`packages/ui/src/run-merge.ts#mergeListRunIntoCachedDetail` 显式分离列表权威字段（`status`/`reason`/`sendState`/`activityText`/`startedAt`/`updatedAt`/`endedAt`/`releasedAt`/`canStop`/`isUnresolvedUnknown`/`blindPending`/`hidden`/`visibilityReason`）与详情重核验字段（`worktreeState`/`reportBytes`/`diffBytes`/`result`/`binding`/`input`/`stopEvidence`，防列表 `diffBytes: 0` 毒化 `DiffViewer`，进入隐藏态立即清空敏感缓存，进入终态或可见性切换经 `staleRunDetailIds` 触发详情全拉）；`shouldRefreshSelectedDetail` 同步感知 Run `activityText` 变化及选中 Case 下属活跃 Run 指纹（`buildActiveCaseRunsFingerprint`，含滑出列表首屏的活跃子 Run）；版本/段号变化或续页不完整时自动失效过期上下文草稿与 `ask_human` 选项；产物 32 KiB 按 `nextOffset` 追加；Case 停止带新 `requestId` 与有效 `expectedRevision`（`STALE_CONTROL` 刷新不重发、`closed` 禁停） |
| 审阅视图、模板微图与可观测性 | 4 语义 Tab、分文件可折叠着色 `DiffViewer`（复用 `@ovsr/protocol/ui#parseUnifiedDiff` 标示 `addedFiles`/`outOfScope`/`scopeGaps`/二进制）、安全有界 GFM Markdown 表格与代码块复制、按 `segment` 分组时间线（默认折叠 `control`）与席位角色卡；3 类模板微图（`blockingBlind` 三态进度条、`review_loop` 阶段轨对齐 `decideReviewGather`、`salon` 共识矩阵复用 `reconstructSalonRoundVotes` 并严格按 `blocked \|\| currentQUnpublished` 隔离历史失败盲卷）；Run 详情 `toolEvents` 5 类归类与 `> 5` 默认折叠、`agy-acp` 专属 `result.usageSummary` 单行只读摘要（显式保留 `acp_wire_partial`，绝不伪造 0 或费用）、非盲审「当前活动」`run.activityText` 及 `deriveRunDiagnostics` 原始诊断原因链（`originalStatus`/`originalReason`/`diagnosticMessage`，严守盲审二次屏蔽）；Run 详情概览卡 + Diff 顶部状态条与三路分流（`live` 区分写/只读、`frozen` 区分相对基线计数与 `comparedToRunId`、`unavailable` 保留可读补丁入口、已证实 0 B 补丁精细分流且补丁缺失/与清单矛盾落 `patch_missing_or_empty` 绝不误报无变更）；Case 概览交付摘要先执行 `postsIncomplete`/`detailStale` 门禁与盲审双保险，区分 `single` 递增计数与显式 `acceptVersion` 重采纳，未生效交付自可见结算 `control` 帖回溯真实裁决原因；`.ov-case-occupancy` 零 `<button>` 绝不自动清除 |

### 6. Gate 3 / Gate 5 必打穿事故接缝清单

| 验收接缝 | 权威实现锚点 | 实证测试锚点 |
| :--- | :--- | :--- |
| 自主 `review_loop` 闭环、`rework_no_change`/`rework_outcome_missing`、配对预算与 `ReviewBasis` 三态 | `packages/protocol/src/protocol-decisions.ts#decideReviewGather`、`packages/sidecar/src/case-advance.ts#buildMultiSettlementPlan` | `tests/integration/gate3-collaboration-kernel.test.ts` |
| 盲审齐卷前全 10 视图（含 `artifact` 读盘前拦截）与 `wait` 零泄漏 + 历史失败盲审拆分 | `packages/store/src/visibility.ts#buildBlindVisibilityContext`、`packages/store/src/queries-views.ts#queryArtifactView` | `tests/integration/w3a-store-savepoint-visibility.test.ts`、`tests/integration/gate3-collaboration-kernel.test.ts` |
| `salon` `unanimous` 同轮全员显式 `complete` 收敛、`ask_peer`/`handover` 与 `SAVEPOINT` 回滚 | `packages/protocol/src/salon-decisions.ts#decideSalonTurn`、`packages/store/src/writes-advance.ts#settleRunAndAdvanceWithSavepointTx` | `tests/unit/protocol/w3a-collaboration-protocol.test.ts`、`tests/integration/gate3-collaboration-kernel.test.ts` |
| 真实 `--mode=peer` 仓外静包无死锁问答（64 KiB 截断披露）与父停级联 `PARENT_STOPPED` | `packages/mcp/src/peer-server.ts#createPeerMcpServer`、`packages/sidecar/src/peer-inline.ts#PeerInlineHub` | `tests/system/gate3-peer-mcp-and-bundle.test.ts` |
| `submit_wait` 4 步裁剪保底、双游标分页、双重遮罩、UTF-8 切片与 `open_scene` | `packages/mcp/src/wait-budget.ts#fitWaitOutputToBudget`、`packages/store/src/board-projection.ts#projectBoardRun`、`packages/sidecar/src/scene.ts#handleOpenScene` | `tests/unit/mcp/w5a-submit-wait-budget.test.ts`、`tests/integration/w5a-board-projection-and-mcp.test.ts` |
| 真实 Sidecar → MCP → React 19 看板端到端闭环（4 类 `data-exit-class`、盲审/临时遮罩、`unresolvedRunIds`、`wait` 旧段 `superseded`、14 字段错误透传与 `ReviewBasis` 三态/证据缺口看板可见性） | `packages/ui/src/board-lifecycle.ts#attachBoardLifecycle`、`packages/ui/src/state-store.ts#mergeBoardSnapshot`、`packages/ui/src/review-basis.ts#deriveRunDiffTabMode`、`packages/ui/src/review-basis-delivery.ts#deriveCaseDeliverySummary`、`packages/ui/src/components/CaseDetailView.tsx#CaseDetailView` | `tests/unit/ui/board.test.ts`、`tests/unit/ui/board-state-and-cards.test.ts`、`tests/unit/ui/review-basis.test.ts`、`tests/unit/ui/review-basis-regressions.test.ts`、`tests/integration/ui-react-board.test.ts`、`tests/integration/ui-react-review-basis.test.ts`、`tests/integration/gate5-board-ui-and-projection.test.ts` |

## 变更决策与待偿债务

### 已定架构决策
- **彻底消除 `fallbackPrepareCaseContext`**：所有 4 模板与直连交接统一经 `packages/sidecar/src/case-prompt.ts#buildMultiMemberPromptBundle` 调用 `@ovsr/drivers` 权威 `prepareCaseContext`，确保盲审隔离与 `entryPaths` 贯通零分叉。
- **窄权限放行支持白名单目标校验**：`PeerToolApprovalRule` 在保留 `expectedArgs` 精确深度比对的同时扩展 `allowedTargets` 封闭白名单校验，使真实 ACP 驱动在轮内动态问询时仍严守最小权限放行。
- **看板双重遮罩硬顺序与前端二次防泄（Wave 5A + 5B）**：Store 侧固定先盲审白名单再 `sanitizeEphemeralBoardRun` 再展开看板装饰，避免局部置空后展开原对象泄漏 `binding.threadId` 或 `codex-thread:` 键；UI 侧即便遇到缺 `hidden` 标记的未公开盲审关联答卷同样基于 `blockingBlind.solicitPostId` 与未广播 `solicit` 强制屏蔽。
- **`submit_wait` 保底回执优先于普通 512 KiB 门禁（Wave 5A）**：普通工具出口由 `enforceNormalRpcBudget` 把关 512 KiB，而 `overseer_submit_wait` 仅由 `fitWaitOutputToBudget` 4 步裁剪，确保已受理事实绝不被外层普通 `TOO_LARGE` 覆盖。
- **React 19 看板 UI/UX 全面升级、永久禁 `sendMessage` 与协议单一真相源对齐**：保留 `state-store`/`controller` 纯 `.ts` 竞态内核与 10 工具/UI 4 工具白名单，补齐 `overseer_board_list` 全局计数、`hasConversationContext` 与可选 `includeCatalog`；以显式预览的 `updateModelContext` 与复制替代任何消息直发能力（永久禁止 `sendMessage`）；将统一 Diff 解析（`parseUnifiedDiff`）与沙龙轮票重建（`reconstructSalonRoundVotes`）通过 `@ovsr/protocol/ui` 单一真相源直供 UI，模板微图严格对齐 `decideReviewGather` 与 `writes-resume-context` 盲卷语义。
- **Antigravity 宿主主题全联动、MCP 会话透传与 OVSR 内部泳道标题（UI/UX 抛光）**：`packages/ui/src/host-bridge.ts#applyHostThemeAndStyles` 完整消费 Antigravity 下发的 32 项语义变量与 `--font-sans`，切换主题差量清理旧变量/字体、同模式增量保留 `data-theme`、缺失 `theme` 时按主背景亮度推断、基于 `--color-ring-primary` 计算 WCAG AA（`>= 4.5:1`）`--ov-accent-on-solid`，并在 `packages/ui/src/board.css` 分离品牌强调色与信息蓝；因 Antigravity MCP Server 不注入本地会话服务凭据且 `_meta` 仅传 `antigravity.google/conversation_id`，由 `packages/mcp/src/entry.ts` 按 v4 优先级透传会话 ID、由 `packages/ui/src/conversation-lanes.ts` 基于非盲审项派生 OVSR 内部泳道标题与实时工作状态摘要（严禁接触宿主私有库），同步补齐 `packages/store/src/board-counts.ts` 同筛选口径 `totalRunCount`/`totalCaseCount` 与 Run 卡归属直达。
- **`ReviewBasis` 三态、Diff 0 B 空态分流与 Case 交付摘要（v5 收尾）**：将纯解析逻辑拆分为无环双文件 `packages/ui/src/review-basis.ts` 与 `packages/ui/src/review-basis-delivery.ts`（搭配 `packages/ui/src/components/ReviewBasisSection.tsx`），区分 `live`（写/只读）/`frozen`（基线计数 vs `comparedToRunId`）/`unavailable`（含 `comparison_*` 共存可读补丁）三态；Diff 0 B 仅在冻结基线计数全零且无截断/缺口时声明无变更，补丁缺失或与清单计数矛盾落 `patch_missing_or_empty` 并保留重试按钮；Case 交付摘要先执行 `postsIncomplete`/`detailStale` 门禁与盲审双保险，区分 `single` 递增计数与显式 `acceptVersion` 重采纳，未生效交付自可见结算 `control` 帖提取真实裁决原因（不混写 `unavailable.reason`）。

- **主列表方案 B（紧凑附庸清单）与纯 SVG 紧凑停止图标**：混合视图由 `packages/ui/src/conversation-lanes.ts` 派生 `CaseGroupEntry`，由 `packages/ui/src/components/MasterListCaseGroup.tsx` 与 `MasterListIcons.tsx` 将非 `single` 协作的下属 Worker 聚合至母 Case 底部紧凑清单（在途直展、历史折叠去重、`single`/孤儿/跨态安全降级、键盘上下键贯通），并将主列表停止按钮统一替换为零汉字、零 emoji 的内联 SVG 停止图标（`aria-label`/`title` 保无障碍，`stopPropagation` 防误选），不新增 `@ovsr/ui` 纯 `.ts` 公共运行时导出。
- **声明式 Query 参数表、盲审安全 Codex 命名与 UI 轻重投影所有权隔离（运行时加固）**：抽离 `packages/protocol/src/query-views.ts#QUERY_VIEW_ALLOWED_KEYS` 作为 MCP 与 Sidecar 共享的 10 视图参数唯一真相源（Fail-Closed 拒跨视图参数、贯通 `list.caseId` 与 `case(resume).reason`）；单发与多成员统一经 `packages/sidecar/src/dispatch-parse.ts#resolveRunThreadTitle` 生成 `<=120` 字符标题（盲审轮强制中性格式 `OVSR · <template> · <8位caseId> · <memberId>` 严禁泄露 `brief`/敏感别名）；`overseer_wait`/`overseer_submit_wait` 仅对可见未释放 `unknown` 透出符号型短原因码链（剥离自由文本备注且盲审零泄漏）；看板 UI 经 `packages/ui/src/run-merge.ts#mergeListRunIntoCachedDetail` 隔离列表与详情字段所有权（防列表 `diffBytes: 0` 覆盖并联动 `staleRunDetailIds` 刷新），`RunDetailView.tsx` 实时呈现非盲审 `activityText` 与原始诊断原因链（保持 `@ovsr/ui` 精确 29 项纯 `.ts` 公共导出不变）。
- **Schema/投影 SSoT、推进切片与 UI 状态/守卫收敛（`v5.1.0` 后维护治理）**：`packages/protocol/src/tool-schemas.ts` 导出 `CASE_START_COLLAB_PROPERTIES`/`CASE_RESUME_PROPERTIES` 组合至 `submit_wait`（修复 `maxRounds`/`startMode`/`peerMode`/`salonEnd` 4 项漂移并保持 `submit_wait` 拒收 `mode`），`QUERY_TOOL_SCHEMA` 视图枚举与分页边界统一由 `query-views.ts` 派生；`packages/mcp/src/wait-projection.ts` 统一 `wait-orchestrator.ts` 与 `submit-wait.ts` 共享的 5 态 `WaitItem` 投影；`packages/sidecar/src/case-advance-gather.ts` 与 `case-advance-history.ts` 按正交职责拆分并行齐卷与帖子历史读取；`@ovsr/ui` 抽离纯 TS `resetBoardSessionState`、`resetBoardTailPagination` 与 `captureRequestContext` 竞态守卫，归口 `isRunExplicitlyBlind`/`hasCaseBlindVisibilityChanged` 至 `blind-visibility.ts`，按正交职责拆分 `case-merge.ts`、`controller-ui-actions.ts` 与 `RunOverviewTab.tsx`，严格维持 `@ovsr/ui` 精确 29 项纯 `.ts` 公共运行时导出与零内部循环。
- **查询会话归属补齐、单源 `conversationId` 写校验与 `compact` 联系人不截断契约（Tier 1）**：保持 10 工具、10 视图、4 表 Schema、11 文件静态包与 7 包 DAG 不变，在 `packages/protocol/src/conversation-id.ts` 抽离单源 `CONVERSATION_ID_PATTERN` / `sanitizeConversationId` / `assertOptionalConversationId` / `extractActorConversationId`；外部写入口（`dispatch`/`case(start)`/`submit_wait` 及 Sidecar `parseSingleDispatchPlan`/`handleMultiTemplateCaseStart`）共享由 `CONVERSATION_ID_PATTERN` 派生的 `CONVERSATION_ID_WRITE_SCHEMA` 与运行时校验，统一允许首尾非控制空白并在去空白后按 Unicode 码点强校验 `1..256` 个码点且无控制符与内部空白（查询筛选入参放行历史超长值）；`packages/mcp/src/entry.ts` 向 `overseer_query` 只读透传 `actor`，由 `packages/sidecar/src/service-query.ts#handleFullQueryView` 仅在 `projects` 视图顶层附 `callerConversationId: string | null`（同 IPC 代旧 Sidecar 复用过渡期 `CaseStatusSnapshotPort.conversationId` 保持可选兼容）；`CaseStatusView` 上提 `conversationId: string | null` 并消除 `CaseDetailView` 重复声明，`list` 使用列表专属 `FullRunListItem` 在盲审过滤后附 `JOIN cases` 归属列（不波及 `status`/`detail`/`case_detail.runs`）；`shrinkCompactPage` 严禁截断 `conversationId`，当新/旧单条记录的不可裁字段（如长 `reason` 叠加合法 256 字符多字节 `conversationId` 或历史脏库超长值）缩完 `preview/activityText/title` 后仍超 6144B 时，在外层 512 KiB 可交付 RPC 限额内保留完整单项并按最后保留项推进游标（回归锚点：`tests/integration/query-conversation-attribution.test.ts`）。
- **轮内直连加固、`ask_reply` 瘦身/数字 `refs` 展开、full/delta `ask_human` 指引与父/子 `deadlineAt` 对齐（Tier 2 · `plan-worker-communication`）**：`packages/sidecar/src/peer-inline.ts#PeerInlineHub` 与 `packages/sidecar/src/peer-inline-helpers.ts#awaitInlinePeerProbeWithInterrupts` 在入口建立单一绝对等待期限 `askDeadlineAt = min(now + requestedTimeoutMs, grant.deadlineAt)`（移除 50ms 下界越界，预留后重算剩余时长并在 `notifyInlineChildSettled` 复核超期迟到答卷仅归档不以成功返回），预留前仅核验目标驱动注册与可中断有界 `probe`（响应 `askDeadlineAt`/HTTP `res.once('close') && !res.writableEnded` 断连/父撤销与 `cleanupParent`/停机），`performOrderedShutdown` 先于 `httpHandle.close()` 调用 `CaseEngine#disposeInlinePeerAsks()` 立即 `503 draining` 排空全部预检与等待、枚举 `#childWaiters` 与 `#childToParent` 取消子 Run 并在关闭 Store 前对本地可停止子 Run 有界等待停稳；`packages/sidecar/src/case-launch-context.ts#resolveRunDeadlineAt` 单源对齐父 Run 与轮内子 Run `deadlineAt`（共用 `@ovsr/drivers#DEFAULT_ACP_DEADLINE_MS`）；`packages/sidecar/src/case-prompt.ts#buildMultiMemberPromptBundle` 对 `via='ask_reply'` 启用 `omitBrief`/去父图片/跳父 `sourceRunId`/附单行非盲主题、广播公开后 `ask_reply` 不继承初始盲 `consult` 标志、仅在非盲审展开同案外部可见非控制数字 `refs`（`#N`/`N` ≤16，`gather` 优先按 `payload.replyPostIds` 展开并跨引用去重，复用既有预算与 `runsDir` 守卫），并在 full 模式 `buildActionGuide` 与 delta 模式本轮指令均对非轮内回合补齐 `ask_human` 格式指引（轮内子 Run 严禁下发；回归锚点：`tests/integration/worker-communication-hardening.test.ts`、`tests/integration/worker-comm-peer-shutdown.test.ts`、`tests/integration/worker-comm-isolation-prompt-deadline.test.ts`、`tests/integration/worker-comm-codex-deadline.test.ts`）。

### 待偿债务（随后续波次清偿）
- 当前域在 Wave 5 闭环后无活跃未清偿债务（Wave 5 Desktop 10 工具、看板投影、双游标分页与纯浏览器 UI 均已全量落地并通过 Gate 5 验证）。
