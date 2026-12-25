# plan-ui-ux-polish — OVSR 看板宿主主题全联动、分页剩余计数与根会话泳道升级

> 状态：施工中

## 目标与非目标

### 背景与实机探针事实（2026-12-25 已核实）

1. **宿主主题下发完整，断点位于 UI 消费侧**：实机切换 Solarized Light（`#FAF4E5` / 主色 `#CB4B16`）、Default Dark（`#050507` / 主色 `#2F71E3`）、Catppuccin Latte（`#EAECF0` / 主色 `#8839EF`）3 套主题，确认 Antigravity Desktop 每次在 `hostContext.styles.variables` 中完整下发 32 项标准语义变量与 `--font-sans`，同模式切换预设时 `onhostcontextchanged` 增量仅含 `styles` 不含 `theme`，且 `prefers-color-scheme` 同步翻转。当前界面未跟随宿主主题的根因是 `board.css` 硬编码了主按钮蓝（`#2563eb`）、中性/禁用/Diff/脉冲色，混用了品牌主色 `--color-ring-primary` 与信息蓝 `--color-text-info`/`--color-background-info`，且 `applyHostThemeAndStyles` 切换主题时未差量清理旧变量与旧字体样式。
2. **实机发现 MCP 会话标识提取断链**：实机 `tools/call` 的 `_meta` 传递 `antigravity.google/conversation_id`（而非裸 `conversationId`），而 `packages/mcp/src/entry.ts` 仅读取 `meta['conversationId']`，且 `open_board`/`board_list` 未向 UI 回传当前 `conversationId`，导致实机下「当前对话」筛选与「本会话高亮置顶」无法生效。
3. **AGY 对话标题边界与 OVSR 内部标题/状态策略**：实测 Antigravity Desktop 不会向 MCP Server 进程注入 `ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN`，`_meta` 亦仅传会话 ID 不含对话标题。严守不读取宿主私有库/未公开文件的红线，由 OVSR 自行派生泳道内部标题与当前工作状态（绕开 AGY 限制）：优先取该会话最新活跃/最新非盲审 Case 标题（或非盲审 Run 的 `caseTitle`）作为 OVSR 内部标题，并在泳道头直接呈现当前工作状态摘要（如运行中/待决策/未停稳计数）与 8 位短 ID 标签；缺失非盲审标题时回退 `本会话 · <8位>` / `OVSR · <8位>`，缺会话 ID 显示 `其他记录`。

### 目标

- **Wave 1 · Antigravity 宿主主题全联动与多色板看样**：
  - 升级 `packages/ui/src/host-bridge.ts#applyHostThemeAndStyles`：追踪已应用的宿主 `--*` 变量，切换主题时差量 `removeProperty` 清除过期变量与过期 `#ovsr-host-fonts`；同模式切换仅下发 `styles` 时保留 `data-theme`，缺失 `theme` 时按 `--color-background-primary` 亮度兜底推断；基于 `--color-ring-primary` 计算保证 WCAG AA（`>= 4.5:1`）对比度的 `--ov-accent-on-solid`。
  - 升级 `packages/ui/src/board.css`：彻底去除硬编码主色/白字/中性/禁用/Diff/脉冲色，区分主题品牌强调色（`--color-ring-primary` + 派生淡底/高对比前景）与语义信息蓝（`--color-text-info`/`--color-background-info`），接入 `--color-background-{tertiary,disabled,inverse}`、`--color-text-{disabled,inverse}`、柔化 `--color-border-{info,success,warning,danger}` 与 `@media (prefers-color-scheme: dark)` 握手前防闪白。
  - 升级 `scripts/ui-preview.ts`：内置实机采样对齐的多套 Antigravity 主题色板切换（默认深色、Solarized 浅色、Catppuccin Latte、自定义浅主色）与对应场景，用于先看样确认。
