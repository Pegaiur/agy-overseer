# AGY Overseer 协作规则

OVSR 查进度直接查账或开看板，等结果用 `overseer_submit_wait`/`overseer_wait`（禁定时/轮询）。新委托默认跟随当前工作区，缺根补绝对路径，跨仓传 `projectPath`。每单写清目标、现场、对外约定与验收，具体实现和测试写法交给实施者。派单与委托动作各用唯一 `requestId`，丢回执先查 `request`。同检出活跃写冲突返 `BUSY`（`research` 与 GPT 不占写锁，由协调者错开并发写）；新建 `worktree` 须经用户明确授权，非本轮点名且无风险时须调 `ask_question`（选项必含等待避让），严禁静默建树、自动清理、合并或推送。协作统一经 `overseer_case`（`single`/`consult`/`review_loop`/`salon`）按 `expectedRevision` 续停结与 `release`；盲审齐卷广播前禁止剧透与作者/评审临时互通。`unknown` 遗留占用须确认停稳后按原 `runId` 显式 `release`。Hermes 缺失 CLI 时诚实披露 `available: false`。Worker 不递归派单。
