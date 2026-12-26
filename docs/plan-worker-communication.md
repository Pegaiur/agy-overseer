# plan-worker-communication

> 状态：施工中

## 1. 目标与非目标

### 1.1 目标

围绕 **OVSR 内部成员沟通（Worker ↔ Worker）** 的并发安全、盲审防泄、目录隔离、上下文效率与超时一致性，在 `next@ba6006e` 之上分波完成以下 5 项核心优化、精确清理 `docs/inbox.md` 对应子项，并统筹发布新版本静态发行包：

1. **P0 · `binding-sync` 首次绑定 `threadId` 冲突校验、拒绝不回写与盲审防泄**：将 `packages/store/src/binding-sync.ts#syncRunBindingColumns` 的手写冲突查询收敛至 `packages/store/src/session-keys.ts#checkSessionAndMemoryConflicts`，补齐名册双键候选检查与「已持显式 `sessionKey` 但首次绑定新 `threadId`」路径，并在驱动绑定钩子被拒绝时禁止失败结算将未获接受的 `threadId` 写回 `binding_json`，彻底消除跨案盲审侧信道与跨案抢占未闭案持久线程。
2. **P1 · 轮内直连 `PeerInlineHub` 双向并发防重入、占位拦截、可取消预检与停机清理**：
   - 在 `packages/store/src/writes-case-reserve.ts` 抽离共享目标席活跃态检查谓词，同时覆盖「轮内 `reserveInlinePeerAskTx`」与「后继主轮/回合末 `ask_peer`/正式评审预留（反向并发重入）」，并在 `reserveInlinePeerAskTx` 同事务补齐同案未释放 `unknown` 占位拦截（`STALE_CONTROL` / `unresolved_runs`，命中隐藏 Run 脱敏）；
   - 在 `packages/sidecar/src/peer-inline.ts#PeerInlineHub#handlePeerAsk` 建立单一绝对等待期限 `askDeadlineAt = min(requestStartedAt + requestedTimeoutMs, parentDeadlineAt)`，执行仅检查驱动注册与有界可取消 `probe` 的预检（不强加多余能力要求），将 HTTP 断连 `AbortSignal` 与停机/父撤销事件贯穿预检与等待全过程，且不破坏 `Rework-5` 超时迟到归档；
   - 新增 `PeerInlineHub#disposeAll()` 并接入 `packages/sidecar/src/case-engine.ts#CaseEngine#disposeAll` 与 `packages/sidecar/src/entry.ts#performOrderedShutdown`（先于 `httpHandle.close()` 立即以 `503 draining` 排空所有预检与等待请求、枚举 `#childWaiters` 与 `#childToParent` 取消全部在途子 Run，并在关闭 Store 前对本地可停止子 Run 有界等待停稳结算；`external` 停止沿用真实 `unknown` 契约）。
