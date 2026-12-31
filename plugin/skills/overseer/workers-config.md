# OVSR Worker 与模型配置手册（`workers.json` schemaVersion 2）

通过编辑单一 JSON 文件，即可为 OVSR 添加 Hermes Agent、替换默认槽位的模型或驱动，或调整驱动的展示与推荐顺序——**无需重启 Antigravity Desktop**。

## 1. 配置文件与生效方式

- **配置文件路径**：`PLUGIN_DATA/workers.json`（Windows 正式通道默认为 `%USERPROFILE%\.gemini\antigravity\plugin_data\agy-overseer\workers.json`，`next` 隔离通道为 `%USERPROFILE%\.gemini\antigravity\plugin_data\agy-overseer-next\workers.json`，实际目录以同包 `README.md` 为准）。
- **如何修改**：首次配置时直接新建该文件（UTF-8 编码、合法 JSON、不超过 1 MiB）；已有文件建议先备份再修改，并把顶层 `revision` 正整数加 1。
- **何时生效**：每次查询 Worker 目录或发起协作时自动按需热加载，**无需重启应用**。文件缺失时使用内置默认 4 槽（`worker`、`heavy-worker`、`agy-expert` 绑定 `agy-acp`；`gpt-expert` 绑定 `codex-gpt`）。
- **如何验证**：保存后在对话中输入*“打开 OVSR 看板，看看哪些 Worker 可用，先不派任务。”*（或调用 `overseer_query(view:"projects", includeWorkers:true)`），核对返回的 `workersRevision`、`driverPriority`、各 Worker 可用状态与 `workerWarnings`。

> 旧版 `schemaVersion: 1` 配置仍会在内存中只读归一化兼容，绝不擅自回写磁盘；使用槽位改绑、`driverPriority`、`memoryScope` 或 `inlinePeer` 时请使用 **`schemaVersion: 2`**。

---

## 2. 三平级驱动与常见配置示例

| 驱动 ID | 说明 |
| :--- | :--- |
| `agy-acp` | Antigravity ACP 协议驱动（支持图片、worktree 与轮内 `inlinePeer`） |
| `codex-gpt` | Codex stdio 协议驱动（支持 worktree 与 `ephemeral` 三态控制，不支持 `inlinePeer: true`） |
| `hermes-acp` | Hermes ACP 协议驱动（支持 worktree、会话级隔离变量、`memoryScope` 默认 `case` 与轮内 `inlinePeer`） |

### 示例 1：添加 Hermes Agent 自定义预设（保留内置 4 槽不变）

```json
{
  "schemaVersion": 2,
  "revision": 1,
  "presets": [
    {
      "id": "custom-hermes",
      "adapter": "hermes-acp",
      "label": "Hermes 助手",
      "purposeHint": "长上下文分析与协作问答",
      "enabled": true,
      "memoryScope": "case",
      "inlinePeer": true
    }
  ]
}
```

> 省略 `model` / `effort` 时沿用本机 Hermes 默认配置；如需指定模型，可补充 `"model": "<provider:model>"`。

### 示例 2：调整内置槽位模型或改绑驱动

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

> 将 `gpt-expert` 从 `codex-gpt` 改绑到 `agy-acp` 时，**必须同时显式填写合法的 `model` 与 `effort`**；而 `gpt-expert` 保持 `codex-gpt` 时禁止覆写 `label` 或 `purposeHint`。

### 示例 3：设置驱动排序优先级（`driverPriority`）

```json
{
  "schemaVersion": 2,
  "revision": 3,
  "driverPriority": ["hermes-acp", "codex-gpt", "agy-acp"]
}
```

- **只影响顺序，绝不静默降级或换档**：`driverPriority` 仅决定目录展示排序与驱动不可用时的 `alternatives` 备选推荐顺序；未列出的驱动按默认顺序 `["agy-acp", "codex-gpt", "hermes-acp"]` 自动补齐。

---

## 3. 精简字段说明

### 顶层字段（封闭白名单）

