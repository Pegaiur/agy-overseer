# plan-coordination-efficiency

> 状态：施工中

## 目标与非目标

### 目标
基于无人值守会话 `a9d88b73-bfb4-40e9-bd1c-e1b9398e392a`（451 步 / 13 个 Case）的真实轨迹复盘与双架构师异构沙龙（`case-6ae5ba29-e4f1-402a-8b64-69f871899571`）全票收敛结论，在现行 `next@4f77179`（v5.4.0）基线上，以 **Tier 2 · 两波（W1 / W2）** 交付一组立即可用、零破坏、高 ROI 的降摩擦与提效改进：

1. **消除持久会话 `delta` 续聊阶段动作指引遗漏（P0）**：单源复用 `buildActionGuide`，修复 `salon_blind -> salon_turn` 缺票与 `implement -> rework` / `ask_return` / `handover` 丢规，同时守住 `ask_reply` / `isInlineChild` 隔离与严禁自然语言猜票红线。
2. **新增 `projects` 轻量目录投影（P0）**：复用既有 `projection`/`detail: "compact" | "full"`（默认 `"full"` 100% 向后兼容），`"compact"` 直接省略 `workspaces` 键，消除 ~78% 历史工作树明细负载与落盘，并顺手拆分 `packages/store/src/queries-projects.ts`（拟新增）缓解 `packages/store/src/queries-views.ts` 容量压力。
3. **补齐 Schema / Skill / Rules 源头纠偏（P0）**：明确 `close.reason`（无空白短令牌）与 `close.summary`（自然语言总结）分工、推荐紧凑目录与相对 `entryPaths` 简报习惯、明示 `revision` 与实跑档位读取路径。
4. **实跑档位单源下沉与轻量暴露（P1）**：在 `@ovsr/protocol` 新增零依赖叶模块 `packages/protocol/src/execution-summary.ts`（拟新增），统一 `requested` / `observed` 三态解析（显式 `null` 立即终止不复活旧观测），供 UI 展示层与 MCP `status` / `WaitItem` / `selectedReports[]` 共享，彻底消除为披露档位而拉 15 KB+ `detail` 与盲猜驱动字段。
5. **Wait / Submit-Wait 结算回执元数据增强与统一 `nextWait`（P1）**：同段终核成功态 `WaitItem` 附最新 `revision` 与权威选卷元数据 `selectedReports[]`（含 `memberId`/`runId`/`postId`/结构化 `outcome`/`reportBytes`/`executionSummary`），`buildNextWait` 统一透传 `mode` 与 `timeoutSec`，并完成 `wait-budget.ts` 分级裁剪保护。

### 明确非目标（本轮不做，保持克制）
- **暂缓 Wait 短报告正文内联**：多份 `<4 KiB` 报告合计仍易超总预算造成截断，并增加读盘与错误面；`selectedReports[]` 已给出权威 `postId`/`runId`/`reportBytes`，宿主可一步并发调 `artifact`。
- **不开放 `detail(projection:"compact")`**：`tests/unit/sidecar/wave1-runtime-hardening.test.ts` 已明确拒收 `detail` 携带投影参数；`status` + `WaitItem` 已覆盖全部轻量档位需求。
- **不在单 Run `status` / `WaitItem` 顶层增加 `reportBytes`**：`mapRunRowToStatus` 不计算 `hidden`/`blindPending`，强加会引入全案盲审可见性扫描读放大；单 Run 终态仅附 `executionSummary`，`reportBytes` 仅随 Case 真实广播选卷输出。
- **不吞并无关 Inbox 待办（不虚报清偿）**：`docs/inbox.md` 第 16 行②中的 `submit_wait` 顶层 `mode`、第 16 行③中的 `projects.sessionRoot` 与 `case_detail` 省参投影评估、以及第 24 行 Codex `observed` 对象态摘要观察债均明确保留原位；本轮仅在完工后精确划去第 16 行②已认领的 `nextWait` 对齐子项。
- **守住红线**：不自动关闭 `consult`、不强推 `review_loop` 替代分拆审查、不提高 600s 超时上限、不改 SQLite 4 表 DDL 或历史回写、不触碰 `packages/protocol/src/legacy-compat.ts`（78/80 行）与 `packages/sidecar/src/writes-advance.ts`（余量 3 行）、不改动 `packages/ui/src/index.ts`（精确 29 项纯 `.ts` 公开运行时导出）、不破坏 7 包单向 DAG 与 `board.html <= 900 KiB`。