3. **P1 · `worktree` 模式下只读沟通成员目录隔离**：在 `packages/sidecar/src/case-engine-multi.ts#buildLaunchRequestForStoredRun`（拆出纯计算模块 `packages/sidecar/src/case-launch-context.ts`）与 `packages/store/src/writes-case-multi.ts` / `writes-start-run.ts` 统一追踪单发与多成员的本案作者工作树来源，按「是否属本案作者工作树」精准隔离只读答疑/轮内子 Run/盲审员至源仓 `sourceCheckoutRoot + caseCwdRel`（保留显式只读 `workspace.mode='reuse'` 的工作树检查现场），保证冻结 `ReviewBasis`/diff 注入不受损，并在 `packages/sidecar/src/dispatch-context.ts#finalizeRunDeliveryArtifacts` 防范回退误写 `ReviewBasis: live`（保留 `report.md` 产物写入）。
4. **P2 · `ask_reply` 上下文瘦身、数字 `refs` 展开与 `ask_human` 指引补齐**：在 `packages/sidecar/src/case-prompt.ts` 对 `via='ask_reply'` 启用 `omitBrief`、省略父 `imagePaths`/`images`、跳过父 Case `sourceRunId` 重复注入，在盲审与 `prepareCaseContext` 既有预算/路径锚定边界内支持数字 `refs`（`#12` / `12`）同案可见帖正文展开（并在提问指引提醒发问者提供自足问题与必要引用），在完整模式 `buildActionGuide` 与 delta 模式本轮指令中为非轮内多成员回合补齐 `ask_human` 格式指引（轮内子 Run 禁下发，严格维护盲审零泄漏与深度 1 限制）。
5. **P3 · 轮内 `ask_peer` 超时与 `codex-gpt` 全阶段对齐父 Run `deadlineAt`**：打通 `CaseEngine` / `case-launch-context.ts` → `PeerInlineHub` / `LaunchRunRequest.deadlineAt` → `driver-start-context.ts` → `codex-gpt-session.ts` 全链路 `deadlineAt` 对齐，修正 `<50ms` 下界越界与轮内子 Run 期限上界裁剪，并在 `codex-gpt-session.ts` 将绝对截止覆盖至 `turn/start` 确权等待、运行期与终稿只读回读全窗口。
6. **文档与发版收口**：回写对应活体 Spec、精确删除/改写 `docs/inbox.md` 中本波已闭环子项（保留其余未完成项），并将 `next`（含已合入 Layer 1 查询新字段与本波 5 项改动）统一升版发布 **`v5.2.0`**。

### 1.2 非目标与 `docs/inbox.md` 耦合裁定

严守 `AGENTS.md` 红线：**不改动** 7 包 DAG、10 工具/10 视图、4 张 `STRICT` SQLite 表结构（`STORE_SCHEMA_VERSION=5`）、`IPC_MAJOR=4`、11 文件静态包布局；**不引入** 通用 CLI 模板、自动调度队列或跨案引用。

对 `docs/inbox.md` 中邻近子项的耦合裁定如下（经源码与盲审双核实，均明确划出非目标）：

| `docs/inbox.md` 邻近条目 | 裁定 | 依据 |
| :--- | :--- | :--- |
| 待办 #1 ① `single` 非成功/`unknown` 写 `delivery` 与递增 `current_v`；③ v4.3.0 原地迁移与读路径 4 处断裂 | **明确划出非目标（保留）** | 属 `single` 结算与历史迁移读路径，与 `binding-sync` 冲突校验解耦，独立拆批 |
| 待办 #3 ① 三驱动补 `dispose()` 停在途句柄防孤儿进程 | **明确划出非目标（保留）** | 本波区分 HTTP 排空、Hub 归零与本地可停止子 Run 有界停稳；`external` 驱动沿用 `unknown` 契约，完整三驱动 `dispose()` 留待专项 |
| 待办 #3 ③ `review_loop` 返工前版缺失 Fail-Open 与 `source-context` GPT `default` 丢清单 | **明确划出非目标（保留）** | 与只读工作树隔离解耦 |
| 待办 #3 ④ `agy-acp` 缺 exe / `baseBinding` / `sessionDir` / `resetStaleDir` / 二次 `salon_blind` | **明确划出非目标（保留）** | 属 AGY 驱动自身生命周期专项 |
| 待办 #3 ⑤ 中 `codex-gpt` 终稿覆写与 `thread/resume` 后忙态检查 | **明确划出非目标（保留）** | 本波仅消化子项 ⑤ 中的 `deadlineAt` |
| 待办 #3 ⑥ 中 `worktrees` `GIT_*` 清洗 / 大 diff 截断 / 新增有界读 | **明确划出非目标（保留）** | 本波仅消化子项 ⑥ 中的 `PeerInlineHub` 忙检/停机清理 |
| 待办 #2（Windows 平台发现）、#4（MCP/Wait/Query/Store 索引）、#5（看板 UI）及全部暂缓项 | **明确划出非目标（保留）** | 与 Worker ↔ Worker 沟通主题正交 |

---

## 2. 行为契约表（输入 / 预期转移 / 禁止行为）

### 2.1 P0 · `binding-sync` 首次绑定 `threadId` 冲突校验、拒绝不回写与盲审防泄

