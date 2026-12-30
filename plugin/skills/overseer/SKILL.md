---
name: overseer
description: OVSR V6 单主轴协作、常驻探索、动态房间、盲审返工与同级专题导航主入口。
---

# OVSR 手册

| 专题手册 | 何时读取 |
| :--- | :--- |
| [workers-config.md](./workers-config.md) | 编辑 `workers.json`（v2）、新增 Hermes 预设、改绑槽位、配置 `driverPriority`/`probeTimeoutMs` 或排查 `workerWarnings` |
| [multi-window.md](./multi-window.md) | 完整邻居预查速查表、L3 外派兄弟支线委托/回流/双向漂移、三档认知漏斗、`ask_human`、移交与 `S1→S2` 接棒、防乒乓、盲审 `gather` 广播防剧透 |
| [ops-and-params.md](./ops-and-params.md) | 热刷/跨版本接管预检与回退提示、`BUSY` 溯源、`write_uncertain` 核实流、`unknown` 停稳与 `release`、`workspace.reuse`、Codex `ephemeral`、`mode` 三层、5 态等待与 `step` 边角语义 |

## 1. 四层协作意图速查（最短调用路径）
遵循**单 OVSR 主轴对人负责**并保轻量：**L1 就地做**（限自身 `SKILL.md`/专题、MCP Schema、空闲席与短状态回执，及已知小范围定位/改动，不含长 `artifact`/帖子分页）、**L2 本窗派发 Worker/动态房间**（优先室内；按阅读目的与范围，多文件/全链路摸底与重读审计优先于定位数或最终改动数，默认交本窗常驻只读 Worker；因禁递归调 `overseer_*`，符合来源资格的已公开长产物/帖子经 `sources[]` 交接，本地代码、隔离 `worktree` 差异与同 profile 已确认公开目标 OVSR 日志由其直读，未排除未广播盲卷或非 OVSR 历史的混合日志禁整卷交付）、**L3 授权派生平级支线**、**L4 人类明示改责才移交**。拿不准再问；严分 `profile`（槽位）、`workerId`（`wrk-<uuid>`）与 `memberId`（房内席位）。

| 协作意图 | 推荐最短调用 | 核心要点 |
| :--- | :--- | :--- |
| 常驻探索 / 多文件调研 / 重读审计 / 显式查询（默认首推） | `overseer_submit_wait({ requestId, brief, profile, purpose:"research", keep:true, projectPath })` | 优先 `view:"workers"` 复用本会话同仓只读空闲席（核 `access:"read"`），无则主动 `keep:true`（无预算池）；`profile:"worker"` 查代码必传 `purpose:"research"`（否则默认可写）；按 `workerId` 续问**禁传 `projectPath`/`profile`**（省 `keep` 不退役，`keep:false` 干净终态后退役），阶段末 `overseer_dispatch({ action:"retire", requestId, workerId })` |
| 单发一次性任务 | `overseer_submit_wait({ requestId, brief, profile, purpose, projectPath })` | 默认 `keep:false`（干净完成自动退役保工件），仅用于一次性写改、独立复核或用完即弃杂活 |
| 动态调席 / 借入顾问 | `overseer_submit_wait({ action:"step", requestId, caseId, expectedRevision, addMembers:[{ id, role:"advisor", access:"read", workerId:"wrk-..." }] })` | 借入常驻席当公开席或 `advisor` 免带话（非 `round_robin` 房提问席须显式配 `canAsk`）；按需 `addMembers`/`removeMembers` 扩缩，长任务留 `waiting` 复用（仅含有效评审广播的 `verify_loop` 可走 `step(next:"rework")`） |
| 多席收集 / 独立盲审 | `overseer_submit_wait({ action:"open", requestId, brief, blind:true, projectPath, members })` | 省略 `policy` 为一次收集（`blind:true` 广播前隔离）；缺卷可同房 `step` 补跑、局部 `publish:true` 或 `blind:true` 开 Q2 |
| 异构轮转讨论 | `overseer_submit_wait({ action:"open", requestId, policy:"round_robin", brief, projectPath, members })` | 默认首轮盲写转公开轮转，`end:"unanimous"` 全员显式 `complete` 收敛（可选 `end:"explicit"` 与 `maxRounds`） |
| 写审闭环 / 返工 | `overseer_submit_wait({ action:"open", requestId, policy:"verify_loop", brief, projectPath, members })` | `author/write` + 盲审 `reviewer/read`，默认 `maxReworks=0`；自动返工设 `maxReworks>0` 并留足 `maxRuns` |