| 字段 | 类型 | 必填 | 校验规则 |
| :--- | :--- | :--- | :--- |
| `schemaVersion` | `1 \| 2` | 是 | 新配置统一填 `2` |
| `revision` | 正整数（`>= 1`） | 是 | 安全整数，每次手动修改递增 |
| `driverPriority` | `string[]` | 否 | 1–3 项无重复驱动 ID（仅 `schemaVersion: 2` 允许） |
| `probeTimeoutMs` | `number` | 否 | 驱动 CLI 探活超时毫秒数，安全整数 `1000`–`60000`（默认 `15000`；仅 `schemaVersion: 2` 允许，优先级高于环境变量 `OVSR_DRIVER_PROBE_TIMEOUT_MS`） |
| `slots` | `object` | 否 | 仅允许覆盖内置 4 槽：`worker`、`heavy-worker`、`agy-expert`、`gpt-expert` |
| `presets` | `array` | 否 | 最多 16 条自定义预设（`MAX_CUSTOM_PRESETS = 16`） |

### 槽位与预设字段

| 字段 | 类型 | 校验规则 |
| :--- | :--- | :--- |
| `id` | `string` | 仅 `presets[]` 必填，须匹配 `^custom-[a-z0-9][a-z0-9-]{0,24}$`（8–32 字符，忽略大小写唯一） |
| `adapter` | `agy-acp \| codex-gpt \| hermes-acp` | 驱动类型；内置槽位覆写后即改绑驱动 |
| `model` | `string \| null` | 2–128 字符（`^[a-zA-Z0-9][a-zA-Z0-9._:/-]{1,127}$`，禁尾随 `:`/`/` 与连续分隔符）；内置槽位绑定 `agy-acp` 时不可为 `null`，自定义预设（`presets[]`）及其他驱动允许省略或设为 `null` |
| `effort` | `string \| null` | `agy-acp` 仅限 `low \| medium \| high \| xhigh`（内置槽位不可为 `null`，自定义预设允许省略或设为 `null`）；其他驱动为 1–32 字符（`^[a-z0-9][a-z0-9._-]{0,31}$`）或 `null` |
| `mode` | `string \| null` | 可选驱动运行模式（仅 `schemaVersion: 2` 允许，1–64 字符 `^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$` 或 `null`，禁止 `any`/`all`，大小写不敏感）。三态语义：省略时 `agy-acp` 默认 `"auto"`（`codex-gpt`/`hermes-acp` 默认 `null`）；显式字符串按值协商，写任务请求宿主不支持的值会启前 `blocked/mode_unsupported` 并返回可用 `allowedValues`；显式 `null` 在 `agy-acp` 中沿用宿主当前默认模式且不主动下发切换（写任务若观测到宿主为 `plan`，仅记去重非阻断告警 `write_host_mode_plan`；隔离 `worktree` 零变更或原地写轮 `writeDenied > 0` 会触发 `write_delivery_unverified`，而原地 `direct` 零编辑且 `writeDenied === 0` 不会被该门禁拦截）；`hermes-acp` 将 `null` 等同省略，保持只读 `ask` 与写默认 `workspace_session` |
| `label` | `string` | 1–120 字符非空字符串（`gpt-expert` 保持 `codex-gpt` 时不可覆写） |
| `purposeHint` | `string` | 1–120 字符非空用途说明（`gpt-expert` 保持 `codex-gpt` 时不可覆写） |
| `enabled` | `boolean` | 默认 `true`；设为 `false` 时诚实拒绝派发，不静默替换 |
| `memoryScope` | `run \| case \| project \| worker \| null` | 记忆互斥域（`hermes-acp` 默认 `case`，其余默认 `null`） |
| `inlinePeer` | `boolean` | 默认：内置 ACP 槽 `true`，`gpt-expert` 与 `custom-*` 为 `false`；`codex-gpt` 设为 `true` 时，内置槽局部隔离（未禁用报 `worker_config_invalid`，显式 `enabled: false` 保持 `worker_disabled`），自定义预设跳过该项（再次点名报 `worker_preset_missing`） |

---

## 4. `workerWarnings` 常见告警排障与安全红线

配置校验采用**局部故障隔离**：非法内置槽局部隔离（未禁用报 `worker_config_invalid`，显式 `enabled: false` 保持 `worker_disabled`，绝不回落默认）、非法自定义预设跳过（再次点名报 `worker_preset_missing`），不影响其余合法配置。

