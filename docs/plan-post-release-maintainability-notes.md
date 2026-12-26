# plan-post-release-maintainability-notes

## 待跟进

<!-- 施工期非阻塞审查意见唯一清算口；逐条处理完毕后标注结果 -->
- [x] **7 包运行时值导入环评估**：Wave 4B/4C 解环后经 TypeScript AST 扫描核实，全仓全部 7 包（`protocol`/`platform`/`store`/`drivers`/`sidecar`/`mcp`/`ui`）运行时值导入环均已清零（`0` 环）。遵循路线 A 不新增全局新禁令原则，维持既有 `@ovsr/ui` 架构测试无环门禁，不强行追加其余 6 包新禁令。

## 偏离与调整

- **Wave 0 核销项**：`v5.1.0` 已落地 `packages/protocol/src/query-views.ts`、`packages/sidecar/src/settlement-diagnostics.ts`、`packages/drivers/src/acp-permission.ts`、`packages/drivers/src/acp-stop-budget.ts`、`packages/drivers/src/codex-gpt-connection.ts` 与 `packages/ui/src/run-merge.ts`，不再重复拆分。
- **条件项准入**：经 Wave 0 源码实读，`resolveEffectiveRunSettlement`/`applySettledRunRowInTx`（Wave 4C）与 `@ovsr/platform` 纯同步 Git linked worktree 指针核验（Wave C）均无需策略开关即可净删重复实现，正式纳入本计划。
- **800 行规则拍板**：用户确认采用**路线 A**（保留现行 800 行显式规模政策、不设常驻豁免表，先通过 3 条变更前预检、轻量 `countFileLines` 提示与共享夹具/SSoT 降低摩擦）。
- **Wave 2C `StorePort` 处置**：全仓核查确认 `packages/protocol/src/ports.ts#StorePort` 仍被 `docs/specs/kernel-store.md` 锚定且作为 `StoreHandle extends StorePort` 最小协议端口基类；本批保留 `StorePort` 不破坏协议导出面，将 `@ovsr/sidecar` 全量切换为 `StoreHandle` / `Pick<StoreHandle, ...>`，实现强转与鸭子探针双清零。

## 债务记录

<!-- 完工需回写所属域 Spec 的未偿残债，附 文件#符号 与偿还条件 -->
- 持久化退出事实双契约单轨迁移（`packages/protocol/src/settlement.ts#decideSingleSettlement` 与 `packages/protocol/src/exit-boundary.ts` 存在 `single` 收敛 `suggestedActions` 语义分叉，且 `queryRequest` 直接回吐回执）：移出本重构计划，已回写至 `docs/specs/kernel-store.md` 待偿债务段，需独立契约迁移评审后偿还。

## 意外发现

- `v5.1.0` 基线下，`@ovsr/sidecar` 实际存在 **22 处** `StoreHandle` 强转（`12 × as Partial<StoreHandle>` + `10 × as StoreHandle`，覆盖 9 文件）与 **6 处**鸭子探针，超出初次 grep 粗计。
- `tests/unit/ui/` 复制 `makeRun` 的单测文件已由审计时的 12 份增长至 **13 份**（12 份复制 `makeCase`）；`@ovsr/sidecar` 内部硬编码 `limit: 500`（12 处）与 `case-engine-multi.ts` 一处 `limit: 200` 状态机读取共 **13 处**（分布于 7 文件），均已在 Wave 4A 一并修复。

## 阻塞根因

<!-- 若施工期触发阻塞或止损回退，记录真实根因 -->
- 暂无。
