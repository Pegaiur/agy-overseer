# plan-board-grid-popover

> 状态：施工中

## 1. 背景与已拍板原型结论

现行 AGY Overseer v5 看板在 `>= 920px` 视口强制采用 `38% / 62%` 固定双栏主从布局（[BoardApp.tsx](../packages/ui/src/BoardApp.tsx) / [board.css](../packages/ui/src/board.css)），未选中卡片时右侧 `62%` 完全闲置且左侧单列偏窄；`< 920px` 又维护一套独立的推入式 Drill-down 分叉（`narrowDetailOpen` / `NarrowDrillBar`）。

已完成高保真单文件离线交互原型预审（`dev-temp/ui-prototypes/board-grid-popover.html`），并经用户二次确认与浏览器多宽度实测拍板以下核心方向：

1. **彻底移除 `920px` 宽窄双套分叉**：统一为单一响应式多列画布 + 锚定全宽浮动 Popover 详情架构。
2. **自适应多列 CSS Grid**：统一使用 `repeat(auto-fill, minmax(min(100%, 300px), 1fr))` 与 `align-items: start`，窄栏自然 1 列、中宽屏自动 2–4 列，展开/收起 `CaseGroupCard` 历史运行折叠条时原地增高，绝不跨列跳动。
3. **活跃跨会话平铺 vs 历史根会话折叠泳道**：
   - **活跃区（`data-lane="active"`）**：取消外层根会话泳道大框与会话泳道级统计摘要条（全局运行中/待处理/未停稳由顶部 KPI 条汇总，单项状态由卡片自身徽章呈现），跨会话直接平铺为同一多列网格；**严格按 `本会话` 置顶 → 其他 `OVSR` 会话 → `其他记录` 排序**，同级内完整复用既有 `entryPriorityRank`（`0..3`，覆盖 `unknownLoadedOnly` 纳入的 rank 3 占位 Run）与 `entryUpdatedAt` 倒序 + `id` 升序；每张活跃卡片顶眉携带会话角标（`本会话` 实心强调徽章或 `OVSR #xxxx` 描边徽章 + 沿用现行非遮罩直出派生标题的 `title`）与 `本会话` 左强调视觉区分。
   - **历史区（`data-lane="history"`）**：保留按根会话可折叠泳道（`本会话` 置顶 → 其他 `OVSR` 按最新更新时间倒序 → `其他记录` 置底；保留默认展开策略、近 5 条窗口、单泳道展开/收起与选中/锚点自动展开保活），展开泳道内部卡片切换为同一多列 CSS Grid。
4. **锚定卡片的全宽浮动 Popover（唯一详情载体）**：
   - 采用**半透镂空遮罩**（基于画布实际 `DOMRect` 计算 `clip-path: polygon(evenodd, ...)` 精准镂空源卡片/源行，保持源元素 100% 清晰且支持源区点击收起）；不引入原型调试用的「轻浮层开关」或底部遥测条。
   - 宽度贴合看板内容画布（宽/中屏左右边距 `12px`，`< 520px` 边距 `6px`），带实时指向源元素水平中心的小尖角（`--ov-arrow-x` 钳制在 `[24px, popWidth - 24px]`）。
   - 智能落位：优先下方展开（`bottom`）；中部上下空间均不足且画布可滚动时微滚锚点至可视区偏上位置以释放 `~82%` 高度；触底自动向上翻转（`top`）；极端超高卡、SSR 首帧或锚点元素暂不可见时降级居中悬浮（`floating`）。高度采用 `height: auto; max-height: <computed>px`，短内容紧凑不空旷，长报告/Diff 与宽表格仅在局部容器内滚动。
   - 浮层吸顶顶栏常驻全局防失明徽章（`待决 N` / `⚠ 占位 M`）与 `× 关闭`；Case → 关联 Run 原位钻取时显示 `← 返回所属协作` 并在返回时精准恢复原 `activeCaseTab`，期间保持锚定原 Case 卡不跳动。

## 2. 目标与非目标

