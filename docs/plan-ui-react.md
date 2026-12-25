# plan-ui-react：OVSR 看板 UI/UX 全面升级与 React 19 引入

> 状态：施工中

- **分级与分支**：Tier 2（多波跨层改造） · 计划分支 `plan/ui-react`（基于 `next` `da8affd` 切出）
- **配对笔记**：[plan-ui-react-notes.md](plan-ui-react-notes.md)
- **执行纪律**：每批走 OVSR `review_loop` 实施 + 异构独立单盲审（`gpt-expert`）+ 全量离线校验 + 原子分批提交
- **前置依据**：3 席前期调研沙龙共识（`case-417a0225-66a4-4d2f-baa9-8455e6df06e9`）、Wave 0 交互原型人工拍板（`dev-temp/ui-prototypes/ui-react-overhaul.html`）
- **涉及活体 Spec**：[runtime-packaging.md](specs/runtime-packaging.md) · [case-protocol.md](specs/case-protocol.md)

---

## 目标与非目标

### 目标（Goals）
1. **双层原型先看样后落码**：已完成 Wave 0 一次性离线交互样板 `dev-temp/ui-prototypes/ui-react-overhaul.html` 并获人工视觉与交互拍板；正式施工期全面接入并同步升级 `pnpm run ui:preview`（`scripts/ui-preview.ts` → `dev-temp/board-preview.html`），实现基于正式 `mountBoard` 的零漂移离线看样。
2. **引入 React 19 最小渲染层**：以仅 `react` + `react-dom` 的最小依赖重构 `@ovsr/ui` 视图层，保留现有 `@ovsr/protocol/ui` 契约、`state-store` 权威合并与 `controller` 竞态内核，根治 3 秒轮询全量 `replaceChildren` 导致的划词选区丢失、焦点弹回与状态闪动。
3. **全面提升信息密度与审阅体验**：
   - 双形态布局解耦：`global` 宽屏（`>= 920px`）采用顶栏 + `38%/62%` 双栏主从；`aux_pane` 窄栏（`< 920px`）采用单列分诊列表 ↔ 推入式 Drill-down 详情，粘性返回栏常驻 `待决 N / ⚠ 占位 M` 防失明徽章；
   - 盘活后端已下发资产：Workers 可用性目录、Workspaces/Worktrees 写锁抽屉、项目筛选（`projectId` vs Workspaces `projectPath`）、全局计数与独立于 `scope` 的 `hasConversationContext`；
   - Case/Run 详情升级为 4 语义 Tab、分文件可折叠着色 Diff Viewer（复用 `manifest` 明确标示**文件数**，32 KiB 增量拼接，区分未加载完/`diffTruncated`/未入 patch 的 `addedFiles`/二进制/`outOfScope`/`scopeGaps`）、安全有界 Markdown GFM 表格与代码块复制、按 `segment`/轮次分组的时间线；
   - 清理契约错位的 `fullscreen` 死按钮，按风险分级接入 Antigravity 宿主能力（授权 `toggle-aux-pane(fileView)` + `toFileUri`、显式预览后的 `updateModelContext` 挂载胶囊与复制，**永久不做 `sendMessage` 消息直发**）。
4. **守住全部工程与分发红线**：保持 7 包单向 DAG、11 文件纯静态单层包、服务端运行期零 `node_modules`、`dist/board.html <= 900 KiB`（硬上限 10 MiB）、发行 ZIP `<= 600 KiB`、单文件 `<= 800` 行、盲审全出口零泄漏、4 类 `data-exit-class`、`.ov-case-occupancy` 不自动清除与防滑向 Orca 红线。

### 非目标（Non-Goals）
- **不做** Vibe Kanban 四列横向拖拽看板、通用 CLI 终端/PTY、独立聊天框/运行中 Steering、自动调度队列、依赖图或一键 `git merge` / `cherry-pick` / `push`。
- **不新增**第 11 个 MCP 工具或任何 UI 偏好写接口，不污染 `overseer-v4.sqlite`（维持 10 工具与 UI 4 工具白名单）。
- **不引入**重型 UI 组件库、CSS-in-JS、路由库、全局状态全家桶或外部 CDN 字体/图标。
- **不常驻** `docs/ui-prototypes/` 目录；Wave 0 一次性探索 HTML 放 `dev-temp/ui-prototypes/`（`.gitignore` 忽略），Wave 2 正式落地验收后即废弃。
- **永久不做 `sendMessage` 消息直发及任何消息直发类评估**；`aux_pane` 仅提供显式预览后的 `updateModelContext` 挂载与复制（`global` 纯复制），`release` 绝不自动清除。
- **不涵盖** AGY 自定义宿主主题深层色板读取（已独立登记至 [inbox.md](inbox.md) 后续排期）。