| 场景 / 输入 | 预期转移 | 禁止行为 |
| :--- | :--- | :--- |
| 非临时 `codex-gpt` Run 首次绑定 `threadId`（`run.session_key IS NULL` 或 `previousThreadId !== threadId`，`skipSessionKeyDerivation !== true`，`enforceConflictCheck !== false`） | 委托 `checkSessionAndMemoryConflicts(db, [{ adapter, memberId, sessionKey: derivedKey, pendingThreadId: threadId }], { currentCaseId: run.case_id, excludeRunId: run.id })` 校验；无冲突且原 `run.session_key IS NULL` 时派生 `session_key = codex-thread:<threadId>`；原 `run.session_key` 非空时保留原显式键不覆写 | 禁止自写 `WHERE released_at IS NULL` 局部查询；禁止因 `run.session_key !== null` 绕过校验或覆写显式 `session_key` |
| 目标线程被另一未闭案 Case 的已结束持久 Run 或名册双键（同时声明 `threadId` 与 `sessionKey`）持有 | `checkSessionAndMemoryConflicts` 在 3a 名册检查同时比对 `m['threadId']` 与 `extractCodexThreadIdFromKey(mKey)` 双候选集合，抛出 `BUSY`（`reason: 'session_busy'`，附 `conflictingCaseIds`；Run 冲突按既有口径附 `next` 与过滤后 `conflictingRunIds`） | 禁止漏检名册双键；禁止放行跨案抢占未闭案历史持久线程 |
| 目标线程命中任一未公开盲审占用 | 按 `session-keys.ts` 现有更严格口径整体返回泛型盲审冲突提示（不含隐藏 `runId`/`threadId`/`sessionKey`/`conflictingCaseIds`） | 禁止透出任何未公开盲审标识 |
| 驱动 `onBound` 钩子因上述冲突抛出 `BUSY` | 驱动记录该次 `threadId` 未获 `onBound` 接受，失败结算返回 `failed / codex_session_error / preStartBlocked: true`，其 `bindingPatch` **不得**包含被拒绝的 `threadId`（保留合法观测字段如 `observed`/`warnings`） | 禁止失败结算将未获接受的 `threadId` 写回 `runs.binding_json`；禁止破坏合法已接受发送前线程证据保留及冲突 `unknown` 回滚契约 |
| 结算路径 `applySettledRunRowInTx`：正常终态 / `preStartBlocked` / `isCancelledBeforeSend` / `unknown` | 维持 `enforceConflictCheck: settlement.isUnknown`、`skipSessionKeyDerivation: isPreStartBlocked \|\| (!settlement.isUnknown && isCancelledBeforeSend)`；`SyncRunBindingColumnsInput.binding_json` 作为必需内部契约由 4 处调用方直接传入原行值 | 禁止新增可选 `binding_json` 缺值兜底；禁止破坏既有 `preStartBlocked` 与 `unknown` 语义 |

### 2.2 P1 · 轮内直连 `PeerInlineHub` 双向并发防重入、占位拦截、可取消预检与停机清理

