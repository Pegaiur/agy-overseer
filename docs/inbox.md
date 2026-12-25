# 需求收件箱（Inbox）

> 仅记录尚未立项的新需求、痛点与延后想法，**不维护现状副本**。
> 立项转入 `docs/plan-<topic>.md` 或完成后即删除该行。
> 已落地的技术残债附 `文件#符号` 锚点与偿还条件，记入对应活体 Spec 文末 `## 变更决策与待偿债务`。

```markdown
- [YYYY-MM-DD] 事项说明（可附已有文件或 Spec 路径；提及尚未创建的拟议路径时在路径旁加「拟新增」或「目标：」标示）
```

## 待办

<!-- 在此追加尚未立项的新需求或痛点 -->
- [2026-12-25] 读取 Antigravity 宿主主题配置并跟随当前主题（含自定义主题色板、语义变量与明暗切换）自动联动渲染（涉及 `packages/ui/src/board.css`、`packages/ui/src/index.ts#applyHostThemeAndStyles`）
- [2026-12-25] 看板列表分页剩余数量与历史 OVSR 归属区分：① `board_list` 增补同筛选口径的只读 `totalRunCount` / `totalCaseCount`，底部分页按钮显示剩余运行/协作条数与已加载数；② 恢复按 `conversationId` 的可折叠 OVSR 根会话历史泳道（`本会话 · <8位>` / `OVSR · <8位>` / `其他记录`），并在 `Run` 列表卡补齐所属 Case 模板/非盲审标题与轮段 `sN` 归属标识及直达跳转（涉及 `packages/store/src/board-queries.ts`、`packages/sidecar/src/board-service.ts`、`packages/protocol/src/ui.ts`、`packages/ui/src/state-snapshot.ts`、`packages/ui/src/components/MasterList.tsx`）

## 暂缓

<!-- 在此追加当前决定延后的想法 -->
