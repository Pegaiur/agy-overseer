# plan-error-communication-notes

## 待跟进
- 暂无未清算施工期非阻塞审查意见（方案双盲审全部 P0/P1 与高 ROI P2 已在开工前吸收进 `docs/plan-error-communication.md`）。

## 偏离与调整
- **Wave 5 独立盲审收口（`gpt-expert`）**：
  - 修复 P1：在 `BoardState` 增内部粘滞位 `errorBannerSticky`（零公开导出变更），`write_uncertain` 提示条置粘滞，静默轮询及其关联详情刷新绝不清除唯一可见的 `requestId` 核实指引，仅显式关闭/手动刷新/后续写动作清除，补交错时序回归（`W5-7`）；
  - 吸收 P2：`controller-detail.ts#loadArtifactSlice` 改用 `existing ? existing.nextOffset : offset`，真实末页 `nextOffset: null` 重载失败后仍完整保留 `null`。
- **Wave 4 独立盲审收口（`gpt-expert` · 结论 `approve`）**：
  - 零 P0 / 零 P1；吸收 P2：`wave4-transport-and-diagnostics.test.ts` 改为经真实 `handle.engine.flushSignals()` 触发 `signals.prune()` 抛错端到端验证诊断环与 `/v1/health` 接线。
- **Wave 3 独立盲审收口（`gpt-expert`）**：
  - 修复 P0：移除 `packages/mcp/src/bin.ts` 对 `process.stdin.once('end', () => transport.close())` 的重复监听，由 `stdio-transport.ts` 独立管理输入 EOF，确保真实 CLI 入口在 stdin EOF 后已受理写请求正常回包；
  - 修复 P1-1：`stdio-transport.ts` 对未收全分隔符的 NDJSON（扣除尾部 `\r`）与 `Content-Length` 帧头（扣除尾部 `\r`/`\r\n`/`\r\n\r`）按有效内容长度校验上限，消除跨分片临界误拒；
  - 修复 P1-2：`stdio-transport.ts#close()` 仅禁止新写回，保留 `output` `error` 监听至 `close` 事件或流已销毁，防止超限关闭后的异步写失败触发 `uncaughtException`；
  - 吸收 P2：`validation-primitives.ts#resolveSafeNextAction` 对 `hasQueryableRequestId: false` 同步拦住 `REQUEST_CONFLICT` 返 `'query_request'`；新增 `tests/integration/wave3-stdio-cli-rework.test.ts` 覆盖全部 4 项回归。
- **Wave 2 独立盲审收口（`gpt-expert`）**：
  - 修复 P1-1：`case-advance.ts` 移除返工结算预传 `deliveryPostId`，`writes-advance.ts` 同步剔除未生效归档交付的 `deliveryPostId` 锚点，并在 `gate3-collaboration-kernel.test.ts` 补断言；
  - 修复 P1-2：`exit-control-read.ts` 新增 `resolveVerifiedDeliveryPostId` / `resolveVerifiedSolicitPostId` 校验真实 Post ID，避免历史计数式 `current_v`/`current_q` 误升格为控制帖或其他案件帖 ID；
  - 修复 P1-3：`wait-validate.ts#buildCompactExit` 优先按 `caseSnap.state === 'closed'` 与 `unresolvedRunIds` 应用闭案动作规则，补混合版本旧 Sidecar 闭案回归；
  - 吸收 P2：同步更新 `docs/specs/kernel-store.md` 第 78/168 行历史措辞。
- **Wave 1 独立盲审收口（`gpt-expert`）**：
  - 修复 P1：`acp-lifecycle-helpers.ts` 的 `deliveryUnconfirmed` 与 `deadline_exceeded` 提前返回分支在存在具体 `residualRisk` 时优先落 `resolveUnsettledStopReason({ residualRisk })` 并保留 `originalReason`，同步更新 `wave3-acp-stop-and-arbitration.test.ts` 与 `acp-core-and-images.test.ts`；
  - 吸收 P2：`settlement-diagnostics.ts` 抽共享 `resolveSidecarUnsettledReason` 并对齐 Store 绝不伪造 `originalStatus: 'unknown'`；`reasons.ts` Run 域补 `session_new_failed`、`child_exited_before_send`、`missing_baseline_commit` 并删未消费的 `CONFLICT_REASONS`。
- **方案双盲审吸收（开工前定稿）**：
  - `rev-gpt`（`codex-gpt` / `gpt-6.3-astra` `xhigh`）与 `rev-agy`（`heavy-worker` / `gemini-4-neon` `high`）独立双盲审均认可五波方向与顺序，并指出多处关键契约闭环问题，已全部吸收：
    1. `stdio-transport.ts` 区分输入 EOF（停止读新帧、清 `roots/list` 等待者、允许已受理请求完成回包）与输出关闭/错误；单帧 4 MiB 护栏补齐同步恢复策略。
    2. W1 提前收口 `http-server.ts`（504/409）与 `validation-primitives.ts#defaultNextActionForError`（含 `WRITE_UNCERTAIN` 有无 `requestId` 分流），并补入 `run-runtime-state.ts` 与 `p0-settle-and-v43-migration.test.ts`（`unresolved_unknown_runs` → `unresolved_runs`）。
    3. W2 明确 `writes-settle.ts` 先插 `delivery`/`question` 拿真实 Post ID 再装配 `ProtocolExitFact`、`computeProtocolSuggestedActions` 接收 `caseState`（闭案无未释放 `unknown` 恒返 `[]`，有未释放 `unknown` 保留 `unresolvedRunIds` 且仅返 `['release']`）、`legacy-compat.ts` 原地替换旧函数严守 `<= 80` 行、`writes-advance.ts` 与 `case-advance-single.ts` 纳入范围。
    4. W3 明确区分 `IpcClient` 单次读超时（保留 `SIDECAR_UNAVAILABLE` + `retryable: true`）与业务总截止（`DEADLINE_EXCEEDED` + `retryable: false`），覆盖全部 6 处 `PEER_TIMEOUT`、Store 两处 `PARENT_STOPPED`、`open_scene` 无 `requestId` 写操作、混合版本旧 Sidecar 兼容，以及公开投影统一 `reason: 'write_uncertain'`；Wait 瞬时错识别前置到公开映射之前，终核严禁复用旧缓存。
    5. W4 诊断环独立落 `packages/sidecar/src/diagnostics-ring.ts` 且只存 `{ source, reason, count, lastAt }` 稳定结构（零原始报文/异常文本）；Codex 回读先存 `stopEvidence` 再判成败。
    6. W5 `ParsedToolResponse<T>.error` 放宽为 `Partial<McpErrorResultBranch>` 兼容精简测试 mock；`loadArtifactSlice` 以缓存槽加载对象身份作凭据；`stale_cursor` 同步清尾页标志并推分页代次；保留 `formatDeliveryAttemptReason` 括号后缀与 29 项公开导出。

## 债务记录
- 暂未新增长期残债；既有 `kernel-store.md` 退出事实双契约残债将于 W2 清偿并同步移除。

## 意外发现
- 方案盲审前核查显示全仓 6 个核心触及文件接近单文件上限（`writes-resume-context.ts` 795、`codex-gpt-session.ts` 793、`peer-inline.ts` 793、`ipc.ts` 788、`entry.ts` 776、`legacy-compat.ts` 78/80），已在 Plan 中逐一预设净减/拆出落位策略。

## 阻塞根因
- 暂无阻塞。
