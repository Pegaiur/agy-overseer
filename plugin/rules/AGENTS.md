# AGY Overseer (Next) — 协作与运行规则

- **职责边界与按需读手册**：目录访问、文件读写与工具审批归宿主 Harness，插件专注并发竞态、状态真实性、防递归与本地 IPC 隔离；发起委托、选型或生命周期控制前按需读取 `overseer` Skill，默认以 `overseer_query(view:"projects", projection:"compact", includeWorkers:true)` 读取轻量目录，多波简报优先以相对路径 `entryPaths` 瘦身，Worker 子进程保持单层执行而不递归派单。
- **幂等写与阻塞等待**：写操作每次分配唯一 `requestId`；遇 `WRITE_UNCERTAIN` 或断线先调 `overseer_query(view:"request")` 核实账本再决定后续动作；等待收敛统一使用 `overseer_submit_wait` 或 `overseer_wait`。
- **并发写隔离与 worktree 授权**：只读任务并行执行，同检出写冲突按 `BUSY` 避让；新建 `worktree` 先经用户明确授权，既有工作树通过 `workspace.mode="reuse"` 复挂；本通道使用独立 `PLUGIN_DATA`、`overseer-next` 与 `%TEMP%\agy-overseer-next-worktrees`。
- **盲审隔离与显式收尾**：独立盲审在齐卷广播前严格保持 Worker 侧物理隔离（跨案 `sourceRunId` 与同案引用均不透出未广播盲卷），外部视图与看板以轻提示直出进度/报告/诊断且闭案清零；缺卷可原 Q 定点补跑或零在途显式局部公开；控制操作携带最新 `expectedRevision`（优先取 `overseer_wait`/`overseer_submit_wait` 同段终核 `items[].revision`、`overseer_submit_wait` 的 `data.receipt.revision`、`overseer_case` 的 `data.revision` 或刷新 `case_status.revision`），闭案时 `close.reason` 仅填无空白短令牌、自然语言总结填 `close.summary`；案件裁决以结构化 `exit` 为准（成员 `selectedReports[].outcome` 不替代 `exit` 仲裁），歧义出点依据 `exit` 与 `suggestedActions` 显式裁决；`unknown` 遗留占位先确认停稳，再按原 `runId` 显式 `release`。
