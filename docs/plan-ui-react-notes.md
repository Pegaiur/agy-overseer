# plan-ui-react-notes：施工过程记录

> 配对主计划：[plan-ui-react.md](plan-ui-react.md) · 完工回写活体 Spec 后随主计划一并 `git rm`

## 待跟进

<!-- 施工期非阻塞审查意见与待收口事项的唯一清算口 -->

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

<!-- 若出现停滞或连续返工，记录根因与处置方案 -->
