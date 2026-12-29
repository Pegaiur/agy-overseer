# plan-v6-worker-first

> 状态：施工中

## 1. 目标与非目标

### 1.1 目标
将 **AGY Overseer（OVSR）** 从 v5 四模板驱动协作模型重构为 **v6 极简形态 2（Worker-First）** 协作架构：

1. **V5 4 表与 10 索引零 DDL 变更**：严格保持 `overseer-v4.sqlite`（`user_version = 5`）中 `packages/store/src/schema.ts` 的 `cases` / `workspaces` / `runs` / `posts` 四张 `STRICT` 表、全部列定义、CHECK 约束、外键、10 个索引及 `packages/store/src/migrate-v43.ts` v4.3→v5 迁移链路**完全不变**。在既有 4 表底座上完整落地 Worker-First 与协作房间（Case）新架构，基于真实使用实践再决定后续演进方向。
2. **彻底分离三类核心概念**：严格区分 `profile`（`workers.json` 配置槽位）、`workerId`（运行期 Worker 实例 `wrk-<uuid>`）与 `memberId`（协作房间内的席位 ID）。
3. **单轨 10 MCP 工具与硬/软边界收口**：保持精确 10 个规范 MCP 工具不变；`overseer_dispatch`（仅 `model`）统一承接单发/持久 Worker 派发、按 `workerId` 房外续问、`retire` 退役与房内房外统一 `release`；`overseer_case`（仅 `model`）收敛为 `open / step / close` 3 动作；`overseer_query` 新增轻量 `workers` 视图取代 `standbySeats`。
4. **物理占用闭合与跨房连续会话链**：以 `runs.released_at IS NULL` 作为在途（`starting / running / stopping`）与未释放 `unknown` 占位的唯一物理真相，封堵 `case-78df606f` 闭房逃逸；实现持久 Worker 的 `0..1` 房间租约、按 Worker 锚定的 AGY 持久目录与跨房外/进房连续 `delta` 会话链。
5. **硬内核只守底线，软接口承接摩擦**：删除过度防御与废弃兼容层，外部输入在权威边界封闭校验一次，内部直接消费已确认契约；使用节奏、预算估算、选型与陈旧性核实回归 `plugin/skills/overseer/SKILL.md` 与工具描述。

### 1.2 非目标
- **不做任何 SQLite DDL 变更**：不新建 `workers` / `segments` 表，不增删改列、CHECK 或索引，不升 `user_version = 6`，不做破坏性重建迁移。
- **不设假设性指标与空想阈值**：不设立调用次数、Run 数、占比预期或“达到某指标即分表”等假设条件。
- **严禁改动 `packages/sidecar/src/peer-inline.ts` 与 2A 三驱动中断矩阵**：首波持久探索顾问仅支持公开普通只读席或回合末 `ovsr-action: ask_peer`，排除出轮内 `peer-inline` 目标；保持 `acp-lifecycle.ts` / `acp-stop-budget.ts` / `codex-gpt-liveness.ts` / `hermes-acp-gateway.ts` / `process-tree.ts` 停稳与中断矩阵零改动。
- **严禁触碰现役正式通道与红线**：不引入通用 CLI 模板、命令透传、PTY 终端、聊天框、自动调度队列、依赖图或自动 `git merge/push`；不破 7 包单向 DAG、11 文件纯静态单层包、单文件 `<= 800` 行与原生 Type Stripping。

---

## 2. 硬内核 vs 软接口 vs 显式删除边界

| 边界分类 | 职责范围与具体清单 | 权威落点 |
| :--- | :--- | :--- |
| **硬内核（只守物理竞态、数据真实性、盲审防泄密、交付与权限底线）** | 1. **物理互斥与占位**：`workspaces` 4 态写锁与祖先路径重叠（禁静默建树）；`runs_active_session_uq` / `runs_active_memory_uq`；Worker `0..1` 租约与全仓 `released_at IS NULL` 占用校验；Room `close` 全房零 `released_at IS NULL` 核查（封堵 `case-78df606f`）。<br>2. **原子性与崩溃安全**：`BEGIN IMMEDIATE` 单事务 + `SAVEPOINT ovsr_advance_sp`；`request_id` 跨端幂等与 `WRITE_UNCERTAIN` 禁盲重投；`expectedRevision` 乐观锁；8s 四阶段停稳、未停稳强降 `unknown` 留全锁（`released_at = NULL`）、`recover()` 落 `handle_lost` 与结算三级容错。<br>3. **盲审物理防泄密**：Worker 侧未广播盲卷强隔离（`visibility.ts` 传递闭包 + 盲审回复空集 + 放弃未公开盲 Q 永不解封 + 禁向未公开旧 Q1 注入新 `message` + 禁持久 Worker 进入正式盲审席）。<br>4. **交付真实性与权限边界**：`ReviewBasis` 三态、`evaluateWriteDelivery` 与 `decideReworkSettlement`；禁止非 `verify_loop` 房间或只读席借 `step` 升权写；禁止 `ephemeral: true` 与 `threadId` / `keep: true` 共存；防递归 `hasWorkerRoleEnv`；`runsDir`/`worktreesDir`/AGY 持久目录 `realpathSafe` 锚定拒符号链接与 Junction；驱动能力交集禁静默换驱动。<br>5. **单次权威边界校验**：外部入参在 MCP / Sidecar 边界封闭校验一次，内部 Store / Engine 直接消费强类型已确认结构。 | `@ovsr/protocol`、`@ovsr/platform`、`@ovsr/store`、`@ovsr/drivers`、`@ovsr/sidecar`、`@ovsr/mcp` |
| **软接口（承接使用习惯与交互摩擦）** | 1. 单发（`keep: false`）与持久探索 Worker（`keep: true`）的使用时机、进房借入与用完归还/`retire` 节奏。<br>2. `maxRuns`/`maxReworks` 预算估算、通过 `query(projects, includeWorkers:true)` 选配置槽位 `profile`、通过 `query(workers)` 发现空闲持久 `workerId`，避免把 `projects` 历史列表首项当当前仓。<br>3. 持久 Worker 跨轮/跨房核实工作树当前代码状态、首审反馈规范、盲审防跨窗剧透、同仓邻居预查与跨窗派生协作。<br>4. 停稳核查清单：人工确认底层进程彻底停稳后再执行 `overseer_dispatch(action:'release', runId)`。 | `plugin/skills/overseer/SKILL.md`、`plugin/rules/AGENTS.md`、MCP 工具 `description` |
| **显式删除清单（废弃机制与过度防御）** | 1. **废弃写入口与参数**：V5 `overseer_case` 的 `start` / `pause` / `resume` / `release` 与四模板兼容写参数（`template` 写参数）；`overseer_dispatch` 的 `retention` 与 v4.3 `prompt` 别名；`handover`（含 `canHandover`、`ovsr-action` 的 `handover` 动作与 `pendingHandoverByCase`）；`messageScope`（`'turn'/'public'/'brief'`）；`historyScope: 'self_only'`；`confirmedStopped: true` 仪式；`acceptVersion` / `reviewId` 查表；任何公开 `ownership / askMode / barrierId` 与独立 `spawn / attach / detach` 动作。<br>2. **物理删除文件**：`packages/protocol/src/standby-policy.ts`、`packages/protocol/src/resume-plan.ts`、`packages/protocol/src/resume-plan-helpers.ts`、`packages/protocol/src/resume-message-scope.ts`、`packages/protocol/src/resume-self-only.ts`、`packages/store/src/writes-resume-self-only.ts`、`packages/store/src/queries-standby.ts`、`packages/store/src/writes-resume.ts`、`packages/sidecar/src/standby-context.ts`；移除 `packages/store/src/writes-case-control.ts#pauseCaseTx`。 | 分波物理 `git rm` 与重构替换（见 §7） |

---

## 3. 设计接缝 1：V5 4 表零 DDL 映射模型与索引核验

### 3.1 ID 规范与全仓正则零冲突核验

经逐一核对现役代码全部 ID 校验点，V6 确定三类实例 ID 前缀：

| 实体 | 实例 ID 格式 | `cases.id` / `runs.id` | 全仓正则与校验核对结果 |
| :--- | :--- | :--- | :--- |
| V6 Worker 实例 | `wrk-<uuid>`（40 字符） | 存入 `cases.id` | - `packages/protocol/src/wait.ts#parseWaitId`：`/^([^\s.]+)\.s([1-9][0-9]*)$/` 且总长 `<= 280` → `wrk-<uuid>` 无空白无 `.`，无冲突。<br>- `packages/platform/src/signals.ts#assertValidSignalId`：`/^[a-zA-Z0-9._-]{1,128}$/` 且不含 `..` → 合法。<br>- `packages/sidecar/src/workers.ts#isWorkerSlotSelector`：匹配内置槽位（`worker` / `heavy-worker` / `agy-expert` / `gpt-expert`）与 `custom-*` → `wrk-` 与配置槽位 `worker` 彻底隔离，零歧义。<br>- `@ovsr/ui` `parseDetailAnchorKey`：前缀 `case:`/`run:` 冒号分隔，`wrk-<uuid>` 无冒号，零冲突。 |
| V6 Case（协作房间） | `case-<uuid>`（41 字符） | 存入 `cases.id` | 沿用 V5 格式；与 `wrk-<uuid>` 视觉天然可分，运行期以 `config_json.v6.kind` 为权威判据，不依赖字符串前缀猜测。 |
| Run 运行实例 | `run-<uuid>`（40 字符） | 存入 `runs.id` | 满足 `board-artifact.ts#isValidRunIdSegment` 与 `signals.ts` 校验，沿用不变。 |

> **关键约束**：绝不选用 `worker-<uuid>` 或裸槽位名作为实例 ID，避免与 `workers.json` 内置槽位名 `worker` 在日志、错误诊断和选择器判断中混淆；全栈对外 API 严格用 `profile` 指配置槽位、`workerId` 指运行期 `wrk-<uuid>`、`memberId` 指房内席位 ID。

### 3.2 Worker 实例映射到 `cases`（`template = 'single'`）

