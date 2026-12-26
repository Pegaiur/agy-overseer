# 需求收件箱（Inbox）

> 仅记录尚未立项的新需求、痛点与延后想法，**不维护现状副本**。
> 立项转入 `docs/plan-<topic>.md` 或完成后即删除该行。
> 已落地的技术残债附 `文件#符号` 锚点与偿还条件，记入对应活体 Spec 文末 `## 变更决策与待偿债务`。

```markdown
- [YYYY-MM-DD] 事项说明（可附已有文件或 Spec 路径；提及尚未创建的拟议路径时在路径旁加「拟新增」或「目标：」标示）
```

## 待办

<!-- 在此追加尚未立项的新需求或痛点 -->
- [2026-12-26] 运行期 `hooks.onActivity` 未接线导致长时任务进度假死在 `"prompt_sent"`（高优先）：`agy-acp` / `hermes-acp` / `codex-gpt` 三驱动均已调用 `hooks?.onActivity`，但 Sidecar 构造 `hooks` 时漏传且 `@ovsr/store` 尚无运行期活动写方法，导致 `runs.activity_text` 与 `runs.updated_at` 长期停留于启动态、`overseer_wait` 摘要与看板详情自动刷新停滞且运行期 `toolEvents` 不可见；另 `overseer_query` 的 `includeActivity` 仅对 `projects` 视图生效而在 `detail` 视图被静默忽略（涉及 `packages/protocol/src/ports.ts#DriverStartHooksPort`、`packages/sidecar/src/engine-helpers.ts#buildDriverStartContext`、`packages/drivers/src/acp-lifecycle.ts#startAcpLifecycle`、`packages/drivers/src/codex-gpt-session.ts#startCodexGptSession`、`packages/protocol/src/tool-schemas.ts#QUERY_TOOL_SCHEMA`）
- [2026-12-26] ACP `session/request_permission` 遇非 `ask_peer` 工具直接强杀整进程，在 `hermes-acp` 只读调研下易误伤（高优先）：`purpose: "research"` 映射为 `access: "read"` 后 `hermes-acp` 自动协商 `edit_approval_policy="ask"`，模型偶发尝试需审批的 terminal/写操作触发 `session/request_permission` 时，公共 ACP 生命周期立即回 `cancelled` 并触发 `interaction_unavailable` 强停整进程、导致已完成的只读调研成果作废（对比 `codex-gpt` 遇交互请求仅回 RPC 错误不杀进程；后续评估须严守 [drivers.md](specs/drivers.md) 窄权限零放宽红线，涉及 `packages/drivers/src/acp-lifecycle.ts#startAcpLifecycle`、`packages/drivers/src/acp-lifecycle-helpers.ts#matchNarrowPermissionApproval`、`packages/drivers/src/hermes-acp-helpers.ts#negotiateHermesSessionConfig`）
- [2026-12-26] Windows 强杀 ACP 子进程后 `blocked/interaction_unavailable` 被覆盖成 `unknown/descendants_unverified` 且丢失原始阻断原因（中优先）：进程跌入阶段 2 强杀时 `arbitrateAcpOutcome` 降级 `unknown` 未保留原始 `blockedReason`，且 Sidecar 结算未落盘 `outcome.message`，导致真实阻断原因完全丢失并留下 `unresolvedRunIds` 锁死 Case（对比 `codex-gpt` 强降 `unknown` 时已保留 `originalStatus`/`originalReason`；注意须严守 [kernel-store.md](specs/kernel-store.md)「Windows `taskkill /T /F` 退出码 0 仍不能证明后代停稳」与只读 Run `memory_key`/会话锁占位红线，不豁免 `descendants_unverified`，可同步排查阶段 1 优雅退出窗口过早跌入强杀的原因；涉及 `packages/drivers/src/acp-lifecycle-helpers.ts#arbitrateAcpOutcome`、`packages/platform/src/process-tree.ts#computeStopResidualRisk`、`packages/sidecar/src/engine-helpers.ts#buildOutcomeSettlementInput`）

## 暂缓

<!-- 在此追加当前决定延后的想法 -->
