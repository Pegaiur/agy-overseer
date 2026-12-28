[English](./README.md) | 简体中文

# AGY Overseer（OVSR）

[![Latest Release](https://img.shields.io/github/v/release/Pegaiur/agy-overseer)](https://github.com/Pegaiur/agy-overseer/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js 运行基线](https://img.shields.io/badge/%E8%BF%90%E8%A1%8C%E5%9F%BA%E7%BA%BF-Node.js%20%3E%3D22.13.0-339933.svg)](https://nodejs.org/)
[![Platform](https://img.shields.io/badge/Platform-Windows-0078D6.svg)](#支持范围)

面向 **Antigravity Desktop** 的本地多代理协作插件——让你在一个对话里同时指挥 **Antigravity、OpenAI Codex 与 Hermes Agent**，自带独立盲审返工、多模型研讨、并发防冲突保护与单文件 React 19 实况看板。

**v5.0.0** 采用 7 包 TypeScript workspace 净室重写，保持服务端运行期零 `node_modules` 的 11 文件纯静态插件分发形态，并支持从现役 `overseer-v4.sqlite` 账本原子原地迁移。

---

## 它能帮你做什么

- **跨模型混编，各司其职**：在同一个任务中自由搭配 Antigravity（`agy-acp`）、Codex（`codex-gpt`）和 Hermes（`hermes-acp`），通过 `workers.json` 随时调整内置槽位、自定义预设与 `driverPriority`（无需重启应用），绝不暗中降档或偷偷切换驱动。
- **真正的独立盲审与可控返工**：写代码与审代码彻底隔离。审稿人在全新隔离会话中独立检查实际变更（覆盖直接工作区现场或独立 worktree 冻结 Diff）、齐卷广播前互不剧透；默认 `maxReworks=0`，按需传 `maxReworks>0` 且剩余额度满足 `1 + reviewers.length` 时自动进入「实现 → 盲审 → 返工 → 复审」闭环。
- **本地开发安全可控**：目录访问、文件读写与命令审批完全保留在宿主端；同检出写冲突自动返回 `BUSY` 防踩踏，绝不私自建 Git worktree，也不自动执行 `git merge` / `git push`。
- **开箱即用的实时看板**：内置纯浏览器单文件实况看板，随时查看任务进度、多轮时间线、报告与变更 Diff、待裁决事项，支持一键打开对应目录（并在持久会话可用时直达 Codex 线程）。

---

## 4 种常用协作模式

直接用自然语言说明目标，OVSR 会按需组织对应协作流程：

| 模式 | 适用场景 | 协作方式 |
| :--- | :--- | :--- |
| **单任务委派**（`single`） | 独立调研或开发 | 指派单个 Worker 完成专项任务并汇报结果。 |
| **多专家会诊**（`consult`） | 方案对比与取舍 | 多位模型并行作答（支持盲答防从众），齐卷后统一汇总。 |
| **盲审返工闭环**（`review_loop`） | 高质量代码交付 | 作者实现 → 独立盲审检查 → 按需显式开启自动返工复审（`maxReworks > 0`），直到通过或交由你裁决。 |
| **多席圆桌研讨**（`salon`） | 复杂架构讨论 | 多席位轮流发言或先盲写再公开研讨，全员一致时收敛，达到轮次上限时暂停交由你决定。 |

---

## 3 步快速开始

- **终端用户运行基线**：Windows + **Antigravity Desktop App** + **Node.js `>= 22.13.0`**（如需使用 Codex、Hermes 或 worktree 隔离，按需安装对应 CLI 与 `git`）。
- **源码开发 / CI 基线**：**Node.js `>= 22.18.0`**（原生 TypeScript Type Stripping 免构建直跑 `.ts`）、`pnpm` 与 `typescript >= 5.8`。

### 第 1 步：下载发行包

前往 [Latest Release](https://github.com/Pegaiur/agy-overseer/releases/latest) 下载 **`agy-overseer-v<version>-win-local.zip`** 与同名 **`.sha256`** 文件。

> 请下载预构建的 `*-win-local.zip` 发行资产，**不要下载** GitHub 自动生成的 *Source code (zip)*。

### 第 2 步：校验并解压安装

先在 PowerShell 中校验 SHA-256（将 `<version>` 替换为实际下载版本号，例如 `5.6.0`）：

```powershell
$zip = "agy-overseer-v<version>-win-local.zip"
(Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
Get-Content "$zip.sha256"
```

确认两行输出中的 64 位 SHA-256 哈希值一致后再解压到插件目录（带自动中断的完整脚本以及 **`v4.4.x → v5.0.0` 升级与回退红线** 见 [安装与升级指南](./INSTALL.md)）：

```powershell
$pluginsDir = Join-Path $env:USERPROFILE ".gemini\config\plugins"
New-Item -ItemType Directory -Force -Path $pluginsDir | Out-Null
Expand-Archive -Path $zip -DestinationPath $pluginsDir -Force
```

确认 `%USERPROFILE%\.gemini\config\plugins\agy-overseer\plugin.json` 直接位于 `agy-overseer\` 目录下即可。

### 第 3 步：启用插件并开始对话

1. 打开 **Antigravity Desktop App** → **Installed**，启用 **AGY Overseer**。
2. 先发一句安全只读自检确认就绪（首次安装时历史项目为空属正常）：

   > “打开 OVSR 看板，看看哪些 Worker 可用，先不派任务。”

3. 平时怎么顺口怎么说，不用背术语——OVSR 会按上下文判断（拿不准会问你）：

| 想怎么做 | 可以这样说 |
| :--- | :--- |
| **派发**（本窗调 Worker，进看板） | `派一个 worker，只读定位这个报错的根因。` |
| **派生**（另开独立平级 OVSR 会话） | `派一个平级 OVSR 查下这个模块，我切过去聊。` |
| **临时子代理**（`subagent`，不进看板） | `叫个子代理查下启动命令，不进 OVSR。` |

   更多常用短句：
   - *“派一个 gpt-expert 过一遍单盲审查，看这次改动有没有隐患。”*
   - *“用 OVSR 修一下这个问题，配套一次独立盲审。”*
   - *“开个沙龙，让 AGY 和 Codex 讨论下这两个方案。”*
   - *“用 OVSR 看看这个仓还有谁在忙、有没有写入占用，只查不派。”*

详细升级、回退、卸载说明与自定义模型/Worker 配置，请参见 [安装与升级指南](./INSTALL.md) 和 [Worker 配置手册](./plugin/skills/overseer/workers-config.md)。

---

## 支持范围

- **平台（Windows-only 主目标）**：已在 **Windows + Antigravity Desktop** 完成全链路实机验证；**macOS / Linux 尚未实机验证**（Linux CI 仅覆盖跨平台纯逻辑单测与静态构建烟测）。
- **Node.js 版本说明**：
  - **终端用户静态包运行基线**：目标基线为 **Node.js `>= 22.13.0`**（使用内置 `node:sqlite`，运行期零 `node_modules`）；已在 **Node.js 22.22.x** 完成全链路实测，`22.13.x` 最低基线独立实机回归记录于 [runtime-packaging.md](./docs/specs/runtime-packaging.md)。
  - **源码开发与 CI 基线**：要求 **Node.js `>= 22.18.0`**（原生 Type Stripping 免构建运行 `.ts` 与 `node:test`）。
- **驱动兼容**：未安装 Codex 或 Hermes 时可开箱以纯 AGY 模式运行；安装 `codex` CLI 后内置 `gpt-expert` 即可使用（支持 `CODEX_CLI_PATH`、`PATH` 与 Codex Desktop 自动发现）；安装 `hermes` CLI 后，按 [Worker 配置手册](./plugin/skills/overseer/workers-config.md) 为槽位改绑或新增自定义预设即可启用 Hermes Worker（Hermes 作为独立主持端尚未实机验证）。
- **界面语言**：实况看板与随包引导目前以**简体中文为主**，欢迎社区贡献多语言 PR。
- **轻量无侵入**：11 文件纯静态即装即用，运行期零 `node_modules`，不修改你现有的 `~/.codex` 或宿主全局配置。

---

## 文档与许可

- **用户文档**：[安装、升级与回退指南](./INSTALL.md) · [Worker 与模型配置](./plugin/skills/overseer/workers-config.md) · [变更日志](./CHANGELOG.md)
- **开发与活体 Spec**：[运行时与打包契约](./docs/specs/runtime-packaging.md) · [内核与存储契约](./docs/specs/kernel-store.md) · [驱动与 Worktree 契约](./docs/specs/drivers.md) · [多代理协作协议](./docs/specs/case-protocol.md) · [贡献指南](./CONTRIBUTING.md) · [安全策略](./SECURITY.md)
- **开源许可**：[MIT](./LICENSE) · [第三方声明](./NOTICE)

*AGY Overseer 是独立的社区开源项目，与 Google（Antigravity / Gemini）、OpenAI（Codex / GPT）、Nous Research（Hermes Agent）或 Model Context Protocol 维护方无任何官方隶属、背书或赞助关系。*

<!-- For coding agents: see AGENTS.md (development) or INSTALL.md (release installation) -->
