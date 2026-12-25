# plan-ui-ux-polish-notes — 施工期记录与清算口

## 待跟进

<!-- 施工期非阻塞审查意见唯一清算口；完工收口前须逐项清零或转入债务记录 -->

## 偏离与调整

- 经实机探针验证 Antigravity MCP Server 不注入 `ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN` 且 `_meta` 仅传 `antigravity.google/conversation_id`；用户已拍板由 OVSR 自行派生内部会话标题与当前工作状态摘要（优先该会话最新活跃/最新非盲审 Case 标题 + 状态计数 + 8 位短 ID），绕开宿主限制且不触碰宿主私有库。

## 债务记录

<!-- 格式：文件路径#符号 + 偿还条件 -->

## 意外发现

- **实机 `_meta` 键名断链**：Antigravity Desktop 实际在 `tools/call` 的 `_meta` 中传递 `antigravity.google/conversation_id`（v4 同时兼容 `root_conversation_id` / `parent_conversation_id`），而 `packages/mcp/src/entry.ts` 仅读取了裸 `meta['conversationId']`，且 `packages/sidecar/src/board-service.ts` 未在 `open_board`/`board_list` 中向 UI 回传 `conversationId`。纳入 Wave 2 一并根治。
- **实机主题语义分层**：Antigravity Desktop 完整下发 32 项 `hostContext.styles.variables`；主题品牌主色承载于 `--color-ring-primary`（如 Solarized `#CB4B16`、Catppuccin Latte `#8839EF`、Default Dark `#2F71E3`），而 `--color-text-info`/`--color-background-info` 保持语义信息蓝；同模式切换预设时增量 `rawDelta` 仅含 `styles` 不含 `theme`；`--color-border-{info,danger,success,warning}` 为 100% 不透明饱和色。

## 阻塞根因

<!-- 如遇阻塞，记录根因与解除方案 -->
