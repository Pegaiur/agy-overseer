# plan-blind-review-lighten-and-driver-guards

> 状态：施工中

## 1. 目标与非目标

### 目标（盲审去敌手减负 + 原 Q 补缺卷 + 驱动 P1 守卫收口 · 零 DDL 变更 · 零 MCP 工具增删）

基于 `next@0184cab`（`v5.2.2`），完整吸收开工前 `gpt-expert`（`gpt-6.3-astra/xhigh`，`run-bc74e4f5-b55b-4903-8bbc-8e0b9f06d84e`）1v1 独立盲审的 **8 项阻塞纠偏（B1–B8）与 5 类细化建议**，按 4 个 Wave 完成盲审去敌手化重构与驱动 P1 守卫收口：

- **Track A · 驱动 P1 守卫收口（`@ovsr/drivers` + `@ovsr/sidecar` · Wave 1）**
  1. **D-01（公共 ACP `configOptions` 按 `id` 合并，封堵只读复核旁路）**：区分会话打开（`session/new`、`session/resume`）返回的完整快照与运行期局部更新；将按 `id` 合并（更新同名项、追加新项、保留本次局部推送未携带的历史项）下沉至 `packages/drivers/src/acp-session.ts#applyObservedConfigUpdate` 及公共 `session/set_config_option` 数组回包更新路径；删除 `packages/drivers/src/hermes-acp-helpers.ts#updateObservedFromSetResult` 中的重复手工合并，**严格保留**仅核验 `edit_approval_policy` 自身值（不回退通用 `mode` 别名）的只读降级守卫。
  2. **D-02（ACP 权限拒绝升级为「连续上限 + 宽松总上限」双阈值）**：在 `packages/drivers/src/acp-permission.ts` 将 `AcpPermissionDenialTracker` 升级为 `consecutiveDenials`（沿用既有语义：默认允许连续 `5` 次 `reject_once`，第 `6` 次触达 `>= maxDenials` 熔断）+ `totalDenials`（默认允许累计 `15` 次，第 `16` 次触达 `>= maxTotalDenials` 熔断，永不清零防慢速振荡死循环），新增纯函数 `shouldResetAcpPermissionDenials(updateType, update)`（仅在 `acp-lifecycle.ts` 通过 `sessionId` 匹配与 `promptAcceptingUpdates` 门禁后触发，要求非空白 `agent_message_chunk` 文本——兼容嵌套 `content.text` 与顶层 `text`——或 `tool_call_update` 的 `status === 'completed'`，排除 `tool_call` 发起与失败/取消/拒绝/进行中事件）；`packages/drivers/src/acp-lifecycle.ts` 仅增最小调用行；熔断文案按触发维度精确区分连续上限与累计上限。
  3. **D-03（`codex-gpt` 交互拒收作用域收口）**：将共享作用域匹配谓词抽离至 `packages/drivers/src/codex-gpt-protocol.ts`，由 `packages/drivers/src/codex-gpt-connection.ts#dispatchCodexServerRequest` 与 `packages/drivers/src/codex-gpt-session.ts` 缓冲重放端统一消费（严守 `codex-gpt-session.ts` 782/800 容量红线）：
     - 接收当前已确认 `turnId: string | null`，当 `scope.turnId !== null && turnId !== null && scope.turnId !== turnId` 时与错 `threadId` 对齐直接回 `-32602`（`Invalid params: turnId mismatch`），不污染当前轮 warning 与计数；
     - `sentTurnStart === true` 后收到缺 `threadId` 或缺 `turnId`（或两者均缺）且未与当前已知 ID 冲突的无作用域交互请求时，在确权前入缓冲、确权后及重放时均计入当前活跃轮连续拒收计数并按上限熔断（缺一 ID 而另一 ID 明确不匹配者仍拒收不计入）。
  4. **D-04（`hermes-acp` 只读未观测告警 + 只读边界提示微调与 Sidecar `access` 显式透传）**：`packages/drivers/src/hermes-acp-helpers.ts#negotiateHermesSessionConfig` 在 `readonlyTask === true` 且未观测到 `edit_approval_policy` 时追加去重 warning `readonly_policy_unverified`（诚实披露，不强停、不伪造已硬锁）；微调 `packages/drivers/src/source-context.ts#READONLY_TASK_BOUNDARY_SECTION` 强调优先使用原生只读文件/检索工具、避免 shell/终端及写入/需审批操作（零净增行，不耦合驱动私有工具名）；`packages/sidecar/src/case-prompt.ts` 与 `packages/sidecar/src/dispatch-context.ts`（覆盖单发与多成员两处入口，守住 789/800 行红线）显式透传实际 `access`。