1. **列映射与 `config_json.v6` 结构**：
   - `cases.id = 'wrk-<uuid>'`，`cases.template = 'single'`（满足 `CHECK(template IN ('single', 'consult', 'review_loop', 'salon'))`）。
   - `cases.members_json` 固定单元素数组 `[{ id: 'm1', role: 'worker', seatKind: 'standalone', workerInstanceId: 'wrk-<uuid>', profile, adapter, purpose, access, ... }]`。
   - `cases.config_json` 写入权威 V6 元数据对象 `v6`（并保留 `caseCwd`、`caseCwdRel`、`workspaceMode`、`entryPaths`、`imagePaths`、`scope`、`sources`、`resolvedSources`、`codexDefaultEphemeral`、`ephemeral`、`threadId`、`pendingWakes`、`memberExecutionSnapshots`）：
     ```json
     {
       "v6": {
         "version": 6,
         "kind": "worker",
         "keep": true,
         "turnRetireOnClean": false,
         "profile": "agy-expert",
         "adapter": "agy-acp",
         "leasedCaseId": null,
         "leasedMemberId": null,
         "participatedCaseIds": ["case-..."],
         "retiredAt": null,
         "retireReason": null
       }
     }
     ```
2. **`keep: true` 持久 Worker 免除预算池上限且满足 `CHECK(remaining_runs >= 0)`**：
   - `keep: true` Worker 创建时将 `cases.remaining_runs` 设为哨兵值 `0`（满足 `CHECK(remaining_runs >= 0)`）；独立派发与按 `workerId` 房外续问跳过预算扣减、预算耗尽判定与退预算累加，永不触碰 `remaining_runs` 负值。
   - `keep: false`（默认单发）Worker 首派按单次执行写入 `remaining_runs = 0`（满足 `>= 0`）；若干净终态自动退役则直接切 `state = 'closed'`、`closed_at = now`、`v6.retiredAt = now`（保留 `runs`/`posts` 与 `runs-v4/<runId>/` 工件）；若遇非干净终态落 `state = 'waiting'` 后由调用方按 `workerId` 续问，续问同样不设人工预算池上限。
   - 当 `keep: true` Worker 借入协作房间后，其房内 Run 归属房间行（`runs.case_id = roomId`），消耗的是**房间**的 `remaining_runs` 预算，与 Worker 自身行 `remaining_runs = 0` 互不干扰。
3. **Worker 4 态纯派生规则（仅凭 `cases.state` + `runs.released_at IS NULL`）**：
   - 对任意 Worker `W`，其所有可能存在 Run 的 `case_id` 有界集合为 `candidateCaseIds = [W.id, ...W.config_json.v6.participatedCaseIds]`（覆盖房外与历次借入房间）。
   - 查该集合上属于 `W` 且 `released_at IS NULL` 的未释放 Run：
     - **`busy`**：存在至少 1 条未释放 Run 且 `status IN ('starting', 'running', 'stopping')`。
     - **`unresolved`**：无活跃 Run，但存在至少 1 条 `released_at IS NULL` 的 Run（`status = 'unknown'` 或异常未释放终态行）。
     - **`retired`**：无未释放 Run 且 `cases.state === 'closed'`。
     - **`idle`**：无未释放 Run 且 `cases.state !== 'closed'`（常态 `state = 'waiting'`）。
   - 租约状态独立投影为 `leasedCaseId` / `leasedMemberId`：`idle` 且 `leasedCaseId !== null` 表示“空闲但已租入活房”，房外直派与 `retire` 均拒收 `BUSY/worker_leased`。

### 3.3 Case 协作房间映射到 `cases`

1. **策略到 `cases.template` 零 DDL 映射**：

| V6 `case(open)` 策略入参 | 落库 `cases.template` | `cases.config_json.v6` 权威字段 | 同步落库兼容字段（供内部状态机与既有看板视觉消费） |
| :--- | :---: | :--- | :--- |
| 省略 `policy`（默认一次收集，可选 `blind: true`） | `'consult'` | `{ version: 6, kind: 'room', policy: null, blind: boolean }` | `independentReview: blind`, `startMode: 'blind_parallel'` |
| `policy: 'round_robin'`（可选 `blind?: boolean` 默认 `true`，`end?: 'unanimous' \| 'explicit'`，`maxRounds?`） | `'salon'` | `{ version: 6, kind: 'room', policy: 'round_robin', blind: boolean }` | `startMode: blind ? 'blind_parallel' : 'sequential'`, `salonEnd`, `maxRounds` |
| `policy: 'verify_loop'`（可选 `maxReworks` 默认 `0`） | `'review_loop'` | `{ version: 6, kind: 'room', policy: 'verify_loop', blind: true }` | `independentReview: true`, `maxReworks` |

2. **`cases.segment`、`cases.revision` 与段结转契约**：
   - `case(open)`：`state = 'running'`, `segment = 1`, `revision = 1`, `waitId = '<caseId>.s1'`。
   - `case(step)` 仅做调席（`addMembers`/`removeMembers`）和/或 `publish: true`（不启动执行）：`state` 保持 `'waiting'`、**`segment` 不递增**、`revision = revision + 1`。
   - `case(step)` 从 `waiting` 启动执行段：`state = 'running'`、`segment = segment + 1`、`revision = revision + 1`、`reason = NULL`（清空旧退出原因，且 `queryCaseStatus` 仅溯源当前 `segment` 控制帖，旧段退出事实自动隔离不回潮）。
   - **段结转不变量**：
     - 保留 `remaining_runs`（叠加可选 `extraRuns` 与本段退还额度后扣减新批 Run）；
     - 保留 `reworks_used`（由全案历史 Run 经 `computeReworkCycleStats` 单调累计，永不随段重置）；
     - 保留 `current_v`（绝不因切段清零，确保写后预算耗尽补预算时直接对 `current_v` 发起盲审）；
     - 退还全部未消费 `return_holds_json` 额度回 `remaining_runs` 并将 `return_holds_json` 归零为 `'{}'`（同段内 `ask_peer` → `ask_return` 仍保持 `N+1` 原子预扣与 hold 消耗，跨段后统一退还防悬挂双退）。
3. **`members_json` 表达内联新建席 vs 借入持久 Worker 席（含稳定槽位与动态权限）**：
   - **内联席**：`{ id, role, access, purpose, seatKind: 'inline', slotIndex, profile, adapter, inlinePeer, canAskSpec, canAsk, model?, thoughtLevel?, mode?, ephemeralTriState? }`（不含 `workerInstanceId`，生命周期归属房间）。其中 `slotIndex` 为建房或加席时由 `config_json.v6.nextInlineSlot` 单调分配的不可变整数（`1, 2, ...`），内联 AGY 目录与资源键恒锚定 `m<slotIndex>` 而非名册数组下标，彻底杜绝删席重排导致目录串台与意外冷启。
   - **借入持久 Worker 席**：`{ id, role, access: 'read', purpose, seatKind: 'borrowed', workerInstanceId: 'wrk-<uuid>', profile, adapter, inlinePeer: false, ephemeralTriState: 'persistent', ephemeral: false, canAskSpec, canAsk, borrowedAtSegment }`（生命周期归属 Worker 实例；显式冻结 `ephemeralTriState: 'persistent'` 与 `ephemeral: false`，防止非盲收集走 Codex 默认临时；首波限定只读非盲席或回合末 `ask_peer` 顾问）。
   - **禁同名复用已移除 `memberId` 与动态重解析 `canAsk`**：成员移除后记入 `config_json.v6.removedMemberIds[]`（与审计明细 `removedMembers[]`），不改动历史 `runs`/`posts` 行的 `member_id`；`step(addMembers)` 禁止复用该房已移除的 `memberId`（报 `INVALID_INPUT/member_id_already_used`），从根源切断同名换席继承旧线程/旧快照的风险。每席保存原始授权意向 `canAskSpec`（`'default' | boolean | readonly string[]`），每次 `addMembers`/`removeMembers` 事务按最终名册重新解析全部存续席位的 `canAsk`（过滤已移除成员、为 `default`/`true` 纳入新增可问席位）。

### 3.4 逐一核验 V5 全部 6 个唯一索引与外键（零约束冲突证明）

