# plan-settle-and-board-clarity

> 状态：施工中

## 1. 目标与非目标

### 目标（`v5.2.2` 结算与看板态清晰度修缮 · 零 DDL 破坏 · 零 MCP Schema 扩张）

基于 `next@7ffb974`（`v5.2.1`），融合 `agy-expert` 方案设计与 `gpt-expert` 1v1 独立盲审的 6 项阻塞纠偏，以 4 个 Wave（3 条隔离通道）闭环收口 **12 项强同源痛点**（覆盖“已结束/已停稳任务却呈现异常阻断、卡死、无根因、可强停、动作缺失及驱动终帧竞态/锁占用”）：

- **Track A · 驱动结算竞态与锁释放收口（`@ovsr/drivers` · Wave 1）**
  1. **D-01（ACP 终帧同步锁存 + 晚到权限防御）**：在 `packages/drivers/src/acp-transport.ts` 匹配目标 `session/prompt` 成功响应时**同步**通知生命周期层锁存终帧并冻结正文/工具更新（封堵同 stdout chunk 晚到权限帧或晚到正文竞态）；`packages/drivers/src/acp-lifecycle.ts` 在权限求值之前判锁存，晚到权限仅走有界取消回复（按 `packages/drivers/src/acp-stop-budget.ts` 预算耗尽允许跳过），不覆写 `blockedReason`/`firstStopCause`；**严格保留**回合进行中（`!endTurnLatched`）fail-closed 权限红线及 `onStarted` 持久化异常（`start_record_failed`）。
  2. **D-02（Codex 完成态边界 + 写报告失败释放运行级占位）**：先将 `isSafeSingleRunSegment`、`buildCodexCompletedOutcome` 与相关终态分流逻辑拆出至 `packages/drivers/src/codex-gpt-outcome.ts`（拟新增），释放 `packages/drivers/src/codex-gpt-connection.ts` 与 `packages/drivers/src/codex-gpt-session.ts` 容量；严格限定仅规范化后的 `completed` 允许进入成功报告写盘路径（远端 `unknown` 保持占位）；确认远端 `completed` 后，若本地写 `report.md` 失败返回 `status: 'failed', reason: 'artifact_write_failed'`（附 `originalStatus: 'completed'`、`originalReason: 'completed'`，保留驱动 `message`，不增无消费方的 `artifactWriteFailed` 标记），经 `finalizeCodexSessionOutcome` 确认主进程与回读进程均停稳后释放运行级占位，任一进程未停稳仍降 `unknown`。
- **Track B · 协议单源归一化与看板投影批量归因/盲审脱敏（`@ovsr/protocol` → `@ovsr/store` · Wave 2）**
  3. **B-02 / B-03（触发 Run 批量归因与严格同态匹配）**：`packages/protocol/src/ui.ts#BoardCaseExitProjection` 增可选 `triggerRunId?: string`、`triggerRunStatus?: string`、`triggerRunReason?: string | null`；`packages/store/src/board-queries.ts` 按页批量回填异常出口（`run_blocked`/`run_failed`/`run_unknown`）的候选来源 Run（详情复用已有 `runRows`，零新增 N+1）；`packages/store/src/board-projection.ts` 仅在来源 Run 同案、`!effectiveVis.hiddenRunIds.has(triggerRunId)` 且状态与异常出口一致（`blocked`/`failed`/`unknown`）时透出子因，防多人续谈最后结算者误归因；非盲审异常 Run 卡片 `preview` 优先兜底 `diagnosticMessage`。
  4. **B-05（盲审隐藏 Run 原因彻底脱敏）**：`packages/store/src/board-projection.ts` 两处隐藏 Run 投影（L291-320 与 L553-568）统一置 `reason: null`（保持 MCP 既有契约不变）。
  5. **C-01-bridge / C-02（单源看板动作归一化桥接）**：在 `packages/protocol/src/ui.ts` 导出唯一纯函数 `normalizeBoardSuggestedActions`，将旧 `single` 出口的 `'retry'` 映射为 `'resume'`、过滤 MCP 专用 `'query_detail'`、保序去重 `<= 3` 项（有未释放占位保持 `release`/`close`），由 `board-projection.ts` 与前端 `extractSuggestedActions` 共用；不动 `writes-settle.ts` / `queries.ts` / MCP `overseer_wait` 契约。
