# 需求收件箱（Inbox）

> 仅记录尚未立项的新需求、痛点与延后想法，**不维护现状副本**。
> 立项转入 `docs/plan-<topic>.md` 或完成后即删除该行。
> 已落地的技术残债附 `文件#符号` 锚点与偿还条件，记入对应活体 Spec 文末 `## 变更决策与待偿债务`。

```markdown
- [YYYY-MM-DD] 事项说明（可附已有文件或 Spec 路径；提及尚未创建的拟议路径时在路径旁加「拟新增」或「目标：」标示）
```

## 待办

<!-- 在此追加尚未立项的新需求或痛点 -->
- [2026-12-26] [v4→v5 审计 P0] Store 结算交付与 v4.3.0 迁移读路径专项（高优先，拟独立拆批）：① `single` 非成功/`unknown`/非法动作仍写有效 `delivery` 并递增 `current_v`（`packages/store/src/writes-settle.ts#commitRunSettlementAndAdvanceTx`、`packages/sidecar/src/engine-helpers.ts#buildOutcomeSettlementInput`）；② v4.3.0 原地迁移与读路径 4 处历史结构断裂（无效交付 `isValidDelivery:false`、盲审 `returnFromAsk`、`resumePlan` 越段、崩溃 `pendingWakes` 丢弃，涉及 `packages/store/src/migrate-v43.ts`、`packages/store/src/visibility.ts`、`packages/store/src/writes-resume-context.ts`、`packages/store/src/queries.ts`）
- [2026-12-26] [v4→v5 审计 P1] Windows 平台可执行发现与路径/命令安全专项（高优先）：补齐 `codex-config-toml` 解析、`CODEX_EXE`/`AGY_EXE`/`GIT_EXE` 与常用安装位回退、MSIX `WindowsApps` EPERM 过滤与 App Execution Alias 容错；统一 Windows `.cmd`/`.bat` 引号与 `%VAR%` 转义及 UNC/NTFS ADS/远程 `file://host/` 本地路径守卫（涉及 `packages/platform/src/codex-exe.ts`、`packages/platform/src/executable.ts`、`packages/platform/src/workspace.ts`、`packages/platform/src/hermes-exe.ts`、`packages/platform/src/layout.ts`、`packages/drivers/src/agy-acp.ts`、`packages/mcp/src/roots.ts`）
- [2026-12-26] [v4→v5 审计 P1] 驱动生命周期与 Worktree/Session 加固专项（高优先）：① 三驱动补 `dispose()` 与 `CaseEngine#disposeAll()` 停在途句柄防孤儿进程（`packages/sidecar/src/case-engine.ts#CaseEngine`、`packages/drivers/src/codex-gpt-session.ts`）；② `review_loop` 返工前版缺失 Fail-Open（`packages/sidecar/src/case-engine-resume.ts`）与 `source-context` GPT `default` 丢上游变更清单（`packages/drivers/src/source-context.ts#resolveSourceRunContext`）；③ `agy-acp` 缺 exe 未走 `preStartBlocked`、提前写 `baseBinding.sessionKey` 与 `sessionDir` 锚定、`resetStaleDir` 及二次 `salon_blind` 退回临时（`packages/drivers/src/agy-acp.ts`、`packages/sidecar/src/session-reuse.ts`）；④ `codex-gpt` 终稿覆写与 `thread/resume` 后忙态检查（`packages/drivers/src/codex-gpt-session.ts`、`packages/drivers/src/codex-gpt-protocol.ts`）；⑤ `worktrees` `GIT_*` 清洗/大 diff 截断/新增有界读（`packages/drivers/src/worktrees.ts`、`packages/drivers/src/worktree-git-exec.ts`）
- [2026-12-26] [v4→v5 审计 P1] MCP/Wait/Query 语义对齐与 Store 索引/安全收口专项（中优先）：① `dispatch(implement)` 省 `profile` 走 `worker` 槽、`single` 模板 `worker` 不降权只读、`open_board`/`board_list` 探活超时放宽与 `pause`/`close`/`release` 允许空串（`packages/sidecar/src/service.ts`、`packages/protocol/src/case-plan-members.ts`、`packages/mcp/src/entry.ts`、`packages/mcp/src/validation.ts`）；② `wait`/`submit_wait` 瞬时 IPC 容错与 `summary`/`nextWait`/`kind:'request'`/`advisories` 字段对齐，及 `SUBMIT_WAIT_SHARED_PROPS` + `submit-wait.ts` 补 `mode`（`packages/mcp/src/wait-orchestrator.ts`、`packages/mcp/src/submit-wait.ts`、`packages/protocol/src/tools.ts`）；③ `queryArtifactView` UTF-8 起点对齐与 `<runsDir>/<runId>` 白名单、`query(detail)` 洗临时轮 `threadId`、盲审 `stopEvidence:null`、写锁/`reuse` 防撕裂、`list`/`case_list` 索引方向与 `filterHash` + 消除 N+1 盲审查库、`query(projects)` `sessionRoot` 与 `case_detail` 省参投影评估（`packages/store/src/queries-views-extra.ts`、`packages/store/src/queries-views.ts`、`packages/store/src/queries.ts`、`packages/store/src/schema.ts`、`packages/store/src/visibility.ts`、`packages/store/src/board-queries.ts`、`packages/store/src/board-cursor.ts`）
- [2026-12-26] [v4→v5 审计 P1-P2] 看板 UI 状态防竞态与详情交互补齐专项（中优先）：`loadArtifactSlice` 请求序号/并发锁/失败保正文、`handleBootstrapResult` 类型守卫、操作在途禁用锁、`TopBar` `mixed` 视图跨实体筛选隔离、`shouldRefreshSelectedDetail` 滑出首屏核验、`RunDetailView` 补齐原始 Prompt/起止时刻/`result.error`/证据侧栏打开与核心复制入口、离线只读态禁用与 `worktreeState` 打开现场门禁，以及 `CaseTimeline`/`CaseDetailView`/`CaseSeatCards` 已下发字段与 `threadId` 筛选闭环（涉及 `packages/ui/src/controller-detail.ts`、`packages/ui/src/controller.ts`、`packages/ui/src/controller-actions.ts`、`packages/ui/src/components/RunDetailView.tsx`、`packages/ui/src/components/TopBar.tsx`、`packages/ui/src/components/CaseTimeline.tsx`、`packages/ui/src/components/CaseDetailView.tsx`）

