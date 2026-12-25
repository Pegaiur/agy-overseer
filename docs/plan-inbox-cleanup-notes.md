# plan-inbox-cleanup-notes — 施工笔记与审查跟踪

## 待跟进

<!-- 施工期非阻塞审查意见唯一清算口；收尾前须全部清算 -->

## 偏离与调整

- **Wave 0 双专家盲审合入（`case-ff022c88-dd0b-4bd9-929b-caf53a33d5c2`）**：
  - 实跑档位：`agy-expert`（`requested: gemini-4-neon/xhigh/auto` → `observed: gemini-4-neon/xhigh/auto`），`gpt-expert`（`requested: null/null` → `observed: gpt-6.3-astra/xhigh`）。
  - 针对 Wave 1 补齐 4 态写锁分类（新增「遗留写锁占位」且严禁混入 `unresolvedRunIds`），抽离 `packages/store/src/workspace-locks.ts`（拟新增）避免 4 处目标文件突破 800 行硬上限；明确 `BUSY` 不跨案派生 `close`/`stop` 进 `suggestedActions`；明确 `session-keys.ts` 在透出 `conflictingCaseIds`/`conflictingRunIds` 前须经 `buildBlindVisibilityContext` 阻断盲审侧信道。
  - 针对 Wave 2 补齐 `live` 区分写/只读、Diff Tab 顶部常驻 `ReviewBasis` 状态条 + 0 B `diff.patch` 三路分流、`CaseDetailView` 对齐 `loadEffectiveDeliveryForCase` 语义（兼容 `single` 计数 `currentV` 与 `effective: false` 交付）以及 `@ovsr/protocol/ui` 导出 `ReviewBasis` 类型。
  - 针对 Wave 3 补齐静态预剪枝 + 调用级原始 `probeCache` 复用（避免部分缓存跳过未探候选与 `agy-acp` 重复探活）、同步过滤 `eff.candidates` 口径、下沉共享纯能力校验逻辑至 `@ovsr/protocol` 并抽离非槽位校验函数至 `packages/sidecar/src/workers.ts`。

- **Wave 4 异构复审闭环（`case-8c45833f-429b-4280-8954-8c33c3b37f7d`，`gpt-expert`）**：
  - 实跑档位：`gpt-expert`（`requested: null/null` → `observed: gpt-6.3-astra/xhigh`，`ephemeral: true`）。
  - 检出 6 项 P1（历史失败盲审误遮后续公开线程冲突、`postsIncomplete`/`detailStale` 门禁滞后、`single` 递增计数与历史 Post ID 碰撞、补丁缺失/矛盾误报 `no_baseline_changes`、未生效返工裁决原因需回溯结算 `control` 帖、成员诊断 ID 覆写 `m.id` 破坏重放）与 3 项 P2（`candidates` 按 `driverPriority` 排序、静态/实探求交集收拢单一真相源、清理失效 `loadWorkspaceProbeById` 与同事务重复写锁预检）。
  - 已全部核实并一次性修复（提交 `af16cd3`），同步将 `packages/ui/src/review-basis.ts` 拆分为无环双文件 `review-basis.ts` + `review-basis-delivery.ts`，新增 `tests/unit/ui/review-basis-regressions.test.ts` 与 `tests/integration/inbox-cleanup-wave4-regressions.test.ts` 回归锁定。

## 债务记录

<!-- 仅记录本次新增或待偿债务，附 文件#符号 锚点与偿还条件 -->

## 意外发现

- `packages/store/src/session-keys.ts` Step 3a/3b 此前已向 `details` 写入 `conflictingCaseIds`（此前因 13 字段白名单被静默剥离）；扩展至 14 字段时须同步做盲审公开资格过滤，防止独立盲审名册声明 Codex `threadId` 时被跨案探知案号关联。
- `packages/drivers/src/worktrees.ts#freezeDelivery` 在零变更/仅新增/全越界时仍落盘 0 字节 `diff.patch`（导致 `hasDiff === true`），且 `rework` 对比截断时 `hasDiff === true` 与 `reviewBasis.kind === 'unavailable'` 可共存；UI 必须同步覆盖 0 字节已证实空态与顶部常驻状态条。

## 阻塞根因

<!-- 仅记录实际发生的阻塞与根因 -->
