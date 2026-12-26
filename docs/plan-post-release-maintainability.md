# plan-post-release-maintainability

> 状态：施工中

> **基线**：`v5.1.0`（`next` @ `5de4ced`，334 份 `.ts`/`.tsx` 文件；`>550` 行 121 份，`>=750` 行 40 份，`>=780` 行 24 份，`>800` 行 0 份）。
> **已拍板口径**：800 行规则采用**路线 A**（暂保留显式规模政策、不建常驻豁免表、不设新增禁用词表/波次白名单，先落地 3 条变更前预检 + 轻量容量提示 + 降摩擦拆分与夹具）；基于 `v5.1.0` 全量推进 Waves 1–6 + 2 项经 Wave 0 实证通过止损评估的条件子项，为 [docs/inbox.md](inbox.md) 中后续 5 项 `[v4→v5 审计]` 专项腾出结构余量与共享测试夹具。

## 目标与非目标

### 目标
1. **防线与预防机制收口（Wave 1）**：发行元数据归口 `scripts/bundle-manifest.ts`；将 `minify: true` `dist/board.html <= 900 KiB` UTF-8 实际字节数预算晋升为构建/发行门禁；统一 `scripts/build-guards.ts` 与 `tests/support/ts-ast.ts` 安全 AST 扫描内核并补齐 `createRequire`/`getBuiltinModule` 3 类漏检；在 `AGENTS.md` 落地极简 3 条「变更前预检」（零新增表单）并复用 `countFileLines` 提供按文件非阻塞容量提示。
2. **契约单一真相源与类型收紧（Wave 2）**：消除驱动静态能力表、`submit_wait`/Query Schema、`WaitItem` 5 态投影的重复实现；清零 `@ovsr/sidecar` 全部 22 处 `StoreHandle` 强转与 6 处鸭子探针。
3. **测试夹具解耦与预览入口去黑魔法（Wave 3）**：抽取零 Node I/O 的 `tests/support/ui-fixtures.ts`（拟新增）消除 13 份 UI 单测重复构造器，沉淀轻薄 Gate 3 / MCP 共享测试环境辅助，替换 `scripts/ui-preview.ts` 的 `bootstrapPreviewBrowser.toString()` 拼接。
4. **正确性截断修复与 Store 结构解环（Wave 4）**：修复 Sidecar 内部 12 处 `limit: 500` 状态机读取静默截断；收拢退出控制帖读解析（保持双契约写入/建议动作/回执零漂移）；抽离零开关写原语与结算核心，顺手解开 `@ovsr/store` 现存 2 处双向值导入环（`writes-settle.ts` ↔ `writes-case-reserve.ts`、`queries-legacy-helpers.ts` ↔ `writes-resume-context.ts`）。
5. **引擎/驱动边界收敛与 UI 控制层切片（Wave 5–6 + 条件项 C）**：收敛 `CaseEngine` 同生命周期 per-run 集合；统一 `entryPaths` 规范化与三驱动 `source-context` 前置装配；抽离纯同步只读 Git linked worktree 指针核验至 `@ovsr/platform`；统一 `@ovsr/ui` 会话重置、竞态守卫与盲审归口。

### 非目标与红线
- **零特性夹带与行为零漂移**：除明确立项的隐性截断缺陷（Wave 4A）与门禁/Schema 约束收口（Wave 1、Wave 2B-1）外，全部批次严守外部行为零漂移；重构中新发现的 Bug 单记 `docs/inbox.md`。
- **不与 5 项 `[v4→v5 审计]` 混改业务语义**：不顺手修改持久化退出事实双契约（停写旧 `exitFact` 另案契约评审），不修改 SQLite `user_version=5` 4 表 Schema 与事务边界，不破坏 7 包单向 DAG、三层独立盲审防线与服务端零 `node_modules`。
- **不设新禁令与豁免台账**：不建常驻路径豁免表、后缀黑名单、69 份波次测试白名单或“净减行” KPI；严禁以压缩排版/删注释换取行数达标。
- **共同止损红线**：任一抽取若无法删除旧分支、增加调用方策略/布尔开关、改一处仍须多点同步或迫使放宽既有黑盒断言，立即放弃。

## Wave 0 复核核销与条件项结论（`v5.1.0` @ `5de4ced`）
- **已由 `v5.1.0` 消化并核销**：`packages/protocol/src/query-views.ts`（124 行参数白名单 SSoT）、`packages/sidecar/src/settlement-diagnostics.ts`（347 行，已从 `engine-helpers.ts` / `case-engine-multi.ts` 迁出）、`acp-permission.ts`、`acp-stop-budget.ts`、`codex-gpt-connection.ts`、`run-merge.ts`。
- **条件项 1（Store 结算核心提取 · 归入 Wave 4C）——通过止损评估**：实读 `packages/store/src/writes-settle.ts` 与 `packages/store/src/writes-advance.ts` 证实二者完整重复约 75 行终态判定与 `runs`/`workspaces` 写核心，可拆为零开关纯函数 `resolveEffectiveRunSettlement` 与 `applySettledRunRowInTx`（各保留自身幂等与推进逻辑）。
- **条件项 2（Wave C · Git linked worktree 指针核验）——通过止损评估**：实读 `packages/drivers/src/worktrees.ts`（L375-L425）与 `packages/store/src/board-projection.ts`（L173-L250）证实二者为完全一致的 5 步纯同步文件系统指针校验，可零开关抽入 `@ovsr/platform` 且保持 Store 零 Git 调用。