| 场景 / 输入 | 预期转移 | 禁止行为 |
| :--- | :--- | :--- |
| `reserveInlinePeerAskTx` 时同案存在未释放 `unknown` 占位 Run | 同事务抛出 `STALE_CONTROL`（`reason: 'unresolved_runs'`；命中任一隐藏盲审 Run 时省略 `unresolvedRunIds`）；零写入、零扣预算 | 禁止放行预留或泄漏隐藏 `unknown` Run ID |
| 双向目标成员并发重入：① 轮内 `reserveInlinePeerAskTx` 命中目标成员已有同案活跃 Run；② 后继预留（回合末 `ask_peer`/正式评审/续派）命中目标成员尚有活跃轮内子 Run | 共用 Store 共享谓词 `findActiveRunsForMembers`（`status IN ('starting','running','stopping')`）：① 轮内抛出 `BUSY`（`reason: 'target_busy'`，`next: 'wait'`，盲审过滤 `conflictingRunIds`）；② 后继预留走现有可恢复预留失败路径（不强杀迟到子 Run、不阻塞无关成员） | 禁止同案同一目标成员并发重入；禁止强杀迟到子 Run |
| `PeerInlineHub#handlePeerAsk` 预检与绝对等待期限 | 入口一次性确定 `askDeadlineAt = Math.min(now() + requestedTimeoutMs, grant.deadlineAt)`；预留前仅检查目标驱动已注册且 `probe` 可用（不强加无关能力需求），且预检本身响应 `askDeadlineAt`、`signal`（HTTP 断连）、父撤销与停机 `disposeAll` 立即中断返回；预检后复核全部状态并按 `askDeadlineAt - now()` 计算剩余等待时长 | 禁止预检耗时叠加到 90s 等待上导致突破 `peer-mcp` 95s HTTP 超时误杀迟到子 Run；禁止停机/断连卡死在 `await probe` |
| HTTP `/v1/peer-ask` 等待期间客户端断连（`res.once('close')` 且 `!res.writableEnded`） | `AbortController.abort()` 经 `http-server` → `entry` → `case-engine` → `PeerInlineHub` 贯通；中断预检或清理 `waiter`/定时器并取消子 Run（`peer_client_disconnected`） | 禁止监听 `req.once('close')` 误取消；禁止单次正常 `PEER_TIMEOUT` 强杀仍在运行的子 Run（保持 `Rework-5` 迟到归档） |
| 启动子 Run 失败处理 | 区分等待者完成与子 Run 执行权交接：若 `#launchStoredRun` 未成功交接给驱动，无论 waiter 是否已超时/撤销，均须完成一次 Store 失败结算与退预算（Store 终态幂等兜底） | 禁止仅凭 `waiter.settled` 跳过未交接子 Run 的失败结算与退预算 |
| `CaseEngine#disposeAll()` / `entry.ts#performOrderedShutdown` 停机 | `performOrderedShutdown` 先于 `await httpHandle.close()` 调用 `disposeInlinePeerAsks()`：标记 draining、中断全部预检与等待（`SIDECAR_OFFLINE` / `draining`，HTTP 503）、清空 Hub 映射，同时枚举 `#childWaiters` 与 `#childToParent`（覆盖迟到子 Run）取消子 Run（`sidecar_shutdown`），并在关闭 Store 前对本地可停止子 Run 有界等待停止结算；`external` 驱动沿用 `unknown` 契约 | 禁止 `httpHandle.close()` 挂死等待 `/v1/peer-ask`；禁止漏掉 `#childToParent` 迟到子 Run；禁止伪造 `external` 进程已停稳 |

### 2.3 P1 · `worktree` 模式下只读沟通成员目录隔离

| 场景 / 输入 | 预期转移 | 禁止行为 |
| :--- | :--- | :--- |
| 写成员（`runDetail.access === 'write'`）位于 `worktree` | 保持挂载工作树与 `worktreeCwd` | 禁止隔离写成员 |
| 本案拥有作者工作树（`ws.kind === 'worktree'` 且由本案创建 `workspaceMode === 'worktree'` 或 `template === 'review_loop'` 或 `(isInlineChild \|\| tc.via === 'ask_reply') && originAccess === 'write'`；同时覆盖单发 `implement` 创建 worktree 后 `resume(next='review')` 的首轮输入/意图来源）且当前 Run 为只读（`access !== 'write'`） | **触发目录隔离**：`worktree = undefined`、`reuseWorktree = undefined`、`expectedLockedCheckout = undefined`；`cwd` 还原为 `sourceCheckoutRoot` + 本案冻结 `caseCwdRel`（保留调用者子目录坐标，经 `normalizeWinPath`/`path.join` 拼装）；`checkoutKey = git:<foldPathKey(sourceCheckoutRoot)>`；冻结 `ReviewBasis`/diff 照常由 `delivery` 注入 | 禁止漏判单发 `implement` worktree 后恢复只读评审；禁止覆盖 `caseCwdRel`；禁止为不可达的非 Git worktree 编写死分支 |
| 用户显式 `workspace: { mode: 'reuse', workspaceId }` 发起的只读任务（含带 `scope` 的独立只读 `consult`/`salon`/`single`，非本案作者创建的工作树） | **保持既有 `reuse` 契约**：继续挂载指定复用工作树与子目录，不错误切回源仓 | 禁止仅凭“盲审 + `scope`”误杀显式 `reuse` 已有工作树的只读任务 |
| 已隔离的只读 Run 在 `dispatch-context.ts#finalizeRunDeliveryArtifacts` 结算 | 检测到 `access !== 'write' && runDetail?.workspace?.kind === 'worktree'` 时返回 `reviewBasis: null`，但照常保留 `report.md` 产物写入 | 禁止落入 `direct` 分支误写 `ReviewBasis: { kind: 'live' }`；禁止阻断 `report.md` 落盘 |