### 目标
- 仅在 `@ovsr/ui`、离线预览引导脚本与 UI 回归测试及活体 Spec 层落地统一多列 Grid + 全宽锚定 Popover 架构。
- 彻底清理已被替代的双形态死代码与失效符号（`WIDE_LAYOUT_BREAKPOINT_PX`、`isWideLayout`、`narrowDetailOpen`、`setNarrowDetailOpen`、`goBackNarrow`、`ActiveConversationLane`、`activeLanes`、`NarrowDrillBar`、`.ov-detail-pane`、`.ov-drill-bar`、`data-layout`、`data-narrow-view`）。
- 严格保持 `packages/ui/src/index.ts` 精确 29 项公共运行时导出不变（新几何模块保持包内私有，纯单测经相对路径直接导入），保持全仓单文件 `<= 800` 行硬上限、7 包单向 DAG、`@ovsr/ui` 无环与零危险 HTML API、`test:portable` 跨平台洁净度、32 项宿主主题变量及浅/深高对比度全部通过。

### 非目标
- 不修改 `@ovsr/protocol`、`@ovsr/store`、`@ovsr/drivers`、`@ovsr/sidecar`、`@ovsr/mcp` 任何协议或服务端实现。
- 不顺带混入 [inbox.md](inbox.md) 中的其他看板竞态补齐项或 `LiveTime` 1s 性能优化项。
- 不修改 `scripts/version.mjs` 或任意包版本号。
- 不自动清理/合并/推送用户授权之外的 Git 分支或 Worktree。

## 3. 核心交互与状态契约

| 场景 / 输入 | 预期状态转移与行为 | 禁止行为 |
| :--- | :--- | :--- |
| 活跃区多会话卡片渲染（`mixed`/`cases`/`runs`） | 活跃区输出平铺 `activeCards`：按 `isCurrentConv(0) < nonNullConv(1) < null(2)` → 复用 `entryPriorityRank`（`0..3`，覆盖 `unknownLoadedOnly` 纳入的 rank 3 占位 Run）→ `entryUpdatedAt` 倒序 → `id` 升序排列；`active` 扁平键盘序列与视觉网格顺序严格一致；沿用现行标题派生直出策略（见 `tests/unit/ui/board-wave2-lanes.test.ts`） | 禁止让兄弟 `OVSR` 活跃卡排在 `本会话` 活跃卡之前；禁止在活跃区再套全宽会话泳道框；禁止恢复已拆除的旧盲审标题遮罩 |
| 列表点击/键盘激活卡片或嵌套子 Run 行 | 若目标 `anchorKey` 不同于当前 `detailAnchorKey`，则选中目标实体并将 `detailAnchorKey` 设为 `case:<id>` 或 `run:<id>`，弹出 Popover；若与当前已打开的 `detailAnchorKey` 相同，则经 `closeDetail()` 收起 Popover | **同锚收起严格限定于列表卡片/子行的点击与键盘激活**；禁止在详情「重试加载」、`← 返回所属协作`、抽屉跳转或 `RunOverviewTab`/交付摘要钻取时误触发同锚收起；禁止卡内停止/折叠/`所属协作` 按钮冒泡误触卡片选中 |
| Case Popover 内钻入子 Run 与 `RunOverviewTab`/交付摘要跨实体跳转 | Case 详情内调用 `selectRun(runId, { fromCaseId: caseId })` 时，`selected` 切为 Run、`originCaseId`/`originCaseTab` 保存，**`detailAnchorKey` 保持原 Case 锚点**；独立 Run 卡「所属协作」或 `RunOverviewTab` 跳父 Case 时更新 `selected` 与 `detailAnchorKey` 为 `case:<caseId>`（若当前 `runs` 视图未渲染该 Case 卡则平稳回落 `floating`） | 禁止原位钻取时令浮层闪烁跳脱或丢失 `originCaseTab` |
| 锚点与列表派生保活（防双向钻取源卡消失） | `deriveBoardLanes` 同时将 `selected` 与 `detailAnchorKey` 纳入 `single` 母 Case 保留（`selectedCaseId`）、`entryHasSelected` 及历史泳道/历史子 Run 折叠保活；详情自动刷新（`shouldRefreshSelectedDetail`）仍依据 `selected`，`isContextDraftStillValid` 保持原按 `draft.sourceCaseId`/版本/段号/详情完整性校验不变 | 禁止在混合视图从 `single` Run 点「所属协作」再由非 `waiting` 母案钻入子 Run 时滤掉母卡锚点，或历史 Case 钻入未加载子 Run 时丢失历史窗口保活 |
| 点击 `← 返回所属协作`（`goBackDetail()`） | 若 `selected.kind === 'run' && originCaseId` 则切回 `selectCase(originCaseId, { preserveTab: originCaseTab })` 并清零 `originCaseId`/`originCaseTab`；否则关闭 Popover（清空 `selected` 与 `detailAnchorKey`） | 禁止遗留 `goBackNarrow` / `narrowDetailOpen` 半残双状态 |
| 按 `Escape` / 点半透遮罩空白 / 点 `× 关闭` | 统一由 `BoardApp` 全局键盘处理（移除 `MasterList` 重复的 `Escape` 清理分支）：`Esc` 优先关闭 `ContextPreviewModal`；无弹窗且 Popover 打开时执行 `closeDetail()` 并归还焦点至对应 `[data-anchor-key]` 元素 | 禁止 `Esc` 穿透误关已开的 Popover 当 `ContextPreviewModal` 处于打开态，或双监听竞态触发重复关闭 |
| 筛选变化、`toggleUnknownLoadedOnly` 与筛选失败回滚 | 服务端筛选成功后 `pruneSelectionAfterFilter` 同步清空已脱离结果集的 `selected`/`detailAnchorKey`/`originCaseId`/`originCaseTab`；筛选失败回滚则完整保留原 `selected` 与 `detailAnchorKey`；`toggleUnknownLoadedOnly` 本地切换导致源锚点不再匹配可见列表时，浮层平稳回落 `floating`（或仅在 `selected` 不可见时提示/保持可读，不抛错不残留断裂尖角） | 禁止筛选失败误清现有打开的详情，或筛除源卡后尖角指向空气 |
| SSR 静态渲染与动态定位同步 | 只要 `snapshot.selected !== null`，`AnchoredDetailPopover` 即同步渲染详情容器、`data-detail-case-id`/`data-detail-run-id` 与吸顶防失明顶栏，初始 `data-placement="floating"` 以完全兼容 `renderToStaticMarkup` 集成测试；浏览器挂载后在 `useLayoutEffect` 测量画布与锚点 `DOMRect` 切至精准锚定态，并在 `snapshot.version`（轮询重排可能仅改变位置）、`ResizeObserver`、`scroll`、`window.resize` 变化时实时重算；卸载时彻底清理全部监听与观察器 | 禁止依赖 `window`/`getBoundingClientRect` 导致 `renderToStaticMarkup` 缺失详情 DOM 或抛错；禁止 3s 轮询重排后尖角脱锚或泄漏观察器 |
| 上下文挂载与安全红线 | 保留 `aux_pane` 显式预览挂载与 `global` 纯文本复制、零 `sendMessage`、零 `HOST_ONLY_TOOL_NAMES`、`.ov-case-occupancy` 零 `<button>` | 禁止削弱任何既有可见性规则、过期草稿守卫或 `STALE_CONTROL` 停控防重发机制 |

