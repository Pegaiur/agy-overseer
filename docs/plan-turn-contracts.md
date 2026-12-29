# plan-turn-contracts

> 状态：施工中

## 目标与非目标

### 目标（Phase 1 · 治本消除内部 Worker 带话 + 统一 `standby` 语义 + 正交只读待命查询席）

1. **`awaiting_human` → `standby` 全链路语义收口**：
   - 将 `WAIT_STATES` 演进为 `pending | standby | settled | superseded | error`（同步 `WaitCounts.standby`），将全部 `cases.state === 'waiting'` 统一投影为 `wait.state = 'standby'`（定义为「本段自主推进已停靠，控制权交回协调者」；有活跃子 Run 时按需透出全案 `activeRunCount`，预算裁剪归入可剥离观测键）；`settled` 严格仅代表终态（`closed` / 终态 Run，含 `unknown`）。
   - 段级 `PendingWake.status` 与 `.done` 信号同步新写 `'standby'`，并在 `packages/store/src/legacy-payloads.ts` 保持对历史旧库/旧文件 `awaiting_human` 的只读归一、原 key 清除与逻辑去重兼容；`reasons.ts` 新增 `standby_ready`（归 `CONVERGED_EXIT_REASONS`）并保留 `awaiting_human` 历史只读标签别名；`blind-visibility.ts` 严禁将 `standby`/`standby_ready` 误判为 `ask_human`。
2. **单源 `CompiledTurnSpec`（合流 `docs/inbox.md` 受限 L1 原语化与同席增量复核）**：
   - 在 `@ovsr/protocol` 单源编译每轮业务阶段、目标席、读写权、配对预算、4 态历史可见性（隔离 / 必需工件 / 公开历史 / `self_only`）、3 态会话寿命（临时 / 隔离持久 seed / 连续复用）、允许动作与正交 `retention`，消除 `service-case-multi.ts`、`writes-case-multi.ts`、`case-engine-multi.ts`、`case-prompt.ts`、`session-reuse.ts` 的重复推导。
   - 新建预算统一 `maxRuns: 1..64`（历史 `65..100` 的读取与同号重放兼容同步覆盖 MCP 入口校验与 Store，禁静默截断）。
3. **一等协调者指令（`directivePostId` + 三态 `messageScope`）**：
   - 重排 `writes-resume.ts` 事务为「先落 `control(resume)` 得唯一 `directivePostId` → 预留 Run 仅存 `directivePostId`（原 Q 补卷绝不抢占 `trigger_post_id`，读兼容旧 `resumeMessage`）→ 回填回执」。
   - 支持三态 `messageScope: 'turn' | 'public' | 'brief'`（`salon` 公开轮恢复含定向首棒默认 `public`；`answer_human` / `self_only` / `standby` / 非 `salon` 定向恢复默认 `turn`；非 `salon` 无定向非盲恢复默认 `public`；共同验收变更显式 `brief` 仅进入新盲 `Q2`、不覆写 `cases.brief` 与原 `Q1` 补卷）。
   - 独立字符口径预算（必完整容纳合法 `16,384` 字单条指令）、`DeliveredContextMetadata.deliveredDirectivePostIds` 仅在 `markStartedTx` 后记账去重、`salon` 新 `public`/`brief` 裁决按控制帖 ID 清本轮旧 `complete` 票。