- **Track C · 看板交互、停控门禁、中文原因映射与原型看样（`@ovsr/ui` + `scripts/ui-preview-scenarios.ts` · Wave 3A/3B）**
  6. **A-01（零活跃禁停唯一谓词）**：在 `packages/ui/src/formatters.ts` 导出 `canStopCase(caseItem)`：`caseItem.state === 'running' || (caseItem.state === 'waiting' && caseItem.activeRunCount > 0)`（禁止回退缓存尾页 `runs`）；3 处 `stop-case`（`MasterListCards.tsx`、`MasterListCaseGroup.tsx`、`CaseDetailView.tsx`）与 `controller-ui-actions.ts#stopCase` 统一接入；不收紧服务端 `writes-control.ts#reserveStopControlTx`。
  7. **B-01 / B-03 / B-04-core / B-05(UI)**：新增包内私有纯叶子 `packages/ui/src/reason-labels.ts`（拟新增，不扩 `packages/ui/src/index.ts` 29 项公开导出，合并 `packages/ui/src/review-basis.ts` 字典避免漂移），覆盖核心 `exit.reason`/`run.reason`/`case.state` 中文映射并在 `title` 保留原码；活跃 Run 优先 `activityText`，终态 `completed` 优先 `preview`，终态异常优先中文原因与非盲审摘要（不改 Store `formatTerminalRunActivityText`）；`RunDetailView.tsx` 盲审隐藏分支仅展示状态与允许元数据；修正 `packages/ui/src/review-basis-delivery.ts` 优先读取 `sourceRunId`。
  8. **A-05 / A-06 / C-03**：`packages/ui/src/components/live-clock.tsx#LiveTime` 有前缀时统一渲染 `${prefix}于 ${time}` 并附完整本地日期时间 `title`（保留 `timePrefix` 数据字段值）；`packages/ui/src/conversation-lanes.ts#entryPriorityRank` 实施 4 档排序（需处置 `waiting` = `0` → `running` = `1` → 静默 `waiting` = `2` → 历史 = `3`）；`packages/ui/src/board.css` 分离列表静态建议芯片 `.ov-suggested-chip` 与详情按钮 `.ov-suggested-btn`（保留 `data-suggested-action` 与全部架构守卫选择器），动作文案沿用 `SUGGESTED_ACTION_LABELS`（`继续恢复（resume）`）。

### 非目标（已按盲审分流至 `docs/inbox.md` 或明确裁撤）

- 不改 4 表 `STRICT` SQLite DDL、公开 MCP Tool Schema、`overseer_wait` / `overseer_query` 旧 `ExitEnvelope` 与 `overseer_stop` 服务端空目标幂等重放；
- 不扩 `packages/ui/src/index.ts` 29 项公开运行时导出；
- 持久化双 Exit 单轨化（`C-01`/`C-04`）、`CaseDetailView` 顶栏打开现场门禁（`A-02`）、`TopBar` `blocked`/`cancelled` 筛选（`A-08`）、`mixed` 历史异常统计（`A-07`）、历史 `error`/`artifactError` 详情、`LiveTime` 1s 性能优化（`A-03`）、`single` 恢复段遇停对齐（`D-03`）与次要枚举汉化均已记入 `docs/inbox.md`；
- 明确裁撤 `A-04`（脏库缺 `endedAt` 过度防御）、`D-01:674`（跳过 `onStarted` 异常）、`A-01` 服务端拒单与 `CaseDetailView` 双 `release` 入口合并。

---

## 2. 精确行为契约表（输入 / 预期转移 / 禁止行为）

