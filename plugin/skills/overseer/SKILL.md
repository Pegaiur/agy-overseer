---
name: overseer
description: OVSR 派发、待命查询席、派生平级会话、盲审返工、邻居预查与收尾。
---

# OVSR 手册

## 1. 按协作意图速查（最短调用路径）
**派发**指本窗调 Worker/Case，**派生**指授权开平级 OVSR 会话；按上下文判断派发、派生或子代理，拿不准再问。

| 协作意图 | 推荐最短调用 | 核心要点 |
| :--- | :--- | :--- |
| 单席快做 / 调研 / 评审 | `overseer_submit_wait({ requestId, brief, workerId, purpose, projectPath })` | 省参直发，`purpose` 按需填 `research`/`review`/`implement`（单发也兼容 `prompt`） |
| 多轮只读探索 / 待命席 | `overseer_submit_wait({ requestId, brief, workerId, purpose:"research", retention:"standby", projectPath })` | 仅 `single` 只读、非 `worktree`、`agy-acp`/`codex-gpt`（默认 `maxRuns=16`）；同检出预计多轮只读探索时首派设 `retention:"standby"`，收到 `standby_ready` 直接消费结果无需闭案，续问凭最新 `revision` 调 `resume(message)`，阶段结束再 `close`；一次性查询沿用默认关闭 |
| 多席独立核验 / 盲审 | `overseer_submit_wait({ action:"start", requestId, template:"consult", independentReview:true, brief, projectPath, members })` | 全员只读并行、齐卷广播前物理隔离；缺卷可同案 `resume` 补跑或局部公开 |
| 异构圆桌讨论 / 方案会诊 | `overseer_submit_wait({ action:"start", requestId, template:"salon", brief, projectPath, members })` | 首轮盲写后转公开轮转，默认 `salonEnd:"unanimous"` 全员显式 `complete` 收敛 |
| 写审自动闭环 / 原树返工 | `overseer_submit_wait({ action:"start", requestId, template:"review_loop", brief, projectPath, members })` | `author/write` + 强制盲审 `reviewer/read`，默认 `maxReworks=0`，按需传 `>0` |

**10 规范工具**：5 无头（`overseer_dispatch`/`overseer_case`/`overseer_query`/`overseer_stop`/`overseer_wait`）+ 2 增配（`overseer_open_board`/`overseer_submit_wait`）+ 3 看板（`overseer_board_list`/`overseer_board_detail`/`overseer_open_scene`）。

## 2. 三类审查选型、首审反馈与交接纪律
- **三类审查选型速查**：
  1. **逐轮独立盲审**：`consult(independentReview:true)` + 同案 `resume(next:"review", message)`，保持账本连续与盲审隔离；完整广播后若需原审席增量复核，显式传 `resume(historyScope:"self_only", targetMembers, message)`（5 类 Fail-Closed 拒链，禁注他席答卷与 `messageScope:"public"`）；
  2. **同席非盲续核小修（角色/新线程独立）**：单席 `consult(independentReview:false)` + `resume(next:"continue", message)`（`codex-gpt` 显式 `ephemeral:false`，纯 ACP 不可传 `ephemeral`；`agy-acp` 自动复用，`hermes-acp` 不支持；仅复用成功走 `delta`）；
  3. **交付即审且验收稳定**：`review_loop`（默认 `maxReworks=0`，自动返工显式传 `>0` 且余量 `>= 1 + reviewers.length`）。
- **首审反馈要求**（独立首审附 `brief` 末，`review_loop` 放共享 `brief` 末，R2+ 复审免重复附）：
  > **【仅评审席首次评审适用】** 每条阻塞给出 `文件:行号`、可达反例与违反的行为契约。涉及判定边界时，点明一个应得相反结果的相邻可达场景。涉及跨层消费或对称入口时，指出关键消费点及验收盲区（如有）。只述应达结果，不代写实现。测试仅在有失真、未命中或假绿证据时简述并附位置。非阻塞每条至多一句，免列测试评分表及逐项通过记录，简述核验边界。
