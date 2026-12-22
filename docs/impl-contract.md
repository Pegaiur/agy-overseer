# AGY Overseer v4.0 工程实现契约

> **定位**：面向 **Antigravity Desktop App** 的单人开发者本地异构团队协作层——保留 v3.0 底层竞态护城河（SQLite 单写、幂等、8s 停稳取证、分段等待、11 文件纯静态包），重构领域模型为 **`Case + Workspace + Run + Post` 四表三态**。  
> **版本状态**：v4.0 精简协作架构已合入 `main`，现行版本 **`4.3.0`**（`package.json`、`src/shared/primitives.mjs`、`plugin/plugin.json` 三处通过 `scripts/version.mjs` 保持严格一致）。  
> **契约规模**：**3 个注册驱动（`agy-acp` / `codex-gpt` / `hermes-acp`）、10 个全量暴露 MCP 工具（`overseer_case` 替代 `overseer_salon`）、8 个业务 IPC `OPS`（`READ_OPS` 4 / `WRITE_OPS` 4）、10 个 `overseer_query` 视图、独立 `overseer-v4.sqlite` 四表（`SCHEMA_VERSION = 5`）**。  
> **平台与验证声明**：Windows Antigravity Desktop App 为首要验证平台；**非 Windows 平台尚未实机验证**。**Hermes ACP 驱动已完成 Windows 实机与全链路验证（默认继承用户 Hermes home + 注入 `HERMES_IGNORE_RULES=1` / `HERMES_ACCEPT_HOOKS=1` 会话级隔离与逻辑 `memoryKey` 互斥，仅显式指定 `hermesHome` 时覆写 `HERMES_HOME`）**（本机缺失可执行文件时诚实返回 `available: false / executable_not_found`）。

---

## 1. 信任边界与纯竞态定位

1. **权限归位宿主**：目录访问、文件读写、工具与命令审批均交由 Antigravity Desktop / Codex / Hermes 宿主 Harness 负责。OVSR 不维护项目白名单、权限档位、`host-policy.json`、ACL 校验或宿主身份门禁。
2. **仅保留两项非权限防呆**：
   - `hasWorkerRoleEnv(env)`：`Boolean(env?.AGY_OVERSEER_WORKER_ROLE?.trim())`，仅非空非空白值拦截防递归（空串/纯空白放行）；`run-mcp.mjs --mode=peer` 仅暴露单工具 `ask_peer`（绑当前 `runId` 与临时 token，不暴露任何主持工具、不自启 Sidecar）。
   - 本地 IPC `instanceId`：仅绑定 `127.0.0.1`，请求/响应关联 `instanceId`，防 Sidecar 轮换串台。
3. **环境变量黑名单清洗**：`src/platform/fs-security.mjs` 中 `buildWorkerEnv` 仅剔除 `ANTIGRAVITY_CSRF_TOKEN`、`ANTIGRAVITY_LS_ADDRESS`、`PLUGIN_*` 及 `STRIP_CODEX_ENV_RE` 匹配项，并注入 `AGY_OVERSEER_WORKER_ROLE`。
4. **防滑向 Orca 红线**：禁止引入通用 CLI 模板、命令透传、PTY 终端、聊天框、自动调度队列、依赖图或自动 `git merge/push`。

---

## 2. 4 表 3 态数据库（`overseer-v4.sqlite`，`SCHEMA_VERSION = 5`）

- 独立数据库 `PLUGIN_DATA/overseer-v4.sqlite` 与产物目录 `PLUGIN_DATA/runs-v4/`；旧 `overseer-v2.sqlite` 离线只读归档，不常驻双引擎共存。
- 四张 `STRICT` 表（`src/store/cases-schema.mjs`）：
  1. `cases`：三态 `running / waiting / closed`，四模板 `single / consult / review_loop / salon`，含 `revision`、`segment`、`remaining_runs`、`return_holds_json`、`current_v`、`current_q`。
  2. `workspaces`：物理 `checkout_key` 唯一键、`kind ('direct' | 'worktree')`、`owner_case_id`、`writer_run_id`、`base_commit`、`lifecycle_json`。
  3. `runs`：`UNIQUE(trigger_post_id, member_id)`，含 `session_key` / `memory_key` 活跃部分唯一索引、`execution_json`、`binding_json`、`result_json`、`released_at`。
  4. `posts`：七类只追加消息 `control / delivery / solicit / reply / ask / handover / broadcast`，含 `request_id` 跨端幂等唯一索引、`(source_run_id, kind)` 唯一索引、`(ref_post_id, from_member)` 答卷去重、`broadcast(ref_post_id)` 齐卷唯一索引。
