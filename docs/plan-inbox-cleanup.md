# plan-inbox-cleanup — v5 收尾 Inbox 清理（BUSY 诊断、ReviewBasis 看板可见性与成员能力诊断）

> 状态：施工中

## 目标与非目标

### 目标
清理 [docs/inbox.md](inbox.md) 中登记的全部 3 项诊断与可见性待办，同步回写活体 Spec 并通过全量离线门禁与 UI 预览验收：
1. **Wave 1 · `BUSY` 写锁冲突诊断增强**：抽离 `packages/store/src/workspace-locks.ts`（拟新增）统一单发、多成员、恢复、独立预留与自动推进全部工作区写锁检测与原子加锁，补齐 4 态占位性质分类（活跃写 / 未释放 `unknown` / 遗留写锁占位 / 等待归属）与冲突 Case 归属；将 MCP 封闭错误投影白名单由 13 字段扩展至 **14 字段**（新增可选 `conflictingCaseIds?: readonly string[]`，未释放 `unknown` 同步复用 `unresolvedRunIds`），并为 `packages/store/src/session-keys.ts` 补齐盲审公开资格判定以消除跨案线程侧信道。
2. **Wave 2 · `ReviewBasis` 三态与证据缺口看板可见性**：在 `@ovsr/protocol/ui` 导出 `ReviewBasis` / `WorktreeScopeGap` 类型，新增 `packages/ui/src/review-basis.ts`（拟新增）与 `packages/ui/src/components/ReviewBasisSection.tsx`（拟新增），在 `packages/ui/src/components/RunDetailView.tsx`（概览、Diff 顶部状态条与 0 B 空补丁/无产物三路分流）与 `packages/ui/src/components/CaseDetailView.tsx`（当前有效交付摘要 + 最近未生效交付提示）显式区分 `live`（区分写/只读）/ `frozen`（区分相对基线文件计数与相对上版 `hasChanges`）/ `unavailable`（含 `comparison_*` 且保留可读补丁入口），严守盲审双保险遮罩与 `postsIncomplete`/`detailStale` 保护；扩展离线看样并人工确认。
3. **Wave 3 · 成员能力失配与候选资格诊断修复**：将纯能力需求校验下沉 `@ovsr/protocol` 复用，使 `recommendWorkerAlternatives` 与 `computeAvailableWorkerAlternatives` 接入 `requiredCapabilities` × 实探有效能力交集过滤（静态预剪枝 + 调用级 `probeCache` 复用，杜绝冗余探活，并同步对齐 `eff.candidates` 口径），统一全仓 7 处调用点与 `probeTimeoutMs` 透传；在多成员槽位解析报错 `message` 中补齐具体 `memberId` 与缺失能力名（零新增 MCP 错误字段、严禁自动换驱动）。
4. **Wave 4 · 异构复审、文档回写、全量门禁与收尾**：由 `gpt-expert` 对完整分支 diff 做只读异构代码审查，同步更新 `docs/specs/kernel-store.md`、`docs/specs/drivers.md` 与 `docs/specs/case-protocol.md`，清空 [docs/inbox.md](inbox.md) 已完成项，完成全量离线门禁后通过独立提交 `git rm` 关闭本 Plan 与配对 Notes。

### 非目标
- 严守纯竞态内核：不新增排队/调度队列、不抢锁、不静默新建 worktree、不自动 `release` `unknown` 或遗留写锁占位。
- 不改变驱动自动降档红线：能力失配仅报错并给出满足能力的候选 `alternatives`/`candidates`，严禁静默替换驱动或槽位。
- 不扩大 `projectEmbeddedCaseRun` 嵌入完整 `result`（避免撑爆 `board_detail({ caseId })` 512 KiB 预算）。
- 严守全仓单文件 `<= 800` 行上限（`packages/`、`scripts/`、`tests/`）与 `@ovsr/protocol` / `@ovsr/ui` 零 `node:*` 约束；不改动现役已安装插件目录或 `overseer-v4.sqlite`。

## 契约预审表（Wave 0 双专家盲审定稿）

### Wave 1：`BUSY` 写锁冲突统一投影、4 态占位分类与 14 字段错误白名单

