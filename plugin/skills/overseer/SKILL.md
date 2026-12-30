---
name: overseer
description: OVSR V6 单主轴协作、常驻探索、动态房间、盲审返工、邻居预查与跨窗派生手册。
---

# OVSR 手册

## 1. 四层协作意图速查（最短调用路径）
遵循**单 OVSR 主轴对人负责**四层分工：**L1 就地做**（紧耦合人类意图/全局综合）、**L2 本窗派发 Worker/动态房间**（优先室内）、**L3 授权派生服务主线的兄弟 OVSR**（需独立协调与左移核验且免高频直聊）、**L4 人类明示改责的完全移交**。**派发**指本窗调 Worker/房间，**派生**指另开平级 OVSR，拿不准再问。严分 `profile`（槽位）、`workerId`（`wrk-<uuid>`）与 `memberId`（房内席位）。

| 协作意图 | 推荐最短调用 | 核心要点 |
| :--- | :--- | :--- |
| 常驻探索 / 显式查询（查询默认首推） | `overseer_submit_wait({ requestId, brief, profile, purpose:"research", keep:true, projectPath })` | **显式查询优先 `view:"workers"` 复用本会话同仓只读空闲席（核 `access:"read"`），无则主动 `keep:true`**（无预算池）；`profile:"worker"` 查代码必传 `purpose:"research"`（否则默认可写）；按 `workerId` 续问**禁传 `projectPath`/`profile`**（省 `keep` 不退役，`keep:false` 干净终态后退役），阶段末 `overseer_dispatch({ action:"retire", requestId, workerId })` |
| 单发一次性任务 | `overseer_submit_wait({ requestId, brief, profile, purpose, projectPath })` | 默认 `keep:false`（干净完成自动退役保工件），仅用于一次性写改、独立复核或用完即弃杂活；`purpose` 填 `research`/`review`/`implement` |
| 动态调席 / 借入顾问 | `overseer_submit_wait({ action:"step", requestId, caseId, expectedRevision, addMembers:[{ id, role:"advisor", access:"read", workerId:"wrk-..." }] })` | 借入常驻席当公开席或 `advisor` 免带话（非 `round_robin` 房提问席建房须显式配 `canAsk`）；按需 `addMembers`/`removeMembers` 扩缩，工作组留 `waiting` 复用 |
| 多席收集 / 独立盲审 | `overseer_submit_wait({ action:"open", requestId, brief, blind:true, projectPath, members })` | 省略 `policy` 为一次收集（`blind:true` 广播前隔离）；缺卷可同房 `step` 补跑、局部 `publish:true` 或 `blind:true` 开 Q2 |
| 异构轮转讨论 | `overseer_submit_wait({ action:"open", requestId, policy:"round_robin", brief, projectPath, members })` | 默认首轮盲写转公开轮转，`end:"unanimous"` 全员显式 `complete` 收敛（可选 `end:"explicit"` 与 `maxRounds`） |
| 写审闭环 / 返工 | `overseer_submit_wait({ action:"open", requestId, policy:"verify_loop", brief, projectPath, members })` | `author/write` + 盲审 `reviewer/read`，默认 `maxReworks=0`；自动返工设 `maxReworks>0` 并留足 `maxRuns` |

**10 工具**：5 无头（`dispatch`/`case`/`query`/`stop`/`wait`）+ 2 增配（`open_board`/`submit_wait`）+ 3 看板（`board_list`/`board_detail`/`open_scene`），前缀 `overseer_`。

## 2. 常驻探索与动态房间节奏、审查选型与交接纪律
- **推荐节奏**：显式查询先复用只读空闲 `workerId` 或开 `keep:true` + `purpose:"research"` → 升级讨论/写审借入当公开席或待命 `advisor` 免带话（首波限只读非盲，走回合末 `ask_peer` 不走轮内；`round_robin` 正席默认可问，`verify_loop` 等提问席建房须显式配 `canAsk`（`true`/白名单）；借入期房外直派/`retire` 拒 `BUSY/worker_leased`）→ 按需 `step(addMembers/removeMembers)` 扩缩，长任务留 `waiting` 供 `step(next:"rework")` 复用 → 移出或 `close` 自动归还且保持久目录可续问 → 阶段末 `close`/`retire`；**持久席跨轮/跨房须核实工作树实态，禁凭记忆**。
- **审查与预算**：逐轮盲审用 `open(blind:true)` + `step(blind:true, message?)`；`verify_loop` 首轮及每次自动返工各需 `1 + reviewers.length`，写后预算耗尽 `step({ extraRuns })` 直评 `current_v` 不重写。
- **首审反馈要求**（独立首审附 `brief` 末，`verify_loop` 放共享 `brief` 末，R2+ 免重附）：
  > **【仅评审席首次评审适用】** 每条阻塞给出 `文件:行号`、可达反例与违反的行为契约。涉及判定边界时，点明一个应得相反结果的相邻可达场景。涉及跨层消费或对称入口时，指出关键消费点及验收盲区（如有）。只述应达结果，不代写实现。测试仅在有失真、未命中或假绿证据时简述并附位置。非阻塞每条至多一句，免列测试评分表及逐项通过记录，简述核验边界。
