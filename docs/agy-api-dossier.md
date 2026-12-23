# Antigravity (AGY) Desktop 宿主能力核实档案

> **非公开宿主端点边界说明**：下文提及的 `exa.language_server_pb.LanguageServerService/{RefreshMcpServers,GetAllPlugins}` 与 `x-codeium-csrf-token` 仅属仓内维护脚本（`scripts/live.mjs`、`scripts/lib/ls-and-mcp.mjs`）调用的**非公开本地宿主端点**，**发行包（`dist/agy-overseer/`）运行期零依赖**，且接口语义可能随 Antigravity Desktop 升级而变化。

> **历史证据采集基线声明**：本文实机观测记录以 **`v4.2.0`**（`Case + Workspace + Run + Post` 四表三态、`overseer-v4.sqlite` `SCHEMA_VERSION = 5`、`IPC_MAJOR = 4`、11 文件纯静态单层包）为证据采集基线（后续 v4.3+ 新增的 AGY 跨进程 `session/resume` 实测已同步补录，其余现行工程契约以 [docs/impl-contract.md](./impl-contract.md) 为准）。本文严格区分「已实机验证」与「尚未实机验证」边界，不以手册推断替代实机观测。

---

## 1. AGY Plugin 打包、生命周期与默认禁用避坑

- **目录位置**：`~/.gemini/config/plugins/<dir>/`（Windows：`%USERPROFILE%\.gemini\config\plugins\<dir>\`），发现即生效。
- **支持组件**：`plugin.json`、`mcp_config.json`（Stdio 或 Streamable HTTP，不支持旧 HTTP+SSE）、`hooks.json`、`rules/AGENTS.md`、`skills/<skill>/SKILL.md`（含随包 `skills/overseer/workers-config.md`）、`dist/board.html`（MCP App 单文件 HTML）。
- **内置路径变量**：`mcp_config.json` 支持 `${PLUGIN_ROOT}` 与 `${PLUGIN_DATA}`（Windows 实证：Desktop App MCP Server 与同插件进程共享 `.../antigravity/plugin_data/agy-overseer`）。
- **维护脚本用热重载 RPC（发行包零依赖）**：仓内维护脚本调用 `POST http://$ANTIGRAVITY_LS_ADDRESS/exa.language_server_pb.LanguageServerService/RefreshMcpServers`（请求体 `{"serverName":"<plugin>_<server>"}`）与 `GetAllPlugins`，携带 `x-codeium-csrf-token`，用于开发期刷新单个 MCP Server 与核验已加载插件；发行包运行期不依赖这些端点。
- **默认禁用触发条件（单入口静态包关键结论）**：
  - 若 `plugin.json` 声明 `"disabled": true`、MCP 含 secret/template `variables`、或存在带额外参数/权限声明的 **`sidecars/<id>/sidecar.json`**，插件在启动后可能默认处于禁用态并要求用户手动启用。
  - **静态包方案（自 v4.2.0 起，11 文件静态包）**：已彻底移除 `plugin/sidecars/daemon/` 与 `disabled` 字段，交付纯 JS/HTML 单入口 11 文件静态包（含 `skills/overseer/workers-config.md`；`mcp_config.json` 仅指向 `runtime/run-mcp.mjs`），由 MCP 按需单飞懒拉起 `runtime/run-sidecar.mjs`。
- **代理定义结论**：已撤除插件内自定义 `agents/` 与 `subagents/`，日常协调统一回归 **Antigravity Desktop 默认根会话**（`rules/AGENTS.md` 常驻生效，`skills/overseer/SKILL.md` 按需加载）。

---

## 2. MCP Apps（SEP-1865 + Antigravity 扩展）