### 2.4 P2 · `ask_reply` 上下文瘦身、数字 `refs` 展开与 `ask_human` 指引补齐

| 场景 / 输入 | 预期转移 | 禁止行为 |
| :--- | :--- | :--- |
| `via === 'ask_reply'`（回合末与轮内）装配上下文 | `prepareCaseContext` 传 `omitBrief: true`、`skipCaseSourceRun: true`（无显式 Run 级来源时）、省略 `imagePaths`/`images`，并在 `[成员身份]` 附单行非盲 `caseDetail.title`（≤120 字）；同时在 `ask_peer` 指引提醒发问者提供自足问题与必要引用 | 禁止向 `ask_reply` 复制父 `brief`/父 `images`；禁止破坏 `ask_reply` 排除出 delta 链不变量 |
| `via === 'ask_reply'` 且 `refs` 含数字帖引用（`#N` / `N`），当前非盲审 | 去重保序（≤16 条），逐帖校验外部可见性（同案、`!hidden && !blindPending && !masked`、非 `control`；`gather` 展开时子答卷同样逐条过滤）转换为 `ReplyPostLike`，复走 `prepareCaseContext` 既有 `runsDir` 路径锚定与 16 KiB / 24,576 预算 | 禁止跨越 `runsDir` 读任意文件或展开跨案/隐藏盲审帖；禁止删除非数字文件路径引用 |
| 非轮内多成员回合下发 `ask_human` 指引（`isInlineChild === false`；普通单发独立入口维持原状，不声称改动） | 在完整模式 `buildActionGuide` 与 delta 模式本轮指令（`session-reuse.ts` / `case-prompt.ts`）均附简短 `ask_human` 格式提示 `{"action":"ask_human","question":"...","options":["..."]}`；轮内子 Run（`isInlineChild === true`）严禁下发 `ask_human` | 禁止在 delta 模式下静默丢失 `ask_human` 提示；禁止盲审泄漏协作者名册或深度 1 放开 `ask_peer`/`handover`；禁止轮内子 Run 下发 `ask_human` |

### 2.5 P3 · 轮内 `ask_peer` 超时与 `codex-gpt` 全阶段对齐父 Run `deadlineAt`

| 场景 / 输入 | 预期转移 | 禁止行为 |
| :--- | :--- | :--- |
| 父 Run 启动构造 | 一次性计算 `deadlineAt = now() + runDeadlineMs` 并双路写入 `peerInline.prepareForParentRun` 与 `LaunchRunRequest.deadlineAt` | 禁止两处独立计算期限漂移 |
| 轮内子 Run 启动构造 | `deadlineAt = Math.min(defaultChildDeadlineAt, parentDeadlineAt)`（不受单次问询短 `timeoutMs` 截短，保留 `PEER_TIMEOUT` 迟到归档） | 禁止子 Run 期限超父 Run 或被单次问询超时截短 |
| `PeerInlineHub#handlePeerAsk` 等待时长 | `effectiveWaitMs = Math.max(1, askDeadlineAt - now())`，`<= 0` 直接抛 `PEER_TIMEOUT` | 禁止 `Math.max(50, ...)` 在剩余 `<50ms` 时突破期限 |
| `driver-start-context.ts` 与 `codex-gpt-session.ts` | 全驱动透传 `deadlineAt`；`codex-gpt-session.ts` 启动阶段即确定绝对 `hardDeadlineAt = Math.min(now() + hardTimeoutMs, context.deadlineAt)`，将剩余期限用于启动/建线程/`turn/start` 确权 RPC 裁剪与设置 `sentTurnStart` 前最终过期复核（发送前过期 → `blocked/deadline_exceeded` + `preStartBlocked: true`），并同步约束运行期、静默探活与空终稿最后一次 `thread/read` 回读窗口（发送后无法确认状态仍走 `unknown`） | 禁止 `turn/start` 确权或终稿 `thread/read` 突破 `context.deadlineAt` |

