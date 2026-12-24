# Workers 配置参考（`workers.json` schemaVersion 2）

AGY Overseer Sidecar 以只读方式热加载 `PLUGIN_DATA/workers.json`（兼容 v1 内存只读归一化，不回写磁盘）。

## 三平级驱动类型

| 驱动 ID | 说明 |
| :--- | :--- |
| `agy-acp` | Antigravity ACP 协议驱动 |
| `codex-gpt` | Codex stdio 协议驱动（支持 `ephemeral` 三态控制） |
| `hermes-acp` | Hermes ACP 协议驱动（独立隔离变量与 `memoryKey` 互斥） |

## 最小示例（v2 权威结构）

> 顶层仅允许 `schemaVersion`、`revision`、`driverPriority`、`slots`、`presets`。注意内置槽 `gpt-expert` 在绑定 `codex-gpt` 时禁止覆写 `label` 或 `purposeHint`。

```json
{
  "schemaVersion": 2,
  "revision": 1,
  "driverPriority": ["agy-acp", "codex-gpt", "hermes-acp"],
  "slots": {
    "worker": {
      "adapter": "agy-acp",
      "model": "gemini-helium",
      "effort": "high",
      "label": "Worker",
      "purposeHint": "日常编码与快速协作主力",
      "enabled": true,
      "inlinePeer": true
    },
    "heavy-worker": {
      "adapter": "agy-acp",
      "model": "gemini-helium",
      "effort": "xhigh",
      "label": "Heavy Worker",
      "purposeHint": "高推理深度实现与复杂改动",
      "enabled": true,
      "inlinePeer": true
    },
    "agy-expert": {
      "adapter": "agy-acp",
      "model": "gemini-4-neon",
      "effort": "xhigh",
      "label": "AGY Expert",
      "purposeHint": "深度架构设计与疑难攻坚",
      "enabled": true,
      "inlinePeer": true
    },
    "gpt-expert": {
      "adapter": "codex-gpt",
      "enabled": true
    }
  },
  "presets": [
    {
      "id": "custom-hermes-analyst",
      "adapter": "hermes-acp",
      "label": "Hermes Analyst",
      "purposeHint": "长上下文分析与协作问答",
      "enabled": true,
      "memoryScope": "case",
      "inlinePeer": true
    }
  ]
}
```
