[English](./README.md) | 简体中文

# AGY Overseer（OVSR）

[![Latest Release](https://img.shields.io/github/v/release/Pegaiur/agy-overseer)](https://github.com/Pegaiur/agy-overseer/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.13.0-339933.svg)](https://nodejs.org/)
[![Platform](https://img.shields.io/badge/Platform-Windows-0078D6.svg)](#诚实状态与支持边界)

面向 **Antigravity Desktop App** 的本地多代理异构协作编排插件——以纯竞态治理内核（`overseer-v4.sqlite` 中的 `Case + Workspace + Run + Post` 四表三态）、**AGY ACP / Codex GPT / Hermes ACP** 平级异构驱动、独立盲审返工闭环与单文件 MCP App 实况看板，交付为 **11 文件纯静态单层包**。

---

## 为什么需要 AGY Overseer？

普通的单引擎 Subagent 或即兴多代理协作往往把编排逻辑与宿主权限混在一起，在代码评审时共享带偏见的上下文，或在同一工作区并发写入时互相踩踏。AGY Overseer 聚焦解决跨引擎协作与本地并发治理的核心问题：

- **异构平级驱动（`agy-acp` / `codex-gpt` / `hermes-acp`）**：平级调度 Antigravity ACP Worker、OpenAI Codex 线程与 Hermes Agent ACP Worker。**自 v4.2.0 起，内置 4 槽（`worker` / `heavy-worker` / `agy-expert` / `gpt-expert`）支持通过 `workers.json` v2 任意改绑 `adapter`，并支持顶层 `driverPriority` 稳定排序**（仅用于目录排序与不可用报错 `alternatives` 推荐，严禁静默降档或自动换驱动）。
- **独立盲审与自主返工闭环（`review_loop` / `consult` / `salon`）**：盲审成员在全新隔离会话中接收中性材料装配（`ReviewBasis` 三态：隔离工作树为 `frozen`、`direct` 为真实 `live`、证据缺失为 `unavailable`，彻底消灭 `direct` 假 `0/0/0`）。在全部指定审稿人交卷并落账唯一 `broadcast` 广播前，所有读取路径（列表、详情、产物、`case_status` 与看板）统一屏蔽未公开答卷正文、预览与报告按钮。新 `review_loop` 依据显式 `complete.outcome`（评审 `approve` / `changes_requested` / `unverified`，返工 `changed` / `disputed` / `no_change`）在同段内自主推进 `I1→R1→I2→R2`（`direct` 返工须显式 `changed`，`worktree`/`reuse` 确有客观变更时容忍隐式 `changed`）；新 `salon` 默认 `salonEnd: "unanimous"`（同一完整公开轮内全部参与席显式 `complete` 收敛，顾问不计票），同时保留 `salonEnd: "explicit"` 与 `maxRounds`（`1..32`）。
- **结构化 4 类出点与歧义 Fail-Closed 恢复**：每次 `running → waiting` / `closed` 在同一短事务（后继预留受 `SAVEPOINT` 保护）内原子落账盲审安全的 `ExitFact`，读时投影为 4 类穷尽出点 `ExitEnvelope`：`converged`（已收敛）、`needs_ruling`（待裁决）、`fault`（异常阻断）、`interrupted`（已中断），并附 `suggestedActions`、`unresolvedRunIds` 与 `blockingBlind`。`overseer_wait` / `overseer_submit_wait` 保持 5 态不变（`waiting` 含 `fault` 映射为 `awaiting_human`，绝不混入传输层 `error`），当前段非运行态附精简 `exit` 且 `superseded` 绝不串台新段。`overseer_case(resume)` 省略 `next` 时仅在唯一合法后继自动续接，歧义出点 Fail-Closed 返回 `ruling_direction_required` 与 `suggestedActions`。旧 `review_completed` 无明确通过证据时保守归入 `needs_ruling / review_unverified`。
- **纯竞态治理，不越权重复造轮子**：目录访问、文件读写、工具与命令审批全部归位宿主 Harness（Antigravity Desktop / Codex / Hermes），OVSR 仅守并发与状态真实性：
  - 独立 `overseer-v4.sqlite`（`SCHEMA_VERSION = 5`）单写者账本与跨端 `requestId` 幂等；
  - 同检出活跃写冲突一律返回 `BUSY`——**严禁静默自动建 `worktree`**，新建 Git 工作树必须先经用户明确授权；
  - 纯 Node + `taskkill /T /F` 8 秒四阶段进程树停稳取证（统一 6 键 `stopEvidence`），崩溃遗留的 `unknown` 占位须在确认停稳后通过 `overseer_case(action="release")` 显式清除；
  - 仅保留两项非权限防呆：非空 `AGY_OVERSEER_WORKER_ROLE` 防递归与本地 IPC `instanceId` 防轮换串台。
- **11 文件纯静态单层包**：零原生编译、零 `.NET` / `icacls` 工具链、零运行期 `node_modules`，仅含 `esbuild` 自包含 ESM 入口（仅依赖 `node:*`）与单文件实况看板 `dist/board.html`。
- **清晰的 Non-Goals（非目标边界）**：不提供交互式 PTY 终端、通用 CLI 命令透传、内置聊天框、自动任务调度队列/依赖图、自动 `git merge` / `git push`，也不重复构建宿主权限/审批体系。

---

## 架构与协作闭环

### 系统架构

```mermaid
flowchart TB
  Host["Antigravity Desktop App（宿主 Harness 与 MCP 客户端）"]
  MCP["薄 MCP Server（10 工具 + ui:// 实况看板）"]
  Sidecar["本地按需 Sidecar（127.0.0.1 HTTP IPC）"]
  DB[("overseer-v4.sqlite（Case / Workspace / Run / Post）")]
  AGY["agy-acp 驱动"]
  Codex["codex-gpt 驱动"]
  Hermes["hermes-acp 驱动"]
  Peer["可选轮内 peer-mcp（--mode=peer，仅 ask_peer）"]
  WT["工作区 / 经用户授权的 Git Worktree"]

  Host --> MCP
  MCP -->|"本机回环 IPC + instanceId"| Sidecar
  Sidecar --> DB
  Sidecar --> AGY
  Sidecar --> Codex
  Sidecar --> Hermes
  AGY -.->|"可选深度 1 轮内求助"| Peer
  Hermes -.->|"可选深度 1 轮内求助"| Peer
  Peer -.->|"绑定 runId 临时 token"| Sidecar
  AGY --> WT
  Codex --> WT
  Hermes --> WT
```

### `review_loop` 自主盲审返工时序

```mermaid
sequenceDiagram
  participant H as 宿主 / 协调者
  participant S as OVSR Sidecar（SQLite 账本）
  participant A as 实施 Author Worker
  participant R as 独立盲审 Reviewer

  H->>S: overseer_case(start, template="review_loop", maxReworks=N)
  S->>A: 实施交付（I1，direct live 或经授权的 worktree）
  A-->>S: 产出 V1（ReviewBasis：frozen / live）
  S->>R: 同段派发全新盲审（R1，仅中性材料）
  Note over S,R: 齐卷广播前，所有读取与看板路径均屏蔽答卷内容
  R-->>S: 回复并附 complete.outcome
  S->>S: 齐卷落账唯一 broadcast（B1）
  alt changes_requested 且额度充足
    S->>A: 同段自动返工（I2，校验配对预算）
    A-->>S: complete.outcome="changed"（或 worktree 客观变更）→ V2
    S->>R: 同段自动复审（R2）并广播（B2）
  end
  alt converged / needs_ruling / fault / interrupted
    S-->>H: awaiting_human + ExitEnvelope（class / reason / suggestedActions）
  end
  H->>S: overseer_case(resume 显式/唯一后继 或 close)
```

---

## 3 步快速开始

### 环境要求

| 范围 | 依赖 |
|---|---|
| 基础运行与看板 | **Node.js >= 22.13.0**（内置免标志 `node:sqlite`）+ **Antigravity Desktop App** |
| ACP Worker（`worker` / `heavy-worker` / `agy-expert` / `custom-*`） | 可用 `agy` 登录态 |
| GPT Worker（`gpt-expert`，可选） | 可用 `codex` 登录态（未安装或禁用时自动按纯 AGY 模式运行） |
| Hermes Worker（`hermes-acp`，可选） | 可用 `hermes` CLI（未安装时诚实报 `available: false / executable_not_found`） |
| `worktree` 隔离（可选） | `PATH` 中可用的 `git` |

### 第 1 步：下载发行压缩包

前往 [Latest Release](https://github.com/Pegaiur/agy-overseer/releases/latest) 下载 **`agy-overseer-v<version>-win-local.zip`** 及同名 **`.sha256`** 校验文件。

> **注意**：请下载预构建资产 `agy-overseer-v<version>-win-local.zip`，**切勿下载** GitHub 自动生成的 *Source code (zip)*。

### 第 2 步：校验 SHA-256 并解压

在 PowerShell 中执行（将 `<version>` 替换为实际下载的版本号，例如 `4.3.0`）：

```powershell
# 1. 校验压缩包 SHA-256 与 .sha256 文件一致
$zip = "agy-overseer-v<version>-win-local.zip"
(Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
Get-Content "$zip.sha256"

# 2. 解压到 Antigravity Desktop 插件目录
$pluginsDir = Join-Path $env:USERPROFILE ".gemini\config\plugins"
New-Item -ItemType Directory -Force -Path $pluginsDir | Out-Null
Expand-Archive -Path $zip -DestinationPath $pluginsDir -Force
```

解压后请确认 `%USERPROFILE%\.gemini\config\plugins\agy-overseer\plugin.json` 直接存在（避免多套一层 `agy-overseer\agy-overseer\` 目录）。

### 第 3 步：在 Desktop 启用并体验首句提示词

1. 打开 **Antigravity Desktop App** 的 **Installed** 页面，启用 **AGY Overseer**。
2. 在对话中输入首句只读验证提示词：

   > “打开 Overseer 看板并列出当前工作区与 Worker（含 Codex/Hermes 可用性）状态，不要派发任务。”

启用后的常用协作示例：
- **返工盲审闭环**：*“用 OVSR 发起 `review_loop` 委托，在原树完成实施并经独立盲审复核。”*
- **跨引擎研讨**：*“用 OVSR 发起 `consult` 研讨两种兼容方案取舍，只交草稿。”*
- **只读深溯源**：*“用 OVSR 只读溯源故障模块与相关代码，汇总已定结论与未决项。”*

完整首装、v3.0/v2.6 → v4.x 升级与卸载步骤请参阅 [INSTALL.md](./INSTALL.md)。

---

## Worker 配置（`workers.json` v2）

Sidecar 按需只读热加载 `PLUGIN_DATA/workers.json`（无需重启宿主，内存中自动兼容 v1）。**自 v4.2.0 起**，可为全部内置 4 槽任意改绑 `adapter`（`agy-acp` / `codex-gpt` / `hermes-acp`）、增删最多 16 条 `custom-*` 预设并配置顶层 `driverPriority`：

```json
{
  "schemaVersion": 2,
  "revision": 2,
  "driverPriority": ["hermes-acp", "codex-gpt", "agy-acp"],
  "slots": {
    "worker": {
      "adapter": "hermes-acp",
      "memoryScope": "case",
      "inlinePeer": true
    },
    "heavy-worker": {
      "adapter": "codex-gpt",
      "effort": "high"
    }
  },
  "presets": [
    {
      "id": "custom-hermes-advisor",
      "adapter": "hermes-acp",
      "memoryScope": "project",
      "inlinePeer": false
    }
  ]
}
```

- `driverPriority` 仅作用于目录稳定排序与不可用报错 `alternatives` 推荐顺序，**严禁静默降档或自动换驱动**。
- 完整字段说明、改绑参数规则（例如改绑至 `agy-acp` 时须显式提供 `model`/`effort`）、CLI 工具与 `workerWarnings` 排查见 [workers-config.md](./plugin/skills/overseer/workers-config.md)。

---

## MCP 工具与实况看板

- **实况看板（`dist/board.html`）**：单文件 8 模块纯浏览器 UI，提供结构化工作区筛选、会话泳道、委托三态/四模板/额度/交接时间线、4 类出点语义徽章（`converged` / `needs_ruling` / `fault` / `interrupted`）与 `suggestedActions` / `unresolvedRunIds` 提示、活跃子 Run 停止控制、遗留 `unknown` 占用提示以及齐卷广播前的盲审遮蔽保护。
- **Worker 直连通信**：全运行时支持回合末结构化 `ovsr-action`（`ask_peer` / `handover` / `ask_human` / `complete` 含阶段相关 `outcome`，深度固定为 1，盲审期间禁止临时互通）；ACP 驱动额外支持可选轮内单工具 `peer-mcp`（`run-mcp.mjs --mode=peer`，`codex-gpt` 静默回落至回合末 `ovsr-action`）。

<details>
<summary><strong>10 个全量暴露 MCP 工具（点击展开）</strong></summary>

`tools/list` 恒返回全部 10 个工具：

| 类别 | 工具名 | 用途说明 |
|---|---|---|
| 无头共用核心（5） | `overseer_dispatch` | 归一化为 `single` Case 最小写入并派发执行 |
| 无头共用核心（5） | `overseer_case` | 统一编排 `single` / `consult` / `review_loop` / `salon` 四模板（`start` / `pause` / `resume` / `close` / `release`） |
| 无头共用核心（5） | `overseer_query` | 10 视图：`list` / `detail` / `status` / `artifact` / `request` / `projects` / `reconcile` / `case_list` / `case_detail` / `case_status` |
| 无头共用核心（5） | `overseer_stop` | 停止在途 Run（`runId`）或冻结委托并级联中断子 Run（`caseId` + 可选 `expectedRevision`） |
| 无头共用核心（5） | `overseer_wait` | 有界批量/续等（支持 `run` 与 `case` 目标及 `requestIds`） |
| Desktop 增配（2） | `overseer_open_board` | 打开实况看板并返回启动快照（结构化 `workspaces[]`、计数与 Worker 状态） |
| Desktop 增配（2） | `overseer_submit_wait` | 提交派发或委托 `start` / `resume` 并执行有界后台等待 |
| 仅看板可见（3） | `overseer_board_list` | 面向看板的运行与委托分页查询（`visibility: ["app"]`） |
| 仅看板可见（3） | `overseer_board_detail` | 展开单次 Run 或委托详情、交接时间线、Markdown 报告、Diff 与 `stopEvidence` |
| 仅看板可见（3） | `overseer_open_scene` | 唤起工作区目录、隔离工作树或 Codex 线程，失败返回可复制路径 |

</details>

---

## 诚实状态与支持边界

- **平台覆盖**：**Windows Antigravity Desktop App** 已完成实机全链路验证；**macOS 与 Linux 尚未实机验证**。
- **Hermes Agent 支持范围**：
  - 作为 **Worker 驱动（`hermes-acp`）**：已完成 Windows 全链路实机验证（默认继承用户 Hermes home + 注入 `HERMES_IGNORE_RULES=1` / `HERMES_ACCEPT_HOOKS=1` 会话级隔离与逻辑 `memoryKey` 互斥，仅显式指定 `hermesHome` 时覆写 `HERMES_HOME`；未安装 CLI 时诚实报告 `available: false / executable_not_found`）。
  - 作为 **无头主持端**（复用 5 个无头核心工具）：**尚未实机验证**。
- **界面与随包规则语言**：实况看板 UI（`dist/board.html`）与随包规则/操作手册目前**中文优先**，欢迎社区提交国际化（i18n）PR。
- **数据与临时工作树分离**：`overseer-v4.sqlite` 与旧版 `overseer-v2.sqlite` 物理隔离（旧库原样保留为离线只读归档）；临时工作树位于 `%TEMP%\agy-overseer-worktrees`，与 `PLUGIN_DATA` 物理分离，备份数据时需单独保全有价值的未合入现场。

---

## 文档与许可

- 安装与升级指南：[INSTALL.md](./INSTALL.md)
- 变更日志：[CHANGELOG.md](./CHANGELOG.md)
- 贡献指南：[CONTRIBUTING.md](./CONTRIBUTING.md)
- 安全策略与信任边界：[SECURITY.md](./SECURITY.md)
- Worker 配置手册：[plugin/skills/overseer/workers-config.md](./plugin/skills/overseer/workers-config.md)
- 工程实现契约：[docs/impl-contract.md](./docs/impl-contract.md)
- Antigravity Desktop 宿主能力核实档案：[docs/agy-api-dossier.md](./docs/agy-api-dossier.md)
- 开源许可与第三方声明：[LICENSE](./LICENSE)（MIT）与 [NOTICE](./NOTICE)

### 第三方商标与非官方无隶属免责声明

AGY Overseer 为独立的社区开源项目，与 Google（Antigravity / Gemini）、OpenAI（Codex / GPT）、Nous Research（Hermes Agent）或 Model Context Protocol 维护方**无任何官方隶属、背书或赞助关系**。文中提及的所有第三方产品名称、标识与商标均归其各自权利人所有。

<!-- For coding agents: see AGENTS.md (development) or INSTALL.md (release installation) -->