- **单发最小写入**：`dispatch(input)` 归一化为 `startCase(template='single', maxRuns=1)`，首次受理短事务仅写 1 行 `cases` + 1 行 `posts(control)` + 1 行 `runs(starting)`。
- **跨端幂等重放**：`actor_subject` 与 `conversation_id` 降级为展示标签，仅比对 `canonicalIntent` 与冻结 `cwd`（换目标报 `REQUEST_CONFLICT`）。
- **Workspace 原树保留与重挂**：写锁使用 `WHERE id = ? AND writer_run_id IS NULL AND (owner_case_id IS NULL OR owner_case_id = ?)`，失败返 `BUSY`；写 Run 正常停稳仅清 `writer_run_id`，`waiting` 期间保留 `owner_case_id` 防其他委托借空档改写；崩溃 `recover()` 记 `unknown / handle_lost` 且**不清空未核实 `writer_run_id` / `session_key` / `memory_key`**，由用户确认停稳后经 `overseer_case(action='release')` 按原 `runId` 显式清除。
- **单一盲审可见性过滤与阻断拆分**（`src/store/visibility.mjs`）：凡 `solicit` 标记 `independentReview: true` 的答卷及评审 Run，在对应 `broadcast(ref_post_id = Q)` 落账前，对全部读取路径（`list` / `status` / `detail` / `artifact` / `case_detail` / `case_status` / `board_list` / `board_detail`）统一屏蔽 `preview`、`reportPreview`、路径与切片；历史未广播 Q 由 `buildBlindVisibilityContext` 永久封存（`hidden`），而直连阻断与重审闸门改用 `findBlockingBlindSolicit`（三态：`in_flight` / `ready_to_publish` / `failed_incomplete`），避免失败盲审永久禁言后续顾问。
- **单事务推进与崩溃恢复**（`src/store/cases.mjs`）：末份结算、有效交付、唯一广播、预算校验与后继预留（或 `ExitFact` 落账）收口进同一 `BEGIN IMMEDIATE` 短事务（后继预留受 `SAVEPOINT` 保护，失败仅回滚半批预留而保留已成立交付/广播；I/O 严格留在事务外）；`recover()` 单事务置旧实例活跃 Run 为 `unknown / handle_lost` 并扫描全部遗留 `running` Case（含 0 孤儿 Run 微窗口）转入 `waiting / fault`（区分 `handle_lost` 与 `sidecar_crashed_mid_transition`），同时登记 Run 级与段级 `pendingWakes`。

---

## 3. 10 工具契约、`IPC_MAJOR = 4` 与 `overseer_case`

- **`IPC_MAJOR = 4`**，`IPC_FEATURES = ['workspace_v4', 'cases_v1', 'case_expected_revision', 'workers_hot_reload', 'atomic_drain']`；`ctl/sidecar-client.mjs` 与 `mcp/ipc-client.mjs` 将 `ipcMajor === 3` 纳入合法旧代识别，共用 `evaluateLegacyIdleForTakeover` 门禁（旧代缺失明确数字型 `awaitingSalons` / `activeRuns` / `activeSalons` 时严禁按 `?? 0` 放行自动轮换，一律返回 `BUSY` 提示先核实并手工排空，仅在明确 `=== 0` 时允许自动接管）。
- **IPC 8 个业务操作**：`READ_OPS`（`open_board` / `query` / `board_list` / `board_detail`）+ `WRITE_OPS`（`dispatch` / `case` / `stop` / `open_scene`）。
- **MCP 恒列 10 工具**：
  - 5 个无头共用核心：`overseer_dispatch`、`overseer_case`、`overseer_query`、`overseer_stop`、`overseer_wait`
  - Desktop 2 个增强：`overseer_open_board`、`overseer_submit_wait`（保留 `background: "always"`）
  - Desktop 3 个 App 私用（`visibility: ["app"]`）：`overseer_board_list`、`overseer_board_detail`、`overseer_open_scene`