4. **必需工件分级交付、跨案确定性 `sources[]`、`ask_peer`/`ask_reply` 加固与 `self_only` 增量复核**：
   - 必需工件单件 `64 KiB` / 本轮去重合计 `128 KiB`（覆盖跨案 `sources[]`、`salon_turn` 直接前席、`rework` 当版有效 `gather` 及同版后续公开续谈、`ask_return` 当前与未完整交付前序答疑、显式 `#postId`），一般历史维持 `16 KiB / 24K` 头尾摘录 + 缺口披露；必需工件超限坚持全链路 Fail-Closed（受理期 `TOO_LARGE` 零副作用；运行期发前保留精确 Run 原因 `required_artifact_too_large` 走 `preStartBlocked` 退款/恢复 hold 且遵循所属模板仲裁与兄弟在途保护）。
   - 跨案多源 `sources[]`（1–8 项，与 `sourceRunId`/`sourceMode` 互斥，支持 `{ caseId }` / `{ runId, mode? }` / `{ postId }`，Phase 1 不开放公开 `audience` 参数）：`canonicalIntent` 仅纳入规范化入参并保序，`resolvedSources` 首次受理独立冻结落 `config_json` 供同号重放直接复用（`salon` 展开收敛公开轮全部参与席有效发言，盲审严消费 `gather.replyPostIds`）；`review_loop` 固定仅生产席（`implement`/`rework`）消费，非 `review_loop` 参与席消费（深度 1 `ask_reply` 不继承）；缺口/未公开盲卷/超限在建树与占写锁前拦截。
   - `ask_peer.question` 抽独立常量 `OVSR_ACTION_MAX_ASK_QUESTION_CHARS = 4000`（对齐 `peer-server.ts`），动作 JSON 上限升至 `16 KiB`；`ask_reply` 默认注入有界中性 `brief`、适用非盲宿主指令与显式 `refs`，保深度 1/只读/父线程与图片隔离。
   - 同步落地 A/B 隔离持久盲审 seed → 完整广播 → 宿主显式点名原席 `resume(historyScope: 'self_only', targetMembers)` 同席增量复核及 5 类 Fail-Closed 拒链（缺卷 / 局部公开 / 重跑替代 / 公开污染 / 驱动不支持）。
5. **正交只读待命查询席（`retention?: 'close' | 'standby'`）**：
   - 严限 `template === 'single' && access === 'read' && workspaceMode !== 'worktree'`（仅 `direct` 或只读 `reuse`）及支持自动复用的驱动（AGY / Codex）；与 `ephemeral: true` 或写/多成员/worktree/不支持驱动冲突时受理期 Fail-Closed 拒收；默认 `maxRuns = 16`。
   - `settlement.ts` 单源输出 `effectiveDelivery` 解耦交付/推进 `current_v` 与闭案，有效完成落 `waiting / converged / standby_ready`（保 AGY `sessionDir`，`suggestedActions: ['resume', 'close']`）；打通 `single + standby` 连续会话复用与 `delta`（冷启不重放已完旧题，保留未完 `ask_human` 现场，每轮附简短现检出核实提示）；`resume-plan.ts` 为 `standby_ready` 唯一自动推导只读 `continue`（拒 `rework`/`review`/`retry`/`publish`）。
   - `submit_wait` 留席首派/同号重放与 `wait(requestIds)` 统一追踪对应 Case 段（保 `receipt.runId`）；`projects(includeActivity: true)` 附有界轻量 `standbySeats`（上限 8 席、遵循项目筛选、禁逐席 N+1，核验真实收敛 `standby_ready` 出口 + 零活跃 + 零 `unresolvedRunIds`）。
6. **文档与规则同步**：原位更新活体 Spec（`docs/specs/kernel-store.md`、`docs/specs/case-protocol.md`、`docs/specs/drivers.md`）与 `plugin/skills/overseer/SKILL.md` 及 MCP 工具 Schema 描述。

### 非目标与冻结红线

- **冻结红线（全部零扩张）**：零 SQLite DDL（维持 `user_version = 5`、4 表 `STRICT` 与 10 索引、`cases.state` 保持 `running | waiting | closed`）、维持 4 模板、10 MCP 主工具、5 `overseer_case` 动作、5 `ResumeNextAction`、4 `ExitClass`、11 公开错误码 / 14 错误字段、`PEER_MAX_DEPTH = 1`。
- **明确不立项**：不引入 `review_loop.preflight`、自定义阶段数组/DAG、后台常驻守护进程/自动查询池、`8 轮 / 2h` 硬切轮换、Git `HEAD` 轮询或未经要求的哈希设施。
- **Phase 2 延后项（需经空白仓冷启动四指标门控另立）**：`cadence: 'yield'`、与 `canAsk`/`inlinePeer` 解耦的按 Run 授权只读工件分页（`read_post`）、阶段事实驱动看板微图与待命席专项 UI 交互。