---

## 核心契约与设计定稿

### 契约 1：`delta` 续聊阶段 `ovsr-action` 指引单源（`packages/sidecar/src/case-prompt.ts`）
- `buildActionGuide` 扩展 `mode: 'full' | 'delta'` 与 `effectiveAccess?: RunAccess`，内部抽唯一阶段动作行生成函数并复用协议 `REVIEW_OUTCOMES` / `REWORK_OUTCOMES`；`full` 模式同步补齐 `salon_turn` / `implement`「报告末尾唯一顶层 `ovsr-action` 围栏」措辞。
- `buildMultiMemberPromptBundle` 在 `isDelta` 时保持 `omitStaticGuides: true`（零改 `@ovsr/drivers`），删除 L695–698 散落的 `ASK_HUMAN_ACTION_HINT` 硬编码，改为将 `buildActionGuide({ ..., mode: 'delta', effectiveAccess })` 的非空正文追加到指令末尾；同时 `isDelta` 默认导语（L684–688）区分 `effectiveAccess === 'read'` 只读续谈与可写返工交付。
- **优先分流顺序**：先判 `isInlineChild === true`，次判 `via === 'ask_reply'`，再按 `stage` 与 `effectiveAccess` 分流。
- `packages/protocol/src/salon-decisions.ts` 与 `packages/protocol/src/ovsr-action-validate.ts` 零改动，计票与动作校验仍严格依赖完整报告末尾合法 `ovsr-action` 围栏。

| 输入场景（`isDelta = true`） | 预期注入行为 | 禁止行为 |
| :--- | :--- | :--- |
| `isInlineChild = true` | 优先分流：仅保留只读答疑与深度 1 限制 | 注入 `ask_human`、交接或任何阶段完成动作 |
| `via = 'ask_reply'`（非轮内） | 优先分流：不注入父阶段 `complete`/`outcome` 规则，保留深度 1 禁嵌套与 `ask_human` | 要求答疑成员投票或输出返工 `outcome` |
| `stage = 'salon_turn'`（含 `via = 'ask_return'`） | 注入 `salon_turn` 唯一顶层围栏 `{"action":"complete"}` 规则（明示自然语言同意不计票）+ `ask_human` 提示 | 重复注入完整 `brief`/协作者长名单；从自然语言或裸 JSON 猜票 |
| `stage = 'rework'` 且 `effectiveAccess = 'write'`（含 `via = 'handover'`） | 注入 `rework` 三态 `outcome`（`changed`/`disputed`/`no_change`）规则 + `ask_human`（`handover` 追加深度 1 禁嵌套） | 沿用初次实现的「禁 outcome」指令 |
| `stage = 'rework'` 且 `effectiveAccess = 'read'`（如 `rework_disputed → continue` 继承生产阶段只读续谈） | 默认导语标明只读续谈（不得声称已修改代码），动作指引维持合法 `rework` 围栏（推荐 `disputed` / `no_change`，兼容 `ovsr-action-validate.ts`）+ `ask_human` | 要求只读续谈成员修改代码或交付补丁；省略必填 `rework` `outcome` 触发校验失败 |
| `stage = 'implement'` 经 `via = 'ask_return' \| 'handover'` 或 `effectiveAccess = 'read'` 续谈 | 注入 `implement` 仅 `{"action":"complete"}`（禁 `outcome`）+ `ask_human`（`effectiveAccess = 'read'` 导语标明只读续谈，`handover` 追加禁嵌套） | 误按普通答疑省略阶段收尾约束，或在只读态指示改代码 |
| `stage = 'consult'`（非盲续聊） | 保留 `ask_human` 提示，不强制投票或评审 `outcome` | 注入不存在的评审 `outcome` 枚举 |

### 契约 2：`projects` 轻量目录投影（`packages/protocol/src/query-views.ts`、`packages/store/src/queries-projects.ts`（拟新增））
- `QUERY_VIEW_ALLOWED_KEYS.projects` 新增 `'detail'` / `'projection'`，并将 `'projects'` 加入 `QUERY_PROJECTION_VIEWS`；复用既有 `validateQueryInput` 与 `service-query.ts#resolveQueryDetailMode` 的同值归一与冲突拒收。
- 将 `queryProjectsView` 与 `workspaceMatchesPathSet` 从 `packages/store/src/queries-views.ts` 整体迁至 `packages/store/src/queries-projects.ts`（拟新增），复用 `packages/store/src/queries-row-mappers.ts#mapWorkspaceRow` 并在 `queries-views.ts` 原位重导出。

