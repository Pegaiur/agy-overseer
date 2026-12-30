# plan-test-ci-stability-notes

## 待跟进

- （暂无）

## 偏离与调整

- 方案评审第 3 轮（`#432`）采纳盲审席意见：去除 `stopDetachedSidecarByDataDir` 复杂的三态 + Phase 2 遇锁补杀钩子，简化为当 `lazyStartAttempted === true` 探测窗期满仍无 PID/内核锁时默认 Fail-Closed 抛出 `TestTimeoutError(kind='cleanup')` 并跳过 Phase 2 删目录（覆盖 Linux 抽象套接字删目录不报锁错的晚到孤儿风险）；`lazyStartAttempted === false` 且无进程证据时维持零空等放行 `not_started`。

- Wave 1 复审第 3 轮（`#456`）裁决收口：采纳并修复 #3（`test-env-isolation.test.ts` 覆写断言改比对 `realOverrideA`，兼容 macOS/8.3 别名）、#4（`test-fs.ts#realpathLocal` 补齐祖先回溯对齐 `layout.ts#realpathSafe`）与 #2 补充（`rpc.close()` 终结拒绝未决 waiter 时附带 `stderrTail` 摘要，防止漏清超时句柄）；对 #1（95ms 唤醒后实盘探测耗时越过 100ms 却已成功捕获并杀灭活体 Sidecar 仍要求报错）按反过度防御裁决不采纳——捕获并确认杀灭释放内核锁即已消除孤儿，拒杀或杀后报错属过度防御。

## 债务记录

- （暂无）

## 意外发现

- （暂无）

## 阻塞根因

- （暂无）