| 场景 / 维度 | 权威规则与预期转移 | 禁止行为 |
| :--- | :--- | :--- |
| 共享写锁模块与重叠判定 | 新建 `packages/store/src/workspace-locks.ts`（拟新增），提供 `assertWriteLockAvailable` 与 `acquireWorkspaceWriteLock`，收拢 `writes-start-run.ts`、`writes-case-multi.ts`、`writes-case-reserve.ts`、`writes-advance.ts` 全部写锁预检与 4 处原子 `UPDATE ... WHERE id=? AND writer_run_id IS NULL AND (owner_case_id IS NULL OR owner_case_id=?)`；重叠判定统一为 `held.id === targetWorkspaceId \|\| foldWorkspaceKey(held.checkout_key) === foldWorkspaceKey(workspace.checkoutKey) \|\| hasPathOverlap(...)`；若 `loadWorkspaceProbeById` 或 `UPDATE` 发现工作区行不存在，报 `NOT_FOUND` 而非误报 `BUSY`；`UPDATE changes !== 1` 复用同一诊断器输出完整 `BUSY/workspace_busy`；同案并发多写补附 `checkoutRoot` | 禁只取首条冲突提前 return；禁在目标文件超过 800 行；禁工作区缺失时误报 `BUSY`；禁自动建树或重试抢锁 |
| 4 态占位性质分类（单条 `LEFT JOIN runs` + `LEFT JOIN cases`） | 全量遍历所有重叠工作区（`ORDER BY w.id ASC`），按账本事实分 4 态并去重保序（空数组从 `details` 省略）：① **活跃写**：`w.writer_run_id !== null && isActiveRunStatus(r.status)` → `conflictingRunIds` + 分别收集非空 `r.case_id` 与 `w.owner_case_id` 入 `conflictingCaseIds`；② **未释放 `unknown`**：`w.writer_run_id !== null && r.status === 'unknown' && r.released_at === null` → **同时**入 `conflictingRunIds` 与 `unresolvedRunIds`，并收集 Case IDs；③ **遗留写锁占位**：`w.writer_run_id !== null` 但对应 Run 已终态非 `unknown`/已释放/缺失 → Fail-Closed 仍报 `BUSY`，入 `conflictingRunIds` 与 Case IDs、**绝不入 `unresolvedRunIds`**，`message` 标注「遗留写锁占位（run 状态：`<status\|missing>`）」；④ **等待归属**：`w.writer_run_id === null && w.owner_case_id !== null && w.owner_case_id !== currentCaseId` → 仅入 `conflictingCaseIds`（省略 `conflictingRunIds`），`message` 标注「等待归属（Case 状态：`<state>`）」（文案不把归属等同于 `waiting`，且不承诺 `release` 后异案立即可写） | 禁 `if/else if` 丢失 `owner_case_id` 或 `COALESCE` 掩盖跨案归属；禁把非未释放 `unknown` 塞入 `unresolvedRunIds`；禁自动清除任何占位 |
| 外层事务错误传播与 `next` 语义 | 底层统一抛结构化 `ContractError(BUSY/workspace_busy)`；外层 `startCaseTx` / `startMultiMemberCaseTx` / `resumeCaseTx` 整笔回滚并直达 MCP 错误分支；`reserveCaseRunsTx` 与 `settleRunAndAdvanceWithSavepointTx` 沿用既有 SAVEPOINT 局部回滚落 `waiting/fault/workspace_busy`（或非盲 consult 延迟退出），**严禁将冲突路径/案号/诊断文案写入封闭 `ExitFact`**；`next`：含活跃写保持 `'wait'`，纯未释放 `unknown` 为 `'release'`，纯等待归属/遗留写锁为 `'query_status'`；**不跨案派生 `close`/`stop` 进 `suggestedActions`** | 禁污染 `ExitFact` 8 键白名单；禁覆盖同案 `STALE_CONTROL/unresolved_runs` 优先拒绝；禁向 `BUSY` 混入歧义跨案控制动作 |
| 14 字段错误白名单与 `session-keys.ts` 盲审去侧信道 | `packages/protocol/src/errors.ts#buildMcpErrorResultBranch` 与 `packages/mcp/src/validation-primitives.ts#wrapBusinessError` 扩展封闭白名单至 **14 字段**（必填 3 + 可选 11：新增 `conflictingCaseIds?: readonly string[]`，自动去重去空）；`packages/store/src/session-keys.ts` 保持互斥阻断不变，但在透出 `conflictingCaseIds` / `conflictingRunIds` 前经 `buildBlindVisibilityContext` 核验公开资格：命中未公开盲审 Run 或盲审名册成员时抑制 `conflictingCaseIds`/`conflictingRunIds` 且不回显敏感键，公开冲突则统一补齐 `conflictingCaseIds`（含 Step 2）；同步更新 3 处既有 13 键断言测试与 `wait-budget.ts` 注释 | 禁向 14 字段外泄露自由键；禁经 `session_busy` 透传隐藏盲审 Case 关联；禁弱化任何会话/记忆互斥拦截 |