- **协调者“3 不写”与一等指令**：`brief`/`resume.message` 禁手写 `ovsr-action` JSON、禁代写实现、禁塞冗余上下文（多文件传 `entryPaths`）；宿主指令经 `resume(message, messageScope?)` 一等落盘（`turn` 仅本轮 / `public` 后续非盲公开链且清 `salon` 旧票 / `brief` 进新盲 `Q2` 不覆写 `cases.brief`；单条完整 16,384 字）。宿主直改送复审前须同等自检并验过对侧合法行为。
- **`advisor` 顾问**：含正席 `salon` 中 `role:"advisor"`（`read`）不轮转不计票，仅答正席 `ovsr-peer/ask_peer` 或回合末 `ovsr-action: ask_peer`（全顾问则全员参与）；必发声配 `expert`/`peer`，待命席须在简报明示触发点并附自足背景与 `refs`。
- **跨案交接（`sources[]` / `sourceRunId`）**：多源确定性交接传 `sources[]`（1–8 项 `{caseId}`/`{runId,mode?}`/`{postId}`，与 `sourceRunId`/`sourceMode` 互斥，首次受理即冻结，`review_loop` 仅生产席消费，单件 64 KiB / 合计 128 KiB 超限建树前 `TOO_LARGE`）；单源兼容传 `sourceRunId` + `sourceMode:"default"|"changes"`；盲审勿传带作者结论的上游报告。
- **`imagePaths` 能力感知**：参与席（不含待命 `advisor`）全不支持图片时拒收；混排至少 1 席支持则建案，支持席收图，不支持席剥离并首轮收 `[未附图片附件说明]`。

## 3. 跨仓路径、目录选型与邻居预查
- **跨仓防误派**：`overseer_query(view:"projects")` 仅为**历史登记项目列表**，非当前工作区，勿误把首项当当前仓。仅唯一单根工作区可省路径；多仓根仅用于跨仓会议，具体业务仓必传绝对 `projectPath`（或 `file://` URI，遇 `WORKSPACE_REQUIRED`/`WORKSPACE_AMBIGUOUS` 补传原号重试）。
- **目录选型与简报**：发起前查 `projects(projection:"compact", includeWorkers:true)` 核对可用槽位并尊用户指定（`null` 沿默认）；`brief` 给齐目标、验收与骨架，多文件传 `entryPaths`；事后按 `executionSummary` 披露实跑档位；改 `workers.json` 或排 `workerWarnings` 见 [workers-config.md](./workers-config.md)。
- **共享资源邻居预查与待命席发现（最小只读路径）**：

| 场景 | 最小 `overseer_query` 调用 | 核心核对点 |
| :--- | :--- | :--- |
| 同仓看邻居 | `case_list(projectPath, state:"running", projection:"compact")`（按需补 `waiting`） | 查活跃/待决 Case 与 `conversationId`，将协商前置到撞 `BUSY` 前 |
| 找待命查询席 | `projects(projectPath, includeActivity:true, projection:"compact")` | 看有界 `standbySeats[]`（上限 8 席，已核实 `standby_ready` 且零活跃/零 `unknown`），直接凭 `caseId`+`revision` 续问 |
| 查写锁归属 | `projects(projectPath)`（默认 `full`，勿加 `compact`） | 看 `workspaces[]`：`ownerCaseId`/`writerRunId`/`checkoutRoot`/`kind` |
| 撞 `BUSY` 溯源 | 凭 `error.code==="BUSY"` 的 `error.conflictingCaseIds`（或 `error.conflictingRunIds` 查 `status(runId)` 取 `caseId`）查 `case_status(caseId)` | 取 `conversationId`、`activeRuns` 与 `unresolvedRunIds` 协商交还 |
| 热刷与接管 | 无仓筛选 `projects(includeActivity:true, projection:"compact")`；`activeRuns>0` 再查 `list(status:"running", projection:"compact")` | 先验同 profile `activeRuns===0`（待命席不阻塞重载）；跨版本另查 `list(status:"unknown", projection:"full")` 核 `isUnresolvedUnknown`，有未释放项禁接管 |
| 跨会话复盘 | `projects(projection:"compact")`（含 `callerConversationId`）→ `case_list(projectPath, conversationId?)` → `case_detail`/`artifact` | 逐层只读回溯账本与产物 |

- **诚实边界**：仅覆盖同 profile 账本（`next`/`release` 隔离）；禁扫非 OVSR 历史；失联不推定让路，`conversationId` 非写锁或强停授权。

## 4. 跨窗派生（平级会话）与软约束防线
- **跨窗派生与回调（纯 Skill 范式）**：
  1. **预查与授权**：先按第 3 节看邻居；获用户授权后按宿主跨窗能力建兄弟会话，显式传 `model` 与项目/工作区；
  2. **回邮不覆写归属**：需回报时首条 prompt 写父窗非空会话 ID（查 `projects(projection:"compact").callerConversationId`，缺不猜）与触发条件；**禁将来源 ID 覆写入子窗新案 `conversationId`**（防看板串台）；
  3. **指针与叶节点**：首条委托仅传路径、文件指针、目标与验收（需复挂才附 `workspaceId`）；子窗默认叶节点，未再授权禁级联开窗；
  4. **回调与无焦点**：仅阶段产出、遇阻或拍板时单次回调；后台子窗缺 Hub 焦点致内置 `browser` 报错即报阻塞转离线或交前台。