| V5 约束 / 索引 | 定义 | 覆盖全部 V6 动作的写入策略与零冲突保证 |
| :--- | :--- | :--- |
| `runs` 表级 `UNIQUE(trigger_post_id, member_id)` | 同触发帖同成员唯一 | - **单发/续问**：每次 `dispatch`（新建或按 `workerId` 续问）先写新 `control` 帖获取唯一 `posts.id`，以 `trigger_post_id = controlPostId, member_id = 'm1'` 写入，恒唯一。<br>- **借入/离房**：Worker 在房内写 `case_id = roomId, member_id = seatId`，在房外写 `case_id = workerId, member_id = 'm1'`，触发帖分属不同 `posts.id`，互不交叉。<br>- **缺卷原 Q 补跑**：仅允许对仍在当前名册中的原缺卷席位补跑（严禁换人顶替旧盲 Q1），复用既有 `solicitPostId = Q1` 时沿用 `writes-case-reserve.ts` 既证策略——插入前查 `SELECT 1 FROM runs WHERE trigger_post_id = ? AND member_id = ? LIMIT 1`，已存在则新 Run 的 `trigger_post_id` 置 `NULL`（SQLite 中多个 `NULL` 在 `UNIQUE` 中互不冲突），并以 `input_json.turnContext.solicitPostId = Q1` 权威锚定。<br>- **`blind: true` 新征询 / 写后重试 / 返工 / 公开推进**：均新建独立 `question` 或 `note` 帖获得全新 `trigger_post_id`，零冲突。 |
| `posts_reply_uq` | `UNIQUE(ref_post_id, from_member) WHERE kind='reply' AND ref_post_id IS NOT NULL AND from_member IS NOT NULL` | - 常规征询、`ask_peer` 与 `round_robin` 轮次每 `(ref_post_id, member_id)` 写 1 条 `reply`。<br>- 缺卷重答同一 `Q1` 时，沿用 `writes-advance.ts` 既证策略：先将旧 `reply` `UPDATE posts SET kind = 'note', payload_json = <含 supersededReply:true, supersededByRunId>` 归档保留原 ID 与正文，再插入新 `reply` 获得更大 `id`，严格零冲突。 |
| `posts_gather_uq` | `UNIQUE(ref_post_id) WHERE kind='gather' AND ref_post_id IS NOT NULL` | - 每个征询帖 `Q` 仅允许 1 条 `gather` 广播（`ask_gather` 的 `ref_post_id = askPostId` 彼此隔离）。<br>- 一旦对 `Q1` 执行完整齐卷或 `step({ publish: true })` 局部公开（带 `incomplete: true, missingMembers`），`Q1` 即永久封口，严禁再次 `publish` 或补跑触发二次 `gather`；后续重审/再征询必建新 `Q2`（新 `ref_post_id`），零冲突。 |
| `posts_run_kind_uq` | `UNIQUE(source_run_id, kind) WHERE source_run_id IS NOT NULL AND kind IN ('delivery','gather')` | - `gather` 帖的 `source_run_id` 恒为 `NULL`；每个 Run 至多写 1 条 `delivery` 帖。<br>- 写后重试与返工每次生成全新 `runId`，失败/未核实交付记 `payload.effective = false` 不推 `current_v`，重试成功写新 Run 的 `delivery`（`effective = true`）并推进 `current_v`，零冲突。 |
| `posts_request_uq` | `UNIQUE(request_id) WHERE request_id IS NOT NULL` | - 全部外部写（`dispatch` 新建/续问/`retire`/`release`、`case` `open`/`step`/`close`、`stop`）均在 `BEGIN IMMEDIATE` 事务首步查 `posts_request_uq`：同意图重放原回执，异意图抛 `REQUEST_CONFLICT`。<br>- `dispatch(action:'release', runId)` 的 `control(release)` 帖写入 `case_id = run.case_id`（房内或房外统一归属原 Run 所在行），全局 `request_id` 唯一索引统一保障幂等。<br>- 内部系统控制帖统一采用 `sys:<tag>:<id>:r<rev>` 前缀，与外部请求号隔离。 |
| `runs_active_session_uq` & `runs_active_memory_uq` | `UNIQUE(session_key) WHERE session_key IS NOT NULL AND released_at IS NULL`；`memory_key` 同理 | - 持久 Worker 无论在房外还是借入房间均使用同一 `agy-dir:worker:<workerId>` 或 `codex-thread:<threadId>`，索引层天然全局锁死单活（覆盖在途与未释放 `unknown`），`release` 写入 `released_at` 即原子解锁。<br>- 强制隔离盲审与轮内 `ask_reply` 的内联席不继承主 `session_key`（置 `NULL`），Hermes 盲审强制 `run` 域 `memory_key`，零误冲突。<br>- **必须同步改造 `session-keys.ts` 跨案历史保护**：历史已释放（`released_at IS NOT NULL`）行若归属**同一 `workerInstanceId`**，豁免跨案冲突，仅拦截异 Worker 或内联席抢占（详见 §4.2）。 |
| `workspaces` 外键与写锁 | `owner_case_id REFERENCES cases(id)`、`writer_run_id TEXT` | - `wrk-<uuid>` 与 `case-<uuid>` 均是 `cases.id` 真实主键行，外键完全满足。<br>- 单发写任务（`keep: false`）干净退役时同步释放 `writer_run_id` 与空闲 `owner_case_id`；`keep: true` 写 Worker 退役或 Room `close` 时清空闲 `owner_case_id`；借入持久 Worker 首波限只读，绝不制造房内外 `owner_case_id` 归属分裂。 |

### 3.5 历史 V5 存量数据无缝共存

- **识别规则**：`cases.config_json` 不含 `v6` 对象（即 `v6 === undefined`）的存量行统一按 **历史 V5 Case** 识别，零原地数据改写。
- **保留能力**：
  1. 全部只读查询视图（`projects`/`list`/`detail`/`status`/`artifact`/`request`/`reconcile`/`case_list`/`case_detail`/`case_status`）与看板展示完整兼容（沿用 `packages/protocol/src/legacy-compat.ts` 读边界兼容，维持 `<= 80` 行上限）。
  2. 已公开/有效交付产物可继续被 V6 Worker 或 Room 通过 `sources[]` 引用交接（仍受 `visibility.ts#checkRunEligibleForWorkerSource` 盲审隔离保护）；**关键兼容点**：`packages/store/src/source-freeze.ts` 读取历史 V5 圆桌 `members_json`（持久化行含 `canHandover` 等旧字段）时改由轻量只读参与席提取助手解析角色分类，绝不把存量持久化名册重新送入 V6 新建严格校验 `compileCasePlan`，避免删去 `canHandover` 后破坏历史圆桌 `sources[{ caseId }]` 交接。
  3. 完整支持 `overseer_dispatch({ action: 'release', runId })` 释放历史未释放 `unknown` Run、`overseer_stop` 停止遗留在途 Run、`overseer_case({ action: 'close', caseId, expectedRevision })` 关闭历史 V5 Case（走统一零 `released_at IS NULL` 检查）。
- **明确拒绝边界**：
  - 拒绝在历史 V5 Case 上调用 V6 `overseer_case({ action: 'step', ... })`，报 `ContractError(UNSUPPORTED, reason: 'legacy_v5_case_readonly')`；
  - 拒绝把历史 V5 Case ID 传给 `overseer_dispatch({ workerId, ... })` 或 `retire`，报 `ContractError(INVALID_INPUT, reason: 'not_a_v6_worker')`。

---

## 4. 设计接缝 2：物理占用、`0..1` 租约与跨房连续会话链

### 4.1 统一物理占用 SQL（封堵 `case-78df606f`）与 `0..1` 租约

所有写操作在 `BEGIN IMMEDIATE` 单事务内严格按 `runs.released_at IS NULL` 统一覆盖 `starting / running / stopping / unknown` 及任何历史异常未释放孤儿：

1. **房间 `case(close)`（与 `case(step)` 入口）全房占位核查 SQL**：
   ```sql
   SELECT id, status, member_id
   FROM runs
   WHERE case_id = ? AND released_at IS NULL
   ORDER BY created_at ASC, id ASC;
   ```
   - 走既有索引 `runs_case_idx(case_id, segment, created_at)`。
   - 彻底废除 V5 `writes-case-control.ts` 仅对 `template = 'single'` 拦截在途 Run 的漏洞：无论 V6 房间还是历史 V5 多成员 Case，只要结果集非空一律拒收：
     - 含任一 `status IN ('starting', 'running', 'stopping')` → 抛 `BUSY`（`reason: 'case_has_active_runs'`, `conflictingRunIds`, `next: 'wait'`，若同含未释放 `unknown` 同步附 `unresolvedRunIds`）；
     - 纯未释放 `unknown` 或历史未释放孤儿 → 抛 `STALE_CONTROL`（`reason: 'unresolved_runs'`, `unresolvedRunIds`, `next: 'release'`）。
   - 核查通过后，`case(close)` 在同一事务内把当前 `leasedCaseId = roomId` 的所有借入持久 Worker 原子归还（置 `leasedCaseId = null, leasedMemberId = null`，递增 Worker `revision + 1`，保留 `participatedCaseIds`），并清空闲 `workspaces.owner_case_id`。

2. **Worker 全仓占位核查 SQL（跨房外 + 历次进房）与 `workerInstanceId` 全链路贯通**：
   - **强制身份落盘**：全部归属 V6 Worker 实例的 Run（独立单发/续问、借入房内首轮、调席后 `step` 与回合末 `ask_reply`）必须以冻结 Worker/席位为唯一权威来源，在入库时无条件写入 `runs.execution_json.workerInstanceId = 'wrk-<uuid>'`（绝不允许 `writes-case-multi.ts` / `writes-primitives.ts` 退落成缺失该字段的 `{}`），配置槽位 `profile` / 旧槽位名严禁承担实例身份。
   - 先读 Worker 行 `config_json.v6`，构造有界 `candidateCaseIds = unique([workerId, ...v6.participatedCaseIds, ...(v6.leasedCaseId ? [v6.leasedCaseId] : [])])`。
   - 执行单条索引查询（走 `runs_case_idx`）：
     ```sql
     SELECT id, case_id, status
     FROM runs
     WHERE case_id IN (?, ...)
       AND released_at IS NULL
       AND (case_id = ? OR json_extract(execution_json, '$.workerInstanceId') = ?)
     ORDER BY created_at ASC, id ASC;
     ```
   - 含在途 Run 报 `BUSY/worker_busy`（`conflictingRunIds`, `conflictingCaseIds`, `next: 'wait'`）；纯未释放 `unknown` 报 `STALE_CONTROL/unresolved_runs`（`unresolvedRunIds`, `conflictingCaseIds`, `next: 'release'`）。

3. **`0..1` 租约原子状态机与动态盲审资格判定**（全部在对应 `BEGIN IMMEDIATE` 事务内执行）：
   - **房外续问 `dispatch({ workerId })` / 退役 `dispatch({ action: 'retire', workerId })`**：校验 `v6.kind === 'worker'`、未退役、`v6.leasedCaseId === null`（已租入活房拒收 `BUSY/worker_leased` 附 `conflictingCaseIds: [leasedCaseId]`）且全仓物理空闲。
   - **借入进房 `case(open)` / `case(step, addMembers)`**：校验 `v6.kind === 'worker'`、未退役、`v6.keep === true`（非持久 Worker 拒收 `INVALID_INPUT/worker_not_persistent`）、`v6.leasedCaseId === null`（已被别房借入报 `BUSY/worker_leased`）、全仓物理空闲，且满足首波只读限制（`access === 'read'`）；原子写入 `v6.leasedCaseId = roomId`, `v6.leasedMemberId = seatId` 并单调追加 `roomId` 至 `v6.participatedCaseIds`。
   - **实际启动批次盲审门禁（防动态绕过）**：不仅在 `open`/`addMembers` 校验，每次生成实际盲审启动批次时（`open(blind:true)`、`step({ blind: true })`、`step({ next: 'review' })` 或 `round_robin` 盲写轮），必须按调席后的**最终目标席位集合**统一核验零 `seatKind === 'borrowed'` 席位进入正式盲审，命中即整笔回滚报 `UNSUPPORTED/persistent_worker_blind_unsupported`。
   - **离房归还 `case(step, removeMembers)` / `case(close)`**：房间全房零未释放占位后，原子置 `v6.leasedCaseId = null, v6.leasedMemberId = null`（保留 `participatedCaseIds` 与 AGY 目录）。

4. **`overseer_stop({ workerId })` 精准定位与两事务幂等语义**：
   - 将 `workerId` 纳入 `writes-control.ts#reserveStopControlTx` 与 `case-engine-stop.ts` 的一等规范停机目标（与 `runId`、`caseId` 并列，沿用现有两事务停稳协议，不动三驱动中断矩阵）。
   - 第一事务先查 `posts_request_uq` 幂等重放；新请求按 `candidateCaseIds` 查该 Worker 当前在途 Run（`status IN ('starting','running','stopping') AND (case_id = workerId OR json_extract(execution_json, '$.workerInstanceId') = workerId)`），冻结命中的精确 `targetRunIds` 与每个 Run 真实归属 `caseId` 写入 `case_id = workerId` 的 `control(stop)` 帖（`pending: true`）；第二事务仅停稳该冻结 `targetRunIds` 并定稿回执——既精准停住借入房间的单个 Worker 而不波及同房其他成员，又保证同 `requestId` 重放恒返原冻结回执、绝不误停后续新 Run。

