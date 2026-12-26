# 需求收件箱（Inbox）

> 仅记录尚未立项的新需求、痛点与延后想法，**不维护现状副本**。
> 立项转入 `docs/plan-<topic>.md` 或完成后即删除该行。
> 已落地的技术残债附 `文件#符号` 锚点与偿还条件，记入对应活体 Spec 文末 `## 变更决策与待偿债务`。

```markdown
- [YYYY-MM-DD] 事项说明（可附已有文件或 Spec 路径；提及尚未创建的拟议路径时在路径旁加「拟新增」或「目标：」标示）
```

## 待办

<!-- 在此追加尚未立项的新需求或痛点 -->
- [2026-12-26] [v4→v5 审计 P1] Windows 平台可执行发现与路径/命令安全专项（高优先）：MSIX `WindowsApps` EPERM 过滤与 App Execution Alias 容错；统一 Windows `.cmd`/`.bat` 引号与 `%VAR%` 转义及 UNC/NTFS ADS/远程 `file://host/` 本地路径守卫（涉及 `packages/platform/src/codex-exe.ts`、`packages/platform/src/executable.ts`、`packages/platform/src/workspace.ts`、`packages/platform/src/hermes-exe.ts`、`packages/platform/src/layout.ts`、`packages/mcp/src/roots.ts`）
- [2026-12-26] [v4→v5 审计 P1] 驱动生命周期与 Worktree/Session 加固专项（高优先）：① 三驱动补 `dispose()` 与 `CaseEngine#disposeAll()` 停在途句柄防孤儿进程（`packages/sidecar/src/case-engine.ts#CaseEngine`、`packages/drivers/src/codex-gpt-session.ts`）；② `review_loop` 返工前版缺失 Fail-Open（`packages/sidecar/src/case-engine-resume.ts`）；③ `agy-acp` `sessionDir` 锚定、`resetStaleDir` 及二次 `salon_blind` 退回临时（`packages/drivers/src/agy-acp.ts`、`packages/sidecar/src/session-reuse.ts`）；④ `worktrees` `GIT_*` 清洗/大 diff 截断/新增有界读（`packages/drivers/src/worktrees.ts`、`packages/drivers/src/worktree-git-exec.ts`）
- [2026-12-26] [v4→v5 审计 P1] MCP/Wait/Query 语义对齐与 Store 索引/安全收口专项（中优先）：① `single` 模板 `members` `worker` 不降权只读（`packages/protocol/src/case-plan-members.ts`，需配套非 `single` 权限边界与旧控制帖重放兼容）；② `wait`/`submit_wait` 瞬时 IPC 容错与 `summary`/`nextWait`/`kind:'request'`/`advisories` 字段对齐，及 `SUBMIT_WAIT_SHARED_PROPS` + `submit-wait.ts` 补 `mode`（`packages/mcp/src/wait-orchestrator.ts`、`packages/mcp/src/submit-wait.ts`、`packages/protocol/src/tools.ts`）；③ 写锁/`reuse` 防撕裂、`list`/`case_list` 索引方向与 `filterHash` + 消除 N+1 盲审查库、`query(projects)` `sessionRoot` 与 `case_detail` 省参投影评估（`packages/store/src/queries-views.ts`、`packages/store/src/queries.ts`、`packages/store/src/schema.ts`、`packages/store/src/board-queries.ts`、`packages/store/src/board-cursor.ts`）；④ 持久化退出事实双契约单轨迁移与 `wait` 紧凑出口对齐：`single` 首段统一落盘 `ProtocolExitFact` 并收口 `buildCompactExit` 新旧动作混校及 `anchor` 字符串回退（承接 `docs/specs/kernel-store.md` 既有残债与 MCP 兼容验收，不重复登记看板投影桥接，涉及 `packages/protocol/src/settlement.ts`、`packages/protocol/src/exit-boundary.ts`、`packages/store/src/writes-settle.ts`、`packages/store/src/queries.ts`、`packages/mcp/src/wait-validate.ts`）
- [2026-12-26] [v4→v5 审计 P1-P2] 看板 UI 状态防竞态与详情交互补齐专项（中优先）：`loadArtifactSlice` 请求序号/并发锁/失败保正文、`handleBootstrapResult` 类型守卫、操作在途禁用锁、`TopBar` `mixed` 视图跨实体筛选隔离与 `blocked`/`cancelled` 状态筛选、`mixed` 历史异常子 Run 统计口径、`shouldRefreshSelectedDetail` 滑出首屏核验、`RunDetailView`/`RunOverviewTab` 补齐原始 Prompt/起止时刻/历史仅有 `result.error` 或 `artifactError` 的详情诊断/证据侧栏打开与核心复制入口、离线只读态禁用与 `worktreeState` + `CaseDetailView` 顶栏盲审/无场景打开现场门禁，以及 `CaseTimeline`（控制帖动作/结果/原因语义化）、`CaseDetailView`、`CaseSeatCards`（含 `blocked` 与运行态状态点色阶区分）已下发字段与 `threadId` 筛选闭环（涉及 `packages/ui/src/controller-detail.ts`、`packages/ui/src/controller.ts`、`packages/ui/src/controller-actions.ts`、`packages/ui/src/conversation-lanes.ts`、`packages/ui/src/run-observability.ts`、`packages/ui/src/components/RunDetailView.tsx`、`packages/ui/src/components/RunOverviewTab.tsx`、`packages/ui/src/components/TopBar.tsx`、`packages/ui/src/components/CaseTimeline.tsx`、`packages/ui/src/components/CaseDetailView.tsx`、`packages/ui/src/components/CaseSeatCards.tsx`）
- [2026-12-26] [看板性能优化 P2] 消除历史与时间线不可变节点的 1s 全局时钟订阅：`LiveTime` 按是否当日/跨午夜切换为低频分钟或午夜定时器（保留跨午夜日期切换及运行中耗时秒级更新，避免为历史节点重复创建定时器，涉及 `packages/ui/src/components/live-clock.tsx`）

