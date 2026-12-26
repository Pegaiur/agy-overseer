# plan-blind-review-lighten-and-driver-guards-notes

## 待跟进

<!-- 施工期非阻塞审查意见唯一清算口 -->
- [非阻塞 · Wave 1 复审] `packages/drivers/src/hermes-acp-helpers.ts` 中 4 处 `set_config_option` 同步 `onResponse` 标志与回调模式相似，如后续重构 Hermes 协商层时可抽共享辅助函数（当前逻辑清晰、无 bug，暂不引入额外抽象）。

## 偏离与调整

- **Wave 1（`case-1dcd0b5c-2b10-4481-a791-29dbb1be1471`）**：经 1v1 `gpt-expert` 盲审 2 轮收口——第 1 轮修同 stdout chunk 同步 `onResponse` 顺序（D-01/D-03）与 `sessionId` 精确匹配清零（D-02）；第 2 轮就地收口 `mergeConfigOptionsById` 省略 `category/options` 保留原元数据并用合并项更新 `observed` + `codex-gpt-session.ts` 熔断后不再清零诊断计数；抽出 `tests/support/in-process-child.ts` 与 `tests/support/mock-acp-child.ts` 保持所有文件 `<= 800` 行；42/42 定向+架构测试与三层 `typecheck` 全绿。

- **开工前 1v1 方案盲审吸收（`run-bc74e4f5-b55b-4903-8bbc-8e0b9f06d84e`，`gpt-expert` / `gpt-6.3-astra/xhigh`）**：
  - 吸收 8 项阻塞纠偏（B1 跨案 `sourceRunId` 与同案数字 `refs`/交付独立 Worker 隔离判定；B2 原 Q 补跑无条件先验同 `solicitPostId` 零活跃直接 Run 防提前齐卷；B3 复用 Q1 彻底省略 `triggerPost` 并保持正式盲审语义与 `salon_blind` `explicitReviewRetry: true`；B4 严格拆分全历史未广播集合、当前可操作 Q 与外部轻提示防止 `Q2` 广播后历史 `Q1` 复活；B5 事务内统一答卷去重与广播构造覆盖 `resumeCaseTx(publish)`/`publishBroadcastAndReserveTx`/`planGatherStageAdvance` 且下游优先消费 `replyPostIds`；B6 保留 `salon_blind` 正常首轮持久 seed 并在被重跑替代后阻断旧 seed 解锁；B7 临时轮外部脱敏补齐 `input.threadId`；B8 明确 UI 看样确认节点与复用既有卡片布局边界）及 3.1–3.5 非阻塞细化（ACP 沿用允许 5 次第 6 次熔断语义、`review-loop-visuals` 按 `solicitPostId` 聚合跨段评审、保留 `ask_human` 解析、闭案零额外 SQL 清零、同步更新 4 份活体 Spec、为 `session-reuse.ts` 796/800 与 `dispatch-context.ts` 789/800 预设容量保护）。

## 债务记录

<!-- 文件#符号 + 偿还条件 -->

## 意外发现

<!-- 施工中发现的仓库隐藏边界或既有问题 -->

## 阻塞根因

<!-- 遇阻塞时的根因与解除记录 -->