- **Track B · 盲审去敌手化与原 `Q1` 定点补缺卷（`@ovsr/protocol` → `@ovsr/store` → `@ovsr/sidecar` · Wave 2）**
  5. **B-01（确立「Worker 侧强隔离 + 外部轻提示零硬锁 + 临时轮脱敏独立加固」新边界）**：
     - **完整保留并独立显式化 Worker 侧物理隔离（含 B1 跨案来源链）**：
       - 正式盲审回合（`review` / `salon_blind` / 盲 `consult`）`collectVisibleRepliesForTurn` 恒返回 `[]`；
       - 非盲审后续回合（`rework`、`salon_turn`、非盲 `consult`、`ask_reply` 数字 `refs` 索引与展开）以及 `findDeliveryForReview`、`loadEffectiveDeliveryForCase`（含历史库兼容回退）显式基于 `unpublishedSolicitIds` 过滤未广播盲卷答卷与关联交付，**不再依赖外部 `hidden` 标志**；
       - **跨案 `sourceRunId` 独立 Worker 来源资格判定（吸收 B1）**：在 `@ovsr/store` 提供单源资格判定（依据来源 Run 所属 Case 的盲审征询与 `gather` 广播事实判断是否归属未广播盲卷），由 `packages/sidecar/src/service-case-multi.ts`（启动预检）与 `packages/sidecar/src/dispatch-context.ts`（单发/多成员、`default`/`changes` 来源解析）统一调用，杜绝通过新建 Case 指定 `sourceRunId` 将未广播盲审报告喂给其他 Worker；
       - 盲审回合不注入 `ovsr-peer`、不下发协作者名册与 `ask_peer`/`handover` 提示，`in_flight` 期间继续禁止同案并发重开新评审与盲审成员 `handover`/`inlinePeer`；
       - **保留 `salon_blind` 正常首轮持久 seed（吸收 B6）**：严格遵守 `docs/specs/drivers.md` 契约——正常 `salon_blind` 首轮无持久历史时保持持久 seed（`ephemeral: false`），显式重跑/原 Q 补跑、`review_loop.review`、独立盲审 `consult` 与 `ask_reply` 强制临时（`ephemeral: true`）；Hermes 盲审强制 `memoryScope: 'run'`；盲审线程标题保持中性格式；
       - **独立保留并补全临时线程脱敏（吸收 B7）**：`sanitizeEphemeralBoardRun`、外部 `threadId` 对临时轮的剥离、临时轮禁 `open_scene`（`ephemeral_run_no_scene`）与禁 `reconcile` 完整保留，并**新增剥离生效临时轮外部投影中的 `input.threadId`（及 `codex-thread:` `input.sessionKey`）**（覆盖 `queries.ts` 与 `board-projection.ts`，保留内部库值供规划器读取）。
     - **彻底移除外部/看板/Artifact/Reconcile/OpenScene/Close 敌手硬锁**：
       - 10 个 `overseer_query` 视图（含 `artifact`、`list`、`status`、`detail`、`case_detail`、`reconcile`）、`overseer_wait` / `overseer_submit_wait`、看板全出口（`open_board`、`board_list`、`board_detail`、`open_scene`）、`closeCaseTx` 与 `writes-primitives.ts` / `writes-case-reserve.ts` 隐藏冲突遮罩不再因盲审屏蔽正文、`reason`、`activityText`、`stopEvidence`、`caseTitle`、`toolEvents`、`result`、`triggerRun` 归因或阻断 `artifact`/`reconcile`/`open_scene`/`close`；
       - **严格区分三类盲审状态（吸收 B4）**：
         1. `unpublishedSolicitIds`（全案所有未广播的盲审 Q）→ 仅用于 Worker 侧隔离；
         2. 当前可补跑 / 可局部公开征询 → 严格绑定当前实际 `current_q` / `exitFact.anchor.solicitPostId`、当前阶段及当前有效交付版本 `V`（一旦新 Q 如 `Q2` 建立或广播，历史失败旧卷 `Q1` 绝不回潮重新激活操作资格）；
         3. 外部轻提示 `blindReviewPending` / `blockingBlind` → 经共享投影逻辑结合既有 `caseState`（零新增逐案 SQL）计算：`closed` 时恒清零为 `blindReviewPending: false, blockingBlind: { blocked: false, state: null, solicitPostId: null }`；非 `closed` 仅反映当前活跃/当前未广播盲 Q（`in_flight` / `ready_to_publish` 置 `blindReviewPending: true, blocked: true`；`failed_incomplete` 置 `blindReviewPending: false, blocked: false`）。
  6. **B-02（原 `Q1` 定点补缺卷 + 防提前齐卷竞态 + 统一广播构造与局部 `publish`）**：
     - 覆盖全部 3 类盲审/盲写模板（`consult(independentReview)` / `review_loop(review)` / `salon(salon_blind)`）；
     - **原 `Q1` 补缺卷预留契约（吸收 B3）**：
       - `packages/store/src/writes-resume-context.ts` 严格按当前实际 Q 装配 `incompleteBlindSolicit`（含 `solicitPostId`、`stage`、`requiredMembers`、`repliedMembers`、`missingMembers`、`deliveryPostId`、`cycle`、`round`）；
       - `packages/protocol/src/resume-plan.ts` + `resume-plan-helpers.ts`：`failed_incomplete` 下 `resume`（省略 `next` 或 `next: 'continue'`）返回 `kind: 'review'`、`next: 'continue'`、`reuseSolicitPostId: Q1`、`solicitPostId: Q1`（保持只读与正式盲审语义，绝不降级为普通续谈），省略 `targetMembers` 自动仅补跑 `missingMembers`，传 `targetMembers` 校验均属原 `Q1` 名册；显式 `next: 'review'` 仍新建独立 `Q2` 整轮重审；
       - `packages/sidecar/src/case-engine-resume.ts` 消费 `plan.reuseSolicitPostId` 时**完全省略 `triggerPost`**，显式传入 `existingTriggerPostId: plan.reuseSolicitPostId`、`setCurrentQ: false`、`independentReview: true`，在 `turnContext` 显式写入 `solicitPostId: Q1`（继承原 `stage`、`deliveryPostId`、`cycle`、`round`），并在 `salon_blind` 补跑将 `explicitReviewRetry: true` 固化到 Run 输入。
     - **防提前齐卷竞态（吸收 B2）**：`packages/sidecar/src/case-advance-gather.ts#planGatherStageAdvance` 在进入齐卷广播与模板仲裁**之前**，无条件核查同一 `solicitPostId` 是否仍存在直接在途尝试（`triggerPostId === solicitPostId` 且非轮内子 Run 的活跃 Run，不限 `segment`）；只要仍有直接在途尝试，立即返回 `null` 等待全部停稳后再结算。若主动重跑已交卷成员失败且未产出新回复，沿用其既有有效回复。
     - **统一答卷选择与广播载荷构造（吸收 B5）**：在 `@ovsr/store` 抽离事务内单源助手（按原名册去重取每席 `id` 最大的最新有效 `reply`，保留普通 `consult` `handover` 原席位归属，生成同源的 `replyPostIds`、`replies`、`incomplete`、`missingMembers`），由 `planGatherStageAdvance`、**`writes-resume.ts#resumeCaseTx(next: 'publish')`** 与 **`writes-case-multi.ts#publishBroadcastAndReserveTx`** 三处共同复用；`publish` 在事务内显式核查该 `solicitPostId` 零活跃直接 Run 且至少有 1 份有效回复（0 回复拒收 `blind_review_empty`）；下游 `case-prompt.ts`（`rework` / `salon_turn` / `consult` 续谈）优先消费广播 `payload.replyPostIds` 精确选中的回复集合（保留历史仅嵌入 `gather.payload.replies` 兼容路径），杜绝已被替代的旧答卷混入返工/续谈；`published` 后保持需协调者显式指定 `rework` 或 `continue`。
     - **`salon_blind` 被替代 seed 隔离（吸收 B6）**：`packages/sidecar/src/session-reuse.ts`（当前 796/800，须拆出纯辅助模块防超限）在判定 `salon_blind` 持久 seed 解锁时，校验该 seed `runId` 确为对应 `gather` 广播实际选中的来源 Run；若原持久 seed 已被后续临时重跑替代，则该旧 seed 不再作为公开轮恢复锚点（自动预留与实际启动采用同一判定）。

