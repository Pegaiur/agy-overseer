# plan-blind-review-lighten-and-driver-guards-notes

## 待跟进

<!-- 施工期非阻塞审查意见唯一清算口 -->

## 偏离与调整

- **开工前 1v1 方案盲审吸收（`run-bc74e4f5-b55b-4903-8bbc-8e0b9f06d84e`，`gpt-expert` / `gpt-6.3-astra/xhigh`）**：
  - 吸收 8 项阻塞纠偏（B1 跨案 `sourceRunId` 与同案数字 `refs`/交付独立 Worker 隔离判定；B2 原 Q 补跑无条件先验同 `solicitPostId` 零活跃直接 Run 防提前齐卷；B3 复用 Q1 彻底省略 `triggerPost` 并保持正式盲审语义与 `salon_blind` `explicitReviewRetry: true`；B4 严格拆分全历史未广播集合、当前可操作 Q 与外部轻提示防止 `Q2` 广播后历史 `Q1` 复活；B5 事务内统一答卷去重与广播构造覆盖 `resumeCaseTx(publish)`/`publishBroadcastAndReserveTx`/`planGatherStageAdvance` 且下游优先消费 `replyPostIds`；B6 保留 `salon_blind` 正常首轮持久 seed 并在被重跑替代后阻断旧 seed 解锁；B7 临时轮外部脱敏补齐 `input.threadId`；B8 明确 UI 看样确认节点与复用既有卡片布局边界）及 3.1–3.5 非阻塞细化（ACP 沿用允许 5 次第 6 次熔断语义、`review-loop-visuals` 按 `solicitPostId` 聚合跨段评审、保留 `ask_human` 解析、闭案零额外 SQL 清零、同步更新 4 份活体 Spec、为 `session-reuse.ts` 796/800 与 `dispatch-context.ts` 789/800 预设容量保护）。

## 债务记录

<!-- 文件#符号 + 偿还条件 -->

## 意外发现

<!-- 施工中发现的仓库隐藏边界或既有问题 -->

## 阻塞根因

<!-- 遇阻塞时的根因与解除记录 -->