- **`overseer_case` 5 动作**：`start`（支持 `salonEnd: 'unanimous' | 'explicit'` 与 `maxRounds: 1..32`；系统写入 `protocolVersion: 1`，缺省按历史 Case 兼容）、`pause`、`resume`（推进 `segment += 1`，旧段返 `superseded`；保留 `next` 省略语义——唯一合法后继自动续接，歧义出点 Fail-Closed 拒猜并返回 `reason: 'ruling_direction_required'` 与 `suggestedActions`；存在未释放占位时返 `reason: 'unresolved_runs'` 与 `unresolvedRunIds`）、`close`、`release`（显式释放 `unknown` 遗留写/会话/记忆占位）。
- **`overseer_query` 10 视图**：`list`、`detail`、`status`、`artifact`（`runId` 或 `postId`）、`request`、`projects`、`reconcile`、`case_list`、`case_detail`、`case_status`（与 `open_board`/`board_list`/`board_detail`/`case_detail`/`case_list` 一致暴露 `exit`、`unresolvedRunIds`、`blockingBlind`、`activeRunCount`）。
- **`overseer_stop`**：`{ requestId, runId }` 或 `{ requestId, caseId, expectedRevision? }`（两条分支均必填 `requestId` 并写入 `posts(kind='control')` 幂等落账，重放返回原停止回执不误停后续新段，换目标或换 `expectedRevision` 报 `REQUEST_CONFLICT`）；先冻结推进再按 `capabilities.stop` 逐一中断在途子 Run，诚实返回 `unresolvedRunIds`。
- **`overseer_board_list`**：支持运行分页游标 `cursor` / `nextCursor` 与委托独立分页游标 `casesCursor` / `casesNextCursor`。
- **`overseer_wait` / `overseer_submit_wait`**：保持 5 态（`pending | settled | awaiting_human | superseded | error`）与 `counts` 不变；`waiting`（含 `fault` 业务退出）一律映射为 `awaiting_human`，绝不混入传输层 `error`。仅在 `curSeg === targetSeg` 且 `caseState !== 'running'` 且通过白名单校验时附精简 `exit`（`class` / `reason` / 封闭白名单 `anchor` / `<=3` 枚举 `suggestedActions`）及非空 `unresolvedRunIds`；`pending`、`superseded`（不串台新段出点）与 `error` 不附 `exit`。512 KiB 预算裁剪：Step 1 优先压缩 `summary`/`reason` 保留 `exit`；Step 2 裁 `aliases`/`advisories` 并按需缩为 `{ class, reason }` 或移除可选详情；Step 3 缩为 `{ ref, kind, state }`；Step 4 保留既有兜底语义。
- **统一失败分支 Schema**：`buildMcpErrorResultBranch` 封闭为 13 字段（在既有 11 字段基础上补齐可选 `suggestedActions` 与 `unresolvedRunIds`），经 `extractContractErrorDetails` 在 Sidecar / IPC / `parseResult` / MCP 全链路透传。

---

## 4. 状态协议（`CasePlan` / `TurnContext` / `ReviewBasis` / `ExitEnvelope`）与 Worker 直连