- **Track C · 看板 UI 去硬锁瘦身、评审轨跨段修复与原型看样（`@ovsr/ui` + `scripts/ui-preview-scenarios.ts` · Wave 3）**
  7. **U-01（前置原型与信息密度确认 · 吸收 B8）**：在正式修改 UI 组件前，先确认盲审去遮罩后的信息密度与进度条文案规范（复用既有卡片与详情布局，不新增布局/IA 范式；移除全屏/全卡遮罩墙后直接在既有 `RunDetailView`/`CaseDetailView` 呈现实时活动、报错子因与报告，同步更新 `scripts/ui-preview-scenarios.ts` 并经 `pnpm run ui:preview` 看样验证）。
  8. **U-02（UI 瘦身 + 跨段评审轨与 `ask_human` 保留）**：
     - 将 `packages/ui/src/blind-visibility.ts:368-498` 中的 `ask_human` 问题与选项提取职责独立保留/迁出，删除 498 行敌手防泄传递闭包与二次遮罩逻辑；
     - 完整清理全部消费方：`RunDetailView.tsx`、`RunOverviewTab.tsx`、`CaseDetailView.tsx`、`CaseTimeline.tsx`、`MasterListCards.tsx`、`MasterListCaseGroup.tsx`、`MasterList.tsx`、`CaseSeatCards.tsx`、`CaseTemplateVisuals.tsx`、`ReviewBasisSection.tsx`、`host-context.ts`、`review-basis-delivery.ts`、`conversation-lanes.ts`、`run-merge.ts`、`controller-detail.ts`、`controller-ui-actions.ts`、`state-merge.ts`、`primitives.ts`、`reason-labels.ts`、`review-loop-visuals.ts`、`salon-visuals.ts`；
     - **修复评审轨跨段拆分与交卷态偏差（吸收 3.3）**：`review-loop-visuals.ts` 正式评审按 `solicitPostId` 聚合（不把 `segment` 混入分组键），按席位最新有效答卷判定；`template-visuals.ts#deriveBlockingBlindVisual` 区分最新尝试状态与已有有效交卷状态；`salon-visuals.ts` 闭案后不从历史未广播集合重新推导活跃盲写提示；
     - 严格维持 `packages/ui/src/index.ts` **精确 29 项纯 `.ts` 公开导出不变**与零循环依赖。