| 编号 | 场景与输入 | 预期状态转移 / 投影 | 禁止行为 |
| :--- | :--- | :--- | :--- |
| **K-01** | ACP `acp-transport.ts` 匹配目标 `session/prompt` 的 `end_turn` 响应（同 chunk 或分批到达晚到权限/正文） | 匹配响应时**同步**锁存终帧并冻结正文/工具更新；`acp-lifecycle.ts` 在权限求值前判锁存，晚到权限仅走有界取消回复（预算耗尽允许跳过），不锁存 `blockedReason`/`firstStopCause`，最终保持 `completed/end_turn` | 严禁对晚到权限返回 `allow_once`；严禁在 `!endTurnLatched` 弱化权限拦截或跳过 `onStarted` `start_record_failed`；严禁晚到正文拼入终稿 |
| **K-02** | Codex 回合收尾进入 `resolveCodexNonCompletedOutcome` / `buildCodexCompletedOutcome` | 仅规范化后的 `completed` 允许进入报告写盘路径；远端 `unknown` 保持占位。确认远端 `completed` 后本地写 `report.md` 失败返回 `failed/artifact_write_failed`（附 `originalStatus: 'completed'`、`originalReason: 'completed'`），外层核验主进程与回读进程均停稳后释放运行级占位（`waiting` 保留工作区 Case 所有权与跨案持久会话保护）；任一进程未停稳降 `unknown` | 严禁远端 `unknown` 借历史非空 `agentItems` 滑入写盘路径或释放锁；严禁跳过路径/symlink 检查；严禁新增无消费方的 `artifactWriteFailed` 标记 |
| **K-03** | `board-queries.ts` + `board-projection.ts` 构建看板 Case 列表/详情 `exit` 与盲审隐藏 Run 投影 | 列表按页批量查询异常出口（`run_blocked`/`run_failed`/`run_unknown`）候选来源 Run（详情复用 `runRows`），零新增 N+1；仅来源 Run 同案、`!effectiveVis.hiddenRunIds.has(triggerRunId)` 且状态匹配异常出口时回填 `triggerRunStatus`/`triggerRunReason`；两处盲审隐藏 Run 投影置 `reason: null`；异常 Run `preview` 兜底 `diagnosticMessage`；建议动作统一经 `normalizeBoardSuggestedActions` 归一 | 严禁改动 `queries.ts#resolveCaseExitEnvelope` 对 MCP `overseer_wait` 的返回；严禁跨成员误归因；严禁向盲审隐藏 Run 透出原始 `reason` 或诊断文本 |
| **K-04** | UI 3 处 `stop-case` 与 `controller-ui-actions.ts#stopCase` | 统一判定 `canStopCase(caseItem) = caseItem.state === 'running' \|\| (caseItem.state === 'waiting' && caseItem.activeRunCount > 0)`；零活跃 `waiting` Case（含 `unresolvedRunIds`）隐藏停止按钮且控制器早退；`unresolvedRunIds` 走核查清单与 `release` | 严禁回退检查缓存尾页 `runs`；严禁收紧服务端 `reserveStopControlTx` |
| **K-05** | 非盲审看板摘要、时刻前缀、泳道排序与建议动作芯片 | 活跃 Run 优先 `activityText`，终态 `completed` 优先 `preview`，终态异常优先中文原因与非盲审摘要；异常 Case 卡/等待面板展示 `reason-labels.ts` 中文主因及已验证同态子因（原码放 `title`）；`RunDetailView` 盲审隐藏分支不输出 `reason`；`LiveTime` 渲染 `${prefix}于 ${time}`（不改 `timePrefix` 数据值）；`entryPriorityRank` 4 档排序；列表 `.ov-suggested-chip` 与详情 `.ov-suggested-btn` 分离 | 严禁改动 Store `formatTerminalRunActivityText`；严禁改动 `@ovsr/ui` 29 项公开导出；严禁破坏 `layers.test.ts` CSS 守卫 |

---

## 3. 分波实施清单（checkbox）

### Wave 1 · Track A：驱动结算竞态与锁释放（`@ovsr/drivers`）
- [x] **1.1** `packages/drivers/src/acp-transport.ts` + `packages/drivers/src/acp-lifecycle.ts` + `packages/drivers/src/acp-lifecycle-helpers.ts`：先拆权限辅助降容量（`acp-lifecycle.ts` 当前 771/800），再落地目标 prompt 成功响应同步锁存终帧、冻结正文/工具更新及权限前守卫。
- [x] **1.2** `packages/drivers/src/codex-gpt-outcome.ts` + `packages/drivers/src/codex-gpt-connection.ts` + `packages/drivers/src/codex-gpt-session.ts`：先拆出完成收尾与终态分流释放两文件容量（当前 780/800 与 793/800），严格收紧仅规范化 `completed` 进报告写盘，确认远端完成后写失败落 `failed/artifact_write_failed` 并经外层双进程停稳核验。
- [x] **1.3** 驱动回归与 1v1 盲审：更新 `tests/unit/drivers/debt-audit-regressions.test.ts` 与 `tests/unit/drivers/wave3-acp-stop-and-arbitration.test.ts` 并新增 `tests/unit/drivers/codex-gpt-outcome.test.ts`（覆盖同批帧/分批帧/先拒后终帧、缺失远端状态/`unknown` 禁入报告路径、远端完成后写失败释放占位及进程未停稳降 `unknown`）。

