# AGY Overseer 协作技能（next 通道）

本技能用于通过 AGY Overseer 的 10 个规范 MCP 工具（`overseer_*`）组织多代理异构协作（`single`、`consult`、`review_loop`、`salon`）。

## 规范工具清单

1. `overseer_dispatch` — 派发单次 Worker 任务
2. `overseer_submit_wait` — 提交并阻塞等待任务收敛
3. `overseer_wait` — 阻塞等待运行或 Case 状态变化
4. `overseer_query` — 只读查询运行、Case、请求与视图
5. `overseer_stop` — 停稳运行中的 Worker
6. `overseer_release` — 显式释放 `unknown` 写锁占位
7. `overseer_case` — 管理多代理协作 Case 生命周期
8. `overseer_salon` — 主持多代理沙龙讨论与收敛
9. `overseer_workers` — 查询 Worker 注册表与能力视图
10. `overseer_board` — 打开只读协作看板视图

## 基本纪律

- 并行期仅在隔离工作区与独立 `PLUGIN_DATA` 下运行 `overseer-next`。
- 禁止伪造评审结论或绕过盲审可见性边界；所有配置见 [workers-config.md](./workers-config.md)。