- **Track D · 手册规则、全部 4 份活体 Spec 回写与全量门禁（Wave 4）**
  9. 同步更新 `plugin/rules/AGENTS.md`、`plugin/skills/overseer/SKILL.md` 及全部受影响活体 Spec：`docs/specs/drivers.md`、`docs/specs/case-protocol.md`、`docs/specs/kernel-store.md`、`docs/specs/runtime-packaging.md`（吸收 3.5）；完成 `pnpm run ui:preview` 最终视觉确认与全仓离线门禁验证。

### 非目标（严格边界，严禁越界）

- **不触碰「纯竞态内核」红线**：不替宿主放行任何 ACP/Codex 工具审批，不擅自给 `agy-acp` 加 `--sandbox` 或在未实机探明前给 `codex-gpt` 强塞未经验证的 `sandbox`/`approvalPolicy` 字段；不放松 `unknown` 留锁必须人工 `release` 的诚实停稳契约。
- **不放松临时线程脱敏**：`sanitizeEphemeralBoardRun`、外部 `threadId` / `input.threadId` 对临时轮的剥离、临时轮禁 `open_scene`/`reconcile` 均完整保留并加固。
- **不新增或修改 SQLite DDL / MCP 工具数量**：保持 4 表 `STRICT` Schema、10 个规范 MCP 工具、11 文件纯静态单层包与 7 包单向 DAG 不变。
- **不顺带处理 `docs/inbox.md` 中无关专项**：Windows 可执行安全专项、三驱动 `dispose()`、`review_loop` 返工前版 Fail-Open、`LiveTime` 1s 性能优化等仍留存 `docs/inbox.md`。

---

## 2. 变更前预检与协议契约表

### 2.1 容量与归属预检（所有生产与测试文件硬上限 `<= 800` 行）

| 紧容量文件 | 当前行数 | 余量 | 施工结构归属策略 |
| :--- | :---: | :---: | :--- |
| `packages/sidecar/src/session-reuse.ts` | 796 | 4 | 严禁直接追加逻辑；将广播选中 seed 校验等独立纯逻辑拆至新辅助模块（如 `packages/sidecar/src/session-reuse-helpers.ts`，拟新增） |
| `packages/sidecar/src/dispatch-context.ts` | 789 | 11 | 严禁直接膨胀；跨案 `sourceRunId` Worker 资格校验下沉至 `@ovsr/store`，`dispatch-context.ts` 仅做简洁调用 |
| `tests/integration/w4a-codex-gpt.test.ts` | 787 | 13 | 严禁追加整组新场景；D-03 回归复用 `tests/integration/wave2-3-drivers-hardening.test.ts`（已含错 `turnId` 602 夹具） |
| `packages/drivers/src/codex-gpt-session.ts` | 782 | 18 | 共享作用域匹配谓词落位 `codex-gpt-protocol.ts`（539 行）与 `codex-gpt-connection.ts`（554 行），`codex-gpt-session.ts` 仅做 1–2 行替换 |
| `packages/drivers/src/acp-lifecycle.ts` | 749 | 51 | `shouldResetAcpPermissionDenials` 落位 `acp-permission.ts`（485 行），`acp-lifecycle.ts` 仅增 1–3 行调用 |
| `packages/drivers/src/source-context.ts` | 739 | 61 | 仅原地微调 `READONLY_TASK_BOUNDARY_SECTION` 文案（零净增行） |

### 2.2 协议与状态机契约表（输入 / 预期转移 / 禁止行为）

#### 表 A · 驱动守卫契约（Track A）