---

## 关键架构决策与工程红线

| 维度 | 约定方案 | 锚点 / 守卫影响 |
| :--- | :--- | :--- |
| **依赖与体积** | `@ovsr/ui` 仅新增运行期内联依赖 `react`、`react-dom`（同版本 React 19 稳定版）与开发类型 `@types/react`、`@types/react-dom`；`scripts/build.ts` 与 `scripts/ui-preview.ts` 显式固定 `define: { 'process.env.NODE_ENV': '"production"' }` | 实测 `esbuild` `metafile` 更新 `NOTICE`（含 `scheduler` 等传递内联包）；`board.html <= 900 KiB`、ZIP `<= 600 KiB` |
| **TS 三分层与 `.tsx`** | `packages/ui/tsconfig.json` 新增 `jsx: "react-jsx"` 与 `src/**/*.tsx`，保持 `types: []` 零 `@types/node`；其余 6 包与 Node 侧保持纯 `.ts` 与原生擦除不变 | 同步更新 `tests/architecture/layers.test.ts`（`ScriptKind.TSX` 与 `@ovsr/ui` 相对 `.tsx` 例外）、`tests/architecture/test-hygiene.test.ts`、`tests/architecture/spec-guard.test.ts` |
| **安全门禁演进** | `scripts/build-guards.ts#assertBoardHtmlIsolation` 演进为自有 `packages/ui/src/**` AST 严禁 `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`dangerouslySetInnerHTML` + 产物层来源白名单区分；最终 HTML 仍强检 `node:`、5 主持工具令牌、单 `<style>`/`<script>`、`vm.Script` 语法与体积 | 同步升级 `tests/system/gate0-bundle-smoke.test.ts` 与 `tests/system/gate5-bundle-11files.test.ts` |
| **内核与不可变快照** | 保留 `state-store` 与 `controller` 纯 `.ts` 内核，先拆 4 个逼近 800 行红线文件；状态提交点产出缓存的不可变视图快照供给 React；保留 `mountBoard(options)` 兼容 `scripts/ui-preview.ts` | 严守单文件 `<= 800` 行；`packages/ui/src/boot.ts` 为唯一浏览器自启挂载点，`packages/ui/src/index.ts` 导入零副作用 |
| **Node 22 测试分层** | 纯逻辑 `.ts`（状态合并、竞态、盲审闭环、占位、Markdown/Diff 解析、宿主桥）继续走 `node --test` `test:portable`；`.tsx` 组件与交互测试由 `.ts` 驱动经 `esbuild` 编译运行，全量迁移既有 6 份 UI 回归与 Gate 5 闭环 | 替换 `tests/unit/ui/board-layout-regressions.test.ts` 3 组旧原地内联断言为 Drill-down 行为断言 |
| **宿主边界与并发** | 入口能力（`global` vs `aux_pane`）与 920px 宽度解耦；并发 `tools/call` 按较低文档基线 `<= 4` 保守调度；P0 保持 `loadCaseDetail` 全拉规避同段 `publish` 盲审解封卡死；修复 `packages/sidecar/src/workers.ts` 省略空 `workerWarnings` 残留旧告警 | 严守盲审零泄漏与零 `HOST_ONLY_TOOL_NAMES` |

---

## 分波清单（Checkbox）

### Wave 0 · 视觉与交互探索原型（先看样拍板）
- [x] 在 `dev-temp/ui-prototypes/ui-react-overhaul.html` 产出完整可点击单文件探索原型（覆盖 `global` 38/62、`aux_pane` 420px Drill-down + 防失明粘性返回条、4 语义 Tab、分文件着色 Diff、GFM 表格、Workers/Workspaces 抽屉、盲审遮罩、`.ov-case-occupancy`、浅/深双主题）
- [x] 使用内置 `browser` 实机打开预览并修复 4 处细节（条件子节点过滤、窄栏 Tab 排版、返回按钮防换行、暗色滚动条 `color-scheme`），零控制台错误复验通过
- [x] 用户审阅原型并拍板确认按该视觉与交互基线推进实施

### Wave 1 · 拆超长文件 + React 19 工程底座、安全门禁与测试分层
- [x] **Batch 1A（纯 `.ts` 拆分与不可变快照，零行为回归）**：
  - 拆分 `packages/ui/src/controller.ts`（780 行）、`packages/ui/src/primitives.ts`（742 行）、`packages/ui/src/state-store.ts`（724 行，补充缓存不可变视图快照出口）与 `tests/architecture/layers.test.ts`（756 行，抽离公共 TS AST 辅助模块）
  - 通过单盲审、全量测试与构建后原子提交
- [x] **Batch 1B（React 19 底座、构建/安全门禁、`NOTICE`、`ui:preview` 适配与测试分层）**：
  - 为 `@ovsr/ui` 引入最小 React 19 依赖（`react`、`react-dom`、`@types/react`、`@types/react-dom`），更新 `packages/ui/tsconfig.json`（`jsx: "react-jsx"`、`src/**/*.tsx`、保持 `types: []`）
  - 更新 `scripts/build.ts` 与 `scripts/ui-preview.ts` 显式固定 `process.env.NODE_ENV = "production"` 与 automatic JSX
  - 升级 `scripts/build-guards.ts`、`tests/architecture/layers.test.ts`、`tests/architecture/test-hygiene.test.ts`、`tests/architecture/spec-guard.test.ts`、`tests/system/gate0-bundle-smoke.test.ts`、`tests/system/gate5-bundle-11files.test.ts`
  - 基于 `esbuild` `metafile` 实测更新 `NOTICE`
  - 建立 React 19 最小挂载骨架（`packages/ui/src/boot.ts` → `packages/ui/src/index.ts#mountBoard` → 拟新增 `packages/ui/src/BoardApp.tsx`）与 Node 22 `.ts`/`.tsx` 测试分层
  - 通过单盲审、`typecheck`、`version:check`、`test:portable`、`test:all`、`build`、`ui:preview`（`dist/board.html <= 900 KiB`）后原子提交