---

## 3. 分波实施清单（checkbox）与容量预检

### 3.1 容量控制策略（硬上限 `<= 800` 行）
- `packages/drivers/src/codex-gpt-session.ts`（790/800）：Wave 1 动手前先将纯辅助/协议裁剪函数（~45 行）迁至 `packages/drivers/src/codex-gpt-connection.ts`（543/800），确保长期 `<= 770` 行。
- `packages/sidecar/src/case-engine-multi.ts`（764/800）：Wave 3 抽离 `packages/sidecar/src/case-launch-context.ts`（拟新增，~100 行）。
- `packages/sidecar/src/dispatch-context.ts`（786/800）：仅增 ~4 行守卫，维持 `<= 792` 行。
- 测试文件：禁止向 `tests/integration/gate3-collaboration-kernel.test.ts`（799/800）与 `tests/integration/wave3b-store-wait-hardening.test.ts`（786/800）追加用例；复用 `tests/integration/debt-audit-r1-store-ipc-git.test.ts`（386/800）并拟新增 `tests/integration/worker-communication-hardening.test.ts`。

### 3.2 分波清单

#### Wave 1（P0）：`binding-sync` 冲突校验统一、拒绝不回写与盲审防泄
- [x] `packages/drivers/src/codex-gpt-connection.ts` & `packages/drivers/src/codex-gpt-session.ts`：先释放容量，再记录 `onBound` 是否接受当前 `threadId`——当 `onBound` 抛出拒绝异常时，失败结算 `bindingPatch` 剥离未获接受的 `threadId`（保留合法观测字段及已接受发送前绑定证据）。
- [x] `packages/store/src/session-keys.ts`：3a 名册检查同时收集 `m['threadId']` 与 `extractCodexThreadIdFromKey(mKey)` 双候选集合，消除名册双键漏检。
- [x] `packages/store/src/binding-sync.ts`、`writes-start-run.ts`、`writes-primitives.ts`、`writes-settle.ts`：将 `binding_json: string` 设为 `SyncRunBindingColumnsInput` 必需字段并由 4 处调用方直传原值；移除手写 SQL，改为统一调用 `checkSessionAndMemoryConflicts`（含显式 `session_key` 首次绑定新 `threadId` 时传 `sessionKey: derivedKey` + `pendingThreadId: threadId` 查冲突且不覆写原键）。
- [x] 在 `tests/integration/debt-audit-r1-store-ipc-git.test.ts` 补齐 Wave 1 回归（含真实驱动 `onBound` 拒绝 → 失败结算 → `status`/`detail` 无被拒 `threadId` → 后续归属干净、名册双键拦截、盲审零泄漏），定向运行集成测试验证。

#### Wave 2（P1）：`PeerInlineHub` 双向并发防重入、占位拦截、可取消预检与停机排空
- [x] `packages/store/src/writes-case-reserve.ts` & `packages/store/src/writes-advance.ts` / `packages/store/src/writes-primitives.ts`：抽离共享活跃目标成员查询谓词；`reserveInlinePeerAskTx` 补齐 `unresolved_runs`（盲审脱敏）与 `target_busy`（传 `memberId`）；后继预留同步拦截尚有活跃轮内子 Run 的目标成员。
- [x] `packages/sidecar/src/peer-inline.ts` & `packages/sidecar/src/peer-inline-helpers.ts`：入口定 `askDeadlineAt`、仅检注册与可取消有界 `probe`（响应 `askDeadlineAt`/断连/撤销/停机）、修复启动失败结算交接语义、新增幂等 `disposeAll()`（排空全部预检与等待返回 `503 draining`，枚举 `#childWaiters` 与 `#childToParent` 取消子 Run）。
- [x] `packages/sidecar/src/http-server.ts`、`case-engine.ts`、`entry.ts`：贯通 `res.once('close')`（`!res.writableEnded`）`AbortSignal`；停机先 `disposeInlinePeerAsks()` 再 `httpHandle.close()`，并对本地可停止子 Run 在关 Store 前有界等待停稳结算。
- [x] 修正 `tests/integration/debt-audit-sidecar-store.test.ts` 冲突夹具并保留原启动失败退款断言；新增 `tests/integration/worker-communication-hardening.test.ts` 覆盖双向并发、慢预检 HTTP/peer-mcp 迟到归档、断连与停机排空。