| 输入 | 预期行为 | 禁止行为 |
| :--- | :--- | :--- |
| `view: "projects"`（省略 `projection`/`detail` 或传 `"full"`） | 与既有行为 100% 一致，返回完整 `projects[]` 与 `workspaces[]` | 静默改变默认结构破坏既有调用或单测 |
| `view: "projects", projection: "compact"`（无筛选且无 `includeActivity`） | **省略 `workspaces` 键**，跳过 `workspaces` 表读取，保留 `projects[]`、`callerConversationId` 与请求的 `workers` | 返回 `workspaces: []` 伪装零工作区；新增额外 `workspaceSummary` 键 |
| `view: "projects", projection: "compact", includeActivity: true`（无筛选） | 省略 `workspaces` 键，以 SQL `COUNT(*) WHERE kind = 'worktree'` 计算 `worktreeCount`/`worktreeBuffer` | 省略明细后把工作树计数归零 |
| `view: "projects", projection: "compact", projectPath/projectId` | 省略 `workspaces` 键，`projects` 与 `includeActivity` 沿用既有 `resolveBoardWorkspaceMatchPaths` 同口径过滤 | 跨仓泄漏其他项目计数或擅改路径展开范围 |
| 同传 `projection` 与 `detail` 且取值不同 | 复用既有校验抛 `INVALID_INPUT` 拒收 | 静默吞掉参数冲突 |

### 契约 3：实跑档位单源叶模块 `ExecutionSummary`（`packages/protocol/src/execution-summary.ts`（拟新增））
```ts
export interface ExecutionSpec {
  readonly model: string | null;
  readonly effort: string | null;
}

export interface ExecutionSummary {
  readonly adapter: string;
  readonly requested: ExecutionSpec;
  readonly observed: ExecutionSpec;
}
```
- 由 `packages/protocol/src/index.ts` 与 `packages/protocol/src/ui.ts` 直接重导出（严守零 `node:*`、零 DOM、零 `tools.ts` 闭包）；`packages/ui/src/formatters.ts#resolveRunExecutionSpecs` 改为薄展示适配（`null` → `'默认'` / `'—'`），零改动 `packages/ui/src/index.ts`。
- **三态取值规则**：每层查键遇到非空字符串立即返回；遇到**显式 `null` 立即返回 `null` 并停止向低优先级兜底**（守住 `codex-gpt-session.ts` `model/rerouted` 清空 `observed.effort = null` 语义）；仅 `undefined` 继续向下查。
  - `requested.model` / `requested.effort`：`binding.requested` → `binding.config.requested` → `execution` → `input`（effort 依次匹配 `reasoningEffort`/`effort`/`thought_level`/`thoughtLevel`）；
  - `observed.model`：`execution.observed.model` → `binding.observed.model` → `binding.config.observed.model` → 有明确来源的 `binding.model`；
  - `observed.effort`：`execution.observed` → `binding.observed` → `binding.config.observed` → 仅 `adapter === 'codex-gpt'` 时历史镜像 `binding.reasoningEffort`。
- **MCP 暴露**：`queryRunStatusView`（`status` 视图）返回 `executionSummary`（与 `list(full)` 拆离私有基础函数，避免列表膨胀）；单 Run 终态 `WaitItem` 与 Case `selectedReports[]` 同步附带。

| 输入场景 | 预期 `ExecutionSummary` | 禁止行为 |
| :--- | :--- | :--- |
| `agy-acp` 指定 `model/thoughtLevel` 且观测一致 | `requested` 与 `observed` 分别如实填入 | `observed` 缺失时回填 `requested` |
| `codex-gpt` 槽位默认 `null/null` 且 `model/rerouted` 置 `observed.effort = null`（即使旧 `binding.reasoningEffort` 存在） | `observed.effort === null` | 用 `??` 串联导致旧 `binding.reasoningEffort` 复活 |
| 任意驱动未上报观测字段 | `observed: { model: null, effort: null }` | 用 `workers.json` 目录默认值冒充实跑结果 |

