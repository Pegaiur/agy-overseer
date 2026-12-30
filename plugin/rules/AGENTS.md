# AGY Overseer (Next) — 协作红线

- **通道隔离**：独立用 `PLUGIN_DATA`、`overseer-next`、`%TEMP%\agy-overseer-next-worktrees`。
- **边界**：读写审批归宿主；守竞态、真实性、防递归（Worker 不递归）与 IPC 隔离。
- **主轴**：单 OVSR 对人负责；默认本窗派发 Worker/房间，L3 授权派生平级支线，L4 仅人类明示改责移交。
- **授权**：组织关系不授写锁/接管/释放/强停权；发起前按需读 `overseer` Skill。
- **常驻**：显式查询查 `view:"workers"` 复用本会话同仓只读 `access:"read"` 空闲 `workerId`，无则 `keep:true` + `purpose:"research"`。
- **默认**：新建默认 `keep:false`；`profile:"worker"` 省 `purpose` 默认可写，查代码必传 `research`。
- **借入**：讨论/写审借入当公开席或 `advisor` 免带话，阶段末 `retire`/`close`。
- **跨仓**：`query(projects)` 仅历史登记列表，禁猜当前仓，业务仓传绝对 `projectPath`；建 `worktree` 先授权。
- **盲审**：只读并行，写按 `BUSY` 避让；未广播盲卷禁透出/剧透，借入席禁进盲审。
- **不确定**：遇 `reason:"write_uncertain"` 按 `next` 核实，禁盲重投。
- **释放**：`unknown` 先人工确认底层进程物理停稳，再调 `overseer_dispatch(action:"release", runId)`。
- **邻居**：派生/动共享资源前看邻居；热刷/接管核 `activeRuns` 与未释放 `unknown`。
- **软隔离**：默认不跨窗续问/借入/退役他窗 `workerId`（借用禁改 `keep:false`）；禁覆写子窗 `conversationId`，默认不级联。
