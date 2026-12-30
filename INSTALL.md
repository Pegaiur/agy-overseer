# AGY Overseer 安装、升级与回退指南

本文面向 **最终用户**，覆盖 **AGY Overseer（OVSR）v6.0.0** 的环境要求、首次安装、**`v4.4.x → v5.0.0` 升级与回退红线**、卸载与常见问题排查。

> - 官方仓库：[github.com/Pegaiur/agy-overseer](https://github.com/Pegaiur/agy-overseer)
> - 发行页面：[GitHub Releases](https://github.com/Pegaiur/agy-overseer/releases/latest)
> - 下方 `<version>` 代表你下载的发行包版本号（如 `6.0.0`）。

## 1. 环境要求与目录位置

- **终端用户必需环境**：Windows + **Antigravity Desktop App** + **Node.js `>= 22.13.0`**（纯静态 13 文件发行包，无需执行 `npm install` 或任何额外安装脚本；已在 Node.js `22.22.x` 完成实测）。
  - *注：源码开发与 CI 需 Node.js `>= 22.18.0`，详见 [CONTRIBUTING.md](./CONTRIBUTING.md)。*
- **可选能力**：
  - **Codex**：安装并登录 `codex` CLI 后即可启用内置 `gpt-expert`；未安装时可纯 AGY 运行。
  - **Hermes Agent**：安装 `hermes` CLI 后，按 [Worker 配置手册](./plugin/skills/overseer/workers-config.md) 配置槽位或自定义预设即可启用 Hermes Worker（作为无头主持端尚未实机验证）。
  - **Git worktree 隔离**：需要本机 `PATH` 中可用 `git`。
- **平台支持**：当前仅在 **Windows + Antigravity Desktop** 完成全链路实机验证；**macOS / Linux 尚未实机验证**。

安装与运行会涉及三个目录，先记住位置即可：

- **插件目录**：`%USERPROFILE%\.gemini\config\plugins\agy-overseer`（直接包含 `plugin.json`）
- **数据目录（`PLUGIN_DATA`）**：`%USERPROFILE%\.gemini\antigravity\plugin_data\agy-overseer`（保存账本 `overseer-v4.sqlite`、产物 `runs-v4/` 与自定义 `workers.json`）
- **临时工作树目录**：`%TEMP%\agy-overseer-worktrees`（独立于数据目录，**不包含**在数据目录备份内）

---

## 2. 首次安装

1. 前往 [GitHub Releases](https://github.com/Pegaiur/agy-overseer/releases/latest)，将以下两个文件下载到同一目录（例如 `Downloads`）：
   - `agy-overseer-v<version>-win-local.zip`
   - `agy-overseer-v<version>-win-local.zip.sha256`

   > **注意**：请不要下载 GitHub 自动生成的 `Source code (zip)` 或 `Source code (tar.gz)`，源码包未预构建，无法直接作为插件加载。

2. 打开 PowerShell，自动校验 SHA-256 并解压到插件父目录 `%USERPROFILE%\.gemini\config\plugins\`（将下方 `6.0.0` 替换为你实际下载的版本号）：

```powershell
$version = '6.0.0'
$zip = Join-Path $HOME "Downloads\agy-overseer-v$version-win-local.zip"
$sum = "$zip.sha256"

# 1. 校验 SHA-256
$expected = (Get-Content $sum -Raw).Trim().Split()[0].ToLower()
$actual = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
if ($actual -ne $expected) {
  throw "SHA-256 校验失败：expected=$expected actual=$actual"
}
"SHA-256 OK: $actual"

# 2. 解压至 plugins 父目录（压缩包顶层已包含 agy-overseer/）
$pluginsDir = Join-Path $env:USERPROFILE '.gemini\config\plugins'
New-Item -ItemType Directory -Force -Path $pluginsDir | Out-Null
Expand-Archive -Path $zip -DestinationPath $pluginsDir -Force

# 3. 核验直接存在 plugins\agy-overseer\plugin.json（不要多套一层目录）
$manifest = Join-Path $pluginsDir 'agy-overseer\plugin.json'
if (-not (Test-Path $manifest)) {
  throw "解压布局异常：未找到 $manifest"
}
"Installed: $manifest"
```

3. 打开或刷新 **Antigravity Desktop App** → **Installed** 页面，启用 **AGY Overseer**。
4. 在对话中输入一句安全只读自检：

   > “打开 OVSR 看板，看看哪些 Worker 可用，先不派任务。”

   看到看板正常打开且列出可用 Worker 即表示安装完成（默认 4 槽含 AGY 与 Codex，Hermes 需按需在 `workers.json` 配置后探测；首次安装时历史项目列表为空属正常）。

---

## 3. `v4.4.x → v5.0.0` 升级与回退红线

`v5.0.0` 首次启动时会对现有 `overseer-v4.sqlite`（`INTEGER` 时间戳 + `solicit`/`broadcast` 帖子类型）自动创建 `.v43-backup.sqlite` 冷备并执行原子原地迁移至 v5 规范 Schema（`TEXT` ISO 时间戳 + `question`/`gather` 帖子类型）。请严格按以下 5 步执行：

### 升级步骤（严格按序）

1. **收尾活动运行并释放未核实 `unknown`**：
   - 在旧版看板或对话中确认所有运行中/停止中的任务均已进入终态；
   - 若存在遗留未核实的 `unknown` 占位，确认对应进程已停稳后按原 `runId` 显式执行 `release` 清除占位，避免带锁跨版本切换。
2. **停用旧插件、关闭看板并确认旧 Sidecar 退出**：
   - 在 Antigravity Desktop 的 **Installed** 页面停用旧版 **AGY Overseer**，关闭已打开的看板面板；
   - 等待旧 Sidecar 退出（必要时完全退出一次 Antigravity Desktop），确保不存在活跃旧版 Sidecar（v5 启动期会检测 `sidecar-ipc.json` 与 `sidecar-lock.sqlite`，若旧实例仍在运行会 Fail-Closed 拒启）。
3. **首次启动 v5 前完整备份 `PLUGIN_DATA`（另行留存未合入临时工作树）**：
   - 复制整个 `%USERPROFILE%\.gemini\antigravity\plugin_data\agy-overseer` 到独立备份目录（如 `agy-overseer-v441-backup`）；
   - 如 `%TEMP%\agy-overseer-worktrees` 下仍有尚未合入主仓的临时工作树，请另行单独备份（工作树目录与 `PLUGIN_DATA` 物理分离，不包含在数据目录备份内）。
4. **整目录替换正式插件并执行只读自检**：
   - 删除旧的 `%USERPROFILE%\.gemini\config\plugins\agy-overseer`（**严禁删除 `PLUGIN_DATA`**，保留原账本、产物与 `workers.json`）；
   - 按第 2 节校验并解压目标 `v5.x` 发行包至 `%USERPROFILE%\.gemini\config\plugins\`，核验 `agy-overseer\plugin.json` 直接存在；
   - 在 Desktop 重新启用 **AGY Overseer**，执行只读自检：`overseer_open_board` + `overseer_query(view:"projects", includeWorkers:true)`（或直接发提示：*“打开 OVSR 看板，看看哪些 Worker 可用，先不派任务。”*），核对历史项目/案例、Worker 状态与 `workerWarnings`。
5. **回退红线（严禁只换回旧插件！）**：
   - **回退到 `v4.4.x` 必须配套还原升级前的 `PLUGIN_DATA` 完整快照**（停用 v5 插件并确认 v5 Sidecar 退出 → 删除 v5 插件目录并解压回 `v4.4.x` → 用第 3 步备份的 `PLUGIN_DATA` 快照整体还原数据目录，严禁只换回旧插件）。
   - **原因**：迁移后的 v5 数据库仍保留 `PRAGMA user_version = 5` 与 4 表表名，**仍能通过 `v4.4.1` 的基础 schema 检查**；若只换回旧插件而不还原数据快照，旧版会将 v5 迁移后的 `TEXT` 时间戳与 `question`/`gather` 数据误当作 v4 库直接读写，造成不可预期的解析错误或数据损坏。

### 环境变量迁移表（`v4.4.x → v5.0.0`）

`v5.0.0` 精简了 CLI 发现环境变量，不再保留旧别名：

| 旧版变量 / 配置（`v4.4.x`） | `v5.0.0` 对应方式 | 说明 |
| :--- | :--- | :--- |
| `AGY_EXE` | 走 Antigravity Desktop 进程 `PATH` | 移除专用覆盖变量；Windows 自动发现仅命中 `.exe`/`.cmd`/`.bat`/`.com` 白名单 |
| `GIT_EXE` | 走 Antigravity Desktop 进程 `PATH` | 移除专用覆盖变量；请确保 `git.exe` 位于系统或用户 `PATH` 中 |
| `CODEX_EXE` / 旧版 Codex TOML 路径覆盖 | 改用 **`CODEX_CLI_PATH`** | 未设时按 `PATH` → 本地 Codex Desktop / MSIX 安装位自动发现 |
| `HERMES_CLI_PATH` | **继续支持 `HERMES_CLI_PATH`** | 解析顺序：`HERMES_CLI_PATH` → `PATH` 扫描 → 常见安装目录 |
| （新增）驱动探活超时 | `workers.json` `probeTimeoutMs` 或 `OVSR_DRIVER_PROBE_TIMEOUT_MS` | 默认 `15000` ms，可配置范围 `1000`–`60000` ms；`workers.json` 热改即生效无需重启 |

### v5.x 同代升级说明

后续 `v5.x` 同代升级无需迁移账本：收尾运行中任务 → 停用插件并确认 Sidecar 退出 → 保留 `PLUGIN_DATA` 整目录替换插件 → 重新启用并做只读自检即可。

若从本地源码仓执行本机日常通道刷新（**严格不绑定发版、升版、CHANGELOG 或 Git Tag**，同版本号本地刷新同样适用），可先通过 `node scripts/release.ts` 生成并校验发行 ZIP，再运行独立脚本 `node scripts/install-release.ts`（默认干跑预览，加 `--apply` 实际执行）。涉及运行入口（`run-mcp.mjs`、`run-sidecar.mjs`、`mcp_config.json`、`plugin.json`）更新前，建议先关闭看板并在 Antigravity Desktop 停用插件、待后台退出后再切换并重新启用。

---

## 4. 卸载

先收尾运行中任务并在 Desktop **Installed** 页面停用插件，随后卸载或删除 `%USERPROFILE%\.gemini\config\plugins\agy-overseer`。

卸载不会自动删除你的数据目录（`%USERPROFILE%\.gemini\antigravity\plugin_data\agy-overseer`）或临时工作树（`%TEMP%\agy-overseer-worktrees`）；如需彻底清理，确认无留存内容后手动移除即可。

---

## 5. 常见问题

| 现象 | 处理方式 |
| :--- | :--- |
| 插件未出现在 Installed 页面或无法加载 | 确认下载的是 `agy-overseer-v<version>-win-local.zip`（非 Source code ZIP），且解压路径直接为 `plugins\agy-overseer\plugin.json`（未多套一层 `agy-overseer\` 目录）。 |
| 启动报 `NODE_UNSUPPORTED` / `SQLITE_UNAVAILABLE` | 在终端执行 `node -v`，确认系统 `PATH` 中的 Node.js 版本 `>= 22.13.0`（支持内置 `node:sqlite`）。 |
| 启动或派发报 `BUSY`（含 `legacy_sidecar_active`） | 结合当前操作、返回消息、可用的 `reason` 与冲突标识（如 `conflictingCaseIds` / `conflictingRunIds`）排查：① 旧版 v4 或当前实例启动冲突（如 `legacy_sidecar_active`，部分重复启动路径可能无 `reason`）：旧版冲突先停用旧插件并确认后台退出，当前实例重复启动则待后台就绪或重启 Antigravity Desktop 后重试；② 同检出写锁冲突：等待活跃写任务完成，或经用户明确确认后使用 `worktree` 隔离；③ 会话/记忆互斥（如 `session_busy` / `memory_busy`）：等待在途运行结束；若仅剩 `unknown` 占位，须先人工确认对应进程已停稳，再按原 `runId` 与最新 `expectedRevision` 显式执行 `release`。 |
| 替换或卸载时提示文件被占用 | 先在 Installed 页面停用插件，或完全退出 Antigravity Desktop 后重试。 |
| Codex / Hermes 显示不可用 | 确认已安装并登录对应 CLI（Codex 可通过 `CODEX_CLI_PATH` 或 `PATH` 定位；Hermes 支持 `HERMES_CLI_PATH` 或 `PATH`，且需在 `workers.json` 配置槽位或预设）。若因冷启动较慢报 `ETIMEDOUT`，可在 `workers.json` 顶层调高 `probeTimeoutMs`（或设环境变量 `OVSR_DRIVER_PROBE_TIMEOUT_MS`，上限 `60000` ms）。 |
| 修改 `workers.json` 后出现 `workerWarnings` | 参阅 [Worker 配置手册](./plugin/skills/overseer/workers-config.md) 的告警排障表；如需恢复默认 4 档，先备份再将 `PLUGIN_DATA\workers.json` 移走即可。 |
| Hermes 只读任务仍执行 `terminal` / `execute_code` / `delegate_task` | Hermes `edit_approval_policy="ask"` 仅拦文件编辑类工具，不拦一般 `terminal`/`execute_code`/`delegate_task`；需硬隔离时请在宿主配置 `platform_toolsets.acp` 并核实含插件与 MCP 的最终暴露工具清单。 |
| 报 `duplicate_action` 或 `trailing_content_after_action` | 优先排查宿主 `config.yaml` 的 `display.show_reasoning` 设置与运行时页脚是否被混入正文；实时 `agent_thought_chunk` 思考帧本身安全且不会进入正文。 |
| 显式指定 `hermesHome` 后 `session/new` 超时挂起（约 45s） | 显式 `hermesHome` 必须指向已完成初始化与认证的 Hermes 主目录，严禁指向空目录。 |
| 出现 `unknown` 且 `originalReason: "interaction_unavailable"` | 人工确认底层进程已物理停稳后，直接按原 `runId` 执行 `release`（`overseer_dispatch({ action:"release", requestId, runId })`）。 |

---

## 6. 相关文档

- 项目简介：[README.zh-CN.md](./README.zh-CN.md) · [README.md](./README.md)
- Worker 与模型配置：[workers-config.md](./plugin/skills/overseer/workers-config.md)
- 变更日志：[CHANGELOG.md](./CHANGELOG.md)
- 开发者与贡献指南：[CONTRIBUTING.md](./CONTRIBUTING.md)
