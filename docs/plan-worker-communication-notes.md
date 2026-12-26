# plan-worker-communication-notes

## 待跟进
- （空：方案单盲评审全部 2 P0 / 6 P1 / 4 P2 及代码增量单盲评审 `case-82f01717-4b9f-4cd8-aa2f-e91538396fc2` 全部 0 P0 / 4 P1 / 6 P2 均已闭环修缮并补齐回归测试）

## 偏离与调整
- 开工前单盲评审（`case-76b0f482-aeac-4eca-abd9-d6b6836a6700`）吸收修订：
  - P0-1：驱动 `onBound` 拒绝新线程时，失败结算 `bindingPatch` 禁止回写未获接受的 `threadId`。
  - P0-2：`session-keys.ts` 3a 名册检查补齐 `threadId` + `sessionKey` 双键候选集合；`SyncRunBindingColumnsInput.binding_json` 改为必需字段。
  - P1-1/P1-2/P1-3：统一入口 `askDeadlineAt` 避免慢预检突破 `peer-mcp` 95s HTTP 超时误杀迟到子 Run；预检响应停机/断连/撤销中断；停机枚举 `#childWaiters` + `#childToParent` 并对本地可停止子 Run 有界等待停稳，`external` 沿用 `unknown` 契约。
  - P1-4：双向防重入，后继预留同样拦截尚有活跃轮内子 Run 的目标成员。
  - P1-5：工作树只读隔离覆盖单发 `implement` 恢复评审，取消误杀显式只读 `reuse` 的“盲审+scope”条件，并保留 `caseCwdRel`。
  - P1-6：`codex-gpt-session.ts` 启动阶段即建 `hardDeadlineAt`，覆盖 `turn/start` 确权与终稿只读 `thread/read`。
  - P2-1..P2-4：收窄 `waiter.settled` 防御、补齐 delta 模式 `ask_human` 提示、移除多余能力预检、对齐既有 `debt-audit-sidecar-store.test.ts` 夹具与发行包文件名 `agy-overseer-v5.2.0-win-local.zip`。
- 施工后代码增量单盲评审（`case-82f01717-4b9f-4cd8-aa2f-e91538396fc2`）修缮：
  - P1-1/P1-2：`codex-gpt-session.ts` 发送前阶段受外部 `context.deadlineAt` 触发的 RPC `ETIMEDOUT` 统一归一为 `blocked/deadline_exceeded` + `preStartBlocked: true`；`spawnCodexConnection` 后重算握手剩余时间；`listAllDesktopProjects` 改为按页动态求剩余时间并在归零后提前止步。
  - P1-3：`case-launch-context.ts` 新增 `extractWorkspaceModeFromStartControlPost` 兜底旧版 `members` 风格 `single + worktree` 历史案件。
  - P1-4：`PeerInlineHub` 预留后重算 `effectiveWaitMs` 扣除同步写库耗时，并在 `notifyInlineChildSettled` 复核 `now() > waiter.askDeadlineAt` 拒收过线迟到答卷。
  - P2-1..P2-6：`cleanupParent` 同步中断挂起预检；`collectReferencedPostsForAskReply` 优先按 `gather.payload.replyPostIds` 展开并跨引用去重；初始盲审 `consult` 广播后 `ask_reply` 不再误判盲审（含 `reserveInlinePeerAskTx` 显式标 `independentBlind: false`）；`DEFAULT_ACP_DEADLINE_MS` 收敛至 `@ovsr/drivers` 单源导出；全量补齐 10 项回归覆盖并将测试按职责拆入 `worker-comm-peer-shutdown.test.ts` 与 `worker-comm-codex-deadline.test.ts` 守住 800 行上限。

## 债务记录
- 本波严守范围边界，未改动的三驱动底层 `dispose()`、v4.3 迁移读路径、Windows 平台发现等仍留存 `docs/inbox.md`。

## 意外发现
- `packages/protocol/src/version.ts` 导出常量为 `OVERSEER_VERSION`（非初稿笔误的 `PLUGIN_VERSION`），已修正。
- `tests/integration/gate4-rework-regressions.test.ts` `R1-1` 在未闭案的 3 个独立子场景复用硬编码 `thr-bound-1`，此前依赖旧 `binding-sync` 绕过跨案未闭案校验才未报错；Wave 1 修复后精准拦截，已按子场景区分假线程 ID（`thr-${mode}`）。
- `packages/drivers/src/codex-gpt-session.ts` 的 `hardTimeoutMs` 属于发送后运行期硬时长（`w4a-codex-gpt.test.ts` 以 `75ms` 验证），故外部 `context.deadlineAt` 覆盖发送前全阶段（含 `turn/start` 确权）与运行期双重封顶，而本地 `hardTimeoutMs` 继续在 `onStarted` 后起算。

## 阻塞根因
- 暂无。