| 场景 / 输入 | 预期转移与输出 | 禁止行为 |
| :--- | :--- | :--- |
| `session/new` 或 `session/resume` 返回完整 `configOptions`；随后运行期 `session/update(config_option_update)` 或 `session/set_config_option` 返回局部 `configOptions` 数组（省略 `edit_approval_policy`） | 会话打开保持完整快照语义；运行期数组回包统一经 `acp-session.ts` 按 `id` 合并（更新同名、追加新项、保留旧 `edit_approval_policy`）；`hermes-acp-helpers.ts` 仅核验 `edit_approval_policy` 自身值 | 严禁整表覆盖运行期 `state.configOptions`；严禁以通用 `mode` 别名替代 `edit_approval_policy` 核验 |
| ACP 在途收到权限请求（含 `reject_once`）：连续拒收 5 次内收到合法进展（已过 `sessionId` 与 `promptAcceptingUpdates` 门禁的非空白 `agent_message_chunk` 文本，或 `tool_call_update(status="completed")`）后再次触发 | 连续计数归零（`consecutiveDenials = 0`），`totalDenials` 持续递增不归零；满足 `consecutiveDenials < 5 && totalDenials < 15` 继续回 `selected(reject_once)` | 严禁在 `tool_call` 初始发起、空白文本或失败/取消/拒绝/进行中事件清零；严禁移除宽松总上限 |
| ACP 在途拒绝达第 6 次连续拒绝（`consecutiveDenials >= 5`）或第 16 次累计拒绝（`totalDenials >= 15`），或无 `reject_once` / 启前 | 立即建唯一单调 8s 截止，回有界 `cancelled` + 锁存 `blocked/interaction_unavailable` 触发强停，文案精确区分连续上限与累计上限 | 严禁回 `reject_always` 或静默放行；严禁覆写已同步锁存的 `endTurnLatched` |
| `codex-gpt` 已确认当前 `turnId` 后收到错 `turnId` 服务端请求（或缺一 ID 但另一 ID 明确不匹配） | 直接回 `-32602`（`Invalid params: turnId mismatch` / `threadId mismatch`），不记当前轮 warning，不递增连续拒收计数 | 严禁回 `-32000` 或污染当前轮熔断计数 |
| `codex-gpt` 在 `sentTurnStart === true` 后收到无作用域交互请求（缺 `threadId`、缺 `turnId` 或两者均缺，且无明确 ID 冲突） | 回 `-32000`；确权前按序缓冲、确权后及重放端经共享匹配谓词统一递增 `consecutiveInteractionDenials`，达上限（默认 8 次）落 `unknown/interaction_unavailable` 留锁 | 严禁因作用域缺省而绕过缓冲重放或永不熔断 |
| `hermes-acp` 只读任务未在服务端观测到 `edit_approval_policy` | 记录去重 warning `readonly_policy_unverified` 并继续执行 | 严禁静默跳过零披露，亦严禁伪造 `observed.mode = "ask"` 或阻断合法无该选项的服务端 |

#### 表 B · 盲审去敌手化、Worker 独立隔离与原 `Q1` 补缺卷契约（Track B）