#### Wave 3（P1）：`worktree` 模式下只读沟通成员目录隔离
- [x] `packages/store/src/writes-case-multi.ts` & `packages/store/src/writes-start-run.ts`：确保存储单发与多成员的本案工作区创建模式（兼容历史案件读首轮输入），区分本案作者工作树与显式 `reuse`。
- [x] 新增 `packages/sidecar/src/case-launch-context.ts` & 更新 `packages/sidecar/src/case-engine-multi.ts`：按本案作者工作树来源隔离只读沟通/盲审成员至 `sourceCheckoutRoot + caseCwdRel`，保留显式只读 `reuse`（含带 `scope` 的独立 consult）挂载。
- [x] `packages/sidecar/src/dispatch-context.ts`：`finalizeRunDeliveryArtifacts` 增加只读 `worktree` 返回 `reviewBasis: null` 守卫（保留 `report.md` 写入）。
- [x] 在 `tests/integration/worker-comm-isolation-prompt-deadline.test.ts` 补齐单发 `implement` 恢复评审、盲审/轮内答疑/`ask_reply` 目录隔离、`caseCwdRel` 保持、`ReviewBasis: frozen` 与显式只读 `reuse`（含带 `scope`）回归。

#### Wave 4（P2）：`ask_reply` 上下文瘦身、数字 `refs` 展开与 `ask_human` 指引补齐
- [x] `packages/sidecar/src/case-prompt.ts`：`via='ask_reply'` 启用 `omitBrief`、去 `imagePaths`/`images`、跳父 `sourceRunId`、附单行非盲 `title`；新增数字 `refs`（`#N`/`N`，≤16 项）逐帖可见性校验（含 `gather` 子答卷过滤）并走 `prepareCaseContext` 预算与 `runsDir` 锚定；在完整模式 `buildActionGuide` 与 delta 模式本轮指令均补齐非轮内多成员 `ask_human` 指引（轮内子 Run 不下发，提问指引提醒自足问题与引用）。
- [x] 在 `tests/integration/worker-comm-isolation-prompt-deadline.test.ts` 补齐 full + delta 最终 `rawPrompt`、`refs` 盲审零泄漏/预算与 `ask_human` 矩阵回归。

#### Wave 5（P3）：`deadlineAt` 全链路对齐（含 `codex-gpt` 启动与回读窗口）
- [x] `packages/sidecar/src/case-launch-context.ts`、`case-engine-multi.ts`、`case-engine.ts`、`peer-inline.ts`、`driver-start-context.ts`：父 Run 单源计算 `deadlineAt` 并同步透传 `PeerInlineHub` 与所有驱动；子 Run 取父期限与默认期限较小值；`handlePeerAsk` 注入时钟并去 50ms 下界。
- [x] `packages/drivers/src/codex-gpt-session.ts`：外部 `context.deadlineAt` 覆盖握手、建/续线程、`turn/start` 确权 RPC 裁剪、发前最终复核（`preStartBlocked`），运行期与终稿只读 `thread/read` 回读受 `min(now + hardTimeoutMs, context.deadlineAt)` 封顶。
- [x] 补齐父/子期限对齐、`<50ms` 剩余不越界与 `codex-gpt` `turn/start`/回读期限截断回归测试。

