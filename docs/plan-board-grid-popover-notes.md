# plan-board-grid-popover-notes

## 待跟进

- [x] [Plan 复审非阻塞 #1] Wave 1 拆分 `packages/ui/src/conversation-lane-labels.ts` 时，在 `packages/ui/src/conversation-lanes.ts` 保留 `normalizeConversationId`、`toConversationDomKey` 再导出，确保 `state-snapshot.ts` 与既有单测零断链（已在 Wave 1 落地）。
- [x] [Plan 复审非阻塞 #2] `packages/ui/src/state-merge.ts#isContextDraftStillValid` 保持原逻辑（按 `draft.sourceCaseId`、版本、段号及详情完整性校验），`detailAnchorKey` 仅参与列表派生保活与 Popover 定位（已在 Wave 2 核验保持原契约）。
- [x] [Plan 复审非阻塞 #3] Wave 3 同步 Spec 时一并更新 `docs/specs/runtime-packaging.md`（约第 99–100 行 UI 职责表），消除双栏、活跃泳道摘要与旧标题语义残留（已在 Wave 3 同步完成）。

## 偏离与调整

- **Wave 1 几何引擎盲审精修**：`gpt-expert` 指出脱屏锚点负 `top`/`bottom`、HiDPI 小数 `DOMRect` 外扩像素与水平脱屏微滚边界；返工并在整合时补齐 `isAnchorVisibleInStage` 脱屏 `floating` 回落、小数 `maxScrollTop` 钳制与回归单测。
- **Wave 2 矮窄视口防遮挡与多 Run `single` 焦点归还**：`gpt-expert` 盲审发现 `340×400` 视口下固定 `.ov-detail-sticky` 会挤占正文、以及 `conversation-lane-labels.ts` 残留未用函数 `collectUnresolvedIdsByDomKey` 和多 Run `single` 卡跳转母案后卸载清焦导致关闭归焦失靶；返工拆除 `.ov-detail-sticky` 改为 `.ov-detail-head` 自然滚动 + 仅单行 `.ov-tabbar` 吸顶，上调 `minFallbackBottomH = Math.min(220, Math.round(safeH * 0.55))`，清理死代码，并在 `BoardApp.tsx`/`MasterList.tsx`/`AnchoredDetailPopover.tsx` 同步引入 `entryAnchorHintRef` 捕获入口锚点，补齐卸载失焦回归测试。

## 债务记录

- 无本任务新增未清偿债务。

## 意外发现

- **既有 4 项 `--color-ring-*` 主题变量基线观察**：`gpt-expert` 盲审附注 5 套主题预设中的 4 项 `--color-ring-*` 语义变量未被 `board.css` 直接消费（属本次改动前既有基线，`tests/unit/ui/board-theme.test.ts` 30 项主题变量测试全绿），按非目标原则未擅自修改主题色板契约。
- **预览壳层 `120ms` 宽度过渡观察**：内置浏览器实测正式 `dev-temp/board-preview.html` 全部 5 档宽度（`1440/1200/760/420/340px`）与亮/暗主题均零错误、零横向溢出；`340px -> 420px` 宽度切换瞬间受预览壳层 `120ms` CSS 过渡影响会短暂处于过渡态宽度，过渡完成后 `ResizeObserver` 即刻同步至完整 `406px`。

## 阻塞根因

- （全部已清零）