### Wave 2 · 后端最小只读扩展 + 缺陷修复 + 双形态 React 看板 MVP（P0）
- [x] **Batch 2A（后端最小只读补齐 + 协议 Diff 解析下沉 + 缺陷修复）**：
  - `packages/protocol/src/ui.ts`、`packages/store/src/board-queries.ts`、`packages/sidecar/src/board-service.ts` 向后兼容补齐 `overseer_board_list` 全局计数（`activeRunCount`、`activeCaseCount`、`waitingCaseCount`、`unresolvedUnknownCount` 严格 `status='unknown' AND released_at IS NULL`）与独立于 `scope` 的 `hasConversationContext`
  - 修复 `packages/sidecar/src/workers.ts` 省略空 `workerWarnings` 导致前端旧告警残留的 bug
  - 将纯字符串 Git Diff 路径解析子集下沉至 `@ovsr/protocol/ui`（零 `Buffer` / 零 `node:*`），驱动侧复用
  - 通过单盲审与全量离线测试后原子提交
- [ ] **Batch 2B（双形态 React 19 看板 MVP + 全量 UI 测试迁移 + `ui:preview` 升级与实测）**：
  - 并发 `tools/call <= 4` 保守调度；P0 保持 `loadCaseDetail` 全拉避免同段盲审解封卡死
  - 顶部 KPI 状态脉冲条（红灯占位点击仅在已加载范围定位并显式标注「已加载范围」）+ 项目（`projectId`）/驱动/状态筛选 + Workers & Workspaces 可折叠抽屉（Workspace 按 `projectPath` 过滤）
  - `global` `>= 920px` `38%/62%` 双栏主从 + `aux_pane` `< 920px` 推入式 Drill-down 详情（粘性返回栏附 `待决 N / ⚠ 占位 M` 防失明徽章、保留滚动与焦点、移除死 `fullscreen` 按钮与旧原地内联补丁）
  - Case/Run 4 语义 Tab、`.ov-case-waiting` 4 类出点、`.ov-case-occupancy` 独立红框、分文件可折叠着色 Diff Viewer、GFM 表格与代码复制、授权 `toggle-aux-pane(fileView)` + `toFileUri`
  - 全量迁移 6 份 `tests/unit/ui/*.test.ts` 与 `tests/integration/gate5-board-ui-and-projection.test.ts`；同步丰富 `scripts/ui-preview.ts` 并在内置浏览器实测 `dev-temp/board-preview.html`
  - 通过单盲审、全量测试与构建后原子提交

