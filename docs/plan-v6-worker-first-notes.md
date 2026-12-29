# plan-v6-worker-first-notes

## 待跟进
- [W3 · 方案三审 P2] 清理 `packages/sidecar/src/case-engine-resume.ts` 旧预留构造时，保留仍由 `packages/sidecar/src/case-engine.ts` 消费的返工判断与冻结交付回溯函数。
- [W3B · W3A 一审 P2-1 / 二审注记] 在 W3B 随 `queries-standby.ts` 清删同步移除 `queries-projects.ts` `standbySeats`、`service-worker.ts` 旧直连 IPC 分流，并将 `exit-boundary.ts` / `errors.ts` / `ui.ts` / `wait-validate.ts` 的 `suggestedActions` 统一切换为 V6 `step` / `step:*` 语义（联动更新 `packages/ui/src/host-context.ts` 与测试）。
- [W1 终审 P2 · 已记] `tests/unit/store/v6-worker-lifecycle-assertions.test.ts` 步骤 2 断言可按需补强 `err.details?.['threadId'] === 'thr-p4-1'` 区分报错路径。

## 偏离与调整
- W1 为守住单文件 `<= 800` 行上限，按职责拆出 `v6-room-reconstruct.ts`、`step-plan-branches.ts`、`writes-worker-lease.ts`、`writes-case-open.ts` 与 `writes-case-step-reserve.ts`；并同步更新 3 处旧测试中专门断言旧 V5“多成员存在在途 Run 仍可闭案”漏洞的断言（`w3a-rework2-store-regressions.test.ts`、`w3a-r4-regressions.test.ts`、`w4-rework-p1-4-to-p2-9.test.ts`）以对齐 `case-78df606f` 封堵契约。
- W2 新增 `session-reuse-worker.ts`、`worker-context.ts`、`case-step-reserve.ts`、`service-worker.ts`、`service-case-v6.ts`、`service-workspace.ts` 与 `writes-case-open-helpers.ts`，落地 `rosterRevision` 连续链白名单失效重投、公开续谈并行延迟结算（按当前段隔离防跨段复活、共享兄弟失败优先级）与 `explicitMemoryKey` 跨房/跨 `step` 继承。
- W3 拆分为两个独立绿灯提交的原子子波：**W3A**（公开 10 MCP 工具、`QUERY_VIEWS` 含 `workers`、MCP 校验与 Wait/SubmitWait 映射、`SKILL.md`/`rules/AGENTS.md`/`plugin-surface-guard.test.ts` 与 MCP/系统测试迁移；新增 `packages/sidecar/src/service-v6-helpers.ts` 与 `SlotCallerOverrides` 保证热改配置幂等重放与显式覆盖冲突双闭合）→ **W3B**（一次性物理删除 9 个 V5 废弃模块、清零 Protocol/Store/Sidecar 旧分支与剩余旧 V5 测试迁移清理、更新 Spec 删档路径）。

## 债务记录
- （暂无）

## 意外发现
- （暂无）

## 阻塞根因
- （暂无）
