---
name: overseer
description: OVSR V6 Worker-First 派发、持久探索、协作房间、盲审返工、邻居预查与跨窗派生手册。
---

# OVSR 手册

## 1. 按协作意图速查（最短调用路径）
**派发**指本窗调 Worker/协作房间，**派生**指授权开平级 OVSR 会话；按上下文判断派发、派生或子代理，拿不准再问。严格区分三类标识：`profile`（配置槽位，如 `agy-expert`/`gpt-expert`/`worker`）、`workerId`（运行期实例 `wrk-<uuid>`）、`memberId`（房内席位 ID）。

| 协作意图 | 推荐最短调用 | 核心要点 |
| :--- | :--- | :--- |
| 单发快做 / 一次性调研或写改 | `overseer_submit_wait({ requestId, brief, profile, purpose, projectPath })` | 默认 `keep:false`：干净完成后自动退役并保留归档工件；`purpose` 填 `research`/`review`/`implement` |
| 持久探索 / 跨轮连续续问 | `overseer_submit_wait({ requestId, brief, profile, purpose:"research", keep:true, projectPath })` | `keep:true` 无预算池上限；房外按 `workerId` 续问（省 `keep` 不退役，显式 `keep:false` 本轮后退役），阶段结束调 `overseer_dispatch({ action:"retire", requestId, workerId })` 清理持久目录并保工件 |
| 多席一次收集 / 独立盲审 | `overseer_submit_wait({ action:"open", requestId, brief, blind:true, projectPath, members })` | 省略 `policy` 为一次收集（`blind:true` 齐卷广播前物理隔离）；缺卷可同房 `step` 原 Q 补跑、局部 `publish:true` 或 `blind:true` 开 Q2 |
| 异构轮转讨论 / 方案会诊 | `overseer_submit_wait({ action:"open", requestId, policy:"round_robin", brief, projectPath, members })` | 默认首轮盲写后转公开轮转，默认 `end:"unanimous"`（参与席全员显式 `complete` 收敛，可选 `end:"explicit"` 与 `maxRounds`） |
| 写审闭环 / 自动或手动返工 | `overseer_submit_wait({ action:"open", requestId, policy:"verify_loop", brief, projectPath, members })` | `author/write` + 强制盲审 `reviewer/read`，默认 `maxReworks=0`；自动返工显式设 `maxReworks>0` 并留足 `maxRuns` |

**10 规范工具**：5 无头（`overseer_dispatch`/`overseer_case`/`overseer_query`/`overseer_stop`/`overseer_wait`）+ 2 增配（`overseer_open_board`/`overseer_submit_wait`）+ 3 看板（`overseer_board_list`/`overseer_board_detail`/`overseer_open_scene`）。

## 2. 审查选型、持久顾问、首审反馈与交接纪律
- **审查与持久 Worker 节奏**：
  1. **逐轮独立盲审**：`open(blind:true)` + 同房 `step(blind:true, message?)`，保持账本连续与盲审物理隔离；
  2. **持久探索与借入顾问**：`dispatch(keep:true)` 独立探索后，可在 `open` 或 `step(addMembers)` 传入 `workerId:"wrk-..."` 借入为公开只读席或 `round_robin` 待命 `advisor`（首波限只读非盲席，走回合末 `ovsr-action: ask_peer`、不走轮内 `ovsr-peer`）；借入期间房外直派与 `retire` 均拒收 `BUSY/worker_leased`；移出席位或 `close` 自动归还租约且不删其持久目录，可继续房外续问，阶段结束再 `retire`；**持久 Worker 跨轮/跨房须核实当前工作树实际代码状态，勿仅凭历史记忆推断**；
  3. **写审闭环预算估算**：`verify_loop` 首轮需 `1(写) + reviewers.length(审)`，每次自动返工另需 `1 + reviewers.length`，按 `maxReworks` 留足 `maxRuns`；若写后预算耗尽，直接 `step({ extraRuns })` 对 `current_v` 发起盲审不重复写。
- **首审反馈要求**（独立首审附 `brief` 末，`verify_loop` 放共享 `brief` 末，R2+ 复审免重复附）：
  > **【仅评审席首次评审适用】** 每条阻塞给出 `文件:行号`、可达反例与违反的行为契约。涉及判定边界时，点明一个应得相反结果的相邻可达场景。涉及跨层消费或对称入口时，指出关键消费点及验收盲区（如有）。只述应达结果，不代写实现。测试仅在有失真、未命中或假绿证据时简述并附位置。非阻塞每条至多一句，免列测试评分表及逐项通过记录，简述核验边界。
