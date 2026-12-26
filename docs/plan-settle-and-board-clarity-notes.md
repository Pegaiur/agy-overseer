# plan-settle-and-board-clarity-notes

## 待跟进

<!-- 施工期非阻塞审查意见唯一清算口 -->

## 偏离与调整

- 开工前已直接吸收 `gpt-expert` 1v1 方案盲审的 6 项阻塞纠偏（ACP transport 同步锁存、Codex 仅规范化 `completed` 进报告写盘、移除 `hasActiveChildRunInList` 缓存尾页回退、按页批量查询 + 状态匹配防误归因、盲审隐藏 Run 置 `reason: null`、UI 原型看样前置）。
- 采用两阶段并行工作树编排：阶段 1 并行执行 Track A（`@ovsr/drivers`）与 Track B（`@ovsr/protocol` + `@ovsr/store`）各配 1v1 独立盲审；两者集成验证后，阶段 2 在已落地的 `@ovsr/protocol/ui` 与 `@ovsr/store` 契约之上执行 Track C（`@ovsr/ui` + `scripts/ui-preview-scenarios.ts`）并配 1v1 独立盲审，确保零接口漂移与零合并冲突。

## 债务记录

- 方案外 7 类高价值残债已于立项前精确合入 `docs/inbox.md`（待办 #3-④、待办 #4 增补、待办 #5 `LiveTime` 1s 订阅优化、暂缓 #2 补充），不重复占位。

## 意外发现

## 阻塞根因
