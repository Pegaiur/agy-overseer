# OVSR `workers.json` 配置手册

本手册随插件分发，供用户与协调者在无设置页的前提下，按需编辑多 Worker、内置槽位改绑 harness 与 `driverPriority` 优先级配置。

## 1. 落点与生效方式

- **唯一配置文件**：`PLUGIN_DATA/workers.json`（Windows 默认通常位于 `%USERPROFILE%\.gemini\antigravity\plugin_data\agy-overseer\workers.json`）。
- **按需热读生效**：Sidecar 在派发（`overseer_dispatch` / `overseer_case(start|pause|resume|close|release)`）和查询 `overseer_query(view="projects", includeWorkers=true)` 时按需只读热加载，**无需重启宿主**。
- **缺省回落**：文件不存在时自动使用内置 4 档（`worker`/`heavy-worker`/`agy-expert` → `agy-acp`，`gpt-expert` → `codex-gpt`）及默认优先级 `["agy-acp", "codex-gpt", "hermes-acp"]`。
- **兼容策略**：内存中自动兼容旧 `schemaVersion: 1`（不会擅自改写原文件）；使用 `adapter` 改绑内置槽位、`driverPriority`、`memoryScope` 或 `inlinePeer` 时必须使用 **`schemaVersion: 2`**。

## 2. 字段说明

### 顶层字段
| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `schemaVersion` | `1 \| 2` | 是 | 新功能统一使用 `2` |
| `revision` | 正整数 (`>= 1`) | 是 | 每次手改须递增，便于核对热读是否生效 |
| `driverPriority` | `string[]` | 否 | `agy-acp` / `codex-gpt` / `hermes-acp` 的非空无重复有序子集或全量；未列驱动按默认顺序补齐 |
| `slots` | `object` | 否 | 覆盖内置 4 槽位：`worker`、`heavy-worker`、`agy-expert`、`gpt-expert` |
| `presets` | `array` | 否 | 自定义预设（最多 16 条），`id` 须匹配 `^custom-[a-z0-9][a-z0-9-]{0,24}$`（大小写折叠唯一） |

### 槽位与预设字段
| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | `string` | 仅 `presets[]` 必填，须以 `custom-` 开头 |
| `adapter` | `agy-acp \| codex-gpt \| hermes-acp` | 生效驱动；内置槽位亦可覆写以任意改绑 harness |
| `model` | `string \| null` | 模型 slug；`codex-gpt` / `hermes-acp` 与 `custom-*` 可省略或设为 `null` |
| `effort` | `string \| null` | `agy-acp` 仅限 `low\|medium\|high\|xhigh`；`codex-gpt`/`hermes-acp` 支持合法 slug |
| `label` | `string` | 1..32 字符展示名（`gpt-expert` 保持 `codex-gpt` 时不可改） |
| `purposeHint` | `string` | `quick_task \| implementation \| deep_reasoning \| expert_reasoning \| independent_review`（`gpt-expert` 保持 `codex-gpt` 时不可改） |
| `enabled` | `boolean` | `false` 时拒绝派发（诚实披露禁用，不静默替换） |
| `memoryScope` | `run \| case \| project \| worker \| null` | 记忆互斥作用域（`hermes-acp` 默认 `case`） |
| `inlinePeer` | `boolean` | 是否允许轮内单工具 `ask_peer`（默认：内置 ACP 槽位 `true`，`gpt-expert`/`custom-*` `false`；`codex-gpt` 不支持 `true`） |

### 改绑内置槽位的缺省与参数规则
- `role`、`mode`（仅 `agy-acp` 为 `"auto"`，其余为 `null`）、`capabilities`、`memoryScope` 与 `inlinePeer` 一律按**生效后的实际 `adapter`**计算与校验。
- 改绑至不同驱动且未显式提供 `model` / `effort` 时，不沿用旧驱动默认值：
  - 改绑至 `hermes-acp` / `codex-gpt`：缺省归 `null`（继承对应 CLI/宿主默认）；
  - 改绑至 `agy-acp`：从非 `agy-acp` 槽位（如 `gpt-expert`）改绑时，**必须同时显式提供合法 `model` 与 `effort`**。
- 改绑至不支持 `inlinePeer` 的驱动（如 `codex-gpt`）且未显式传 `inlinePeer` 时，自动归为 `false`；显式设 `inlinePeer: true` 会被校验拒绝。
- 派发参数边界按实际 `adapter` 校核：`codex-gpt` 禁用 `isolation`/`scope`/`imagePaths`，且禁用 `purpose="implement"` 仅限 `overseer_dispatch` 快捷入口（在 `overseer_case` 中 `codex-gpt` 可按显式 `purpose`/`access` 参与协作或写任务）；`hermes-acp` 禁用 `threadId`/`ephemeral`/`imagePaths`；`agy-acp` 禁用 `threadId`/`ephemeral`（默认未改绑槽位禁用 `purpose="review"`，`gpt-expert` 改绑至 `agy-acp` 后允许 `review`）。

