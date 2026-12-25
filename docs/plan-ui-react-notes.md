# plan-ui-react-notes：施工过程记录

> 配对主计划：[plan-ui-react.md](plan-ui-react.md) · 完工回写活体 Spec 后随主计划一并 `git rm`

## 待跟进

<!-- 施工期非阻塞审查意见与待收口事项的唯一清算口 -->
- ~~[Wave 2B] 收敛 `packages/ui/src/react-mount.tsx` 与 `packages/ui/src/index.ts` 中重复的宿主回调、轮询、布局与清理生命周期逻辑~~（已在 Batch 2B-1 抽离 `packages/ui/src/board-lifecycle.ts` 清算）
- ~~[Wave 2B-2] 在 UI 交互测试迁移中补齐 React 真实挂载、订阅状态更新与卸载（`root.unmount()`）交互测试覆盖（并清理旧命令式视图文件）~~（已在 Batch 2B-2 完成全量 UI 单测/Gate 5 迁移、以 `mountReactBoard` + 零依赖 DOM 适配器实现真实 `createRoot` 挂载/`useSyncExternalStore` 驱动更新/点击交互/`root.unmount()` 回归并彻底清理 4 个旧命令式视图文件与死 `fullscreen` 路径）
- ~~[Wave 4] 收拢 `scripts/build-guards.ts#evaluateStaticStringExpression` 与 `tests/support/ts-ast.ts` 同名静态字符串求值辅助，避免门禁规则双写漂移。~~（已在 Wave 4 改为由 `tests/support/ts-ast.ts` 直接导入复用 `scripts/build-guards.ts#evaluateStaticStringExpression` 清算）

## 偏离与调整

- **Wave 1 拆分为 Batch 1A / 1B 两批原子提交**：将 4 个逼近 800 行红线文件的纯 `.ts` 职责拆分（Batch 1A）与 React 19 依赖/门禁/挂载骨架（Batch 1B）解耦，确保结构重构与框架引入可独立盲审与回退。
- **Wave 2 拆分为 Batch 2A / 2B 两批原子提交**：先落地后端最小只读扩展、协议层 Diff 解析下沉与 `workers.ts` 缺陷修复（Batch 2A），再落地 React 19 双形态界面与测试迁移（Batch 2B），控制每批单盲审 diff 体量与根因边界。
- **永久取消 `sendMessage` 评估**：按用户明确指令，全周期不评估、不实现消息直发能力，所有建议动作与停稳核查仅走显式预览后的 `updateModelContext` 与复制。
- **AGY 宿主主题联动独立排入 Inbox**：用户确认按 Wave 0 原型推进本次改造，另行在 `docs/inbox.md` 登记「读 AGY 主题并跟随宿主主题走」待办（`da8affd`），避免本次改造范围膨胀。

## 债务记录

<!-- 记录施工中确认延后的技术残债（附 文件#符号 锚点与偿还条件），完工前迁入对应活体 Spec 文末 -->

## 意外发现

- **Wave 0 原型实测暴露 4 处细节**：在内置浏览器中验证 `dev-temp/ui-prototypes/ui-react-overhaul.html` 时发现条件子节点 `null` 被字符串化、420px 窄栏 Tab 溢出、返回按钮换行及暗色滚动条配色问题，均已在原型定稿前修正，Wave 2 React 样式实现须保留显式 `color-scheme: light/dark`、窄栏精简 Tab 标签及按钮 `white-space: nowrap`。
- **兄弟会话 `scripts/ui-preview.ts` 现状（`37e6551`）**：当前共 756 行（距 800 行上限余量 44 行）；Wave 1B 为其补齐 `define: { 'process.env.NODE_ENV': '"production"' }` 与 Wave 2B 丰富场景时须注意拆出纯数据场景模块（如拟新增 `scripts/ui-preview-scenarios.ts`）以守住单文件 `<= 800` 行红线。

## 阻塞根因

- **React 19 `react-dom-client.production.js` 含 `{ node: node }` 对象字面量**：原最终 HTML 字符串子串检查 `html.includes('node:')` 触发误报，已在 `scripts/build-guards.ts#assertBrowserScriptHasNoNodeBuiltins` 升级为 AST 级 `node:*` 导入/`require`/非字面量动态加载/字符串字面量检测，既放行对象属性键又拦截 ``import(`node:${m}`)``。
- **Node 中加载 `platform: 'browser'` 打包的 `react-dom/server` 会导致进程不退出**：浏览器版 `scheduler` 模块顶层创建 `new MessageChannel()` 持有活跃事件循环句柄。`tests/integration/ui-react-foundation.test.ts` 改用 `platform: 'node'` + `createRequire` banner 后 1.1s 正常退出（后续所有 Node 侧 `.tsx` SSR 集成测试均须沿用 `platform: 'node'`）。