### Wave 2：`ReviewBasis` 三态与证据缺口看板可见性

- **类型与纯逻辑层**：
  - 在 `packages/protocol/src/ui.ts` 导出 `export type { ReviewBasis, WorktreeScopeGap } from './drivers.ts'`（保持零 `node:*` / 零 DOM 闭包）；
  - 新建 `packages/ui/src/review-basis.ts`（拟新增）与 `packages/ui/src/components/ReviewBasisSection.tsx`（拟新增），并经 `packages/ui/src/index.ts` 导出纯解析函数供 `pnpm run test:portable` 覆盖。
- **`RunDetailView.tsx` 三态与 Diff Tab 三路分流**：
  - **盲审短路**：沿用 `isRunBlindHiddenWithDetail` 全出口严格短路，绝不渲染任何 `ReviewBasis` 标签、计数、路径、`reason` 或 `scopeGaps`；
  - **概览 Tab**：展示 `ReviewBasis` 三态摘要卡；`live` 严格按 `run.access` 分流——`write` 标示「现场未冻结（direct 写运行）— 直接在主工作区修改，未生成冻结 Diff 快照，严禁按 0 变更解读」，`read` 标示「主工作区现场（direct 只读）— 只读运行未生成冻结 Diff 快照」；`frozen` 分别标明相对基线三类文件计数与相对上版（`comparedToRunId`）的 `hasChanges` 状态，并展示 `truncated` / `scopeGapsCount` / `outOfScopeCount` 徽章；`unavailable` 展示红/琥珀态与真实 `reason`；缺失 `reviewBasis` 时诚实标注「未记录评审依据」或省略，绝不推断三态或伪造 0/0/0；
  - **Diff Tab**：顶部常驻紧凑 `ReviewBasis` 状态条（确保 `unavailable` 如 `comparison_diff_truncated` 与 `hasDiff === true` 共存时首屏可见，且不与 `DiffViewer` 重复展开路径明细）；正文严格三路分流：
    1. **路 A（非空补丁或未证实 0 字节且 `run.hasDiff`）**：渲染 `<DiffViewer />`，由其独占 `addedFiles`/`outOfScope`/`scopeGaps`/`diffTruncated` 披露（含 `unavailable` 但仍有可读补丁的情形）；
    2. **路 B（已证实 0 字节 `diff.patch`，即 `runDetail !== null && diffTotalBytes === 0 && !diffBuffer?.content` 且 `run.hasDiff`，或 `!run.hasDiff && reviewBasis.kind === 'frozen'`）**：不渲染「尚未加载 32 KiB 切片」误导文案，按 4 类精细空态展示（相对 `comparedToRunId` 无实质变化 / 仅存在未追踪 `addedFiles` 未入补丁 / 变更全在 `outOfScope` 或命中 `scopeGaps` / 相对基线确无文件变更），并复用 `extractManifestDisclosure(run)` 展示新增文件与缺口清单；
    3. **路 C（`!run.hasDiff` 且非 `frozen`）**：按 `live`（区分写/只读）、`unavailable`（附 `reason`）或无交付产物分别渲染。