### 4.2 跨房连续会话链与 6 个关键文件精确改造路径

| 模块文件 | 现役 V5 局限 | V6 精确改造路径 |
| :--- | :--- | :--- |
| `packages/drivers/src/agy-acp.ts` | 持久目录固定 `gemini-case-<caseId>-m<slot>`（且 `slot` 硬截断至 `1..8`、正则仅匹配 `[1-8]`）与 `agy-dir:<caseId>:m<slot>`，`verifyPersistentDirOwnership` 强绑 `context.caseId` | 新增 `computeWorkerGeminiDir(baseTempDir, workerId)`（`<realpath(baseTempDir)>/gemini-worker-<safeWorkerId>`）与 `computeWorkerSessionKey(workerId)`（`agy-dir:worker:<workerId>`）；同步解除 `agy-acp.ts` 内联槽位目录/键生成与正则的 `1..8` 硬上限（放宽为正整数 `[1-9]\d*`，仍由房间名册校验保持同时在册 `<= 8` 席）；`DriverStartContextPort` 增可选 `workerInstanceId?: string`；`verifyPersistentDirOwnership` 同时支持校验 `agy-dir:worker:<workerId>`（对照 `workerInstanceId`）与既有内联/历史 `agy-dir:<caseId>:m<slotIndex>`，继续严守 `realpathSafe` 与防符号链接/Junction 逃逸。 |
| `packages/store/src/session-keys.ts`、`binding-sync.ts`、`writes-case-reserve.ts`、`writes-start-run.ts`、`writes-case-multi.ts`、`writes-primitives.ts` & `packages/sidecar/src/driver-start-context.ts` | 跨案历史保护（步骤 3）未读 `execution_json` 会误拦同一持久 Worker 跨房续聊；`writes-case-reserve.ts`、`reserveKeys` 与 `driver-start-context.ts` 均未透传实例身份；`execution_json` 允许落空 `{}` | `KeyConflictCheckItem` 与 `reserveKeys` 入参增可选 `workerInstanceId?: string | null`；全局 `released_at IS NULL` 互斥（步骤 2）**零豁免**；步骤 3 跨案历史已释放查询增读 `runs.execution_json`，若历史名册成员或已释放 Run 属于**同一 `workerInstanceId`**（`otherCase.id === workerInstanceId` 或 `execution_json.workerInstanceId === workerInstanceId`），显式放行，异 Worker / 内联席抢占继续报 `BUSY/session_busy`。全链路贯通 `workerInstanceId`：冻结席位写入 `execution_json.workerInstanceId`（禁落 `{}`）→ `writes-case-reserve.ts` 构造 `normalizedBatch` → `session-wiring.ts` 调 `reserveKeys` → `writes-start-run.ts` 验键 → `binding-sync.ts` 同步绑定 → `driver-start-context.ts` 显式透传给 `DriverStartContextPort`。 |
| `packages/sidecar/src/session-reuse.ts` | 仅在 `caseDetail.runs` 内查同 `memberId` 历史；按名册数组下标计算内联 AGY 目录 `m1..m8`；`collectResumeDeltaChain` 限制同 `memberId` 且隐含同 `caseId`；`deliveredPeerGuide` 跨调席永久不失效 | `PlanMemberSessionReuseInput` 增 `workerInstanceId?: string | null` 与 `slotIndex?: number`；内联席改用不可变 `seat.slotIndex` 计算 `agy-dir:<caseId>:m<slotIndex>`（彻底消除删席下标偏移）；借入持久席经 Store `queryWorkerRunHistory(workerInstanceId)` 加载跨 `[workerId, ...participatedCaseIds]` 的全时间线持久 Run，仍严格只考察最新 1 条持久 Run（含 6 字段指纹与 `prior_unknown` 守门）；AGY 锚定 `agy-dir:worker:<workerId>`；`collectResumeDeltaChain` 沿 `binding.resumedFromRunId` 跨房追溯（按 `workerInstanceId` 核验归属），并按 `detail.caseId === currentCaseId` 计算 `hasDeliveredBriefForCurrentCase` 与当前房专属已读集；同时追踪房间 `config_json.v6.rosterRevision`（每次 `addMembers`/`removeMembers` 递增）并在连续链内检查已交付 `rosterRevision` 是否落后于当前房，若落后则使 `deliveredPeerGuide` 失效，确保下次合资格非盲回合重新投递最新轮内目标与回合末持久顾问白名单。 |
| `packages/sidecar/src/session-reuse-helpers.ts` | `isRunExcludedFromPersistentHistory` 无条件排除所有 `via === 'ask_reply'`；含大量 `historyScope === 'self_only'` 分支 | W3 随公开协议收口删除全部 `self_only` 回溯与判定分支（保留 `salon_blind` 广播选中 seed 解锁）；`isRunExcludedFromPersistentHistory` 对 `workerInstanceId` 非空且 `input.inlinePeerAsk !== true` 的借入持久顾问回合末 `ask_reply` **不再排除**，使其纳入持久 Worker 单一连续链；`extractPriorRunFingerprint` 跨房回退 cwd 时优先取 `prior.workspace?.checkoutRoot` 而非当前房 `caseDetail.projectRoot`。 |
| `packages/sidecar/src/session-wiring.ts` | 仅对多成员或 `retention === 'standby'` 启用自动复用，不区分 `workerInstanceId` | 预留期与启动期全链透传 `workerInstanceId`、`slotIndex` 与 `isBorrowedPersistentWorker` 至 `planMemberSessionReuse`、`store.reserveKeys` 与 `LaunchRunRequest`；以 V6 Worker 规则（`keep === true` 或 `segment > 1` 续问）承接持久复用；启动期 `store.reserveKeys` 写入 `agy-dir:worker:<workerId>` 或 `codex-thread:<threadId>` 并携带 `workerInstanceId`。 |
| `packages/sidecar/src/agy-session-cleanup.ts` | 仅有闭案按 `gemini-case-<safeCase>-m` 且硬编码枚举槽位 `1..8` 清理 | 保留 `cleanupClosedCaseAgySessionDirs` 严格限定前缀 `gemini-case-<safeCase>-m`（物理保证房间 `close` 只清内联席目录，**绝不误删借入持久 Worker 的 `gemini-worker-<safeWorkerId>`**），并将清理槽位上限改为按房间实际已分配槽位派生（`1..max(8, nextInlineSlot - 1)`，兼容删席后补入第 9 及以上历史槽位）；新增 `cleanupRetiredWorkerAgySessionDir({ store, workerId, worktreesDir })`，仅在 Worker `state === 'closed'` 且全仓零未释放 Run 时安全删除 `gemini-worker-<safeWorkerId>`。 |
| `packages/protocol/src/turn-spec.ts`、`codex-policy.ts` & `packages/protocol/src/salon-decisions.ts` | `via === 'ask_reply'` 一律强制临时（`forced_ask_reply`）；`implement` 阶段有额外复用限制；非盲 `consult` 默认 Codex 临时；清票仅识别 `control(resume)` | 新增 `isBorrowedPersistentWorker?: boolean`：借入持久席在成员与 Run 策略层冻结 `ephemeralTriState: 'persistent'`，避免非盲收集走 Codex 默认临时；当非盲、非 `inlinePeerAsk` 且 `isBorrowedPersistentWorker === true` 时，同步清除 `forced_ask_reply` 与 `implement` 阶段复用限制（`forceIndependentSession = false`、`allowSessionResume = true`），使作者在 `implement`/`rework` 发起的回合末持久顾问问询与普通公开收集均稳定沿原链复用（普通内联答疑与盲审隔离不变）；V6 `keep: true` 使 Codex 默认持久且禁传 `ephemeral: true`。在协议层新增共享 `isMessageClearingControlPost(post)`，统一识别 V6 `control(step)` 非空 `message` 与历史 V5 `control(resume)` `public`/`brief`，供 `case-advance-history.ts` 与 `packages/ui/src/salon-visuals.ts` 共同消费。 |

### 4.3 持久探索顾问首波边界与 `peer-inline.ts` 零改动保证

- **严格冻结**：`packages/sidecar/src/peer-inline.ts` 及 2A 三驱动中断矩阵零改动。
- **零改动排除机制**：在 `packages/sidecar/src/case-engine-multi.ts` 调用 `peerInline.prepareForParentRun({ ..., turnSpec })` 之前，基于 `turnSpec` 构造浅拷贝 `inlineTurnSpec`，从 `allowedActions.allowedAskTargets` 中过滤掉 `seatKind === 'borrowed'` 的借入持久 Worker（若过滤后为空则置 `inlinePeer: false`），再传入 `peerInline.prepareForParentRun`。
- **回合末顾问畅通**：完整的 `turnSpec.allowedActions.allowedAskTargets`（包含借入持久顾问）继续透传给 `case-prompt.ts`（明确区分哪些内联席可走轮内 `ovsr-peer/ask_peer`、哪些席位含持久顾问走回合末 `ovsr-action: ask_peer`）以及 `case-advance-helpers.ts`（校验并预留回合末 `ask_peer`）。

---

## 5. 设计接缝 3：单轨 10 MCP 工具与状态转移契约表

### 5.1 精确 10 个规范 MCP 工具总览

