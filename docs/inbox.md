# 需求收件箱（Inbox）

> 仅记录尚未立项的新需求、痛点与延后想法，**不维护现状副本**。
> 立项转入 `docs/plan-<topic>.md` 或完成后即删除该行。
> 已落地的技术残债附 `文件#符号` 锚点与偿还条件，记入对应活体 Spec 文末 `## 变更决策与待偿债务`。

```markdown
- [YYYY-MM-DD] 事项说明（可附已有文件或 Spec 路径；提及尚未创建的拟议路径时在路径旁加「拟新增」或「目标：」标示）
```

## 待办

<!-- 在此追加尚未立项的新需求或痛点 -->
- [2026-12-25] `BUSY` 写锁冲突诊断增强：统一单发与多成员工作区写锁冲突投影，补齐冲突 Case 归属与占位性质（活跃写 / 等待归属 / 未释放 `unknown`），并评估是否同步扩展 MCP 错误投影白名单以透传 `conflictingCaseIds`；严守纯竞态内核，不新增队列、抢锁或自动释放（涉及 `packages/store/src/writes-start-run.ts#startCaseTx`、`packages/store/src/writes-case-multi.ts#assertWriteLockAvailable`、`packages/protocol/src/errors.ts#buildMcpErrorResultBranch`、`packages/mcp/src/validation-primitives.ts#wrapBusinessError`）
- [2026-12-25] `ReviewBasis` 三态与证据缺口看板可见性：在 Run 详情（概览及无冻结 Diff 空态）与 Case 交付摘要显式区分 `live`（现场未冻结）/ `frozen`（已冻结对比）/ `unavailable`（冻结不可用及原因）并延续 `scopeGaps`/截断提示与盲审遮罩，避免把 `direct` 现场修改误读为零变更（涉及 `packages/ui/src/components/RunDetailView.tsx`、`packages/ui/src/components/CaseDetailView.tsx`）
- [2026-12-25] 成员能力失配与候选资格诊断修复：`recommendWorkerAlternatives` 与 `computeAvailableWorkerAlternatives` 接入 `requiredCapabilities` 能力交集过滤（避免把不支持 `imagePaths` 等能力的槽位推荐进 `alternatives`），多成员槽位解析报错在 `message` 中补齐具体 `memberId` 与缺失能力名（零扩 MCP 错误字段、严禁自动换驱动；涉及 `packages/protocol/src/workers-config.ts#recommendWorkerAlternatives`、`packages/sidecar/src/workers.ts#resolveWorkerAndBuildSnapshot`、`packages/sidecar/src/service-case-multi.ts`）

## 暂缓

<!-- 在此追加当前决定延后的想法 -->