- **`CaseDetailView.tsx` 当前有效交付摘要**：
  - **先盲审与陈旧门禁，再提取**：复核 `postsIncomplete || detailStale`（非最新时暂不宣称「最新交付」）；对目标 `delivery` 帖及其来源 Run（同时检查 `post.sourceRunId` 与 `post.payload['runId']`）执行双保险盲审校验（`isPostBlindHidden` + `blindSets.hiddenRunIds` + `isRunBlindHidden`），绝不借全局 Run 缓存绕过遮罩；不因整案存在 `blindReviewPending` 而误遮已公开作者交付；
  - **权威交付选择**：对齐 `packages/store/src/writes-resume-context.ts#loadEffectiveDeliveryForCase` 口径——优先匹配当前可见有效 `currentV`（精确命中同 ID 有效 `delivery` 帖，兼容结案重采纳旧版本；当 `single` 存在 `currentV=1 != postId` 计数语义时选择最新可见有效完成态 `delivery` 帖，排除 `effective === false`、失败归档与隐藏项；`currentV === 0` 不伪造有效交付）；仅消费该交付自身 `post.payload.reviewBasis`（绝不借用更早版本依据）；若最新可见 `delivery` 帖为 `effective === false`（如 `rework_no_change` / `unavailable` 未推进 `currentV`），单独附注「最近一次未生效交付尝试」并标明原因与来源 Run 直达入口。
- **看样预审**：扩展 `scripts/ui-preview-scenarios.ts` 覆盖 `live`（写/只读）、`frozen`（0 B 仅新增/全越界、`comparedToRunId` 无变化但基线有改动、截断 + `scopeGaps`）、`unavailable`（含 `comparison_diff_truncated` 共存可读补丁）及盲审遮罩场景，运行 `pnpm run ui:preview` 生成 `dev-temp/board-preview.html` 并用内置浏览器多色板/宽窄栏实拍验收。

### Wave 3：成员能力失配与候选资格诊断修复

| 输入 / 场景 | 预期转移与输出 | 禁止行为 |
| :--- | :--- | :--- |
| 纯能力需求交集校验下沉 `@ovsr/protocol` | 将 `packages/drivers/src/registry.ts#checkRequirements` 的纯逻辑收拢至 `@ovsr/protocol`（由 `packages/protocol/src/workers-config.ts` 与 `packages/drivers/src/registry.ts` 共用）；`recommendWorkerAlternatives(config, excludeWorkerId, driverAvailable, options?)` 保持旧 3 参 100% 兼容，第 4 参支持 `{ requiredCapabilities?, driverCapabilities? }`，对 6 项能力实施交集过滤（布尔项严守 `static && (probed !== false)` 只收窄不放宽，`inlinePeer: true` 同步要求槽位 `w.inlinePeer === true`），仍按 `driverPriority` 稳定排序 | 禁复制两份能力校验逻辑；禁破坏旧 3 参签名行为；禁让 `@ovsr/protocol` 反向依赖 `@ovsr/drivers` |
| `computeAvailableWorkerAlternatives` 静态预剪枝、单次探活缓存与 `candidates` 对齐 | 扩展支持 `{ requiredCapabilities?, probeCache?, knownProbes? }`（兼容旧直传 `knownProbes`）；① 先静态筛选 `enabled && id !== excludeWorkerId && hasAdapter` 且静态满足 `requiredCapabilities` 的候选槽位，收集去重 `candidateAdapters`；② 仅对 `candidateAdapters` 中未命中缓存的驱动调用 `drivers.probe(id, { timeoutMs })` 并回写 `probeCache`（杜绝 `agy-acp` 重复探活与静态不达标驱动的无效探活）；③ 按原始探测结果结合每成员需求调用 `drivers.resolveEffectiveCapabilities(id, { probeResult, required })` 过滤 `alternatives`；④ 在 `packages/sidecar/src/workers.ts` 抽出 `assertDirectAdapterCapabilitiesAndThrow` 统一收拢 `service.ts` 与 `service-case-multi.ts` 全部非槽位校验（共 7 处调用点全部提前构造 `requiredCapabilities`、共享 `probeCache`、透传 `probeTimeoutMs`），并用同一已填充 `probeMap` 过滤 `eff.candidates`，消除 `candidates` 与 `alternatives` 矛盾 | 禁把仅含单驱动的部分缓存当完整表跳过其他候选探测；禁缓存跨成员不可通用的 `ok` 布尔结果；禁自动换驱动或静默降档 |
| 多成员槽位解析报错 `message` 补齐 `memberId` 与缺失能力名 | `resolveWorkerAndBuildSnapshot` 新增可选 `readonly memberId?: string`（`service-case-multi.ts` 规范化 `m.id?.trim() \|\| m{i+1}` 后必传，单发省略）；报错严格分流两类 `message`：① 驱动不可用：`{前缀}Worker {slotId}（驱动 {adapter}）当前不可用：{reason}`；② 能力失配：`{前缀}Worker {slotId}（驱动 {adapter}）不满足能力要求（缺失：{unsatisfiedList}）`（其中多成员前缀含具体 `memberId`）；保留既有 `ERROR_CODES.UNSUPPORTED`、`reason` 与 `worker_disabled`/`worker_preset_missing` 优先级，零新增 MCP 错误字段 | 禁省略 `memberId` 或只输出笼统 `capability_unsupported`；禁新增非规范 MCP 错误字段 |