| 工具名 | `_meta.ui.visibility` | V6 单轨定位与变化摘要 |
| :--- | :--- | :--- |
| `overseer_dispatch` | `['model']` | 单发（默认 `keep: false` 自动退役保工件）/ 持久（`keep: true` 无预算池）/ 按 `workerId` 续问（省略 `keep` 不退役）/ `action: 'retire'` / `action: 'release'`（房内房外统一按 `runId` 释放，无 `confirmedStopped` 仪式）。 |
| `overseer_case` | `['model']` | 严格收敛为 `open / step / close` 3 动作；2 显式循环策略（`round_robin` / `verify_loop`）+ 省略 `policy` 默认一次收集（可选 `blind: true`）；移除四模板写兼容与 `pause/resume/release/acceptVersion/reviewId`。 |
| `overseer_query` | `['model']` | 新增轻量 `workers` 视图取代 `projects.standbySeats`；保留 `projects / list / detail / status / artifact / request / reconcile / case_list / case_detail / case_status` 共 11 视图。 |
| `overseer_stop` | `['model', 'app']` | 纯停机，支持按 `runId`、`workerId` 或 `caseId` 停止在途运行，沿用两事务停稳协议。 |
| `overseer_wait` | `['model']` | 5 态阻塞等待；独立 Worker 请求统一追踪 `runId`，协作房间请求统一追踪 `<caseId>.s<segment>`。 |
| `overseer_submit_wait` | `['model']` | 单次提交（`dispatch` 新建/续问 或 `case(open \| step)` 含启动执行）+ 阻塞等待；保持 640s 硬截止与 512 KiB 4 步裁剪保底回执。 |
| `overseer_open_board` | `['model', 'app']` | 看板轻量启动快照，透出 `entityKind` 与持久 Worker 元信息。 |
| `overseer_board_list` | `['app']` | 双游标分页读取看板 Run/Case 列表与目录抽屉快照（附活跃持久 Worker 列表）。 |
| `overseer_board_detail` | `['app']` | 读取 Run 详情、产物 UTF-8 切片或 Case/Worker 详情。 |
| `overseer_open_scene` | `['app']` | 打开持久 Codex 线程或 Worktree/项目目录现场（临时轮仍拒收）。 |

### 5.2 `overseer_dispatch` 输入 / 预期转移 / 禁止行为契约表

| 场景 / 输入 | 预期状态转移与副作用 | 禁止行为与错误码 |
| :--- | :--- | :--- |
| 新建默认单发：`{ requestId?, brief, profile?, adapter?, purpose?, keep?: false, workspace?, entryPaths?, imagePaths?, sources?, projectPath? }` | 创建 `wrk-<uuid>`（`state='running', segment=1, revision=1`）+ `control(start)` + `run-<uuid>`；干净终态（有效 `completed` 或 `cancelled_before_send`）自动退役（`state='closed', v6.retiredAt=now`，清 `owner_case_id`，清临时 AGY 目录，保留 `runs-v4/<runId>/` 工件）；非干净终态落 `state='waiting'` 保留排查。 | 禁传 `retention` / `prompt`（`-32602`）；禁 `ephemeral:true` + `threadId`（`INVALID_INPUT`）；`worktree` 仅限写任务；写锁或键冲突报 `BUSY` 禁静默建树。 |
| 新建持久 Worker：`{ ..., keep: true }` | 创建 `wrk-<uuid>`（`remaining_runs=0` 无预算池、`v6.keep=true`）；AGY 锚定 `gemini-worker-<workerId>`，Codex 默认持久线程；干净终态落 `state='waiting'`（派生 `idle`）、推进 `current_v`，保留会话目录/线程。 | 禁 `keep:true` + `ephemeral:true`（`INVALID_INPUT/keep_forbids_ephemeral`）；禁用槽位报 `INVALID_INPUT/worker_disabled`，能力不足报 `UNSUPPORTED` 禁自动换驱动。 |
| 房外续问：`{ requestId?, workerId, brief, keep?, entryPaths?, imagePaths?, sources?, model?, thoughtLevel?, mode? }` | 核 `workerId` 为未退役 V6 Worker、`leasedCaseId === null`、全仓零 `released_at IS NULL`；`segment + 1, revision + 1, state='running'`，写 `control(dispatch)` 与新 Run，走 `session-reuse.ts` 连续链 `delta`；省略 `keep` 本轮结束后不自动退役（落 `idle`）；显式 `keep:false` 干净终态后自动退役；显式 `keep:true` 维持持久。 | 已租入活房拒收 `BUSY/worker_leased`（附 `conflictingCaseIds`）；在途拒收 `BUSY/worker_busy`；有未释放 `unknown` 拒收 `STALE_CONTROL/unresolved_runs`；已退役拒收 `STALE_CONTROL/worker_retired`；传历史 V5 Case ID 报 `INVALID_INPUT/not_a_v6_worker`。 |
| 退役：`{ action: 'retire', requestId, workerId, reason? }` | 幂等重放优先；核 `leasedCaseId === null` 且全仓零 `released_at IS NULL`；单事务置 `state='closed', closed_at=now, v6.retiredAt=now, revision+1`，清空闲 `owner_case_id`，写 `control(retire)`；事务外安全清理 `gemini-worker-<safeWorkerId>`（保留所有产物与账本记录）。 | 已租入活房拒收 `BUSY/worker_leased`；存在未释放 Run 拒收 `BUSY/worker_busy` 或 `STALE_CONTROL/unresolved_runs`；禁误删非本 Worker 目录或符号链接。 |
| 统一释放：`{ action: 'release', requestId, runId, reason?, note? }` | 幂等重放优先；按 `runId` 定位 `runs` 行（统一覆盖 V6 Worker、V6 Room 与历史 V5 Case）；核 Run 非活跃态（非 `starting/running/stopping`）；单事务置 `released_at = now`、清匹配 `writer_run_id`（已闭案/退役补清 `owner_case_id`）、归属 `cases.revision + 1`、写 `control(release)` 返回最新 `unresolvedRunIds`。 | 在途 Run 拒收 `STALE_CONTROL/run_still_active`（须先 `overseer_stop`）；不再要求 `confirmedStopped: true`、`caseId` 或 `expectedRevision`；绝不篡改 `runs.status` 或递增 `segment`。 |

### 5.3 `overseer_case`（`open / step / close`）输入 / 预期转移 / 禁止行为契约表

| 动作与场景 | 单事务线性执行序与预期转移 | 禁止行为与错误码 |
| :--- | :--- | :--- |
| `open`：`{ action:'open', requestId, brief, members(1..8), policy?, blind?, end?, maxRounds?, maxReworks?, maxRuns?, workspace?, entryPaths?, imagePaths?, sources?, projectPath? }` | 1. 幂等重放核验与热读 `workers.json` 冻结快照（预检能力与 `sources[]` 64/128 KiB 冻结）。<br>2. 事务内校验全部借入 `workerId` 满足 `keep:true` + 未退役 + `leasedCaseId===null` + 物理空闲 + 只读非盲限制，原子写入 `leasedCaseId=roomId, leasedMemberId=seatId` 并追加 `participatedCaseIds`。<br>3. 写 Room 行（`segment=1, revision=1, state='running'`）、`control(open)`、按需初始 `question(solicit)` 与首轮 Runs，扣减 `remaining_runs` 与占写锁。 | 禁传旧 `action:'start'` / `template` / `retention` / `canHandover` / 顶层 `mode`；借入非持久、已租入、在途或进入正式盲审席均整笔回滚拒收；写锁/键冲突或预算不足整笔回滚。 |
| `step`（纯调席 / 纯 `publish` / 纯补预算）：`{ action:'step', requestId, caseId, expectedRevision, addMembers?, removeMembers?, extraRuns?, publish?: true }`（经 `step-plan` 单源判定 `kind: 'mutate_only'`） | 1. 核幂等、V6 Room、`revision === expectedRevision`、`state === 'waiting'`、全房零 `released_at IS NULL`。<br>2. 先执行 `removeMembers`（归还借入 Worker `leasedCaseId=null` 不删目录，记录 `removedMemberIds`，校验策略最小席位），再执行 `addMembers`（禁复用已移除 `memberId`，内联分配单调 `slotIndex` 或原子借入空闲持久 Worker），按最终名册重解析全部席位 `canAsk`，累加 `extraRuns`。<br>3. 若 `publish:true`，调用 `publishBlindSolicitInTx` 对当前未公开盲 Q1 写入唯一 `gather` 广播（缺卷附 `incomplete:true, missingMembers`）。<br>4. 保持 `state='waiting'`、**`segment` 不变**、`revision + 1`，落 `control(step)` 并返回 `executed: false`、`segment`、`waitId`。 | 历史 V5 Case 拒收 `UNSUPPORTED/legacy_v5_case_readonly`；存在任何未释放 Run 拒收 `BUSY` / `STALE_CONTROL/unresolved_runs`；复用已移除 `memberId` 报 `INVALID_INPUT/member_id_already_used`；0 有效回复 `publish` 拒收 `blind_review_empty`；严禁对已广播 Q1 二次 `publish`；严禁 `step` 引入 `messageScope`/`historyScope`。 |
| `step`（启动执行：缺卷补跑 / 答复 `ask_human` / 新盲审 / 写后直评 `current_v` / 重试 / 返工 / 公开推进；由 `step-plan` 单源判定 `kind: 'launch'`） | 在上述步骤 1→2→3 之后直接续接步骤 4（同事务仅 `revision + 1` 一次，并按调席后最终目标集复检盲审资格）：<br>- **缺卷原 Q 补跑**（未 `publish`、当前 Q1 为 `failed_incomplete`、`blind!==true`、`next` 非 `review/rework/retry`）：仅补仍在当前名册中的原缺席成员，`existingTriggerPostId=Q1`（碰撞置 `NULL` + `turnContext.solicitPostId=Q1`），不改 `current_q`，临时盲审隔离；原缺席已被移除时须改走局部 `publish` 或 `blind:true` 开 Q2。<br>- **答复 `ask_human`**（当前有效退出锚点 `exit.reason === 'ask_human'` 且传入非空 `message`、未显式覆盖 `next`）：恢复原提问者 `askerMemberIds`、原阶段（含首版交付前 `implement` 或 `rework`）、原写权限与原逻辑周期，在 `verify_loop` 写阶段重新核验配对预算，不引入 `messageScope`。<br>- **新盲审**（`blind:true` 或 `next:'review'`）：核最终目标集零借入持久 Worker 后新建 `question(solicit)` `Q2`，更新 `current_q=Q2`；`verify_loop` 绑定 `deliveryPostId=current_v`。<br>- **写后预算耗尽补预算直评 `current_v`**：`verify_loop` 存在有效 `current_v` 且上次因 `budget_exhausted` 未进入评审时，`step({ extraRuns })` 由 `step-plan` 单源判为 `launch` 直接对 `current_v` 开新盲审 Q，**绝不重复写**。<br>- **写后重试**（`next:'retry'`）：`verify_loop` 在 `write_delivery_unverified`/写失败后重跑同写阶段，不增 `reworks_used`。<br>- **返工**（`next:'rework'`）：仅 `verify_loop` 允许，推进逻辑返工周期，核配对预算。<br>- **公开推进**（`next:'continue'` 或省略）：`round_robin` 推进下一正席（附非空 `message` 由共享 `isMessageClearingControlPost` 自动清本轮旧 `complete` 票）；非盲收集新建公开 `solicit`。<br>- **段结转**：退还全部未消费 `return_holds_json` 进 `remaining_runs`、置 `return_holds_json='{}'`、保留 `current_v` 与 `reworks_used`、置 `state='running', reason=NULL, segment+1, revision+1`，回执返回 `executed: true` 与新 `segment`/`waitId`。 | 禁止向未公开旧 Q1 补跑注入新 `message`（需新约束须传 `blind:true` 开 Q2）；禁止借入持久 Worker 进入正式盲审目标集；禁止 `consult`/`round_robin` 房间升权写；歧义停靠（如评审争议未指方向）Fail-Closed 报 `INVALID_INPUT/ruling_direction_required` 不猜测意图；任何预留/写锁/预算失败整笔回滚零副作用。 |
| `close`：`{ action:'close', requestId, caseId, expectedRevision, reason?, summary? }` | 1. 核幂等、存在性（兼容 V6 Room 与历史 V5 Case）、`revision === expectedRevision`、非 `closed`。<br>2. 执行全房 `SELECT ... FROM runs WHERE case_id = ? AND released_at IS NULL`：零在途且零未释放 `unknown` 方可放行（彻底封堵 `case-78df606f`）。<br>3. 单事务原子归还全部借入持久 Worker（`leasedCaseId=null, leasedMemberId=null`）、清空闲 `owner_case_id`、置 `state='closed', closed_at=now, revision+1`、写 `control(close)`。<br>4. 事务外仅清理本房内联席 `gemini-case-<safeRoomId>-m<slot>`，绝不触碰任何 `gemini-worker-<safeWorkerId>`。 | 存在任何 `starting/running/stopping` 拒收 `BUSY/case_has_active_runs`；存在未释放 `unknown` 拒收 `STALE_CONTROL/unresolved_runs`；删除 `acceptVersion` 与 `reviewId` 参数；未广播盲卷留在 `visibility.ts` 隔离集永不解封。 |