| 场景 / 输入 | 预期转移与输出 | 禁止行为 |
| :--- | :--- | :--- |
| 盲审 `in_flight` / `failed_incomplete` / `ready_to_publish` 期间外部调用 10 视图、`artifact`、`reconcile`、`open_scene`、`close` 或看板 | 外部直接返回真实内容、实时活动、`reason`、`stopEvidence`、`caseTitle`、`triggerRun` 与产物；仅在非 `closed` 时按当前活跃/未广播 Q 附轻提示 `blindReviewPending` / `blockingBlind`；`closed` 后恒清零 | 严禁因盲审返回 `hidden: true`、`content: null`、`reason: null`、`stopEvidence: null` 或 `STALE_CONTROL/blind_review_pending` 锁死外部读取与闭案 |
| 任意生效临时轮（含输入声明 `threadId` 但被盲咨强转临时的 Codex Run）经外部 `query`/`board`/`open_scene`/`reconcile` 读取 | 共享清洗出口同步剥离顶层 `threadId`、`binding.threadId`、`input.threadId` 与 `codex-thread:` 会话键；临时轮保持禁 `open_scene`（`ephemeral_run_no_scene`）与禁 `reconcile` | 严禁在拆盲审遮罩时误伤临时轮清洗或暴露 `input.threadId` |
| 跨案或同案任意 Worker 构造 Prompt（单发/多成员 `sourceRunId` 含 `default`/`changes`、正式盲审、非盲后续轮、`ask_reply` 数字 `refs`、`findDeliveryForReview`、`loadEffectiveDeliveryForCase`） | 经独立 Worker 来源/帖子可见性判定（依据 `unpublishedSolicitIds` 及来源 Case 征询与 `gather` 广播事实）：正式盲审回复恒空；未广播盲卷答卷、交付与跨案 `sourceRunId` 均拒绝注入 Worker 上下文 | 严禁跨案经 `sourceRunId` 或同案数字 `refs` 将未广播盲审报告喂给其他 Worker |
| 盲审 `Q1` 当前处于 `failed_incomplete`（零在途，且绑定当前实际 Q 与有效交付 V）：调用 `resume`（省略 `next` 或 `next: 'continue'`） | 内部生成正式盲审计划 `kind: 'review', next: 'continue', reuseSolicitPostId: Q1, solicitPostId: Q1`（保持只读）；预留时**完全省略 `triggerPost`**、设 `existingTriggerPostId: Q1, setCurrentQ: false`、显式写 `turnContext.solicitPostId = Q1`（继承 `stage`/`deliveryPostId`/`cycle`/`round`）；省 `targetMembers` 自动仅补 `missingMembers`，传 `targetMembers` 校验属原 `Q1` 名册；`salon_blind` 补跑固化 `explicitReviewRetry: true` | 严禁新建 `triggerPost` 覆盖 `Q1`；严禁按普通 `continue` 降级绕过盲审隔离/仲裁；严禁给只读评审席授写权 |
| 原 `Q1` 并发补跑 `[A, B]`（A 已有旧答卷 `A1`），`B2` 先完成而 `A2` 仍在途 | `planGatherStageAdvance` 无条件检出 `Q1` 仍有活跃直接 Run（`A2`），返回 `null` 等待全部尝试停稳；待 `A2` 结束后按原名册每席取 `id` 最大最新有效答卷合卷广播（若 `A2` 失败无新答卷，沿用 `A1`） | 严禁因 `A1 + B2` 凑齐名册而在 `A2` 仍在途时提前广播/仲裁；严禁同席重复计入旧答卷 |
| `Q1` 失败 → 显式 `next: 'review'` 创建 `Q2` → `Q2` 正常广播 → 再次调用 `continue` / `publish` / `close` | 历史失败 `Q1` 仅留存在 `unpublishedSolicitIds`（供 Worker 隔离），**永不回潮**成为当前 `blockingBlind` 或可补跑/可公开目标 | 严禁 `Q2` 广播后重新激活历史 `Q1` 导致误公开覆盖 `Q2` 广播 |
| 当前 `failed_incomplete`（零在途）调用 `resume(next: 'publish')` | 事务内显式复核 `Q1` 零活跃直接 Run 且至少有 1 份有效回复，经唯一共用广播构造器按席位取最新答卷写入 `gather(incomplete: true, missingMembers)`，推至 `waiting/needs_ruling/published`（之后须显式指定 `rework` 或 `continue`）；0 份回复拒收 `blind_review_empty`；下游 Worker 优先消费广播 `payload.replyPostIds` 选中集 | 严禁 `resumeCaseTx` 与 `publishBroadcastAndReserveTx` 各自双写漂移；严禁在有在途 Run 时允许 `publish`；严禁将已被替代的旧答卷或 `invalid_action` 误作批准喂给下游 |
| `salon_blind` 首轮 `A1` 为持久 seed → 主动重跑临时 `A2` 替代 `A1` 并写入 `Q1` 广播 | 保留正常首轮持久 seed 契约；公开轮预留与启动统一校验 `A1` 是否在广播选中 `runId` 集合中——已被 `A2` 替代的 `A1` 不可解锁复用，冷启公开轮 | 严禁笼统强制正常首轮 `salon_blind` 为临时；严禁复用已被替代的旧 seed 会话上下文 |

---

## 3. 分波清单

### Wave 1 · Track A：驱动层 P1 守卫收口（`@ovsr/drivers` + `@ovsr/sidecar`）
- [ ] **1.1（D-01）** `packages/drivers/src/acp-session.ts` + `packages/drivers/src/hermes-acp-helpers.ts`：区分会话打开完整快照与运行期按 `id` 合并（覆盖 `session/update` 与公共 `set_config_option` 数组回包）；删除 `hermes-acp-helpers.ts` 重复合并代码并保留 `edit_approval_policy` 自身值复核；补单测。
- [ ] **1.2（D-02）** `packages/drivers/src/acp-permission.ts` + `packages/drivers/src/acp-lifecycle.ts`：实现「连续允许 5 次（第 6 次熔断）+ 累计允许 15 次（第 16 次熔断）」双阈值与 `shouldResetAcpPermissionDenials`（在会话匹配与 `promptAcceptingUpdates` 后仅对非空白文本或 `tool_call_update(completed)` 归零连续计数），精准区分熔断文案；更新 `tests/unit/drivers/wave2-3-acp-hardening.test.ts`。
- [ ] **1.3（D-03）** `packages/drivers/src/codex-gpt-protocol.ts` + `packages/drivers/src/codex-gpt-connection.ts` + `packages/drivers/src/codex-gpt-session.ts`（守住 `<= 800` 行）：抽离共享作用域匹配谓词，错 `turnId` 统一回 `-32602`，无作用域交互请求在缓冲/重放与确权后均计入当前活跃轮熔断；在 `tests/integration/wave2-3-drivers-hardening.test.ts` 补齐 4 组定向回归。
- [ ] **1.4（D-04）** `packages/drivers/src/hermes-acp-helpers.ts` + `packages/drivers/src/source-context.ts` + `packages/sidecar/src/case-prompt.ts` + `packages/sidecar/src/dispatch-context.ts`（单发与多成员两处入口）：补 `readonly_policy_unverified` 去重告警、微调 `[只读任务边界]` 文案、显式透传 `access`；补回归并完成 Wave 1 的 `gpt-expert` 1v1 盲审。