### 契约 4：Wait / Submit-Wait 结算回执与统一 `nextWait`（`packages/store/src/queries-settlement.ts`（拟新增）、`packages/mcp/src/wait-*.ts`）
```ts
export interface SelectedReport {
  readonly kind: 'delivery' | 'reply';
  readonly memberId: string;
  readonly runId: string;
  readonly postId: number;
  readonly outcome?: ReviewOutcome | ReworkOutcome;
  readonly reportBytes?: number;
  readonly executionSummary?: ExecutionSummary;
}
// WaitItem 扩展可选字段：
// readonly revision?: number;
// readonly selectedReports?: readonly SelectedReport[] | null;
// readonly executionSummary?: ExecutionSummary;
```
- **零读盘 `reportBytes`**：在 `packages/sidecar/src/settlement-diagnostics.ts#resolveOutcomeSettlement` 中，仅当 `artifactPath !== null && !artifactWriteFailed && typeof outcome.reportText === 'string'` 时，向 `result_json` 写入 `reportBytes: Buffer.byteLength(outcome.reportText, 'utf8')`（不改表、不补写历史行、不用 `preview` 长度冒充；终核查询不做磁盘 `stat`）。
- **权威选卷（`packages/store/src/queries-settlement.ts`（拟新增））**：挂载于 `queryCaseStatusView` 独立包装层（不污染被 `case_list` 复用的 `queryCaseStatusRead`），仅对同段非运行态且含有效结算锚点的 Case 装配，严格按**双锚点优先级（真实齐卷广播优先于交付锚点）**解析：
  1. **真实齐卷广播优先（`exit.anchor.broadcastPostId` 存在时最先判）**：覆盖 `consult`、`review_loop` 评审、`single` 恢复后进入正式 `review`（`resume-plan-helpers.ts`），以及 `case-advance-gather.ts` 自动预留返工失败回滚产生的「`stage = 'rework'` 但携带 V/Q/`broadcastPostId`」双锚点退出。严格核验同案同段真实 `gather` 帖、`refPostId` 对齐当前征询 Q（正式评审另核验对齐当前有效 V）、排除 `ask_gather`、未广播、缺卷与局部公开 `incomplete: true`；按广播 `replyPostIds` 顺序取卷并结合 `payload.replies` 保原席归属；**不强制 `reply.segment === case.segment`**（支持原 Q 跨段补卷合法选中上段回复）。
  2. **有效交付锚点（无广播锚点时判 `exit.anchor.deliveryPostId`）**：覆盖 `single`、`review_loop` 初次/返工交付；交付资格**直接复用 `packages/store/src/legacy-payloads.ts#isEffectiveDeliveryPayload`**（同时覆盖 `effective: false` 与 `isValidDelivery: false`），排除停止归档与盲审隐藏，严禁按历史 `currentV` 猜测。
  3. **公开沙龙收敛（可选，无上述两锚点时判 `stage === 'salon_turn'` + `exit.anchor.sourceRunId`）**：仅当能可靠定位同段非盲 `reply` 帖时纳为单条 `reply` 选卷。
  4. **历史缺字段兼容（绝不伪造）**：若历史记录仅有内嵌 `replies` 却缺独立 `postId`/`runId`，或有效交付缺来源 `sourceRunId`，**省略该类不可表达的选卷**（全缺时省略 `selectedReports`），严禁拼造 ID 或以空数组 `[]` 假装齐卷。
  5. **`outcome` 与 Run 摘要**：`outcome` 仅对正式评审回复（含 `review_loop` 与 `single` 恢复后的正式 `review`）或有效返工交付，且 `parsedAction.ok && !parsedAction.implicit && parsedAction.action?.action === 'complete'` 的合法 `ReviewOutcome` / `ReworkOutcome` 赋值（普通 `consult` 严禁据正文推断 `approve`；成员 `outcome` 绝不替代 Case `exit` 仲裁）；关联 Run 批量按 ID 单次读出 `executionSummary` 与 `result_json.reportBytes`；附加读取异常返回 `selectedReports: null` 显式表达不可用，绝不污染已确认结算态。