## 变更前容量预检与结构归属

- **贴顶热区（严禁继续堆叠大块新逻辑）**：
  - `packages/sidecar/src/case-engine-multi.ts`（795/800）
  - `packages/sidecar/src/case-engine.ts`（793/800）
  - `packages/drivers/src/source-context.ts`（787/800）
  - `packages/sidecar/src/dispatch-context.ts`（779/800）
  - `packages/mcp/src/validation.ts`（707/800）、`packages/store/src/writes-case-multi.ts`（706/800）、`packages/sidecar/src/service-case-multi.ts`（703/800）
  - `packages/protocol/src/legacy-compat.ts`（77/80 硬上限，**严禁新增行**）
- **新增独立叶模块归属**：
  - 拟新增 `packages/protocol/src/turn-spec.ts`（单源 `CompiledTurnSpec` 编译）
  - 拟新增 `packages/protocol/src/sources.ts`（`sources[]` 规范化校验与解析类型）
  - 拟新增 `packages/store/src/source-freeze.ts`（受理期确定性冻结 `resolvedSources` 与盲卷/选中集/同检出校验）
  - 拟新增 `packages/drivers/src/source-context-required.ts`（必需工件 `64 KiB / 128 KiB` 通道与超限原因透传）
  - 拟新增 `packages/sidecar/src/case-prompt-directives.ts`（一等协调者指令渲染、16,384 字独立预算与 `deliveredDirectivePostIds` 去重）

## 契约不变量表（输入 / 期望状态转移 / 禁止行为）

| 场景 / 输入 | 期望状态转移与输出 | 禁止行为 |
| :--- | :--- | :--- |
| 同段 `cases.state === 'waiting'`（含活跃暂停、收敛、裁决、故障） | `wait.state = 'standby'`、`counts.standby += 1`，透出 `exit`、按需透出全案 `activeRunCount` 与 `unresolvedRunIds` | 严禁输出 `awaiting_human`、折进 `settled`、伪报已停稳或隐式杀进程 |
| Run 落 `unknown`（无论所属 Case 状态） | Run `wait.state = 'settled'`（带 `unresolvedRunIds`），所属停靠 Case `standby / fault`，保留全占位 | 严禁自动释放、退款或跳过 `release` 直接恢复 |
| `retention: 'standby'` 首派 / 同号重放 / `wait(requestIds)` | 统一追踪请求所属 Case 段（`submit_wait` 保留 `receipt.runId`，`wait(requestIds)` 经 `aliases` 关联）；仅本段有效完成返 `state: 'standby', exit: { class: 'converged', reason: 'standby_ready', suggestedActions: ['resume', 'close'] }` 与 `revision`/`selectedReports`；仍在途/提问/异常/已关/换段按真实事实投影 | 严禁退回 `kind: 'run', state: 'settled'`；严禁旧段借用新段出口；显式 `targets: [{ kind: 'run' }]` 仍保持 Run 终态投影 |
| `retention: 'standby'` 越权入参（写任务、`worktree`、多成员、不支持自动复用驱动、`ephemeral: true`） | 受理入口同步 Fail-Closed 拒收，零建案、零写锁、零会话目录 | 严禁静默降级为 `retention: 'close'` 或为写任务留锁 |
| `single + standby` 有效完成 / `resume(message)` / `ask_human` / `close` | 有效完成经 `effectiveDelivery` 推进 `current_v` 落 `waiting / converged / standby_ready`（保 AGY `sessionDir`）；`resume` 唯一自动推导只读 `continue` 走 `delta`（冷启仅注稳定 `brief` + 新题，附现检出核实提示）；`ask_human` 保留未完原题；`close` 进入既有安全清理 | 严禁自动关闭、升写、放行 `rework`/`review`/`retry`/`publish`、冷启重放已完旧题或以 `ask_human` 冒充 `standby_ready` |
| 协调者指令 `resume(message, messageScope?)` | 同事务先落 `control(resume)` 得唯一 `directivePostId`（原 Q 补卷不抢占 `trigger_post_id`）；单条 `<= 16,384` 字完整注入、`markStartedTx` 后记 `deliveredDirectivePostIds`；`salon` 新 `public`/`brief` 裁决清本轮旧 `complete` 票；`brief` 进新盲 `Q2` | 严禁 `publish` 或无 `message` 传 `messageScope`；严禁盲审/`self_only` 接受 `public`；严禁覆写 `cases.brief`、发前记账或旧票促成假收敛 |
| `sources[]`（1–8 项）与必需工件（`64 KiB / 128 KiB`） | `canonicalIntent` 仅含规范入参并保序；`resolvedSources` 首次受理冻结落 `config_json`，同号重放直接复用不重展已变动来源 Case；`review_loop` 固定仅生产席消费；受理期超限零副作用返 `TOO_LARGE`；运行期发前超限保留 `required_artifact_too_large` 经 `preStartBlocked` 退款/复原 hold 并遵循模板仲裁与兄弟在途保护 | 严禁与 `sourceRunId` 共存；严禁先建树占锁再拒收；严禁以摘录冒充必需工件完整交付、向盲审席泄露或由轮内子 Run 越权强切案 |
| 盲审隔离持久 seed → 广播 → `resume(historyScope: 'self_only', targetMembers)` | 仅在完整广播、原答卷被选中、无公开污染、驱动支持且连续链未断时续聊原席 | 严禁注入他席答卷、开放同伴通信或以冷启冒充增量复核 |
| 历史旧库/旧 `.done` 含 `awaiting_human` 或 `maxRuns = 65..100` | 读边界归一 `standby`（保原 key 清除与逻辑去重）、保留旧标签只读展示、MCP 入口与 Store 兼容旧 `65..100` 读取与同号重放 | 严禁改 DDL、批量改写旧库、在幂等查询前拒收旧 `65..100` 重放或将 `standby`/`standby_ready` 误判为 `ask_human` |

