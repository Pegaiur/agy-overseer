# plan-v6-worker-first-notes

## 待跟进
- [W3 · 方案三审 P2] 清理 `packages/sidecar/src/case-engine-resume.ts` 旧预留构造时，保留仍由 `packages/sidecar/src/case-engine.ts` 消费的返工判断与冻结交付回溯函数。
- [W1 终审 P2 · 已记] `tests/unit/store/v6-worker-lifecycle-assertions.test.ts` 步骤 2 断言可按需补强 `err.details?.['threadId'] === 'thr-p4-1'` 区分报错路径。

## 偏离与调整
- W1 为守住单文件 `<= 800` 行上限，按职责拆出 `v6-room-reconstruct.ts`、`step-plan-branches.ts`、`writes-worker-lease.ts`、`writes-case-open.ts` 与 `writes-case-step-reserve.ts`；并同步更新 3 处旧测试中专门断言旧 V5“多成员存在在途 Run 仍可闭案”漏洞的断言（`w3a-rework2-store-regressions.test.ts`、`w3a-r4-regressions.test.ts`、`w4-rework-p1-4-to-p2-9.test.ts`）以对齐 `case-78df606f` 封堵契约。
- W2 新增 `session-reuse-worker.ts`、`worker-context.ts`、`case-step-reserve.ts`、`service-worker.ts`、`service-case-v6.ts`、`service-workspace.ts` 与 `writes-case-open-helpers.ts`，落地 `rosterRevision` 连续链白名单失效重投、公开续谈并行延迟结算（按当前段隔离防跨段复活、共享兄弟失败优先级）与 `explicitMemoryKey` 跨房/跨 `step` 继承。

## 债务记录
- （暂无）

## 意外发现
- （暂无）

## 阻塞根因
- （暂无）
