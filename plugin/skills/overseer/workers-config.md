# OVSR Worker 与模型配置手册（`workers.json`）

通过编辑单一 JSON 文件，即可为 OVSR 添加 Hermes Agent、替换默认槽位的模型或驱动，或调整驱动的展示与推荐顺序——**无需重启 Antigravity Desktop**。

## 1. 配置文件与生效方式

- **文件位置**：`%USERPROFILE%\.gemini\antigravity\plugin_data\agy-overseer\workers.json`（即 `PLUGIN_DATA/workers.json`）。
- **如何修改**：首次配置时直接新建该文件（UTF-8 编码、合法 JSON）；已有文件建议先备份再修改，并把顶层 `revision` 数值加 1。
- **何时生效**：每次查看状态或发起协作时自动热加载，**无需重启应用**。文件不存在时自动使用内置默认 4 档（`worker`、`heavy-worker`、`agy-expert` 使用 AGY；`gpt-expert` 使用 Codex）。
- **如何验证**：保存后在对话中输入*“列出当前可用的 OVSR Worker 状态，不要派发任务”*（或直接调用 `overseer_query(view="projects", includeWorkers=true)`），核对返回的 `workersRevision`、`driverPriority`、各 Worker 的驱动与可用状态以及是否存在配置告警（`workerWarnings`）。

> 旧版 `schemaVersion: 1` 配置仍会自动兼容，不会被擅自改写；使用改绑驱动、`driverPriority`、`memoryScope` 或 `inlinePeer` 等能力时请使用 **`schemaVersion: 2`**。

---

## 2. 常见配置示例

以下三个示例各自只解决一个常见需求，可单独使用或按需组合。

### 示例 1：添加 Hermes Agent Worker（最常见）

默认 4 个内置槽位仅包含 Antigravity 与 Codex。安装好 `hermes` CLI 后，新增一个 `custom-*` 预设即可直接在协作中选用 Hermes（保留全部内置槽位不变）：

```json
{
  "schemaVersion": 2,
  "revision": 1,
  "presets": [
    {
      "id": "custom-hermes",
      "adapter": "hermes-acp",
      "label": "Hermes 助手",
      "memoryScope": "case",
      "inlinePeer": true
    }
  ]
}
```

> 省略 `model` / `effort` 时将直接沿用你本机 Hermes 的默认配置；如需指定模型，可补充 `"model": "<provider:model>"`。也可以把内置 `worker` 槽位直接改绑到 `hermes-acp`（见示例 2）。

### 示例 2：调整内置槽位的模型或改绑驱动

例如调整主力 `worker` 的 AGY 模型，或将 `heavy-worker` 改绑到 Codex：

```json
{
  "schemaVersion": 2,
  "revision": 2,
  "slots": {
    "worker": {
      "model": "gemini-4-neon",
      "effort": "high"
    },
    "heavy-worker": {
      "adapter": "codex-gpt",
      "effort": "high"
    }
  }
}
```

> 如需把原本使用 `codex-gpt` 的 `gpt-expert` 改绑为 `agy-acp`，必须同时显式填写合法的 `model` 与 `effort`（例如 `"model": "gemini-4-neon", "effort": "xhigh"`）。

### 示例 3：设置驱动排序优先级（`driverPriority`）

当你更常使用 Hermes 或 Codex 时，可调整 Worker 列表的展示顺序与不可用时的备选推荐顺序：

```json
{
  "schemaVersion": 2,
  "revision": 3,
  "driverPriority": ["hermes-acp", "codex-gpt", "agy-acp"]
}
```

> `driverPriority` 支持只写子集（如 `["hermes-acp"]`），未列出的驱动会自动按默认顺序 `["agy-acp", "codex-gpt", "hermes-acp"]` 补齐。

---

## 3. `driverPriority` 原则

- **只影响顺序，不自动换档**：`driverPriority` 仅决定 Worker 目录的展示排序，以及某个驱动不可用时 `alternatives` 的备选推荐顺序。
- **绝不静默降级或切换驱动**：OVSR 始终严格执行你指定的 Worker 与驱动；驱动不可用或能力不匹配时会诚实报错并附带备选建议，绝不会私下换用其他模型或驱动。

---

## 4. 字段参考