- **纯协议编译与动态上下文**（`src/shared/protocol.mjs`）：
  - **`CasePlan`** 四变体判别联合（`single` / `consult` / `review_loop` / `salon`）：`review_loop` 在 `start` 边界强校验角色互斥（`producers: author+write` 首位为 `lead`、`reviewers: reviewer+read`、`advisors: advisor+read`）；新 `salon` 默认 `salonEnd: 'unanimous'`（同一完整公开轮内全部活跃参与席显式 `complete` 才收敛，顾问不计票），历史旧 Case 保持 `'explicit'`，同时支持显式 `salonEnd: 'explicit'`。
  - **`TurnContext`**（落 `runs.input_json`）：`stage`（`single | consult | implement | review | rework | salon_blind | salon_turn`）与 `via`（`ask_reply | ask_return | handover`）解耦，`ask_return`/`handover` 严格继承 `(stage, cycle)` 不重复扣减 `maxReworks`；仅 `implement`/`rework` 有效交付推进 `current_v`。
  - **`ReviewBasis`**（三态交付证据）：`frozen`（隔离 `worktree`/`reuse` 冻结补丁并支持前后版本客观对比，零变更阻断自动复审）、`live`（`direct` 模式真实语义，不再伪造 `0/0/0`）、`unavailable`（证据缺失时强制降级 `review_unverified`）。
- **4 类出点与自主闭环**：
  - 每次 `running → waiting` / `closed` 同事务将最小 `ExitFact`（`class` / `reason` / 封闭 `anchor`，严禁含正文/路径/摘要/`ask_human.question`）写入 `posts(kind='control').payload.exit`，读时经定向索引投影为带 `segment`/`revision`/`activeRunCount`/`unresolvedRunIds`/`suggestedActions`（`<=3`）的 `ExitEnvelope`。
  - 4 类穷尽出点：`converged`（`review_approved` / `consult_gathered` / `salon_converged` / `single_completed`）、`needs_ruling`（`ask_human` / `review_unverified` / `rework_disputed` / `rework_no_change` / `rework_outcome_missing` / `max_reworks_reached` / `max_rounds_reached` / `budget_exhausted` / `invalid_action` / `action_parse_incomplete`）、`fault`（`handle_lost` / `sidecar_crashed_mid_transition` / `review_incomplete` / `worker_preset_missing` / `workspace_busy` / `run_failed` / `run_blocked` / `run_unknown`）、`interrupted`（`paused` / `stopped` / `stopped_during_settlement` / `stopped_during_handover` / `run_cancelled`）。旧 `review_completed` 无明确全员 `approve` 证据时强制投影为 `needs_ruling / review_unverified`，严禁追认通过。
  - **自主 `review_loop` 与 `complete.outcome`**：`review` 仅认 `approve | changes_requested | unverified`（彻底退役全文正则，缺/错写一律落 `unverified`）；`rework` 仅认 `changed | disputed | no_change`（`direct` 漏写停 `rework_outcome_missing`；`worktree`/`reuse` 正常完成且无畸形块、客观确有变更时容忍按隐式 `changed` 进入只读 R2，零变更停 `rework_no_change`）。`I1→R1`、`R1(changes_requested)→I2`、`I2(有效变更)→R2`、`salon` 盲写齐卷→公开轮、公开轮轮转、`ask_peer` 返航与同阶段 `handover` 保持 `running` 同段零打扰。
  - **齐卷仲裁优先级**：缺必答卷且无在途 → `fault / review_incomplete`（不广播）；齐卷落唯一 `broadcast` → ① `actionError` → ② `ask_human`（业务最高优先）→ ③ `unverified` → ④ `changes_requested`（校验 `maxReworks` 与 `remainingRuns >= 1 + reviewers.length`）→ ⑤ 全员显式 `approve`（`reviewBasis === 'unavailable'` 降级 `review_unverified`）。
  - **组合协作**：支持 `review_loop` + 只读 `advisor` 侧翼求助与多 `author` 同树 `handover` 接力（默认由最后实际交付者承担返工）。

### Worker 直连通信与三平级驱动