- `ui://` 资源（`text/html;profile=mcp-app`，单文件 HTML 上限 10 MiB）支持三种入口：对话内嵌 `inline`、右侧边栏 `aux_pane`、左侧全局整页 `global`（无打开聊天窗时亦可访问）。
- Entrypoint 启动时宿主以空参数 `{}` 调用对应工具；单步轨迹 `CallToolResult` 上限 1 MiB（大产物走 `app`-only 工具按需拉取）。
- **协议级可见性隔离（`_meta.ui.visibility`）**：
  - `["model"]`：仅模型可见（`overseer_dispatch` / `overseer_case` / `overseer_query` / `overseer_wait` / `overseer_submit_wait`）；
  - `["app"]`：仅看板 UI 通过 `app.callServerTool()` 调用（`overseer_board_list` / `overseer_board_detail` / `overseer_open_scene`）；
  - `["model", "app"]`：共用（`overseer_open_board` / `overseer_stop`）。
- **交互与持久化边界**：
  - `app.sendMessage()` / `app.updateModelContext()` / `com.google.antigravity/toggle-aux-pane` 仅 `inline` / `aux_pane` 可用，`global` 视图无；
  - `app.openLink()` 仅限 `http`/`https`，本地路径或 `codex://threads/<id>` 须经 `app`-only 服务端工具打开；
  - 不发送 `ui/resource-teardown`；iframe 独立 origin 无持久化 `localStorage`/`IndexedDB`；默认 CSP 阻断 `fetch`/WS，数据走 `tools/call`。

---

## 3. MCP 后台工具与超时透传（v4.2.0 证据基线）

- **已实机验证**：
  - `plugin/mcp_config.json` Server 顶层 `timeoutSeconds: 660` 实测原生透传（突破默认 180s）；
  - `tools.<name>.background: "always"`（`overseer_wait`、`overseer_submit_wait`）均后台直传结果至对话上下文，同服并发无阻塞，`manage_task(kill)` 可快速下发 `notifications/cancelled`；
  - **Eager 绑定热重载陷阱**：会话中途刷新 MCP 后，旧绑定的 Eager 包装器会持已关闭连接句柄；因此双等待工具统一保持 **lazy**。
- **`tools/list` 全量暴露**：首启、重连与 Sidecar 离线时恒返回全部 10 个工具（`overseer_case` 已替代旧 `overseer_salon`），依赖 `_meta.ui.visibility` 实现模型/看板分工。

---

## 4. 实机验证状态矩阵（v4.2.0 证据基线 + 增量实测）

