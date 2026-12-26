# plan-blind-review-lighten-and-driver-guards-notes

## 待跟进

<!-- 施工期非阻塞审查意见唯一清算口 -->
- [非阻塞 · Wave 1 复审] `packages/drivers/src/hermes-acp-helpers.ts` 中 4 处 `set_config_option` 同步 `onResponse` 标志与回调模式相似，如后续重构 Hermes 协商层时可抽共享辅助函数（当前逻辑清晰、无 bug，暂不引入额外抽象）。

## 偏离与调整

- **Wave 4（文档/Spec 同步与全量离线门禁）**：同步更新 `plugin/rules/AGENTS.md`、`plugin/skills/overseer/SKILL.md` 与全部 4 份活体 Spec（`docs/specs/{drivers,case-protocol,kernel-store,runtime-packaging}.md`）；全量离线门禁一次全绿：`typecheck`（三层 0 错）、`version:check`（v5.2.2 10 文件同步）、全分支 `check-capacity`（全部改动 `.ts`/`.tsx` `<= 800` 行，最长 796/800）、`test:spec` 全绿、`test:portable` 141/141、`test:all` **544/544**、`build`（11 文件单层静态包：`run-mcp.mjs=232277B`、`run-sidecar.mjs=1457725B`、`board.html=1745941B`）与 `ui:preview`（已生成 `dev-temp/board-preview.html`，9 个场景，1727422 B），现待人工看样确认后决定发版与 Plan/Notes 收尾提交。

- **Wave 3（`case-1372a2a4-6e3c-41c0-b88c-d68af09cd361`，隔离 worktree `wt-abec0b82309d` 并行施工，合流后已立刻删除清理）**：经 2 轮 `gpt-expert`（`codex-gpt` / `gpt-6.3-astra/xhigh`）1v1 盲审收敛并合流至主分支（`worker`：`agy-acp` / `gemini-helium/high`）——
  - 拆除 `packages/ui` 全量盲审二次遮罩墙、保留并加固 `ask_human` 问题/选项提取，修复 `review-loop-visuals.ts` 跨段无 `input` 补跑 `solicitPostId` 聚合、`template-visuals.ts` 重跑保留已交卷态与 `salon-visuals.ts` 闭案不回溯活跃盲写提示，严守 `packages/ui/src/index.ts` 精确 29 项纯 `.ts` 导出不变；
  - 合流后就地收口复审遗留 3 项：`blind-visibility.ts` + `CaseDetailView.tsx` + `host-context.ts` 排除 `supersededReply` 并将等待面板 `ask_human` 严格限定于当前活跃 `ask_human` 出点与 `exit.anchor.questionPostIds`（补单测）；`scripts/ui-preview-browser.ts` 拆除离线预览旧遮罩并补齐场景 2 席 A 完整报告产物；清理 `state-merge.ts` 死 `slice.hidden` 分支与 `board.css` 遗留 `.ov-rail-node.is-blind`；
  - 校准 3 份 Store+UI 联调集成测试（`gate5-board-ui-and-projection.test.ts`、`board-exit-projection-and-stop-guard.test.ts`、`ui-react-wave2-lanes.test.ts`，严格保留临时线程脱敏断言），125/125 UI/联调/架构测试与三层 `typecheck` 全绿，全部文件 `<= 800` 行。