- **Wave 2 · 会话透传修复、分页剩余数、活跃全展置顶与历史根会话泳道 + Run 归属跳转**：
  - 修复 `packages/mcp/src/entry.ts` 从 `_meta` 按 v4 优先级提取 `antigravity.google/root_conversation_id` → `antigravity.google/conversation_id` → `antigravity.google/parent_conversation_id`（兼容 `conversationId`），并在 `packages/sidecar/src/board-service.ts` 的 `handleOpenBoard` 与 `handleBoardList` 回传只读 `conversationId`（维持 `board_list` 不下发 `instanceId` 契约）。
  - 在 `packages/store/src/board-queries.ts`、`packages/sidecar/src/board-service.ts`、`packages/protocol/src/ui.ts` 增补与分页同筛选口径（含 `scope`/`project`/`adapter`/`threadId` 盲审与临时轮排除/`status`）的只读 `totalRunCount` / `totalCaseCount`；底部分页按钮展示剩余运行/协作条数与已加载数（旧后端省略时平滑回退）。
  - 在 `packages/store/src/board-queries.ts`、`packages/store/src/board-projection.ts` 与 `packages/protocol/src/ui.ts` 复用现有 `JOIN cases c` 为 `BoardRunProjection` 增补 `caseTemplate` 与非盲审 `caseTitle`（盲审隐藏 Run Step 1 白名单强制 `caseTitle: null`，零内容泄漏）。
  - 在 `packages/ui/src/state-model.ts`、`packages/ui/src/state-merge.ts`、`packages/ui/src/state-snapshot.ts`、`packages/ui/src/controller.ts`、`packages/ui/src/components/MasterList.tsx` 实现：
    - **活跃区**：全部活跃 OVSR 项完整展开，按根会话分组并将**当前会话（`本会话`）高亮置顶**，泳道头展示 OVSR 内部标题（优先该会话最新活跃非盲审 Case 标题）+ 实时工作状态摘要（运行中 / 待决策 / 未停稳）+ 8 位短 ID 标签；
    - **历史区**：按 `conversationId` 拆分为可折叠根会话泳道（`本会话` 置顶高亮 → 其他非空根会话按最新更新时间倒序 → `其他记录` 置底；默认策略：单泳道 / `本会话` / 最近 1 个历史 `OVSR` 泳道默认展开近期 5 条，其余历史泳道与 `其他记录` 默认折叠，选中项所在泳道自动保持展开；每泳道支持点击泳道头折叠/展开及泳道底展开其余/收起至近 5 条；泳道头展示 OVSR 内部标题与终态计数，无非盲审标题回退 `本会话 · <8位>` / `OVSR · <8位>`）；
    - **Run 列表卡**：展示所属 Case 模板徽章、非盲审标题（盲审隐藏 Run 严禁显示标题）、轮段 `sN` 标识及阻止冒泡的直达跳转按钮（调用 `controller.selectCase(run.caseId)`）。

### 非目标

- 不读取 Antigravity 私有 SQLite、`~/.gemini/config/config.json` 或未公开内部目录以获取 AGY 对话标题；
- 不新增 MCP 工具、不改动 10 工具 / UI 4 工具白名单、不引入 `sendMessage`、不修改现役 `agy-overseer` 插件与数据库；
- 保持 `@ovsr/ui` 纯 `.ts` 导出面洁净（无副作用、满足既有单测与 AST 守卫）、单文件 `<= 800` 行、`dist/board.html` 发行压缩体积 `<= 900 KiB`。

## 分波清单

- [x] **Wave 0 · 审批与探针实证**：已完成实机探针采样、批准本 Plan 切为「施工中」并建立配对 `docs/plan-ui-ux-polish-notes.md`。
- [x] **Wave 1 · Antigravity 宿主主题全联动**：经 OVSR `heavy-worker` 实现 `host-bridge.ts`、`board.css`、`board-lifecycle.ts`、`ui-preview.ts` 与对应单测/集成回归，随后派 `gpt-expert` 独立只读盲审并闭环整改（含 42% 混色与无过渡闪屏微调，浏览器 5 主题实测通过）。
- [x] **Wave 2 · 会话透传、分页剩余计数、根会话泳道与 Run 归属跳转**：经 OVSR `heavy-worker` 实现 `protocol`/`mcp`/`store`/`sidecar`/`ui` 跨层改造与全套单测/集成/预览更新，随后派 `gpt-expert` 独立只读盲审两轮并闭环整改全部 P1/P2（含会话丢失时前后端 `scope` 同步降级与游标一致、运行视图活跃泳道头未停稳计数去重），经内置浏览器宽/窄屏与 3 套主题实测通过。
- [x] **Wave 3 · 活体 Spec 回写、全量离线验证与收尾**：已同步更新 `docs/specs/case-protocol.md`、`docs/specs/runtime-packaging.md` 并清除 `docs/inbox.md` 对应两条已完工待办；通过全量离线验证与发行验包后执行独立收尾提交 `git rm` 关闭 Plan/Notes。

## 验收标准

### 自动验证

- `pnpm run typecheck`、`pnpm run version:check`、`pnpm run test:spec`、`pnpm run test:portable`、`pnpm test`、`pnpm run test:all` 全绿；
- `pnpm run build` 与 `pnpm run release` 通过（11 文件静态包、`dist/board.html <= 900 KiB`、零 `node:*` / 危险 DOM API / 主持工具令牌泄漏）；
- `pnpm run ui:preview` 正常生成 `dev-temp/board-preview.html`，覆盖 Default Dark / Solarized Light / Catppuccin Latte / 浅色自定义主色与多会话活跃/历史泳道、分页剩余条数、Run 归属跳转与盲审零标题泄漏场景；
- 新增与回归测试覆盖：主题切换旧变量/字体清理、同模式增量保留 `data-theme`、浅色自定义主色对比度 `>= 4.5:1`、`_meta["antigravity.google/conversation_id"]` 提取、`board_list` 同筛选口径 `totalRunCount`/`totalCaseCount`（含 `status`/`projectPath`/`threadId` 盲审与临时轮排除）、盲审 Run 零 `caseTitle` 泄漏、活跃区全展+本会话高亮置顶、历史泳道折叠/展开/选中保活与 Run 卡直达 Case。

### 人工确认

- 评审批准本 Plan 后开工；
- 在浏览器 / `dev-temp/board-preview.html` 看样确认多主题视觉观感、活跃/历史泳道层级、分页剩余文案与 Run 归属跳转交互；
- 完工后在隔离 `next` profile 下于 Antigravity Desktop 实机确认自定义主题切换与本会话置顶高亮表现。