| 核验项 | 状态 | 结论 / 边界说明 |
|---|---|---|
| **Gate 1：无头执行与进程树停稳** | **Windows 已实机验证 + 自动化覆盖** | `agy acp` 精确选模、`thought_level`、多模态图片与 `session/cancel` 已在 Windows 实机验证（本文不保留本机指纹或历史调试报告引用）；省略策略透传、纯 Node + `taskkill /T /F` 8s 四阶段停稳与 `end_turn` 锁存已由单元/集成测试与实机闭环覆盖。 |
| **Gate 2：Desktop `_meta` 与 `roots/list`** | **Windows 已实机运行** | MCP Server 实现双向 JSON-RPC `roots/list`（500ms 超时、单根回退、`roots/list_changed` 失效、未知 `_meta` 静默忽略），已随 v4.0–v4.2.0 在 Windows Desktop 实机运行；仍不猜测读取 `_meta` 未知字段。 |
| **Gate 3：刷新 MCP 时 `detached` Sidecar 保活** | **Windows 已实机验证** | 已移除 `sidecars/daemon/` 改为 MCP 按需单飞懒拉起 `detached` Sidecar；`scripts/live.mjs reload-dev` 刷新 MCP 与空闲 5 分钟自动退出已在 Windows Desktop v4.0–v4.2.0 实机运行验收。 |
| **Gate 4：跨代接管与同代整目录替换** | **跨代自动化已测；同代 Windows 已实机验证** | `ipcMajor: 4` 对旧代 v3（`ipcMajor: 3`）的免 Bearer 探测、`awaitingSalons` 忙态/缺失保守 `BUSY` 门禁及空闲 202 接管已在 `tests/integration/ipc/mcp-ipc.test.mjs` 验证；对旧代 v2.6（`v: 1`）的忙态 `BUSY` 门禁、迟放锁有界接管与复活保护已在 `tests/integration/ipc/client-rotation.test.mjs` 验证；v4.0 独立切库与 v4.1 → v4.2 整目录替换已在 Windows 实机运行确认。 |
| **Hermes ACP Worker（`hermes-acp`）** | **Windows 已实机与全链路验证** | 默认继承用户 Hermes home 并注入 `HERMES_IGNORE_RULES=1` / `HERMES_ACCEPT_HOOKS=1` 会话级隔离与逻辑 `memoryKey` 互斥（仅显式传 `hermesHome` 时覆写 `HERMES_HOME`）；完成唯一 `provider:model` 后缀匹配、写 `workspace_session` / 只读 `ask` 审批对齐、轮内 `peer-mcp` 与 `Hermes ↔ AGY ↔ Codex` 三驱动互操作。 |
| **ACP 轮内单工具 `peer-mcp`** | **Windows 已实机验证** | `agy-acp` 与 `hermes-acp` 经 `runtime/run-mcp.mjs --mode=peer` 暴露单工具 `ask_peer` 已在 Windows 实机闭环；`codex-gpt` 按声明静默回落回合末 `ovsr-action`。 |
| **AGY ACP 跨进程 `session/resume` 与 Wire `usage`** | **Windows 已实机验证（`Antigravity ACP Server v1.6.1`）** | 同 `--gemini-dir` 跨子进程 `session/new → session/close → session/resume` 可真实恢复历史并命中 90%+ 首步前缀缓存（`session/resume` 会复位 `model`/`mode` 默认值，须保留 `session/set_config_option` 重锁且零缓存惩罚）；`ovsr-peer` 跨进程参数轮换、`[] → [ovsr-peer]` 热增挂与撤挂均已实机通过；`session/prompt` 返回值与 `usage_update` 原生携带本轮增量 `usage`（含 `thoughtTokens`、`cachedReadTokens` 与上下文 `used/size`）；`hermes-acp` 跨进程 `session/resume` 尚未实机验证。 |
| **Hermes 无头主持端** | **尚未实机验证** | Hermes 仅作为 Worker 驱动（`hermes-acp`）完成 Windows 实机验证；借 `tools.include` 复用 5 核心工具作为无头主持端尚未实机验证。 |
| **跨平台（macOS / Linux）** | **尚未实机验证** | 首发仅正式支持 Windows Antigravity Desktop App；非 Windows 平台尚未实机运行，代码仅保留词法/进程分支。 |
| **CLI 宿主** | **明确不支持 UI 看板入口** | CLI 不具备 MCP Apps UI 入口能力；完整协作看板仅面向 Antigravity Desktop App。 |

---

## 5. 已核实运行时边界（保留备查）

1. **Worker 防递归隔离**：`agy acp` 若未隔离 `--gemini-dir` 仍会发现全局插件，因此继续保留 `--gemini-dir <isolated-dir>` + `--process-per-session --include-default-customizations=false --disable-telemetry` + `mcpServers: []`，并配合非空 `AGY_OVERSEER_WORKER_ROLE` 防递归（空串/纯空白放行）；`--mode=peer` 仅暴露单工具 `ask_peer`。
2. **Codex `app-server` 通信**：`codex app-server --listen stdio://` 支持 `thread/start`（含 `ephemeral: true`）、`thread/resume`、`thread/read`、`thread/archive`；服务端切换模型时会回传实际模型，OVSR 如实记录 `model_rerouted` 而不硬阻断。
3. **URL 读取组件**：自定义 Agent `tools:` 中 `read_url`/`fetch_url` 不可用，`read_url_content` 不会被实际暴露给模型（仅供历史参考）。
4. **Windows 目录与长短名**：已实证外层容器可能存在 NTFS Junction 或 MS-DOS 8.3 短路径；OVSR 已取消 `realpath !== norm` 与重解析点硬拒，并在 `signals.mjs` / `wait-hub.mjs` 对已存在目录先取 `realpath` 保证唤醒可靠。
