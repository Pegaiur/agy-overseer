# plan-v6-worker-first-notes

## 待跟进
- （W1–W4 全部波次均已落地、通过离线全量验证与独立单盲 `approve`，长期架构决策均已回写 4 份活体 Spec，待独立收尾提交归档）

## 偏离与调整
- W1 为守住单文件 `<= 800` 行上限，按职责拆出 `v6-room-reconstruct.ts`、`step-plan-branches.ts`、`writes-worker-lease.ts`、`writes-case-open.ts` 与 `writes-case-step-reserve.ts`；并同步更新 3 处旧测试中专门断言旧 V5“多成员存在在途 Run 仍可闭案”漏洞的断言（`w3a-rework2-store-regressions.test.ts`、`w3a-r4-regressions.test.ts`、`w4-rework-p1-4-to-p2-9.test.ts`）以对齐 `case-78df606f` 封堵契约。
- W2 新增 `session-reuse-worker.ts`、`worker-context.ts`、`case-step-reserve.ts`、`service-worker.ts`、`service-case-v6.ts`、`service-workspace.ts` 与 `writes-case-open-helpers.ts`，落地 `rosterRevision` 连续链白名单失效重投、公开续谈并行延迟结算（按当前段隔离防跨段复活、共享兄弟失败优先级）与 `explicitMemoryKey` 跨房/跨 `step` 继承。
- W3 拆分为两个独立绿灯提交的原子子波：**W3A**（公开 10 MCP 工具、`QUERY_VIEWS` 含 `workers`、MCP 校验与 Wait/SubmitWait 映射、`SKILL.md`/`rules/AGENTS.md`/`plugin-surface-guard.test.ts` 与 MCP/系统测试迁移；新增 `packages/sidecar/src/service-v6-helpers.ts` 与 `SlotCallerOverrides` 保证热改配置幂等重放与显式覆盖冲突双闭合）→ **W3B**（一次性物理删除 9 个 V5 废弃模块、清零 Protocol/Store/Sidecar 旧分支与 `dispatchSingleByWorkspaceMode`/旧解析链、公开 `suggestedActions` 切换为 `step`/`step:*` 并按 `room`/`worker`/`legacy_v5` 实体能力约束、`resolveValidatedWorkspaceMode` 收口直连工作区模式校验于路径解析之前、补齐隔离盲审 seed 与历史 `self_only` 脱敏回归并更新 Spec 删档路径）。
- W4 新增 `scripts/ui-preview-v6-scenarios.ts`、`tests/unit/ui/v6-board-ui-projection.test.ts`、`tests/integration/v6-w4-board-projection-and-ui.test.ts`、`tests/integration/v6-w4-r1-regressions.test.ts` 与 `tests/integration/v6-w4-r2-regressions.test.ts`，严守 `packages/ui/src/index.ts` 29 项纯 `.ts` 导出零改动；经 `gpt-expert` R1–R6 单盲复审 `approve`（加固外部 `explicitMemoryKey`/`config` 脱敏、跨房同版本借入 Worker 列表与详情实时同步、跨驱动组合筛选单对象定向刷新与同代静默轮询在途礼让、窗口前 `owner_id` 预过滤与路径游标循环扫描）。

## 债务记录
- （暂无）

## 意外发现
- （暂无）

## 阻塞根因
- （暂无）