### 顶层字段

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `schemaVersion` | `1 \| 2` | 是 | 新配置统一填 `2` |
| `revision` | 正整数（`>= 1`） | 是 | 每次手动修改递增，便于确认热加载生效 |
| `driverPriority` | `string[]` | 否 | `agy-acp` / `codex-gpt` / `hermes-acp` 的非空无重复列表，未列项按默认顺序补齐 |
| `slots` | `object` | 否 | 覆盖内置 4 槽位：`worker`、`heavy-worker`、`agy-expert`、`gpt-expert` |
| `presets` | `array` | 否 | 自定义预设（最多 16 条），`id` 须匹配 `^custom-[a-z0-9][a-z0-9-]{0,24}$`（忽略大小写唯一） |

### 槽位与预设字段

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | `string` | 仅 `presets[]` 必填，必须以 `custom-` 开头 |
| `adapter` | `agy-acp \| codex-gpt \| hermes-acp` | 驱动类型；内置槽位也可覆写以改绑驱动 |
| `model` | `string \| null` | 模型标识；`codex-gpt`、`hermes-acp` 与 `custom-*` 可省略或设为 `null`（沿用默认） |
| `effort` | `string \| null` | 思考深度；`agy-acp` 仅限 `low \| medium \| high \| xhigh`，其他驱动支持对应合法值或 `null` |
| `label` | `string` | 1–32 字符显示名称（`gpt-expert` 保持 `codex-gpt` 时不可改） |
| `purposeHint` | `string` | 用途提示：`quick_task \| implementation \| deep_reasoning \| expert_reasoning \| independent_review`（`gpt-expert` 保持 `codex-gpt` 时不可改） |
| `enabled` | `boolean` | 设为 `false` 时禁止派发（诚实提示已禁用，不静默替换） |
| `memoryScope` | `run \| case \| project \| worker \| null` | 记忆互斥作用域（`hermes-acp` 默认 `case`） |
| `inlinePeer` | `boolean` | 是否允许轮内向同伴提问（默认：内置 ACP 槽位 `true`，`gpt-expert` 与 `custom-*` 为 `false`；`codex-gpt` 不支持设为 `true`） |

### 改绑内置槽位时的默认行为

- 改绑到不同驱动后，未显式填写 `model` / `effort` 时不会沿用旧驱动默认值：
  - 改绑到 `hermes-acp` / `codex-gpt`：自动归 `null`（沿用对应 CLI 默认配置）。
  - 从非 `agy-acp` 槽位（如 `gpt-expert`）改绑到 `agy-acp`：**必须同时显式填写合法的 `model` 与 `effort`**。
- 改绑到不支持轮内直连的驱动（如 `codex-gpt`）且未显式填写 `inlinePeer` 时，自动归为 `false`；显式设为 `true` 会触发配置校验告警并回退。

---

## 5. 常见告警排障与安全红线

配置校验采用**局部容错隔离**：单处字段错误不会导致整个配置文件失效。

| 现象或告警 | 受影响范围 | 处理方式 |
|---|---|---|
| `driverPriority` 含空数组、重复项、未知驱动，或在 `schemaVersion: 1` 下使用 | 仅忽略 `driverPriority` 并回落默认顺序，不影响 `slots` / `presets` | 将 `schemaVersion` 设为 `2`，检查驱动名仅限 `agy-acp` / `codex-gpt` / `hermes-acp` 且无重复 |
| 单个内置槽位报错（如 `gpt-expert` 改绑 `agy-acp` 缺 `model`/`effort`，或给 `codex-gpt` 设 `inlinePeer: true`） | 仅该槽位回退内置默认，其余槽位与预设正常生效 | 按第 4 节补齐必填字段或移除不兼容项，递增 `revision` 后刷新查看 |
| 某条 `presets[]` 报错或大小写忽略后重名 | 仅该条（或重名组）被跳过，其余正常生效 | 修正 `id`（须 `custom-` 开头且唯一）及字段类型 |
| 整份文件报错（JSON 语法损坏、`schemaVersion`/`revision` 非法或超过 1 MiB） | 保留上一次有效配置或回退内置 4 档 | 校验 JSON 语法并递增 `revision`；如需一键还原默认，先备份再移走 `workers.json` |

### 安全红线

- **只读配置**：OVSR 仅读取 `workers.json`，不会自动改写你的配置文件，也不提供写配置工具。
- **严禁写入凭据**：切勿在 `workers.json` 中填写 API Key、`auth.json` 内容、`ANTIGRAVITY_CSRF_TOKEN` 或任何敏感凭据；认证统一继承你本机已登录的宿主或 CLI 环境。