**10 工具**：5 无头（`dispatch`/`case`/`query`/`stop`/`wait`）+ 2 增配（`open_board`/`submit_wait`）+ 3 看板（`board_list`/`board_detail`/`open_scene`），前缀 `overseer_`。

## 2. 借入态节奏、预算与交接要点
- **借入态与工作树核实**：借入常驻席首波限只读非盲，走回合末 `ask_peer`（不走轮内）；借入期房外直派/`retire` 拒 `BUSY/worker_leased`；移出或 `close` 自动归还且保持久目录可续问；**持久席跨轮/跨房须核实工作树实态，禁凭记忆**。
- **审查与预算**：逐轮盲审用 `open(blind:true)` + `step(blind:true, message?)`；`verify_loop` 首轮及每次自动返工各需 `1 + reviewers.length`，写后预算耗尽 `step({ extraRuns })` 直评 `current_v` 不重写。
- **首审反馈要求**（独立首审附 `brief` 末，`verify_loop` 放共享 `brief` 末，R2+ 免重附）：
  > **【仅评审席首次评审适用】** 每条阻塞给出 `文件:行号`、可达反例与违反的行为契约。涉及判定边界时，点明一个应得相反结果的相邻可达场景。涉及跨层消费或对称入口时，指出关键消费点及验收盲区（如有）。只述应达结果，不代写实现。测试仅在有失真、未命中或假绿证据时简述并附位置。非阻塞每条至多一句，免列测试评分表及逐项通过记录，简述核验边界。
- **“3 不写”与交接**：`brief`/`step.message` 禁写 `ovsr-action` JSON、禁代写实现、禁塞全文（多文件传 `entryPaths`，仅定位不保冻结或中立）；直改送审前须自检并验对侧合法行为。多源传 `sources[]`（与 `sourceRunId`/`sourceMode` 互斥，受理冻结，`verify_loop` 仅生产席消费，64/128 KiB；符合原检出坐标的独立 worktree 可用 `mode:"changes"`）；单源兼容 `sourceRunId` + `sourceMode`；盲审勿传作者结论。
- **`imagePaths`**：参与席全不支持时拒收；混排支持席收图，不支持席剥离并首轮收 `[未附图片附件说明]`。

## 3. 跨仓防误派、选型与核心邻居速查
`overseer_query(view:"projects")` 仅为**历史登记项目列表**（非当前工作区）；业务仓必传绝对 `projectPath`。查 `projects(projection:"compact", includeWorkers:true)` 选 `profile`（配置见 [workers-config.md](./workers-config.md)），查 `workers(projectPath, keep:true, state:"idle", leased:false)` 找空闲 `workerId`。

| 场景 | 最小 `overseer_query` 调用 | 核心核对点 |
| :--- | :--- | :--- |
| 同仓邻居 | `case_list(projectPath, state:"running", projection:"compact")`（按需补 `waiting`） | 查活跃/待决房间与 `conversationId` 前置协商 |
| 找持久席 | `workers(projectPath, keep:true, state:"idle", leased:false)` | 核 `workerId`/`conversationId`/`access`/`runtimeState`/`leasedCaseId`/`unresolvedRunIds` |
| 查写锁 | `projects(projectPath)`（默认 `full`，勿加 `compact`） | 看 `workspaces[]`：`ownerCaseId`/`writerRunId`/`checkoutRoot`/`kind` |

> `BUSY` 溯源、热刷接管与跨窗复盘全表见 [multi-window.md](./multi-window.md)。

## 4. 不可违背底线
- **工作树授权**：只读并行，写冲突按 `BUSY` 避让；新建 `worktree` 先获授权，清理/合并/推送由用户决定。
- **跨窗软隔离**：默认不跨窗续问、借入或退役他窗空闲 `workerId`（借用禁改 `keep:false`）；禁覆写子窗 `conversationId`，默认不级联（详规见 [multi-window.md](./multi-window.md)）。
- **盲审防剧透**：未广播盲卷严禁跨窗或摘要剧透，`blindReviewPending:false` 不代表已公开。
- **写后不确定与停稳释放**：遇 `reason:"write_uncertain"` 按 `next` 核实禁盲重投；**在途 Run** 先 `overseer_stop` 并核验停稳，**已成 `unknown`**（含 `originalReason:"interaction_unavailable"`）须**人工确认底层进程物理停稳**后再直接调 `overseer_dispatch({ action:"release", requestId, runId })`（完整步骤、Hermes 实证排障与参数边角见 [ops-and-params.md](./ops-and-params.md)）。
