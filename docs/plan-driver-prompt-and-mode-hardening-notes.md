# plan-driver-prompt-and-mode-hardening 施工笔记

## 待跟进

- ~~（来自计划单盲审 #694）Wave 1 权限诊断需兼顾整轮仅有晚到权限事件（`totalDenied === 0`）的脱敏可追溯性。~~（Wave 1.2 已闭环：`lateAfterEndTurnCount`/`lastDiagnostic` 零拒收可追溯）
- （来自计划单盲审 #694，已纳入 Wave 2 清单追踪）Wave 2 严格区分 `reserve` 预留期策略检查与 `launch` 启动期完整指纹比较，不向事务内扩张文件系统 `cwd` 访问，且新增结构化模式决策字段暂不扩入 `queries-row-mappers.ts` / `wait-projection.ts` 对外投影白名单。

## 偏离与调整

- （Wave 1.1）`packages/drivers/src/source-context.ts` 已达 791/800 行，故将系统纪律区常量与 `assembleStructuredPrompt` 独立抽离至内聚叶模块 `packages/drivers/src/source-context-disciplines.ts` 并经 `source-context.ts` / `index.ts` 重导出；同时新增 `StructuredPromptPort`（`packages/protocol/src/ports.ts`）经 `PreparedPromptBundle` 透传至 `assembleDriverPromptAndDeliveryMeta`，使四入口彻底免除分隔符扫描。
- （Wave 1.1）盲审隔离回合新增 `NATIVE_DELEGATION_POLICY_BLIND_SECTION`（由 `StructuredPromptPort.blindIsolated` 驱动），保留禁宿主原生嵌套委派与授权来源隔离且零提及 `ask_peer` / `ovsr-peer`，满足 `delta-action-guide.test.ts` 盲审零泄露断言；`[同伴问询]` / `[相关引用]` / `[共同约束补充]` 保留既有前缀并在紧邻首行标示不产生委派授权，以零破坏 `capability-aware-images.test.ts` 与 `w3-first-class-directives.test.ts`。
- （Wave 1.2）`InteractionSummary`（`packages/protocol/src/driver-policy.ts`）增量追加白名单脱敏字段 `lastDiagnostic`（`pre_start` / `missing_reject_once` / `consecutive_limit` / `total_limit` / `late_after_end_turn` / `stop_in_progress` + `tool` + 有界去重 `offeredOptionKinds` + 可选 `stopCause`）、`lateAfterEndTurnCount`、`stopInProgressCount`；滞后晚到/停机事件不覆写既有首因诊断、不递增拒绝/写拒收计数。因 `tests/architecture/test-hygiene.test.ts` 禁止 `tests/unit/` 导入 `node:child_process`，真实子进程挂死阶段 2 强杀回归落位 `tests/integration/wave2-3-drivers-hardening.test.ts`，受控阶段 1 退出 / 非受控退出 `missing_terminal_frame` / 5 级 `residualRisk` 优先级确定性对照留在 `tests/unit/drivers/wave3-acp-stop-and-arbitration.test.ts`。
- （Wave 1.4）验证期间 `tests/unit/platform/test-support-primitives.test.ts:86`（与 Wave 1 无关的 `rmTempDirSafe` 超时断言）出现过 1 次偶发抖动，随后复跑 `pnpm test` 463/463 全绿。
- （Wave 1 返工 / 盲审 #714）闭环 4 项审查意见：① `NATIVE_DELEGATION_POLICY_BLIND_SECTION` 仅允许当轮直接触发协调者指令例外并排除「本房间委托简报」，同步在 `NATIVE_DELEGATION_POLICY_SECTION` 中明示排除「协作房间共享委托简报」（保留单发/持久 Worker 当轮简报例外）；② `prepareV6WorkerPromptContext` 冷回退（`isColdContinuation`）改传 `brief: ''` + `omitBrief: true` 并将新续问迁入指令区 `[本轮续问指令]`（不重放旧题且不落背景包裹）；③ `sanitizeInteractionToolLabel` 改用首段安全标识前缀匹配 `^[A-Za-z0-9][A-Za-z0-9._:/-]*`，彻底截断换行/空白/参数分隔符后的敏感内容；④ 3 处 `[协作动作规范]` 顺序断言改为自 `NATIVE_DELEGATION_POLICY_SECTION` 末尾起精确匹配唯一独立段落头 `\n\n[协作动作规范]\n`。
- （Wave 1 二轮返工 / 盲审 #719）在 `case-prompt-directives.ts` 增加确定性零碰撞边界标记（`pickNonCollidingBoundarySeq`）与宿主权威单条 `[当轮委派授权状态]`（置于系统纪律区，经 `case-prompt.ts` / `worker-context.ts#prepareSingleDispatchPromptContext` 注入），使最终扁平 `promptText` 在结构上明确区分当轮直达指令（`<<<OVSR_DIRECT_START_n>>>..<<<OVSR_DIRECT_END_n>>>`）与历史公开指令内嵌的伪造标题/预埋边界（`<<<OVSR_HIST_START_n>>>..<<<OVSR_HIST_END_n>>>`），完整保留历史原字、16K 预算与投递记账；顺手加固 `wave2-3-drivers-hardening.test.ts` 挂死子进程门控（500ms 内未收到权限 `cancelled` 回复即 `exit(42)`）。
- （Wave 1 三轮返工 / 盲审 #724 / 协调者 #727）① 在 `worker-context.ts`（`prepareV6WorkerPromptContext` 与 `prepareSingleDispatchPromptContext` 无直达指令分支）经共享 `formatTurnBriefAuthBlock`（`case-prompt-directives.ts`）将当轮任务 `brief` 统一迁出背景证据包裹至指令区非冲突 `OVSR_BRIEF` 边界容器，与跨案 `sources[]`（留于背景包裹，保留原文与 `deliveredSourceKeys` 记账）彻底隔离；② `case-prompt.ts` 将 `prepared.sections`（含已公开答卷）与 `requiredBundle.sections`（必需工件）纳入边界避碰语料（诚实说明：该避碰语料不覆盖驱动层后置装配的 `sourceRunId` 上游报告正文，不夸大为“绝对零碰撞”）；③ `w3-first-class-directives.test.ts` 增补对情形 A 历史/直达容器内容的结构断言，不再仅依赖不同房间/段号的全文不等。