## 分波清单

- [x] Wave 0：运行 `consult`（`agy-expert` + `gpt-expert`，`independentReview: true`）对方案与契约表做只读异构审定，合入全部 P0/P1 意见，切换 `> 状态：施工中` 并建配对 [docs/plan-inbox-cleanup-notes.md](plan-inbox-cleanup-notes.md)
- [ ] Wave 1：抽离 `packages/store/src/workspace-locks.ts`（拟新增），落地 `BUSY` 写锁 4 态分类、14 字段 MCP 错误投影白名单与 `session-keys.ts` 盲审去侧信道，更新 3 处既有测试并新增独立单测/集成测试
- [ ] Wave 2：在 `@ovsr/protocol/ui` 导出 `ReviewBasis` 类型，新增 `packages/ui/src/review-basis.ts`（拟新增）与 `packages/ui/src/components/ReviewBasisSection.tsx`（拟新增），更新 `RunDetailView.tsx` / `CaseDetailView.tsx` 与 `scripts/ui-preview-scenarios.ts`，运行 `pnpm run ui:preview` 看样确认并补齐可移植单测与 React 集成测试
- [ ] Wave 3：下沉共享能力校验至 `@ovsr/protocol`，升级 `recommendWorkerAlternatives` / `computeAvailableWorkerAlternatives` / `resolveWorkerAndBuildSnapshot` 并统一全仓 7 处调用点与 `candidates` 口径，补齐单测与集成回归测试
- [ ] Wave 4：由 `gpt-expert` 对完整分支 diff 做只读异构代码审查，清零待跟进项，回写 `docs/specs/kernel-store.md`、`docs/specs/drivers.md`、`docs/specs/case-protocol.md`，清理 [docs/inbox.md](inbox.md)，运行全量门禁后独立收尾提交 `git rm` 关闭本计划

## 验收标准

### 自动验证
- `pnpm run typecheck` 通过（三层 `tsconfig` 零错误）
- `pnpm run version:check` 通过
- `pnpm run test:spec` 通过（活体 Spec、活动 Plan/Notes 与全部路径链接守卫全绿）
- `pnpm run test:portable` 通过（`@ovsr/protocol` 与 `@ovsr/ui` 纯逻辑测试全绿）
- `pnpm run test:all` 通过（architecture + unit + integration + system 全量通过，含 Wave 1–3 新增独立测试文件与 800 行架构守卫）
- `pnpm run build` 与 `pnpm run release` 验包通过（静态包体积、零 `node_modules` 与 DAG/AST 守卫全绿）

### 人工确认
- Wave 0：`agy-expert` + `gpt-expert` 独立盲审已完成且全部 P0/P1 意见已合入定稿
- Wave 2：`dev-temp/board-preview.html` 离线看样（内置浏览器实拍核验 `live` 写/只读、`frozen` 0 B 仅新增/全越界/截断/`comparedToRunId`、`unavailable` 及盲审遮罩，含宽窄栏与多色板）获确认
- Wave 4：`plan/inbox-cleanup` 分支收尾并交由用户决定是否合并回 `next`（严禁未经授权自动推送）
