# AGY Overseer (Next) — 协作与运行规则

- **职责边界与按需读手册**：目录访问、文件读写与工具审批归宿主 Harness，插件专注并发竞态、状态真实性、防递归与本地 IPC 隔离；发起委托、选型或生命周期控制前按需读取 `overseer` Skill，默认以 `overseer_query(view:"projects", projection:"compact", includeWorkers:true)` 读取轻量目录，多波简报优先以相对路径 `entryPaths` 瘦身，Worker 子进程保持单层执行而不递归派单。
- **跨仓防误派底线**：`query(projects)` 仅为历史登记项目列表，严禁凭其猜测当前仓；多仓容器根仅用于跨仓会议，针对具体业务仓务必显式传入目标绝对 `projectPath`（或本地 `file://` URI）。
- **幂等写与阻塞等待**：写操作每次分配唯一 `requestId`；遇 `WRITE_UNCERTAIN` 或断线先调 `overseer_query(view:"request")` 核实账本再决定后续动作；等待收敛统一使用 `overseer_submit_wait` 或 `overseer_wait`。
- **并发写隔离与 worktree 授权**：只读任务并行执行，同检出写冲突按 `BUSY` 避让；新建 `worktree` 先经用户明确授权，既有工作树通过 `workspace.mode="reuse"` 复挂；本通道使用独立 `PLUGIN_DATA`、`overseer-next` 与 `%TEMP%\agy-overseer-next-worktrees`。
- **盲审隔离与显式收尾**：独立盲审在齐卷广播前严守 Worker 侧物理隔离（跨案 `sourceRunId` 与同案引用不透出未广播盲卷），外部视图与看板以轻提示直出进度/报告/诊断且闭案清零；缺卷可原 Q 定点补跑或零在途显式局部公开；控制操作携带最新 `expectedRevision`（取终核 `items[].revision`、`receipt.revision`、`case` 回执或 `case_status.revision`），`close.reason` 仅填无空白短令牌、自然语言总结填 `close.summary`；案件裁决以结构化 `exit` 为准，歧义出点依 `suggestedActions` 显式裁决；`unknown` 遗留占位确认停稳后按原 `runId` 显式 `release`。
- **跨窗协作底线**：动共享资源前先看同 profile 邻居，热刷/覆盖 Sidecar 按手册核验 `activeRuns` 与未释放 `unknown`（不扫非 OVSR 全局历史、失联不推定让路、归属非授权）；授权跨窗派单时回邮仅放首条 prompt、禁覆写新案 `conversationId`，默认不级联；未广播盲卷禁跨窗剧透。