## 4. 结构与单文件容量预检

- `packages/ui/src/conversation-lanes.ts`（现 731 行，逼近 800 行上限）：**Wave 1 优先拆分**根会话标题派生与标签元信息至 `packages/ui/src/conversation-lane-labels.ts`（拟新增），确保两文件均 `<= 620` 行，禁止压缩排版或删注释。
- `packages/ui/src/popover-geometry.ts`（拟新增，包内私有纯 `.ts`、零 DOM）：承载全宽边距、小尖角钳制、`bottom`/`top`/`floating` 决策、微滚目标 `scrollTop`、`maxHeight`（`~82%`）与画布内 `evenodd` 镂空多边形计算；**不从 `packages/ui/src/index.ts` 导出**，保持 `board-snapshot.test.ts` 精确 29 项运行时导出契约，纯单测直接相对导入。
- `tests/support/react-dom-env.ts`（现 783 行，仅余 17 行，且缺少 `getBoundingClientRect`）：**禁止直接向该文件堆加几何夹具**，Wave 1 独立新建 `tests/support/popover-dom-fixture.ts`（拟新增）提供矩形/滚动/ResizeObserver 测试辅助。
- `packages/ui/src/components/AnchoredDetailPopover.tsx`（拟新增，React 19 `.tsx`）：承载半透 `evenodd` 镂空遮罩、动态定位与小尖角、吸顶防失明顶栏（含 `← 返回所属协作` / 全局待决与未停稳徽章 / `× 关闭`）、`ResizeObserver`/滚动/快照版本重算与焦点归还。
- `packages/ui/src/board.css`（现 698 行）：删除已废弃的双栏 `38%/62%`、`>= 920px` 媒体查询与 `[data-layout="narrow"]` 规则，新增多列 Grid、活跃会话眉标、镂空遮罩与全宽 Popover 样式；严格保留 `layers.test.ts` 守卫要求的 `.ov-case-waiting`、`.ov-case-occupancy`、`.ov-case-post-list`、`max-width: 460px`，零 `.ov-salon-`，完整消费 32 项宿主主题变量。