### Wave 2 · Track B：盲审去敌手化、Worker 独立隔离与原 `Q1` 补缺卷（`@ovsr/protocol` → `@ovsr/store` → `@ovsr/sidecar`）
- [ ] **2.1（协议契约与恢复规划）** `packages/protocol/src/resume-plan-helpers.ts` + `packages/protocol/src/resume-plan.ts` + `packages/protocol/src/exit-boundary.ts`：新增 `IncompleteBlindSolicitHint` 与 `ResolvedResumePlan.reuseSolicitPostId`；实现当前实际 Q 绑定的 `failed_incomplete` 原 Q 补缺卷（保持正式盲审语义与只读）、显式 `review` 开新 Q2、显式 `publish` 放行零在途有回复局部公开（`published` 后须显式指定 `rework`/`continue`）；对齐 `exit-boundary.ts`（覆盖 `review_incomplete` 真实 `fault` 分支）建议动作。
- [ ] **2.2（Store 去敌手硬锁 + Worker 来源资格判定 + 统一广播构造 + 临时轮 `input.threadId` 脱敏）** `packages/store/src/visibility.ts` + `packages/store/src/queries.ts` + `packages/store/src/queries-views.ts` + `packages/store/src/queries-views-extra.ts` + `packages/store/src/board-projection.ts` + `packages/store/src/board-exit-projection.ts` + `packages/store/src/board-queries.ts` + `packages/store/src/board-artifact.ts` + `packages/store/src/board-counts.ts` + `packages/store/src/writes-case-control.ts` + `packages/store/src/writes-case-multi.ts` + `packages/store/src/writes-resume-context.ts` + `packages/store/src/writes-resume.ts` + `packages/store/src/writes-primitives.ts` + `packages/store/src/writes-case-reserve.ts` + `packages/store/src/session-keys.ts` + `packages/store/src/index.ts`：
  - 瘦身 `visibility.ts`：分离全历史 `unpublishedSolicitIds`（Worker 隔离）与当前未 superseded 盲 Q 进度态（利用既有 `caseState` 实现闭案清零，零新增 SQL）；解除全部外部 10 视图、看板、`artifact`、`close` 与冲突诊断的盲审遮罩；
  - 提供单源 Worker 来源资格判定（跨案 `sourceRunId` + 同案交付/帖子过滤）与事务内统一广播答卷构造器（`resumeCaseTx(publish)` 与 `publishBroadcastAndReserveTx` 共用，核查零活跃直接 Run，按原席位取最新答卷写入 `incomplete`/`missingMembers`）；
  - 完整保留 6 处临时轮保护并扩展外部清洗剥离生效临时轮 `input.threadId`。
- [ ] **2.3（Sidecar Worker 显式隔离 + 原 `Q1` 预留与防提前齐卷 + `salon_blind` seed 校验）** `packages/sidecar/src/case-prompt.ts` + `packages/sidecar/src/dispatch-context.ts` + `packages/sidecar/src/service-case-multi.ts` + `packages/sidecar/src/case-engine-resume.ts` + `packages/sidecar/src/case-advance-gather.ts` + `packages/sidecar/src/session-reuse.ts`（按容量拆分 `session-reuse-helpers.ts` 拟新增）+ `packages/sidecar/src/scene.ts` + `packages/sidecar/src/service-query.ts` + `packages/mcp/src/wait-projection.ts`：
  - 接入独立跨案 `sourceRunId` 与同案 `unpublishedSolicitIds`（含数字 `refs`、`findDeliveryForReview`）；`rework`/`salon_turn`/`consult` 优先消费广播 `payload.replyPostIds` 选中集；
  - `case-engine-resume.ts` 复用 `Q1` 时省略 `triggerPost`、显式写 `turnContext.solicitPostId = Q1`、`salon_blind` 固化 `explicitReviewRetry: true`；
  - `case-advance-gather.ts` 无条件先验 `Q1` 零活跃直接 Run 再齐卷仲裁并按原席位取最新回复；
  - `session-reuse.ts` 校验 `salon_blind` 持久 seed 确为广播选中 Run 才解锁复用；`scene.ts` 与 `reconcile` 移除盲审拒收保留临时轮拒收。
- [ ] **2.4（协议/存储/集成回归校准与 1v1 盲审）** 校准受替代断言并补齐四大核心验收场景（跨案 `sourceRunId` 隔离、`[A, B]` 并发重跑不提前齐卷、`Q1` 失败 → `Q2` 广播后 `Q1` 永不复活、局部 `publish` 后 Worker 仅消费广播选中集 + `salon_blind` 被替代 seed 禁复用 + 临时轮 `input.threadId` 脱敏），完成 Wave 2 的 `gpt-expert` 1v1 盲审。

