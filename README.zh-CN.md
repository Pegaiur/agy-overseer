[English](./README.md) | 简体中文

# AGY Overseer（OVSR）

[![Latest Release](https://img.shields.io/github/v/release/Pegaiur/agy-overseer)](https://github.com/Pegaiur/agy-overseer/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.13.0-339933.svg)](https://nodejs.org/)
[![Platform](https://img.shields.io/badge/Platform-Windows-0078D6.svg)](#支持范围)

面向 **Antigravity Desktop** 的本地多代理协作插件——让你在一个对话里同时指挥 **Antigravity、OpenAI Codex 与 Hermes Agent**，自带独立盲审返工、多模型研讨、并发防冲突保护与实时可视化看板。

---

## 它能帮你做什么

- **跨模型混编，各司其职**：在同一个任务中自由搭配 Antigravity、Codex 和 Hermes，随时按需调整角色绑定的模型与列表/推荐优先级（无需重启应用），绝不暗中降档或偷偷切换驱动。
- **真正的独立盲审与自动返工**：写代码与审代码彻底隔离。审稿人在全新会话中独立检查实际变更（覆盖直接工作区现场或独立 worktree）、交卷前互不剧透，支持按需配置「实现 → 盲审 → 返工 → 复审」自动闭环，需要拍板时给出清晰选项。
- **本地开发安全可控**：文件读写与命令审批完全保留在宿主端，不额外加套权限体系；同一工作区防并发写踩踏，绝不私自建 Git worktree，也不自动执行 `git merge` / `git push`。
- **开箱即用的实时看板**：内置单文件实况看板，随时查看任务进度、多轮时间线、报告与变更 Diff、待裁决事项，支持一键打开对应目录（并在持久会话可用时直达 Codex 线程）。

---

## 4 种常用协作模式

直接用自然语言说明目标，OVSR 会按需组织对应协作流程：

| 模式 | 适用场景 | 协作方式 |
|---|---|---|
| **单任务委派** | 独立调研或开发 | 指派单个 Worker 完成专项任务并汇报结果。 |
| **多专家会诊** | 方案对比与取舍 | 多位模型并行作答（支持盲答防从众），齐卷后统一汇总。 |
| **盲审返工闭环** | 高质量代码交付 | 作者实现 → 独立盲审检查 → 可配置自动返工复审，直到通过或交由你裁决。 |
| **多席圆桌研讨** | 复杂架构讨论 | 多席位轮流发言或先盲写再公开研讨，全员一致时收敛，达到轮次上限时暂停交由你决定。 |

---

## 3 步快速开始

**环境要求**：Windows、**Antigravity Desktop App**、**Node.js >= 22.13.0**（如需使用 Codex、Hermes 或 worktree 隔离，按需安装对应 CLI 与 `git`）。

### 第 1 步：下载发行包

前往 [Latest Release](https://github.com/Pegaiur/agy-overseer/releases/latest) 下载 **`agy-overseer-v<version>-win-local.zip`** 与同名 **`.sha256`** 文件。

> 请下载预构建的 `*-win-local.zip` 发行资产，**不要下载** GitHub 自动生成的 *Source code (zip)*。

### 第 2 步：校验并解压安装

先在 PowerShell 中校验 SHA-256（将 `<version>` 替换为实际下载版本号，例如 `4.4.1`）：

```powershell
$zip = "agy-overseer-v<version>-win-local.zip"
(Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
Get-Content "$zip.sha256"
```

确认两行输出中的 64 位 SHA-256 哈希值一致后再解压到插件目录（需要带自动失败中断的完整脚本，见 [安装与升级指南](./INSTALL.md)）：

```powershell
$pluginsDir = Join-Path $env:USERPROFILE ".gemini\config\plugins"
New-Item -ItemType Directory -Force -Path $pluginsDir | Out-Null
Expand-Archive -Path $zip -DestinationPath $pluginsDir -Force
```

确认 `%USERPROFILE%\.gemini\config\plugins\agy-overseer\plugin.json` 直接位于 `agy-overseer\` 目录下即可。

### 第 3 步：启用插件并开始对话

1. 打开 **Antigravity Desktop App** → **Installed**，启用 **AGY Overseer**。
2. 先发一句只读检查确认就绪：

   > “打开 Overseer 看板，列出当前工作区和可用 Worker 状态，不要派发任务。”

3. 接着就可以直接用自然语言协作，例如：
   - *“用 OVSR 实现这个修复，并安排独立盲审复核通过后再收尾。”*
   - *“用 OVSR 让两个不同模型在互不可见的情况下，分别评估这两种迁移方案的优劣。”*
   - *“用 OVSR 只读深挖一下这个模块的报错根因，汇总结论和待确认项。”*

详细升级、卸载说明与自定义模型/Worker 配置，请参见 [安装与升级指南](./INSTALL.md) 和 [Worker 配置手册](./plugin/skills/overseer/workers-config.md)。

---

## 支持范围

- **平台**：已在 **Windows + Antigravity Desktop** 完成全链路实机验证；**macOS / Linux** 尚未实机验证。
- **驱动兼容**：未安装 Codex 或 Hermes 时可开箱以纯 AGY 模式运行；安装 `codex` CLI 后内置 `gpt-expert` 即可使用；安装 `hermes` CLI 后，按 [Worker 配置手册](./plugin/skills/overseer/workers-config.md) 为槽位改绑或新增自定义预设即可启用 Hermes Worker（Hermes 作为独立主持端尚未实机验证）。
- **界面语言**：实况看板与随包引导目前以**简体中文为主**，欢迎社区贡献多语言 PR。
- **轻量无侵入**：纯静态即装即用，无需另装 npm 依赖，不修改你现有的 `~/.codex` 或宿主全局配置。

---

## 文档与许可

- **用户文档**：[安装与升级](./INSTALL.md) · [Worker 与模型配置](./plugin/skills/overseer/workers-config.md) · [变更日志](./CHANGELOG.md)
- **开发与架构**：[工程实现契约](./docs/impl-contract.md) · [宿主能力核实档案](./docs/agy-api-dossier.md) · [贡献指南](./CONTRIBUTING.md) · [安全策略](./SECURITY.md)
- **开源许可**：[MIT](./LICENSE) · [第三方声明](./NOTICE)

*AGY Overseer 是独立的社区开源项目，与 Google（Antigravity / Gemini）、OpenAI（Codex / GPT）、Nous Research（Hermes Agent）或 Model Context Protocol 维护方无任何官方隶属、背书或赞助关系。*

<!-- For coding agents: see AGENTS.md (development) or INSTALL.md (release installation) -->
