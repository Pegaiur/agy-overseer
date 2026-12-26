# plan-board-grid-popover-notes

## 待跟进

- [x] [Plan 复审非阻塞 #1] Wave 1 拆分 `packages/ui/src/conversation-lane-labels.ts` 时，在 `packages/ui/src/conversation-lanes.ts` 保留 `normalizeConversationId`、`toConversationDomKey` 再导出，确保 `state-snapshot.ts` 与既有单测零断链（已在 Wave 1 落地）。
- [ ] [Plan 复审非阻塞 #2] `packages/ui/src/state-merge.ts#isContextDraftStillValid` 保持原逻辑（按 `draft.sourceCaseId`、版本、段号及详情完整性校验），`detailAnchorKey` 仅参与列表派生保活与 Popover 定位。
- [ ] [Plan 复审非阻塞 #3] Wave 3 同步 Spec 时一并更新 `docs/specs/runtime-packaging.md`（约第 99–100 行 UI 职责表），消除双栏、活跃泳道摘要与旧标题语义残留。

## 偏离与调整

- （暂无）

## 债务记录

- （暂无）

## 意外发现

- （暂无）

## 阻塞根因

- （暂无）