- **Wait 投影、预算与 `nextWait`**：
  - `packages/mcp/src/wait-projection.ts#projectCaseWaitItem`：仅同段非运行终核态（`curSeg === targetSegment && (waitState === 'settled' || waitState === 'awaiting_human')`）附 `revision` 与 `selectedReports`；`superseded`/`pending`/`error` 绝不附带（旧段隔离严格限定于 `WaitItem`，保持 `submit-wait.ts` 实时 `receipt` 语义不变）；
  - `packages/mcp/src/wait-projection.ts#projectRunWaitItem`：终态（`state === 'settled'`）附 `executionSummary`（不增顶层 `reportBytes`）；
  - `packages/mcp/src/wait-budget.ts`：**Step 1 与 Step 2 共享剥离规则**——Step 1 优先剥离 `selectedReports` 与 `executionSummary`（保留 `revision` 与 `exit`），**Step 2（`buildStep2Item`）同样显式排除 `selectedReports` 与 `executionSummary`**（防止独立自原始 `output.items` 构造 Step 2 时复活已剥离大字段并击穿至 Step 3），同时保住 `revision` 至 Step 2、Step 3 最小项与 Step 4 `submit_wait` 保底回执；
  - `packages/mcp/src/wait-orchestrator.ts#buildNextWait`：对全部非空 `pendingTargets` 统一返回 `{ targets: pendingTargets, mode: input.mode, timeoutSec: input.timeoutSec }`，并同步原行更新 `tests/unit/mcp/wait-and-mcp.test.ts:355` 为 `mode: 'any', timeoutSec: 1`（该文件现 795 行，严禁新增行）。

| 场景 | 预期 Wait / 续等输出 | 禁止行为 |
| :--- | :--- | :--- |
| 同段 `consult` / `review_loop` / `single` 恢复正式 `review` 真实广播齐卷（含自动预留返工失败回滚带双锚点） | 优先命中 `broadcastPostId`，附最新 `revision` 与按广播序排列的 `selectedReports[]`（含跨段补卷保留的合格上段回复） | 先命中 `deliveryPostId` 漏掉评审卷；混入旧答卷；未广播或 `incomplete:true` 局部公开泄漏选卷 |
| `review_loop` 全员 `approve` 但 `ReviewBasis.kind === 'unavailable'` | `selectedReports[].outcome === 'approve'` 与 `exit.reason === 'review_unverified'` 如实并存 | 以成员 `outcome` 覆盖 Case `exit` 仲裁 |
| 历史内嵌答卷缺 `postId`/`runId` 或有效交付缺 `sourceRunId` | 省略无法可靠定位的选卷（全缺时省略 `selectedReports`） | 拼造伪 ID 或返回空数组 `[]` 假装齐卷 |
| 旧段 `s1` 等到 Case 已进 `s2` | `WaitItem` 为 `state: 'superseded'`，不带 `s2` 的 `revision`/`exit`/`selectedReports`（`submit_wait` 实时 `receipt` 语义不变） | 跨段串入新段事实至 `WaitItem` |
| 选卷附加查询抛错 | `selectedReports: null`，保留已确认结算态与 `revision`/`exit` | 将已确认结算降级为 `error` 诱发重投 |
| 触发预算裁剪精确命中 Step 2 | Step 2 同样排除 `selectedReports`/`executionSummary`，保留 `revision` 与精简 `exit` | Step 2 复活 Step 1 已剥离字段导致跌落 Step 3 |
| `overseer_wait` `all` 超时或 `any` 部分满足仍有 pending | `nextWait = { targets, mode, timeoutSec }` 可直接通过 `validateWaitInput` 回传 | 丢失原 `mode` 或静默回退默认 300s 超时 |

### 契约 5：Close Schema 与 Skill / Rules 纠偏
- `packages/protocol/src/tool-schemas.ts`：`CASE_TOOL_SCHEMA` 的 `close.reason` 精确明示「去首尾空白后须为 1–128 字符、无内部空白与控制字符的短令牌（如 `manual_close`、`review_complete`；非法或省略将归一为 `manual_close`），自然语言闭案说明请写入 `summary`」，同步完善 `close.summary`、`pause.reason`、`resume.reason`（仅去首尾空白，与 `writes-resume.ts` 一致）与 `QUERY_TOOL_SCHEMA.projection`/`detail` 适用视图说明。不改 `writes-case-control.ts#closeCaseTx` 归一逻辑。
- `plugin/skills/overseer/SKILL.md` 与 `plugin/rules/AGENTS.md`：更新默认紧凑目录调法、结算回执消费路径、`exit` 为案件裁决依据、`close.reason` vs `summary` 规范及多波 `entryPaths` 简报瘦身示范。