### Wave 3 · Track C：看板 UI 瘦身、评审轨跨段修复与原型看样（`@ovsr/ui` + `scripts/ui-preview-scenarios.ts`）
- [ ] **3.1（前置样板与契约校准）** 确认去遮罩仅复用既有 Run/Case 详情与卡片布局（不引入新布局范式），先更新 `scripts/ui-preview-scenarios.ts` 补齐盲审在途轻提示与 `failed_incomplete` 缺卷直出报告/失败子因场景；提取/独立保留 `blind-visibility.ts:368-498` 的 `ask_human` 解析逻辑。
- [ ] **3.2（UI 去敌手遮罩瘦身 + 跨段评审轨修复）** 瘦身 `packages/ui/src/blind-visibility.ts` 并清理全部 21 处消费方中的盲审隐藏遮罩分支；修复 `packages/ui/src/review-loop-visuals.ts` 按 `solicitPostId` 聚合跨段评审节点、修复 `packages/ui/src/template-visuals.ts` 区分最新尝试与已交卷态、确保 `packages/ui/src/salon-visuals.ts` 闭案后不回溯活跃盲写提示；严守 `packages/ui/src/index.ts` 精确 29 项公开导出不变。
- [ ] **3.3（UI 回归、看样预览与 1v1 盲审）** 校准全部受影响 UI 单测与集成测试，运行 `pnpm run ui:preview` 生成 `dev-temp/board-preview.html`（拟新增），完成 Wave 3 的 `gpt-expert` 1v1 盲审。

### Wave 4 · Track D：手册规则、4 份活体 Spec 回写与全量门禁
- [ ] **4.1** 更新 `plugin/rules/AGENTS.md`、`plugin/skills/overseer/SKILL.md` 及 4 份活体 Spec：`docs/specs/drivers.md`、`docs/specs/case-protocol.md`、`docs/specs/kernel-store.md`、`docs/specs/runtime-packaging.md`（含文末 `## 变更决策与待偿债务`）。
- [ ] **4.2** 运行全仓离线门禁：`pnpm run typecheck`、`pnpm run version:check`、`pnpm run check:capacity`、`pnpm run test:spec`、`pnpm run test:portable`、`pnpm run test:all`、`pnpm run build`。
- [ ] **4.3** 交付 `dev-temp/board-preview.html`（拟新增）供人工最终看样确认，待人工拍板后决定发版与 Plan/Notes 独立收尾提交。

---

## 4. 验收标准（自动验证 / 人工确认单列）

### 自动验证（全部离线可执行，退出码 0）
- **Track A 驱动回归**：`wave2-3-acp-hardening.test.ts`、`wave2-3-drivers-hardening.test.ts`、`w4a-hermes-acp.test.ts`、`source-context.test.ts` 覆盖 `configOptions` 按 `id` 合并防旁路（含 `set_config_option` 数组回包）、ACP 连续 5 次/总 15 次双阈值与清零守卫、Codex 错 `turnId` `-32602` 与 4 组无作用域缓冲/重放回归、`readonly_policy_unverified` 与双入口 `access` 透传。
- **Track B 协议与协作回归**：覆盖 ① 跨案 `sourceRunId`（单发/多成员、`default`/`changes`）与同案数字 `refs`/交付对未广播盲卷 0 泄漏；② 外部 10 视图、`artifact`、`reconcile`、`open_scene`、`close` 与看板全可见且闭案清零 `blockingBlind`；③ 临时轮全出口（含 `input.threadId`）脱敏与禁唤起现场仍严格生效；④ `consult`/`review_loop`/`salon` 原 `Q1` 补缺卷、`[A, B]` 并发重跑不提前齐卷、主动重跑失败沿用旧有效回复、`Q1` 失败 → `Q2` 广播后 `Q1` 永不复活、局部 `publish`（`incomplete: true, missingMembers`）后下游仅消费广播选中集、`salon_blind` 正常首轮持久 seed 保留且被替代 seed 禁复用。
- **Track C 看板与架构守卫**：`board-snapshot.test.ts`（29 项公开导出不变）、`layers.test.ts`、`spec-guard.test.ts`、`review-loop-visuals` 跨段聚合与 `ask_human` 解析回归、`test:portable`、`test:all`、`build` 全绿且全仓修改文件 `<= 800` 行。
- **全仓命令**：`pnpm run typecheck`、`pnpm run version:check`、`pnpm run check:capacity`、`pnpm run test:spec`、`pnpm run test:portable`、`pnpm run test:all`、`pnpm run build`。

### 人工确认
1. 打开 `pnpm run ui:preview` 生成的 `dev-temp/board-preview.html`（拟新增），逐项核验：盲审在途轻提示进度条、已完成成员报告直出、失败成员原因与工具轨迹直出、跨段补跑评审轨不拆裂、闭案后无残留盲审提示。
2. 确认无误后拍板是否执行版本升版、`pnpm run release` 验包及 Plan/Notes 独立收尾提交。