- **“3 不写”与交接**：`brief`/`step.message` 禁写 `ovsr-action` JSON、禁代写实现、禁塞全文（多文件传 `entryPaths`，仅定位不保冻结或中立）；直改送审前须自检并验对侧合法行为。多源按来源资格传 `sources[]`（1–8 项 `{caseId}`/`{runId,mode?}`/`{postId}`，与 `sourceRunId`/`sourceMode` 互斥，受理冻结，`verify_loop` 仅生产席消费，64/128 KiB；符合原检出坐标的独立 worktree 可用 `mode:"changes"`）；单源兼容 `sourceRunId` + `sourceMode:"default"|"changes"`；盲审勿传作者结论。
- **`imagePaths`**：参与席全不支持图片时拒收；混排至少 1 席支持则建房，支持席收图，不支持席剥离并首轮收 `[未附图片附件说明]`。

## 3. 跨仓路径、目录选型、Worker 发现与邻居预查
- **跨仓防误派**：`overseer_query(view:"projects")` 仅为**历史登记项目列表**，非当前工作区，勿把首项当当前仓。仅单根可省路径；多仓根仅用于跨仓会议，业务仓必传绝对 `projectPath`（或 `file://` URI，遇 `WORKSPACE_REQUIRED`/`WORKSPACE_AMBIGUOUS` 原号重试）。
- **选型与软隔离**：查 `projects(projection:"compact", includeWorkers:true)` 选 `profile`（配置见 [workers-config.md](./workers-config.md)），查 `workers(projectPath, keep:true, state:"idle", leased:false)` 找空闲 `workerId`，事后按 `executionSummary` 披露实跑档位。严分可发现/空闲/适合/获准：**默认不跨窗续问、借入或退役他窗空闲 `workerId`；经协商借用禁擅传 `keep:false` 变相退役**。
- **邻居预查（最小只读路径）**：

| 场景 | 最小 `overseer_query` 调用 | 核心核对点 |
| :--- | :--- | :--- |
| 同仓邻居 | `case_list(projectPath, state:"running", projection:"compact")`（按需补 `waiting`） | 查活跃/待决房间与 `conversationId` 前置协商 |
| 找持久席 | `workers(projectPath, keep:true, state:"idle", leased:false)` | 核 `workerId`/`conversationId`/`access`/`runtimeState`/`leasedCaseId`/`unresolvedRunIds` |
| 查写锁 | `projects(projectPath)`（默认 `full`，勿加 `compact`） | 看 `workspaces[]`：`ownerCaseId`/`writerRunId`/`checkoutRoot`/`kind` |
| `BUSY` 溯源 | 凭 `error.conflictingCaseIds`（或 `conflictingRunIds` 查 `status`）查 `case_status` | 取 `conversationId`、`activeRuns` 与 `unresolvedRunIds` 协商 |
| 热刷接管 | 无仓筛选 `projects(includeActivity:true, projection:"compact")`；`activeRuns>0` 查 `list(status:"running", projection:"compact")` | 验 `activeRuns===0`（空闲常驻席不阻重载）；跨版本查 `list(status:"unknown", projection:"full")` 核 `isUnresolvedUnknown` |
| 跨窗复盘 | `projects(projection:"compact")`（含 `callerConversationId`）→ `case_list`/`workers` → `case_detail`/`artifact` | 逐层只读回溯账本与产物 |

- **诚实边界**：仅覆同 profile 账本（`next`/`release` 隔离）；禁扫非 OVSR 历史；失联不推定让路，`conversationId` 非写锁或强停权。

