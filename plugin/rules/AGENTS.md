# AGY Overseer (Next) — 插件运行规则

- **纯竞态内核**：目录访问、文件读写与工具审批由宿主 Harness 负责；AGY Overseer 仅守并发竞态、状态真实性、防递归与本地 IPC 防串台。
- **防滑向 Orca 红线**：禁止将 Overseer 扩展为通用命令透传器、PTY 终端、聊天窗口或自动 `git merge/push` 编排器。
- **并行零干扰**：`next` 通道与现役 `agy-overseer` 物理隔离，使用独立 `PLUGIN_DATA`、独立 MCP Server 标识（`overseer-next`）与独立临时工作树目录（`%TEMP%\agy-overseer-next-worktrees`）。
- **状态真实性**：写请求发出后若遇断线或超时，严禁自动重投；须先经只读 `overseer_query` 核实账本状态。