## 分波清单

- [x] **Wave 0**：`v5.1.0` 只读基线复核、核销与条件项评估，建立 `plan/post-release-maintainability` 与本 Plan/Notes
- [x] **Wave 1**：发行元数据归口 `scripts/bundle-manifest.ts`；`minify: true` `dist/board.html <= 900 KiB` UTF-8 实际字节门禁入 `build-guards`/`release`；统一 `build-guards` 与 `ts-ast` 安全 AST 扫描内核（补齐 `createRequire`/`getBuiltinModule` 3 类漏检）；`AGENTS.md` 落地 3 条「变更前预检」与轻量 `countFileLines` 非阻塞容量提示
- [x] **Wave 2A**：`@ovsr/protocol` 单源持有驱动静态能力表与 `CANONICAL_DRIVER_IDS`；UI 经 `@ovsr/protocol/ui` 消费只读驱动列表
- [x] **Wave 2B-1**：组合 `submit_wait` Schema 属性片段修复 `maxRounds`/`startMode`/`peerMode`/`salonEnd` 4 项约束漂移；由 `packages/protocol/src/query-views.ts` 派生 `QUERY_TOOL_SCHEMA` 视图枚举与分页边界
- [x] **Wave 2B-2**：抽取纯 5 态 `WaitItem` 投影函数供 `packages/mcp/src/wait-orchestrator.ts` 与 `packages/mcp/src/submit-wait.ts` 共享（保留各自锁段、单次提交与 512 KiB 4 步保底裁剪）
- [x] **Wave 2C**：`@ovsr/sidecar` 强类型消费 `StoreHandle` / `Pick<StoreHandle, ...>`，清零 9 文件 22 处强转与 6 处鸭子探针，复核全部消费点后定夺 `StorePort` 去留
- [x] **Wave 3**：抽取零 Node I/O 的 `tests/support/ui-fixtures.ts`（拟新增）消除 13 份 UI 单测重复构造器；提取轻薄 Gate 3 / MCP 测试环境辅助；将 `scripts/ui-preview.ts` 的 `.toString()` 拼接改为独立浏览器入口 `scripts/ui-preview-browser.ts`（拟新增）
- [x] **Wave 4A**：修复 `@ovsr/sidecar` 7 文件 12 处内部状态机读取 `limit: 500` 静默截断（外部分页契约不变），补跨 500 帖齐卷/沙龙投票/交棒回归测试
- [x] **Wave 4B**：收拢 `@ovsr/store` 重复退出控制帖定位与读解析（保留双契约写入/建议动作/回执零漂移），并顺手解开 `queries-legacy-helpers.ts` ↔ `writes-resume-context.ts` 双向值导入环
- [x] **Wave 4C**：抽取无开关 `insertRunRow`/`ensureWorkspaceRow` 与 `resolveEffectiveRunSettlement`/`applySettledRunRowInTx`，顺手解开 `writes-settle.ts` ↔ `writes-case-reserve.ts` 双向值导入环
- [x] **Wave 5A**：仅将 `CaseEngine` 中 `launchRun().finally()` 同生命周期清理的 per-run 集合归组为 `RunRuntimeState`；按真实变化原因梳理 `engine-helpers.ts` 与 `case-advance*.ts`
- [x] **Wave 5B**：统一 `entryPaths` 规范化，按合法差异契约表抽取三驱动公共 `source-context` 前置装配（保留各自检出坐标、探测与 `onStarted` 记账边界）
- [x] **Wave C**：抽离纯同步只读 Git linked worktree 指针核验至 `@ovsr/platform`，消去 `worktrees.ts` 与 `board-projection.ts` 重复解析（Store 保持零 Git 调用）
- [ ] **Wave 6**：`@ovsr/ui` 抽取纯 TS `resetBoardSessionState`、统一 `captureRequestContext` 竞态守卫、盲审逻辑归口 `blind-visibility.ts`、`TopBar` 经 `@ovsr/protocol/ui` 消费驱动列表并按正交职责拆分超线文件
- [ ] **收口**：全量门禁通过、同步回写 4 份活体 Spec（`docs/specs/*.md`）与 `## 变更决策与待偿债务`，经用户确认合入 `next` 并通过独立收尾提交 `git rm` 关闭本 Plan 与 Notes

## 验收标准

### 自动验证
- 每子批独立仓外 `worktree`：`pnpm run typecheck` + 直接相关单元/集成测试（跨包/规则变动追加 `tests/architecture/*.test.ts` + `pnpm run version:check`）。
- 合入集成主分支前：`pnpm run typecheck` + `pnpm run version:check` + `pnpm run test:spec` + `pnpm run test:all`。
- 涉脚本/打包/UI 子批及整期收口：追加 `pnpm run build` + `pnpm run release`（校验 `minify: true` `dist/board.html <= 900 KiB` UTF-8 实际字节与 11 文件单层静态包）。

### 人工确认
- 每个子批合入集成主分支及对应 `worktree` 定点清理（`git worktree remove <path>` + 删除短分支，严禁例行全局 `git worktree prune`）前交用户确认。
- Wave 3 与 Wave 6 涉看板 UI/预览变动执行 `pnpm run ui:preview` 并人工确认离线看样无退化。
- 整期合入 `next` 与发版推送均交用户最终确认。
