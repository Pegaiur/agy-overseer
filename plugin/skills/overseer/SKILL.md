---
name: overseer
description: OVSR 派发、派生平级会话、盲审返工、邻居预查与收尾。
---

# OVSR 手册

## 1. 按协作意图速查（最短调用路径）
**派发**指本窗调 OVSR Worker/Case，**派生**指授权另开平级 OVSR 会话；用户口语怎么说都行（如「派一个」「派发」「派生」），按上下文自行判断走派发、派生还是临时子代理，拿不准再问一句。

| 协作意图 | 推荐最短调用 | 核心要点 |
| :--- | :--- | :--- |
| 单席快做 / 调研 / 评审 | `overseer_submit_wait({ requestId, brief, workerId, purpose, projectPath })` | 省参直发，`purpose` 按需填 `research` / `review` / `implement`（单发也兼容 `prompt`） |
| 多席独立核验 / 盲审 | `overseer_submit_wait({ action:"start", requestId, template:"consult", independentReview:true, brief, projectPath, members })` | 全员只读并行、齐卷广播前物理隔离；缺卷可同案 `resume` 补跑或局部公开 |
| 异构圆桌讨论 / 方案会诊 | `overseer_submit_wait({ action:"start", requestId, template:"salon", brief, projectPath, members })` | 首轮盲写后转公开轮转，默认 `salonEnd:"unanimous"` 全员显式 `complete` 收敛 |
| 写审自动闭环 / 原树返工 | `overseer_submit_wait({ action:"start", requestId, template:"review_loop", brief, projectPath, members })` | `author/write` + 强制盲审 `reviewer/read`，默认 `maxReworks=0`，按需传 `>0` |

**10 个规范工具**：5 无头核心（`overseer_dispatch` / `overseer_case` / `overseer_query` / `overseer_stop` / `overseer_wait`）+ 2 Desktop 增配（`overseer_open_board` / `overseer_submit_wait`）+ 3 看板专用（`overseer_board_list` / `overseer_board_detail` / `overseer_open_scene`）。

## 2. 三类审查选型、顾问席与输入交接
- **三类审查选型速查**：
  1. **每轮需无先验独立审查**：用 `consult(independentReview:true)` + 同案 `resume(next:"review", message)`，保持账本连续与逐轮盲审物理隔离；
  2. **允许同一独立审查者持续核验小修（仅角色/新线程独立）**：用单席非盲 `consult(independentReview:false)` + `resume(next:"continue", message)`（`codex-gpt` 显式传 `ephemeral:false` 建持久线程，纯 ACP 不可传 `ephemeral`；`agy-acp` 沿用自动会话复用，`hermes-acp` 不支持自动复用；仅实际复用成功时走跨轮 `delta`）；
  3. **作者交付即送审且验收稳定**：用 `review_loop`（默认 `maxReworks=0`，需自动返工时显式传 `maxReworks>0`，且剩余预算须满足 `1 + reviewers.length`）。
- **`advisor` 顾问席显式触发约定**：在含非顾问正席的 `salon` 中，`role:"advisor"`（`read`）为待命顾问，不参与正席轮转且不计收敛票，仅响应正席经 `ovsr-peer/ask_peer`（轮内）或 `ovsr-action: ask_peer`（回合末）按需问询（全顾问 `salon` 则全员均为参与席）。必须发声席直接配 `expert`/`peer`；配置待命 `advisor` 时须在简报写明由谁、遇何疑点去问，并要求提问附自足背景与 `refs`。
- **`sourceRunId` / `sourceMode` 适用场景**：同检出非盲连续任务可传 `sourceRunId` 交接上游报告（`sourceMode:"default"`）或隔离 worktree 冻结变更（`sourceMode:"changes"`，不附作者报告）；独立盲审避免传入带作者结论的上游报告。
- **能力感知 `imagePaths`**：单发或主流程参与席（不含 standby `advisor`）实探全不支持图片时 Fail-Closed 拒收；多席混排至少 1 名参与席支持图片时允许建案，支持席（如 `agy-acp`）收图片附件，不支持席（如 `codex-gpt`）自动剥离图片并在首轮收到 `[未附图片附件说明]` 诚实披露视觉缺口（绝不静默吞图）。