## 5. 分波清单

- [ ] **Wave 1 · 无破坏性基础拆分：会话标签子模块、包内私有几何引擎与便携单测**（不破坏现有公共契约与消费点，本波独立过 `typecheck` + `test:portable` + `test`）
  - [ ] 拆分 `packages/ui/src/conversation-lane-labels.ts`（拟新增）承接 `conversation-lanes.ts` 中的会话 ID 规范化、DOM 键、标签元信息与非遮罩标题派生；`conversation-lanes.ts` 改为内部引用，行为零回退。
  - [ ] 新增包内私有纯函数模块 `packages/ui/src/popover-geometry.ts`（拟新增，不改 `packages/ui/src/index.ts` 29 项导出面）：实现全宽边距（`< 520px` 为 `6px`，其余 `12px`）、`arrowX` 钳制、`bottom`/`top`/`floating` 判定、中部微滚目标 `scrollTop`、`maxHeight` 与 `evenodd` 镂空多边形坐标计算。
  - [ ] 新增 `tests/unit/ui/popover-geometry.test.ts`（拟新增）与独立轻量 DOM 几何夹具 `tests/support/popover-dom-fixture.ts`（拟新增，不触碰 783 行的 `react-dom-env.ts`），覆盖 `1440/1200/760/420/340px`、底部向上翻转、中部微滚扩高、超高卡/缺锚降级 `floating` 及镂空多边形钳制。
  - [ ] 通过 Wave 1 门禁：`pnpm run typecheck`、`pnpm run test:portable`、`pnpm test`。

- [ ] **Wave 2 · 统一架构原子切换：状态/派生清理、多列网格画布、全宽锚定 Popover、样式与全量测试同步**（在独立 `worktree` 内原子完成破坏性契约清理与全部消费点迁移，零临时兼容层）
  - [ ] 重构 `packages/ui/src/conversation-lanes.ts`：活跃区输出跨会话平铺 `activeCards`（严格 `本会话` 置顶 → 其他 `OVSR` → `其他记录`，同级复用 `entryPriorityRank` 与 `entryUpdatedAt` 倒序），移除 `activeLanes` 与 `ActiveConversationLane`，保留 `historyLanes`；将 `detailAnchorKey` 纳入 `selectedCaseId`、`entryHasSelected` 与历史窗口/子 Run 折叠保活。
  - [ ] 原子清理 `packages/ui/src/state-model.ts`、`state-snapshot.ts`、`state-store.ts`、`state-merge.ts`、`host-bridge.ts`、`primitives.ts`、`board-lifecycle.ts`、`controller.ts`、`controller-actions.ts`、`controller-ui-actions.ts` 中废弃的 `WIDE_LAYOUT_BREAKPOINT_PX`、`isWideLayout`、`narrowDetailOpen`、`setNarrowDetailOpen`、`goBackNarrow`、`ActiveConversationLane`；落地 `detailAnchorKey`、`closeDetail()`、`goBackDetail()` 与 `toggleUnknownLoadedOnly`/筛选失败保锚契约。
  - [ ] 更新 `packages/ui/src/components/MasterList.tsx`、`MasterListCards.tsx`、`MasterListCaseGroup.tsx`：活跃区渲染跨会话多列 CSS Grid（每卡顶部展示 `本会话` / `OVSR #xxxx` 眉标与 `本会话` 左强调视觉），历史区展开泳道内部使用同一多列 CSS Grid；统一挂载 `data-anchor-key` 并仅在列表卡片/嵌套子行点击与键盘激活时触发同锚收起；保留嵌套子运行折叠原地增高。
  - [ ] 新增 `packages/ui/src/components/AnchoredDetailPopover.tsx`（拟新增），并更新 `packages/ui/src/BoardApp.tsx`、`react-mount.tsx`、`CaseDetailView.tsx`、`RunDetailView.tsx`、`components/live-clock.tsx`（移除旧 `NarrowDrillBar` 与固定 `.ov-detail-pane`；统一由 `BoardApp` 管理 `Esc` 层级关闭与焦点归还；兼容 SSR 初始 `floating` 并在挂载/缩放/滚动/列表版本变化时实时重算定位、`height: auto; max-height` 内容自适应滚动）。
  - [ ] 更新 `packages/ui/src/board.css`（移除 `38%/62%` 与 `>= 920px` / `[data-layout="narrow"]` 规则，写入多列 Grid、活跃会话眉标、镂空遮罩与全宽 Popover 样式，保留全部架构守卫必需选择器与 32 项宿主变量）。
  - [ ] 更新 `scripts/ui-preview-browser.ts`（多宽度视口预设 `1440px / 1200px / 760px / 420px / 340px`，移除旧 920px 二态高亮）并同步全部受影响单测与集成测试（含 `tests/unit/ui/rpc-queue.test.ts:537`、`board-wave2-lanes.test.ts`、`board-layout-regressions.test.ts`、`board-snapshot.test.ts`、`board.test.ts`、`board-rework-regressions.test.ts`、`board-settle-clarity.test.ts`、`board-case-nesting.test.ts`、`session-reset-and-guard.test.ts`、`tests/integration/ui-react-*.test.ts`、`gate5-board-ui-and-projection.test.ts`、`v5-selfcheck-fixes.test.ts`），补齐双向钻取保锚回归与 `340px` 源行/长 Diff/表格局部滚动用例。
  - [ ] 通过 Wave 2 全量离线门禁：`pnpm run typecheck`、`pnpm run version:check`、`pnpm run test:portable`、`pnpm run test:all`、`pnpm run build`、`pnpm run ui:preview`。