- **软约束防线**：
  - **防乒乓/活锁**：有新事实、状态变更或待决项才回 `send_message`，纯确认即止；2–3 轮未决交用户拍板；
  - **防压缩失忆**：持久约定落既有活载体（Plan/Notes/已有文档）；动工或提交前以 `git status`/`git diff` 核实实态；
  - **盲审防剧透**：`blindReviewPending:false` 不代表已公开。仅按对应 Q 的 `gather` 广播选中集转述（核 `refPostId` 与 `payload.replyPostIds`，排 `ask_gather`）；未广播盲卷禁跨窗剧透；
  - **直改与热刷**：原生编辑绕过写锁，动共享仓、热刷或跨版本覆盖前均按第 3 节预检。

## 5. 并发、worktree 授权与 Codex 临时策略
- **并发与工作树**：只读并行，同检出写冲突按 `BUSY` 避让；返工与复核支持 `workspace:{ mode:"reuse", workspaceId }` 复挂（子目录 > 仓根 `.` > 省略回落冻结坐标）。**新建 `worktree` 须经用户授权**，清理、合并与推送由用户决定。
- **Codex `ephemeral`**：按生效 `adapter:"codex-gpt"` 触发（`true` 与 `threadId` 互斥，`false` 可同传）；普通 `single`/非盲 `consult` 默认 `true`，`retention:"standby"` 默认持久（`ephemeral:false` 且禁传 `ephemeral:true`）；`salon` 与作者主线程默认持久；独立盲审首轮走隔离持久 seed（供广播后 `self_only`），显式重试/补跑与 `ask_reply` 恒临时。
- **顶层 `mode` vs `workspace.mode`**：`workspace.mode` 控工作树；顶层 `mode` 为驱动模式，仅单发无 `members` 可用且禁 `any`/`all`，多成员配 `members[i].mode`。

## 6. 幂等、5 态等待、盲审与显式收尾
- **幂等与写后不确定**：写操作分配唯一 `requestId`（避开 `salon.`）；遇 `reason:"write_uncertain"` 按返回 `next` 核实（`query_request` 查 `query(view:"request")`，`query_status` 查状态，禁盲重投）。
- **5 态阻塞等待与轮内同伴**：统一用 `overseer_submit_wait` / `overseer_wait`（5 态：`pending`/`standby`/`settled`/`superseded`/`error`；全部 `waiting` 映为 `standby` 附 `exit`、按需 `activeRunCount` 与 `unresolvedRunIds`，`retention:"standby"` 统一追踪 Case 段：`submit_wait` 首派/重放保留 `receipt.runId`，`wait(requestIds)` 经 `aliases` 关联且无 `receipt`；同段终核附最新 `revision` 与 `selectedReports[]`，有 `pending` 返 `nextWait` 续等）。多成员默认 `peerMode:"inline"` 轮内直连，否则回落回合末 `ovsr-action`；Worker 单层执行不递归。
- **控制、`resume.next` 与闭案**：`overseer_case` 含 `start`/`pause`/`resume`/`close`/`release`，控制带最新 `expectedRevision`（新建 `maxRuns` 统一 `1..64`）。`resume.next` 含 `continue`/`review`/`rework`/`publish`/`retry`（`standby_ready` 仅支持省 `next`/`continue`+非空 `message`；`retry` 仅限 `write_delivery_unverified`；预算尽可配 `extraRuns`）。`close.reason` 填 1–128 字无空白短令牌，总结写 `close.summary`（`single` 有在途拒闭；多成员闭案不杀在途；均须先清未释放 `unknown`）。
- **盲审隔离与缺卷**：独立盲审齐卷前严守 Worker 物理隔离，外部/看板仅轻提示无硬锁；`waiting`、无未释放 `unknown` 且当前盲 Q 缺卷（`failed_incomplete`）时，省 `next`/`continue` 原 Q 补缺席，`review` 开新 Q2，`publish` 零在途且 `>=1` 有效回复可局部公开。
- **权威裁决与 `release`**：裁决以结构化 `exit` 为准（全员 `approve` 仅在显式 `ReviewBasis: unavailable` 时降 `review_unverified`；写交付未核实落 `write_delivery_unverified` 仅支持 `next:"retry"`）。4 类 `exit.class` 为 `converged`/`needs_ruling`/`fault`/`interrupted`，歧义依 `suggestedActions` 显式 `next` 或 `close`；`unknown` 停稳后按原 `runId` 显式 `action:"release"` 清除。
