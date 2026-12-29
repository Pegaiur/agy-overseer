# 需求收件箱（Inbox）

> 仅记录尚未立项的新需求、痛点与延后想法，**不维护现状副本**。
> 立项转入 `docs/plan-<topic>.md` 或完成后即删除该行。
> 已落地的技术残债附 `文件#符号` 锚点与偿还条件，记入对应活体 Spec 文末 `## 变更决策与待偿债务`。

```markdown
- [YYYY-MM-DD] 事项说明（可附已有文件或 Spec 路径；提及尚未创建的拟议路径时在路径旁加「拟新增」或「目标：」标示）
```

## 待办

<!-- 在此追加尚未立项的新需求或痛点 -->
- [2026-12-26] [v4→v5 审计 P1] Windows 平台可执行发现与路径/命令安全专项（高优先）：MSIX `WindowsApps` `EPERM` 过滤与 App Execution Alias 剩余容错（已有 `EACCES` 符号链接容错）；统一 Windows `.cmd`/`.bat` 引号与 `%VAR%` 转义及 UNC/NTFS ADS 本地路径守卫（涉及 `packages/platform/src/codex-exe.ts`、`packages/platform/src/executable.ts`、`packages/platform/src/workspace.ts`、`packages/platform/src/hermes-exe.ts`、`packages/platform/src/layout.ts`、`packages/mcp/src/roots.ts`）
- [2026-12-26] [v4→v5 审计 P1] 驱动生命周期与 Worktree/Session 加固专项（高优先）：① `agy-acp` `sessionDir` 锚定与 `resetStaleDir`（`packages/drivers/src/agy-acp.ts`；二次 `salon_blind` 临时会话已实现）；② `worktrees` `GIT_*` 清洗与大 diff 截断（`packages/drivers/src/worktrees.ts`、`packages/drivers/src/worktree-git-exec.ts`；新增文件有界读、`afterImages` 根边界与 `removeWorktree` 返回值已清偿）
- [2026-12-26] [v4→v5 审计 P1] MCP/Wait/Query 语义对齐与 Store 索引/安全收口专项（中优先）：① `single` 模板 `members` `worker` 不降权只读（`packages/protocol/src/case-plan-members.ts`，需配套非 `single` 权限边界与旧控制帖重放兼容）；② `wait`/`submit_wait` 的 `summary`/`kind:'request'`/`advisories` 字段对齐（`packages/mcp/src/wait-orchestrator.ts`、`packages/mcp/src/submit-wait.ts`、`packages/protocol/src/tools.ts`）；③ 写锁/`reuse` 防撕裂、`list`/`case_list` 索引方向与 `filterHash` + 消除 N+1（含盲审查库、`queryListRunsView` 丢弃已查 `r.*` 逐行回表与 `queryCaseListView` 整页回表）、`query(projects)` `sessionRoot` 与 `case_detail` 省参投影评估（`packages/store/src/queries-views.ts`、`packages/store/src/queries.ts`、`packages/store/src/schema.ts`、`packages/store/src/board-queries.ts`、`packages/store/src/board-cursor.ts`）
- [2026-12-26] [v4→v5 审计 P1-P2] 看板 UI 状态防竞态与详情交互补齐专项（中优先）：操作在途禁用锁、`TopBar` `mixed` 视图跨实体筛选隔离与 `blocked`/`cancelled` 状态筛选、`mixed` 历史异常子 Run 统计口径、`shouldRefreshSelectedDetail` 选定对象完全离页等剩余场景核验（已覆盖选中 Case 滑出首屏但活跃子 Run 可见）、`RunDetailView`/`RunOverviewTab` 补齐原始 Prompt/起止时刻/历史仅有 `result.error` 或 `artifactError` 的详情诊断/证据侧栏打开与核心复制入口、离线只读态禁用与 `worktreeState` + `CaseDetailView` 顶栏盲审/无场景打开现场门禁，以及 `CaseTimeline`（控制帖动作/结果/原因语义化）、`CaseDetailView`、`CaseSeatCards`（含 `blocked` 与运行态状态点色阶区分）已下发字段与 `threadId` 筛选闭环（涉及 `packages/ui/src/controller-detail.ts`、`packages/ui/src/controller.ts`、`packages/ui/src/controller-actions.ts`、`packages/ui/src/conversation-lanes.ts`、`packages/ui/src/run-observability.ts`、`packages/ui/src/components/RunDetailView.tsx`、`packages/ui/src/components/RunOverviewTab.tsx`、`packages/ui/src/components/TopBar.tsx`、`packages/ui/src/components/CaseTimeline.tsx`、`packages/ui/src/components/CaseDetailView.tsx`、`packages/ui/src/components/CaseSeatCards.tsx`）
- [2026-12-26] [看板性能优化 P2] ① 消除历史与时间线不可变节点的 1s 全局时钟订阅（`packages/ui/src/components/live-clock.tsx`）；② `createBoardViewSnapshot` 改为顶层切片结构共享缓存，避免每次 `commitState()` 全量递归深拷贝冻结（`packages/ui/src/state-snapshot.ts`）
- [2026-12-29] [800 行临界与共变减负] 按职责拆分未触达的贴顶热区文件并切离 Codex 对 `acp-lifecycle-helpers.ts` 的反向导入（涉及 `packages/sidecar/src/workers.ts`、`packages/sidecar/src/case-engine-multi.ts`、`packages/sidecar/src/case-engine.ts`、`packages/store/src/index.ts`、`packages/drivers/src/codex-gpt-connection.ts`、`packages/drivers/src/acp-lifecycle-helpers.ts`、`scripts/ui-preview-scenarios.ts`、`packages/ui/src/board.css`）
- [2026-12-29] [跨层边界与诊断补齐 P2] ① 将 MCP/Sidecar 剩余平行参数校验收口至 `@ovsr/protocol`（`packages/mcp/src/validation.ts`、`packages/sidecar/src/service-query.ts`）；② `listAllDesktopProjects` 20 页/预算截断显式透传（`packages/drivers/src/codex-gpt-connection.ts`）；③ 孤儿工作树清理与轮内子 Run 启动失败兜底接入 `SidecarDiagnosticsRing`（`packages/sidecar/src/peer-inline.ts`、`packages/sidecar/src/dispatch-context.ts`、`packages/sidecar/src/service-case-multi.ts`）
- [2026-12-29] [测试工程债 P2] 在 `tests/support/test-env.ts` 统一 `realpathSafe` 规范化临时目录助手（消除 75 处未规范 `mkdtempSync` 重复造轮），并在触达 750L+ 波次测试文件时渐进按能力域拆分

