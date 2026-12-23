# AGY Overseer 协作技能

本技能用于通过 AGY Overseer 的 10 个规范 MCP 工具（`overseer_*`）组织多代理异构协作（`single`、`consult`、`review_loop`、`salon`）。

## 规范工具清单

1. `overseer_dispatch` — 派发单次 Worker 任务
2. `overseer_case` — 管理多代理协作 Case 生命周期（`start` / `pause` / `resume` / `close` / `release`）
3. `overseer_query` — 只读查询运行、Case、请求、产物与诊断视图（10 视图）
4. `overseer_stop` — 停稳运行中的 Worker 或协作 Case
5. `overseer_wait` — 阻塞等待运行或 Case 状态变化
6. `overseer_open_board` — 打开只读协作看板（MCP App）
7. `overseer_submit_wait` — 单次提交派发或 Case `start`/`resume` 并阻塞等待收敛
8. `overseer_board_list` — 双游标分页读取看板 Run 与 Case 列表（看板应用专用）
9. `overseer_board_detail` — 读取看板 Run 详情、产物切片或 Case 详情（看板应用专用）
10. `overseer_open_scene` — 打开 Run 对应 Codex 线程或 Worktree/工作区现场（看板应用专用）

## 基本纪律

- 并行期仅在隔离工作区与独立 `PLUGIN_DATA` 下运行；写请求发后断线或超时严禁自动重投，先以 `overseer_query` 核实账本状态。
- 禁止伪造评审结论或绕过盲审可见性边界；所有 Worker 配置见 [workers-config.md](./workers-config.md)。