1. **全运行时回合末 `ovsr-action`**（`src/shared/peer.mjs` + `src/sidecar/peer.mjs`）：`ask_peer`、`handover`、`ask_human`、`complete`（支持阶段相关有限枚举 `outcome`）；仅限名册预授权对象、深度固定为 1、同树交棒前任停稳后生效、盲审中禁止临时互通；问 N 人预扣 `N + 1`（返航额度入 `return_holds_json`）。
2. **可选 ACP 轮内单工具 `peer-mcp`**（`src/mcp/peer-server.mjs` + `plugin/runtime/run-mcp.mjs --mode=peer`）：多成员模板默认 `peerMode: 'inline'` 且内置 ACP 槽位（`worker`/`heavy-worker`/`agy-expert`）默认 `inlinePeer: true`（`single` 默认 `end_turn`，`custom-*` 默认 `false`），受 `member.inlinePeer !== false`、`canAsk` 非空、深度 `< 1`、非盲审与驱动能力约束（不支持时静默回落回合末 `ovsr-action`）；在父 `runQueues` 外等待，默认超时 `90s`，父停止时级联中断子 Run。
3. **公共 ACP 与三平级驱动**（`src/adapters/acp-transport.mjs`、`acp-session.mjs`、`driver-registry.mjs`）：平级注册 `agy-acp`、`codex-gpt`、`hermes-acp`。`workers.json` 升为 `schemaVersion: 2`（内存兼容 v1），支持全部内置槽位（`worker` / `heavy-worker` / `agy-expert` / `gpt-expert`）覆写 `adapter` 指派任意已注册驱动（下游 `role`/`mode`/`capabilities`/`model`/`effort`/`memoryScope`/`inlinePeer` 与派发参数边界一律按生效 `adapter` 计算与校核；改绑 `hermes-acp`/`codex-gpt` 缺省归 `null`，改绑 `agy-acp` 须显式提供有效 `model`/`effort`，改绑不支持 `inlinePeer` 的驱动缺省归 `false`）、可选顶层 `driverPriority`（有序无重复子集或全量，未列按默认顺序补齐；仅用于目录稳定排序与不可用报错 `alternatives` 推荐，严禁自动降级换档）、`memoryScope`（`run`/`case`/`project`/`worker`）与 `inlinePeer`；Sidecar 对 `workers.json` 保持严格只读并做局部坏槽位/坏 `adapter`/坏 `driverPriority` 容错隔离。
4. **Hermes ACP 驱动与诚实状态**（`src/platform/hermes-exe.mjs` + `src/adapters/hermes-acp.mjs`）：默认继承用户 Hermes home 并注入 `HERMES_IGNORE_RULES=1` / `HERMES_ACCEPT_HOOKS=1` 实现会话级隔离（保留逻辑 `memoryKey` 互斥，绝不新建空目录或复制用户凭据；仅显式传入 `hermesHome` 时覆写 `HERMES_HOME`）；默认 RPC 超时 `45s`，模型支持唯一 `provider:model` 后缀匹配并对齐 `config_drift`，写任务默认请求 `edit_approval_policy="workspace_session"`、只读任务保持/恢复 `"ask"`，未安装 CLI 时诚实报 `available: false / executable_not_found`。
5. **原树重挂与 `scope` 裁剪冻结**（`src/adapters/worktrees.mjs` + `source-context.mjs`）：`attachExistingWorktree()` 仅核验既有工作树不建新树、不清理未提交改动；`scope` 非空时仅对 `inScope` 路径生成补丁与冻结新增文件，并保留 `outOfScope` 清单供审阅披露；`direct` 模式输出 `ReviewBasis.kind = 'live'` 中性现场说明，隔离模式支持前后版本冻结对比。
6. **`agy-acp` / `codex-gpt` 跨轮次会话复用、精确增量上下文与纯 Wire 用量摘要**（`src/sidecar/session-reuse.mjs` + `src/adapters/{agy-acp,agy-acp-rpc,acp-lifecycle,codex-gpt,source-context}.mjs`）：
   - **资格与隔离红线**：对 `agy-acp`（`session/resume` + 持久会话目录）与 `codex-gpt`（轻量无目录 `thread/resume`）开启跨轮复用（`hermes-acp` 复用同一纯判定框架但默认关闭）；`review_loop` 作者 `implement → rework`、公开 `salon_turn`（`salon_blind` 首轮无旧持久会话时独立 `seed`，齐卷后定向或顺序续跑统一归一化为 `salon_turn` 复用）、持久非盲 `consult`、`ask_return` 与接收方自身兼容 `handover`（均跟随所属 Case 模板、阶段与生效策略）命中跨轮复用；`single` 默认不自动跨轮复用（不创建持久会话目录，仍保留显式 `sessionKey` 守跨案互斥）；`codex-gpt` 临时与持久策略经 `src/shared/case.mjs#resolveCodexEphemeralPolicy` 统一判定（`store/cases-runs`、`session-reuse` 与 `case-dispatch` 共享单一真相源，按生效驱动 `adapter === 'codex-gpt'` 覆盖改绑槽位与 `custom-*` 预设）：① 强制隔离轮（`review_loop.review`、独立盲审 `consult`、`salon_blind` 显式重试、`ask_reply`）恒为 `ephemeral: true`（显式传 `ephemeral: false` 或携带运行级 `threadId` 亦不得解除盲审/隔离红线）；② 新建 `single` 与普通非盲 `consult` 在未传 `threadId` 且未显式 `ephemeral: false` 时于建案边界固化 `config.codexDefaultEphemeral: true`，默认按临时执行（放弃离线 `reconcile`、手动 `threadId` 续聊、15 分钟静默探活、断线补读与空终稿补读），显式 `ephemeral: false` 或传合法 `threadId` 时保持持久（`single` 仍不放开自动跨轮复用，非盲 `consult` 保留跨轮复用）；③ 正式解析、Case 归一化、幂等规范意图与落库 `config.ephemeral` 完整区分省略、`true`、`false` 三态，历史旧案（缺失 `ephemeral` 与 `codexDefaultEphemeral`）维持原有持久语义不断链；④ `salon`（正常首轮及公开轮）与 `codex-gpt` 作者主线程省略 `ephemeral` 时保持默认持久复用且不会自动归档（短平快讨论可显式传 `ephemeral: true`）；⑤ 混合驱动 `consult` 与省略 `ephemeral` 的非 `codex-gpt` 委托不受默认临时策略误伤，非 `codex-gpt` 单发显式传入 `ephemeral`（含 `true`/`false`）以 `driver_param_unsupported` 拒收。
   - **稳定槽位、锁键与回收（`agy-acp`）**：物理目录按 Case 冻结名册槽位序号映射到 `gemini-case-<caseId>-m<slot>`（防非 ASCII 碰撞），由确定性锁键 `agy-dir:<caseId>:m<slot>`（或原始 `start` 控制帖显式 `sessionKey`）受 `runs_active_session_uq` 保护；AGY 驱动仅在获得 `state.sessionId` 后成对回显 `sessionKey + acpSessionId`（防结算差量补写覆写锁键）；已拉起进程未投递阻断（含 `resume_failed`）附 `preStartBlocked: true` 退回预算且绝不静默降级 `session/new`；闭案清理统一收口于 `close`/`release` 与 `launchOneRun` 全部退出路径（含无句柄早退与 `settleTask.finally`），未释放 `unknown` 绝不删目录，无磁盘 `storedDir` 的成员（如 `codex-gpt`）直接跳过目录清理。
   - **`codex-gpt` 跨轮 `thread/resume` 与连续性护栏**：无磁盘会话目录（`sessionDir: null`、`keepSessionDir: false`、绝不合成 `agy-dir:` 键）；锁键优先保留原始 `start` 显式 `sessionKey`（经一致归一化），无显式键时 `resume` 用 `codex-thread:<resumeSessionId>`、`seed` 为 `null`，双键互斥保护显式跨案锁与绑定线程不相互覆写；`resume` 仅在最新持久运行已释放 `completed`、同时具备 `binding.threadId` 与 `binding.turnId`（或 `run.turnId`）、兼容指纹一致且 `salon_blind` 已齐卷广播时命中，并向驱动透传 `spec.input.threadId` 与 `spec.expectedLastTurnId` 复用 `checkThreadContinuity`（`thread/resume` 或 `external_thread_activity` 诚实失败退预算，绝不静默新建线程，下轮规划退回 `seed` 冷启）；调用方显式指派不同 `run.input.threadId` 时不得覆盖；`codex-gpt.mjs` 在 `currentBinding()` 中透传 `spec.sessionMeta` 并严格排除保留键（`sessionKey`、`threadId`、`turnId`、`ephemeral`、`requested`、`observed`、`model`、`reasoningEffort`、`desktopProjectId`）。`projectRunStatus` 仅在 `codex-gpt`、非 `hidden`、非 `blindPending` 且非临时（`binding.ephemeral !== true` 且 `input.ephemeral !== true`）时条件回传 `threadId`。
   - **精确增量上下文与纯 Wire 用量**：跨轮 `resume`（`agy-acp` 与 `codex-gpt` 共用通用“同一会话”增量提示）启用 `contextMode: 'delta'`，仅基于 `source-context.mjs` 返回的完整展示（未截断、未跳过且非纯 `preview` 兜底）`deliveredReplyPostIds` 与连续会话链自产答卷做差集去重，Case 级 `sourceRun` 仅在连续会话链已完整交付同模式来源（`deliveredSourceRunId` + `deliveredSourceMode`）时省略，仅当 `delivery.sourceRunId` 属本连续会话链时省略自写补丁正文并保留交付依据、`reviewBasis` 与范围缺口；`agy-acp` 按字段优先消费原生 ACP wire `session/prompt.usage` 并以 `usage_update` 补足缺省字段零 I/O 落账纯数值 `runs.result_json.usageSummary`（严禁把缺失字段伪造为 0，仅在具备计数依据时生成命中率与掉缓存指标）。

