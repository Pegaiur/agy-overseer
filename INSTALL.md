# AGY Overseer 安装与升级指南

本文面向 **最终用户**，覆盖 **AGY Overseer（OVSR）v4.x** 的环境要求、首次安装、升级、卸载与常见问题排查。

> - 官方仓库：[github.com/Pegaiur/agy-overseer](https://github.com/Pegaiur/agy-overseer)
> - 发行页面：[GitHub Releases](https://github.com/Pegaiur/agy-overseer/releases/latest)
> - 下方 `<version>` 代表你下载的发行包版本号（如 `4.4.0`）。

## 1. 环境要求与目录位置

- **必需环境**：Windows + **Antigravity Desktop App** + **Node.js >= 22.13.0**（无需执行 `npm install` 或任何额外安装脚本）。
- **可选能力**：
  - **Codex**：安装并登录 `codex` CLI 后即可启用内置 `gpt-expert`；未安装时可纯 AGY 运行。
  - **Hermes Agent**：安装 `hermes` CLI 后，按 [Worker 配置手册](./plugin/skills/overseer/workers-config.md) 配置槽位或自定义预设即可启用 Hermes Worker（作为无头主持端尚未实机验证）。
  - **Git worktree 隔离**：需要本机可用 `git`。
- **平台支持**：当前已在 Windows + Antigravity Desktop 完成全链路实机验证；macOS / Linux 尚未实机验证。

安装与运行会涉及三个目录，先记住位置即可：

- **插件目录**：`%USERPROFILE%\.gemini\config\plugins\agy-overseer`（内含 `plugin.json`）
- **数据目录**：`%USERPROFILE%\.gemini\antigravity\plugin_data\agy-overseer`（保存任务记录、产物与自定义 `workers.json`）
- **临时工作树目录**：`%TEMP%\agy-overseer-worktrees`（独立于数据目录，**不包含**在数据目录备份内）

## 2. 首次安装

1. 前往 [GitHub Releases](https://github.com/Pegaiur/agy-overseer/releases/latest)，将以下两个文件下载到同一目录（例如 `Downloads`）：
   - `agy-overseer-v<version>-win-local.zip`
   - `agy-overseer-v<version>-win-local.zip.sha256`

   > **注意**：请不要下载 GitHub 自动生成的 `Source code (zip)` 或 `Source code (tar.gz)`，源码包未预构建，无法直接作为插件加载。

2. 打开 PowerShell，自动校验 SHA-256 并解压到插件父目录 `%USERPROFILE%\.gemini\config\plugins\`（将下方 `4.4.0` 替换为你实际下载的版本号）：

```powershell
$version = '4.4.0'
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
4. 在对话中输入一句只读验证：

   > “打开 Overseer 看板，列出当前工作区和可用 Worker 状态，不要派发任务。”

   看到看板正常打开且列出工作区与 Worker 状态，即表示安装完成。

## 3. 升级指南

### 3.1 v4.x 同代升级

v4.x 版本共用同一份任务账本与 `workers.json`，无需迁移数据，按以下 5 步替换插件目录即可：

1. **收尾运行中任务**：在看板确认当前没有运行中或停止中的任务。
2. **停用插件**：在 Antigravity Desktop 的 **Installed** 页面停用 **AGY Overseer**（若删除旧目录提示文件占用，重启一次 Desktop 释放句柄）。
3. **保留数据目录**：切勿删除 `%USERPROFILE%\.gemini\antigravity\plugin_data\agy-overseer`（保留历史记录与自定义 `workers.json`）。
4. **整目录替换**：先删除旧的 `%USERPROFILE%\.gemini\config\plugins\agy-overseer`，再按第 2 节校验新版 `.zip` / `.sha256` 并解压至 `%USERPROFILE%\.gemini\config\plugins\`，核验 `plugins\agy-overseer\plugin.json` 直接存在。
5. **重新启用并验证**：在 Desktop 重新启用插件（必要时重启 Desktop），确认 **Installed** 页面显示为新版本，打开看板确认历史记录与 Worker 状态正常。更新内容见 [CHANGELOG.md](./CHANGELOG.md)。

### 3.2 v3.0 / v2.6 → v4.x 跨代升级

跨代升级采用「整目录替换 + 独立新账本」方式，旧版历史数据会原样保留为只读归档，不会覆盖：

1. **结清旧版未完成任务**：确认旧版中没有运行中任务或等待你裁决的讨论。
2. **按需备份数据**：可复制备份 `%USERPROFILE%\.gemini\antigravity\plugin_data\agy-overseer`（备份时排除临时运行文件 `sidecar-ipc.json` 与 `.config-write.lock`）。如有尚未合入的临时工作树，请另行备份 `%TEMP%\agy-overseer-worktrees`。
3. **停用并替换插件目录**：停用旧插件（必要时退出再重开 Desktop 以确保旧后台退出），删除旧的 `%USERPROFILE%\.gemini\config\plugins\agy-overseer`（保留数据目录），再按第 2 节解压新版发行包。
4. **验证新版本**：重新启用插件并打开看板确认工作区和 Worker 状态正常。旧版 `workers.json` 会自动兼容；若升级过程中提示旧实例仍忙，待旧任务收尾或重启 Desktop 后重试即可。

## 4. 卸载

先收尾运行中任务并在 Desktop **Installed** 页面停用插件，随后卸载或删除 `%USERPROFILE%\.gemini\config\plugins\agy-overseer`。

卸载不会自动删除你的数据目录（`%USERPROFILE%\.gemini\antigravity\plugin_data\agy-overseer`）或临时工作树（`%TEMP%\agy-overseer-worktrees`）；如需彻底清理，确认无留存内容后手动移除即可。

## 5. 常见问题

| 现象 | 处理方式 |
|---|---|
| 插件未出现在 Installed 页面或无法加载 | 确认下载的是 `agy-overseer-v<version>-win-local.zip`（非 Source code ZIP），且解压路径直接为 `plugins\agy-overseer\plugin.json`（未多套一层 `agy-overseer\` 目录）。 |
| 启动报 Node.js 版本不兼容 | 在终端执行 `node -v`，确保版本号 `>= 22.13.0`。 |
| 替换或卸载时提示文件被占用 | 先在 Installed 页面停用插件，或完全退出 Antigravity Desktop 后重试。 |
| Codex 显示不可用 | 确认已安装并登录 `codex` CLI；未安装时可继续以纯 AGY 模式使用，安装后刷新看板即可自动识别。 |
| Hermes 未出现在 Worker 列表或显示不可用 | 确认已安装 `hermes` CLI，并参考 [Worker 配置手册](./plugin/skills/overseer/workers-config.md) 新增 Hermes 预设或改绑槽位。 |
| 修改 `workers.json` 后出现配置告警 | 参阅 [Worker 配置手册](./plugin/skills/overseer/workers-config.md) 的告警排障表；如需恢复默认 4 档，先备份再将 `%USERPROFILE%\.gemini\antigravity\plugin_data\agy-overseer\workers.json` 移走即可。 |

## 6. 相关文档

- 项目简介：[README.zh-CN.md](./README.zh-CN.md) · [README.md](./README.md)
- Worker 与模型配置：[workers-config.md](./plugin/skills/overseer/workers-config.md)
- 变更日志：[CHANGELOG.md](./CHANGELOG.md)
- 开发者与贡献指南：[CONTRIBUTING.md](./CONTRIBUTING.md)
