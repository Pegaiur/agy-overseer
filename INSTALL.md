# AGY Overseer 安装与升级指南

本文面向 **最终用户**，覆盖 **AGY Overseer（OVSR）v4.2** 的下载校验、首次安装、同代与跨代升级、卸载及常见问题排障。

> - 官方仓库：[github.com/Pegaiur/agy-overseer](https://github.com/Pegaiur/agy-overseer)
> - 发行页面：[GitHub Releases](https://github.com/Pegaiur/agy-overseer/releases/latest)
> - 下方 `<version>` 代表当前发行包版本号（如 `4.2.0`）。

## 1. 发行包构成与环境前提

- **发行资产**：请在 [GitHub Releases](https://github.com/Pegaiur/agy-overseer/releases/latest) 下载以下两个文件：
  - `agy-overseer-v<version>-win-local.zip`
  - `agy-overseer-v<version>-win-local.zip.sha256`
  > **重要**：请**不要**下载 GitHub 自动生成的 `Source code (zip)` 或 `Source code (tar.gz)`——源码包未构建 `dist/board.html` 与自包含运行入口，无法直接作为插件加载。
- **插件目录**：`%USERPROFILE%\.gemini\config\plugins\agy-overseer`
- **数据目录**：由 Antigravity Desktop 通过 `PLUGIN_DATA` / `--plugin-data` 注入（Windows 默认位于 `%USERPROFILE%\.gemini\antigravity\plugin_data\agy-overseer`）
  - v4.x 业务台账：`overseer-v4.sqlite`（`SCHEMA_VERSION = 5`，四表 `cases` / `workspaces` / `runs` / `posts`）与产物目录 `runs-v4/`
  - 旧版历史台账：`overseer-v2.sqlite` 与 `runs/` 原样保留离线只读归档，不常驻双引擎共存
- **临时工作树目录**：`%TEMP%\agy-overseer-worktrees`（与数据目录物理分离，**不包含**在离线数据备份内）

### 静态单层包（11 文件，零编译）

解压 `agy-overseer-v<version>-win-local.zip` 后，顶层为单层 `agy-overseer/` 目录：

```text
agy-overseer/
├── plugin.json                         # 不含 disabled 字段
├── mcp_config.json                     # 指向 runtime/run-mcp.mjs，timeoutSeconds: 660
├── rules/AGENTS.md                     # 精简协作与竞态规则（含 worktree 用户授权硬边界）
├── skills/overseer/
│   ├── SKILL.md                        # 精简操作手册
│   └── workers-config.md               # workers.json v2 配置与改绑手册
├── dist/board.html                     # esbuild 单文件 MCP App 看板
├── runtime/
│   ├── run-mcp.mjs                     # esbuild 自包含 ESM（仅依赖 node:*，支持 --mode=peer）
│   └── run-sidecar.mjs                 # esbuild 自包含 ESM（仅依赖 node:*）
├── README.md
├── LICENSE
└── NOTICE
```

### 运行前提与平台边界

- **必需**：Windows + **Antigravity Desktop App** + **Node.js >= 22.13.0**（内置免标志 `node:sqlite`）。
- **按需**：
  - ACP Worker（`worker` / `heavy-worker` / `agy-expert`）：需可用 `agy` 登录态；
  - GPT Worker（`gpt-expert`）：需可用 `codex` 登录态（缺失时纯 AGY 运行）；
  - Hermes Worker（`hermes-acp`）：需可用 `hermes` CLI（**作为 Worker 已完成 Windows 全链路实机验证**；默认继承用户 Hermes home 并注入会话级隔离变量，未安装时诚实披露 `available: false / executable_not_found`；**Hermes 作为无头主持端尚未实机验证**）；
  - `worktree` 隔离：需可用 `git`。
- **不再需要**：`npm install`、pnpm、`.NET Framework csc.exe`、`icacls.exe`、终端配置/授权步骤。
- **平台范围**：Windows Antigravity Desktop App 为当前唯一正式支持并已实机验证平台；macOS / Linux 尚未实机验证。

## 2. 首次安装

1. 前往 [GitHub Releases](https://github.com/Pegaiur/agy-overseer/releases/latest)，下载 `agy-overseer-v<version>-win-local.zip` 与同名 `.sha256` 到同一目录（例如 `Downloads`）。
2. 打开 PowerShell，校验 SHA-256 并将压缩包解压到**父目录** `%USERPROFILE%\.gemini\config\plugins\`（把下面 `4.2.0` 替换为你实际下载的版本号）：

```powershell
$version = '4.2.0'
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

3. 打开或刷新 **Antigravity Desktop App** 的 Installed 页面，启用 **AGY Overseer**。
4. 在对话中输入：*“打开 Overseer 看板并列出当前工作区与 Worker（含 Codex/Hermes 可用性）状态，不要派发任务。”*

> 无需运行任何安装脚本、权限授权命令或预登记项目。首次调用工具时，MCP 会按需懒拉起单一 Sidecar 守护进程并初始化 `overseer-v4.sqlite`。

## 3. 升级指南

### 3.1 v4.0 / v4.1 → v4.2 同代升级

v4.x 同代间共用 `overseer-v4.sqlite` 与 `workers.json`，无需切库，按以下 5 步整目录替换即可：

1. **收尾在途任务**：确认当前没有处于 `starting` / `running` / `stopping` 状态的 Run。
2. **停用插件**：在 Antigravity Desktop 的 Installed 页面停用 **AGY Overseer**（如移除旧目录时提示文件被占用，先重启一次 Desktop 释放句柄）。
3. **保留 `PLUGIN_DATA`**：确认**不要**删除 `%USERPROFILE%\.gemini\antigravity\plugin_data\agy-overseer`（其中保存历史账本与自定义 `workers.json`）。
4. **整目录替换**：先删除旧的 `%USERPROFILE%\.gemini\config\plugins\agy-overseer`，再按 §2 第 2 步校验新版 `.zip` / `.sha256` 并解压到父目录 `%USERPROFILE%\.gemini\config\plugins\`，核验直接存在 `plugins\agy-overseer\plugin.json`（先删后解可避免遗留已移除的旧文件）。
5. **刷新并确认版本**：重新启用插件并在 Desktop 刷新 MCP（或重启 Desktop），在 Desktop 的 Installed 页面核对插件版本已更新，再打开看板核验历史记录、工作区与 Worker 状态正常；版本变更详情见 [CHANGELOG.md](./CHANGELOG.md)。

### 3.2 v3.0（及 v2.6）→ v4.x 跨代升级与数据库切换

从 v3.0 / v2.6 升级到 v4.x 采用**整目录替换 + 独立数据库切版**方式，完整保留旧版历史数据：

1. **结清旧版在途任务与未决沙龙（必做）**：
   - 在切换前确认旧版 `overseer-v2.sqlite` 中无在途运行（`starting` / `running` / `stopping`）且无待决策（`awaiting_human`）沙龙；
   - 按需备份 `%USERPROFILE%\.gemini\antigravity\plugin_data\agy-overseer`（含匹配 SQLite `-wal` / `-shm`，排除 `sidecar-ipc.json` 与 `.config-write.lock`）。如有需保留的未合入临时工作树，请另行备份 `%TEMP%\agy-overseer-worktrees`。
2. **排空旧代 Sidecar**：
   - 等待旧版 v3 Sidecar 空闲自动退出，或确认无待人工沙龙后通过 `POST /v1/admin/reload` 优雅排空旧实例。
   - **安全保护**：新版 `ipcMajor: 4` 客户端识别旧代 v3（`ipcMajor: 3`）与 v2.6（`v: 1`），若旧代 `/v1/health` 存在忙态或缺失明确的 `awaitingSalons === 0` 计数，会保守返回 `BUSY` 阻止误轮换，避免切断未决沙龙。
3. **整目录替换 `<插件目录>`**：
   - 移除旧版 `%USERPROFILE%\.gemini\config\plugins\agy-overseer`（**不要**删除 `PLUGIN_DATA` 数据目录），将新版单层 `agy-overseer/` 解压到父目录 `%USERPROFILE%\.gemini\config\plugins\`；
   - **独立数据库与配置兼容**：首次启动自动创建 `overseer-v4.sqlite`（`SCHEMA_VERSION = 5`）与 `runs-v4/`；旧 `overseer-v2.sqlite` 与 `runs/` 原样保留为离线只读归档，不做破坏性迁移；已有 `workers.json`（v1）在内存中自动兼容至 v2 能力模型；旧 `host-policy.json` 与 `projects.json` 会被静默忽略。
4. **刷新并验证**：
   - 在 Desktop 刷新 MCP 或重启插件后，确认已切换为 `overseer_case`（10 工具契约），并打开看板核验工作区筛选与 Worker 状态。

## 4. 卸载与常见排障

### 卸载

先收尾在途任务并停用插件，再通过 Desktop Installed 页面或移除 `%USERPROFILE%\.gemini\config\plugins\agy-overseer`。`PLUGIN_DATA` 数据目录与 `%TEMP%\agy-overseer-worktrees` 默认保留，不会自动删除用户数据。

### 常见排障

- **插件未出现在 Installed 页面或加载失败**：确认解压后直接存在 `plugins\agy-overseer\plugin.json`（而不是 `plugins\agy-overseer\agy-overseer\plugin.json`），且下载的是 `agy-overseer-v<version>-win-local.zip` 而非 Source code ZIP。
- **Node.js 版本不兼容**：确认系统 `node -v` >= `22.13.0`（支持免标志 `node:sqlite`）。
- **删除旧插件目录提示被占用**：先在 Installed 页面停用插件或关闭 Antigravity Desktop，再重试替换。
- **Codex / Hermes 显示不可用**：未安装或未在常见路径/PATH 中检测到对应 CLI 时，看板会诚实显示 `available: false`（`codex-gpt` 缺失时纯 AGY 运行，`hermes-acp` 缺失时报告 `executable_not_found`）；安装后点击刷新或稍候重试即可自动感知。
- **自定义 Worker 配置异常**：参考 [workers-config.md](./plugin/skills/overseer/workers-config.md) 排查字段，或删除 `%USERPROFILE%\.gemini\antigravity\plugin_data\agy-overseer\workers.json` 恢复默认四档。
- **只读诊断说明**：仓库内只读脱敏体检模块位于 `src/ctl/doctor.mjs`（导出 `runDoctor`），不随发行包分发独立 CLI 脚本。

## 5. 相关文档与开发维护

- 项目总览：[README.md](./README.md) · [README.zh-CN.md](./README.zh-CN.md)
- Worker 配置与改绑：[workers-config.md](./plugin/skills/overseer/workers-config.md)
- 变更日志：[CHANGELOG.md](./CHANGELOG.md)
- 开发与贡献：仓库构建、测试与维护者实机重载命令请参见 [CONTRIBUTING.md](./CONTRIBUTING.md)。