## 分波清单

- [x] **W1 · `awaiting_human → standby` 全链路重塑**
  - **范围**：
    - `packages/protocol/src/wait.ts`、`packages/mcp/src/wait-projection.ts`、`packages/mcp/src/wait-validate.ts`、`packages/mcp/src/wait-budget.ts` 一次切为 `standby`（含 `WaitCounts.standby`、同段 Case Wait 有活跃时按需透出全案 `activeRunCount` 并纳入预算可剥离观测键）；
    - `packages/protocol/src/domain.ts`、`packages/store/src/writes-settle.ts`、`packages/sidecar/src/case-engine.ts`、`packages/sidecar/src/case-engine-multi.ts`、`packages/sidecar/src/engine-helpers.ts` 段级 `PendingWake` 与 `.done` 新写 `'standby'`；
    - `packages/store/src/legacy-payloads.ts` 读兼容历史 `'awaiting_human'`（保原 key 清除与逻辑去重）；
    - `packages/protocol/src/reasons.ts` 新增 `standby_ready`（归 `CONVERGED_EXIT_REASONS`）并保 `awaiting_human` 历史只读别名；`packages/ui/src/blind-visibility.ts` 严禁纳入 `standby`/`standby_ready`；更新相关单测/集成测/架构测断言。
  - **依赖**：无。
  - **独立验收**：`pnpm run typecheck` + 混合 `any/all`、活跃暂停透出 `activeRunCount`、旧段 `superseded`、旧库 `pendingWakes` 补发清除、512 KiB 裁剪、UI `ask_human` 回归全绿。