### Wave 3 · 审阅深化、宿主上下文联动与轮询减负（P1）
- [ ] Case 协作时间线升级：按 `segment`/轮次分组、默认折叠 `control` 帖、结构化渲染 `parsedAction`/`outcome`/`actionError` 与可见 `ask_human.options`、成员席位角色卡
- [ ] 宿主上下文联动（**永久禁用 `sendMessage`**）：`aux_pane` 显式预览后的 `updateModelContext` 挂载胶囊与一键复制（`global` 纯复制；盲审隐藏项零注入、零 `HOST_ONLY_TOOL_NAMES`、`release` 仅停稳核查提示；`aux_pane` 默认 `scope: 'all'`，仅 `hasConversationContext === false` 禁用「当前对话」）
- [ ] 实测 3s 轮询成本后按实证落地减负：可选只读 `includeCatalog?: boolean`、无活跃任务 3s→10s 退避、盲审同段公开安全回退全拉的 `afterPostId` 增量续拉
- [ ] 通过单盲审、全量测试与 `ui:preview` 验证后原子提交

### Wave 4 · 模板可观测性打磨、全量验包与 Tier 2 收尾（P2 & Closure）
- [ ] 补齐模板微图（`review_loop` 阶段轨、`salon` 席位矩阵、`blockingBlind` 齐卷三态进度条）、`toolEvents` 归类折叠轨迹与 `agy-acp` `result.usageSummary` 单行只读摘要（保留 `acp_wire_partial`）
- [ ] 全量发布门禁验证：`pnpm run typecheck`、`pnpm run version:check`、`pnpm run test:all`、`pnpm run build`、`pnpm run release`（核验 11 文件白名单、`dist/board.html <= 900 KiB`、ZIP `<= 600 KiB`、零路径泄漏、双入口 AST 零 `node_modules`）
- [ ] 停止 Wave 0 原型预览服务并废弃 `dev-temp/ui-prototypes/ui-react-overhaul.html`；将最终架构决策与活跃待偿债务回写 `docs/specs/runtime-packaging.md`、`docs/specs/case-protocol.md`、`AGENTS.md`、`README.md`、`README.zh-CN.md`
- [ ] 经独立收尾提交 `git rm docs/plan-ui-react.md docs/plan-ui-react-notes.md`（commit body 简记 3–5 行交付结论、关键偏离与迁出项）

---

## 验收标准

### 自动验证（必过）
- `pnpm run typecheck`（protocol / node / browser ui 三层零错误）
- `pnpm run version:check`（10 文件版本同步）
- `pnpm run test:spec`（活体 Spec 索引、Plan/Notes 与路径链接全绿）
- `pnpm run test:portable`（跨平台纯逻辑单测全绿）
- `pnpm run test:all`（architecture + unit + integration + system 全绿）
- `pnpm run build` & `pnpm run ui:preview` & `pnpm run release`（`dist/board.html <= 900 KiB`、release ZIP `<= 600 KiB`、11 文件白名单、零路径泄漏、自有源码零 HTML 注入、服务端零 `node_modules`）

### 人工确认（单列）
- [x] **Wave 0 看样确认**：`dev-temp/ui-prototypes/ui-react-overhaul.html` 宽窄双形态、4 Tab、着色 Diff、抽屉与明暗双主题已确认通过
- [ ] **Wave 2 离线正式预览确认**：通过 `pnpm run ui:preview` 生成 `dev-temp/board-preview.html` 实机浏览器复验全场景、无划词丢失、盲审零泄漏与 `.ov-case-occupancy`
- [ ] **Wave 3 Antigravity Desktop 实机联调**：隔离 `next` profile 实机核验 `global`/`aux_pane`、`toggle-aux-pane(fileView)` 与 `updateModelContext` 胶囊行为
- [ ] **Wave 4 结案放行**：确认回归、发行验包与活体 Spec 回写后批准收尾合并