## 暂缓

<!-- 在此追加当前决定延后的想法 -->
- [2026-12-27] [看板打包体积轻量化观察] 评估以轻量零依赖 `PostMessage` JSON-RPC 2.0 客户端替换 `@modelcontextprotocol/ext-apps/app-with-deps`（现占 `dist/board.html` 约 `375 KiB / 40.5%`，涉 `packages/ui/src/boot.ts`、`packages/ui/package.json`、`scripts/build-guards.ts`、`NOTICE`）；重启前置条件：压缩 `dist/board.html` 触发 `1.5 MiB` 体量软告警、上游 `ext-apps` 出现破坏性/许可摩擦，或安排含 Antigravity Desktop 真机宿主联调的专项时再立项。
- [2026-12-26] [跨 AGY 非 OVSR 会话发现 Radar] 针对尚未调用过 OVSR 的纯 AGY 兄弟窗口发现需求暂缓立项：Phase 0 实机已证伪官方 `agy conversations list`（1.6.1 仅返回截至旧日期的存量会话，不覆盖当前 Desktop `.db` 会话），且 `transcript.jsonl` 首步无结构化工作区头，单插件默认扫 `brain/` 实质扩张跨项目隐私边界并缺乏逐请求 Worker 隔离证明；重启前置条件：待宿主提供官方可靠的工作区归属数据源及调用者隔离依据后，再按 Tier 2 结合 `docs/specs/runtime-packaging.md` 重新评估。
- [2026-12-26] [v4→v5 审计 P2-P3 观察债] 按需随对应模块迭代清偿：AGY Wire 用量回退边界、`createWorktree` 同仓串行锁、`worktree-retention` 只读容量告警与 `dispatch advisories` 决断（`packages/sidecar/src/board-service.ts`）、`runDoctor` 6 项平台只读诊断与 CLI 入口评估（`packages/platform/src/doctor.ts`，区分于 Sidecar 运行态文件六态诊断）、`sidecar-launcher` `.git` 祖先锚点、`.done` watcher 过滤与重绑、同代小版本空闲轮换、`single` 恢复段（`segment >= 2`）结算期遇停优先级与首段对齐评估（`packages/store/src/writes-advance.ts`、`packages/sidecar/src/case-advance-single.ts`；普通 `single` 阶段及其显式 `retry`（继承原阶段）有效完成仍直接 `closed`，仅 `rework` 阶段及其显式 `retry` 有效完成停 `waiting/converged`，并须维持多成员防续派下一棒保护），以及 UI UTF-8 字节进度与次要诊断/控制枚举中文映射（`sendState`/`worktreeState`/`workersStatus`/席位权限标签/`stopEvidence`，涉及 `packages/ui/src/components/RunOverviewTab.tsx`、`packages/ui/src/components/RunDetailView.tsx`、`packages/ui/src/components/CaseSeatCards.tsx`）
