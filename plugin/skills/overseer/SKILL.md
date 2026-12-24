---
name: overseer
description: OVSR 委托协作、派单、盲审返工、查询与收尾。
---

# OVSR 手册

## 1. 工作区与 10 个规范工具
5 个无头共用核心工具（`overseer_dispatch`/`overseer_case`/`overseer_query`/`overseer_stop`/`overseer_wait`）+ Desktop 增配（`overseer_open_board`/`overseer_submit_wait`）与 3 个看板专用工具（`overseer_board_list`/`overseer_board_detail`/`overseer_open_scene`）。查进度调 `overseer_query`（10 视图，支持 `projectPath` 与 `projection`/`detail`）或 `overseer_open_board`；`overseer_dispatch` 与 `overseer_submit_wait` 兼容 `brief` 与 `prompt`。默认当前单根工作区，`WORKSPACE_REQUIRED` 补 `projectPath` 原号重试，跨仓传绝对路径或 `file://` URI。

## 2. 驱动选型与诚实披露
默认 `worker` 常规、`heavy-worker` 重构、`agy-expert` 评审、`gpt-expert` 复核；`workers.json` v2 支持为全部内置槽位覆写 `adapter`（`agy-acp`/`codex-gpt`/`hermes-acp`）、`driverPriority`（仅排序与不可用 `alternatives` 推荐，严禁静默降级）及 `memoryScope`。修改 `workers.json` 或排查 `workerWarnings` 时按需读取同目录 [workers-config.md](./workers-config.md)。据 `requested`/`observed` 披露实跑档位；Hermes 缺失 CLI 时诚实披露 `available: false / executable_not_found`。

## 3. 并发、原树返工与 worktree 授权
只读并行；同检出活跃写冲突返 `BUSY`。`review_loop`/`consult` 支持 `workspace: { mode: "reuse", workspaceId }` 原树返工；**新建 `worktree` 须经用户明确授权**，非本轮点名且无风险时调 `ask_question`（必含等待避让），严禁静默建树、自动清理、合并或推送。`codex-gpt` 临时策略（`ephemeral: true` 与 `threadId` 互斥，`ephemeral: false` 可与 `threadId` 同传）：`single` 与普通非盲 `consult` 默认 `ephemeral: true`（不落 Codex 列表，放弃离线 `reconcile` 与手动 `threadId` 续聊）；长时复杂查证或需核实续聊时显式传 `ephemeral: false`。`salon` 与作者主线程默认持久；强制隔离轮（`review_loop.review`、独立盲审 `consult`、`salon_blind` 重试、`ask_reply`）恒为临时。

## 4. 幂等、等待与 Worker 直连
写操作各带唯一 `requestId`（禁 `salon.` 前缀）；写后断线或超时报 `WRITE_UNCERTAIN` 时严禁盲目重投，先调 `overseer_query(view:"request")` 核实。提交即等用 `overseer_submit_wait`，批等/续等用 `overseer_wait`（5 态结果：`waiting` 映射为 `awaiting_human` 附精简 `exit` 与 `unresolvedRunIds`，旧段 `superseded` 不串台）。回合末 `ovsr-action` 支持 `ask_peer`/`handover`/`ask_human`/`complete`；多成员默认 `peerMode: "inline"`，驱动不支持时静默回落回合末 `ovsr-action`。Worker 子进程严禁递归派单。

## 5. 委托控制、4 类出点、盲审与 release 收尾
`overseer_case` 承载 `single`/`consult`/`review_loop`/`salon` 与 `start`/`pause`/`resume`/`close`/`release`；控/停传 `expectedRevision`，`STALE_CONTROL` 仅刷新。新 `review_loop` 默认 `maxReworks=0`（需自动返工时显式传 `maxReworks>0`），评审提出 `changes_requested` 后仅当尚有剩余返工次数且**剩余额度**满足 `1 + reviewers.length` 时才自动进入下一轮实现与复审；新 `salon` 默认 `salonEnd: "unanimous"`（同公开轮活跃参与席全员显式 `complete` 收敛）。出点分 4 类 `exit.class`：`converged` / `needs_ruling` / `fault` / `interrupted`。`resume` 省略 `next` 遇歧义出点 Fail-Closed 返 `ruling_direction_required` 与 `suggestedActions`。独立盲审齐卷广播前严格屏蔽正文/预览/产物；终态核改动与 `stopEvidence`，`unknown` 遗留占位须确认停稳后按原 `runId` 经 `action: "release"` 显式清除。