- **协调者“3 不写”与简报**：`brief`/`step.message` 禁手写 `ovsr-action` JSON、禁代写实现、禁塞冗余全文（多文件传 `entryPaths`）；宿主直改送复审前须同等自检并验过对侧合法行为。
- **跨案交接（`sources[]` / `sourceRunId`）**：多源确定性交接传 `sources[]`（1–8 项 `{caseId}`/`{runId,mode?}`/`{postId}`，与 `sourceRunId`/`sourceMode` 互斥，受理即冻结，`verify_loop` 仅生产席消费，单件 64 KiB / 合计 128 KiB）；单源兼容传 `sourceRunId` + `sourceMode:"default"|"changes"`；盲审勿传带作者结论的上游报告。
- **`imagePaths` 能力感知**：单发或主流程参与席全不支持图片时拒收；混排至少 1 席支持则建房，支持席收图，不支持席剥离并首轮收 `[未附图片附件说明]`。

## 3. 跨仓路径、目录选型、Worker 发现与邻居预查
- **跨仓防误派**：`overseer_query(view:"projects")` 仅为**历史登记项目列表**，非当前工作区，切勿把首项当当前仓。仅唯一单根工作区可省路径；多仓根仅用于跨仓会议，具体业务仓必传绝对 `projectPath`（或 `file://` URI，遇 `WORKSPACE_REQUIRED`/`WORKSPACE_AMBIGUOUS` 补传原号重试）。
- **配置目录 vs 运行期 Worker 发现**：发起前查 `projects(projection:"compact", includeWorkers:true)` 选配置槽位 `profile` 并尊用户指定（`null` 沿默认）；查 `query(view:"workers", projectPath, state:"idle", leased:false)` 发现可续问或借入的空闲持久 `workerId`；事后按 `executionSummary` 披露实跑档位；改 `workers.json` 见 [workers-config.md](./workers-config.md)。
- **共享资源邻居预查（最小只读路径）**：

| 场景 | 最小 `overseer_query` 调用 | 核心核对点 |
| :--- | :--- | :--- |
| 同仓看邻居 | `case_list(projectPath, state:"running", projection:"compact")`（按需补 `waiting`） | 查活跃/待决房间与 `conversationId`，将协商前置到撞 `BUSY` 前 |
| 找持久 Worker | `workers(projectPath, keep:true, state:"idle", leased:false)` | 核 `workerId`、`runtimeState`、`leasedCaseId`、`unresolvedRunIds`，按需续问/借入/退役 |
| 查写锁归属 | `projects(projectPath)`（默认 `full`，勿加 `compact`） | 看 `workspaces[]`：`ownerCaseId`/`writerRunId`/`checkoutRoot`/`kind` |
| 撞 `BUSY` 溯源 | 凭 `error.code==="BUSY"` 的 `error.conflictingCaseIds`（或 `error.conflictingRunIds` 查 `status(runId)` 取 `caseId`）查 `case_status(caseId)` | 取 `conversationId`、`activeRuns` 与 `unresolvedRunIds` 协商交还 |
| 热刷与接管 | 无仓筛选 `projects(includeActivity:true, projection:"compact")`；`activeRuns>0` 再查 `list(status:"running", projection:"compact")` | 先验同 profile `activeRuns===0`（空闲持久 Worker 不阻塞重载）；跨版本另查 `list(status:"unknown", projection:"full")` 核 `isUnresolvedUnknown`，有未释放项禁接管 |
| 跨会话复盘 | `projects(projection:"compact")`（含 `callerConversationId`）→ `case_list`/`workers` → `case_detail`/`artifact` | 逐层只读回溯账本与产物 |

- **诚实边界**：仅覆盖同 profile 账本（`next`/`release` 隔离）；禁扫非 OVSR 历史；失联不推定让路，`conversationId` 非写锁或强停授权。

