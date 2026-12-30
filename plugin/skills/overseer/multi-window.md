# OVSR 跨窗协作、邻居预查与盲审防剧透专题

> 返回主入口：[SKILL.md](./SKILL.md) · 热刷/排障与参数细则：[ops-and-params.md](./ops-and-params.md) · Worker 配置：[workers-config.md](./workers-config.md)

## 1. 完整邻居预查速查表与诚实边界

| 场景 | 最小 `overseer_query` 调用 | 核心核对点 |
| :--- | :--- | :--- |
| 同仓邻居 | `case_list(projectPath, state:"running", projection:"compact")`（按需补 `waiting`） | 查活跃/待决房间与 `conversationId` 前置协商 |
| 找持久席 | `workers(projectPath, keep:true, state:"idle", leased:false)` | 核 `workerId`/`conversationId`/`access`/`runtimeState`/`leasedCaseId`/`unresolvedRunIds` |
| 查写锁 | `projects(projectPath)`（默认 `full`，勿加 `compact`） | 看 `workspaces[]`：`ownerCaseId`/`writerRunId`/`checkoutRoot`/`kind` |
| `BUSY` 溯源 | 凭 `error.conflictingCaseIds`（或 `conflictingRunIds` 查 `status`）查 `case_status` | 取 `conversationId`、`activeRuns` 与 `unresolvedRunIds` 协商 |
| 热刷接管 | 无仓筛选 `projects(includeActivity:true, projection:"compact")`；`activeRuns>0` 查 `list(status:"running", projection:"compact")` | 验 `activeRuns===0`（空闲常驻席不阻重载）；跨版本查 `list(status:"unknown", projection:"full")` 核 `isUnresolvedUnknown` |
| 跨窗复盘 | `projects(projection:"compact")`（含 `callerConversationId`）→ `case_list`/`workers` → `case_detail`/`artifact` | 主轴仅逐层查控制面短回执与公开态（免分页读长正文）；符合来源资格的已公开长产物/帖子（盲审须经对应 `gather` 广播）经 `sources[]` 交本窗常驻只读 Worker，同 profile 目标 OVSR 已确认公开日志与 `worktree` 差异由其直读，未排除未广播盲卷或非 OVSR 历史的混合日志禁整卷交付 |

- **选型与软隔离**：查 `projects(projection:"compact", includeWorkers:true)` 选 `profile`，事后按 `executionSummary` 披露实跑档位。严分可发现 / 空闲 / 适合 / 获准：**默认不跨窗续问、借入或退役他窗空闲 `workerId`；经协商借用禁擅传 `keep:false` 变相退役**。
- **诚实边界**：仅覆同 profile 账本（`next`/`release` 物理隔离）；禁扫非 OVSR 历史；失联不推定让路，`conversationId` 非写锁或强停权。

## 2. 单 OVSR 主轴与 L3 外派兄弟支线委托 5 要素

- **外派前门禁**：按消费去向与验收带宽节制外派；先看邻居，获授权建兄弟会话时显式传 `model` 与工作区。
- **委托必写清 5 要素**：
  1. **主线与回邮**：服务主线与父窗 `callerConversationId`（缺不猜，**禁覆写入子窗 `conversationId`**）或显式移交；
  2. **意图与非目标**：意图终态、自治边界与非目标（探索允许证伪/暴露未知，旁路审计宜围绕稳定交付异步开展）；
  3. **坐标与依据**：工作区坐标与出发依据；
  4. **权限与单跳**：权限边界与默认单跳（未再授权禁级联）；
  5. **上报绊索**：产出 / 推翻假设 / 高危 / 阻塞 / 待决，禁无意义打卡。

## 3. 5 项回流、双向漂移与三档认知漏斗

- **5 项回流**：支线自闭局部核验，按需组合回报「交付结论 / 对主线影响 / 证据指针与验证边界（标 `live`/`frozen`/`unavailable` 与漂移影响）/ 待决与建议后果 / 写停占位现场」；证据按资格走 `sources[]` 或路径直达消费者，主轴做整合验收不重复同质审。
- **双向漂移**：双方发现推翻对方前提均主动通知并停旧前提动作（授权内自纠露缝，超权呈人）。
- **三档认知漏斗（信息重要性决定披露，授权边界决定请示）**：
  1. 授权内局部易逆无分歧 → 静默消化；
  2. 授权内改契约 / 改前提 / 有严肃分歧 / 实际验证缺口（漂移影响、覆盖不足或 `unavailable`，`live` 非缺口）→ 下次主线交接露缝披露（不索批、分歧保真）；
  3. 超权 / 红线 / 需宿主本人操作 → 行动前阻断请示（中转失值时提议移交 L4 或收回主轴）。
- **`ask_human` 诚实路由与迟到裁决**：区分旧授权自决（禁冒充新确认）、主轴取舍、呈人拍板与宿主操作；应用迟到裁决须同核 `expectedRevision` 与原问题 / 意图有效性。

## 4. 临时切窗、L4 移交、`S1→S2` 接棒与防线

- **切窗与移交**：临时切窗插话不推定移交（改向影响主线发范围通告）；仅人类明示改责才完全移交（停旧回邮，迟到回调默认静默终止）。
- **`S1→S2` 换窗接棒**：在既有交接载体分列「在途服务支线」与「已移交事项」——`S2` 仅接续前者并改址，`S1` 至多单次指路不续决；无案无线索时诚实标恢复缺口，禁盲重派写。
- **防乒乓与无复处理**：纯确认即止，2–3 轮未决呈人；探询无复先标未确认按需升级。
- **盲审 `gather` 广播防剧透**：`blindReviewPending:false` 不代表已公开；仅按对应 Q 的 `gather` 广播 `refPostId`/`replyPostIds` 排 `ask_gather` 转述，未广播 / 放弃盲 Q 禁跨窗或摘要剧透；直改与热刷前看邻居。