- [ ] **Wave 3 · 1v1 异构盲审、正式预览浏览器验收、Spec 同步与 Plan 收尾**
  - [ ] 针对 Wave 2 改动发起 1v1 异构盲审（`gpt-expert` 独立只读复核），清零全部阻塞项并在 `docs/plan-board-grid-popover-notes.md`（拟新增）记录与清算非阻塞跟进项。
  - [ ] 使用内置浏览器实测正式 `pnpm run ui:preview` 生成的 `dev-temp/board-preview.html`（覆盖 `1440px / 1200px / 760px / 420px / 340px` × 多主题 × 顶部向下展开 × 底部向上翻转 × Case↔Run 原位钻取与返回 × 长报告/着色 Diff × `Esc`/遮罩/源卡点击收起与零横向溢出）。
  - [ ] 同步更新 `docs/specs/case-protocol.md` 与 `docs/specs/runtime-packaging.md`（第 99–100 行 UI 职责表）看板 UI 交互与布局契约，清理一次性样板 `dev-temp/ui-prototypes/board-grid-popover.html`。
  - [ ] 全量离线门禁复跑通过后，经独立收尾提交 `git rm` 删除 `docs/plan-board-grid-popover.md` 与 `docs/plan-board-grid-popover-notes.md`（拟新增后收尾删除）。

## 6. 验收标准

### 自动验证
- `pnpm run typecheck` 零错误。
- `pnpm run version:check` 通过（零版本号篡改）。
- `pnpm run test:spec` 通过（活体 Spec 索引、Plan/Notes 与路径链接守卫全绿）。
- `pnpm run test:portable` 通过（含 `popover-geometry` 与跨会话 `本会话` 置顶排序单测，且 `@ovsr/ui` 精确 29 项运行时导出断言保持全绿）。
- `pnpm run test:all` 全量离线测试（`architecture + unit + integration + system`）全绿，全部 `.ts`/`.tsx` `<= 800` 行。
- `pnpm run build` 与 `pnpm run ui:preview` 成功生成正式静态包与离线预览页。

### 人工 / 浏览器实机确认
- 在正式 `pnpm run ui:preview`（`dev-temp/board-preview.html`）实测：
  - `1440px / 1200px / 760px / 420px / 340px` 分别自然呈现 4/3/2/1 列，宽屏未选中详情时无右侧空白占位，全宽度零横向滚动溢出。
  - 活跃区跨会话平铺且 `本会话` 卡片在 `混合 / 协作 / 运行` 三视图下始终排在最前；历史区保留按根会话可折叠泳道且内部多列排布。
  - 点击顶部/中部/底部卡片及 340px 源行时 Popover 全宽展开、小尖角精准指向源元素中心、半透遮罩镂空高亮源元素、中部自动微滚释放高度、底部自动向上翻转、短内容自适应不空旷、长 Diff 与表格仅局部滚动。
  - Case → 子 Run 原位钻取与 `← 返回所属协作` 精准恢复原 Tab 且源锚点不消失/不跳动，防失明全局徽章可见，`Esc` / 遮罩空白 / 源卡 / `× 关闭` 均可正常收起并恢复焦点。
  - 5 套宿主主题预设下对比度清晰，无串色或边框丢失。