## 3. 配置示例

### 示例 A：内置槽位改绑 harness + 多 `custom-*` 预设 + `driverPriority`
```json
{
  "schemaVersion": 2,
  "revision": 3,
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
    },
    "gpt-expert": {
      "adapter": "agy-acp",
      "model": "gemini-4-neon",
      "effort": "xhigh",
      "label": "AGY 复核专家",
      "purposeHint": "independent_review"
    }
  },
  "presets": [
    {
      "id": "custom-hermes-proj",
      "adapter": "hermes-acp",
      "model": "deepseek-flash",
      "effort": "high",
      "label": "Hermes 项目顾问",
      "memoryScope": "project",
      "inlinePeer": false
    },
    {
      "id": "custom-gpt-fast",
      "adapter": "codex-gpt",
      "label": "GPT 快速复核",
      "effort": "medium"
    }
  ]
}
```

> 若 `driverPriority` 仅写子集（如 `["hermes-acp"]`），未列驱动自动按默认顺序补齐为 `["hermes-acp", "agy-acp", "codex-gpt"]`。

## 4. `driverPriority` 原则（严禁静默换档）

- `driverPriority` **仅用于**：① Worker 目录（`projectPublicWorkersCatalog`、`overseer_query(view="projects", includeWorkers=true)`、`workers-list`）的稳定排序（同类相对顺序不变）；② 驱动不可用或能力不满足报错时 `alternatives` 的推荐顺序。
- **严禁自动降级换档**：编排层始终严格执行显式选定驱动；不可用或能力不足时诚实报错并附上 `alternatives`，并如实披露 `requested`/`observed`。

## 5. 编辑与核验步骤

### 方式一：手改 `workers.json`（推荐给常规用户）
1. 先备份原文件，编辑 `PLUGIN_DATA/workers.json`（确保 UTF-8 合法 JSON）并将 `revision` 递增。
2. 在对话中调用 `overseer_query(view="projects", includeWorkers=true)` 核对返回的 `workersRevision`、`driverPriority`、`workers[]`（含 `adapter`/`enabled`/`available`）与 `workerWarnings`。

### 方式二：开发态 CLI（`scripts/live.mjs`）
> 仅限开发仓宿主机终端使用；若在 Worker 子代理上下文内调用会被阻断。

```powershell
# 查看与校验（输出含 driverPriority 与按其稳定排序的 workers[]）
node scripts/live.mjs workers-list
node scripts/live.mjs workers-check

# 槽位改绑与清除（切换至允许 null 的驱动时支持 --clear-model / --clear-effort）
node scripts/live.mjs configure-workers set worker --adapter hermes-acp --memory-scope case --reload
node scripts/live.mjs configure-workers set worker --clear-model --clear-effort
node scripts/live.mjs configure-workers set gpt-expert --adapter agy-acp --model gemini-4-neon --effort xhigh --label "AGY 复核"

# 新增 / 移除 custom-* 预设
node scripts/live.mjs configure-workers add custom-hermes-proj --adapter hermes-acp --memory-scope project
node scripts/live.mjs configure-workers remove custom-hermes-proj

# 设置或清除 driverPriority（可填子集，逗号分隔）
node scripts/live.mjs configure-workers priority hermes-acp,codex-gpt --reload
node scripts/live.mjs configure-workers priority --clear --reload

# 按生效后的实际 adapter 探测对应槽位/预设（零提示词）
node scripts/live.mjs workers-probe --id worker

# 恢复内置默认 4 档
node scripts/live.mjs configure-workers reset --reload
```

## 6. `workerWarnings` 排查与安全红线

- **局部容错隔离**：
  - `driverPriority` 非法（空数组、重复项、未知驱动、v1 下出现）→ 仅忽略回落默认顺序并记 `workerWarnings`，不影响 `slots`/`presets`。
  - 单个槽位非法（坏 `adapter`、从 `codex-gpt` 改绑 `agy-acp` 缺 `model`/`effort`、`codex-gpt` 设 `inlinePeer: true`）→ 仅该槽位回退内置默认并记 `workerWarnings`，不连坐其他槽位与预设。
  - `presets[]` 单条非法 → 仅忽略该预设；大小写折叠重名 → 整组跳过禁用并记告警。
  - 顶层 JSON 损坏 / 非法 `schemaVersion` / 非法 `revision` / 超 1 MiB → 保留上一有效快照或回退内置默认并记告警。
- **严格只读与安全红线**：
  - **零新增 MCP 配置写工具**（恒列 10 工具），**Sidecar 对 `workers.json` 严格只读**。
  - 不新建独立 `config.json`；**严禁**在 `workers.json` 中写入 API Key、`auth.json` 内容、`ANTIGRAVITY_CSRF_TOKEN` 或任何敏感凭据。