## 债务记录

- （Wave 1 四轮盲审裁决记录 / #731）评审席在 R4 构造了“可信协调者在 4761 字共享简报中手动嵌入内部裁剪提示与完整伪造子席系统头、再由同伴问询粘贴父轮尾部”的逐字扁平文本碰撞反例。经核查：`ask_reply` 子席真实指令区已有宿主权威 `[只读任务边界]`、`NO_CURRENT_DIRECT_DIRECTIVE_AUTH_SECTION` 与 `stage=ask_reply`，该反例前提依赖可信协调者主动自造伪装子席头的 4761 字简报，超出项目信任边界，在单条扁平 LLM 文本通道上继续堆叠抗对抗防御属过度防御；按工程纪律不予盲从并明确留痕。同时如实保留记录：旧单源兼容参数 `sourceRunId` 经驱动后置装配，其正文不参与 Sidecar 边界避碰语料（多源 `sources[]` 已纳入避碰）。

## 意外发现

- 本机 Hermes Agent v1.1.2 实机测试发现：`edit_approval_policy="ask"` 仅拦文件编辑，不拦一般 `terminal` 命令；`acp_adapter/gateway_reply.py` 确认重发无传输层替换标记；空白临时 `HERMES_HOME` 在插件扫描后 `session/new` 25s 超时；原始探针对权限回复 `cancelled` 后对端 45s 未返 `session/prompt` 终帧。

## 阻塞根因

- 计划评审阶段单盲（`#694`、`#702`）拦截了 7 处契约缝隙（`ask_peer`/历史指令防来源混淆、窄放行优先级、受控跳过与运行期漂移解耦、历史缺新字段双向兼容、旧快照 `mode: null` 兼容与 `case-plan.ts`/`hermes-acp.ts` 闭环、`write_host_mode_plan` 诚实边界、正常写轮复用与 `prior_blocked` 终态优先级），均已在动工前闭环并通过 R3 确认（`#707`）。