- [x] **W2 · 单源 `CompiledTurnSpec` 底座与 `maxRuns` 统一**
  - **范围**：
    - 新增 `packages/protocol/src/turn-spec.ts` 编译本轮阶段、目标席、读写权、配对预算、4 态历史可见性、3 态会话寿命与 `retention`；
    - 消除 `packages/sidecar/src/service-case-multi.ts`、`packages/store/src/writes-case-multi.ts`、`packages/sidecar/src/case-engine-multi.ts`、`packages/sidecar/src/case-prompt.ts`、`packages/sidecar/src/session-reuse.ts` 的首轮/盲审/会话重复推导；
    - 新建统一 `maxRuns: 1..64`（`packages/protocol/src/intent.ts`、`packages/protocol/src/case-plan.ts`、`packages/mcp/src/validation.ts` 与工具 Schema），对历史 `65..100` 受理记录在 MCP 入口校验与 Store 层单列读取与同号重放兼容（禁静默截断）。
  - **依赖**：W1。
  - **独立验收**：4 模板既有状态转移、写权边界、配对预算与历史 `65..100` 重放回归全绿。

- [x] **W3 · 一等协调者指令（`directivePostId` + 三态 `messageScope`）**
  - **范围**：
    - 重排 `packages/store/src/writes-resume.ts` 同事务先落 `control(resume)` 得唯一 `directivePostId` → 预留 Run 仅存 `directivePostId`（原 Q 补卷绝不抢占 `trigger_post_id`，读兼容历史 `resumeMessage`）→ 回填回执；
    - 在 `packages/protocol/src/resume-plan.ts`、`packages/mcp/src/validation.ts`、`packages/protocol/src/tools.ts` 增加 `messageScope?: 'turn' | 'public' | 'brief'` 校验与默认推导（无 `message` 禁传 `messageScope`、`publish` 拒收 `message`/`messageScope`、盲审/`self_only` 拒收 `public`、`brief` 不覆写 `cases.brief`）；
    - 新增 `packages/sidecar/src/case-prompt-directives.ts` 实现单条完整 `16,384` 字独立字符预算与 `markStartedTx` 后 `deliveredDirectivePostIds` 精确去重；
    - `salon` 新 `public`/`brief` 裁决按控制帖 ID 清本轮旧 `complete` 票（无新公共裁决保留旧票）。
  - **依赖**：W2。
  - **独立验收**：事务回滚、同号重放、`16,384` 字零截断、跨轮去重、`brief` 仅进新盲 `Q2`、`salon` 全席直达宿主指令与清旧票单测/集成测全绿。

- [x] **W4 · 必需工件、`sources[]`、问询加固与 `self_only` 增量复核**
  - **范围**：
    - 新增 `packages/drivers/src/source-context-required.ts`，落地必需工件 `64 KiB / 128 KiB` 通道与一般历史 `16 KiB / 24K` 分离；运行期超限在 `packages/sidecar/src/dispatch-context.ts` 保留精确原因 `required_artifact_too_large` 经 `preStartBlocked` 退款/恢复返航 hold，遵守模板仲裁与兄弟在途保护；
    - 新增 `packages/protocol/src/sources.ts` + `packages/store/src/source-freeze.ts` 实现 `sources[]`（1–8 项，与 `sourceRunId`/`sourceMode` 互斥，无公开 `audience`）；`canonicalIntent` 仅纳入规范入参并保序，`resolvedSources` 首次受理冻结落 `config_json` 供同号重放复用；`salon` 专采收敛公开轮全参与席有效发言，盲审严消费 `gather.replyPostIds`；`review_loop` 固定仅生产席消费；缺口/未公开盲卷/超限在建树与占写锁前返回 `TOO_LARGE`/拒收；
    - 在 `packages/protocol/src/ovsr-action-validate.ts` 抽 `OVSR_ACTION_MAX_ASK_QUESTION_CHARS = 4000`（对齐 `packages/mcp/src/peer-server.ts`），动作 JSON 上限升至 `16 KiB`；`ask_reply` 注入有界中性 `brief`、适用非盲指令与显式 `refs`；
    - 落地 A/B 隔离持久盲审 seed → 完整广播 → 显式 `resume(historyScope: 'self_only', targetMembers)` 同席增量复核及 5 类 Fail-Closed 拒链。
  - **依赖**：W2、W3。
  - **独立验收**：跨案冻结与建树前拦截零残留、`review_loop` 零盲审锚定、必需工件超限精确归属与退款/兄弟保护、`4,000` 字 `ask_peer`、`ask_reply` 背景、A/B `self_only` 隔离与 5 类拒链集成测全绿。