### 5.4 `overseer_query(workers)` 与 `overseer_wait` / `overseer_submit_wait` 追踪映射

- **`overseer_query({ view: 'workers', ... })`**：
  - 允许参数：`view`, `projectId?`, `projectPath?`（互斥）, `state?: 'idle' | 'busy' | 'unresolved' | 'retired'`, `keep?: boolean`, `leased?: boolean`, `adapter?`, `conversationId?`, `limit`（1..50，默认 20）, `cursor?`。
  - 实现路径：拟新增 `packages/store/src/queries-workers.ts#queryWorkersViewRead`，常数次批量 SQL（查询 V6 Worker `cases` 行 + 合并所有 `candidateCaseIds` 单次批量查 `runs WHERE released_at IS NULL` + 单次批量查最新 Run），返回 `{ asOf, workers: readonly WorkerInstanceSummary[], nextCursor }`，彻底替代 `queries-standby.ts` 与 `projects.standbySeats`。
- **Wait / SubmitWait 追踪映射（零特判规则）**：
  - `overseer_dispatch`（新建或按 `workerId` 续问，无论 `keep: false` 还是 `keep: true`）：`submit_wait` 与 `wait(requestIds)` 一律按 **`kind: 'run'`（`runId`）** 追踪，收敛态为 `settled`。`packages/store/src/queries-views.ts#queryRunStatusView` 联读归属 V6 Worker 行的 `cases.revision`（经 `StorePort` / `RunStatusView` 透出 `workerId` 与 `workerRevision`），供 `wait-projection.ts` 与 `submit-wait.ts` 统一输出 `workerId`、`runId`、`status`、`revision`、`executionSummary`、`unresolvedRunIds?`。
  - `overseer_case(open)` 与由 `step-plan` 单源判为 `kind: 'launch'` 的 `overseer_case(step)`：回执返回 `executed: true`、新 `segment` 与 `waitId`，`submit_wait` 与 `wait(requestIds)` 一律按 **`kind: 'case'`（`<caseId>.s<segment>`）** 追踪，保留完整 5 态（`pending / standby / settled / superseded / error`）与旧段禁借新段 `exit` 铁律；纯变更 `step`（`executed: false`，如仅调席、纯 `publish` 或非直评场景纯补预算）走 `overseer_case` 同步返回，若通过 `submit_wait` 提交则直接返回已受理回执与最新 `revision`/`state`（绝不等待旧段）。

---

## 6. 设计接缝 4：看板 UI 与投影最小适配

### 6.1 Store 看板投影扩展（V5 4 表零 DDL）
- **`packages/protocol/src/ui.ts`**：在纯浏览器只读类型上做最小向后兼容扩展（零主持工具名、零 `node:*`）：
  - `BoardCompactCaseProjection` 新增可选：`entityKind?: 'worker' | 'room' | 'legacy_v5'`、`policy?: 'gather' | 'round_robin' | 'verify_loop' | null`、`workerMeta?: { keep: boolean; runtimeState: 'idle' | 'busy' | 'unresolved' | 'retired'; profile?: string; adapter: string; leasedCaseId: string | null; leasedMemberId: string | null }`。
  - `BoardRunProjection` 新增可选：`workerInstanceId?: string | null`。
  - `BoardListPayload` 新增可选：`activeWorkers?: readonly Readonly<Record<string, unknown>>[]`（供 Workers 抽屉与配置槽位目录并列展示）。
- **`packages/store/src/board-projection.ts` / `board-exit-projection.ts` / `board-queries.ts`**：
  - 从 `cases.config_json.v6` 派生 `entityKind`、`policy` 与 `workerMeta`（批量聚合 `runs WHERE released_at IS NULL` 派生 `runtimeState`，零 N+1）；保留临时线程脱敏硬顺序 `sanitizeEphemeralBoardRun` 与双游标分页协议零破坏。
  - `queryBoardCaseDetailRead` 在 `members[]` 脱敏后保留 `seatKind` 与 `workerInstanceId`；`board-counts.ts` 保持按 `status = 'unknown' AND released_at IS NULL` 统计全局 `unresolvedUnknownCount`。

### 6.2 `@ovsr/ui` 展示适配与守卫合规
- **独立 Worker 展示（`conversation-lanes.ts` / `MasterListCards.tsx`）**：
  - `keep: false` 单发沿用当前独立 Run 卡片展示不双层嵌套；
  - `keep: true` 持久 Worker（`idle / busy / unresolved`）在活跃泳道展示独立持久 Worker 卡（持久徽章 + 运行态徽章 `空闲 / 运行中 / 待核实` + 租约芯片 `借入房间 <roomId>`）；其借入房间期间产生的房内 Run 继续归属母 Room `.ov-case-group` 聚合展示，不重复分裂。
- **3 态房间与 `unresolved` 占位区（`MasterListCaseGroup.tsx` / `CaseDetailView.tsx` / `CaseSeatCards.tsx` / `CatalogDrawers.tsx`）**：
  - Room 保持 `running / waiting / closed` 3 态与方案 B 紧凑附庸清单，策略徽章展示 `收集 / 盲审 / 轮转 / 写审闭环`（历史 V5 行附轻提示 `V5 历史`）；
  - `CaseSeatCards.tsx` 对 `seatKind === 'borrowed'` 席位展示 `借入 · wrk-...` 只读芯片与直达跳转；
  - `CatalogDrawers.tsx` 的 Workers 抽屉分区展示「运行期持久 Worker 实例（状态与租约归属）」与「`workers.json` 配置槽位目录」；同步贯通 `packages/ui/src/state-model.ts`、`packages/ui/src/state-merge.ts` 与 `packages/ui/src/state-snapshot.ts` 传递 `activeWorkers` 状态切片（不扩大 `packages/ui/src/index.ts` 29 项公共导出），`packages/ui/src/salon-visuals.ts` 复用 `@ovsr/protocol/ui` 重导出的 `isMessageClearingControlPost` 兼容 V6 `control(step)` 与历史 V5 `control(resume)` 清票；
  - `.ov-case-occupancy` 占位红框完整保留（零 `<button>` 绝不自动清除），展示未释放 `unknown` Run、额外 `unresolvedRunIds` 与遗留写锁 `writerRunId`；`host-context.ts` 停稳核查草稿与建议动作文案同步对齐 V6 `step`/`release`/`retire` 语义，严守零 `HOST_ONLY_TOOL_NAMES` 令牌泄漏。
- **架构守卫与原型预审合规**：
  - `packages/ui/src/index.ts` 保持纯 `.ts` 零副作用与既有 29 项公共导出面不变（不静态导入 `.tsx`）；
  - 严守 `tests/architecture/layers.test.ts`（`types: []`、内部零环、`<= 800` 行、`board.css` 必留选择器与禁 `.ov-salon-`）与 `scripts/build-guards.ts`（第三方白名单、AST 安全扫描、`vm.Script` 与体积守卫）；
  - 实施 W4 正式编码前必须先更新 `scripts/ui-preview.ts` 并运行 `pnpm run ui:preview` 生成 `dev-temp/board-preview.html` 看样确认。

---

## 7. 分波实施清单（4 波，每波独立可编译、全绿可提交）

> **跨波编译连续性铁律**：`tsconfig.node.json` 覆盖全仓 Node 包、脚本与全部测试；因此采用**先增量落地新底座（W1）→ 迁出内部引擎与调用方（W2）→ 原子切换单轨公开工具/守卫/测试并统一清删废弃模块（W3）→ 看板 UI 与活体 Spec 收口（W4）**的严格顺序，保证**每一波提交节点均可独立通过 `pnpm run typecheck`、`pnpm run test:spec` 与对应测试集**（绝不在消费方未迁出前提前删除被引用模块）。每波实施前运行 `pnpm run check:capacity` 预检文件余量，确保全部生产与测试单文件严格 `<= 800` 行；每波均须在自动验证通过且完成独立单盲审查后提交。