## 暂缓

<!-- 在此追加当前决定延后的想法 -->
- [2026-12-26] [跨 AGY 非 OVSR 会话发现 Radar] 针对尚未调用过 OVSR 的纯 AGY 兄弟窗口发现需求暂缓立项：Phase 0 实机已证伪官方 `agy conversations list`（1.6.1 仅返回截至旧日期的存量会话，不覆盖当前 Desktop `.db` 会话），且 `transcript.jsonl` 首步无结构化工作区头，单插件默认扫 `brain/` 实质扩张跨项目隐私边界并缺乏逐请求 Worker 隔离证明；重启前置条件：待宿主提供官方可靠的工作区归属数据源及调用者隔离依据后，再按 Tier 2 结合 `docs/specs/runtime-packaging.md` 重新评估。
- [2026-12-26] [v4→v5 审计 P2-P3 观察债] 按需随对应模块迭代清偿：ACP 平铺配置更新、Codex `observed` 对象态摘要、AGY Wire 用量回退边界、`createWorktree` 同仓串行锁、`worktree-retention` 只读容量告警与 `dispatch advisories` 决断（`packages/sidecar/src/board-service.ts`）、`runDoctor` 6 项平台只读诊断与 CLI 入口评估（`packages/platform/src/doctor.ts`）、`sidecar-launcher` `cwd: os.tmpdir()` 与 `.git` 祖先锚点、`.done` watcher 过滤与重绑、同代小版本空闲轮换、`single` 恢复段（`segment >= 2`）结算期遇停优先级与首段对齐评估（`packages/store/src/writes-advance.ts`、`packages/sidecar/src/case-advance-single.ts`，须维持多成员防续派下一棒保护），以及 UI UTF-8 字节进度与次要诊断/控制枚举中文映射（`sendState`/`worktreeState`/`workersStatus`/席位权限标签/`stopEvidence`，涉及 `packages/ui/src/components/RunOverviewTab.tsx`、`packages/ui/src/components/RunDetailView.tsx`、`packages/ui/src/components/CaseSeatCards.tsx`）