## 暂缓

<!-- 在此追加当前决定延后的想法 -->
- [2026-12-26] [跨 AGY 非 OVSR 会话发现 Radar] 针对尚未调用过 OVSR 的纯 AGY 兄弟窗口发现需求暂缓立项：Phase 0 实机已证伪官方 `agy conversations list`（1.6.1 仅返回截至旧日期的存量会话，不覆盖当前 Desktop `.db` 会话），且 `transcript.jsonl` 首步无结构化工作区头，单插件默认扫 `brain/` 实质扩张跨项目隐私边界并缺乏逐请求 Worker 隔离证明；重启前置条件：待宿主提供官方可靠的工作区归属数据源及调用者隔离依据后，再按 Tier 2 结合 `docs/specs/runtime-packaging.md` 重新评估。
- [2026-12-26] [v4→v5 审计 P2-P3 观察债] 按需随对应模块迭代清偿：ACP 平铺配置更新、Codex `observed` 对象态摘要、AGY Wire 用量回退边界、`createWorktree` 同仓串行锁、`worktree-retention` 只读容量告警与 `dispatch advisories` 决断（`packages/sidecar/src/board-service.ts`）、`runDoctor` 6 项平台只读诊断与 CLI 入口评估（`packages/platform/src/doctor.ts`）、`sidecar-launcher` `cwd: os.tmpdir()` 与 `.git` 祖先锚点、`.done` watcher 过滤与重绑、同代小版本空闲轮换及 UI UTF-8 字节进度与中文映射