### Wave 1：协议、驱动锚点与存储 Worker-First 增量底座（`@ovsr/protocol` + `@ovsr/drivers` + `@ovsr/store`）
- [x] 在 `@ovsr/protocol` 增量落地 V6 核心契约（**本波保留既有 V5 协议模块、不修改 `QUERY_VIEWS` / `QUERY_ALL_KEYS` / 公开 MCP Schema，确保 `protocol.test.ts` 与 `wave1-runtime-hardening.test.ts` 零断裂**）：
  - 拟新增 `packages/protocol/src/v6-types.ts`（定义 `V6WorkerConfig`、`V6RoomConfig`、`V6RoomPolicy`、`WorkerRuntimeState`、`WorkerInstanceSummary`、`V6SeatSpec`、`CanAskSpec` 及独立盲审/缺卷公共类型，供后续 W3 迁出 `resume-plan-helpers.ts` 依赖）；
  - 拟新增 `packages/protocol/src/step-plan.ts`（单源无猜测 `step` 线性规划：区分 `mutate_only` vs `launch`，覆盖缺卷原 Q 补跑、答复 `ask_human` 恢复原提问者/阶段/写权/周期、新盲审、写后预算耗尽补预算直评 `current_v`、写后重试、返工与公开推进，并按调席后最终目标集校验零借入持久 Worker 进正式盲审；同时提供内部持久化 V6 冻结名册还原助手 `reconstructPlanFromV6Room`，直接消费 `seatKind`/`slotIndex`/`workerInstanceId`/`canAskSpec` 而不扩大公开输入白名单）；
  - 更新 `packages/protocol/src/salon-decisions.ts` 与 `packages/protocol/src/ui.ts`（新增共享 `isMessageClearingControlPost` 并由 `./ui` 纯函数导出）；
  - 更新 `packages/protocol/src/turn-spec.ts`、`packages/protocol/src/turn-spec-types.ts`、`packages/protocol/src/codex-policy.ts`、`packages/protocol/src/ports.ts`（新增 `isBorrowedPersistentWorker` 同步放开 `forced_ask_reply` 与 `implement` 阶段复用限制、冻结借入持久席 `ephemeralTriState: 'persistent'`、`DriverStartContextPort` 增 `workerInstanceId?: string`、`RunStatusView` 增可选 `workerId`/`workerRevision`；**`query-views.ts` 延至 W3 与 `tool-schemas.ts` 原子切换**）。
- [x] 扩展 `packages/drivers/src/agy-acp.ts`：新增 `computeWorkerGeminiDir` / `computeWorkerSessionKey` 并在 `verifyPersistentDirOwnership` 同时兼容 `agy-dir:worker:<workerId>` 与既有 `agy-dir:<caseId>:m<slotIndex>`；解除槽位生成/校验正则 `1..8` 硬截断为正整数 `[1-9]\d*`（严守 `realpathSafe` 与防符号链接/Junction）。
- [x] 在 `@ovsr/store` 严守 `packages/store/src/schema.ts` 与 `packages/store/src/migrate-v43.ts` 零 DDL 变更：
  - 拟新增 `packages/store/src/writes-worker.ts`（单事务创建 Worker、按 `workerId` 续问、`retire`、`assertWorkerPhysicallyFreeInTx` 与 `0..1` 租约原子更新）；
  - 拟新增 `packages/store/src/writes-case-step.ts`（单事务 `open` 借入原子建房、单调 `slotIndex` 分配、禁复用 `removedMemberIds`、按 `canAskSpec` 重解析 `canAsk`、递增 `rosterRevision`、以及 `step` 四步线性执行序 + 段结转退 `return_holds`）；
  - 拟新增 `packages/store/src/queries-workers.ts`（零 N+1 批量 `queryWorkersViewRead` 与跨 `[workerId, ...participatedCaseIds]` 的 `queryWorkerRunHistoryRead`）；
  - 全链路贯通 `workerInstanceId`：更新 `packages/store/src/writes-case-multi.ts`、`packages/store/src/writes-primitives.ts`、`packages/store/src/writes-case-reserve.ts`、`packages/store/src/writes-start-run.ts`、`packages/store/src/session-keys.ts` 与 `packages/store/src/binding-sync.ts`（全部 V6 Worker Run 强制落盘 `execution_json.workerInstanceId`，`session-keys.ts` 历史步骤读 `execution_json` 对同 `workerInstanceId` 跨房已释放行豁免且全局 `released_at IS NULL` 零豁免）；
  - 更新 `packages/store/src/writes-case-control.ts`（`closeCaseTx` 统一按 `runs.case_id = ? AND released_at IS NULL` 封堵 `case-78df606f` 并原子归还借入 Worker，暂留 `pauseCaseTx` 待 W3 统一删除）；
  - 更新 `packages/store/src/writes-control.ts`（支持 `releaseRunTx` 按 `runId` 房内房外统一释放，以及 `reserveStopControlTx` 一等支持 `workerId` 目标与冻结 `targetRunIds` 幂等重放）；
  - 更新 `packages/store/src/source-freeze.ts`（历史 V5 圆桌 `sources[{ caseId }]` 经轻量只读参与席提取助手解析，不依赖 V6 `compileCasePlan` 输入校验）与 `packages/store/src/queries-views.ts`（`queryRunStatusView` 联读 V6 Worker `revision`）、`packages/store/src/writes-settle.ts`、`packages/store/src/writes-advance.ts`、`packages/store/src/store-handle.ts`、`packages/store/src/index.ts`。
- [x] **W1 自动验证与单盲审查**：通过 `pnpm run typecheck`、`pnpm run test:spec`、`pnpm run test:portable`、`tests/architecture/layers.test.ts`、既有全量单元测试与新增 W1 协议/存储行为单测（核验 V5 4 表 10 索引零变更、6 个唯一索引全动作零冲突、`0..1` 租约、`slotIndex` 突破 8（删席补入第 9 槽）与禁复用 `removedMemberIds`、动态 `canAsk` 重解析、`workerInstanceId` 跨房验键、`stop(workerId)` 精确冻结、闭房 `case-78df606f` 封堵、历史 V5 存量行只读/闭案/释放与圆桌 `sources[{ caseId }]` 兼容），完成 W1 单盲审查并提交。

### Wave 2：Sidecar 引擎、跨房连续会话链与持久探索顾问（`@ovsr/sidecar`）
- [x] 改造会话规划、上下文装配与目录清理：
  - 更新 `packages/sidecar/src/session-reuse.ts`、`packages/sidecar/src/session-reuse-helpers.ts`、`packages/sidecar/src/session-wiring.ts`、`packages/sidecar/src/driver-start-context.ts` 与 `packages/sidecar/src/agy-session-cleanup.ts`（内联席切 `seat.slotIndex`、借入持久席跨房查 `queryWorkerRunHistory` 与 `agy-dir:worker:<workerId>`、透传 `workerInstanceId` 至 `reserveKeys` 与 `DriverStartContextPort`、`hasDeliveredBriefForCurrentCase` 跨房 `delta` 保底、按 `rosterRevision` 在调席后使旧 `deliveredPeerGuide` 失效重发最新轮内/回合末白名单、持久顾问回合末 `ask_reply` 纳入自身连续链、`cleanupClosedCaseAgySessionDirs` 仅清内联席目录并按实际分配槽位派生上限 + 新增 `cleanupRetiredWorkerAgySessionDir`）。
  - 拟新增 `packages/sidecar/src/worker-context.ts`、拟新增 `packages/sidecar/src/service-worker.ts` 与拟新增 `packages/sidecar/src/case-step-reserve.ts`。
- [x] 接入 Sidecar V6 编排并保持 MCP 过渡可编译：
  - 更新 `packages/sidecar/src/case-advance-helpers.ts`（`compilePlanFromCaseDetail` 对 V6 房间走 `reconstructPlanFromV6Room` 直接消费持久化冻结名册，彻底避免 `seatKind`/`slotIndex`/`workerInstanceId`/`canAskSpec` 被 `compileCasePlan` 公开输入校验拒收）、`packages/sidecar/src/case-engine.ts`、`packages/sidecar/src/case-engine-multi.ts`、`packages/sidecar/src/case-engine-stop.ts`（支持 `workerId` 规范停机意图去重与冻结执行）、`packages/sidecar/src/case-advance.ts`、`packages/sidecar/src/case-advance-single.ts`、`packages/sidecar/src/case-advance-gather.ts`、`packages/sidecar/src/case-advance-history.ts`（接入共享 `isMessageClearingControlPost`）、`packages/sidecar/src/case-prompt.ts`、`packages/sidecar/src/case-prompt-directives.ts`、`packages/sidecar/src/dispatch-context.ts`、`packages/sidecar/src/dispatch-parse.ts`、`packages/sidecar/src/service.ts`、`packages/sidecar/src/service-case-multi.ts`、`packages/sidecar/src/service-query.ts`（注册内部 V6 `dispatch`/`retire`/`release`/`open`/`step`/`close`/`workers` 处理与 `stop(workerId)` 路由，落地 `verify_loop` 写后预算耗尽补预算直评 `current_v` 与 `ask_human` 恢复；本波不改 `QUERY_VIEWS` 枚举）。
  - **严格守住零改动红线**：在 `packages/sidecar/src/case-engine-multi.ts` 构造 `inlineTurnSpec` 排除 `seatKind === 'borrowed'` 后再调用 `peerInline.prepareForParentRun`；验证 `git diff packages/sidecar/src/peer-inline.ts` 与 2A 三驱动中断矩阵文件完全为空。
- [x] **W2 自动验证与单盲审查**：通过 `pnpm run typecheck`、`pnpm run test:spec`、Sidecar 全量单测与新增 W2 端到端集成测试（覆盖 AGY/Codex `keep: true` 探索 → 进房回合末 `ask_peer` 顾问（含作者在 `implement` 提问）→ 离房续聊连续链、动态调席后旧 `deliveredPeerGuide` 失效重投递最新白名单、8 席删 1 补第 9 槽位 AGY 目录与闭房清理回归、借入顾问被排除出 `peer-inline`、闭房保持久目录 / 退役清持久目录、`stop(workerId)` 不误停同房兄弟、动态调席后 `blind:true` 拒收借入持久席、盲审隔离与放弃不解封、`ask_human` 恢复与写后预算耗尽直评 `current_v`），完成 W2 单盲审查并提交。