| 真实告警标识（`workerWarnings`） | 触发原因与影响范围 | 处理方式 |
| :--- | :--- | :--- |
| `workers_config_invalid_json` / `workers_config_corrupt:root_not_object` | JSON 语法损坏或顶层非对象；整份回退上一有效快照或默认 4 档 | 校验 JSON 语法并确保顶层为 `{ ... }`，递增 `revision` |
| `workers_config_invalid:revision` / `workers_config_invalid:schemaVersion:<v>` | `revision < 1` 或 `schemaVersion` 非 `1`/`2`；整份回退 | 设 `"schemaVersion": 2` 与正整数 `revision` |
| `workers_config_too_large:<bytes>` / `workers_config_not_regular_file` / `workers_config_unreadable:<code>` | 文件超过 1 MiB、路径指向目录或权限不可读；整份回退 | 精简文件至 1 MiB 内并确认 `workers.json` 为普通 UTF-8 文件 |
| `invalid_driver_priority:fallback_default` / `v1_rejects_v2_field:driverPriority` | `driverPriority` 为空、含重复/未知驱动或在 v1 中使用；v2 仅回退默认顺序，v1 整份回退 | 升级到 `schemaVersion: 2`，仅填写合法且无重复的驱动 ID |
| `invalid_probe_timeout_ms:fallback_default` / `v1_rejects_v2_field:probeTimeoutMs` | `probeTimeoutMs` 非 `1000`–`60000` 安全整数或在 v1 中使用；v2 仅回退默认/环境变量超时，v1 整份回退 | 在 `schemaVersion: 2` 顶层填写 `1000`–`60000` 的整数毫秒值（例如 `15000` 或 `30000`），或删除该字段沿用默认 `15000` ms |
| `invalid_slot:<slotId>:<reason>` / `unknown_slot:<id>` | 单内置槽位含未知字段、非法 `model`/`effort`/`mode`/`label`/`purposeHint`、`agy_rebind_requires_model`/`agy_rebind_requires_effort`、`inline_peer_unsupported` 或 `gpt_expert_codex_label_immutable`；显式 `enabled: false` 保持禁用报 `worker_disabled`，未禁用则局部隔离该槽报 `worker_config_invalid`（绝不偷偷回落默认），不影响其余合法槽 | 按第 3 节修正该槽字段后递增 `revision` |
| `invalid_preset:<id>:<reason>` / `preset_limit_exceeded:<id>` | 单条预设 `id` 格式非法、字段非法或超出 16 条上限；仅跳过该条预设 | 确认 `id` 以 `custom-` 开头且不超过 16 条预设 |
| `duplicate_preset_id_group_disabled:<id>` | `presets[]` 中存在忽略大小写重复的预设 `id`；该重名组全部被禁用 | 删除或重命名冲突的 `custom-*` 预设使其大小写不敏感唯一 |

### 安全红线

- **只读热加载**：OVSR 仅读取 `workers.json`，绝不自动改写磁盘文件。
- **严禁写入凭据**：切勿在 `workers.json` 中填写 API Key、`~/.codex/auth.json`、`ANTIGRAVITY_CSRF_TOKEN` 或任何敏感凭据；认证统一继承本机宿主或 CLI 登录态。
- **Hermes 实证边界与排查**：
  - Hermes `edit_approval_policy="ask"` 仅拦截文件编辑类工具，不拦截一般 `terminal`/`execute_code`/`delegate_task`；如需强硬只读隔离，须在宿主配置 `platform_toolsets.acp` 并核实包含插件与 MCP 在内的最终暴露工具清单。
  - 若触发 `duplicate_action` / `trailing_content_after_action`，请排查宿主 `config.yaml` 的 `display.show_reasoning` 与运行时页脚是否写入正文（实时 `agent_thought_chunk` 思考帧本身安全不入正文）。
  - 显式 `hermesHome` 必须指向已完成初始化与认证的 Hermes 主目录，严禁指向空目录（否则易在插件扫描后导致 `session/new` 约 45s 超时挂起）。