#### Wave 6（收口、清理 inbox 与 `v5.2.0` 发版）
- [x] 回写 `docs/specs/kernel-store.md`、`docs/specs/drivers.md`、`docs/specs/case-protocol.md` 并按第 4.2 节精确清理 `docs/inbox.md`（严禁误删未完成子项）。
- [x] 运行全量离线门禁、执行增量代码单盲评审与按需修缮、按 Tier 2 收尾 `git rm` 本 `plan` 与配对 `notes`、合并至 `next`。
- [ ] 同步升版至 **`v5.2.0`**（10 处版本文件 + `CHANGELOG.md`，发布说明如实披露 Layer 1 `conversationId` 写边界校验收紧），运行全量门禁与 `pnpm run release` 校验发行产物（目标：`dist/release/agy-overseer-v5.2.0-win-local.zip` 与 `.sha256`）。

---

## 4. Spec 回写与 `docs/inbox.md` 精确清理清单

### 4.1 活体 Spec 回写清单
- `docs/specs/kernel-store.md`：更新 `binding-sync.ts#syncRunBindingColumns`（含拒绝不回写与名册双键校验）与 `writes-case-reserve.ts#reserveInlinePeerAskTx`（`unresolved_runs`、双向 `target_busy`）。
- `docs/specs/drivers.md`：更新 `worktree` 本案只读隔离 vs 显式 `reuse` 边界、`finalizeRunDeliveryArtifacts` 守卫与 `codex-gpt` 全窗口 `deadlineAt` 约束。
- `docs/specs/case-protocol.md`：更新 `PeerInlineHub` 绝对期限/可取消预检/停机排空语义、`ask_reply` 瘦身与受控数字 `refs` 展开、以及 full/delta `ask_human` 指引规范。

### 4.2 `docs/inbox.md` 精确清理清单
仅清理 `## 待办` 第 1 条子项 ②（`binding-sync` 锁校验）与第 3 条子项 ②（`worktree` 只读隔离）、子项 ⑤ 中的 `/deadlineAt`、子项 ⑥ 中的 `PeerInlineHub 忙检/停机清理`；其余全部待办（含 #1①、#1③、#2、#3① 三驱动 `dispose()`、#3③、#3④、#3⑤ 剩余、#3⑥ `worktrees`、#4、#5）与 `## 暂缓` 全部保留不动。

---

## 5. 验收标准（自动验证与人工确认单列）

### 5.1 自动验证
- 定向套件：`tests/integration/debt-audit-r1-store-ipc-git.test.ts`、`tests/integration/debt-audit-sidecar-store.test.ts`、`tests/integration/worker-communication-hardening.test.ts`（拟新增）、`tests/integration/gate3-r3-regressions.test.ts`、`tests/integration/gate3-rework-regressions.test.ts`、`tests/integration/v5-release-p0-regressions.test.ts`、`tests/integration/w4a-codex-gpt.test.ts`、`tests/system/gate3-peer-mcp-and-bundle.test.ts`。
- 全量门禁：`pnpm run typecheck`、`pnpm run version:check`、`pnpm run check:capacity`、`pnpm run test:spec`、`pnpm run test:portable`、`pnpm test`、`pnpm run test:all`、`pnpm run build`、`pnpm run release`。

### 5.2 人工确认项
- 核对 `CHANGELOG.md` `v5.2.0` 发布说明（如实披露 Layer 1 查询增强、`conversationId` 写校验收紧与本波 5 项加固）与发行产物（目标：`dist/release/agy-overseer-v5.2.0-win-local.zip` + `.sha256`）。
- 如需实机抽检，按隔离 `--profile=next` 自行触发 `pnpm run live`。

---

## 6. 新发行包版本决策：`v5.2.0`
经 `agy-expert` 与 `gpt-expert` 双盲一致确认，因已合入 `next` 的 Layer 1 公开查询新字段与本波 P2 协作增强属向后兼容功能增量（且零破坏 `IPC_MAJOR=4`/`STORE_SCHEMA_VERSION=5`/10 工具/11 文件包格式），升级至 **`v5.2.0`**（同步 10 处版本文件 + `CHANGELOG.md`）。