---

## 5. 纯 Node 进程树停稳、统一静态包与看板 UI

- **纯 Node + `taskkill /T /F` 8s 四阶段停稳**（`src/platform/process-tree.mjs`）：优雅取消 `4s` + 强杀观察 `3s` + 收尾 `1s`，统一 6 键 `stopEvidence`，`endTurnReceived` 锁存防晚到停止覆盖。
- **统一 11 文件纯静态单层包**：`scripts/build.mjs` 输出单文件 `plugin/dist/board.html` 与 `dist/agy-overseer/`（含随包按需配置手册 `skills/overseer/workers-config.md`）；`scripts/release.mjs` 装配同构 `dist/release/agy-overseer-v<version>-win-local.zip` 并经 `verifyReleaseArchive` 验包（零 `.exe`、零 `node_modules`、零非 `node:*` 外部导入、零个人本机路径泄漏、无 `disabled` 字段）。
- **看板 UI 8 模块**（`src/ui/`）：`board.mjs`（精确 4 导出）、`state-store.mjs`、`controller.mjs`、`shell.mjs`、`run-card.mjs`、`case-card.mjs`（替代退役的 `salon-card.mjs`）、`primitives.mjs`、`markdown.mjs`（零改动）。委托摘要与等待详情面板按 4 类出点区分渲染（`data-exit-class`：`converged` 绿 / `needs_ruling` 橙 / `fault` 红 / `interrupted` 中性），展示 `suggestedActions` 中文建议动作与 `unresolvedRunIds` 未停稳占位提示；旧 `review_completed` 无结构化通过证据时保守归入 `needs_ruling`。严禁导入 `contract.mjs`/`tool-defs.mjs`/`case.mjs`/`peer.mjs`/`paths.mjs`；`dist/board.html` 内联脚本严禁出现 `overseer_dispatch`、`overseer_salon`、`overseer_case`、`overseer_wait`、`overseer_submit_wait`。
- **单向依赖分层**：`shared → platform → store → adapters → ctl → sidecar → mcp → ui`。
- **错误码清单**（`ERROR_CODES`）：`WORKSPACE_REQUIRED`、`WORKSPACE_AMBIGUOUS`、`NOT_FOUND`、`REQUEST_CONFLICT`、`STALE_CONTROL`、`BUSY`、`SIDECAR_OFFLINE`、`UNSUPPORTED`、`TOO_LARGE`、`INVALID_INPUT`。
