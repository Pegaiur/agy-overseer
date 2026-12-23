# Workers 配置参考（`workers.json` schemaVersion 2）

AGY Overseer Sidecar 以只读方式热加载 `PLUGIN_DATA/workers.json`（兼容 v1 内存只读归一化，不回写磁盘）。

## 三平级驱动类型

| 驱动 ID | 说明 |
| :--- | :--- |
| `agy-acp` | Antigravity ACP 协议驱动 |
| `codex-gpt` | Codex stdio 协议驱动（支持 `ephemeral` 三态控制） |
| `hermes-acp` | Hermes ACP 协议驱动（独立隔离变量与 `memoryKey` 互斥） |

## 最小示例

```json
{
  "schemaVersion": 2,
  "workers": [
    {
      "id": "worker-1",
      "driver": "agy-acp",
      "label": "Default ACP Worker"
    }
  ]
}
```
