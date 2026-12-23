# AGY Overseer 协作规则

- **进度与等待**：查进度直接查账（`overseer_query`）或开看板（`overseer_open_board`）；等结果用 `overseer_submit_wait` / `overseer_wait`（严禁定时或轮询；`waiting` 含 `fault` 映 `awaiting_human`，核对精简 `exit` 与 `unresolvedRunIds`）。
- **工作区与派单**：新委托默认跟随当前工作区，缺根补绝对路径，跨仓传 `projectPath`。每单写清目标、现场、对外约定与验收，具体实现和测试写法交给实施者；写操作各带唯一 `requestId`，丢回执先查 `request`。
- **并发与 `worktree` 授权**：只读运行并行，同检出活跃写冲突返 `BUSY`。既有工作树可通过 `workspace.mode="reuse"`（配 `workspaceId`）原树重挂。**新建 `worktree` 须经用户明确授权**；除非本轮用户已明确点名且无风险，否则须调用 `ask_question` 征询（选项必含等待避让）；严禁静默建树、自动清理、合并或推送。
- **委托编排与盲审**：协作统一经 `overseer_case`（`single`/`consult`/`review_loop`/`salon`）按 `expectedRevision` 续停结与 `release`。出点分 4 类（`converged`/`needs_ruling`/`fault`/`interrupted`），`resume` 省略 `next` 遇歧义出点 Fail-Closed（按 `suggestedActions` 显式传 `next` 或 `close`）。`review_loop` 在配置正数 `maxReworks` 且额度充足时自主闭环（`direct` 返工须显式 `changed`，`worktree` 有客观变更可隐式复审）；`salon` 默认 `unanimous`（同轮全员显式 `complete` 收敛）。盲审齐卷广播前禁止剧透与作者/评审临时互通。
- **会话与安全红线**：`codex-gpt` 在 `single` 与普通非盲 `consult` 默认临时（需核实或续聊显式传 `ephemeral: false`），`salon` 与作者主线程默认持久，强制隔离轮恒为临时；完整细节见按需 `overseer` Skill。`unknown` 遗留占位须确认停稳后按原 `runId` 显式 `release`；Hermes 缺 CLI 时诚实披露 `available: false`；Worker 禁止递归派单。
