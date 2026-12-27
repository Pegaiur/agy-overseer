---
name: overseer
description: OVSR 委托协作、派单、盲审返工、查询与收尾。
---

# OVSR 手册

## 1. 工作区与 10 个规范工具
5 个无头共用核心工具（`overseer_dispatch`/`overseer_case`/`overseer_query`/`overseer_stop`/`overseer_wait`）+ Desktop 增配（`overseer_open_board`/`overseer_submit_wait`）与 3 个看板专用工具（`overseer_board_list`/`overseer_board_detail`/`overseer_open_scene`）。查进度调用 `overseer_query`（10 视图，支持 `projectPath` 与 `projection`/`detail`；`projects` 视图默认 `full`，传 `projection: "compact"` 可省略历史 `workspaces` 明细，且顶层附 `callerConversationId` 供自查当前会话 ID）或 `overseer_open_board`；`overseer_dispatch` 与 `overseer_submit_wait` 兼容 `brief` 与 `prompt`。默认作用于当前单根工作区，遇 `WORKSPACE_REQUIRED` 补传 `projectPath` 原号重试，跨仓传绝对路径或 `file://` URI。

## 2. 目录选型、简报撰写与诚实披露
发起委托前默认调用 `overseer_query(view:"projects", projection:"compact", includeWorkers:true)` 读取轻量实时目录（需检查历史工作树明细时再省略 `projection` 或显式传 `projection:"full"`）。全部内置槽与自定义预设均由用户自由配置，选型以实时返回的 `enabled`、`available`、`adapter`、`model`、`effort` 与 `capabilities` 为准，仅从启用且可用并满足能力要求的槽位中选择，并尊重用户显式指定的槽位。单发按任务意图显式传入 `workerId` 与 `purpose`（只读调研用 `research`，只读评审用 `review`，实际改动用 `implement`），并按生效 `adapter` 使用驱动专属参数。`model`/`effort` 为 `null` 表示沿用驱动本机默认配置，按中性待观测对待；需要独立外部视角或异构核验时，结合实际模型族差异、驱动差异与任务胜任度综合选型。撰写 `brief` 时一次性提供清晰目标、必读入口、输出结构骨架、定性篇幅预期与可核验验收标准；多波或跨文件委托优先以相对路径 `entryPaths` 引用必读文档与源码入口以瘦身简报（避免整段粘贴长文），让运行时按阶段注入的协作指引负责 `ovsr-action` 格式。运行前据目录诚实披露不可用原因并交用户决策，运行后据 `requested`/`observed` 披露实跑档位；调整 `workers.json` 或排查 `workerWarnings` 时按需读取同目录 [workers-config.md](./workers-config.md)。

## 3. 并发、原树返工与 worktree 授权
只读任务并行执行，同检出活跃写冲突时按 `BUSY` 避让；若 `BUSY` 返回 `conflictingCaseIds`，可经 `overseer_query`（`case_status`/`case_list`/`list`）查看建案归属 `conversationId` 作为同仓兄弟会话联系线索（仅作账本创建线索，严禁据此自动释放或跨案强停）。`review_loop` 原树返工与 `consult` 只读复核均支持 `workspace: { mode: "reuse", workspaceId }`；**新建 `worktree` 须先获用户明确授权**，非本轮点名且无风险时调用 `ask_question` 提供等待避让等选项，工作树清理、合并与推送均由用户决定。`codex-gpt` 临时策略按生效 `adapter: "codex-gpt"` 生效（`ephemeral: true` 与 `threadId` 互斥，`ephemeral: false` 可与 `threadId` 同传）：`single` 与普通非盲 `consult` 默认 `ephemeral: true`；长时复杂查证或需离线 `reconcile`/续聊核实时显式传 `ephemeral: false`；`salon` 与作者主线程默认持久；强制隔离轮（`review_loop.review`、独立盲审 `consult`、`salon_blind` 重试、`ask_reply`）恒为临时。

## 4. 幂等、等待与 Worker 直连
每次写操作分配唯一 `requestId`（以常规前缀命名，避开 `salon.`）；写后断线或超时报 `WRITE_UNCERTAIN` 时先调用 `overseer_query(view:"request")` 核实账本再决定后续动作。提交即等使用 `overseer_submit_wait`，批等或续等使用 `overseer_wait`（以阻塞等待替代轮询；5 态结果中 `waiting` 映射为 `awaiting_human` 附精简 `exit` 与 `unresolvedRunIds`，旧段 `superseded` 自动隔离）。回合末 `ovsr-action` 支持 `ask_peer`/`handover`/`ask_human`/`complete`；多成员默认 `peerMode: "inline"`，在允许互通且满足轮内直连条件时启用，否则按阶段协议回落回合末动作。Worker 子进程保持单层执行，不递归派单。

## 5. 委托控制、拆批止损、盲审与 release 收尾
`overseer_case` 承载 `single`/`consult`/`review_loop`/`salon` 与 `start`/`pause`/`resume`/`close`/`release`，控制与停止操作携带 `expectedRevision`（优先从写回执获取：`overseer_case` 为 `data.revision`，`overseer_submit_wait` 为 `data.receipt.revision`，或从 `overseer_query(view:"case_status")` 的 `revision` 读取），遇 `STALE_CONTROL` 先刷新 `case_status` 获取最新 `revision` 再决定是否继续控制。`close` 闭案须区分 `reason` 与 `summary`：`reason` 仅填去首尾空白后 1–128 字符、无内部空白与控制字符的短令牌（如 `manual_close`、`review_complete`；非法或省略将归一为 `manual_close`），自然语言闭案说明与交付总结请写入 `summary`。独立只读盲审使用 `consult` 并显式传入 `independentReview: true`：齐卷广播前对 Worker 侧实施物理隔离（同案与跨案 `sourceRunId` 均不透出未广播盲卷，禁止盲审成员互通与在途重开），外部查询、看板、`artifact`、`reconcile`、`open_scene` 与 `close` 不设硬锁（仅附轻提示 `blindReviewPending`/`blockingBlind` 且闭案清零；宿主在盲审齐卷前应自觉避免提前剧透给仍在途的另一成员）。盲审部分缺卷（`failed_incomplete`）时：`resume` 省略 `next`（或 `next: "continue"`）默认复用原征询 `Q` 仅补跑缺席成员并合卷重入仲裁；`resume(next: "review")` 另开新 `Q2` 整轮重审；零在途且至少有 1 份有效回复时可显式 `resume(next: "publish")` 局部公开（`incomplete: true`），公开后须显式指定 `rework`、`continue`、`review` 或 `close`。复杂任务按独立根因合理拆批；新 `review_loop` 默认 `maxReworks=0`（需自动返工时显式传 `maxReworks>0`），评审提出 `changes_requested` 后仅在尚有剩余返工次数且剩余额度满足 `1 + reviewers.length` 时自动续轮；同一类缺陷连续复现时先重评范围与根因再决定是否继续返工，启动返工前核实完整报告与验收证据以区分代码缺陷、环境受限与仅缺补证。新 `salon` 默认 `salonEnd: "unanimous"`（同公开轮活跃参与席全员显式 `complete` 收敛）。案件裁决以结构化 `exit` 为准，出点分 4 类 `exit.class`：`converged` / `needs_ruling` / `fault` / `interrupted`，遇歧义出点依 `suggestedActions` 显式传 `next` 或 `close`。终态核对实际改动与 `stopEvidence`，`unknown` 遗留占位先确认停稳，再按原 `runId` 经 `action: "release"` 显式清除。
