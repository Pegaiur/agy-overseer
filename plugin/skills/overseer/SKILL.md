---
name: overseer
description: OVSR 委托协作、派单、盲审返工、查询与收尾。
---

# OVSR 操作手册

## 1. 工作区与工具分层
- **工具分工**：5 个无头核心工具（`overseer_dispatch`、`overseer_case`、`overseer_query`、`overseer_stop`、`overseer_wait`）+ Desktop 增配（`overseer_open_board`、`overseer_submit_wait`）+ 3 个看板私用工具。
- **查询与工作区**：查进度调 `overseer_query` / `overseer_open_board`。默认跟随当前工作区；遇 `WORKSPACE_REQUIRED` 补 `projectPath` 原号重试，跨仓传绝对路径。

## 2. 驱动选型与配置
- **内置槽位**：默认 `worker` 常规、`heavy-worker` 重构、`agy-expert` 评审、`gpt-expert` 复核。
- **自定义配置**：`workers.json` v2 支持为全部内置槽位覆写 `adapter`（`agy-acp`/`codex-gpt`/`hermes-acp`）、配置 `driverPriority`（仅作目录排序与不可用 `alternatives` 推荐，严禁自动降级换档）及 `memoryScope`（Hermes 默认继承用户 Hermes home 并注入 `HERMES_IGNORE_RULES=1` / `HERMES_ACCEPT_HOOKS=1` 会话级隔离与逻辑 `memoryKey` 互斥，仅显式传 `hermesHome` 时覆写 `HERMES_HOME`）。编辑配置或排查 `workerWarnings` 时按需读取同目录 `workers-config.md`。
- **诚实披露**：据 `requested`/`observed` 披露实跑档位；缺 Codex 用纯 AGY，Hermes 缺 CLI 时诚实披露 `available: false / executable_not_found`，严禁静默换档。

## 3. 并发、原树返工与 `worktree` 授权
- **读写并发**：只读并行；同检出活跃写冲突返 `BUSY`。复核带冻结产物的隔离 `worktree` 来源时附 `sourceRunId` + `sourceMode:"changes"`（`direct` 复核检查实时工作区现场）。
- **原树重挂与新建授权**：`review_loop`/`consult` 可通过 `workspace.mode="reuse"`（配 `workspaceId`）重挂既有工作树原树返工。**新建 `worktree` 须经用户明确授权**；除非本轮用户已明确点名且无风险，否则须调用 `ask_question` 征询（选项必含等待避让）；严禁静默建树、自动清理、合并或推送。

## 4. `codex-gpt` 会话持久性策略
按生效驱动判定（`ephemeral: true` 与 `threadId` 互斥；`ephemeral: false` 可与 `threadId` 同传）：
- **默认临时**（`single` 与普通非盲 `consult`，未传 `threadId` 且未显式 `ephemeral: false`）：不落 Codex 列表，放弃离线 `reconcile`、手动 `threadId` 续聊、15 分钟静默探活、断线补读与空终稿补读。长时复杂查证或需核实续聊时显式传 `ephemeral: false`（`single` 仅提供持久现场与手动续聊，不自动跨轮复用；非盲 `consult` 保留跨轮复用）。
- **默认持久**（`salon` 与作者主线程）：跨轮复用且**不会自动归档**；短平快讨论可显式传 `ephemeral: true`。
- **强制隔离轮恒为临时**（`review_loop.review`、独立盲审 `consult`、`salon_blind` 显式重试、`ask_reply`）：显式传 `ephemeral: false` 不可解除。

