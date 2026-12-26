# plan-settle-and-board-clarity-notes

## 待跟进

- Track B 盲审提示：`board-exit-projection.ts` 保留 `anchor.sourceRunId` 供既有协议锚点兼容（新增 `triggerRunId` 已被盲审隐藏集合屏蔽），属预期内非阻塞项。
- Track B 盲审另提 `projectEmbeddedCaseRun` 隐藏分支无 `preview: null`：经源码核实可见/隐藏态内嵌 Run 结构均无 `preview`/`result` 字段、零泄漏，已补 `'preview' in embedded === false` 断言。
- Track A 盲审 P1（`codex-gpt-turn-readback.ts` 与 `codex-gpt-connection.ts` 缺远端 `status` 时凭正文推断 `completed`）已在集成时就地收口并新增 `tests/unit/drivers/codex-gpt-outcome.test.ts` 回归锁定。
- Track C 盲审全部 3 项意见已在集成时一次收口：① P2 阻塞 `conversation-lanes.ts:189` 移除对缓存 `entry.activeRuns.length > 0` 的依赖，统一按权威 `activeRunCount` 分档并补分页陈旧尾页回归；② `review-basis.ts#formatDeliveryAttemptReason` 回退复用 `formatRunReasonLabel` 中文映射（保持交付/不可用字典优先）；③ `scripts/ui-preview-scenarios.ts` 场景 3 文案与配置对齐零活跃 `unknown` 占位核查与 `release`。

## 偏离与调整

- 开工前已直接吸收 `gpt-expert` 1v1 方案盲审的 6 项阻塞纠偏（ACP transport 同步锁存、Codex 仅规范化 `completed` 进报告写盘、移除 `hasActiveChildRunInList` 缓存尾页回退、按页批量查询 + 状态匹配防误归因、盲审隐藏 Run 置 `reason: null`、UI 原型看样前置）。
- 采用两阶段并行工作树编排：阶段 1 并行执行 Track A（`@ovsr/drivers`）与 Track B（`@ovsr/protocol` + `@ovsr/store`）各配 1v1 独立盲审；两者集成验证后，阶段 2 在已落地的 `@ovsr/protocol/ui` 与 `@ovsr/store` 契约之上执行 Track C（`@ovsr/ui` + `scripts/ui-preview-scenarios.ts`）并配 1v1 独立盲审，确保零接口漂移与零合并冲突。

## 债务记录

- 方案外 7 类高价值残债已于立项前精确合入 `docs/inbox.md`（待办 #3-④、待办 #4 增补、待办 #5 `LiveTime` 1s 订阅优化、暂缓 #2 补充），不重复占位。

## 意外发现

## 阻塞根因