## 3. 跨仓路径、目录选型与邻居预查
- **跨仓防误派**：`overseer_query(view:"projects")` 返回的是**历史登记项目列表**，绝非当前工作区，切勿把历史首项误当当前仓。默认仅在唯一单根工作区可省路径；多仓容器根仅用于跨仓会议，针对具体业务仓务必显式传入目标绝对 `projectPath`（或本地 `file://` URI，遇 `WORKSPACE_REQUIRED`/`WORKSPACE_AMBIGUOUS` 补传原号重试）。
- **实时目录选型与简报瘦身**：发起前调用 `overseer_query(view:"projects", projection:"compact", includeWorkers:true)` 读取实时 `enabled`、`available`、`adapter`、`model`、`effort` 与实探交集 `capabilities`，仅从启用、可用且满足能力的槽位选型并尊重用户指定；`model`/`effort` 为 `null` 表示沿用驱动默认。撰写 `brief` 一次给齐目标、验收标准与输出骨架，多文件任务用相对路径 `entryPaths` 瘦身（避免整段粘长文）。运行后通过 `executionSummary` 披露实跑档位；修改 `workers.json` 或排查 `workerWarnings` 读同目录 [workers-config.md](./workers-config.md)。
- **动共享资源前先看邻居（零新字段最小只读路径）**：

| 场景 | 最小 `overseer_query` 调用 | 核心核对点 |
| :--- | :--- | :--- |
| 同仓动工前看邻居 | `case_list(projectPath, state:"running", projection:"compact")`（按需补查 `waiting`） | 查活跃/待决 Case 与归属 `conversationId`，将协商前置到撞 `BUSY` 前 |
| 查写锁归属 | `projects(projectPath)`（默认 `full`，勿加 `compact`） | 看 `workspaces[]`：`ownerCaseId`/`writerRunId`/`checkoutRoot`/`kind` |
| 撞 `BUSY` 溯源 | 凭 `error.code==="BUSY"` 的 `error.conflictingCaseIds`（或 `error.conflictingRunIds` 查 `status(runId)` 取 `caseId`）查 `case_status(caseId)` | 取 `conversationId`、当前段 `activeRuns`（可选数组）与 `unresolvedRunIds` 协商交还 |
| 热刷与跨版本接管 | 无仓筛选 `projects(includeActivity:true, projection:"compact")`；`activeRuns>0` 再查 `list(status:"running", projection:"compact")`（按需补 `starting`/`stopping`） | 先验同 profile 计数 `activeRuns===0`（多成员可带在途 Run 闭案，单查 `case_list` 会漏判；仅作预检，重载仍须尊重排空拒绝）。跨版本覆盖前另查 `list(status:"unknown", projection:"full")` 沿 `nextCursor` 续查 `isUnresolvedUnknown`，仍有未释放项不得接管，核实停稳后显式 `release` |
| 跨会话证据复盘 | `projects(projection:"compact")`（含可空 `callerConversationId`）→ `case_list(projectPath, conversationId?)` → `case_detail`/`artifact` | 逐层只读回溯账本与产物 |

- **诚实边界**：仅覆盖**同 profile OVSR 账本**（`next`/`release` 隔离）；禁扫非 OVSR 全局宿主历史；失联不推定让路，`conversationId` 归属绝非写锁或跨案强停授权。

## 4. 跨窗派生（平级会话）与软约束防线
- **跨窗派生与回调（纯 Skill 范式）**：
  1. **预查与授权**：派生前先按第 3 节查同仓邻居；经用户明确授权后，按宿主跨窗能力（如 `CreateConversation`）建兄弟会话，创建时显式传目标 `model` 与项目/工作区（如 `projectId`）；
  2. **回邮不覆写归属**：仅当需要回报且宿主支持跨窗回邮（如 `send_message`）时，才在首条 prompt 写父窗非空会话 ID（可参考 `projects(projection:"compact").callerConversationId`，缺失不猜）与触发条件；用户自行切窗接管则免强求回邮。**禁把父窗/来源会话 ID 覆写入子窗新案 `conversationId`**（沿用 `_meta` 或显式传子窗自身 ID 均可，覆写来源 ID 会致看板串台）；
  3. **指针与叶节点**：首条委托仅传路径、关键文件指针、目标与验收（仅确需复挂时附 `workspaceId`）；子窗默认叶节点，未经再授权禁级联开窗；
  4. **回调与无焦点**：需回报时仅在阶段产出、遇阻或需拍板时单次回调；若后台子窗缺 Hub 焦点致内置 `browser` 报错，即报阻塞转离线验证或交前台，不空转重试。