## 4. 单 OVSR 主轴、外派兄弟支线与人类交接集中性
- **外派与委托**：按消费去向与验收带宽节制外派；先看邻居，获授权建兄弟会话显式传 `model` 与工作区。委托写清：① 服务主线与父窗 `callerConversationId`（缺不猜，**禁覆写入子窗 `conversationId`**）或显式移交；② 意图终态、自治边界与非目标（探索允许证伪/暴露未知，旁路审计宜围绕稳定交付异步开展）；③ 坐标与出发依据；④ 权限与默认单跳（未再授权禁级联）；⑤ 上报绊索（产出/推翻假设/高危/阻塞/待决，禁打卡）。
- **5 项回流与双向漂移**：支线自闭局部核验，按需组合回报「交付结论 / 对主线影响 / 证据指针与验证边界（标 `live`/`frozen`/`unavailable` 与漂移影响）/ 待决与建议后果 / 写停占位现场」；证据按资格走 `sources[]` 或路径直达消费者，主轴做整合验收不重复同质审；双方发现推翻对方前提均主动通知并停旧前提动作（授权内自纠露缝，超权呈人）。
- **三档认知漏斗与 `ask_human`**：**信息重要性决定披露，授权边界决定请示**——① 授权内局部易逆无分歧 → 静默消化；② 授权内改契约/改前提/有严肃分歧/实际验证缺口（漂移影响、覆盖不足或 `unavailable`，`live` 非缺口）→ 下次主线交接露缝披露（不索批、分歧保真）；③ 超权/红线/需宿主本人操作 → 行动前阻断请示（中转失值时提议移交 L4 或收回主轴）。`ask_human` 区分旧授权自决（禁冒充新确认）、主轴取舍、呈人拍板与宿主操作；应用迟到裁决须同核 `expectedRevision` 与原问题/意图有效性。
- **移交、换窗接棒与防线**：临时切窗插话不推定移交（改向影响主线发范围通告）；仅人类明示改责才完全移交（停旧回邮，迟到回调默认静默终止）。换窗接棒（`S1→S2`）在既有交接载体分列「在途服务支线」与「已移交事项」（`S2` 仅接续前者并改址，`S1` 至多单次指路不续决；无案无线索时诚实标恢复缺口，禁盲重派写）。防乒乓（纯确认即止，2–3 轮未决呈人），探询无复先标未确认按需升级；盲审防剧透（`blindReviewPending:false` 不代表已公开，仅按对应 Q 的 `gather` 广播 `refPostId`/`replyPostIds` 排 `ask_gather` 转述，未广播/放弃盲 Q 禁跨窗或摘要剧透）；直改与热刷前看邻居。

## 5. 并发、`worktree`、Codex 策略与 `mode`
- **并发与工作树**：只读并行，写冲突按 `BUSY` 避让；返工/复核支持 `workspace:{ mode:"reuse", workspaceId }`（子目录 > 仓根 `.` > 冻结坐标）。**新建 `worktree` 先经授权**，清理/合并/推送由用户决定。
- **Codex `ephemeral`**：仅 `adapter:"codex-gpt"` 生效（`ephemeral:true` 与 `threadId`/`keep:true` 互斥；纯 ACP 不可传 `ephemeral`）；单发与非盲收集默认 `true`，`keep:true` 常驻席、借入席与 `round_robin`/作者默认持久；盲审与内联 `ask_reply` 隔离。
- **`mode` 区分**：`workspace.mode` 控工作树；`overseer_dispatch` 顶层 `mode` 控驱动模式（禁 `any`/`all`），房间配 `members[i].mode`。

## 6. 幂等、5 态等待、`step` 与显式收尾
- **幂等与等待**：写配唯一 `requestId`（避 `salon.`）；遇 `reason:"write_uncertain"` 按 `next` 核实（`query_request` 查 `query(view:"request")`，`query_status` 查状态，禁盲重投）。用 `overseer_submit_wait`/`overseer_wait`（5 态 `pending`/`standby`/`settled`/`superseded`/`error`）：`overseer_dispatch` 追 `runId`（`settled` 附 `workerId`/`revision`）；`open`/执行 `step` 追 `<caseId>.s<segment>`；纯变更 `step`（`executed:false`）同步返回不待旧段。
- **控制与收尾**：`step`/`close` 带 `expectedRevision`（`maxRuns` 1..64）。`step` 支持 `addMembers`/`removeMembers`（禁复用旧 `memberId`，移出归还）、`extraRuns`、`publish:true`（零在途且 `>=1` 回复局部公开封口旧 Q）、`blind:true`（开 Q2，旧 Q 永不解封）、`next`（`continue`/`retry`/`review`/`rework`）与 `message`（缺卷补跑禁注新 `message`，`round_robin` 非空 `message` 清旧票）。`overseer_stop` 支持 `runId`/`workerId`（单席）/`caseId`。`close` 核零未释放 Run 后归还借入席（`reason` 短令牌、`summary` 总结）；`unknown` 先 `overseer_stop` 并**人工确认停稳**再调 `overseer_dispatch({ action:"release", requestId, runId, reason?, note? })`。
