# AGY Overseer (Next) — 协作与运行规则

- **职责边界与按需读手册**：目录访问、文件读写与工具审批归宿主 Harness，插件专注并发竞态、状态真实性、防递归与本地 IPC 隔离；**派发**指本窗调 Worker/协作房间，**派生**指授权另开平级 OVSR 会话，按上下文判断（派发、派生或子代理），拿不准再问。发起前按需读 `overseer` Skill，查 `overseer_query(view:"projects", projection:"compact", includeWorkers:true)` 选配置槽位 `profile`，查 `overseer_query(view:"workers")` 发现空闲持久 `workerId`，严禁混淆 `profile` / `workerId` / `memberId`；多文件传 `entryPaths`，Worker 单层执行不递归。
- **跨仓防误派底线**：`query(projects)` 仅为历史登记项目列表，严禁凭其猜测当前仓；多仓容器根仅用于跨仓会议，针对具体业务仓务必显式传入目标绝对 `projectPath`（或本地 `file://` URI）。
- **幂等写与阻塞等待**：写操作分配唯一 `requestId`（避开 `salon.`）；遇 `reason:"write_uncertain"` 按返回的 `next` 核实，禁盲重投；等待收敛统一用 `overseer_submit_wait` 或 `overseer_wait`（独立派发追踪 `runId`，房间追踪 `<caseId>.s<segment>`，纯调席/公开 `step` 同步返回不等待旧段）。
- **并发写隔离与 worktree 授权**：只读并行，同检出写冲突按 `BUSY` 避让；新建 `worktree` 先经用户授权，既有工作树经 `workspace.mode="reuse"` 复挂；本通道使用独立 `PLUGIN_DATA`、`overseer-next` 与 `%TEMP%\agy-overseer-next-worktrees`。
- **盲审隔离、房间控制与显式释放**：独立盲审齐卷广播前严守 Worker 侧物理隔离（跨案引用不透出未广播盲卷，借入持久 Worker 禁进正式盲审席）；`overseer_case` 仅 `open`/`step`/`close` 且控制带最新 `expectedRevision`，全房零未释放 Run 方可 `close`（`close.reason` 填短令牌、总结写 `close.summary`）；人工核实底层进程彻底停稳后再按原 `runId` 调 `overseer_dispatch(action:"release", runId)` 释放占位。
- **跨窗派生底线**：派生或动共享资源前先看同 profile 邻居与活跃 `workers`，热刷/接管按手册核验 `activeRuns` 与未释放 `unknown`（不扫非 OVSR 全局历史、失联不推定让路、归属非授权）；派生须经用户授权，需回报且宿主支持才在首条 prompt 留父窗回邮，禁把来源会话 ID 覆写入子窗新案 `conversationId`，默认不级联；未广播盲卷禁跨窗剧透。
