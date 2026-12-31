# OVSR 运维排障、热刷接管与参数边角专题

> 返回主入口：[SKILL.md](./SKILL.md) · 跨窗协作与邻居预查：[multi-window.md](./multi-window.md) · Worker 配置：[workers-config.md](./workers-config.md)

## 1. 热刷与跨版本接管预检清单（含回退兼容性警示）

1. 无仓筛选 `overseer_query(view:"projects", includeActivity:true, projection:"compact")`；
2. 若 `activeRuns>0`，查 `overseer_query(view:"list", status:"running", projection:"compact")` 逐项确认收尾；
3. 核验 `activeRuns===0`（空闲常驻席不阻重载）；
4. 跨版本接管额外查 `overseer_query(view:"list", status:"unknown", projection:"full")` 核对 `isUnresolvedUnknown`；
5. **回退兼容性警示**：新增同级专题文档（静态包 11 → 13 文件）后，旧版安装扫描器会把 `multi-window.md` 与 `ops-and-params.md` 判为 `target_unknown_entries` 并拒绝自动覆盖。**严禁为兼容回退放宽未知文件保护**；确需回退旧版时，请在维护窗口人工核查并按需备份移除新增专题后再执行安装。

## 2. `BUSY` 溯源、`write_uncertain` 核实与 `unknown` 释放流

- **`BUSY` 溯源**：凭 `error.conflictingCaseIds`（或 `conflictingRunIds` 先查 `status`）调用 `overseer_query(view:"case_status")`，取得 `conversationId`、`activeRuns` 与 `unresolvedRunIds` 后再与归属会话协商；失联不推定让路。
- **`write_uncertain` 核实流**：所有写请求配唯一 `requestId`（禁以 `salon.` 开头）；遇 `reason:"write_uncertain"` 严禁盲目重投，按返回 `next` 核实（`query_request` 查 `query(view:"request")`，`query_status` 查对应状态）。
- **停机与释放分流**：
  - **在途 Run**：先调 `overseer_stop`（支持 `runId` / `workerId` 单席 / `caseId`）并核验停稳；
  - **已成 `unknown` 占位**：`overseer_stop` 会跳过未解决 `unknown`（含 `originalReason:"interaction_unavailable"` 降级占位），须**人工确认底层进程物理停稳**后直接调用 `overseer_dispatch({ action:"release", requestId, runId, reason?, note? })`（无需 `caseId` / `expectedRevision` / `confirmedStopped`）。
- **Hermes 实证排障要点**：
  - 只读隔离：`edit_approval_policy="ask"` 仅拦编辑类工具、不拦一般 `terminal`/`execute_code`/`delegate_task`；强硬隔离须在宿主配置 `platform_toolsets.acp` 并核实含插件与 MCP 的最终暴露工具清单。
  - 动作围栏报错（`duplicate_action` / `trailing_content_after_action`）：排查宿主 `config.yaml` `display.show_reasoning` 与运行时页脚（实时 `agent_thought_chunk` 本身安全不入正文）。
  - 显式 `hermesHome`：必须指向已完成初始化与认证的 Hermes 主目录，严禁指向空目录（避免 `session/new` 约 45s 超时挂起）。

## 3. 工作区、`ephemeral` 与 `mode` 三层区分

- **跨仓路径**：仅单根可省路径；多仓根仅用于跨仓会议，业务仓必传绝对 `projectPath`（或本地 `file://` URI；遇 `WORKSPACE_REQUIRED` / `WORKSPACE_AMBIGUOUS` 原号重试）。
- **`workspace.reuse` 坐标优先级**：显式子目录 > 显式仓根 `.` > 省略路径回落冻结坐标。新建 `worktree` 先经用户授权，清理 / 合并 / 推送由用户决定。
- **Codex `ephemeral` 策略矩阵**：仅 `adapter:"codex-gpt"` 生效（`ephemeral:true` 与 `threadId` / `keep:true` 互斥；**纯 ACP 不可传 `ephemeral`**）。单发与非盲收集默认 `true`，`keep:true` 常驻席、借入席与 `round_robin` / 作者默认持久；Codex 盲审 `review` / 盲收集与内联 `ask_reply` 走 `ephemeral: true` 临时隔离，仅 `salon_blind` 正常首轮为持久 seed。
- **`mode` 三层区分与三态语义**：`workspace.mode` 控制工作树（`direct`/`worktree`/`reuse`）；`overseer_dispatch` 顶层 `mode` 控制驱动运行模式（禁等待保留字 `any`/`all`）；协作房间请在 `members[i].mode` 指定。驱动 `mode` 严格区分三态：省略（`agy-acp` 默认 `"auto"`）/ 显式非空字符串（按值协商）/ 显式 `null`（`agy-acp` 沿用宿主默认且不主动切换，`hermes-acp` 等同省略维持只读 `ask` 与写默认 `workspace_session`）。写任务在 `agy-acp` 显式 `mode:null` 下若观测到宿主处于 `plan`（忽略大小写），仅记录去重**非阻断告警** `write_host_mode_plan`：隔离 `worktree` 零变更或原地写轮观测到 `writeDenied > 0` 时会触发 `write_delivery_unverified`，但原地 `direct` 写任务零编辑且 `writeDenied === 0` 时**不会被该门禁硬拦截**，须自行核查告警与实际交付。

## 4. 5 态等待追踪映射与 `step` / `close` 全参数边角语义

- **5 态等待**（`overseer_submit_wait` / `overseer_wait` 返回 `pending` / `standby` / `settled` / `superseded` / `error`）：
  - `overseer_dispatch` 追踪 `runId`（`settled` 附 `workerId` / `revision`）；
  - `overseer_case(open)` 与执行态 `step` 追踪 `<caseId>.s<segment>`；
  - 纯变更 `step`（`executed:false`）立即同步返回回执，不等待旧段。
- **`step` 与 `close` 关键边角**：
  - `step` / `close` 均须带 `expectedRevision`（`open` 不传；`maxRuns` 范围 `1..64`）。
  - `addMembers` / `removeMembers`：禁止复用本房已移除 `memberId`；移出借入席原子归还租约且保留持久目录。
  - `extraRuns`：`verify_loop` 写后预算耗尽时补预算自动直评 `current_v`，不重复写。
  - `publish:true`：须零在途且 `>=1` 有效回复，局部公开封口旧 Q（已公开 Q 禁二次 `publish`）。
  - `blind:true`：新开独立盲审 Q2（不带 `publish:true` 且旧 Q 缺卷时放弃旧 Q 永不解封，齐卷待广播态仍须先公开；若同传 `publish:true` 且满足零在途及 `>=1` 有效回复，则先广播旧 Q 再开 Q2；禁与 `next:"retry"|"rework"` 冲突，并核验最终目标集零借入持久席）。
  - `next` 与 `message`：`next` 支持 `continue` / `retry` / `review` / `rework`（仅含有效评审广播的 `verify_loop` 允许 `rework`）；缺卷原 Q 补跑禁注新 `message`；`round_robin` 附非空 `message` 自动清本轮旧票。
  - `close`：核验全房零未释放 Run 占位后原子归还借入席（`reason` 为短令牌，自然语言总结写入 `summary`）。