### Wave 2 · Track B：协议归一化与看板投影脱敏/批量归因（`@ovsr/protocol` → `@ovsr/store`）
- [x] **2.1** `packages/protocol/src/ui.ts`：`BoardCaseExitProjection` 增可选 `triggerRunId`/`triggerRunStatus`/`triggerRunReason`；导出 `normalizeBoardSuggestedActions`。
- [x] **2.2** `packages/store/src/board-projection.ts` + `packages/store/src/board-exit-projection.ts` + `packages/store/src/board-queries.ts`：按页批量回填匹配同态的 `triggerRunStatus`/`triggerRunReason`（详情复用 `runRows`）；两处盲审隐藏 Run 投影强制 `reason: null`；异常 Run `preview` 兜底 `diagnosticMessage`；使用 `normalizeBoardSuggestedActions`。
- [x] **2.3** 投影回归与 1v1 盲审：新增 `tests/integration/board-exit-projection.test.ts`，覆盖批量归因、多人异态不误归因、盲审隐藏 `reason: null` 与 `hiddenRunIds` 精确屏蔽、`retry -> resume` 归一化且不改 `overseer_wait` 契约。

### Wave 3 · Track C：UI 原型看样前置 + 看板交互、停控门禁与中文原因落地（`@ovsr/ui`）
- [x] **3.1（前置样板）** 更新 `scripts/ui-preview-scenarios.ts` 补充异常阻断含触发子因、同泳道静默等待与运行中并列、盲审隐藏 Run 无原因泄漏及零活跃 `waiting` 无红停按钮样例。
- [x] **3.2（正式实现）** 新建私有 `packages/ui/src/reason-labels.ts`（合并 `packages/ui/src/review-basis.ts` 字典）；`packages/ui/src/formatters.ts` 新增 `canStopCase` 并复用 `normalizeBoardSuggestedActions`；修正 `packages/ui/src/review-basis-delivery.ts` 优先读 `sourceRunId`；3 处 `stop-case` 与 `controller-ui-actions.ts` 接入 `canStopCase`；`RunDetailView.tsx` 隐藏分支移除 `reason` 输出；`live-clock.tsx` 渲染 `${prefix}于 `；`conversation-lanes.ts` 按权威 `activeRunCount` 实施 4 档排序；`board.css` 分离 `.ov-suggested-chip` 与 `.ov-suggested-btn`。
- [x] **3.3（UI 回归与 1v1 盲审）** 校准 `tests/integration/gate5-board-ui-and-projection.test.ts`、`tests/unit/ui/board-state-and-cards.test.ts`、`tests/unit/ui/board-r3-regressions.test.ts`、`tests/unit/ui/board-snapshot.test.ts` 及受影响的文案测试（保留 `board-rework-regressions.test.ts` 不动）；新增 `tests/unit/ui/board-settle-clarity.test.ts` 与 `tests/integration/board-exit-projection-and-stop-guard.test.ts`。

### Wave 4 · 活体 Spec 回写、原型确认与全量离线门禁
- [x] **4.1** 回写 `docs/specs/drivers.md`、`docs/specs/case-protocol.md` 与 `docs/specs/kernel-store.md`。
- [ ] **4.2** 运行 `pnpm run ui:preview` 生成离线预览页，完成人工看样确认。
- [ ] **4.3** 运行全仓离线门禁验证（`typecheck` / `version:check` / `check:capacity` / `test:spec` / `test:portable` / `test:all` / `build`），按人工拍板决定 `v5.2.2` 发版与 Plan/Notes 收尾。

---

## 4. 验收标准（自动验证 / 人工确认单列）

### 自动验证（全部离线可执行，退出码 0）
- 驱动新增/更新回归：`wave3-acp-stop-and-arbitration.test.ts`、`debt-audit-regressions.test.ts`、`codex-gpt-outcome.test.ts`；
- 协议与投影回归：`board-exit-projection.test.ts`、`wait-and-mcp.test.ts`、`protocol-w1a.test.ts`；
- 看板与守卫回归：`board-settle-clarity.test.ts`、`board-exit-projection-and-stop-guard.test.ts`、`layers.test.ts`、`spec-guard.test.ts`、`board-snapshot.test.ts`（29 项公开导出不变）；
- 全仓命令：`pnpm run typecheck`、`pnpm run version:check`、`pnpm run check:capacity`、`pnpm run test:spec`、`pnpm run test:portable`、`pnpm run test:all`、`pnpm run build`。

### 人工确认
1. 打开 `pnpm run ui:preview` 生成的 `dev-temp/board-preview.html`（拟新增），逐项核验：`阻断于 HH:MM:SS` 时刻语义、零活跃 `waiting` 无红停按钮、已完成与异常 Run 摘要直出、盲审隐藏态无原因泄漏、列表静态芯片与详情按钮视觉层级分离、`waiting/converged` 排在 `running` 之后。
2. 确认无误后拍板是否执行 `v5.2.2` 版本升版、发行包校验与 Plan/Notes 独立收尾提交。