- **软约束防线**：
  - **防乒乓/活锁**：有新事实、状态变更或待决项才回 `send_message`，纯确认即止；2–3 轮未决交用户拍板；
  - **防压缩失忆**：持久约定落既有活载体（Plan/Notes/已有文档，不造新表）；动工或提交前以 `git status`/`git diff` 核实实态；
  - **盲审防剧透**：`blindReviewPending:false` 不代表已公开。仅按对应征询 Q 的 `gather` 广播选中集转述（核对 `refPostId` 与 `payload.replyPostIds`，排除 `payload.kind:"ask_gather"`）；缺卷、被替代或闭案的未广播盲卷仍禁跨窗剧透；
  - **直改与热刷**：原生编辑绕过 OVSR 写锁，动共享仓前先按第 3 节看邻居；共享 Sidecar 热刷与跨版本覆盖同样遵循第 3 节预检。

## 5. 并发、worktree 授权与 Codex 临时策略
- **并发与工作树**：只读并行，同检出写冲突按 `BUSY` 避让；原树返工与只读复核支持 `workspace:{ mode:"reuse", workspaceId }` 复挂（显式子目录优先 > 显式仓根 `.` > 省略路径回落冻结坐标）。**新建 `worktree` 须先获用户明确授权**，工作树清理、合并与推送均由用户决定。
- **Codex `ephemeral` 策略**：按生效 `adapter:"codex-gpt"` 生效（`ephemeral:true` 与 `threadId` 互斥，`ephemeral:false` 可同传）；`single` 与非盲 `consult` 默认 `ephemeral:true`，长时查证、需续聊或离线 `reconcile` 显式传 `ephemeral:false`；`salon` 与作者主线程默认持久；强制隔离轮（`review_loop.review`、独立盲审 `consult`、`salon_blind` 重试、`ask_reply`）恒为临时。

## 6. 幂等、阻塞等待、盲审与显式收尾
- **幂等与等待**：写操作每次分配唯一 `requestId`（避开 `salon.`）；遇 `WRITE_UNCERTAIN` 或断线先查 `overseer_query(view:"request")` 核实账本再决策。统一用 `overseer_submit_wait` / `overseer_wait` 阻塞等待（`waiting` 映射为 `awaiting_human` 并附精简 `exit` 与 `unresolvedRunIds`，同段终核附最新 `revision` 与 `selectedReports[]`，仍有 `pending` 时回传 `nextWait` 续等）。多成员默认 `peerMode:"inline"` 启用轮内直连，不满足时回落回合末 `ovsr-action`（`ask_peer`/`handover`/`ask_human`/`complete`）；Worker 子进程单层执行不递归派单。
- **控制、盲审缺卷与闭案**：`overseer_case` 支持 `start`/`pause`/`resume`/`close`/`release`，控制操作携带最新 `expectedRevision`（取终核 `items[].revision`、`receipt.revision`、`case` 回执或刷新 `case_status.revision`）。`close.reason` 仅填 1–128 字符无空白短令牌（如 `manual_close`/`review_complete`），自然语言总结写入 `close.summary`（`single` 有在途 Run 时拒绝闭案；多成员闭案不杀在途进程；各模板均须先解除未释放 `unknown`）。独立盲审在齐卷前严守 Worker 侧物理隔离，外部查询与看板仅附轻提示不设硬锁（宿主应避免提前剧透给仍在途成员）；`waiting`、无未释放 `unknown` 且当前有效盲 Q 缺卷（`failed_incomplete`）时，省略 `next` 或 `next:"continue"` 默认原 Q 仅补缺席，`next:"review"` 开新 Q2 重审，零在途且至少有 1 份有效回复可 `next:"publish"` 局部公开（公开后须显式指定 `rework`/`continue`/`review` 或 `close`）。
- **权威裁决与 `release`**：案件裁决以结构化 `exit` 为准（成员 `selectedReports[].outcome` 不替代 `exit`，如缺 `ReviewBasis` 仍落 `review_unverified`；隔离写零变更或原地写类拒收落 `write_delivery_unverified` 且仅支持显式 `next:"retry"` 原阶段重试），4 类 `exit.class` 为 `converged`/`needs_ruling`/`fault`/`interrupted`，遇歧义依 `suggestedActions` 显式传 `next` 或 `close`。终态核对改动与 `stopEvidence`，`unknown` 遗留占位先确认停稳，再按原 `runId` 显式 `action:"release"` 清除。