### Wave 3：原子单轨 10 MCP 工具切换、彻底清删废弃模块与测试/软接口同步（`@ovsr/protocol` + `@ovsr/store` + `@ovsr/sidecar` + `@ovsr/mcp` + `plugin/`）
- [x] 原子切换公开 10 工具、Query 视图注册、MCP 校验与 Wait 映射：
  - 更新 `packages/protocol/src/query-views.ts`、`packages/protocol/src/tools.ts` 与 `packages/protocol/src/tool-schemas.ts`（原子注册 `workers` 视图与参数白名单；维持精确 10 个规范工具与 `_meta.ui.visibility` 不变，切至 V6 单轨 `overseer_dispatch` / `overseer_case(open/step/close)` / `overseer_query(含 workers)` / `overseer_stop(含 workerId)` / `overseer_submit_wait`）；
  - 更新 `packages/mcp/src/validation.ts`、`packages/mcp/src/validation-primitives.ts`、`packages/mcp/src/entry.ts`（单次权威封闭校验，严格区分 `profile`/`workerId`/`memberId`，拒收所有废弃动作与参数，保留 14 字段错误投影与防递归守门）；
  - 更新 `packages/mcp/src/submit-wait.ts`、`packages/mcp/src/wait-orchestrator.ts`、`packages/mcp/src/wait-projection.ts`、`packages/mcp/src/wait-validate.ts`、`packages/mcp/src/wait-budget.ts`（独立 Worker 统一按 `runId` 追踪并附 `workerId`/`workerRevision`，协作房间按 `<caseId>.s<segment>` 追踪，纯变更 `step` 由 `executed: false` 同步回执不等待旧段，保留 512 KiB 4 步裁剪）。
- [x] **一次性物理删除全部 V5 废弃模块与全部残余消费点**（零编译断裂）：
  - 先将 `packages/store/src/visibility.ts` 与 `packages/store/src/writes-resume-context.ts` 仍在查询、`recover()` 与来源冻结中使用的有效盲审/缺卷/阶段锚点类型与读取逻辑迁至存续模块（`v6-types.ts` / `step-plan.ts` / `visibility.ts`），确保零悬空导入；
  - `git rm` 删除 `packages/protocol/src/standby-policy.ts`、`packages/protocol/src/resume-plan.ts`、`packages/protocol/src/resume-plan-helpers.ts`、`packages/protocol/src/resume-message-scope.ts`、`packages/protocol/src/resume-self-only.ts`、`packages/store/src/writes-resume.ts`、`packages/store/src/writes-resume-self-only.ts`、`packages/store/src/queries-standby.ts`、`packages/sidecar/src/standby-context.ts`；
  - 同步清理全部入口与消费点：`packages/protocol/src/index.ts`、`intent.ts`、`case-plan*.ts`、`ovsr-action*.ts`、`settlement.ts`、`exit-boundary.ts`、`packages/store/src/index.ts`、`packages/store/src/store-handle.ts`、`packages/store/src/writes-case-control.ts`（删 `pauseCaseTx`、`acceptVersion`/`reviewId`）、`packages/store/src/queries-projects.ts`（移除 `standbySeats`）、`packages/sidecar/src/index.ts`（移除 `standby-context.ts` 重导出）及 Sidecar 剩余旧路由（`pause`/`resume`/`handover`/`retention`/`messageScope`/`self_only`/`confirmedStopped`）。
- [x] 同步软接口文档、守卫、Spec 删档锚点与离线测试迁移：
  - 重写 `plugin/skills/overseer/SKILL.md` 与 `plugin/rules/AGENTS.md` 落地第 2 节软接口边界，同步更新 `tests/architecture/plugin-surface-guard.test.ts`；
  - 全量迁移受影响的单元/集成/系统测试（含 `protocol.test.ts`、`wave1-runtime-hardening.test.ts`）至 V6 单轨契约，删除已被替代的失效旧测试；
  - 同步更新 `docs/specs/*.md` 中指向本次已删除文件的路径引用，保持 `pnpm run test:spec` 当波全绿。
- [x] **W3 自动验证与单盲审查**：通过 `pnpm run typecheck`、`pnpm run version:check`、`pnpm run check:capacity`、`pnpm run test:spec`、`pnpm run test:all` 与 `pnpm run build`，完成 W3 单盲审查并提交。

### Wave 4：看板 UI 最小适配、活体 Spec 终稿与全量收口（`@ovsr/store` 投影 + `@ovsr/ui` + `docs/specs/`）
- [x] 原型预审前置：更新 `scripts/ui-preview.ts` 与 `scripts/ui-preview-scenarios.ts` 补齐 V6 持久 Worker（`idle`/`leased`）、3 态房间与 `unresolved` 占位 Mock 数据，运行 `pnpm run ui:preview` 生成 `dev-temp/board-preview.html` 看样确认。
- [x] 完成看板投影与 `@ovsr/ui` 最小适配：更新 `packages/protocol/src/ui.ts`、`packages/store/src/board-projection.ts`、`packages/store/src/board-exit-projection.ts`、`packages/store/src/board-queries.ts`、`packages/sidecar/src/board-service.ts` 及 `@ovsr/ui` 对应模块（`state-model.ts`、`state-merge.ts`、`state-snapshot.ts`、`conversation-lanes.ts`、`salon-visuals.ts`、`formatters.ts`、`host-context.ts`、`CaseDetailView.tsx`、`CaseSeatCards.tsx`、`CatalogDrawers.tsx`、`MasterListCaseGroup.tsx`、`MasterListCards.tsx`），严守 `packages/ui/src/index.ts` 既有 29 项纯 `.ts` 导出面、`layers.test.ts` 与 `scripts/build-guards.ts` 全部守卫，并补齐 UI 单元/React 集成测试。
- [x] 完整同步 4 份活体 Spec（`docs/specs/kernel-store.md`、`docs/specs/drivers.md`、`docs/specs/case-protocol.md`、`docs/specs/runtime-packaging.md`）与 `AGENTS.md`，淘汰旧句并将长期架构决策写入文末 `## 变更决策与待偿债务`；运行全量 `verify` / `test:all` / `release`，完成 W4 单盲审查并提交；最后以独立收尾提交 `git rm` 移除本 `plan` 与配对 `notes`。

---

## 8. 验收标准

### 8.1 自动验证（离线全绿）
1. **基础与架构守卫**：
   - `pnpm run typecheck`（三套 `tsconfig` 零错误）
   - `pnpm run version:check`（根/协议/7 子包/`plugin/plugin.json` 版本同步）
   - `pnpm run check:capacity`（全仓生产与测试单文件严格 `<= 800` 行）
   - `pnpm run test:spec`（活体 Spec 索引、活动 Plan/Notes 与路径/链接守卫通过）
   - `pnpm run test:portable`（`@ovsr/protocol` + `@ovsr/ui` 零 Node I/O 便携单测通过）
   - `pnpm run test:all`（architecture + unit + integration + system 全量离线通过）
   - `pnpm run build` & `pnpm run release`（11 文件纯静态单层包、`metafile`/AST/`vm.Script` 门禁、ZIP32 与 `.sha256` 验包全通过）
2. **核心行为与不变量回归用例（必含于离线测试套件）**：
   - **Schema 零变更不变量**：校验 `overseer-v4.sqlite` `user_version === 5`、4 张 `STRICT` 表列结构、CHECK 约束、外键及 10 个索引名与 V5 完全一致，且 `migrateLegacyV43Schema` 迁移测试持续通过。
   - **独立单发工件交接 + `verify_loop` 写审闭环**：默认 `dispatch(keep: false)` 完成后自动退役并保留归档报告；新建 `case(open, policy: 'verify_loop', sources: [{ runId }])` 冻结消费该上游报告完成作者写交付 → 强制盲审 → 5 级仲裁（含 `changes_requested` 自动/手动返工、`ReviewBasis` 三态、以及写后预算耗尽经 `step({ extraRuns })` 直接评审 `current_v` 不重复写）。
   - **AGY / Codex 持久探索 → 进房回合末顾问 → 离房续聊**：`dispatch(keep: true)` 独立探索 → `case(open)` 或 `step(addMembers)` 借入为公开只读席/回合末顾问（验证房外直派与 `retire` 均报 `BUSY/worker_leased`，且被排除出 `peer-inline` 目标而 `peer-inline.ts` 零改动）→ 正席经回合末 `ovsr-action: ask_peer` 提问并由持久顾问在原连续会话链以 `delta` 作答 → `step(removeMembers)` 或 `case(close)` 归还（验证房间 `close` 不删 `gemini-worker-<workerId>`）→ 房外按 `workerId` 续聊无缝衔接原会话链 → `dispatch(action: 'retire')` 安全清理自身 AGY 目录并保留产物。
   - **`case-78df606f` 闭房占位封堵**：房间存在 `starting / running / stopping` 在途 Run 或未释放 `unknown` 占位（含历史遗留孤儿）时，`case(close)` 一律拒收；经 `overseer_stop` 停稳或 `dispatch(action: 'release', runId)` 释放后方可闭房。
   - **历史 V5 存量行无缝兼容**：加载合成 V5 存量数据库（含无 `v6` 标记的多模板 Case、已公开交付、未释放 `unknown` Run），验证全视图只读查询、跨案 `sources[]` 引用、`dispatch(action: 'release', runId)`、`case(close)` 与看板展示全部正常，且 `case(step)` 明确返回 `UNSUPPORTED/legacy_v5_case_readonly`。
   - **盲审物理隔离与放弃不解封**：默认收集 `blind: true` / `verify_loop` 评审 / `round_robin` 首轮盲写齐卷前对 Worker 侧实施物理隔离；`failed_incomplete` 支持默认原 Q 缺席补跑（触发 `UNIQUE(trigger_post_id, member_id)` 回落 `trigger_post_id = NULL` 零冲突、禁注新 `message`）、零在途有回复局部 `step({ publish: true })`（封口 `Q1` 禁二次 `publish`）或 `step({ blind: true })` 开新 `Q2`（被放弃的未公开 `Q1` 永久保留在 `visibility.ts` 隔离集，绝不泄漏给本房后续轮或跨案 `sources[]`）。

### 8.2 人工确认（交付前逐项核验）
- [ ] **UI 看板原型看样**：运行 `pnpm run ui:preview` 打开 `dev-temp/board-preview.html`，确认持久 Worker（`idle`/`busy`/`unresolved` 与租约归属芯片）、3 态协作房间、借入席位标识、Workers 抽屉双区展示与 `.ov-case-occupancy` 占位红框布局与交互清晰无回归。
- [ ] **隔离 `next` 通道实机验证**：在物理隔离 `next` profile 下运行 `pnpm run live`（严禁触碰现役正式通道与现役 `overseer-v4.sqlite`），实机抽检 AGY 与 Codex 持久 Worker 跨房连续会话、`verify_loop` 写审与 `overseer_open_board` 看板渲染。
- [ ] **收尾回归与文档清理**：确认全部施工提交已入 Git 历史且 4 份活体 Spec 同步定稿后，以独立收尾提交 `git rm` 移除本 `plan` 与配对 `notes`。
