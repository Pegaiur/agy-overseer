# plan-test-ci-stability-notes

## 待跟进

- （暂无）

## 偏离与调整

- 方案评审第 3 轮（`#432`）采纳盲审席意见：去除 `stopDetachedSidecarByDataDir` 复杂的三态 + Phase 2 遇锁补杀钩子，简化为当 `lazyStartAttempted === true` 探测窗期满仍无 PID/内核锁时默认 Fail-Closed 抛出 `TestTimeoutError(kind='cleanup')` 并跳过 Phase 2 删目录（覆盖 Linux 抽象套接字删目录不报锁错的晚到孤儿风险）；`lazyStartAttempted === false` 且无进程证据时维持零空等放行 `not_started`。

## 债务记录

- （暂无）

## 意外发现

- （暂无）

## 阻塞根因

- （暂无）