## 5. 幂等、等待与 Worker 轮内直连
- **幂等与等待**：写操作各带唯一 `requestId`；异常先查 `request`/`status`/`case_status`，禁换号重派。提交即等用 `overseer_submit_wait`（含各模板 `start`/`resume`），批等/续等用 `overseer_wait`（`run`/`case`）。等待 5 态不变（`waiting` 含 `fault` 映 `awaiting_human` 而非传输层 `error`），当前段非运行态附精简 `exit`（`class`/`reason`/`anchor`/`suggestedActions`）与非空 `unresolvedRunIds`（`superseded` 不串台新段）。
- **回合末动作（`ovsr-action`）**：支持 `ask_peer` / `handover` / `ask_human` / `complete`（深度固定为 1，盲审中禁临时互通）：
  - `review` 阶段 `complete.outcome` 仅认 `approve` / `changes_requested` / `unverified`（缺/错写一律落 `unverified`）。
  - `rework` 阶段仅认 `changed` / `disputed` / `no_change`（`direct` 漏写停 `rework_outcome_missing`；`worktree`/`reuse` 确有客观变更时容忍按隐式 `changed` 复审，零变更停 `rework_no_change`）。
- **轮内直连（`inlinePeer`）**：多成员模板默认 `peerMode:"inline"`，内置 ACP 槽位（`worker`/`heavy-worker`/`agy-expert`）默认 `inlinePeer: true`，`single` 与 `custom-*` 默认关闭，可显式设 `inlinePeer: false` 禁用；驱动不支持（如 `codex-gpt`）时静默回落回合末 `ovsr-action`。

## 6. 委托控制、4 类出点、盲审与 `release` 收尾
- **四模板与五动作**：`overseer_case` 承载 `single`/`consult`/`review_loop`/`salon` 与 `start`/`pause`/`resume`/`close`/`release`；`overseer_case` 控制动作（`pause`/`resume`/`close`/`release`）及按 `caseId` 停止的 `overseer_stop` 传 `expectedRevision`（按 `runId` 停止不传），遇 `STALE_CONTROL` 仅刷新状态。
- **自主闭环与收敛**：
  - `review_loop`：角色互斥（`author+write` / `reviewer+read` / 可选 `advisor+read`）、配置正数 `maxReworks`（默认 `0` 不自动返工）且返工次数与运行额度（`>= 1 + reviewers.length`）均充足时自主闭环 `I1→R1→I2→R2`（同段不唤醒）。
  - `salon`：默认 `salonEnd:"unanimous"`（同一完整公开轮全部参与席显式 `complete` 收敛，顾问不计票），可显式改传 `explicit` 或设 `maxRounds: 1..32`。
- **4 类出点（`exit.class`）与续接**：
  - `converged`（已收敛）/ `needs_ruling`（待裁决，含 `ask_human`/`review_unverified`/`rework_disputed`/`rework_no_change`/`rework_outcome_missing`）/ `fault`（异常阻断，含 `handle_lost`/`review_incomplete`/`worker_preset_missing`/`rework_failed`/`rework_blocked`/`rework_unknown`）/ `interrupted`（已中断，含 `rework_cancelled`，停稳看 `activeRunCount`/`unresolvedRunIds`）。
  - `resume` 省略 `next` 仅在唯一合法后继自动续接；歧义出点（如 `rework_disputed`/`rework_no_change`/`rework_outcome_missing`/盲审 `ask_human`/`review_approved`/`consult_gathered`）Fail-Closed 返 `ruling_direction_required` 与 `suggestedActions`，须显式传 `next` 或 `close`。
- **盲审与派单原则**：独立盲审齐卷广播前屏蔽答卷正文与预览；盲审简报须写明项目信任边界，无未决阻塞且验收有据即止，复核仅看增量与直接影响。实施派单只给现象、线索、对外约定与验收，不代定实现和测试写法；返工只补新证据与偏差。
- **收尾与跨会话接力**：终态核改动与 `stopEvidence`；`unknown` 遗留写/会话/记忆占位须确认停稳后经 `action:"release"` 按原 `runId` 显式清除。跨会话接力时，非创建会话可凭 `caseId` 调 `case_detail`/`overseer_wait` 查看或等待，并以 `caseId` + `expectedRevision` 调 `resume`/`close` 等控制动作协同，看板默认“全部对话”视图可见。