---

## 分波清单

- [x] **Wave 1 · P0 止血：Delta 阶段指引单源、Projects 紧凑投影与 Schema/Skill 纠偏**
  - 生产改动：`packages/sidecar/src/case-prompt.ts`、`packages/protocol/src/query-views.ts`、`packages/protocol/src/tool-schemas.ts`、`packages/sidecar/src/service-query.ts`、`packages/store/src/queries-views.ts` + 新增 `packages/store/src/queries-projects.ts`（拟新增）、`plugin/skills/overseer/SKILL.md`、`plugin/rules/AGENTS.md`。
  - 测试回归：新增 `tests/integration/delta-action-guide.test.ts`（拟新增），扩展 `tests/integration/v5-compat-and-legacy-guard.test.ts`。
  - 门禁与收口：全量离线验证通过 + 异构独立盲审（`gpt-expert`）收口 P0/P1 + 独立提交。
- [ ] **Wave 2 · P1 提效：ExecutionSummary 单源下沉、Wait 结算增强、统一 `nextWait` 与文档收口**
  - 生产改动：新增 `packages/protocol/src/execution-summary.ts`（拟新增）、`packages/protocol/src/index.ts`、`packages/protocol/src/ui.ts`、`packages/ui/src/formatters.ts`、`packages/sidecar/src/settlement-diagnostics.ts`、新增 `packages/store/src/queries-settlement.ts`（拟新增）、`packages/store/src/queries-types.ts`、`packages/store/src/queries-views.ts`、`packages/protocol/src/wait.ts`、`packages/protocol/src/ports.ts`、`packages/mcp/src/wait-projection.ts`、`packages/mcp/src/wait-orchestrator.ts`、`packages/mcp/src/wait-budget.ts`、`plugin/skills/overseer/SKILL.md` 回填。
  - 文档与去重同步：更新 `docs/specs/case-protocol.md`、`docs/specs/drivers.md`，在 `docs/inbox.md` 仅精确划去第 16 行②已认领的 `nextWait` 对齐子项。
  - 测试回归：新增 `tests/unit/protocol/execution-summary.test.ts`（拟新增）与 `tests/unit/mcp/wait-settlement.test.ts`（拟新增），原行对齐 `tests/unit/mcp/wait-and-mcp.test.ts:355`，扩展 `tests/integration/wave2-exit-single-track.test.ts` 与 `tests/integration/wave2-blind-lighten-and-refill.test.ts`。
  - 门禁与收口：全量离线验证 + 双 profile 构建验证 + 异构独立盲审（`gpt-expert`）收口 P0/P1 + 独立提交，随后独立收尾提交 `git rm` 删除过程 Plan 与 Notes。

---

## 验收标准

### 自动验证
1. 全部新增单测与集成测试及全仓离线测试 `pnpm run test:all` 全绿（0 失败、0 跳过）；
2. `pnpm run typecheck`（protocol / node / ui 三分层）零报错；
3. `pnpm run version:check`、`pnpm run test:spec`、`pnpm run test:portable` 全绿；
4. `pnpm run check:capacity` 全部改动与新增文件严格 `<= 800` 行，`packages/protocol/src/legacy-compat.ts <= 80` 行（零触碰），`packages/ui/src/index.ts` 保持精确 29 项纯 `.ts` 公开运行时导出；
5. `pnpm run build` 成功产出 11 文件单层静态包，压缩后 `board.html <= 900 KiB`，`@ovsr/protocol/ui` 零 `tools.ts` 可达闭包，7 包单向 DAG 零违规。

### 人工确认
1. 审阅 `next..plan/coordination-efficiency` 汇总 diff，确认范围克制且未误删 `docs/inbox.md` 未实施项；
2. 可选在隔离 `next` profile 实机抽检：`projects(projection:"compact", includeWorkers:true)` 省略 `workspaces` 体积骤降、持久沙龙公开轮显式 `complete`、齐卷结算回执直接携带 `revision`/`selectedReports`/`executionSummary` 且未知 `observed` 不冒充 `requested`；
3. 由用户自行决定合并进 `next`、清理隔离 worktree 与后续版本发布。