- **Wave 2（`case-508092d3-6c99-4906-8e14-07d69ff30691`）**：经 2 轮 `gpt-expert`（`codex-gpt` / `gpt-6.3-astra/xhigh`）1v1 盲审与最终定点收口完成（`worker`：`agy-acp` / `gemini-helium/high`）——
  - 第 1 轮返工修复普通 `consult` 缺卷等待 `ask_reply`、双 `publish` 入口强绑当前实际 Q/阶段/有效 V、`salon_turn`/`consult` 历史内嵌 `gather.payload.replies` 兼容、消除 `visibility.ts` 逐案 `SELECT state` 与死透传过滤器、双 `publish` 幂等重放保留 `incomplete/missingMembers` 及清完剩余 7 份非 UI 集成测试；
  - 第 2 轮就地收口 `case-prompt.ts` 按真实时间线合并广播选中集与历史公开发言（防止旧长发言挤出最新广播并补 24,576 字符预算回归）、清理 `board-queries.ts`/`board-counts.ts` 筛选期遗留 `ensureBatchVis` 死调用、修正 `wave2-rework-regressions.test.ts` 原 Q 补卷仲裁测试合法 `outcome: "approve"` 并强断言 `rework` `cycle === 1`；
  - **显式保留行为（不采纳过度收紧）**：`waiting/needs_ruling/published` 省略 `next` 严格拒收 `ruling_direction_required`，但仍允许协调者显式传 `next: 'review'` 发起新一轮盲审（与重构前既有能力一致，避免局部公开后无法重开全员复审，Wave 4 同步澄清 `case-protocol.md` 措辞）。
  - 拆分新增 `packages/store/src/gather-broadcast.ts`、`packages/sidecar/src/session-reuse-helpers.ts`、`tests/integration/wave2-blind-lighten-and-refill.test.ts`、`tests/integration/wave2-rework-regressions.test.ts`，全部 60 个改动/新增文件 `<= 800` 行，393/393 非 UI 测试与三层 `typecheck` 全绿。

- **Wave 1（`case-1dcd0b5c-2b10-4481-a791-29dbb1be1471`）**：经 1v1 `gpt-expert` 盲审 2 轮收口——第 1 轮修同 stdout chunk 同步 `onResponse` 顺序（D-01/D-03）与 `sessionId` 精确匹配清零（D-02）；第 2 轮就地收口 `mergeConfigOptionsById` 省略 `category/options` 保留原元数据并用合并项更新 `observed` + `codex-gpt-session.ts` 熔断后不再清零诊断计数；抽出 `tests/support/in-process-child.ts` 与 `tests/support/mock-acp-child.ts` 保持所有文件 `<= 800` 行；42/42 定向+架构测试与三层 `typecheck` 全绿。

- **开工前 1v1 方案盲审吸收（`run-bc74e4f5-b55b-4903-8bbc-8e0b9f06d84e`，`gpt-expert` / `gpt-6.3-astra/xhigh`）**：
  - 吸收 8 项阻塞纠偏（B1 跨案 `sourceRunId` 与同案数字 `refs`/交付独立 Worker 隔离判定；B2 原 Q 补跑无条件先验同 `solicitPostId` 零活跃直接 Run 防提前齐卷；B3 复用 Q1 彻底省略 `triggerPost` 并保持正式盲审语义与 `salon_blind` `explicitReviewRetry: true`；B4 严格拆分全历史未广播集合、当前可操作 Q 与外部轻提示防止 `Q2` 广播后历史 `Q1` 复活；B5 事务内统一答卷去重与广播构造覆盖 `resumeCaseTx(publish)`/`publishBroadcastAndReserveTx`/`planGatherStageAdvance` 且下游优先消费 `replyPostIds`；B6 保留 `salon_blind` 正常首轮持久 seed 并在被重跑替代后阻断旧 seed 解锁；B7 临时轮外部脱敏补齐 `input.threadId`；B8 明确 UI 看样确认节点与复用既有卡片布局边界）及 3.1–3.5 非阻塞细化（ACP 沿用允许 5 次第 6 次熔断语义、`review-loop-visuals` 按 `solicitPostId` 聚合跨段评审、保留 `ask_human` 解析、闭案零额外 SQL 清零、同步更新 4 份活体 Spec、为 `session-reuse.ts` 796/800 与 `dispatch-context.ts` 789/800 预设容量保护）。

## 债务记录

<!-- 文件#符号 + 偿还条件 -->

## 意外发现

<!-- 施工中发现的仓库隐藏边界或既有问题 -->

## 阻塞根因

<!-- 遇阻塞时的根因与解除记录 -->