- [x] **W5 · 正交只读待命查询席 `retention: 'standby'` 与全仓文档收口**
  - **范围**：
    - 顶层 `retention?: 'close' | 'standby'` 受理与资格校验（严限 `single + read + 非 worktree + AGY/Codex`，与 `ephemeral: true` 冲突拒收，默认 `maxRuns = 16`）；
    - `packages/protocol/src/settlement.ts` 单源输出 `effectiveDelivery` 解耦交付/推进 `current_v` 与闭案，`writes-settle.ts` / `case-advance-single.ts` 在留席有效完成落 `waiting / converged / standby_ready`（保 AGY `sessionDir`，`exit-boundary.ts` 输出 `['resume', 'close']`，保留既有 `rework` 分支）；
    - 打通 `single + standby` 连续复用与 `delta`（`session-wiring.ts`、`session-reuse.ts`、`session-reuse-helpers.ts`、`dispatch-context.ts`，冷启不重放旧题、保留未完 `ask_human`、每轮附简短现检出核实提示），`resume-plan.ts` 为 `standby_ready` 唯一推导只读 `continue`（拒 `rework`/`review`/`retry`/`publish`）；
    - `packages/mcp/src/submit-wait.ts` 与 `packages/mcp/src/wait-orchestrator.ts` 共享规则将留席首派/重放/`wait(requestIds)` 统一追踪 Case 段（保 `receipt.runId`、显式 Run 目标仍保 Run 投影）；
    - `packages/store/src/queries-projects.ts` `includeActivity: true` 附有界轻量 `standbySeats`（上限 8 席、遵循项目筛选、禁逐席 N+1，核验真实收敛 `standby_ready` 出口 + 零活跃 + 零 `unresolvedRunIds`）；
    - 同步更新 `docs/specs/kernel-store.md`、`docs/specs/case-protocol.md`、`docs/specs/drivers.md`、`plugin/skills/overseer/SKILL.md` 及工具 Schema 描述。
  - **依赖**：W1–W3（联验 W4）。
  - **独立验收**：首答 → `standby` → 追问 `delta` → `ask_human` → 再待命 → `close` 清理 E2E 全绿，全仓离线验收与静态构建通过。

## 验收标准

### 自动验证（全部须绿）

1. `pnpm run typecheck`（三层 TS 严格擦除零错误）
2. `pnpm run version:check`（版本与规范键同步）
3. `pnpm run test:spec`（活体 Spec 索引、活动 Plan/Notes 与路径链接零违规）
4. `pnpm run check:capacity`（所有修改与新增生产/测试文件严格 `<= 800` 行、`legacy-compat.ts <= 80` 行）
5. `pnpm run verify`（`typecheck → version:check → test → build`，11 文件纯静态包与 `metafile`/AST 守卫全绿）
6. `pnpm run test:all`（architecture + unit + integration + system 全量离线测试零失败、零跳用例回归）

### 人工确认（完工收尾前由用户确认）

1. 审阅最终 diff 与活体 Spec 变更摘要，确认 `standby` 语义、工具提示词（`SKILL.md` / Schema）及 `standbySeats` 发现闭环符合实际协作习惯；
2. 决定是否执行本机隔离 `next` 通道刷新（`node scripts/refresh-next.ts --apply`）或空白仓冷启动实测（不擅自刷新正式插件或合并/推送远端）；
3. 批准后将长期架构决策与残债（如有）回写所属域 Spec，并以独立收尾提交 `git rm` 清理 `docs/plan-turn-contracts.md` 与 `docs/plan-turn-contracts-notes.md`。