## 4. 跨窗派生（平级会话）与软约束防线
- **跨窗派生与回调**：先按第 3 节看邻居；获用户授权后按宿主跨窗能力建兄弟会话，显式传 `model` 与项目/工作区；需回报时首条 prompt 写父窗非空会话 ID（查 `projects(projection:"compact").callerConversationId`，缺不猜）与触发条件，**禁把来源 ID 覆写入子窗新案 `conversationId`**；首条委托仅传路径、文件指针、目标与验收，子窗默认叶节点禁级联开窗；仅阶段产出、遇阻或拍板时单次回调。
- **软约束防线**：
  - **防乒乓/活锁**：有新事实、状态变更或待决项才回 `send_message`，纯确认即止；2–3 轮未决交用户拍板；
  - **防压缩失忆**：持久约定落既有活载体；动工或提交前以 `git status`/`git diff` 核实实态；
  - **盲审防剧透**：`blindReviewPending:false` 不代表已公开。仅按对应 Q 的 `gather` 广播选中集转述（核 `refPostId` 与 `payload.replyPostIds`，排 `ask_gather`）；未广播盲卷与放弃盲 Q 禁跨窗剧透；
  - **直改与热刷**：原生编辑绕过写锁，动共享仓、热刷或跨版本覆盖前均按第 3 节预检。

## 5. 并发、`worktree` 授权、Codex 策略与 `mode` 区分
- **并发与工作树**：只读并行，同检出写冲突按 `BUSY` 避让；返工与复核支持 `workspace:{ mode:"reuse", workspaceId }` 复挂（子目录 > 仓根 `.` > 省略回落冻结坐标）。**新建 `worktree` 须经用户授权**，清理、合并与推送由用户决定。
- **Codex `ephemeral`**：按生效 `adapter:"codex-gpt"` 触发（`ephemeral:true` 与 `threadId`、`keep:true` 均互斥；纯 ACP 不可传 `ephemeral`）；单发（`keep:false`）与非盲收集默认 `true`，`keep:true` 持久 Worker、借入持久席与 `round_robin`/作者主线程默认持久；独立盲审与内联 `ask_reply` 隔离。
- **顶层 `mode` vs `workspace.mode`**：`workspace.mode` 控工作树；`overseer_dispatch` 顶层 `mode` 仅控驱动运行模式（禁传 `any`/`all`），协作房间在 `members[i].mode` 指定。

## 6. 幂等、5 态等待、`step` 推演、停稳核查与显式收尾
- **幂等与写后不确定**：写操作分配唯一 `requestId`（避开 `salon.`）；遇 `reason:"write_uncertain"` 按返回 `next` 核实（`query_request` 查 `query(view:"request")`，`query_status` 查状态，禁盲重投）。
- **5 态等待与追踪映射**：统一用 `overseer_submit_wait` / `overseer_wait`（5 态：`pending`/`standby`/`settled`/`superseded`/`error`）。`overseer_dispatch`（单发/持久新建与续问）统一按 `runId` 追踪，收敛态 `settled` 并透出 `workerId` 与 `revision`；`overseer_case(open)` 与启动执行的 `step` 按 `<caseId>.s<segment>` 追踪；纯变更 `step`（仅调席/纯 `publish`/非直评补预算，回执 `executed:false`）经 `submit_wait` 提交直接同步返回回执，**绝不等待旧段**。
- **房间控制（`open`/`step`/`close`）与停机**：控制操作携带最新 `expectedRevision`（新建 `maxRuns` 1..64）。`step` 支持 `addMembers`/`removeMembers`（禁复用已移除 `memberId`，移出借入 Worker 自动归还）、`extraRuns`、`publish:true`（零在途且 `>=1` 有效回复局部公开并封口旧 Q）、`blind:true`（开新 Q2，放弃旧 Q 永不解封）、`next`（`continue`/`retry`/`review`/`rework`）与 `message`（缺卷原 Q 补跑禁注新 `message`，`round_robin` 附非空 `message` 自动清本轮旧票）。`overseer_stop` 支持 `runId`、`workerId`（精准停单席不波及同房兄弟）或 `caseId`。
- **闭房门禁与停稳核查 `release` 清单**：`close` 强制核验全房零未释放 Run 占位后方可关闭并归还借入 Worker（`close.reason` 填短令牌、总结写 `close.summary`）；遇 `unknown` 占位须先通过 `overseer_stop` 与进程/状态核查**人工确认底层进程彻底停稳**，再调用统一 `overseer_dispatch({ action:"release", requestId, runId, reason?, note? })` 释放房内或房外占位。
